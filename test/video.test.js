import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../lib/app.js';
import { splitVideo, importVideo, createTranscriber, pickEvenly } from '../lib/video.js';

let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

// 8 second test video with a tone, made with ffmpeg
function makeVideo({ sound = true } = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'rb-test-')), sound ? 'clip.mp4' : 'silent.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=8',
    ...(sound ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-shortest'] : []), '-pix_fmt', 'yuv420p', '-y', file]);
  return file;
}

const recipe = { title: 'Баница', description: '', servings: '6', prepTime: null, cookTime: 40, totalTime: null,
  ingredients: ['400 г кори', '3 яйца', '250 г сирене'], steps: ['Разбийте яйцата.', 'Печете 40 минути.'], tags: ['закуска'], notes: '', _ai: true };

test('splitVideo pulls out the sound and spread-out frames', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const { audio, frames, duration } = await splitVideo(makeVideo());
  assert.ok(Math.abs(duration - 8) < 0.5);
  assert.ok(audio.length > 2000, 'mp3 of the sound');
  assert.equal(frames.length, 16, 'the test pattern changes all the time: 2 frames a second are kept');
  assert.equal(frames[0].mediaType, 'image/jpeg');
  const silent = await splitVideo(makeVideo({ sound: false }));
  assert.equal(silent.audio, null);
  assert.ok(silent.frames.length);
});

test('every text card in a video is kept, even ones shown for 1.5 seconds', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async t => {
  const file = join(mkdtempSync(join(tmpdir(), 'rb-test-')), 'cards.mp4');
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=720x1280:d=12:r=30',
      '-vf', "drawtext=text='CARD %{eif\\:floor(t/1.5)\\:d}':fontsize=90:x=100:y=600:fontcolor=black", '-pix_fmt', 'yuv420p', '-y', file]);
  } catch { return t.skip('ffmpeg has no drawtext'); }
  const { frames, audio } = await splitVideo(file);
  assert.equal(audio, null);
  assert.equal(frames.length, 8, 'one frame per card, repeats dropped');
});

test('pickEvenly spreads picks over the list', () => {
  assert.deepEqual(pickEvenly([1, 2, 3], 5), [1, 2, 3]);
  assert.deepEqual(pickEvenly([...Array(10).keys()], 4), [0, 3, 6, 9]);
});

test('importVideo combines speech and on-screen text', async () => {
  const seen = [];
  const r = await importVideo(import.meta.filename, {
    split: async () => ({ audio: Buffer.from('mp3'), frames: [{ mediaType: 'image/jpeg', data: 'F1' }, { mediaType: 'image/jpeg', data: 'F2' }] }),
    transcribe: async () => 'Слагаме три яйца и сирене',
    structure: async args => { seen.push(args); return { ...recipe }; },
  });
  assert.equal(seen[0].transcript, 'Слагаме три яйца и сирене');
  assert.equal(seen[0].frames.length, 2);
  assert.equal(r.title, 'Баница');
  assert.equal(r._rawText, 'Слагаме три яйца и сирене');
  assert.equal(r.image, 'data:image/jpeg;base64,F2');
  assert.ok(r.tags.includes('video'));
  assert.equal(r._warning, '');
  assert.equal(r._ai, undefined);
});

test('importVideo without speech-to-text reads only the screen', async () => {
  const r = await importVideo(import.meta.filename, {
    split: async () => ({ audio: Buffer.from('mp3'), frames: [{ mediaType: 'image/jpeg', data: 'F1' }] }),
    transcribe: null, lang: 'bg',
    structure: async args => { assert.equal(args.transcript, ''); assert.equal(args.frames.length, 1); return { ...recipe }; },
  });
  assert.equal(r._warning, '');
  await assert.rejects(importVideo(import.meta.filename, {
    split: async () => ({ audio: null, frames: [{ mediaType: 'image/jpeg', data: 'F1' }] }),
    structure: async () => ({ ...recipe, ingredients: [], steps: [] }),
  }), /No recipe found/);
});

test('transcriber uses Groq first, then OpenAI, and is off without a key', () => {
  assert.equal(createTranscriber({}), null);
  assert.equal(typeof createTranscriber({ GROQ_API_KEY: 'g' }), 'function');
  assert.equal(typeof createTranscriber({ OPENAI_API_KEY: 'o' }), 'function');
});

test('POST /api/import/video uploads a real video and returns a recipe', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async t => {
  const calls = [];
  const srv = createApp({ dataDir: ':memory:', mailer: { enabled: false },
    structure: async args => { calls.push(args); return { ...recipe }; },
    transcribe: async audio => { assert.ok(audio.length > 2000); return 'три яйца'; } });
  await new Promise(r => srv.listen(0, r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://localhost:${srv.address().port}`;
  const video = readFileSync(makeVideo());
  const up = (headers, body = video) => fetch(base + '/api/import/video?lang=bg', { method: 'POST', headers: { 'X-Recipe-Upload': '1', ...headers }, body });

  assert.equal((await up({ 'Content-Type': 'video/mp4' })).status, 401);
  const su = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'v@example.com', password: 'password1' }) });
  const cookie = su.headers.get('set-cookie').split(';')[0];
  assert.equal((await (await fetch(base + '/api/config')).json()).speechEnabled, true);

  // without our header a non-JSON body is refused (CSRF guard)
  assert.equal((await fetch(base + '/api/import/video', { method: 'POST', headers: { 'Content-Type': 'video/mp4', cookie }, body: video })).status, 415);
  assert.equal((await up({ 'Content-Type': 'text/plain', cookie })).status, 400);
  assert.equal((await up({ 'Content-Type': 'video/mp4', cookie }, Buffer.from('not a video'))).status, 502);

  const r = await up({ 'Content-Type': 'video/mp4', cookie });
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.title, 'Баница');
  assert.equal(data._rawText, 'три яйца');
  assert.match(data.image, /^data:image\/jpeg;base64,/);
  assert.equal(calls.at(-1).transcript, 'три яйца');
  assert.equal(calls.at(-1).frames.length, 16);
});
