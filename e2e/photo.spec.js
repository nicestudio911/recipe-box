import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.js';

const PHOTO = fileURLToPath(new URL('../public/icons/icon-512.png', import.meta.url));
let server, base, aiDown = false;
test.beforeAll(async () => {
  // Fake AI: any photo is this recipe
  const structure = async () => { if (aiDown) throw new Error('401 invalid x-api-key'); return ({ title: 'Мусака', description: '', servings: '4', prepTime: null, cookTime: 40, totalTime: null,
    ingredients: ['500 г кайма'], steps: ['Печете 40 минути.'], tags: [], notes: '', _ai: true,
    nutrition: { source: 'recipe', basis: 'serving', perServing: { kcal: 410, protein_g: 22.5, carbs_g: 31, sugar_g: 5, fat_g: 21.4, saturated_fat_g: 8, fiber_g: 3, salt_g: null } } }); };
  server = createApp({ dataDir: ':memory:', mailer: { enabled: false }, google: null, structure, transcribe: null, nutrition: null });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => server.close());

test.beforeEach(async ({ page }) => {
  aiDown = false;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(base);
  await page.locator('[data-switch]').click();
  await page.fill('input[name=email]', crypto.randomUUID() + '@example.org');
  await page.fill('input[name=password]', 'test-password');
  await page.locator('.auth form button').click();
  await expect(page.locator('#q')).toBeVisible();
  await page.locator('#tabs .tab-add').click();
});

for (const option of ['cam', 'upload']) {
  test(`import a recipe from a photo (${option})`, async ({ page }) => {
    const chooser = page.waitForEvent('filechooser');
    await page.locator(`[data-a=${option}]`).click();
    const picker = await chooser;
    // iPhone browsers lose the chosen photo when the input is not in the page
    expect(await picker.element().evaluate(input => input.isConnected)).toBe(true);
    await picker.setFiles(PHOTO);
    await expect(page.locator('input[name=title]')).toHaveValue('Мусака', { timeout: 15_000 });
    await expect(page.locator('input[type=file]')).toHaveCount(0);
    await page.locator('form.edit button[type=submit]').click();
    await expect(page.locator('main')).toContainText('500 г кайма');
  });
}

test('an unreadable photo on the recipe form shows a message', async ({ page }) => {
  await page.locator('[data-a=manual]').click();
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-act=pick]').click();
  await (await chooser).setFiles({ name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a photo') });
  await expect(page.locator('.toast, #toast')).toContainText('Could not read that image');
});

test('nutrition values from the photo are shown for review and saved', async ({ page }) => {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-a=upload]').click();
  await (await chooser).setFiles(PHOTO);
  await expect(page.locator('label.check')).toContainText('410 kcal');
  await page.locator('form.edit button[type=submit]').click();
  const box = page.locator('section.nutrition');
  await expect(box).toContainText('Values given in the recipe itself.');
  await expect(box).toContainText('21.4 g');
  await expect(box).not.toContainText('Salt'); // the photo did not give it
});

test('when AI reading fails the user is told, and can try again', async ({ page }) => {
  aiDown = true;
  const chooser = page.waitForEvent('filechooser');
  await page.locator('[data-a=upload]').click();
  await (await chooser).setFiles(PHOTO);
  await expect(page.locator('#sheet .status')).toContainText('AI reading is not working right now');
  await expect(page.locator('#sheet [data-a=device]')).toBeVisible();
  expect(page.url()).not.toContain('#/new'); // nothing is filled in with badly read text
  aiDown = false;
  await page.locator('#sheet [data-a=retry]').click();
  await expect(page.locator('input[name=title]')).toHaveValue('Мусака');
});
