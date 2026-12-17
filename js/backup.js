/* backup.js: download all notes as one file, and load them back.

   The backup is a JSON text file. It can restore notes after clearing the
   browser, or move them to another phone or browser. (On iPhone, Safari and the
   Home Screen app keep separate storage, so use a backup to move notes between them.)
*/

import { getAllNotes, saveManyNotes, setMeta } from './db.js';
import { downloadBlob, dateStamp } from './utils.js';

const BACKUP_APP_ID = 'lecture-notes';
const BACKUP_VERSION = 1;

/** Download every note as a .json file. Returns how many notes were saved. */
export async function exportBackup() {
  const notes = await getAllNotes();
  const backup = {
    app: BACKUP_APP_ID,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    notes,
    // Stage 3 note: images will be stored as Blobs. Before saving to JSON
    // they will need converting to text (base64). We'll add that then.
  };
  const blob = new Blob([JSON.stringify(backup)], { type: 'application/json' });
  downloadBlob(blob, `lecture-notes-backup-${dateStamp()}.json`);
  await setMeta('lastBackupAt', Date.now());
  return notes.length;
}

/**
 * Read a backup file and merge it with the notes already here.
 * If a note exists in both, the more recently edited copy wins.
 * Returns counts: { added, updated, skipped }.
 */
export async function importBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error('This file is not a valid backup.');
  }
  if (!data || data.app !== BACKUP_APP_ID || !Array.isArray(data.notes)) {
    throw new Error('This file is not a LectureNote backup.');
  }

  const existing = new Map((await getAllNotes()).map((note) => [note.id, note]));
  const toSave = [];
  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const note of data.notes) {
    if (!isValidNote(note)) { skipped++; continue; }
    const current = existing.get(note.id);
    if (!current) {
      added++;
      toSave.push(note);
    } else if ((note.updatedAt || 0) > (current.updatedAt || 0)) {
      updated++;
      toSave.push(note);
    } else {
      skipped++; // the copy on this device is the same or newer
    }
  }

  if (toSave.length) await saveManyNotes(toSave);
  return { added, updated, skipped };
}

/** Basic check that a record really looks like one of our notes. */
function isValidNote(note) {
  return note
    && typeof note.id === 'string' && /^[\w-]+$/.test(note.id)
    && typeof note.transcript === 'string'
    && typeof note.createdAt === 'number';
}
