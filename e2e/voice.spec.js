import { test, expect } from '@playwright/test';
import { createApp } from '../lib/app.js';

// Chromium's fake microphone (a beep) stands in for the user's voice
test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }, permissions: ['microphone'] });

const RECIPE = { title: 'Палачинки', description: '', servings: '4', prepTime: null, cookTime: null, totalTime: null,
  ingredients: ['2 яйца', '500 мл прясно мляко', '250 г брашно'], steps: ['Разбийте всичко.', 'Изпечете в тиган.'], tags: [], notes: '', _ai: true };

async function start(options) {
  const server = createApp({ dataDir: ':memory:', mailer: { enabled: false }, google: null, nutrition: null, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, base: 'http://127.0.0.1:' + server.address().port };
}

async function signUp(page, base) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator('[data-switch]').click();
  await page.fill('input[name=email]', crypto.randomUUID() + '@example.org');
  await page.fill('input[name=password]', 'test-password');
  await page.locator('.auth form button').click();
  await expect(page.locator('#q')).toBeVisible();
}

test('dictate a recipe: record, the server transcribes it, review and save', async ({ page }) => {
  let heard = null, seen = null;
  const { server, base } = await start({
    transcribe: async (audio, opts) => { heard = { bytes: audio.length, ...opts }; return 'Палачинки: две яйца, половин литър мляко, 250 грама брашно. Разбивам и пека.'; },
    structure: async args => { seen = args; return { ...RECIPE }; },
  });
  try {
    await signUp(page, base);
    await page.locator('#tabs .tab-add').click();
    await page.locator('[data-a=voice]').click();
    await page.locator('[data-speech=bg]').click();
    await page.locator('[data-a=mic]').click();
    await expect(page.locator('.mic.on')).toBeVisible();
    await page.waitForTimeout(2500);
    await page.locator('[data-a=mic]').click();
    await expect(page.locator('input[name=title]')).toHaveValue('Палачинки', { timeout: 30_000 });
    expect(heard.bytes).toBeGreaterThan(2000);
    expect(heard.language).toBe('bg');
    expect(seen.platform).toBe('Voice dictation');
    await expect(page.locator('textarea[name=ingredients]')).toHaveValue(/250 г брашно/);
    await page.locator('form.edit button[type=submit]').click();
    await expect(page.locator('[data-action=delete]')).toBeVisible();
    await expect(page.locator('main')).toContainText('2 яйца');
  } finally { server.close(); }
});

test('dictate a recipe with the browser\'s own speech recognition when the server has none', async ({ page }) => {
  let seen = null;
  const { server, base } = await start({ transcribe: null, structure: async args => { seen = args; return { ...RECIPE }; } });
  // A stand-in for the browser's SpeechRecognition that "hears" two phrases
  await page.addInitScript(() => {
    window.SpeechRecognition = class {
      start() {
        const phrases = ['Палачинки с две яйца и мляко', 'разбивам и пека в тиган'];
        phrases.forEach((p, i) => setTimeout(() => {
          const results = phrases.slice(0, i + 1).map(text => Object.assign([{ transcript: text }], { isFinal: true }));
          this.onresult?.({ resultIndex: i, results });
        }, 100 * (i + 1)));
      }
      stop() { setTimeout(() => this.onend?.(), 10); }
      abort() {}
    };
  });
  try {
    await signUp(page, base);
    await page.locator('#tabs .tab-add').click();
    await page.locator('[data-a=voice]').click();
    await page.locator('[data-a=mic]').click();
    await expect(page.locator('.voice-text')).toHaveValue('Палачинки с две яйца и мляко разбивам и пека в тиган');
    await page.locator('[data-a=mic]').click();
    await page.locator('.voice-text').fill('Палачинки с две яйца и мляко, разбивам и пека в тиган.');
    await page.locator('[data-a=done]').click();
    await expect(page.locator('input[name=title]')).toHaveValue('Палачинки', { timeout: 30_000 });
    expect(seen.transcript).toBe('Палачинки с две яйца и мляко, разбивам и пека в тиган.');
  } finally { server.close(); }
});
