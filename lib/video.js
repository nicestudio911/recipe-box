// Reads a recipe from a video file the user uploads (for example a TikTok or Instagram video
// they saved to their phone). ffmpeg pulls out the sound and a few still frames:
//   sound  -> speech-to-text (Groq or OpenAI Whisper, needs GROQ_API_KEY or OPENAI_API_KEY)
//   frames -> Claude reads the text shown on screen (recipe cards, captions burned into the video),
//             together with the transcript when speech-to-text is set up
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const MAX_SECONDS = 15 * 60;   // only the first 15 minutes are read
const MAX_FRAMES = 32;   // frames sent to Claude
const MAX_CANDIDATES = 600; // changed frames looked at before picking MAX_FRAMES of them

export function run(cmd, args, timeoutMs = 120_000) {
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
  return async function transcribe(audio, { prompt, language } = {}) {
    const form = new FormData();
    form.append('file', new Blob([audio], { type: 'audio/mpeg' }), 'audio.mp3');
    form.append('model', model);
    form.append('prompt', prompt || 'A cooking video: ingredients, amounts, grams, millilitres, cups, spoons, oven temperatures and cooking times.');
    if (language) form.append('language', language); // ISO 639-1, e.g. "bg"; left out, the service detects it
    const res = await fetch(`${base}/audio/transcriptions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`Speech-to-text failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    return ((await res.json()).text || '').trim();
  };
}

// n items spread evenly over the list, first and last included
export function pickEvenly(list, n) {
  if (list.length <= n) return list;
  return Array.from({ length: n }, (_, i) => list[Math.round(i * (list.length - 1) / (n - 1))]);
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
      // Recipes are often shown as text cards for only a second or two. Look at 2 frames a second,
      // keep only frames that differ from the one before (mpdecimate), then spread MAX_FRAMES over those.
      await run(ffmpeg, ['-v', 'error', '-i', videoPath, '-t', String(duration),
        '-vf', "fps=2,mpdecimate=hi=1536:lo=512:frac=0.2,scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        '-fps_mode', 'vfr', '-frames:v', String(MAX_CANDIDATES), '-q:v', '4', '-y', join(dir, 'f%04d.jpg')], 240_000);
      const names = (await readdir(dir)).filter(n => n.endsWith('.jpg')).sort();
      for (const name of pickEvenly(names, MAX_FRAMES)) {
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
