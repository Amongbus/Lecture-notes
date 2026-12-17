/* db.js: saving and loading notes with IndexedDB.

   IndexedDB is a database built into every modern browser. Unlike localStorage
   (about 5 MB, text only) it can hold hundreds of MB, including images, and
   the data stays after the browser is closed.

   We use three "object stores" (think: tables):
     notes  - one record per lecture (see createNote below for the fields)
     meta   - small key/value settings, e.g. when the last backup was made
     audio  - audio backup, saved in 10-second pieces ("chunks") as it records
*/

import { uid, formatDateTime } from './utils.js';

const DB_NAME = 'lecture-notes';
const DB_VERSION = 2; // raise this number when the structure below changes (v2 added "audio")

let dbPromise = null;

/** Open (or create) the database. We keep one open connection and reuse it. */
function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    // Runs the first time, or when DB_VERSION goes up: create the stores.
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('notes')) {
        const notes = db.createObjectStore('notes', { keyPath: 'id' });
        notes.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta');
      }
      if (!db.objectStoreNames.contains('audio')) {
        const audio = db.createObjectStore('audio', { autoIncrement: true });
        audio.createIndex('segmentId', 'segmentId'); // all pieces of one recording part
        audio.createIndex('noteId', 'noteId');       // all audio of one lecture
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      // If the browser closes the connection (iPhone can do this in the background),
      // forget it so the next call opens a fresh one.
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => { dbPromise = null; reject(request.error); };
  });

  return dbPromise;
}

/**
 * Run one database operation and wait for it to finish.
 * `makeRequest` receives the store and returns the request whose result we want.
 */
async function run(storeName, mode, makeRequest, retry = true) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, mode);
      const request = makeRequest(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request ? request.result : undefined);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('Saving was cancelled'));
    });
  } catch (err) {
    // A lost connection shows up as InvalidStateError: reopen once and try again.
    if (retry && err && err.name === 'InvalidStateError') {
      dbPromise = null;
      return run(storeName, mode, makeRequest, false);
    }
    throw err;
  }
}

/* ---------- Notes ---------- */

/** A new, empty lecture note. Later stages fill in `summary` and `images`. */
export function createNote({ lang = 'th-TH' } = {}) {
  const now = Date.now();
  return {
    id: uid(),
    title: `Lecture ${formatDateTime(now)}`,
    subject: '',
    lang,               // 'th-TH' or 'en-US'
    createdAt: now,
    updatedAt: now,
    durationSec: 0,     // total recorded time
    transcript: '',     // plain text, paragraphs separated by a blank line
    audioSegments: [],  // audio backup parts: { id, mimeType, startedAt, durationSec, bytes }
    summary: null,      // Stage 2: AI notes
    images: [],         // Stage 3: diagrams with credits
  };
}

export function getNote(id) {
  return run('notes', 'readonly', (store) => store.get(id));
}

/** All notes, newest first. */
export async function getAllNotes() {
  const notes = await run('notes', 'readonly', (store) => store.getAll());
  return notes.sort((a, b) => b.createdAt - a.createdAt);
}

/** Save (insert or update) a note. */
export function saveNote(note) {
  note.updatedAt = Date.now();
  return run('notes', 'readwrite', (store) => store.put(note));
}

/** Save many notes in one go (used by backup import). */
export function saveManyNotes(notes) {
  return run('notes', 'readwrite', (store) => {
    notes.forEach((note) => store.put(note));
    return null;
  });
}

/** Delete a lecture and its audio. */
export async function deleteNote(id) {
  await deleteAudioForNote(id);
  return run('notes', 'readwrite', (store) => store.delete(id));
}

/* ---------- Audio backup ---------- */

/**
 * Save one piece of recorded audio.
 * We store the raw bytes (an ArrayBuffer) rather than a Blob, because older
 * iPhone Safari versions had trouble keeping Blobs in IndexedDB.
 */
export async function saveAudioChunk({ noteId, segmentId, seq, blob }) {
  const data = await blob.arrayBuffer();
  return run('audio', 'readwrite', (store) => store.add({ noteId, segmentId, seq, data }));
}

/** Join all pieces of one recording part back into a playable audio file (or null if missing). */
export async function getAudioBlob(segmentId, mimeType) {
  const chunks = await run('audio', 'readonly', (store) => store.index('segmentId').getAll(segmentId));
  if (!chunks.length) return null;
  chunks.sort((a, b) => a.seq - b.seq);
  return new Blob(chunks.map((c) => c.data), { type: mimeType });
}

/** How many pieces of a part are on this device (0 = audio not here, e.g. after restoring a backup). */
export function countAudioChunks(segmentId) {
  return run('audio', 'readonly', (store) => store.index('segmentId').count(segmentId));
}

/** Delete all audio of one lecture (the transcript stays). */
export function deleteAudioForNote(noteId) {
  return run('audio', 'readwrite', (store) => {
    const cursorRequest = store.index('noteId').openKeyCursor(IDBKeyRange.only(noteId));
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    return null;
  });
}

/** Delete every audio backup on this device. */
export function deleteAllAudio() {
  return run('audio', 'readwrite', (store) => store.clear());
}

/* ---------- Small settings ---------- */

export function getMeta(key) {
  return run('meta', 'readonly', (store) => store.get(key));
}

export function setMeta(key, value) {
  return run('meta', 'readwrite', (store) => store.put(value, key));
}

/* ---------- Storage protection ---------- */

/**
 * Ask the browser not to delete our data when the phone runs low on space.
 * The browser decides (Chrome usually says yes for installed or often-used sites).
 */
export async function requestPersistentStorage() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      if (await navigator.storage.persisted()) return true;
      return await navigator.storage.persist();
    }
  } catch (err) {
    console.warn('Persistent storage request failed', err);
  }
  return false;
}

/** How much space we use, and whether storage is protected. */
export async function getStorageInfo() {
  const info = { persisted: null, usage: null, quota: null };
  try {
    if (navigator.storage && navigator.storage.persisted) info.persisted = await navigator.storage.persisted();
    if (navigator.storage && navigator.storage.estimate) {
      const estimate = await navigator.storage.estimate();
      info.usage = estimate.usage;
      info.quota = estimate.quota;
    }
  } catch (err) {
    console.warn('Could not read storage info', err);
  }
  return info;
}
