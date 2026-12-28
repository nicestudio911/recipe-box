import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';

const VIDEO = fileURLToPath(new URL('./fixtures/recipe-cards.mp4', import.meta.url)); // 8 text cards, 1.5 s each
let server, base, seen;
test.beforeAll(async () => {
  // Fake AI: records what it was given and returns a recipe
  const structure = async args => { seen = args; return { title: 'Баница', description: '', servings: '6', prepTime: null, cookTime: 40, totalTime: null,
    ingredients: ['400 г кори', '3 яйца'], steps: ['Печете 40 минути.'], tags: [], notes: '', _ai: true }; };
  server = createApp({ dataDir: ':memory:', mailer: { enabled: false }, google: null, structure, transcribe: null, nutrition: null });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => server.close());

test('import a recipe from a video file and save it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator('[data-switch]').click();
  await page.fill('input[name=email]', crypto.randomUUID() + '@example.org');
  await page.fill('input[name=password]', 'test-password');
  await page.locator('.auth form button').click();
  await expect(page.locator('#q')).toBeVisible();

  await page.locator('#tabs .tab-add').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-a=video]').click();
  await (await chooser).setFiles(VIDEO);
  await expect(page.locator('input[name=title]')).toHaveValue('Баница', { timeout: 30_000 });
  expect(seen.frames.length).toBe(8);
  expect(seen.transcript).toBe('');
  await page.locator('form.edit button[type=submit]').click();
  await expect(page.locator('[data-action=delete]')).toBeVisible();
  await expect(page.locator('main')).toContainText('3 яйца');
});
