// Tries link imports against the real sites and prints what came out.
// Used by .github/workflows/try-imports.yml (GitHub's servers can reach the sites).
// Usage: node scripts/try-import.mjs <url> [<url> ...]
import { socialPlatform, importSocial } from '../lib/social.js';
import { extractRecipe } from '../lib/extract.js';
import { createStructurer } from '../lib/ai.js';

const structure = createStructurer();
const fetchPage = async (url, opts = {}) => {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RecipeBox/0.3)', 'Accept-Language': 'bg,en;q=0.8', ...(opts.headers || {}) }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const html = await res.text();
  if (process.env.SHOW_PAGES) { // describe what the site really sent, to debug imports
    const title = html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim();
    console.log(`  [page] ${res.status} ${url}${res.url !== url ? ` -> ${res.url}` : ''}  ${html.length} chars  title=${JSON.stringify(title || '')}`);
    if (html.length < 5000) console.log(`    body: ${html}`);
    for (const k of (process.env.SHOW_PAGES === '1' ? 'playabilityStatus,shortDescription,og:title,og:description,"desc":","message":{"text","caption":{,edge_media_to_caption,"text":"' : process.env.SHOW_PAGES).split(',')) {
      const i = html.indexOf(k);
      if (i >= 0) console.log(`    ${k} @${i}: ${JSON.stringify(html.slice(Math.max(0, i - 60), i + 240))}`);
    }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { html, finalUrl: res.url };
};

let failed = 0;
for (const url of process.argv.slice(2)) {
  console.log(`\n=== ${url}  (AI: ${structure ? 'on' : 'off'})`);
  try {
    const r = socialPlatform(url) ? await importSocial(url, fetchPage, { structure, youtubeKey: process.env.YOUTUBE_API_KEY }) : extractRecipe((await fetchPage(url)).html, url);
    if (!r) throw new Error('no recipe found');
    console.log(JSON.stringify({ title: r.title, servings: r.servings, ingredients: r.ingredients, steps: r.steps, warning: r._warning, image: r.image ? 'yes' : 'no', captionChars: r._rawText?.length }, null, 2));
  } catch (e) { failed++; console.log('FAILED:', e.message); }
}
process.exitCode = failed ? 1 : 0;
