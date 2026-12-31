import { test, expect } from '@playwright/test';
import { createApp } from '../lib/app.js';

let server, base;
test.beforeAll(async () => {
  server = createApp({ dataDir: ':memory:', mailer: { enabled: false }, google: null, structure: null, nutrition: null });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.afterAll(() => server.close());

async function register(page) {
  await page.goto(base);
  await page.locator('[data-switch]').click();
  await page.fill('input[name=email]', crypto.randomUUID() + '@example.org');
  await page.fill('input[name=password]', 'test-password');
  await page.locator('.auth form button').click();
  await expect(page.locator('#q')).toBeVisible();
}

async function createRecipe(page, title) {
  await page.locator('#tabs .tab-add').click();
  await page.locator('[data-a=manual]').click();
  await page.fill('input[name=title]', title);
  await page.locator('form.edit button[type=submit]').click();
  await expect(page.locator('[data-action=delete]')).toBeVisible();
}

test('mobile signup, create, delete and recover from trash', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  await createRecipe(page, 'Pear tart');
  page.once('dialog', dialog => dialog.accept());
  await page.locator('[data-action=delete]').click();
  await expect(page.locator('#q')).toBeVisible();
  await expect(page.locator('.card')).toHaveCount(0);
  await page.locator('#settings-link').click();
  await page.locator('[data-act=trash]').click();
  await page.locator('[data-restore]').click();
  await expect(page.locator('[data-action=delete]')).toBeVisible();
  await page.reload();
  await expect(page.getByText('Pear tart', { exact: true })).toBeVisible();
});

test('offline recipe reaches the server after reconnecting', async ({ page, context }) => {
  await register(page);
  await context.setOffline(true);
  await createRecipe(page, 'Offline soup');
  const sent = page.waitForResponse(r => r.request().method() === 'PUT' && r.ok());
  await context.setOffline(false);
  await sent;
  const response = await page.request.get(base + '/api/recipes');
  expect((await response.json()).recipes[0].title).toBe('Offline soup');
});

test('cards show names of up to 50 characters in full and shorten longer ones', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  const fits = 'Пилешка супа с домашна юфка, картофки и пресен лук';
  const long = 'Печено агнешко с пресни картофи, спанак, лук и много джоджен';
  for (const title of [fits, long, 'Баница']) {
    expect((await page.request.post(base + '/api/recipes', { data: { title } })).ok()).toBe(true);
  }
  await page.reload();
  await expect(page.locator('.card h3', { hasText: 'Пилешка' })).toHaveText(fits);
  const short = await page.locator('.card h3', { hasText: 'Печено' }).textContent();
  expect([...short].length).toBeLessThanOrEqual(50);
  expect(short.endsWith('…')).toBe(true);
  for (const h of await page.locator('.card h3').all()) {
    expect(await h.evaluate(e => e.scrollWidth <= e.clientWidth && e.getBoundingClientRect().bottom <= e.closest('.card').getBoundingClientRect().bottom)).toBe(true);
  }
  await page.locator('.card', { hasText: 'Печено' }).click();
  await expect(page.locator('h1', { hasText: long })).toBeVisible();
});

test('the home page shows three recipes per row', async ({ page }) => {
  await register(page);
  for (const title of ['One', 'Two', 'Three', 'Averyveryveryverylongrecipenamewithoutanyspaces']) {
    expect((await page.request.post(base + '/api/recipes', { data: { title } })).ok()).toBe(true);
  }
  for (const width of [320, 390, 600, 1100]) {
    await page.setViewportSize({ width, height: 844 });
    await page.reload();
    await expect(page.locator('.card')).toHaveCount(4);
    const boxes = await page.locator('.card').evaluateAll(els => els.map(e => e.getBoundingClientRect().toJSON()));
    expect(boxes[1].top).toBe(boxes[0].top);
    expect(boxes[2].top).toBe(boxes[0].top);
    expect(boxes[3].top).toBeGreaterThan(boxes[0].top);
    expect(Math.abs(boxes[2].width - boxes[0].width)).toBeLessThan(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test('a recipe without a photo shows the soup bowl', async ({ page }) => {
  await register(page);
  const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  for (const data of [{ title: 'Plain soup' }, { title: 'Photo soup', image: photo }]) {
    expect((await page.request.post(base + '/api/recipes', { data })).ok()).toBe(true);
  }
  await page.reload();
  await expect(page.locator('.card', { hasText: 'Plain soup' }).locator('.thumb svg.soup')).toBeVisible();
  await expect(page.locator('.card', { hasText: 'Photo soup' }).locator('.thumb img')).toHaveCount(1);
  await expect(page.locator('.card', { hasText: 'Photo soup' }).locator('.soup')).toHaveCount(0);
});

test('library loads 40 at a time and search finds an older recipe', async ({ page }) => {
  await register(page);
  for (let i = 0; i < 41; i++) {
    const response = await page.request.post(base + '/api/recipes', { data: { title: 'Meal ' + i } });
    expect(response.ok()).toBe(true);
  }
  const batches = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.searchParams.has('ids')) batches.push(url.searchParams.get('ids').split(',').length);
  });
  await page.reload();
  await expect(page.locator('.card')).toHaveCount(40);
  expect(batches).toEqual([40]);
  await page.getByText('Show more').click();
  await expect(page.locator('.card')).toHaveCount(41);
  expect(batches).toEqual([40, 1]);
  await page.reload();
  await page.fill('#q', 'Meal 0');
  await expect(page.locator('.card')).toHaveCount(1);
  await expect(page.locator('.card')).toContainText('Meal 0');
  expect(batches).toEqual([40, 1]);
});

test('temporary write failure retries without a reconnect', async ({ page }) => {
  await register(page);
  let failed = false;
  await page.route('**/api/recipes/*', async route => {
    if (!failed && route.request().method() === 'PUT') {
      failed = true;
      return route.fulfill({ status: 503, json: { error: 'Temporary outage' } });
    }
    await route.continue();
  });
  await createRecipe(page, 'Retry soup');
  expect(failed).toBe(true);
  await expect.poll(async () => {
    const response = await page.request.get(base + '/api/recipes');
    return (await response.json()).recipes.length;
  }, { timeout: 10000 }).toBe(1);
});

test('the Add new button in the bottom bar opens the add menu from any tab', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  const add = page.locator('#tabs .tab-add');
  await expect(page.locator('main [data-action=add]')).toHaveCount(0); // the bottom bar is the only add button
  await expect(add).toHaveText(/Add new/);
  await page.locator('#tabs [data-tab=shopping]').click();
  await expect(page.locator('form.add-item')).toBeVisible();
  await add.click();
  await expect(page.locator('.add-options')).toBeVisible();
  await page.locator('[data-a=manual]').click();
  await expect(page.locator('form.edit')).toBeVisible();
  await page.goto(base + '/#/');
  await page.locator('#lang-btn').click();
  await expect(add).toHaveText(/Добави нова/);
});

test('the meal plan is hidden while switched off, and saved plans are kept', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await register(page);
  const plan = { days: { '2026-12-28': [{ id: 'm1', recipeId: '', text: 'Leftovers' }] } };
  expect((await page.request.put(base + '/api/lists/plan', { data: plan, headers: { origin: base } })).ok()).toBe(true);
  await createRecipe(page, 'Pear tart');
  await expect(page.locator('[data-action=shop]')).toBeVisible();
  await expect(page.locator('[data-action=plan]')).toHaveCount(0);
  await expect(page.locator('#tabs a:visible')).toHaveCount(2);
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/recipe.png' });
  // Old bookmarks and home screen shortcuts land on the recipe list
  await page.goto(base + '/#/plan');
  await expect(page.locator('#q')).toBeVisible();
  await expect(page).toHaveURL(base + '/#/');
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/list.png' });
  const saved = await (await page.request.get(base + '/api/lists/plan')).json();
  expect(JSON.stringify(saved)).toContain('Leftovers');
});
