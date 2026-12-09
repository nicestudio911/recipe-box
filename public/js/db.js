// Recipes live on the server, per account. A copy is kept on the device (IndexedDB)
// so your recipes still open when you're offline. Changes made offline wait in an
// "outbox" and are sent as soon as the device is back online.
import { t } from './i18n.js';

const DB_NAME = 'recipe-box';
const LEGACY = 'recipes'; // version 1 kept recipes only on the device
const CACHE = 'cache';
const OUTBOX = 'outbox'; // { id, op: 'save' | 'delete', data, at } — one entry per recipe, latest change wins
let dbPromise;
let account;
let listPrefix;
let databaseName = DB_NAME;

// Only the previously remembered owner can inherit the old, unscoped stores.
function selectAccount(user) {
  clearTimeout(retryTimer);
  retryTimer = null;
  retryDelay = 5000;
  const previous = JSON.parse(localStorage.getItem('rb-user') || 'null');
  dbPromise?.then(db => db.close()).catch(() => {});
  if (!localStorage.getItem('rb-storage-owner')) {
    localStorage.setItem('rb-storage-owner', previous?.id || 'unassigned');
  }
  const original = user && localStorage.getItem('rb-storage-owner') === user.id;
  account = user?.id;
  databaseName = original ? DB_NAME : `${DB_NAME}-${account}`;
  listPrefix = original ? 'rb-list-' : `rb-list-${account}-`;
  dbPromise = null;
  localStorage.setItem('rb-user', JSON.stringify(user));
  return user;
}

window.addEventListener('storage', event => {
  if (event.key === 'rb-user' && JSON.parse(event.newValue || 'null')?.id !== account) location.reload();
});

function open(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(LEGACY)) db.createObjectStore(LEGACY, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(CACHE)) db.createObjectStore(CACHE, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(OUTBOX)) db.createObjectStore(OUTBOX, { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(store, mode, fn) {
  if (!account) throw new Error('Please log in');
  const db = await (store === LEGACY ? open(DB_NAME) : (dbPromise ??= open(databaseName)));
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const result = fn(t.objectStore(store));
    t.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
    t.onerror = () => reject(t.error);
  });
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export async function api(path, { method = 'GET', body } = {}) {
  const owner = account;
  const scoped = owner && !['/api/me', '/api/login', '/api/signup', '/api/reset', '/api/config'].includes(path);
  let res;
  try {
    res = await fetch(path, {
      method, credentials: 'same-origin',
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(scoped ? { 'X-Account-Id': owner } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(t('You are offline. Connect to the internet and try again.'), 0);
  }
  const data = await res.json().catch(() => ({}));
  if (scoped && owner !== account) throw new ApiError('Account changed', 401);
  if (!res.ok) throw new ApiError(t(data.error || 'Something went wrong'), res.status);
  return data;
}

// Sends a video file as the raw request body (too big for JSON), with upload progress
export function uploadVideo(file, path, onProgress) {
  const owner = account;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    xhr.setRequestHeader('Content-Type', /^(video|audio)\//.test(file.type) ? file.type : 'video/mp4');
    xhr.setRequestHeader('X-Recipe-Upload', '1');
    if (owner) xhr.setRequestHeader('X-Account-Id', owner);
    xhr.upload.onprogress = e => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.upload.onload = () => onProgress?.(1);
    xhr.onerror = () => reject(new ApiError(t('You are offline. Connect to the internet and try again.'), 0));
    xhr.onload = () => {
      let data = {}; try { data = JSON.parse(xhr.responseText); } catch {}
      if (owner !== account) return reject(new ApiError('Account changed', 401));
      if (xhr.status >= 400) return reject(new ApiError(t(data.error || 'Something went wrong'), xhr.status));
      resolve(data);
    };
    xhr.send(file);
  });
}

// ---------- account ----------
export async function currentUser() {
  try {
    const { user } = await api('/api/me');
    return selectAccount(user);
  } catch (e) {
    if (e.status !== 0) throw e;
    return selectAccount(JSON.parse(localStorage.getItem('rb-user') || 'null'));
  }
}
export const signUp = body => api('/api/signup', { method: 'POST', body }).then(r => selectAccount(r.user));
export const logIn = body => api('/api/login', { method: 'POST', body }).then(r => selectAccount(r.user));
export const resetPassword = body => api('/api/reset', { method: 'POST', body }).then(r => selectAccount(r.user));

export async function logOut() {
  await Promise.all([syncOutbox(), syncLists()]);
  if (await pendingCount()) throw new Error(t('Changes are still pending. Please sync before logging out.'));
  await api('/api/logout', { method: 'POST', body: {} });
  await clearCache(false);
}
export async function deleteAccount() {
  await api('/api/account', { method: 'DELETE' });
  await clearCache(true);
}
async function clearCache(deleting) {
  for (const key of LIST_KEYS) {
    clearTimeout(pushTimers[key]);
    if (deleting || !readLocal(key)?.dirty) localStorage.removeItem(listPrefix + key);
  }
  await tx(CACHE, 'readwrite', s => s.clear());
  if (deleting) await tx(OUTBOX, 'readwrite', s => s.clear());
  selectAccount(null);
}

// ---------- recipes ----------
const byUpdated = list => list.sort((a, b) => b.updatedAt - a.updatedAt);

// The manifest lets returning devices download only new or changed recipes.
export async function library() {
  const owner = account;
  await syncOutbox();
  if (owner !== account) throw new ApiError('Account changed', 401);
  try {
    const index = await api('/api/library');
    const pending = await tx(OUTBOX, 'readonly', s => s.getAll());
    const waiting = new Map(pending.map(item => [item.id, item]));
    const active = index.filter(row => !waiting.has(row.id));
    const valid = new Set(index.map(row => row.id));
    const cached = await tx(CACHE, 'readonly', s => s.getAllKeys());
    await tx(CACHE, 'readwrite', s => {
      for (const id of cached) if (!valid.has(id) && !waiting.has(id)) s.delete(id);
    });
    const recipes = pending.filter(item => item.op === 'save').map(item => ({ ...item.data, _pending: true }));
    const metadata = [...recipes, ...active];
    let loading;
    function more() {
      loading ??= loadBatch().finally(() => { loading = null; });
      return loading;
    }
    async function loadBatch() {
      if (owner !== account) throw new ApiError('Account changed', 401);
      const rows = active.slice(0, 40);
      const copies = await Promise.all(rows.map(row => tx(CACHE, 'readonly', s => s.get(row.id))));
      const missing = rows.filter((row, i) => copies[i]?.updatedAt !== row.version || copies[i]?._pending);
      if (missing.length) {
        const { recipes: batch } = await api('/api/recipes?ids=' + missing.map(row => row.id).join(','));
        await tx(CACHE, 'readwrite', s => batch.forEach(r => s.put(r)));
        const fresh = new Map(batch.map(r => [r.id, r]));
        rows.forEach((row, i) => { if (copies[i]?.updatedAt !== row.version || copies[i]?._pending) copies[i] = fresh.get(row.id); });
      }
      active.splice(0, rows.length);
      for (const recipe of copies.filter(Boolean)) {
        if (recipe.image?.startsWith('data:')) recipe.image = `/api/recipes/${recipe.id}/image?owner=${owner}&v=${recipe.updatedAt}`;
        recipes.push(recipe);
      }
    }
    await more();
    return { recipes, metadata, more, hasMore: () => active.length > 0 };
  } catch (error) {
    if (error.status !== 0) throw error;
    const recipes = byUpdated(await tx(CACHE, 'readonly', s => s.getAll()));
    return { recipes, metadata: recipes, hasMore: () => false };
  }
}

export async function allRecipes() {
  const book = await library();
  while (book.hasMore()) await book.more();
  return book.recipes;
}

export async function getRecipe(id) {
  const cached = await tx(CACHE, 'readonly', s => s.get(id));
  if (cached && !cached.image?.startsWith('/api/')) return cached;
  if (cached) {
    try {
      const full = await api('/api/recipes/' + encodeURIComponent(id));
      if (cached._pending) return { ...cached, image: full.image };
      await saveCached(full);
      return full;
    } catch (error) {
      if (error.status === 0) return cached;
      throw error;
    }
  }
  try {
    const recipe = await api('/api/recipes/' + encodeURIComponent(id));
    await saveCached(recipe);
    return recipe;
  } catch { return null; }
}

export async function saveRecipe(r) {
  const { _pending, ...data } = r;
  const owner = account;
  const queued = data.id && await tx(OUTBOX, 'readonly', s => s.get(data.id));
  if (owner !== account) throw new ApiError('Account changed', 401);
  data.id ||= crypto.randomUUID();
  let saved;
  try {
    if (queued) return queueSave(data);
    saved = await api(`/api/recipes/${encodeURIComponent(data.id)}`, { method: 'PUT', body: data });
  } catch (e) {
    if (!retryable(e) || owner !== account) throw e;
    return queueSave(data);
  }
  await saveCached(saved);
  return saved;
}

async function queueSave(data) {
  const now = Date.now();
  const saved = { ...data, createdAt: data.createdAt || now, updatedAt: data.updatedAt ?? null };
  await tx(OUTBOX, 'readwrite', s => s.put({ id: saved.id, op: 'save', data: saved, at: now }));
  const pending = { ...saved, _pending: true };
  await saveCached(pending);
  scheduleRetry();
  notifyPending();
  return pending;
}

export const saveCached = r => tx(CACHE, 'readwrite', s => s.put(r));

export async function deleteRecipe(id, version) {
  try {
    await api(`/api/recipes/${encodeURIComponent(id)}?version=${version}`, { method: 'DELETE' });
    await tx(OUTBOX, 'readwrite', s => s.delete(id));
  } catch (e) {
    if (!retryable(e)) throw e;
    await tx(OUTBOX, 'readwrite', s => s.put({ id, version, op: 'delete', at: Date.now() }));
    scheduleRetry();
    notifyPending();
  }
  await tx(CACHE, 'readwrite', s => s.delete(id));
}

// ---------- offline outbox ----------
export async function pendingCount() {
  if (!account) return 0;
  return await tx(OUTBOX, 'readonly', s => s.count()) + LIST_KEYS.filter(key => readLocal(key)?.dirty).length;
}
const notifyPending = () => pendingCount().then(n => window.dispatchEvent(new CustomEvent('rb-pending', { detail: n }))).catch(() => {});
let syncing = null;

// Send changes made offline. Keep failed writes until the server confirms them.
export function syncOutbox() {
  if (!account) return Promise.resolve(0);
  const owner = account;
  syncing ??= (async () => {
    let sent = 0;
    try {
      const items = (await tx(OUTBOX, 'readonly', s => s.getAll())).sort((a, b) => a.at - b.at);
      for (const item of items) {
        if (owner !== account) break;
        try {
          if (item.op === 'delete') await api(`/api/recipes/${encodeURIComponent(item.id)}?version=${item.version}`, { method: 'DELETE' });
          else {
            const saved = await api(`/api/recipes/${encodeURIComponent(item.id)}`, { method: 'PUT', body: item.data });
            await tx(CACHE, 'readwrite', s => s.put(saved));
          }
        } catch (e) {
          if (retryable(e)) scheduleRetry();
          if (e.status === 0 || e.status === 401 || e.status === 429) break; // try again later
          window.dispatchEvent(new CustomEvent('rb-sync-error', { detail: e.message }));
          if (e.status !== 409 || item.conflictCopy) continue;
          // Keep the server's edit. A conflicting local edit becomes a separate recipe.
          if (item.op === 'save') {
            const copy = { ...item.data, id: crypto.randomUUID(), updatedAt: null };
            copy.title = t('Conflict copy') + ' — ' + copy.title;
            if (copy.image?.startsWith('/api/')) {
              try { copy.image = (await api('/api/recipes/' + item.id)).image; }
              catch (error) {
                if (error.status !== 404) continue;
                // The original photo was deleted remotely. Preserve the offline text.
                copy.image = '';
              }
            }
            const replacement = { ...item, id: copy.id, data: copy, conflictCopy: true };
            // Move the queued edit atomically, then send it in this same pass.
            const moved = await tx(OUTBOX, 'readwrite', store => {
              const current = store.get(item.id);
              current.onsuccess = () => {
                if (current.result?.at !== item.at) return;
                store.delete(item.id);
                store.put(replacement);
              };
              return current;
            });
            if (moved?.at === item.at) items.push(replacement);
            continue;
          }
          // A stale delete must never delete another device's changes.
        }
        // Remove it unless it was changed again while we were sending
        await tx(OUTBOX, 'readwrite', s => {
          const req = s.get(item.id);
          req.onsuccess = () => { if (req.result && req.result.at === item.at) s.delete(item.id); };
        });
        sent++;
      }
    } finally { syncing = null; notifyPending(); }
    return sent;
  })();
  return syncing;
}
window.addEventListener('online', () => syncOutbox().then(n => n && window.dispatchEvent(new CustomEvent('rb-synced', { detail: n }))));

// Upload a list of recipes (restore from backup). Keeps their ids, so restoring twice doesn't duplicate.
export async function importAll(list, onProgress) {
  let n = 0;
  for (const r of list) {
    if (!r || !r.title) continue;
    const id = /^[\w-]{1,64}$/.test(r.id || '') ? r.id : crypto.randomUUID();
    if (await tx(OUTBOX, 'readonly', s => s.get(id))) continue;
    try { await api('/api/recipes/' + id); continue; }
    catch (e) { if (e.status !== 404) throw e; }
    await saveRecipe({ ...r, id, updatedAt: null });
    onProgress?.(++n);
  }
  return n;
}

// Recipes saved on this device by the first version (before accounts)
export const legacyRecipes = () => tx(LEGACY, 'readonly', s => s.getAll());
export async function moveLegacyRecipes() {
  const list = await legacyRecipes();
  const n = await importAll(list);
  await tx(LEGACY, 'readwrite', s => s.clear());
  return n;
}

// ---------- shopping list and meal plan ----------
// Saved on the device first, then sent to the server, so they work offline and sync later.
const LIST_KEYS = ['shopping', 'plan'];

const EMPTY = { shopping: () => ({ items: [] }), plan: () => ({ days: {} }) };
const readLocal = key => { try { return JSON.parse(localStorage.getItem(listPrefix + key)); } catch { return null; } };
const writeLocal = (key, v) => localStorage.setItem(listPrefix + key, JSON.stringify(v));
const pushTimers = {};
const inFlight = new Map();
let retryTimer;
let retryDelay = 5000;

function retryable(error) {
  return error.status === 0 || error.status === 429 || error.status >= 500;
}

function scheduleRetry() {
  if (retryTimer || !account) return;
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    retryDelay = Math.min(120000, retryDelay * 2);
    await Promise.all([syncOutbox(), syncLists()]);
    if (!await pendingCount()) retryDelay = 5000;
  }, retryDelay);
  retryTimer.unref?.();
}

function pushList(key) {
  const id = listPrefix + key;
  if (!inFlight.has(id)) {
    const work = sendList(key).finally(() => inFlight.delete(id));
    inFlight.set(id, work);
  }
  return inFlight.get(id);
}

async function sendList(key) {
  const local = readLocal(key);
  if (!account || !local?.dirty) return local?.data;
  const sent = JSON.stringify(local.data);
  let saved;
  try {
    saved = await api('/api/lists/' + key, { method: 'PUT', body: local.data });
  } catch (error) {
    if (error.status === 409) {
      const latest = readLocal(key);
      if (latest?.dirty) writeLocal(key, { ...latest, conflict: true });
      window.dispatchEvent(new CustomEvent('rb-list-conflict', { detail: key }));
    } else if (retryable(error)) scheduleRetry();
    throw error;
  }
  const current = readLocal(key);
  if (JSON.stringify(current?.data) === sent) writeLocal(key, { data: saved });
  else if (current?.dirty) {
    writeLocal(key, { dirty: true, data: { ...current.data, updatedAt: saved.updatedAt } });
    scheduleRetry();
  }
  notifyPending();
  return readLocal(key)?.data;
}

export async function resolveList(key, keepLocal) {
  const remote = await api('/api/lists/' + key);
  const local = readLocal(key);
  if (!local?.conflict) return;
  if (keepLocal) {
    writeLocal(key, { dirty: true, data: { ...local.data, updatedAt: remote.updatedAt } });
    await pushList(key);
  } else writeLocal(key, { data: remote });
  notifyPending();
}

export async function getList(key) {
  const local = readLocal(key);
  if (local?.dirty) { try { return await pushList(key); } catch { return local.data; } }
  try {
    const data = await api(`/api/lists/${key}`);
    writeLocal(key, { data });
    return data;
  } catch (e) {
    if (e.status !== 0 && e.status !== 401) throw e;
    return local?.data || EMPTY[key]();
  }
}

export function saveList(key, data) {
  const previous = readLocal(key);
  writeLocal(key, { data: { ...data, updatedAt: previous?.data.updatedAt ?? data.updatedAt ?? 0 }, dirty: true, conflict: previous?.conflict });
  notifyPending();
  clearTimeout(pushTimers[key]);
  pushTimers[key] = setTimeout(() => pushList(key).catch(() => {}), 600);
  return data;
}

export const syncLists = () => Promise.all(LIST_KEYS.map(k => pushList(k).catch(() => {})));
window.addEventListener('online', syncLists);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') syncLists(); });
