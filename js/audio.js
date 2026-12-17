/* audio.js: audio backup. Records the real sound of the lecture alongside the
   live transcript, so nothing is lost if speech recognition misses words.

   How it works:
   - getUserMedia() opens the microphone.
   - MediaRecorder compresses the sound (AAC/.m4a on iPhone, Opus/.webm in Chrome).
   - Every 10 seconds it hands us a piece ("chunk"), which we save to IndexedDB
     straight away. If the browser closes suddenly, at most ~10 s is lost.
   - The sound is split into "parts" (segments) of at most 10 minutes. Each part
     is its own small file (a few MB), which keeps it under Groq Whisper's 25 MB
     upload limit. A new part also starts after the phone cut the microphone
     (switching apps, a call), or when you tap "Continue recording".
*/

import { saveAudioChunk } from './db.js';
import { isIOS } from './recorder.js';
import { uid } from './utils.js';

const CHUNK_MS = 10000;  // save a piece every 10 seconds
const PART_MS = 10 * 60 * 1000; // start a new part every 10 minutes
const BITRATE = 32000;   // 32 kbps is plenty for speech (browsers may use more)

/** Can this browser record audio? (Safari on iOS 14.3+, Chrome, Edge, Firefox.) */
export function audioBackupSupported() {
  return Boolean(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

/** Pick an audio format. iPhone gets .m4a first, because it plays everywhere on iOS. */
function pickMimeType() {
  const options = isIOS
    ? ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']
    : ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  if (!MediaRecorder.isTypeSupported) return '';
  return options.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

/** File extension for a download, from the audio format. */
export function audioExtension(mimeType = '') {
  if (mimeType.includes('mp4')) return 'm4a';
  if (mimeType.includes('ogg')) return 'ogg';
  return 'webm';
}

/**
 * AudioBackup records into note.audioSegments and saves the sound to IndexedDB.
 *
 *   const audio = new AudioBackup({ note, onChange, onError });
 *   await audio.start();   // asks for the microphone
 *   await audio.stop();    // waits until the last piece is saved
 */
export class AudioBackup {
  constructor({ note, onChange = () => {}, onError = () => {} }) {
    this.note = note;
    this.onChange = onChange;   // something changed (size, recording on/off)
    this.onError = onError;     // a problem worth telling the student about
    this.stream = null;         // the microphone
    this.recorder = null;       // the MediaRecorder for the current part
    this.segment = null;        // info about the current part
    this.wanted = false;        // true while the student wants audio recorded
    this.busy = false;          // true while (re)starting, so we don't start twice
    this.pendingSaves = new Set();
    this.partTimer = null;      // starts the next 10-minute part
  }

  get isRecording() {
    return Boolean(this.recorder && this.recorder.state === 'recording');
  }

  async start() {
    this.wanted = true;
    await this._startSegment();
  }

  /** Stop recording and wait for the last piece to be saved. */
  async stop() {
    this.wanted = false;
    clearTimeout(this.partTimer);
    await this._stopSegment();
    this._releaseMic();
  }

  /** Ask for the latest piece right now (used when the app is about to be hidden). */
  flush() {
    if (this.isRecording) {
      try { this.recorder.requestData(); } catch { /* not supported: fine */ }
    }
  }

  /** Back in the app: if the phone cut the microphone while we were away, start a new part. */
  async ensureRunning() {
    if (!this.wanted || this.busy || document.hidden) return;
    if (this.isRecording && this._micIsLive()) return;
    this.busy = true;
    try {
      await this._stopSegment();
      await this._startSegment();
    } catch (err) {
      console.warn('Audio backup restart failed:', err);
      this.onError('The audio backup stopped and couldn’t restart. The live transcript continues.');
    } finally {
      this.busy = false;
    }
  }

  /* ---------- Internal methods ---------- */

  /** Every 10 minutes: close the current part and immediately start the next one. */
  async _nextPart() {
    if (!this.wanted || this.busy || !this.isRecording || !this._micIsLive()) return;
    this.busy = true;
    try {
      const closing = this._stopSegment(); // finishes saving in the background
      await this._startSegment();          // same microphone, so the gap is tiny
      await closing;
    } catch (err) {
      console.warn('Could not start the next audio part:', err);
      this.onError('The audio backup stopped. The live transcript continues.');
    } finally {
      this.busy = false;
    }
  }

  async _startSegment() {
    if (!this._micIsLive()) {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // If the phone takes the mic away (a call, Siri...), start again when possible.
      this.stream.getAudioTracks().forEach((track) => {
        track.addEventListener('ended', () => this.ensureRunning());
      });
    }
    if (!this.wanted) { this._releaseMic(); return; } // stopped while we were waiting for the mic

    const mimeType = pickMimeType();
    const options = { audioBitsPerSecond: BITRATE };
    if (mimeType) options.mimeType = mimeType;
    const recorder = new MediaRecorder(this.stream, options);

    const segment = {
      id: uid(),
      mimeType: recorder.mimeType || mimeType || 'audio/webm',
      startedAt: Date.now(),
      durationSec: 0,
      bytes: 0,
    };
    let seq = 0;

    recorder.ondataavailable = (event) => {
      if (!event.data || !event.data.size) return;
      segment.bytes += event.data.size;
      segment.durationSec = Math.round((Date.now() - segment.startedAt) / 1000);
      const save = saveAudioChunk({ noteId: this.note.id, segmentId: segment.id, seq: seq++, blob: event.data })
        .catch((err) => {
          console.error('Audio save failed', err);
          this.onError('Could not save audio. Your phone may be low on storage.');
        })
        .finally(() => this.pendingSaves.delete(save));
      this.pendingSaves.add(save);
      this.onChange();
    };
    recorder.onerror = (event) => console.warn('Audio recorder error:', event.error || event);

    recorder.start(CHUNK_MS);
    if (!Array.isArray(this.note.audioSegments)) this.note.audioSegments = [];
    this.note.audioSegments.push(segment);
    this.recorder = recorder;
    this.segment = segment;
    clearTimeout(this.partTimer);
    this.partTimer = setTimeout(() => this._nextPart(), PART_MS);
    this.onChange();
  }

  _stopSegment() {
    const recorder = this.recorder;
    const segment = this.segment;
    this.recorder = null;
    this.segment = null;
    if (!recorder) return Promise.resolve();

    return new Promise((resolve) => {
      let finished = false;
      const finish = async () => {
        if (finished) return;
        finished = true;
        await Promise.allSettled([...this.pendingSaves]);
        segment.durationSec = Math.round((Date.now() - segment.startedAt) / 1000);
        // A part with no sound saved isn't worth listing.
        if (!segment.bytes) this.note.audioSegments = this.note.audioSegments.filter((s) => s !== segment);
        this.onChange();
        resolve();
      };
      if (recorder.state === 'inactive') { finish(); return; }
      // The last piece arrives (ondataavailable) just before the "stop" event.
      recorder.addEventListener('stop', () => setTimeout(finish, 0), { once: true });
      setTimeout(finish, 3000); // safety net if "stop" never comes
      try { recorder.stop(); } catch { finish(); }
    });
  }

  _micIsLive() {
    return Boolean(this.stream && this.stream.getAudioTracks().some((t) => t.readyState === 'live'));
  }

  /** Turn the microphone off (removes the red/orange mic indicator). */
  _releaseMic() {
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }
}
