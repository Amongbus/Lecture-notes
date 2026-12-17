/* whisper.js: an accurate Thai + English transcript from the audio backup.

   It uses Whisper, OpenAI's open-source speech recognition model, hosted for free
   (with daily limits) by Groq. Each student uses their own free Groq key,
   stored only in their browser.

   How it works:
   1. Each 10-minute audio part is uploaded to Groq, one at a time.
   2. Whisper sends back the text in short timed pieces ("segments").
   3. We drop pieces that are probably silence or a known Whisper mistake,
      and join the rest into paragraphs.
   4. Progress is saved after every part. If something fails halfway
      (e.g. the daily limit), tapping the button again carries on.

   Mixed-language mode ("two passes"):
   Whisper writes one language per file. When told "Thai", it skips whole English
   sentences or translates them into Thai. So in mixed mode each part is sent
   twice: once as Thai and once as English. Then we merge, using the timings:
   - English sentences are added where the Thai pass left a gap.
   - Where the Thai pass was clearly guessing and the English pass was sure,
     the English version replaces it.
   This uses about twice as much of the free Groq allowance.

   The result is stored on the note as:
     note.whisper = { model, lang, mixed, terms, parts: { [partId]: text },
                      pending: { [partId]: segments of the first pass },
                      text, done, createdAt }
*/

import { getAudioBlob, saveNote } from './db.js';
import { audioExtension } from './audio.js';

const API_BASE = 'https://api.groq.com/openai/v1';
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // Groq free-tier upload limit

export const WHISPER_MODELS = {
  'whisper-large-v3': 'Most accurate (recommended for Thai + English)',
  'whisper-large-v3-turbo': 'Faster and uses less of your free limit',
};

const LANGUAGE_NAMES = { th: 'Thai', en: 'English' };

/* ---------- Key and model (small settings, kept in this browser only) ---------- */

export const groqSettings = {
  get key() { return localStorage.getItem('groq-key') || ''; },
  set key(value) { value ? localStorage.setItem('groq-key', value) : localStorage.removeItem('groq-key'); },
  get model() {
    const saved = localStorage.getItem('groq-model');
    return WHISPER_MODELS[saved] ? saved : 'whisper-large-v3';
  },
  set model(value) { localStorage.setItem('groq-model', value); },
};

/**
 * Tidy a pasted key: remove spaces, line breaks and quotes that sneak in when
 * copying (Groq keys never contain them).
 */
export function cleanKey(raw) {
  return raw.replace(/[\s"'“”‘’]/g, '');
}

/**
 * Spot common copy mistakes before asking Groq. Returns a message, or '' if it looks fine.
 * A real key starts with "gsk_" and is about 56 characters long.
 */
export function keyProblem(key) {
  if (/[.…*•]/.test(key)) {
    return 'This looks like the shortened key from Groq’s key list (with “…” or dots). '
      + 'Groq only shows the full key once, right after you create it. Create a new key and tap its Copy button.';
  }
  if (!key.startsWith('gsk_')) return 'A Groq key starts with “gsk_”. Check that you copied the whole key.';
  if (key.length < 40) return `This key looks too short (${key.length} characters; a full key is about 56). Copy it again with Groq’s Copy button.`;
  return '';
}

/**
 * Check a key by asking Groq for its model list (free, uses no audio).
 * Returns { ok, message } where message explains a failure.
 */
export async function testGroqKey(key) {
  let res;
  try {
    res = await fetch(`${API_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
  } catch {
    throw new Error('Couldn’t reach Groq. Check your internet connection.');
  }
  if (res.ok) return { ok: true, message: '' };

  let detail = '';
  try { detail = (await res.json()).error.message || ''; } catch { /* no details */ }
  if (res.status === 401) {
    return { ok: false, message: `Groq says: “${detail || 'Invalid API Key'}”. The key was probably cut off or mistyped. Create a new key and use its Copy button.` };
  }
  if (res.status === 403) {
    return { ok: false, message: `Groq refused access (error 403${detail ? `: ${detail}` : ''}). Your Groq account may need verifying, or Groq may be blocked on this network. Try another Wi-Fi or mobile data.` };
  }
  throw new Error(`Groq replied with an error (${res.status}${detail ? `: ${detail}` : ''}). Try again later.`);
}

/* ---------- Free allowance tracking ----------
   Groq's free plan limits how many seconds of audio you can send:
   per hour and per day. Groq has no way for a web page to ask "how much is
   left?", so the app counts what it sends (kept in this browser). When Groq
   says the limit is reached, its message includes the real amount used, and
   we use that to correct our count (e.g. if the key is also used elsewhere).
*/

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MIN_BILLED_SECONDS = 10; // Groq counts every request as at least 10 seconds

export const groqLimits = {
  // Free plan limits as of Dec 2026 (console.groq.com/settings/limits): 1.8K per hour, 7.2K per day.
  get hour() { return Number(localStorage.getItem('groq-limit-hour')) || 1800; },
  set hour(seconds) { localStorage.setItem('groq-limit-hour', String(Math.round(seconds))); },
  get day() { return Number(localStorage.getItem('groq-limit-day')) || 7200; },
  set day(seconds) { localStorage.setItem('groq-limit-day', String(Math.round(seconds))); },
};

function loadUsage() {
  try { return JSON.parse(localStorage.getItem('groq-usage')) || []; } catch { return []; }
}

function storeUsage(list) {
  const cutoff = Date.now() - DAY; // older entries no longer count
  localStorage.setItem('groq-usage', JSON.stringify(list.filter((e) => e.t > cutoff)));
}

/** Remember that we just sent `seconds` of audio. */
function recordUsage(seconds) {
  const list = loadUsage();
  list.push({ t: Date.now(), sec: Math.max(MIN_BILLED_SECONDS, Math.round(seconds)) });
  storeUsage(list);
}

/**
 * How much of the free allowance is used and left, in seconds.
 * Uses rolling windows: "the last 60 minutes" and "the last 24 hours".
 */
export function getUsage() {
  const now = Date.now();
  const list = loadUsage();
  const usedSince = (since) => list.filter((e) => e.t > since).reduce((sum, e) => sum + e.sec, 0);
  const hourUsed = usedSince(now - HOUR);
  const dayUsed = usedSince(now - DAY);
  const hourLimit = groqLimits.hour;
  const dayLimit = groqLimits.day;
  // Hourly allowance comes back as each use turns one hour old.
  const oldestThisHour = list.filter((e) => e.t > now - HOUR).sort((a, b) => a.t - b.t)[0];
  return {
    hourUsed, dayUsed, hourLimit, dayLimit,
    hourLeft: Math.max(0, hourLimit - hourUsed),
    dayLeft: Math.max(0, dayLimit - dayUsed),
    hourFreesAt: oldestThisHour ? oldestThisHour.t + HOUR : null,
  };
}

/** Forget this browser's count (e.g. if it looks wrong). */
export function resetUsage() {
  localStorage.removeItem('groq-usage');
}

/**
 * Groq's limit message looks like:
 * "... on audio seconds per hour (ASH): Limit 1800, Used 1795, Requested 600. Please try again in 9m50s."
 * Use it to correct our count and the saved limits.
 */
function syncUsageFromError(message) {
  const match = message.match(/\((ASH|ASD)\)\s*:?\s*Limit:?\s*(\d+),\s*Used:?\s*(\d+)/i);
  if (!match) return;
  const perHour = match[1].toUpperCase() === 'ASH';
  const limit = Number(match[2]);
  const used = Number(match[3]);
  if (perHour) groqLimits.hour = limit; else groqLimits.day = limit;

  const usage = getUsage();
  const counted = perHour ? usage.hourUsed : usage.dayUsed;
  if (used > counted) {
    const list = loadUsage();
    list.push({ t: Date.now(), sec: used - counted, other: true }); // used elsewhere, or missed
    storeUsage(list);
  }
}

/**
 * Estimate how many seconds of allowance transcribing this note will use.
 * Mixed mode sends each part twice. Parts already done in an unfinished run are skipped.
 */
export function estimateSeconds(note, mixed) {
  const parts = (note.audioSegments || []).filter((s) => s.bytes > 0);
  const w = note.whisper;
  const continuing = w && !w.done && w.model === groqSettings.model && w.lang === note.lang && Boolean(w.mixed) === mixed;
  let total = 0;
  for (const part of parts) {
    if (continuing && w.parts[part.id] !== undefined) continue;
    const passes = mixed ? (continuing && w.pending && w.pending[part.id] ? 1 : 2) : 1;
    total += passes * Math.max(MIN_BILLED_SECONDS, part.durationSec || 0);
  }
  return total;
}

/* ---------- Hint words ("prompt") ---------- */

// Common English words that aren't worth sending as hints.
const STOP_WORDS = new Set(('this that with from have will your what when where which there their about would could '
  + 'should these those then than them they were been being into just like some more very also only okay yeah right '
  + 'because really thing things going know think want here today next page slide').split(' '));

/**
 * Find English terms in the live transcript (e.g. "photosynthesis") to use as hints.
 * Whisper then tends to keep them in English instead of writing them in Thai letters.
 */
export function suggestTerms(note) {
  const counts = new Map();
  const words = (note.transcript || '').match(/[A-Za-z][A-Za-z-]{3,}/g) || [];
  for (const word of words) {
    const lower = word.toLowerCase();
    if (STOP_WORDS.has(lower)) continue;
    counts.set(lower, (counts.get(lower) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([word]) => word);
}

/**
 * Build the hint text for one language ('th' or 'en'). Whisper reads at most
 * 224 "tokens" of hint. Thai letters use many more tokens than English, so we
 * estimate and keep it well under that.
 */
function buildPrompt(note, termsText, language) {
  const terms = (termsText || '').split(',').map((t) => t.trim()).filter(Boolean);
  const subject = (note.subject || '').trim();
  const start = language === 'th'
    ? `บรรยายวิชา${subject ? ` ${subject}` : ''}: `   // "Lecture on <subject>:" written in Thai
    : `Lecture${subject ? ` on ${subject}` : ''}: `;

  let prompt = start;
  for (const term of terms) {
    const next = prompt + (prompt === start ? '' : ', ') + term;
    if (estimateTokens(next) > 180) break;
    prompt = next;
  }
  return prompt === start ? '' : prompt;
}

function estimateTokens(text) {
  const latin = (text.match(/[\x00-\x7F]/g) || []).length;
  return Math.ceil(latin / 3.5 + (text.length - latin) * 2);
}

/* ---------- Transcribing ---------- */

/**
 * Transcribe every audio part of a note.
 *   terms   - English terms typed by the student (comma-separated)
 *   mixed   - true = two passes (main language + the other one), merged
 * Calls onProgress({ part, total, pass }) as it goes. Saves progress after
 * each step, so an interrupted run can be continued.
 */
export async function transcribeNote(note, { terms = '', mixed = false, onProgress = () => {} }) {
  const key = groqSettings.key;
  if (!key) throw new Error('Add your free Groq key in Settings first.');
  const segments = (note.audioSegments || []).filter((s) => s.bytes > 0);
  if (!segments.length) throw new Error('This lecture has no audio backup to transcribe.');

  const model = groqSettings.model;
  const mainLang = note.lang === 'en-US' ? 'en' : 'th';
  const otherLang = mainLang === 'th' ? 'en' : 'th';

  // Carry on from an interrupted run only if the settings are the same.
  const previous = note.whisper;
  const canContinue = previous && !previous.done && previous.model === model
    && previous.lang === note.lang && Boolean(previous.mixed) === mixed;
  if (!canContinue) {
    note.whisper = { model, lang: note.lang, mixed, terms, parts: {}, pending: {}, text: '', done: false, createdAt: Date.now() };
  }
  const whisper = note.whisper;
  whisper.terms = terms;
  whisper.pending = whisper.pending || {};

  let missing = 0;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (whisper.parts[segment.id] !== undefined) continue; // already done in an earlier run

    const blob = await getAudioBlob(segment.id, segment.mimeType);
    if (!blob) { missing++; continue; } // audio isn't on this device (e.g. restored from a backup)
    if (blob.size > MAX_UPLOAD_BYTES) {
      throw new Error(`Part ${i + 1} is larger than Groq’s free 25 MB limit, so it can’t be sent.`);
    }
    const request = (language) => requestSegments(blob, {
      key,
      model,
      language,
      prompt: buildPrompt(note, terms, language),
      filename: `part${i + 1}.${audioExtension(segment.mimeType)}`,
      seconds: segment.durationSec || 0,
    });

    // Pass 1: the lecture's main language (kept if pass 2 fails, so it isn't redone).
    let main = whisper.pending[segment.id];
    if (!main) {
      onProgress({ part: i + 1, total: segments.length, pass: mixed ? LANGUAGE_NAMES[mainLang] : '' });
      main = await request(mainLang);
      if (mixed) {
        whisper.pending[segment.id] = main;
        await saveNote(note);
      }
    }

    // Pass 2 (mixed mode only): the other language, merged in.
    let final = main;
    if (mixed) {
      onProgress({ part: i + 1, total: segments.length, pass: LANGUAGE_NAMES[otherLang] });
      const other = await request(otherLang);
      final = mergePasses(main, other, otherLang);
      delete whisper.pending[segment.id];
    }

    whisper.parts[segment.id] = segmentsToParagraphs(final);
    await saveNote(note); // keep progress in case a later part fails
  }

  whisper.text = segments.map((s) => whisper.parts[s.id]).filter(Boolean).join('\n\n');
  whisper.done = true;
  whisper.pending = {};
  whisper.createdAt = Date.now();
  await saveNote(note);
  return { missing };
}

/** Send one audio file to Groq Whisper and return its cleaned-up timed segments. */
async function requestSegments(blob, { key, model, language, prompt, filename, seconds }) {
  const form = new FormData();
  form.append('file', blob, filename); // the file extension tells Groq the audio format
  form.append('model', model);
  form.append('language', language);
  form.append('response_format', 'verbose_json'); // includes timings and confidence
  form.append('temperature', '0');
  if (prompt) form.append('prompt', prompt);

  let res;
  try {
    res = await fetch(`${API_BASE}/audio/transcriptions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: form,
    });
  } catch {
    throw new Error('Couldn’t reach Groq. Check your internet connection. Your progress is saved; tap again to continue.');
  }
  if (!res.ok) throw new Error(await explainError(res));
  const data = await res.json();
  // Count the allowance used: Whisper reports the audio length ("duration").
  recordUsage(typeof data.duration === 'number' ? data.duration : seconds);
  return cleanSegments(data);
}

/** Turn Groq's error reply into a message a student can act on. */
async function explainError(res) {
  let message = '';
  try { message = (await res.json()).error.message || ''; } catch { /* no details */ }

  if (res.status === 401) return 'Your Groq key isn’t valid. Check it in Settings.';
  if (res.status === 413) return 'This audio part is too large for Groq’s free limit.';
  if (res.status === 429) {
    syncUsageFromError(message);
    const wait = message.match(/try again in ((?:\d+(?:\.\d+)?[hms])+)/i); // e.g. "7m30s"
    return `You’ve reached Groq’s free limit for now${wait ? ` (try again in about ${wait[1]})` : ''}. `
      + 'Your progress is saved. Tap the button again later to continue.';
  }
  return `Groq couldn’t transcribe this (error ${res.status}${message ? `: ${message}` : ''}).`;
}

/* ---------- Cleaning up Whisper's output ---------- */

// Phrases Whisper sometimes "hears" in silence or music (learned from YouTube subtitles).
const HALLUCINATIONS = [
  /ขอบคุณ(ที่|สำหรับการ)รับชม/,
  /ซับ(ไตเติ้ล)?ไทย/,
  /โปรดติดตาม/,
  /กด(ติดตาม|ไลค์|subscribe)/i,
  /thanks? (you )?for watching/i,
  /subtitles? by/i,
  /please subscribe/i,
];

/** Keep only believable segments: { start, end, text, logprob }. */
function cleanSegments(data) {
  if (!Array.isArray(data.segments)) {
    const text = (data.text || '').trim();
    return text ? [{ start: 0, end: 0, text, logprob: 0 }] : [];
  }
  const kept = [];
  let lastText = '';
  for (const s of data.segments) {
    const text = (s.text || '').trim();
    if (!text) continue;
    const logprob = typeof s.avg_logprob === 'number' ? s.avg_logprob : 0;
    // Probably silence or noise (the same test OpenAI's own Whisper code uses).
    if (s.no_speech_prob > 0.6 && logprob < -1) continue;
    // A known made-up phrase on its own.
    if (text.length < 60 && HALLUCINATIONS.some((re) => re.test(text))) continue;
    // Whisper sometimes gets stuck repeating the same line.
    if (text === lastText) continue;
    lastText = text;
    kept.push({ start: s.start || 0, end: s.end || 0, text, logprob });
  }
  return kept;
}

/* ---------- Merging the two passes ---------- */

/** Share of letters in `text` that belong to the language ('th' = Thai script, 'en' = Latin). */
function shareOfLanguage(text, language) {
  const thai = (text.match(/[฀-๿]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const total = thai + latin;
  if (!total) return 0;
  return (language === 'th' ? thai : latin) / total;
}

function overlap(a, b) {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/**
 * Merge the main pass with the other-language pass.
 * - A segment from the other pass is added where the main pass has (almost) no text,
 *   i.e. the main pass skipped that sentence.
 * - It replaces main-pass segments that were very unsure, if it is itself sure.
 * Whisper's timings can stretch a short line over a long pause, so we count a
 * main segment as "covering" only as long as its text could take to say.
 */
function mergePasses(main, other, otherLang) {
  const covering = main.map((s) => {
    const chars = s.text.replace(/\s/g, '').length;
    return { start: s.start, end: Math.min(s.end, s.start + Math.max(2, chars / 5)) };
  });
  const removed = new Set();
  const added = [];

  for (const seg of other) {
    // Only real speech in the other language (not a translation of the main language).
    if (shareOfLanguage(seg.text, otherLang) < 0.7) continue;
    if (seg.logprob < -0.8) continue; // Whisper wasn't sure

    const length = Math.max(0.1, seg.end - seg.start);
    const covered = covering.reduce((sum, c) => sum + overlap(seg, c), 0) / length;

    if (covered < 0.4) {
      added.push(seg); // the main pass skipped this sentence
      continue;
    }

    // The main pass wrote something here, but was it a weak guess (e.g. a translation)?
    const under = main.filter((m) => !removed.has(m) && overlap(m, seg) > 0.5 * Math.max(0.1, m.end - m.start));
    if (under.length && seg.logprob > -0.4 && under.every((m) => m.logprob < -0.8)) {
      under.forEach((m) => removed.add(m));
      added.push(seg);
    }
  }

  return [...main.filter((m) => !removed.has(m)), ...added].sort((a, b) => a.start - b.start);
}

/** Join segments into paragraphs: a pause over 2 seconds, or a long paragraph, starts a new one. */
function segmentsToParagraphs(segments) {
  const paragraphs = [];
  let current = '';
  let lastEnd = 0;
  for (const s of segments) {
    if (current && (s.start - lastEnd > 2 || current.length > 500)) {
      paragraphs.push(current);
      current = '';
    }
    current += (current ? ' ' : '') + s.text;
    lastEnd = Math.max(lastEnd, s.end);
  }
  if (current) paragraphs.push(current);
  return paragraphs.join('\n\n');
}

/** The best transcript we have: Whisper's if finished, otherwise the live one. */
export function bestTranscript(note) {
  return note.whisper && note.whisper.done && note.whisper.text ? note.whisper.text : (note.transcript || '');
}
