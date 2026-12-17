/* recorder.js: live speech-to-text with the browser's free Web Speech API,
   plus "keep the screen on" with the Screen Wake Lock API.

   How speech recognition works:
   - The browser listens through the microphone and sends us text as it hears it.
   - "Interim" text is a quick guess that may still change (we show it in grey).
   - "Final" text is text the browser is sure about; we add it to the transcript.
   - Browsers stop listening on their own: after silence, after about a minute on
     iPhone, or after a network hiccup. We just start again, so a long lecture
     keeps going. (A second or so of speech can be lost at each restart.)

   Note: Chrome sends the audio to Google, and Safari sends it to Apple, to turn it
   into text. That's why it's free, and why it needs an internet connection.
*/

const ua = navigator.userAgent;
export const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/** The browser's speech recognition engine (Chrome and Safari use the "webkit" name). */
export function getSpeechRecognition() {
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

/**
 * Can this browser do live transcription? Returns
 * { supported, message (why not), hint (tip for this device) }.
 */
export function checkSupport() {
  const result = { supported: false, message: '', hint: '' };

  if (!window.isSecureContext) {
    result.message = 'The microphone only works on a secure https:// address. Open the GitHub Pages link instead.';
    return result;
  }

  if (!getSpeechRecognition()) {
    if (isIOS && /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua)) {
      result.message = 'On iPhone, live transcription works in Safari. Please open this page in Safari.';
    } else if (isIOS && isStandalone) {
      result.message = 'Live transcription isn’t available in the Home Screen app on this iOS version. Open the same link in Safari to record.';
    } else if (isIOS) {
      result.message = 'Live transcription needs Safari on iOS 14.5 or newer.';
    } else if (/Firefox/i.test(ua)) {
      result.message = 'Firefox doesn’t support live transcription yet. Please use Chrome or Edge. You can still read your saved notes here.';
    } else {
      result.message = 'This browser doesn’t support live transcription. Please use Chrome (Android or computer) or Safari (iPhone).';
    }
    return result;
  }

  result.supported = true;
  if (isIOS) {
    result.hint = 'iPhone: if recording won’t start, turn on Dictation (Settings › General › Keyboard › Enable Dictation).';
  }
  return result;
}

/* ---------- Timings (in milliseconds) ---------- */
const RESTART_DELAY = 300;       // wait this long before restarting after the browser stops
const MAX_RESTART_DELAY = 5000;  // never wait longer than this between attempts
const STALL_TIMEOUT = 60000;     // no sign of life for 1 minute → force a restart
const START_TIMEOUT = 10000;     // a start that hangs for 10 s → try again

/**
 * LiveTranscriber keeps speech recognition running until stop() is called.
 *
 *   const t = new LiveTranscriber({ lang: 'th-TH', onFinal, onInterim, onStatus, onError });
 *   t.start();   // must be called from a tap, so the browser allows the microphone
 *   t.stop();
 *
 * Callbacks:
 *   onFinal(text)      a new piece of confirmed text
 *   onInterim(text)    the current grey "guess" text ('' to clear it)
 *   onStatus(status)   'listening' | 'reconnecting' | 'paused' | 'stopped'
 *   onError(message)   a problem we can't fix automatically (recording stops)
 */
export class LiveTranscriber {
  constructor({ lang, onFinal, onInterim, onStatus, onError }) {
    this.lang = lang;
    this.onFinal = onFinal;
    this.onInterim = onInterim;
    this.onStatus = onStatus;
    this.onError = onError;

    this.recognition = null;   // the current browser recognition session
    this.wantRunning = false;  // true while the student wants to record
    this.active = false;       // true while the browser is actually listening
    this.starting = false;     // true between start() and the browser confirming
    this.restartTimer = null;
    this.watchdog = null;
    this.quickFails = 0;       // how many sessions in a row ended almost immediately
  }

  start() {
    this.wantRunning = true;
    this._startSession();
    // Every 10 seconds, check that recognition hasn't silently stopped.
    this.watchdog = setInterval(() => this._checkHealth(), 10000);
  }

  stop() {
    this.wantRunning = false;
    clearInterval(this.watchdog);
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.recognition && (this.active || this.starting)) {
      // stop() (not abort()) lets the browser send the last words first; then it fires "end".
      try { this.recognition.stop(); } catch { /* already stopped */ }
    } else {
      this.onStatus('stopped');
    }
  }

  /** Switch language. If listening, restart straight away in the new language. */
  setLanguage(lang) {
    this.lang = lang;
    if (this.recognition && this.active) {
      try { this.recognition.abort(); } catch { /* ignore */ } // "end" fires, then we restart
    }
  }

  /** Called when the app comes back to the screen: restart if we were paused. */
  ensureRunning() {
    if (this.wantRunning && !this.active && !this.starting && !this.restartTimer) {
      this._startSession();
    }
  }

  /** Keep any grey text that never became final (iPhone often does this). */
  flush() {
    if (this.pendingInterim) {
      const text = this.pendingInterim;
      this.pendingInterim = '';
      this.onInterim('');
      this._commit(text);
    }
  }

  /** Disconnect completely; no more callbacks after this. */
  detach() {
    const noop = () => {};
    this.onFinal = this.onInterim = this.onStatus = this.onError = noop;
    this.wantRunning = false;
    clearInterval(this.watchdog);
    clearTimeout(this.restartTimer);
    if (this.recognition) {
      try { this.recognition.abort(); } catch { /* ignore */ }
    }
    this.recognition = null;
  }

  /* ---------- Internal methods ---------- */

  _startSession() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;

    const SpeechRecognition = getSpeechRecognition();
    const rec = new SpeechRecognition();
    rec.lang = this.lang;
    rec.continuous = true;      // keep listening across sentences
    rec.interimResults = true;  // give us grey "guess" text while someone is speaking
    rec.maxAlternatives = 1;

    this.recognition = rec;
    this.starting = true;
    this.sessionFinals = [];    // which result numbers we've already added (per session)
    this.pendingInterim = '';
    this.lastCommitted = '';
    this.sessionStartedAt = Date.now();
    this.lastActivityAt = Date.now();

    // "rec === this.recognition" ignores late events from an old, replaced session.
    rec.onstart = () => {
      if (rec !== this.recognition) return;
      this.starting = false;
      this.active = true;
      this.onStatus('listening');
    };
    rec.onaudiostart = rec.onspeechstart = () => { this.lastActivityAt = Date.now(); };
    rec.onresult = (event) => { if (rec === this.recognition) this._handleResult(event); };
    rec.onerror = (event) => { if (rec === this.recognition) this._handleError(event); };
    rec.onend = () => { if (rec === this.recognition) this._handleEnd(); };

    try {
      rec.start();
    } catch (err) {
      console.warn('Could not start speech recognition:', err);
      this.starting = false;
      this._scheduleRestart();
    }
  }

  _handleResult(event) {
    this.lastActivityAt = Date.now();
    let interim = '';

    for (let i = 0; i < event.results.length; i++) {
      const result = event.results[i];
      const text = result[0].transcript.trim();
      if (result.isFinal) {
        // Only add each final result once.
        if (this.sessionFinals[i] === undefined) {
          this.sessionFinals[i] = text;
          this._commit(text);
        }
      } else if (text) {
        interim += (interim ? ' ' : '') + text;
      }
    }

    this.pendingInterim = interim;
    this.onInterim(interim);
  }

  /** Add confirmed text, skipping the repeats some Android phones send. */
  _commit(text) {
    if (!text) return;
    const last = this.lastCommitted;
    if (text === last) return; // exact repeat
    if (last && text.startsWith(last)) {
      // Android sometimes resends the whole sentence plus the new words: keep only the new part.
      const extra = text.slice(last.length).trim();
      this.lastCommitted = text;
      if (extra) this.onFinal(extra);
      return;
    }
    this.lastCommitted = text;
    this.onFinal(text);
  }

  _handleError(event) {
    const error = event.error;

    // Normal events: silence, or we stopped it ourselves. "end" fires next and we restart.
    if (error === 'no-speech' || error === 'aborted') return;
    if (error === 'network') { this.onStatus('reconnecting'); return; }
    // When the app is in the background the browser blocks the mic. We resume when it's back.
    if (document.hidden) return;

    const messages = {
      'not-allowed': 'Microphone access is blocked. Allow the microphone for this site in your browser settings, then try again.',
      'service-not-allowed': isIOS
        ? 'Speech recognition is turned off. Turn on Dictation (Settings › General › Keyboard › Enable Dictation), then try again.'
        : 'Speech recognition isn’t allowed here. Check that the microphone is allowed for this site.',
      'audio-capture': 'No microphone was found, or another app is using it.',
      'language-not-supported': 'This browser can’t recognise the selected language. Try the other language or a different browser.',
    };

    if (messages[error]) {
      this.wantRunning = false; // can't fix this automatically: stop
      this.onError(messages[error]);
    } else {
      console.warn('Speech recognition error:', error);
    }
  }

  _handleEnd() {
    this.active = false;
    this.starting = false;
    this.flush();

    if (!this.wantRunning) { this.onStatus('stopped'); return; }
    if (document.hidden) { this.onStatus('paused'); return; } // restarts when the app is visible again
    this._scheduleRestart();
  }

  /** Restart soon. If sessions keep failing instantly, wait longer each time (up to 5 s). */
  _scheduleRestart() {
    const lasted = Date.now() - this.sessionStartedAt;
    this.quickFails = lasted < 1500 ? this.quickFails + 1 : 0;
    const delay = Math.min(RESTART_DELAY * 2 ** this.quickFails, MAX_RESTART_DELAY);
    if (this.quickFails > 2) this.onStatus('reconnecting');

    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.wantRunning && !document.hidden) this._startSession();
    }, delay);
  }

  /** Safety net for browsers that stop without telling us. */
  _checkHealth() {
    if (!this.wantRunning || document.hidden) return;
    const now = Date.now();

    if (this.active && now - this.lastActivityAt > STALL_TIMEOUT) {
      try { this.recognition.abort(); } catch { /* ignore */ } // "end" fires, then we restart
    } else if (this.starting && now - this.sessionStartedAt > START_TIMEOUT) {
      const stuck = this.recognition;
      this.recognition = null; // ignore anything the stuck session sends later
      this.starting = false;
      try { stuck.abort(); } catch { /* ignore */ }
      this._scheduleRestart();
    } else if (!this.active && !this.starting && !this.restartTimer) {
      this._startSession();
    }
  }
}

/* ---------- Keep the screen on (Screen Wake Lock API) ---------- */

let wakeLock = null;

export function wakeLockSupported() {
  return 'wakeLock' in navigator;
}

/** Stop the screen from sleeping. Returns true if it worked. */
export async function keepScreenOn() {
  if (!wakeLockSupported()) return false;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
    return true;
  } catch (err) {
    // Fails if the page is hidden, or the battery saver is on.
    console.warn('Wake lock failed:', err);
    return false;
  }
}

/** Let the screen sleep normally again. */
export async function allowScreenSleep() {
  if (wakeLock) {
    try { await wakeLock.release(); } catch { /* ignore */ }
    wakeLock = null;
  }
}
