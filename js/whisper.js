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

   The result is stored on the note as:
     note.whisper = { model, lang, prompt, parts: { [partId]: text }, text, done, createdAt }
*/

import { getAudioBlob, saveNote } from './db.js';
import { audioExtension } from './audio.js';

const API_BASE = 'https://api.groq.com/openai/v1';
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // Groq free-tier upload limit

export const WHISPER_MODELS = {
  'whisper-large-v3': 'Most accurate (recommended for Thai + English)',
  'whisper-large-v3-turbo': 'Faster and uses less of your free limit',
};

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

/** Check a key by asking Groq for its model list (free, uses no audio). */
export async function testGroqKey(key) {
  let res;
  try {
    res = await fetch(`${API_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
  } catch {
    throw new Error('Couldn’t reach Groq. Check your internet connection.');
  }
  if (res.ok) return true;
  if (res.status === 401 || res.status === 403) return false;
  throw new Error(`Groq replied with an error (${res.status}). Try again later.`);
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
 * Build the hint text. Whisper reads at most 224 "tokens" of hint. Thai letters
 * use many more tokens than English, so we estimate and keep it well under that.
 */
export function buildPrompt(note, termsText) {
  const terms = termsText.split(',').map((t) => t.trim()).filter(Boolean);
  const subject = (note.subject || '').trim();
  const start = note.lang === 'th-TH'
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
 * Transcribe every audio part of a note. Calls onProgress({ part, total }) as it goes.
 * Saves progress after each part, so an interrupted run can be continued.
 */
export async function transcribeNote(note, { prompt, onProgress = () => {} }) {
  const key = groqSettings.key;
  if (!key) throw new Error('Add your free Groq key in Settings first.');
  const segments = (note.audioSegments || []).filter((s) => s.bytes > 0);
  if (!segments.length) throw new Error('This lecture has no audio backup to transcribe.');

  const model = groqSettings.model;
  const previous = note.whisper;
  const canContinue = previous && !previous.done && previous.model === model && previous.lang === note.lang;
  if (!canContinue) {
    note.whisper = { model, lang: note.lang, prompt, parts: {}, text: '', done: false, createdAt: Date.now() };
  }
  const whisper = note.whisper;
  whisper.prompt = prompt;

  let missing = 0;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (whisper.parts[segment.id] !== undefined) continue; // already done in an earlier run
    onProgress({ part: i + 1, total: segments.length });

    const blob = await getAudioBlob(segment.id, segment.mimeType);
    if (!blob) { missing++; continue; } // audio isn't on this device (e.g. restored from a backup)
    if (blob.size > MAX_UPLOAD_BYTES) {
      throw new Error(`Part ${i + 1} is larger than Groq’s free 25 MB limit, so it can’t be sent.`);
    }

    whisper.parts[segment.id] = await transcribeAudio(blob, {
      key,
      model,
      language: note.lang.slice(0, 2), // 'th' or 'en'
      prompt,
      filename: `part${i + 1}.${audioExtension(segment.mimeType)}`,
    });
    await saveNote(note); // keep progress in case a later part fails
  }

  whisper.text = segments.map((s) => whisper.parts[s.id]).filter(Boolean).join('\n\n');
  whisper.done = true;
  whisper.createdAt = Date.now();
  await saveNote(note);
  return { missing };
}

/** Send one audio file to Groq Whisper and return clean text. */
async function transcribeAudio(blob, { key, model, language, prompt, filename }) {
  const form = new FormData();
  form.append('file', blob, filename); // the file extension tells Groq the audio format
  form.append('model', model);
  form.append('language', language);
  form.append('response_format', 'verbose_json'); // includes timings, used for paragraphs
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
  return segmentsToText(await res.json());
}

/** Turn Groq's error reply into a message a student can act on. */
async function explainError(res) {
  let message = '';
  try { message = (await res.json()).error.message || ''; } catch { /* no details */ }

  if (res.status === 401) return 'Your Groq key isn’t valid. Check it in Settings.';
  if (res.status === 413) return 'This audio part is too large for Groq’s free limit.';
  if (res.status === 429) {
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

function segmentsToText(data) {
  if (!Array.isArray(data.segments)) return (data.text || '').trim();

  const paragraphs = [];
  let current = '';
  let lastEnd = 0;
  let lastText = '';

  for (const segment of data.segments) {
    const text = (segment.text || '').trim();
    if (!text) continue;

    // Probably silence or noise (the same test OpenAI's own Whisper code uses).
    if (segment.no_speech_prob > 0.6 && segment.avg_logprob < -1) continue;
    // A known made-up phrase on its own.
    if (text.length < 60 && HALLUCINATIONS.some((re) => re.test(text))) continue;
    // Whisper sometimes gets stuck repeating the same line.
    if (text === lastText) continue;
    lastText = text;

    // A pause over 2 seconds, or a long paragraph, starts a new paragraph.
    if (current && (segment.start - lastEnd > 2 || current.length > 500)) {
      paragraphs.push(current);
      current = '';
    }
    current += (current ? ' ' : '') + text;
    lastEnd = segment.end;
  }
  if (current) paragraphs.push(current);
  return paragraphs.join('\n\n');
}

/** The best transcript we have: Whisper's if finished, otherwise the live one. */
export function bestTranscript(note) {
  return note.whisper && note.whisper.done && note.whisper.text ? note.whisper.text : (note.transcript || '');
}
