// Reads a recipe the user dictates into the app ("From my voice").
// Two ways in:
//   1. a sound recording (webm/ogg/mp4 from the browser's MediaRecorder): ffmpeg makes a small mp3,
//      speech-to-text (Groq or OpenAI Whisper, GROQ_API_KEY or OPENAI_API_KEY) turns it into text
//   2. text the browser already recognised itself (Web Speech API), used when the server has no speech-to-text
// Then Claude picks out the title, ingredients and steps, like for the other imports.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './video.js';

export const MAX_VOICE_BYTES = 50 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 15 * 60;
export const MAX_TRANSCRIPT = 30_000;

// Hints for speech recognition: food words and units in the language spoken
const PROMPTS = {
  bg: 'Диктувам рецепта: продукти, грамове, милилитри, чаени и супени лъжици, чаши, яйца, брашно, сирене, температура на фурната, минути.',
  en: 'I am dictating a recipe: ingredients, grams, millilitres, cups, teaspoons, tablespoons, eggs, flour, oven temperature, minutes.',
};

// Any recording -> mono 16 kHz mp3, what speech recognition needs (about 4 MB for 15 minutes)
export async function toMp3(file, { ffmpeg = 'ffmpeg' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rb-voice-'));
  try {
    const out = join(dir, 'voice.mp3');
    try {
      await run(ffmpeg, ['-v', 'error', '-i', file, '-t', String(MAX_VOICE_SECONDS), '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', '-y', out]);
    } catch (e) {
      throw Object.assign(new Error('That recording could not be read. Please try again.'), { status: 400, cause: e });
    }
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function importVoice({ file, transcript = '', lang = 'en', speechLang, structure, transcribe, convert = toMp3 }) {
  const m = (en, bg) => lang === 'bg' ? bg : en;
  const spoken = speechLang === 'bg' || speechLang === 'en' ? speechLang : undefined;
  let text = String(transcript || '').trim().slice(0, MAX_TRANSCRIPT);
  if (file) {
    if (!transcribe) throw Object.assign(new Error('Speech recognition is not set up on the server.'), { status: 503 });
    if (!(await stat(file)).size) throw Object.assign(new Error('No recording received'), { status: 400 });
    const audio = await convert(file);
    if (audio.length < 2000) throw Object.assign(new Error('The recording is empty. Please try again and speak a little longer.'), { status: 422 });
    text = (await transcribe(audio, { prompt: PROMPTS[spoken || lang] || PROMPTS.en, language: spoken })).trim();
  }
  if (text.length < 10) throw Object.assign(new Error('We did not hear a recipe. Please try again and speak clearly, close to the phone.'), { status: 422 });

  const r = await structure({ transcript: text, platform: 'Voice dictation' });
  if (!r.ingredients.length && !r.steps.length) {
    throw Object.assign(new Error('We could not find a recipe in what you said. Try naming the ingredients with their amounts, then the steps.'), { status: 422 });
  }
  const warnings = [];
  if (!r.ingredients.length) warnings.push(m('We did not hear any ingredients. Please add them.', 'Не чухме продукти. Моля, добавете ги.'));
  if (!r.steps.length) warnings.push(m('We did not hear how to make it. Please add the steps.', 'Не чухме как се приготвя. Моля, добавете стъпките.'));
  delete r._ai;
  return {
    ...r,
    tags: [...new Set([...(r.tags || []), m('voice', 'глас')])].slice(0, 5),
    _rawText: text,
    _warning: warnings.join(' '),
  };
}
