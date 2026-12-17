/* app.js: the main file. It switches between screens and runs the recording.

   Screens (chosen by the part of the address after "#"):
     #/               Library: all lectures + search
     #/record         Recorder (new lecture)
     #/record?id=X    Recorder, adding to an existing lecture
     #/note/X         One lecture: transcript, edit, copy, delete
     #/settings       Backup / restore, storage, browser check

   Using "#" addresses means GitHub Pages never has to know about our screens:
   it only ever serves index.html.
*/

import {
  getAllNotes, getNote, saveNote, saveManyNotes, deleteNote, createNote, getMeta,
  requestPersistentStorage, getStorageInfo,
  getAudioBlob, countAudioChunks, deleteAudioForNote, deleteAllAudio,
} from './db.js';
import { exportBackup, importBackup } from './backup.js';
import {
  LiveTranscriber, checkSupport, keepScreenOn, allowScreenSleep, wakeLockSupported, isIOS,
} from './recorder.js';
import { AudioBackup, audioBackupSupported, audioExtension } from './audio.js';
import {
  groqSettings, testGroqKey, cleanKey, keyProblem, WHISPER_MODELS, suggestTerms, transcribeNote, bestTranscript,
  groqLimits, getUsage, resetUsage, estimateSeconds,
} from './whisper.js';
import {
  escapeHtml, formatDate, formatDuration, debounce, toast, copyText, textToParagraphs, downloadBlob,
} from './utils.js';

const view = document.getElementById('view');
// Change this with every update, so you can check in Settings which version the phone loaded.
const APP_VERSION = '1.3 (mixed language + allowance meter)';

const LANGS = { 'th-TH': 'ไทย', 'en-US': 'English' };
const DAY = 24 * 60 * 60 * 1000;
const PARAGRAPH_PAUSE = 6000; // a pause longer than 6 s starts a new paragraph

// Tiny preferences are fine in localStorage. Notes themselves go in IndexedDB.
const prefs = {
  get lang() { return localStorage.getItem('pref-lang') || 'th-TH'; },
  set lang(value) { localStorage.setItem('pref-lang', value); },
  get audioBackup() { return localStorage.getItem('pref-audio') !== 'off'; }, // on unless turned off
  set audioBackup(on) { localStorage.setItem('pref-audio', on ? 'on' : 'off'); },
};

// Audio players use temporary "blob:" addresses; we free them when leaving a screen.
let objectUrls = [];
function freeObjectUrls() {
  objectUrls.forEach((url) => URL.revokeObjectURL(url));
  objectUrls = [];
}

const mb = (bytes = 0) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/* The recording in progress, or null. It lives here (not inside a screen) so
   recording carries on if the student looks at another screen meanwhile. */
let rec = null;
let lastRecordError = '';

/* ==========================================================================
   Router: draws the right screen for the current address
   ========================================================================== */

const routes = [
  { pattern: /^#\/?$/, render: renderLibrary, nav: 'library' },
  { pattern: /^#\/record(?:\?id=([\w-]+))?$/, render: renderRecord, nav: 'record' },
  { pattern: /^#\/note\/([\w-]+)$/, render: renderNote, nav: 'library' },
  { pattern: /^#\/settings$/, render: renderSettings, nav: 'settings' },
];

let renderCount = 0;

async function router() {
  const hash = location.hash || '#/';
  const route = routes.find((r) => r.pattern.test(hash)) || routes[0];
  const param = (hash.match(route.pattern) || [])[1];

  document.querySelectorAll('.nav-item').forEach((link) => {
    link.classList.toggle('active', link.dataset.nav === route.nav);
  });
  view.classList.toggle('fill', route.nav === 'record');
  view.scrollTop = 0;
  freeObjectUrls();
  if (route.nav !== 'record' && !rec) lastRecordError = ''; // old errors don't follow you around
  updateRecPill();

  // If the student taps quickly between screens, only the latest one may draw.
  const myRender = ++renderCount;
  const isCurrent = () => myRender === renderCount;

  try {
    await route.render(param, isCurrent);
  } catch (err) {
    console.error(err);
    view.innerHTML = `<section class="page"><div class="banner error">Something went wrong: ${escapeHtml(err.message)}</div></section>`;
  }
}

window.addEventListener('hashchange', router);
router();

/* ==========================================================================
   Library screen
   ========================================================================== */

async function renderLibrary(_param, isCurrent) {
  const [notes, lastBackupAt] = await Promise.all([getAllNotes(), getMeta('lastBackupAt')]);
  if (!isCurrent()) return;

  // Remind about backups if the last one (or the first note) is over a week old.
  const oldest = notes.length ? Math.min(...notes.map((n) => n.createdAt)) : Date.now();
  const needsBackup = notes.length > 0 && Date.now() - (lastBackupAt || oldest) > 7 * DAY;

  view.innerHTML = `
    <section class="page">
      <h1 class="page-title">Lectures</h1>
      ${needsBackup ? `
        <div class="banner">Your notes are only stored in this browser. It’s been a while since your last backup.
          <a href="#/settings">Back up now</a></div>` : ''}
      ${notes.length ? `
        <div class="search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.5-4.5"/></svg>
          <label for="search" class="visually-hidden">Search lectures</label>
          <input id="search" class="input" type="search" placeholder="Search title, subject or words" autocomplete="off">
        </div>` : ''}
      <ul class="note-list" id="note-list"></ul>
    </section>`;

  const list = view.querySelector('#note-list');

  // Draw the list, keeping only notes that match the search words.
  const draw = (query = '') => {
    const q = query.trim().toLowerCase();
    const shown = q
      ? notes.filter((n) => `${n.title} ${n.subject} ${n.transcript} ${n.whisper ? n.whisper.text : ''}`.toLowerCase().includes(q))
      : notes;

    if (!notes.length) {
      list.innerHTML = `
        <li class="empty">
          <div class="empty-mark" aria-hidden="true"><span></span></div>
          <h2>No lectures yet</h2>
          <p>Tap Record and your first transcript will appear here.</p>
          <a class="btn btn-primary" href="#/record">Start recording</a>
        </li>`;
    } else if (!shown.length) {
      list.innerHTML = `<li class="empty"><p>No lectures match “${escapeHtml(query)}”.</p></li>`;
    } else {
      list.innerHTML = shown.map(noteCardHtml).join('');
    }
  };

  draw();
  const search = view.querySelector('#search');
  if (search) search.addEventListener('input', debounce(() => draw(search.value), 150));
}

function noteCardHtml(note) {
  const preview = bestTranscript(note).slice(0, 160);
  const recording = rec && rec.note.id === note.id;
  return `
    <li>
      <a class="note-card" href="#/note/${note.id}">
        <div class="card-top">
          ${note.subject ? `<span class="chip">${escapeHtml(note.subject)}</span>` : ''}
          <span class="tag">${note.lang === 'en-US' ? 'EN' : 'TH'}</span>
          ${(note.audioSegments || []).length ? '<span class="tag">Audio</span>' : ''}
          ${recording ? '<span class="tag">● Recording</span>' : ''}
        </div>
        <h2>${escapeHtml(note.title || 'Untitled lecture')}</h2>
        <p class="meta">${formatDate(note.createdAt)} · ${formatDuration(note.durationSec)}</p>
        ${preview ? `<p class="preview">${escapeHtml(preview)}</p>` : ''}
      </a>
    </li>`;
}

/** All subjects used so far (offered as suggestions when typing a subject). */
async function getSubjects() {
  const notes = await getAllNotes();
  return [...new Set(notes.map((n) => n.subject).filter(Boolean))].sort();
}

function subjectOptionsHtml(subjects) {
  return subjects.map((s) => `<option value="${escapeHtml(s)}"></option>`).join('');
}

/* ==========================================================================
   Recorder screen
   ========================================================================== */

async function renderRecord(resumeId, isCurrent) {
  const support = checkSupport();

  // Which note? 1) the one being recorded now, 2) one we're adding to, 3) a new one.
  let note = rec ? rec.note : null;
  let isSaved = Boolean(rec);
  if (!note && resumeId) {
    note = await getNote(resumeId);
    isSaved = Boolean(note);
  }
  if (!note) note = createNote({ lang: prefs.lang });
  const subjects = await getSubjects();
  if (!isCurrent()) return;

  view.innerHTML = `
    <section class="page record-page">
      ${!support.supported ? `<div class="banner error">${escapeHtml(support.message)}</div>` : ''}
      ${support.hint ? `<div class="banner info small">${escapeHtml(support.hint)}</div>` : ''}
      <div class="banner error" id="rec-error" ${lastRecordError ? '' : 'hidden'}>${escapeHtml(lastRecordError)}</div>

      <label for="title" class="visually-hidden">Lecture title</label>
      <input id="title" class="input" value="${escapeHtml(note.title)}" placeholder="Lecture title" autocomplete="off">

      <div class="field-row">
        <label for="subject" class="visually-hidden">Subject</label>
        <input id="subject" class="input" list="subject-list" value="${escapeHtml(note.subject)}"
               placeholder="Subject (e.g. Biology)" autocomplete="off">
        <datalist id="subject-list">${subjectOptionsHtml(subjects)}</datalist>

        <div class="segmented" role="radiogroup" aria-label="Lecture language">
          ${Object.entries(LANGS).map(([code, label]) => `
            <button type="button" role="radio" data-lang="${code}" lang="${code.slice(0, 2)}"
                    aria-checked="${note.lang === code}">${label}</button>`).join('')}
        </div>
      </div>
      <p class="lang-tip">Thai lecture with English terms? Choose ไทย. You can switch while recording.</p>

      <label class="switch-row">
        <input type="checkbox" class="switch" id="audio-toggle"
               ${audioBackupSupported() && prefs.audioBackup ? 'checked' : ''}
               ${!audioBackupSupported() || rec ? 'disabled' : ''}>
        <span>Save audio backup</span>
        <span class="muted">${audioBackupSupported() ? 'about 15–30 MB per hour' : 'not supported in this browser'}</span>
      </label>

      <div class="transcript-box" id="transcript" aria-label="Live transcript">
        ${note.transcript ? '' : '<p class="placeholder">Your live transcript will appear here.</p>'}
        <div id="final-text">${textToParagraphs(note.transcript)}</div>
        <p class="interim" id="interim">${rec ? escapeHtml(rec.interim) : ''}</p>
      </div>

      <div class="record-dock">
        <div class="rec-timer" id="rec-timer">${formatDuration(note.durationSec)}</div>
        <div class="rec-status" id="rec-status"></div>
        <button type="button" id="rec-btn" class="rec-btn ${support.supported ? '' : 'unsupported'}" aria-label="Start recording">
          <span class="rec-icon" aria-hidden="true"></span>
        </button>
        <p class="rec-hint" id="rec-hint"></p>
      </div>
    </section>`;

  // Start at the newest text.
  const box = view.querySelector('#transcript');
  box.scrollTop = box.scrollHeight;

  // Save typed title/subject. While recording, the recording's autosave handles it.
  const saveEdits = debounce(() => {
    if (rec && rec.note === note) saveRecording();
    else if (isSaved) saveNote(note).catch(showSaveError);
  }, 600);

  view.querySelector('#title').addEventListener('input', (e) => { note.title = e.target.value; saveEdits(); });
  view.querySelector('#subject').addEventListener('input', (e) => { note.subject = e.target.value.trim(); saveEdits(); });

  // Language toggle
  view.querySelectorAll('.segmented button').forEach((button) => {
    button.addEventListener('click', () => {
      const lang = button.dataset.lang;
      if (lang === note.lang) return;
      note.lang = lang;
      prefs.lang = lang;
      view.querySelectorAll('.segmented button').forEach((b) => b.setAttribute('aria-checked', String(b === button)));
      if (rec && rec.note === note) {
        rec.transcriber.setLanguage(lang);
        toast(`Now listening in ${LANGS[lang]}`);
      }
      saveEdits();
    });
  });

  // Audio backup on/off (can only be changed before recording starts).
  view.querySelector('#audio-toggle').addEventListener('change', (e) => {
    prefs.audioBackup = e.target.checked;
  });

  // The big button: start or stop.
  view.querySelector('#rec-btn').addEventListener('click', () => {
    if (rec) {
      stopRecording();
    } else if (!support.supported) {
      toast(support.message, 5000);
    } else {
      startRecording(note, isSaved);
    }
  });

  updateRecordUI();
}

/** Refresh the button, timer and status text (only if the recorder screen is showing). */
function updateRecordUI() {
  const button = document.getElementById('rec-btn');
  if (!button) return;

  const recording = Boolean(rec);
  button.classList.toggle('recording', recording);
  button.setAttribute('aria-label', recording ? 'Stop recording' : 'Start recording');

  const statusText = {
    starting: 'Starting…',
    listening: 'Listening',
    reconnecting: 'Reconnecting…',
    paused: 'Paused: come back to this screen to continue',
    'audio-only': 'Recording audio only (no live transcript)',
    stopping: 'Saving…',
  };
  const status = document.getElementById('rec-status');
  const audioOn = recording && rec.audio && rec.audio.isRecording;
  let text = recording ? statusText[rec.status] || '' : 'Tap to start recording';
  if (audioOn && rec.status === 'listening') text += ' · audio backup on';
  status.textContent = text;
  status.classList.toggle('live', recording && (rec.status === 'listening' || rec.status === 'audio-only'));

  const audioToggle = document.getElementById('audio-toggle');
  if (audioToggle) audioToggle.disabled = recording || !audioBackupSupported();

  if (recording) document.getElementById('rec-timer').textContent = formatDuration(currentDuration());

  const hint = document.getElementById('rec-hint');
  if (!recording) {
    hint.textContent = 'Place your phone close to the speaker. Keep this screen open while recording.';
  } else if (rec.wakeLock) {
    hint.textContent = 'Your screen will stay on. Keep this app open; switching apps pauses recording.';
  } else {
    hint.textContent = wakeLockSupported()
      ? 'Keep this app open and the screen on; switching apps pauses recording.'
      : 'This browser can’t keep the screen on automatically. Tap the screen now and then, or raise the auto-lock time.';
  }

  const errorBox = document.getElementById('rec-error');
  if (errorBox) {
    errorBox.hidden = !lastRecordError;
    errorBox.textContent = lastRecordError;
  }
}

/** The "REC 12:34" pill in the top bar, shown on other screens while recording. */
function updateRecPill() {
  const pill = document.getElementById('rec-pill');
  const onRecorder = (location.hash || '').startsWith('#/record');
  pill.classList.toggle('show', Boolean(rec) && !onRecorder);
  if (rec) document.getElementById('rec-pill-time').textContent = `REC ${formatDuration(currentDuration())}`;
}

function currentDuration() {
  return rec ? rec.baseDuration + (Date.now() - rec.startedAt) / 1000 : 0;
}

/* ==========================================================================
   Recording: start, receive text, save, stop
   ========================================================================== */

function startRecording(note, isSaved) {
  lastRecordError = '';
  rec = {
    note,
    isNew: !isSaved, // a brand-new note is removed again if nothing was captured
    transcriber: null,
    status: 'starting',
    interim: '',
    startedAt: Date.now(),
    baseDuration: note.durationSec || 0,
    lastFinalAt: 0,
    wakeLock: false,
    timers: [],
    audio: null,                 // the AudioBackup, once the microphone is open
    onTranscriberStopped: null,  // used while stopping
  };

  rec.transcriber = new LiveTranscriber({
    lang: note.lang,
    onFinal: addFinalText,
    onInterim: showInterim,
    onStatus: handleStatus,
    onError: handleRecordError,
  });

  // Start right away, while we're still inside the tap: browsers only allow
  // the microphone in direct response to the user.
  rec.transcriber.start();

  rec.timers.push(
    setInterval(() => { updateTimer(); }, 1000),
    setInterval(() => { saveRecording(); }, 15000), // autosave every 15 s
  );
  updateRecordUI();
  updateRecPill();

  // These can happen a moment later.
  saveRecording();
  requestPersistentStorage();
  turnWakeLockOn();
  if (prefs.audioBackup && audioBackupSupported()) startAudioBackup();
}

/** Open the microphone a second time to record the actual sound as a backup. */
async function startAudioBackup() {
  const r = rec;
  const audio = new AudioBackup({
    note: r.note,
    onChange: () => updateRecordUI(),
    onError: (message) => toast(message, 5000),
  });
  try {
    await audio.start();
  } catch (err) {
    console.warn('Audio backup could not start:', err);
    toast('Audio backup couldn’t start, but the live transcript continues.', 5000);
    return;
  }
  if (rec !== r || r.status === 'stopping') {
    // The student stopped while the mic was opening: save what we have.
    await audio.stop();
    saveNote(r.note).catch(showSaveError);
    return;
  }
  r.audio = audio;
  updateRecordUI();
}

async function turnWakeLockOn() {
  const ok = await keepScreenOn();
  if (rec) { rec.wakeLock = ok; updateRecordUI(); } else { allowScreenSleep(); }
}

function updateTimer() {
  const timer = document.getElementById('rec-timer');
  if (timer && rec) timer.textContent = formatDuration(currentDuration());
  updateRecPill();
}

/** New confirmed text arrived: add it to the note and the screen. */
function addFinalText(text) {
  if (!rec) return;
  const note = rec.note;
  const now = Date.now();

  let separator = '';
  if (note.transcript) separator = now - rec.lastFinalAt > PARAGRAPH_PAUSE ? '\n\n' : ' ';
  note.transcript += separator + text;
  rec.lastFinalAt = now;

  // Update the screen without redrawing everything (keeps long lectures smooth).
  const box = document.getElementById('transcript');
  if (box) {
    const stickToBottom = isNearBottom(box);
    const placeholder = box.querySelector('.placeholder');
    if (placeholder) placeholder.remove();

    const finalText = document.getElementById('final-text');
    let paragraph = finalText.lastElementChild;
    if (!paragraph || separator !== ' ') {
      paragraph = document.createElement('p');
      paragraph.textContent = text;
      finalText.appendChild(paragraph);
    } else {
      paragraph.textContent += ' ' + text;
    }
    if (stickToBottom) box.scrollTop = box.scrollHeight;
  }

  saveSoon();
}

/** Grey "guess" text while someone is speaking. */
function showInterim(text) {
  if (!rec) return;
  rec.interim = text;
  const interim = document.getElementById('interim');
  const box = document.getElementById('transcript');
  if (interim && box) {
    const stickToBottom = isNearBottom(box);
    interim.textContent = text;
    if (text) {
      const placeholder = box.querySelector('.placeholder');
      if (placeholder) placeholder.remove();
    }
    if (stickToBottom) box.scrollTop = box.scrollHeight;
  }
}

/** Only auto-scroll if the student hasn't scrolled up to re-read something. */
function isNearBottom(element) {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

function handleStatus(status) {
  if (!rec) return;
  if (status === 'stopped') {
    if (rec.onTranscriberStopped) rec.onTranscriberStopped();
    return;
  }
  if (rec.status === 'stopping' || rec.status === 'audio-only') return;
  rec.status = status;
  updateRecordUI();
}

/** Live transcription hit a problem it can't fix by itself. */
function handleRecordError(message) {
  if (rec && rec.audio && rec.audio.isRecording) {
    // Keep the audio backup going: the lecture is still being captured.
    // (Some phones can't run live transcription and audio recording together.)
    lastRecordError = `${message} The audio backup is still recording.`;
    rec.status = 'audio-only';
    toast('Live transcript stopped. Audio is still recording.', 5000);
    updateRecordUI();
    return;
  }
  lastRecordError = message;
  toast(message, 6000);
  stopRecording();
}

/** Save the recording now (also called every 15 s and when the app is hidden). */
function saveRecording() {
  if (!rec) return Promise.resolve();
  rec.note.durationSec = Math.round(currentDuration());
  return saveNote(rec.note).catch(showSaveError);
}
const saveSoon = debounce(saveRecording, 2000);

function showSaveError(err) {
  console.error('Save failed', err);
  toast('Could not save. Your phone may be low on storage.', 5000);
}

async function stopRecording() {
  if (!rec || rec.status === 'stopping') return;
  const r = rec;
  r.status = 'stopping';
  updateRecordUI();

  // The browser sends its last words, then reports "stopped".
  const transcriptDone = new Promise((resolve) => { r.onTranscriberStopped = resolve; });
  r.transcriber.stop();
  // The audio backup saves its last piece.
  const audioDone = r.audio ? r.audio.stop() : Promise.resolve();

  // Wait for both, but never more than 4 seconds.
  const timeout = new Promise((resolve) => setTimeout(resolve, 4000));
  await Promise.race([Promise.all([transcriptDone, audioDone]), timeout]);
  finishRecording();
}

async function finishRecording() {
  if (!rec) return;
  rec.transcriber.flush(); // keep any last grey words
  const r = rec;
  r.note.durationSec = Math.round(currentDuration());
  rec = null;

  r.timers.forEach(clearInterval);
  r.transcriber.detach();
  if (r.audio && r.audio.wanted) r.audio.stop(); // only if it didn't stop in time
  allowScreenSleep();
  updateRecPill();

  // Nothing was captured in a brand-new lecture: don't keep an empty note.
  const hasAudio = (r.note.audioSegments || []).some((s) => s.bytes > 0);
  if (r.isNew && !r.note.transcript.trim() && !hasAudio) {
    await deleteNote(r.note.id).catch(() => {});
    if (!lastRecordError) toast('No speech was captured, so nothing was saved.', 4000);
    if ((location.hash || '').startsWith('#/record')) router();
    return;
  }

  try {
    await saveNote(r.note);
    toast('Lecture saved');
  } catch (err) {
    showSaveError(err);
  }
  // Show the finished note if the student is still on the recorder.
  if ((location.hash || '').startsWith('#/record')) location.hash = `#/note/${r.note.id}`;
}

/* When the student switches apps or locks the phone, the browser pauses the mic.
   Save straight away, and pick up again when they come back. */
document.addEventListener('visibilitychange', () => {
  if (!rec) return;
  if (document.visibilityState === 'hidden') {
    if (rec.audio) rec.audio.flush();
    saveRecording();
  } else {
    turnWakeLockOn(); // the browser releases the wake lock when hidden
    if (rec.status !== 'audio-only') rec.transcriber.ensureRunning();
    if (rec.audio) rec.audio.ensureRunning();
  }
});

window.addEventListener('pagehide', () => {
  if (!rec) return;
  if (rec.audio) rec.audio.flush();
  saveRecording();
});

// On a computer, warn before closing the tab mid-lecture.
window.addEventListener('beforeunload', (event) => {
  if (rec) {
    saveRecording();
    event.preventDefault();
    event.returnValue = '';
  }
});

/* ==========================================================================
   Note screen
   ========================================================================== */

async function renderNote(id, isCurrent) {
  // While a note is being recorded, the recorder screen is its home.
  if (rec && rec.note.id === id) { location.replace('#/record'); return; }

  const [note, subjects] = await Promise.all([getNote(id), getSubjects()]);
  if (!isCurrent()) return;

  if (!note) {
    view.innerHTML = `
      <section class="page">
        <a class="back" href="#/">‹ Library</a>
        <div class="banner">This lecture couldn’t be found. It may have been deleted.</div>
      </section>`;
    return;
  }

  view.innerHTML = `
    <section class="page">
      <a class="back" href="#/">‹ Library</a>

      <label for="n-title" class="visually-hidden">Lecture title</label>
      <input id="n-title" class="title-plain" value="${escapeHtml(note.title)}" placeholder="Untitled lecture" autocomplete="off">

      <div class="meta-line">
        <label for="n-subject" class="visually-hidden">Subject</label>
        <input id="n-subject" class="input subject-input" list="subject-list" value="${escapeHtml(note.subject)}"
               placeholder="Add subject" autocomplete="off">
        <datalist id="subject-list">${subjectOptionsHtml(subjects)}</datalist>
        <span>${formatDate(note.createdAt)} · ${formatDuration(note.durationSec)} · ${LANGS[note.lang] || note.lang}</span>
      </div>

      <div class="btn-row">
        <a class="btn btn-primary" href="#/record?id=${note.id}" ${rec ? 'aria-disabled="true"' : ''}>● Continue recording</a>
        <button type="button" class="btn" id="copy-btn">Copy text</button>
      </div>
      ${rec ? '<p class="small muted">Another lecture is recording. Stop it first to continue this one.</p>' : ''}

      <h2 class="section-title">
        Transcript
        <button type="button" class="link-btn" id="edit-btn">Edit</button>
      </h2>
      ${hasWhisperText(note) ? `
        <div class="segmented tabs" role="tablist" aria-label="Transcript version">
          <button type="button" role="tab" data-tab="whisper" aria-selected="true">Accurate</button>
          <button type="button" role="tab" data-tab="live" aria-selected="false">Live</button>
        </div>` : ''}
      <div class="transcript-view" id="n-transcript"></div>
      <div id="edit-area" hidden>
        <label for="n-edit" class="visually-hidden">Edit transcript</label>
        <textarea id="n-edit" class="input textarea"></textarea>
        <div class="btn-row" style="margin-top:10px">
          <button type="button" class="btn btn-primary" id="save-edit">Save changes</button>
          <button type="button" class="btn" id="cancel-edit">Cancel</button>
        </div>
      </div>

      ${whisperPanelHtml(note)}

      ${audioSectionHtml(note)}

      <div class="danger-zone">
        <button type="button" class="btn btn-danger" id="delete-btn">Delete lecture</button>
      </div>
    </section>`;

  setUpAudioSection(note);
  setUpWhisperPanel(note);

  const save = debounce(() => saveNote(note).catch(showSaveError), 500);
  view.querySelector('#n-title').addEventListener('input', (e) => { note.title = e.target.value; save(); });
  view.querySelector('#n-subject').addEventListener('input', (e) => { note.subject = e.target.value.trim(); save(); });

  view.querySelector('#copy-btn').addEventListener('click', async () => {
    const text = [note.title, note.subject, '', getText()].filter((line, i) => line || i === 2).join('\n');
    toast((await copyText(text)) ? 'Copied to clipboard' : 'Copy failed. Select the text and copy it manually.');
  });

  // Which version is showing: Whisper's ("whisper") or the live one ("live").
  let showing = hasWhisperText(note) ? 'whisper' : 'live';
  const getText = () => (showing === 'whisper' ? note.whisper.text : note.transcript);
  const setText = (text) => { if (showing === 'whisper') note.whisper.text = text; else note.transcript = text; };

  const viewEl = view.querySelector('#n-transcript');
  const drawTranscript = () => {
    const text = getText();
    viewEl.innerHTML = text ? textToParagraphs(text) : '<p class="muted">No transcript yet.</p>';
  };
  drawTranscript();

  view.querySelectorAll('.tabs [data-tab]').forEach((tab) => {
    tab.addEventListener('click', () => {
      showing = tab.dataset.tab;
      view.querySelectorAll('.tabs [data-tab]').forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      setEditing(false);
      drawTranscript();
    });
  });

  // Edit mode: swap the text for a text box.
  const editArea = view.querySelector('#edit-area');
  const textarea = view.querySelector('#n-edit');
  const editBtn = view.querySelector('#edit-btn');

  const setEditing = (editing) => {
    viewEl.hidden = editing;
    editArea.hidden = !editing;
    editBtn.hidden = editing;
    if (editing) { textarea.value = getText(); textarea.focus(); }
  };
  editBtn.addEventListener('click', () => setEditing(true));
  view.querySelector('#cancel-edit').addEventListener('click', () => setEditing(false));
  view.querySelector('#save-edit').addEventListener('click', async () => {
    setText(textarea.value.trim());
    try {
      await saveNote(note);
      drawTranscript();
      setEditing(false);
      toast('Transcript saved');
    } catch (err) {
      showSaveError(err);
    }
  });

  view.querySelector('#delete-btn').addEventListener('click', async () => {
    const ok = confirm(`Delete “${note.title || 'Untitled lecture'}”?\n\nThis can’t be undone (unless it’s in a backup file).`);
    if (!ok) return;
    await deleteNote(note.id);
    toast('Lecture deleted');
    location.hash = '#/';
  });
}

/* ---------- Free Groq allowance (shown in Settings) ---------- */

/** Seconds as "25 min" / "1 h 30 min". */
function minutes(seconds) {
  const m = Math.round(seconds / 60);
  if (seconds > 0 && m === 0) return '<1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

function clockTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

function usageHtml() {
  const u = getUsage();
  const meter = (label, used, limit, left) => {
    const percent = Math.min(100, Math.round((used / limit) * 100));
    return `
      <div class="meter-label"><span>${label}</span><span><strong>${minutes(left)}</strong> left of ${minutes(limit)}</span></div>
      <div class="meter ${percent >= 90 ? 'meter-low' : ''}" role="meter" aria-label="${label}: ${minutes(left)} left"
           aria-valuemin="0" aria-valuemax="${limit}" aria-valuenow="${used}"><span style="width:${percent}%"></span></div>`;
  };
  return `
    <h3 class="usage-title">Free audio allowance left</h3>
    ${meter('Last 60 minutes', u.hourUsed, u.hourLimit, u.hourLeft)}
    ${meter('Last 24 hours', u.dayUsed, u.dayLimit, u.dayLeft)}
    <p class="small muted" style="margin-top:8px">
      ${u.hourLeft < u.hourLimit && u.hourFreesAt ? `Hourly allowance starts coming back at ${clockTime(u.hourFreesAt)}. ` : ''}
      Counted by this app on this device. If you use the same key elsewhere, the app catches up when Groq reports its limit.
    </p>`;
}

/* ---------- Accurate transcript (Whisper) on the note screen ---------- */

// The id of the note being transcribed right now (only one at a time).
let whisperRunningFor = null;

function hasWhisperText(note) {
  return Boolean(note.whisper && note.whisper.done && note.whisper.text);
}

function whisperPanelHtml(note) {
  const segments = (note.audioSegments || []).filter((s) => s.bytes > 0);
  if (!segments.length) return '';

  if (!groqSettings.key) {
    return `
      <div class="card whisper-card">
        <h2>Accurate transcript</h2>
        <p>Turn this lecture’s audio into an accurate Thai + English transcript with Whisper. It’s free with a Groq key.</p>
        <a class="btn" href="#/settings">Set up free Whisper</a>
      </div>`;
  }

  // Hint words: the ones used last time, or English words from the live transcript.
  const suggested = suggestTerms(note);
  const terms = note.whisper && note.whisper.terms !== undefined ? note.whisper.terms : suggested.join(', ');
  const doneParts = note.whisper ? Object.keys(note.whisper.parts || {}).length : 0;

  // Mixed mode: on if used last time; otherwise on for Thai lectures where English was heard.
  const mixed = note.whisper ? Boolean(note.whisper.mixed) : (note.lang === 'th-TH' && suggested.length > 0);
  const otherName = note.lang === 'en-US' ? 'Thai' : 'English';

  let buttonLabel = 'Make accurate transcript';
  if (hasWhisperText(note)) buttonLabel = 'Redo accurate transcript';
  else if (note.whisper && !note.whisper.done && doneParts) buttonLabel = `Continue (${doneParts} of ${segments.length} parts done)`;

  const running = whisperRunningFor === note.id;
  return `
    <div class="card whisper-card">
      <h2>Accurate transcript</h2>
      <p>Whisper listens to the audio backup (${segments.length} part${segments.length === 1 ? '' : 's'})
         and writes a more accurate Thai + English transcript.</p>
      <label for="w-terms" class="field-label">English terms in this lecture (optional, separate with commas)</label>
      <input id="w-terms" class="input" value="${escapeHtml(terms)}" placeholder="e.g. photosynthesis, chlorophyll" autocomplete="off" autocapitalize="off">
      <p class="small muted" style="margin:6px 0 12px">These help Whisper keep English terms in English.</p>
      <label class="switch-row" style="margin-bottom:4px">
        <input type="checkbox" class="switch" id="w-mixed" ${mixed ? 'checked' : ''}>
        <span>Lecture also has whole sentences in ${otherName}</span>
      </label>
      <p class="small muted" style="margin:0 0 12px">Sends the audio twice (${note.lang === 'en-US' ? 'English' : 'Thai'}, then ${otherName})
         and merges them, so ${otherName} sentences aren’t lost. Uses about twice your free Groq limit.</p>
      <div class="estimate small" id="w-estimate"></div>
      <button type="button" class="btn btn-accent btn-block" id="w-run" ${running ? 'disabled' : ''}>
        ${running ? 'Transcribing…' : buttonLabel}</button>
      <p class="small" id="w-progress" role="status" aria-live="polite"></p>
    </div>`;
}

function setUpWhisperPanel(note) {
  const button = view.querySelector('#w-run');
  if (!button) return;
  const progress = view.querySelector('#w-progress');
  const mixedSwitch = view.querySelector('#w-mixed');
  const estimateBox = view.querySelector('#w-estimate');

  // "This needs about X min; you have Y left" (updates when the switch changes).
  const showEstimate = () => {
    // "Redo" starts from scratch, so count every part.
    const forNote = hasWhisperText(note) ? { ...note, whisper: null } : note;
    const needed = estimateSeconds(forNote, mixedSwitch.checked);
    const u = getUsage();
    let advice = '';
    if (needed > u.dayLeft) {
      advice = `<span class="bad">Not enough left today.</span> It will stop partway; tap Continue tomorrow to finish.`;
    } else if (needed > u.hourLeft) {
      advice = `It will pause when the hourly limit is reached${u.hourFreesAt ? ` (allowance starts coming back at ${clockTime(u.hourFreesAt)})` : ''}. `
        + 'Tap Continue later to finish.';
    } else {
      advice = '<span class="ok">Enough allowance left.</span>';
    }
    estimateBox.innerHTML = `Needs about <strong>${minutes(needed)}</strong> of your free Groq audio.
      Left: ${minutes(u.hourLeft)} this hour, ${minutes(u.dayLeft)} today. ${advice}`;
  };
  showEstimate();
  mixedSwitch.addEventListener('change', showEstimate);

  button.addEventListener('click', async () => {
    if (whisperRunningFor) { toast('Another transcript is still being made.'); return; }
    if (hasWhisperText(note)
        && !confirm('Make the accurate transcript again?\n\nThis replaces the current one, including any edits you made to it.')) return;
    if (hasWhisperText(note)) note.whisper = null; // start fresh

    const terms = view.querySelector('#w-terms').value.trim();
    const mixed = view.querySelector('#w-mixed').checked;
    whisperRunningFor = note.id;
    button.disabled = true;
    button.textContent = 'Transcribing…';
    progress.className = 'small';
    progress.textContent = 'Starting…';

    // Only touch the screen if the student is still looking at this lecture.
    const stillHere = () => location.hash === `#/note/${note.id}`;
    try {
      const { missing } = await transcribeNote(note, {
        terms,
        mixed,
        onProgress: ({ part, total, pass }) => {
          if (stillHere()) {
            progress.textContent = `Transcribing part ${part} of ${total}${pass ? ` (${pass} pass)` : ''}… Keep this screen open.`;
          }
        },
      });
      whisperRunningFor = null;
      toast(missing ? `Done. ${missing} part(s) had no audio on this device.` : 'Accurate transcript ready', 4000);
      if (stillHere()) router();
    } catch (err) {
      whisperRunningFor = null;
      console.error(err);
      if (stillHere()) {
        progress.className = 'small bad';
        progress.textContent = err.message;
        button.disabled = false;
        button.textContent = 'Continue';
        showEstimate(); // what's left to do now
      } else {
        toast(err.message, 6000);
      }
    }
  });
}

/* ---------- Audio backup on the note screen ---------- */

function audioSectionHtml(note) {
  const segments = note.audioSegments || [];
  if (!segments.length) return '';
  const total = segments.reduce((sum, s) => sum + (s.bytes || 0), 0);
  return `
    <h2 class="section-title">Audio backup <span class="small muted">${mb(total)}</span></h2>
    <ul class="audio-list">
      ${segments.map((s, i) => `
        <li class="audio-item" data-segment="${s.id}">
          <div class="audio-head">
            <span><strong>Part ${i + 1}</strong>
              <span class="small muted">· ${formatDuration(s.durationSec)} · ${mb(s.bytes)}</span></span>
            <span class="btn-row">
              <button type="button" class="btn btn-small" data-action="play">Play</button>
              <button type="button" class="btn btn-small" data-action="download">Download</button>
            </span>
          </div>
          <div class="audio-player"></div>
        </li>`).join('')}
    </ul>
    <button type="button" class="link-btn" id="delete-audio-btn">Delete audio (keeps the transcript)</button>`;
}

function setUpAudioSection(note) {
  const segments = note.audioSegments || [];
  if (!segments.length) return;

  // Safe file name from the lecture title, e.g. "Biology-week-3-part1.m4a"
  const baseName = (note.title || 'lecture').replace(/[\\/:*?"<>|#%]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'lecture';

  segments.forEach((segment, index) => {
    const item = view.querySelector(`[data-segment="${segment.id}"]`);
    if (!item) return;

    // Backup files hold text only, so restored lectures may have no audio here.
    countAudioChunks(segment.id).then((count) => {
      if (!count) {
        item.querySelector('.btn-row').innerHTML = '<span class="small muted">Audio not on this device</span>';
      }
    });

    const loadBlob = async () => {
      const blob = await getAudioBlob(segment.id, segment.mimeType);
      if (!blob) toast('This audio isn’t on this device.');
      return blob;
    };

    item.querySelector('[data-action="play"]').addEventListener('click', async (e) => {
      e.currentTarget.disabled = true;
      const blob = await loadBlob();
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      const player = document.createElement('audio');
      player.controls = true;
      player.preload = 'metadata';
      player.src = url;
      item.querySelector('.audio-player').replaceChildren(player);
      player.play().catch(() => {}); // some browsers need a second tap; the controls are there
    });

    item.querySelector('[data-action="download"]').addEventListener('click', async () => {
      const blob = await loadBlob();
      if (blob) downloadBlob(blob, `${baseName}-part${index + 1}.${audioExtension(segment.mimeType)}`);
    });
  });

  view.querySelector('#delete-audio-btn').addEventListener('click', async () => {
    if (!confirm('Delete the audio of this lecture?\n\nThe transcript stays. Audio can’t be recovered afterwards.')) return;
    await deleteAudioForNote(note.id);
    note.audioSegments = [];
    await saveNote(note);
    toast('Audio deleted');
    router();
  });
}

/* ==========================================================================
   Settings screen
   ========================================================================== */

async function renderSettings(_param, isCurrent) {
  const [notes, lastBackupAt, storage] = await Promise.all([getAllNotes(), getMeta('lastBackupAt'), getStorageInfo()]);
  if (!isCurrent()) return;
  const support = checkSupport();
  const audioBytes = notes.reduce((sum, n) => sum + (n.audioSegments || []).reduce((s, seg) => s + (seg.bytes || 0), 0), 0);

  const yesNo = (ok, yes, no) => (ok ? `<span class="ok">✓ ${yes}</span>` : `<span class="bad">✗ ${no}</span>`);

  view.innerHTML = `
    <section class="page">
      <h1 class="page-title">Settings</h1>

      <div class="card">
        <h2>Backup</h2>
        <p>Your notes are stored only in this browser. There’s no account or server.
           Download a backup now and then; it also lets you move notes to another device.</p>
        ${isIOS ? '<p>iPhone: Safari deletes website data after 7 days without use unless the app is on your Home Screen. Safari and the Home Screen app also keep separate notes. Use backups to keep them safe or move them.</p>' : ''}
        <p>The backup file holds text only, not audio (audio files are too big). To keep a recording,
           open the lecture and tap <strong>Download</strong> under Audio backup.</p>
        <p class="small">Last backup: <strong>${lastBackupAt ? formatDate(lastBackupAt) : 'never'}</strong> · ${notes.length} lecture${notes.length === 1 ? '' : 's'}</p>
        <div class="btn-row">
          <button type="button" class="btn btn-primary" id="export-btn">Download backup</button>
          <label class="btn" for="import-file">Restore from file</label>
          <input type="file" id="import-file" class="visually-hidden" accept=".json,application/json">
        </div>
      </div>

      <div class="card" id="whisper-settings">
        <h2>Accurate transcript (free Whisper)</h2>
        <p>After a lecture, Whisper listens to the audio backup and writes a more accurate Thai + English
           transcript. It runs on Groq’s free service, using your own free key.</p>
        <ol class="steps">
          <li>Open <a href="https://console.groq.com/keys" target="_blank" rel="noopener">console.groq.com/keys</a> and sign up or log in (free).</li>
          <li>Tap <strong>Create API Key</strong>, give it any name, then tap the <strong>Copy</strong> button in the box
              that shows the new key. (The key list later only shows a shortened key, which won’t work.)</li>
          <li>Paste it below and tap <strong>Save key</strong>.</li>
        </ol>
        <label for="groq-key" class="field-label">Groq API key</label>
        <div class="field-row">
          <input id="groq-key" class="input" type="password" autocomplete="off" autocapitalize="off"
                 spellcheck="false" placeholder="gsk_…" value="${escapeHtml(groqSettings.key)}">
          <button type="button" class="btn" id="groq-show">Show</button>
        </div>
        <label for="groq-model" class="field-label">Whisper model</label>
        <select id="groq-model" class="input">
          ${Object.entries(WHISPER_MODELS).map(([id, label]) => `
            <option value="${id}" ${groqSettings.model === id ? 'selected' : ''}>${id}: ${label}</option>`).join('')}
        </select>
        <div class="banner error small" id="groq-message" role="alert" hidden style="margin:12px 0 0"></div>
        <div class="btn-row" style="margin-top:12px">
          <button type="button" class="btn btn-primary" id="groq-save">Save key</button>
          ${groqSettings.key ? '<button type="button" class="btn btn-danger" id="groq-remove">Remove key</button>' : ''}
        </div>
        <p class="small" style="margin-top:12px">${groqSettings.key ? '<span class="ok">✓ Key saved</span>' : 'No key saved yet.'}
          Your key stays in this browser and is only sent to Groq. Audio you transcribe is sent to Groq.</p>

        ${groqSettings.key ? `
          <div class="usage" id="groq-usage">${usageHtml()}</div>
          <details class="limits">
            <summary>Change limits</summary>
            <p class="small muted">Copy these from the whisper-large-v3 row at
              <a href="https://console.groq.com/settings/limits" target="_blank" rel="noopener">console.groq.com/settings/limits</a>
              (“Audio Seconds per Hour / per Day”; 1.8K = 1800).</p>
            <div class="field-row">
              <label class="limit-field">Per hour (seconds)
                <input id="limit-hour" class="input" type="number" inputmode="numeric" min="60" value="${groqLimits.hour}"></label>
              <label class="limit-field">Per day (seconds)
                <input id="limit-day" class="input" type="number" inputmode="numeric" min="60" value="${groqLimits.day}"></label>
            </div>
            <div class="btn-row" style="margin-top:10px">
              <button type="button" class="btn" id="limits-save">Save limits</button>
              <button type="button" class="link-btn" id="usage-reset">Reset this device’s count</button>
            </div>
          </details>` : ''}
      </div>

      <div class="card">
        <h2>Storage</h2>
        <ul class="check-list">
          <li>Space used: <strong>${storage.usage != null ? mb(storage.usage) : 'unknown'}</strong>
              ${storage.quota ? `<span class="muted">of about ${mb(storage.quota)} available</span>` : ''}</li>
          <li>Audio backups: <strong>${mb(audioBytes)}</strong>
              ${audioBytes ? '<button type="button" class="link-btn" id="delete-all-audio">Delete all audio</button>' : ''}</li>
          <li>${storage.persisted === null
              ? '<span class="muted">This browser doesn’t report storage protection.</span>'
              : yesNo(storage.persisted, 'Protected from automatic clean-up', 'Not protected: the browser may clear notes if the phone runs low on space')}</li>
        </ul>
        ${storage.persisted === false ? '<div class="btn-row" style="margin-top:10px"><button type="button" class="btn" id="persist-btn">Ask the browser to protect my notes</button></div>' : ''}
      </div>

      <div class="card">
        <h2>This browser</h2>
        <ul class="check-list">
          <li>${yesNo(support.supported, 'Live transcription works here', 'Live transcription not available')}
              ${support.message ? `<br><span class="small muted">${escapeHtml(support.message)}</span>` : ''}</li>
          <li>${yesNo(wakeLockSupported(), 'Can keep the screen on while recording', 'Can’t keep the screen on automatically')}</li>
        </ul>
      </div>

      <div class="card">
        <h2>About</h2>
        <p class="small muted">App version: <strong>${APP_VERSION}</strong></p>
        <p>Speech is turned into text by your browser’s speech service (Google in Chrome, Apple in Safari),
           so recording needs internet and the audio is sent to them. Your notes stay on this device.</p>
      </div>
    </section>`;

  view.querySelector('#export-btn').addEventListener('click', async () => {
    if (!notes.length) { toast('No lectures to back up yet.'); return; }
    try {
      const count = await exportBackup();
      toast(`Backup downloaded (${count} lecture${count === 1 ? '' : 's'})`);
      router();
    } catch (err) {
      console.error(err);
      toast('Backup failed: ' + err.message, 5000);
    }
  });

  view.querySelector('#import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const { added, updated, skipped } = await importBackup(file);
      toast(`Restored: ${added} new, ${updated} updated, ${skipped} unchanged`, 4000);
      router();
    } catch (err) {
      toast(err.message, 5000);
    } finally {
      e.target.value = ''; // allow choosing the same file again
    }
  });

  // ----- Groq key -----
  const keyInput = view.querySelector('#groq-key');
  view.querySelector('#groq-show').addEventListener('click', (e) => {
    const hidden = keyInput.type === 'password';
    keyInput.type = hidden ? 'text' : 'password';
    e.currentTarget.textContent = hidden ? 'Hide' : 'Show';
  });
  view.querySelector('#groq-model').addEventListener('change', (e) => {
    groqSettings.model = e.target.value;
    toast('Model saved');
  });
  const keyMessage = view.querySelector('#groq-message');
  const showKeyMessage = (text) => { keyMessage.textContent = text; keyMessage.hidden = !text; };

  view.querySelector('#groq-save').addEventListener('click', async (e) => {
    const key = cleanKey(keyInput.value);
    keyInput.value = key;
    if (!key) { showKeyMessage('Paste your Groq key first.'); return; }
    const problem = keyProblem(key);
    if (problem) { showKeyMessage(problem); return; }

    const button = e.currentTarget;
    button.disabled = true;
    button.textContent = 'Checking…';
    showKeyMessage('');
    try {
      const result = await testGroqKey(key);
      if (result.ok) {
        groqSettings.key = key;
        toast('Key works and is saved.');
        router();
        return;
      }
      showKeyMessage(result.message);
    } catch (err) {
      // Couldn't check (e.g. offline): save anyway, it will be checked when used.
      groqSettings.key = key;
      toast(`${err.message} The key was saved anyway.`, 5000);
      router();
      return;
    }
    button.disabled = false;
    button.textContent = 'Save key';
  });
  const limitsSave = view.querySelector('#limits-save');
  if (limitsSave) {
    limitsSave.addEventListener('click', () => {
      const hour = Number(view.querySelector('#limit-hour').value);
      const day = Number(view.querySelector('#limit-day').value);
      if (!(hour >= 60) || !(day >= 60)) { toast('Enter the limits in seconds (e.g. 1800 and 7200).'); return; }
      groqLimits.hour = hour;
      groqLimits.day = day;
      toast('Limits saved');
      router();
    });
    view.querySelector('#usage-reset').addEventListener('click', () => {
      if (!confirm('Reset this device’s usage count to zero?\n\nGroq still remembers the real usage; this only changes what the app shows.')) return;
      resetUsage();
      router();
    });
  }

  const removeKeyBtn = view.querySelector('#groq-remove');
  if (removeKeyBtn) {
    removeKeyBtn.addEventListener('click', () => {
      if (!confirm('Remove your Groq key from this browser?')) return;
      groqSettings.key = '';
      toast('Key removed');
      router();
    });
  }

  const deleteAllAudioBtn = view.querySelector('#delete-all-audio');
  if (deleteAllAudioBtn) {
    deleteAllAudioBtn.addEventListener('click', async () => {
      if (rec) { toast('Stop the current recording first.'); return; }
      if (!confirm(`Delete all audio backups (${mb(audioBytes)})?\n\nTranscripts stay. Audio can’t be recovered afterwards.`)) return;
      await deleteAllAudio();
      notes.forEach((n) => { n.audioSegments = []; });
      await saveManyNotes(notes);
      toast('All audio deleted');
      router();
    });
  }

  const persistBtn = view.querySelector('#persist-btn');
  if (persistBtn) {
    persistBtn.addEventListener('click', async () => {
      const ok = await requestPersistentStorage();
      toast(ok ? 'Your notes are now protected.' : 'The browser said no for now. Installing the app (Stage 5) usually helps.', 4000);
      router();
    });
  }
}
