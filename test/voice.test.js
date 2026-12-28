import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../lib/app.js';
import { importVoice, toMp3 } from '../lib/voice.js';

let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

// 5 second webm/opus recording of a tone, like the browser's MediaRecorder makes
function makeRecording() {
  const file = join(mkdtempSync(join(tmpdir(), 'rb-test-')), 'voice.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=5', '-c:a', 'libopus', '-y', file]);
  return file;
}

const recipe = { title: 'Палачинки', description: '', servings: '4', prepTime: null, cookTime: null, totalTime: null,
  ingredients: ['2 яйца', '500 мл прясно мляко', '250 г брашно'], steps: ['Разбийте всичко.', 'Изпечете в тиган.'], tags: ['закуска'], notes: '', _ai: true };
const said = 'Палачинки. Слагам две яйца, половин литър прясно мляко и 250 грама брашно, разбивам и пека в тиган.';

test('importVoice turns a recording into a recipe, with the language spoken as a hint', async () => {
  const seen = {};
  const r = await importVoice({
    file: import.meta.filename, lang: 'bg', speechLang: 'bg',
    convert: async () => Buffer.alloc(5000),
    transcribe: async (audio, opts) => { seen.opts = opts; return said; },
    structure: async args => { seen.args = args; return { ...recipe }; },
  });
  assert.equal(seen.opts.language, 'bg');
  assert.match(seen.opts.prompt, /рецепта/);
  assert.equal(seen.args.transcript, said);
  assert.equal(seen.args.platform, 'Voice dictation');
  assert.equal(r.title, 'Палачинки');
  assert.equal(r._rawText, said);
  assert.ok(r.tags.includes('глас'));
  assert.equal(r._warning, '');
  assert.equal(r._ai, undefined);
});

test('importVoice takes text the browser recognised, and warns about missing parts', async () => {
  const r = await importVoice({ transcript: 'Two eggs, a cup of milk and some flour. That is it.', lang: 'en',
    structure: async args => { assert.equal(args.transcript, 'Two eggs, a cup of milk and some flour. That is it.'); return { ...recipe, steps: [] }; } });
  assert.match(r._warning, /steps/);
  assert.ok(r.tags.includes('voice'));
  await assert.rejects(importVoice({ transcript: 'hm', structure: async () => recipe }), /did not hear a recipe/);
  await assert.rejects(importVoice({ transcript: 'The weather is nice today, see you later.', structure: async () => ({ ...recipe, ingredients: [], steps: [] }) }), /could not find a recipe/);
  await assert.rejects(importVoice({ file: import.meta.filename, transcribe: null, structure: async () => recipe }), /not set up/);
});

test('toMp3 converts a browser recording and refuses a file that is not sound', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const mp3 = await toMp3(makeRecording());
  assert.ok(mp3.length > 2000);
  await assert.rejects(toMp3(import.meta.filename), e => e.status === 400);
});

test('POST /api/import/voice accepts a recording or recognised text', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async t => {
  const calls = [];
  const srv = createApp({ dataDir: ':memory:', mailer: { enabled: false },
    structure: async args => { calls.push(args); return { ...recipe }; },
    transcribe: async (audio, opts) => { assert.ok(audio.length > 2000); assert.equal(opts.language, 'en'); return said; } });
  await new Promise(r => srv.listen(0, r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://localhost:${srv.address().port}`;
  const rec = readFileSync(makeRecording());
  const up = (headers, body = rec) => fetch(base + '/api/import/voice?lang=bg&speech=en', { method: 'POST', headers: { 'X-Recipe-Upload': '1', ...headers }, body });

  assert.equal((await up({ 'Content-Type': 'audio/webm' })).status, 401);
  const su = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'voice@example.com', password: 'password1' }) });
  const cookie = su.headers.get('set-cookie').split(';')[0];

  // without our header a non-JSON body is refused (CSRF guard)
  assert.equal((await fetch(base + '/api/import/voice', { method: 'POST', headers: { 'Content-Type': 'audio/webm', cookie }, body: rec })).status, 415);
  assert.equal((await up({ 'Content-Type': 'text/plain', cookie })).status, 400);
  assert.equal((await up({ 'Content-Type': 'audio/webm', cookie }, Buffer.from('not sound'))).status, 400);

  const r = await up({ 'Content-Type': 'audio/webm', cookie });
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.title, 'Палачинки');
  assert.equal(data._rawText, said);
  assert.equal(calls.at(-1).transcript, said);

  const json = await fetch(base + '/api/import/voice?lang=bg&speech=bg', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ transcript: said }) });
  assert.equal(json.status, 200);
  assert.equal((await json.json()).ingredients.length, 3);
  const bad = await fetch(base + '/api/import/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({}) });
  assert.equal(bad.status, 400);
});

test('voice recordings need speech-to-text on the server; recognised text does not', async t => {
  const srv = createApp({ dataDir: ':memory:', mailer: { enabled: false }, transcribe: null, structure: async () => ({ ...recipe }) });
  await new Promise(r => srv.listen(0, r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://localhost:${srv.address().port}`;
  const su = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'v2@example.com', password: 'password1' }) });
  const cookie = su.headers.get('set-cookie').split(';')[0];
  const r = await fetch(base + '/api/import/voice', { method: 'POST', headers: { 'X-Recipe-Upload': '1', 'Content-Type': 'audio/webm', cookie }, body: Buffer.alloc(3000) });
  assert.equal(r.status, 503);
  const j = await fetch(base + '/api/import/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ transcript: said }) });
  assert.equal(j.status, 200);
});
