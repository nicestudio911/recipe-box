import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const pub = new URL('../public/', import.meta.url);
const read = p => readFileSync(new URL(p.replace(/^\//, ''), pub), 'utf8');

// The service worker's list of files to keep for offline use
const sw = read('sw.js');
const shell = JSON.parse(sw.match(/const SHELL = (\[[^\]]*\])/)[1].replace(/'/g, '"'));

// Every module the app loads, following imports from app.js
function modules(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, dep] of read(file).matchAll(/(?:from|import\()\s*'\.\/([\w.-]+\.js)'/g)) modules(`/js/${dep}`, seen);
  return seen;
}

test('offline cache holds every file the app needs', () => {
  const needed = [...modules('/js/app.js')];
  for (const [, href] of read('index.html').matchAll(/(?:href|src)="(\/[^"#]+)"/g)) needed.push(href);
  const missing = needed.filter(f => !shell.includes(f));
  assert.deepEqual(missing, [], `add these to SHELL in public/sw.js: ${missing.join(', ')}`);
});

test('every file in the offline cache exists', () => {
  const absent = shell.filter(f => f !== '/' && !existsSync(new URL(f.slice(1), pub)));
  assert.deepEqual(absent, []);
});
