# Recipe Box

A recipe app for phone and web, from one codebase (an installable web app).

- **Create and save recipes**: title, photo, servings, times, ingredients, steps, tags, notes.
- **Import from a photo**: take a picture with the camera or upload one or more photos of a cookbook page or a handwritten card. With AI turned on, Claude reads the photos (handwriting too); otherwise text recognition runs on the device (English and Bulgarian). The text is then split into title, ingredients and steps for you to check.
- **Import from a link**: paste a recipe page address. Works with most recipe sites (schema.org data), with a fallback for simpler pages. On Android you can also use Share → Recipe Box from the browser once installed.
- **Social media posts**: YouTube (videos and Shorts), TikTok, Instagram and Facebook links. The recipe is read from the caption or video description; with AI turned on (`ANTHROPIC_API_KEY`), free-form captions are structured by Claude and YouTube subtitles are used for recipes that are only spoken. Instagram and Facebook often share only part of a caption, or nothing for private posts; the app says so and offers "Paste text".
- **Import from a video**: upload a cooking video saved on the phone (for example from TikTok or Instagram, up to 200 MB; the first 15 minutes are read). The server uses ffmpeg to look at 2 frames a second, drop repeats and send up to 32 frames to Claude, so recipe text cards shown for only a second or two are still read. If a speech-to-text key is set (`GROQ_API_KEY` or `OPENAI_API_KEY`), what is said is used too; without one, only the on-screen text is read. Needs `ANTHROPIC_API_KEY`.
- **Dictate a recipe**: tap the microphone and say the dish, the ingredients and how to make it, in Bulgarian or English. Claude picks out the title, ingredients with amounts and the steps, and the recipe opens for review before saving. With `GROQ_API_KEY` or `OPENAI_API_KEY` the phone records the sound and the server transcribes it (Whisper, the language picked in the app is passed as a hint). Without a key, the browser's own speech recognition is used where it exists (Chrome, Edge, Safari), and the user can correct the text before continuing; elsewhere the option is hidden. Needs `ANTHROPIC_API_KEY`.
- **Paste text**: paste a recipe from a message or document.
- Search, tags, favourites, collections, ½×/2×/3× quantity scaling, tick off ingredients and steps, backup and restore.
- **Cooking mode**: one step at a time in big text, screen stays on, kitchen timers started from times found in the steps, and US ⇄ metric unit conversion.
- **Shopping list**, saved to the account.
- **Weekly meal plan**: built but hidden for now; saved plans are kept. To bring it back, set `MEAL_PLAN = true` in `public/js/features.js`, bump `CACHE` in `public/sw.js`, and optionally add the `/#/plan` shortcut back to `public/manifest.webmanifest`.
- **Share a recipe by link**: anyone with the link sees a read-only page and can save a copy to their own account. Sharing can be stopped at any time.
- **Nutrition values**: saved when the photo, link or video gives them; otherwise the app can estimate them per serving (AI).
- **Works offline**: recipes can be opened, added, edited and deleted without a connection; changes sync when it comes back.
- **English and Bulgarian** interface.
- **Accounts**: anyone can sign up with email and password, or with Google when it is set up. Each person's recipes are stored on the server and show up on every device they log in on. A copy stays on the device so recipes still open offline. Recipes saved by version 1 (device only) are offered for upload at first login.
- Account settings: change password (logs out other devices), email confirmation status, log out, download/restore a backup, delete account (removes all their data).
- Forgot password (reset link by email, 1 hour) and email verification after sign-up, when an email service is configured.

## Run it

Needs Node.js 22.5 or newer (uses the built-in SQLite).

```bash
npm install
npm start          # http://localhost:3000
npm test           # parser and API tests
```

### Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` | Folder for the SQLite database (`recipes.db`). Put it on a persistent disk and back it up. |
| `TRUST_PROXY` | off | Set to `1` behind a host's https proxy (Fly.io, Render, Railway, nginx) so secure cookies and rate limits use the real client address |
| `APP_URL` | request host | Public address used in email links, e.g. `https://recipe-box-ivan.fly.dev` |
| `BREVO_API_KEY` or `RESEND_API_KEY`, plus `MAIL_FROM` | off | Email service for verification and password reset (see DEPLOY.md). Without them those features are hidden. |
| `ANTHROPIC_API_KEY` | off | Turns on AI (Claude): reading photos, social media captions and video subtitles, and nutrition estimates. `ANTHROPIC_MODEL` overrides the model (default `claude-opus-5-5`). AI imports are limited to 40 per user per day. |
| `GROQ_API_KEY` | off | Speech-to-text for video imports and dictated recipes with Groq (`whisper-large-v3`, about $0.11 per hour of audio). |
| `OPENAI_API_KEY` | off | Speech-to-text for video imports and dictated recipes with OpenAI (`gpt-4o-mini-transcribe`), used if no Groq key is set. `TRANSCRIBE_MODEL` overrides the model for either. |
| `ALERT_EMAIL` | off | Address that gets an email when the server, an AI import or the app in a browser hits an error (needs the email service). |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | off | Turns on "Continue with Google" (see DEPLOY.md). |
| `YOUTUBE_API_KEY` | off | Reads YouTube descriptions through the official YouTube Data API. Without it the app reads the video page, which YouTube often blocks for servers on regular (non-Shorts) videos (see DEPLOY.md). |
| `BUCKET_NAME` (+ the `AWS_*` values `fly storage create` sets) | off | Off-site database backups with Litestream (see DEPLOY.md). |
| `ANDROID_PACKAGE`, `ANDROID_CERT_SHA256` | off | Serves `/.well-known/assetlinks.json` so the Google Play app opens full screen (see APP-STORES.md). |
| `ALLOW_LOCAL_URLS` | off | Testing only: lets link import open private network addresses |

### Deploy

The app is one small Node process plus a SQLite file, so it needs a host with a **persistent disk**:

```bash
docker build -t recipe-box .
docker run -p 3000:3000 -v recipe-data:/data recipe-box
```

For Fly.io, follow [DEPLOY.md](DEPLOY.md) (`fly.toml` is included). The Dockerfile also works on Render (with a disk at `/data`), Railway (with a volume) or any VPS. The host must give it an https address: phone camera capture, installing to the home screen and secure login cookies all need https.

Then open the address on a phone and choose "Add to Home Screen" (iPhone) or "Install app" (Android).

### Security notes

Passwords are hashed with scrypt; sessions are random tokens in HttpOnly, SameSite cookies (Secure on https), stored hashed. Writes must be same-origin JSON (CSRF protection). Sign-up/log-in, saves and link imports are rate limited, link import requires login and refuses private network addresses, recipe fields are size-limited, and pages are served with a strict Content-Security-Policy.

Email links are one-time tokens stored hashed (verification 7 days, reset 1 hour); a reset ends all sessions. "Forgot password" gives the same answer whether or not the email has an account.

A privacy policy (`/privacy.html`) and terms (`/terms.html`) are included, in English and Bulgarian, and users can download all their data or delete their account in the app's settings.

## How it fits together

- `server.js` + `lib/app.js`: Node server with no framework. Serves the app, the accounts and recipes API (`/api/signup`, `/api/login`, `/api/recipes`…), and `/api/import?url=…`, which fetches a recipe page server side (browsers can't because of CORS), handles old Bulgarian `windows-1251` pages, and blocks private network addresses.
- `lib/store.js`: SQLite tables for users, sessions and recipes; password hashing; input cleaning.
- `lib/extract.js`: turns a page into a recipe (JSON-LD → microdata → headings heuristic).
- `lib/social.js`, `lib/ai.js`: social media imports and the Claude calls (photos, captions, nutrition).
- `lib/video.js`: video imports (ffmpeg, speech-to-text).
- `lib/mail.js`, `lib/alerts.js`, `lib/google.js`, `lib/share-page.js`: email, error alerts, Google sign-in, and the public page for shared recipes.
- `public/js/parse-text.js`: turns OCR or pasted text into a recipe (English and Bulgarian section names and units).
- `public/js/shopping.js`, `planner.js`, `cook.js`, `timers.js`, `units.js`, `i18n.js`: shopping list, meal plan, cooking mode, timers, unit conversion and translations.
- `public/sw.js`: keeps the app's files for offline use (`test/offline.test.js` checks the list is complete).
- `public/js/app.js`, `db.js`: the app UI, the API client and the offline copy.
- Text recognition is [tesseract.js](https://github.com/naptha/tesseract.js), served from `node_modules` (no CDN).
