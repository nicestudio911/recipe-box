import test from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { createApp } from '../lib/app.js';

globalThis.window = new EventTarget();
globalThis.document = Object.assign(new EventTarget(), { documentElement: {} });
const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
} });
const db = await import('../public/js/db.js');
const server = createApp({ dataDir: ':memory:' });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
test.after(() => server.close());
const base = 'http://127.0.0.1:' + server.address().port;
const request = globalThis.fetch;
let cookie = '';
let offline = false;
let failure;
globalThis.fetch = async (path, options) => {
  if (offline) throw new TypeError('offline');
  if (failure && options.method === 'PUT') return Response.json({ error: 'failed' }, { status: failure });
  const res = await request(base + path, { ...options, headers: { ...options.headers, cookie } });
  if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
  return res;
};
const credentials = email => ({ email, password: 'a-test-password' });

test('stale edits and deletes cannot overwrite a newer recipe or recreate a deleted one', async () => {
  await db.signUp(credentials('versions@example.org'));
  const r = await db.saveRecipe({ title: 'First' });
  const fresh = await db.saveRecipe({ ...r, title: 'New' });
  await assert.rejects(db.saveRecipe(r), { status: 409 });
  await assert.rejects(db.deleteRecipe(r.id, r.updatedAt), { status: 409 });
  assert.equal((await db.allRecipes())[0].title, 'New');
  await db.deleteRecipe(fresh.id, fresh.updatedAt);
  await assert.rejects(db.saveRecipe(fresh), { status: 409 });
});

test('retry errors, logout, session changes and list ownership', async () => {
  const a = credentials('one@example.org');
  const owner = await db.signUp(a);
  offline = true;
  await db.saveRecipe({ title: 'Private' });
  db.saveList('shopping', { items: [{ id: 'one', text: 'Pear' }] });
  offline = false;
  failure = 503;
  await assert.rejects(db.logOut(), /pending/);
  assert.equal(await db.pendingCount(), 2);
  failure = null;
  await db.signUp(credentials('two@example.org'));
  assert.equal(await db.pendingCount(), 0);
  assert.deepEqual(await db.allRecipes(), []);
  assert.deepEqual((await db.getList('shopping')).items, []);
  const wrong = await fetch('/api/recipes', { method: 'GET', headers: { 'X-Account-Id': owner.id } });
  assert.equal(wrong.status, 401);
  await db.logIn(a);
  assert.equal((await db.allRecipes())[0].title, 'Private');
  assert.equal((await db.getList('shopping')).items[0].text, 'Pear');
  assert.equal(await db.pendingCount(), 0);
  await db.logOut();
});

test('offline edit conflict keeps both versions', async () => {
  await db.signUp(credentials('conflict@example.org'));
  const recipe = await db.saveRecipe({ title: 'Original' });
  offline = true;
  await db.saveRecipe({ ...recipe, title: 'Local' });
  offline = false;
  await db.api('/api/recipes/' + recipe.id, { method: 'PUT', body: { ...recipe, title: 'Remote' } });
  const list = await db.allRecipes();
  assert.deepEqual(list.map(r => r.title).sort(), ['Conflict copy — Local', 'Remote']);
  assert.equal(await db.pendingCount(), 0);
});

test('paged library omits inline photos and keeps them through editing', async () => {
  await db.signUp(credentials('pages@example.org'));
  const image = 'data:image/png;base64,QUJD';
  for (let i = 0; i < 41; i++) await db.saveRecipe({ title: String(i), image });
  const page = await db.api('/api/recipes?after=');
  assert.equal(page.recipes.length, 40);
  assert.ok(page.next);
  assert.equal(JSON.stringify(page).includes('base64'), false);
  const list = await db.allRecipes();
  assert.equal(new Set(list.map(r => r.id)).size, 41);
  assert.equal(await (await fetch(list[0].image, { method: 'GET' })).text(), 'ABC');
  assert.equal((await db.saveRecipe({ ...list[0], favorite: true })).image, image);
});
