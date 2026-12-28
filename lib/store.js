// Accounts, sessions and recipes in SQLite (built into Node 22+, no extra packages).
import { NUTRIENTS, sourceNutrition } from './nutrition.js';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SESSION_DAYS = 60;
const sha256 = s => createHash('sha256').update(s).digest('hex');

export function openStore(dataDir) {
  let file = ':memory:';
  if (dataDir !== ':memory:') { mkdirSync(dataDir, { recursive: true }); file = join(dataDir, 'recipes.db'); }
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL DEFAULT '',
      pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS recipes (
      id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id));
    CREATE INDEX IF NOT EXISTS recipes_by_user ON recipes(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS trash (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      id TEXT NOT NULL, data TEXT NOT NULL, deleted_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, id));
    CREATE TABLE IF NOT EXISTS email_tokens (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS shares (
      token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipe_id TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (user_id, recipe_id));
    CREATE TABLE IF NOT EXISTS user_lists (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, key TEXT NOT NULL,
      data TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, key));
  `);
  // Added in v0.3: existing databases get the column on start
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'email_verified')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
  }
  // Added for "Sign in with Google"
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'google_sub')) {
    db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub) WHERE google_sub IS NOT NULL');
  }

  const q = {
    userByEmail: db.prepare('SELECT * FROM users WHERE email = ?'),
    insertUser: db.prepare('INSERT INTO users (id, email, name, pass_hash, created_at) VALUES (?, ?, ?, ?, ?)'),
    deleteUser: db.prepare('DELETE FROM users WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'),
    userById: db.prepare('SELECT * FROM users WHERE id = ?'),
    userByGoogle: db.prepare('SELECT * FROM users WHERE google_sub = ?'),
    setGoogle: db.prepare('UPDATE users SET google_sub = ?, email_verified = 1 WHERE id = ?'),
    setPassword: db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?'),
    setVerified: db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?'),
    deleteUserSessions: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    deleteOtherSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
    insertEmailToken: db.prepare('INSERT INTO email_tokens (token_hash, user_id, purpose, expires_at) VALUES (?, ?, ?, ?)'),
    deleteEmailTokens: db.prepare('DELETE FROM email_tokens WHERE user_id = ? AND purpose = ?'),
    emailToken: db.prepare('SELECT * FROM email_tokens WHERE token_hash = ? AND purpose = ? AND expires_at > ?'),
    purgeEmailTokens: db.prepare('DELETE FROM email_tokens WHERE expires_at <= ?'),
    sessionUser: db.prepare(`SELECT u.id, u.email, u.name, u.email_verified, u.pass_hash FROM sessions s JOIN users u ON u.id = s.user_id
                             WHERE s.token_hash = ? AND s.expires_at > ?`),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),
    trash: db.prepare("SELECT id, json_extract(data, '$.title') AS title, deleted_at AS deletedAt FROM trash WHERE user_id = ? AND deleted_at > ? ORDER BY deleted_at DESC"),
    archive: db.prepare('INSERT OR REPLACE INTO trash SELECT user_id,id,data,? FROM recipes WHERE user_id = ? AND id = ?'),
    archived: db.prepare('SELECT data FROM trash WHERE user_id = ? AND id = ? AND deleted_at > ?'),
    removeArchived: db.prepare('DELETE FROM trash WHERE user_id = ? AND id = ?'),
    purgeTrash: db.prepare('DELETE FROM trash WHERE deleted_at <= ?'),
    library: db.prepare(`SELECT id, updated_at AS version, json_extract(data, '$.tags') AS tags,
      json_extract(data, '$.collections') AS collections FROM recipes WHERE user_id = ? ORDER BY updated_at DESC, id`),
    recipePage: db.prepare(`SELECT json_remove(data, '$.image') AS data,
      CASE WHEN substr(json_extract(data, '$.image'), 1, 5) = 'data:' THEN NULL
           ELSE json_extract(data, '$.image') END AS image
      FROM recipes WHERE user_id = ? AND id > ? ORDER BY id LIMIT 41`),
    listRecipes: db.prepare('SELECT data FROM recipes WHERE user_id = ? ORDER BY updated_at DESC'),
    getRecipe: db.prepare('SELECT data FROM recipes WHERE user_id = ? AND id = ?'),
    upsertRecipe: db.prepare(`INSERT INTO recipes (id, user_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
                              ON CONFLICT(user_id, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    deleteRecipe: db.prepare('DELETE FROM recipes WHERE user_id = ? AND id = ?'),
    shareFor: db.prepare('SELECT token FROM shares WHERE user_id = ? AND recipe_id = ?'),
    insertShare: db.prepare('INSERT INTO shares (token, user_id, recipe_id, created_at) VALUES (?, ?, ?, ?)'),
    deleteShare: db.prepare('DELETE FROM shares WHERE user_id = ? AND recipe_id = ?'),
    sharedRecipe: db.prepare('SELECT r.data FROM shares s JOIN recipes r ON r.user_id = s.user_id AND r.id = s.recipe_id WHERE s.token = ?'),
    getList: db.prepare('SELECT data, updated_at FROM user_lists WHERE user_id = ? AND key = ?'),
    allLists: db.prepare('SELECT key, data FROM user_lists WHERE user_id = ?'),
    putList: db.prepare(`INSERT INTO user_lists (user_id, key, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
    countRecipes: db.prepare('SELECT COUNT(*) AS n FROM recipes WHERE user_id = ?'),
  };

  const cutoff = () => Date.now() - 30 * 86400_000;
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function hashPassword(pw) {
    const salt = randomBytes(16);
    const key = await scryptAsync(pw, salt, 64);
    return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
  }
  async function checkPassword(pw, stored) {
    if (!String(stored).startsWith('scrypt$')) { await scryptAsync(pw, 'x', 64); return false; } // Google-only account
    const [, salt, key] = stored.split('$');
    const want = Buffer.from(key, 'base64');
    const got = await scryptAsync(pw, Buffer.from(salt, 'base64'), want.length);
    return timingSafeEqual(want, got);
  }

  function newSession(userId) {
    const token = randomBytes(32).toString('base64url');
    q.insertSession.run(sha256(token), userId, Date.now() + SESSION_DAYS * 864e5);
    return token;
  }

  const publicUser = u => (u ? { id: u.id, email: u.email, name: u.name, emailVerified: !!u.email_verified, hasPassword: String(u.pass_hash || '').startsWith('scrypt$') } : null);
  const fail = (msg, status) => Object.assign(new Error(msg), { status });
  const TOKEN_TTL = { verify: 7 * 864e5, reset: 3600e3 };

  return {
    sessionMaxAge: SESSION_DAYS * 86400,

    async signUp({ email, password, name = '' }) {
      email = String(email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw Object.assign(new Error('Please enter a valid email address'), { status: 400 });
      if (String(password || '').length < 8) throw Object.assign(new Error('The password needs at least 8 characters'), { status: 400 });
      if (q.userByEmail.get(email)) throw Object.assign(new Error('An account with this email already exists. Try logging in.'), { status: 409 });
      const id = randomUUID();
      q.insertUser.run(id, email, String(name).trim().slice(0, 80), await hashPassword(String(password)), Date.now());
      return { user: publicUser(q.userById.get(id)), token: newSession(id) };
    },

    async logIn({ email, password }) {
      const u = q.userByEmail.get(String(email || '').trim().toLowerCase());
      // Same answer whether the email exists or not
      const ok = u ? await checkPassword(String(password || ''), u.pass_hash) : (await hashPassword('x'), false);
      if (!ok) throw Object.assign(new Error('Wrong email or password'), { status: 401 });
      return { user: publicUser(u), token: newSession(u.id) };
    },

    // Sign in with Google: find the account by Google id, else by (verified) email, else create one
    googleLogin({ sub, email, name }) {
      let u = q.userByGoogle.get(sub) || q.userByEmail.get(email);
      if (u) {
        if (!u.google_sub) {
          // An unconfirmed account with this email may have been made by someone else:
          // drop its password and sessions before handing it to the email's real owner
          if (!u.email_verified) { q.setPassword.run('!google', u.id); q.deleteUserSessions.run(u.id); }
          q.setGoogle.run(sub, u.id);
        }
        else if (u.google_sub !== sub) throw fail('This email is linked to another Google account.', 409);
      } else {
        const id = randomUUID();
        q.insertUser.run(id, email, name, '!google', Date.now());
        q.setGoogle.run(sub, id);
        u = { id };
      }
      return { user: publicUser(q.userById.get(u.id)), token: newSession(u.id) };
    },

    userForToken(token) {
      if (!token) return null;
      return publicUser(q.sessionUser.get(sha256(token), Date.now()));
    },

    async changePassword(userId, currentToken, { current, password }) {
      const u = q.userById.get(userId);
      const hasPassword = String(u?.pass_hash || '').startsWith('scrypt$'); // accounts made with Google can set a first password
      if (!u || (hasPassword && !(await checkPassword(String(current || ''), u.pass_hash)))) throw fail('Your current password is not right', 401);
      if (String(password || '').length < 8) throw fail('The new password needs at least 8 characters', 400);
      q.setPassword.run(await hashPassword(String(password)), userId);
      q.deleteOtherSessions.run(userId, sha256(currentToken)); // log out other devices
    },

    // One-time links sent by email. Returns the raw token (only its hash is stored).
    createEmailToken(userId, purpose) {
      q.deleteEmailTokens.run(userId, purpose);
      const token = randomBytes(32).toString('base64url');
      q.insertEmailToken.run(sha256(token), userId, purpose, Date.now() + TOKEN_TTL[purpose]);
      return token;
    },
    userByEmail: email => publicUser(q.userByEmail.get(String(email || '').trim().toLowerCase())),

    verifyEmail(token) {
      const t = q.emailToken.get(sha256(String(token || '')), 'verify', Date.now());
      if (!t) throw fail('This link has expired or was already used. Send a new one from the app settings.', 400);
      q.setVerified.run(t.user_id);
      q.deleteEmailTokens.run(t.user_id, 'verify');
      return publicUser(q.userById.get(t.user_id));
    },

    async resetPassword(token, password) {
      const t = q.emailToken.get(sha256(String(token || '')), 'reset', Date.now());
      if (!t) throw fail('This reset link has expired or was already used. Ask for a new one.', 400);
      if (String(password || '').length < 8) throw fail('The password needs at least 8 characters', 400);
      q.setPassword.run(await hashPassword(String(password)), t.user_id);
      q.setVerified.run(t.user_id); // they proved they own the email
      q.deleteEmailTokens.run(t.user_id, 'reset');
      q.deleteUserSessions.run(t.user_id); // log out everywhere
      return { user: publicUser(q.userById.get(t.user_id)), token: newSession(t.user_id) };
    },
    logOut(token) { if (token) q.deleteSession.run(sha256(token)); },
    accountInfo(userId) {
      const u = q.userById.get(userId);
      return u ? { email: u.email, name: u.name, emailVerified: !!u.email_verified, createdAt: u.created_at } : null;
    },
    deleteAccount(userId) { q.deleteUser.run(userId); },
    checkDatabase: () => db.prepare('SELECT 1 FROM recipes LIMIT 1').get(),
    purge() { q.purgeTrash.run(cutoff()); q.purgeSessions.run(Date.now()); q.purgeEmailTokens.run(Date.now()); },

    library(userId) {
      return q.library.all(userId).map(row => ({
        id: row.id, version: row.version, tags: JSON.parse(row.tags || '[]'), collections: JSON.parse(row.collections || '[]'),
      }));
    },
    batch(userId, ids) {
      return ids.map(id => this.getRecipe(userId, id)).filter(Boolean).map(recipe => {
        if (recipe.image?.startsWith('data:')) recipe.image = `/api/recipes/${recipe.id}/image?owner=${userId}&v=${recipe.updatedAt}`;
        return recipe;
      });
    },
    recipePage(userId, after) {
      const rows = q.recipePage.all(userId, after);
      const recipes = rows.slice(0, 40).map(row => {
        const r = JSON.parse(row.data);
        r.image = row.image ?? `/api/recipes/${r.id}/image?owner=${userId}&v=${r.updatedAt}`;
        return r;
      });
      return { recipes, next: rows.length > 40 ? recipes.at(-1).id : null };
    },
    listRecipes: userId => q.listRecipes.all(userId).map(r => JSON.parse(r.data)),
    getRecipe: (userId, id) => { const r = q.getRecipe.get(userId, id); return r ? JSON.parse(r.data) : null; },
    countRecipes: userId => q.countRecipes.get(userId).n,
    saveRecipe(userId, recipe) {
      const existing = this.getRecipe(userId, recipe.id);
      const now = Math.max(Date.now(), (existing?.updatedAt || 0) + 1);
      const rec = { ...recipe, createdAt: existing?.createdAt || recipe.createdAt || now, updatedAt: now };
      q.upsertRecipe.run(rec.id, userId, JSON.stringify(rec), rec.createdAt, now);
      return rec;
    },
    trash: userId => q.trash.all(userId, cutoff()),
    deleteRecipe(userId, id) {
      return transaction(() => {
        q.archive.run(Date.now(), userId, id);
        q.deleteShare.run(userId, id);
        return q.deleteRecipe.run(userId, id).changes > 0;
      });
    },
    restore(userId, id) {
      return transaction(() => {
        const row = q.archived.get(userId, id, cutoff());
        if (!row) throw fail('Recipe not found', 404);
        const recipe = JSON.parse(row.data);
        if (this.getRecipe(userId, id)) recipe.id = randomUUID();
        const restored = this.saveRecipe(userId, recipe);
        q.removeArchived.run(userId, id);
        return restored;
      });
    },

    // Share links: anyone with the link can view that one recipe
    shareToken: (userId, recipeId) => q.shareFor.get(userId, recipeId)?.token || null,
    createShare(userId, recipeId) {
      const existing = q.shareFor.get(userId, recipeId);
      if (existing) return existing.token;
      const token = randomBytes(12).toString('base64url');
      q.insertShare.run(token, userId, recipeId, Date.now());
      return token;
    },
    deleteShare: (userId, recipeId) => { q.deleteShare.run(userId, recipeId); },
    sharedRecipe(token) {
      const r = typeof token === 'string' && /^[\w-]{16}$/.test(token) ? q.sharedRecipe.get(token) : null;
      if (!r) return null;
      const { favorite, collections, id, ...pub } = JSON.parse(r.data);
      return pub;
    },

    // Shopping list and meal plan: one JSON document each per user
    getList(userId, key) {
      const r = q.getList.get(userId, key);
      return r ? { ...JSON.parse(r.data), updatedAt: r.updated_at } : { ...EMPTY_LISTS[key], updatedAt: 0 };
    },
    allLists: userId => Object.fromEntries(q.allLists.all(userId).map(r => [r.key, JSON.parse(r.data)])),
    saveList(userId, key, data) {
      const now = Math.max(Date.now(), this.getList(userId, key).updatedAt + 1);
      q.putList.run(userId, key, JSON.stringify(data), now);
      return { ...data, updatedAt: now };
    },
    close: () => db.close(),
  };
}

export const LIST_KEYS = ['shopping', 'plan'];
const EMPTY_LISTS = { shopping: { items: [] }, plan: { days: {} } };
const shortId = v => (typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? v : randomUUID());
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

export function cleanList(key, input) {
  input = input && typeof input === 'object' ? input : {};
  if (key === 'shopping') {
    const items = (Array.isArray(input.items) ? input.items : []).slice(0, 500)
      .filter(i => i && typeof i.text === 'string' && i.text.trim())
      .map(i => ({ id: shortId(i.id), text: text(i.text, 300).trim(), done: !!i.done, recipe: text(i.recipe, 200) }));
    return { items };
  }
  if (key === 'plan') {
    const days = {};
    const entries = Object.entries(input.days && typeof input.days === 'object' ? input.days : {})
      .filter(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Array.isArray(v)).sort().slice(-400);
    for (const [d, list] of entries) {
      const meals = list.slice(0, 12).filter(m => m && (m.recipeId || m.text))
        .map(m => ({ id: shortId(m.id), recipeId: /^[\w-]{1,64}$/.test(m.recipeId || '') ? m.recipeId : '', text: text(m.text, 200) }));
      if (meals.length) days[d] = meals;
    }
    return { days };
  }
  throw new Error('Unknown list');
}

function cleanNutrition(n) {
  if (!n || typeof n !== 'object' || !n.perServing || typeof n.perServing !== 'object') return null;
  if (n.source === 'recipe') return sourceNutrition({ ...n.perServing, basis: n.basis });
  const v = x => (Number.isFinite(+x) && +x >= 0 ? Math.min(+x, 100000) : 0);
  return {
    servings: v(n.servings) || 1,
    perServing: Object.fromEntries(NUTRIENTS.map(k => [k, v(n.perServing[k])])),
    confidence: ['low', 'medium', 'high'].includes(n.confidence) ? n.confidence : 'low',
    note: typeof n.note === 'string' ? n.note.slice(0, 300) : '',
    estimatedAt: v(n.estimatedAt),
  };
}

// Keep only the fields the app uses, with sane sizes
export function cleanRecipe(input, id) {
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const num = v => (Number.isFinite(+v) && +v > 0 && v !== null && v !== '' ? Math.min(Math.round(+v), 100000) : null);
  const list = (v, maxItems, maxLen) => (Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, maxItems).map(x => x.slice(0, maxLen)) : []);
  const image = str(input.image, 3_000_000);
  return {
    id,
    title: str(input.title, 200).trim() || 'Untitled recipe',
    description: str(input.description, 2000),
    image: /^(data:image\/(jpeg|png|webp);base64,|https?:\/\/)/.test(image) ? image : '',
    servings: str(input.servings, 50),
    prepTime: num(input.prepTime), cookTime: num(input.cookTime), totalTime: num(input.totalTime),
    ingredients: list(input.ingredients, 300, 500),
    steps: list(input.steps, 300, 4000),
    tags: list(input.tags, 30, 40),
    notes: str(input.notes, 10000),
    sourceUrl: /^https?:\/\//.test(input.sourceUrl || '') ? str(input.sourceUrl, 2000) : '',
    favorite: !!input.favorite,
    collections: [...new Set(list(input.collections, 20, 60).map(c => c.trim()).filter(Boolean))],
    nutrition: cleanNutrition(input.nutrition),
    createdAt: num(input.createdAt) || undefined,
  };
}
