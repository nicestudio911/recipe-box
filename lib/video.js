// Reads a recipe from a video file the user uploads (for example a TikTok or Instagram video
// they saved to their phone). ffmpeg pulls out the sound and a few still frames:
//   sound  -> speech-to-text (Groq or OpenAI Whisper, needs GROQ_API_KEY or OPENAI_API_KEY)
//   frames -> Claude reads the text shown on screen, together with the transcript
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_SECONDS = 15 * 60;   // only the first 15 minutes are read
const MAX_FRAMES = 16;

function run(cmd, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    p.on('error', e => { clearTimeout(timer); reject(e); });
    p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(new Error(`${cmd} failed (${code}): ${err.trim().split('\n').pop()}`)); });
  });
}

// Speech-to-text through an OpenAI-compatible /audio/transcriptions endpoint. Null when no key is set.
export function createTranscriber(env = process.env) {
  const groq = env.GROQ_API_KEY, openai = env.OPENAI_API_KEY;
  if (!groq && !openai) return null;
  const base = groq ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1';
  const key = groq || openai;
  const model = env.TRANSCRIBE_MODEL || (groq ? 'whisper-large-v3' : 'gpt-4o-mini-transcribe');
  return async function transcribe(audio, filename = 'audio.mp3') {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: 'audio/mpeg' }), filename);
    form.append('model', model);
    form.append('prompt', 'A cooking video: ingredients, amounts, grams, millilitres, cups, spoons, oven temperatures and cooking times.');
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`Speech-to-text failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return ((await res.json()).text || '').trim();
  };
}

// Splits the uploaded video into a small mp3 of the sound and up to MAX_FRAMES jpg frames.
export async function splitVideo(videoPath, { ffmpeg = 'ffmpeg', ffprobe = 'ffprobe' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rb-video-'));
  try {
    const info = JSON.parse(await run(ffprobe, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', videoPath], 30_000));
    const streams = (info.streams || []).map(s => s.codec_type);
    if (!streams.includes('video') && !streams.includes('audio')) throw Object.assign(new Error('That file does not look like a video.'), { status: 400 });
    const duration = Math.min(Number(info.format?.duration) || 60, MAX_SECONDS);

    let audio = null;
    if (streams.includes('audio')) {
      const out = join(dir, 'audio.mp3');
      // mono, 16 kHz, 32 kbit/s: what speech recognition needs, about 4 MB for 15 minutes
      await run(ffmpeg, ['-v', 'error', '-i', videoPath, '-t', String(MAX_SECONDS), '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-y', out]);
      audio = await readFile(out);
      if (audio.length < 2000) audio = null;
    }

    const frames = [];
    if (streams.includes('video')) {
      // one frame every ~4 seconds, at least 4 and at most MAX_FRAMES, evenly spread
      const count = Math.max(4, Math.min(MAX_FRAMES, Math.round(duration / 4)));
      await run(ffmpeg, ['-v', 'error', '-i', videoPath, '-t', String(duration), '-vf', `fps=${(count / duration).toFixed(5)},scale='min(1024,iw)':-2`,
        '-frames:v', String(count), '-q:v', '4', '-y', join(dir, 'f%03d.jpg')]);
      for (const name of (await readdir(dir)).filter(n => n.endsWith('.jpg')).sort()) {
        frames.push({ mediaType: 'image/jpeg', data: (await readFile(join(dir, name))).toString('base64') });
      }
    }
    return { duration, audio, frames };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function importVideo(videoPath, { structure, transcribe, split = splitVideo, lang = 'en' } = {}) {
  const m = (en, bg) => lang === 'bg' ? bg : en;
  const size = (await stat(videoPath)).size;
  if (!size) throw Object.assign(new Error('No video received'), { status: 400 });
  const { audio, frames } = await split(videoPath);
  let transcript = '';
  const warnings = [];
  if (audio && transcribe) transcript = await transcribe(audio);
  else if (audio) warnings.push(m('Reading speech is not turned on yet, so only the text shown in the video was read.', 'Разпознаването на говор още не е включено, затова прочетохме само текста, показан във видеото.'));
  if (!frames.length && !transcript) throw Object.assign(new Error('We could not find any sound or picture in that video.'), { status: 422 });

  const r = await structure({ transcript, frames, platform: 'Video' });
  if (!r.ingredients.length && !r.steps.length) throw Object.assign(new Error('No recipe found in that video.'), { status: 422 });
  if (r.ingredients.length < 2) warnings.push(m('We could not find a full list of ingredients in this video. Please check the recipe.', 'Не открихме пълен списък с продукти в това видео. Моля, проверете рецептата.'));
  delete r._ai;
  return {
    ...r,
    image: frames.length ? `data:image/jpeg;base64,${frames[Math.floor(frames.length / 2)].data}` : '',
    tags: [...new Set([...(r.tags || []), 'video'])].slice(0, 5),
    _rawText: transcript,
    _warning: warnings.join(' '),
  };
}
