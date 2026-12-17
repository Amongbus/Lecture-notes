# LectureNote

A free lecture note-taking web app for phones. Tap **Record**, and the app writes a live transcript of the lecture in Thai or English. Everything is saved in your browser. There are no accounts and no server.

## What's in Stage 1
- Live transcription in Thai (ไทย) or English, using the browser's free Web Speech API. You can switch language while recording.
- Recognition restarts by itself when the browser stops it, so long lectures keep going.
- Keeps the screen on while recording, using the Screen Wake Lock API.
- Saves to IndexedDB automatically: every few seconds, and whenever you leave the app.
- Library with title, subject, date, length and search.
- Backup: download all notes as one `.json` file and restore them later. The file holds text only, not audio.
- **Audio backup** (on by default): records the real sound alongside the transcript.
  - Saved in 10-second pieces, so a crash loses at most about 10 seconds.
  - Play or download each part (.m4a on iPhone, .webm in Chrome) from the lecture's page.
  - About 15–30 MB per hour.
  - If live transcription fails, the audio keeps recording ("audio only" mode).
  - Audio is split into parts of up to 10 minutes, so each file stays small.
- **Accurate transcript (free Whisper):** after the lecture, the audio parts are sent to the open-source Whisper model on Groq's free service.
  - Gives better Thai + English results than the live transcript.
  - Each student pastes their own free key from console.groq.com/keys in Settings. It's stored only in their browser.
  - Optional "English terms" hints help Whisper keep words like *photosynthesis* in English.
  - **Mixed-language mode** ("Lecture also has whole sentences in English"):
    - Each part is transcribed twice, once as Thai and once as English, and the two are merged by timing.
    - English sentences the Thai pass skipped are filled in.
    - Uses about twice the free allowance.
  - Progress is saved after each part. If the free daily limit is reached, tap again later to continue.
  - The free plan has daily limits (check console.groq.com/settings/limits).

## Files
```
index.html          the page shell (top bar, screen area, bottom nav)
css/styles.css      all styling (colours are variables at the top)
js/app.js           screens + recording flow (start here)
js/recorder.js      speech recognition, auto-restart, wake lock, browser check
js/audio.js         audio backup (MediaRecorder, saved in 10-second pieces, 10-minute parts)
js/whisper.js       accurate transcript via Groq Whisper (upload, clean-up, resume)
js/db.js            IndexedDB: save / load / delete notes
js/backup.js        backup export + import
js/utils.js         small helpers (dates, escaping, copy, download)
```

## Put it online with GitHub Pages (free, HTTPS)
1. Create a free account at github.com.
2. Click **+ → New repository**. Name it `lecture-notes`, make it **Public**, then click **Create repository**.
3. Click **uploading an existing file**. Drag in **everything inside this folder** (`index.html`, `css`, `js`, `README.md`), then click **Commit changes**.
4. Go to **Settings → Pages**. Under "Build and deployment", set **Source: Deploy from a branch**, **Branch: main**, folder **/ (root)**, then click **Save**.
5. After about 1 minute your app is at `https://YOUR-USERNAME.github.io/lecture-notes/`.

To update the app later, upload the changed files the same way. Pages refreshes within a minute or two.

## Supported browsers
| Browser | Live transcription |
|---|---|
| Chrome on Android | ✅ Best |
| Chrome / Edge on a computer | ✅ |
| Safari on iPhone (iOS 14.5+) | ⚠️ Works. Dictation must be on. Restarts more often. |
| Chrome / Firefox on iPhone | ❌ Use Safari |
| Firefox (computer) | ❌ You can still read saved notes |

Speech is turned into text by Google (in Chrome) or Apple (in Safari). Recording needs internet, and the audio is sent to them.
