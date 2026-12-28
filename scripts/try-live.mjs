// Tries link imports through the live app, the way a signed-in user would.
// Creates a throwaway account (random @example.com address), imports each link, then deletes the account.
// A path to a .jpg file is sent as a photo of a recipe instead.
// Used by .github/workflows/try-imports.yml. Usage: node scripts/try-live.mjs <app url> <link or photo> [...]
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [app, ...urls] = process.argv.slice(2);
const email = `link-test-${randomUUID()}@example.com`;
let cookie = '';
const api = async (path, opts = {}) => {
  const res = await fetch(app + path, { ...opts, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(opts.headers || {}) }, signal: AbortSignal.timeout(120000) });
  const sid = res.headers.get('set-cookie')?.match(/sid=([^;]*)/)?.[1];
  if (sid) cookie = `sid=${sid}`;
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

const signup = await api('/api/signup', { method: 'POST', body: JSON.stringify({ email, password: randomUUID(), name: 'Link test' }) });
if (signup.status !== 200) { console.log('Could not create the test account:', signup.status, signup.body); process.exit(1); }
let failed = 0;
try {
  for (const url of urls) {
    console.log(`\n=== ${url}  (live app)`);
    const started = Date.now();
    const r = /^https?:/.test(url)
      ? await api(`/api/import?lang=en&url=${encodeURIComponent(url)}`)
      : await api('/api/import/photo', { method: 'POST', body: JSON.stringify({ images: [`data:image/jpeg;base64,${(await readFile(url)).toString('base64')}`] }) });
    console.log(`Answer after ${((Date.now() - started) / 1000).toFixed(1)} s`);
    if (r.status !== 200) { failed++; console.log(`FAILED (${r.status}):`, r.body.error); continue; }
    const b = r.body;
    console.log(JSON.stringify({ title: b.title, description: b.description, servings: b.servings, prepTime: b.prepTime, cookTime: b.cookTime, totalTime: b.totalTime, ingredients: b.ingredients, steps: b.steps, notes: b.notes, tags: b.tags, warning: b._warning, image: b.image ? 'yes' : 'no' }, null, 2));
  }
} finally {
  const del = await api('/api/account', { method: 'DELETE' });
  console.log(`\nTest account ${del.status === 200 ? 'deleted' : `NOT deleted (${del.status}): ${email}`}`);
}
process.exitCode = failed ? 1 : 0;
