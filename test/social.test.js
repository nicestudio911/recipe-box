import test from 'node:test';
import assert from 'node:assert/strict';
import { importSocial, socialPlatform } from '../lib/social.js';

const pages = {};
const fetchPage = async (url, opts = {}) => {
  for (const [k, v] of Object.entries(pages)) if (url.startsWith(k)) return { html: typeof v === 'function' ? v(opts) : v, finalUrl: url };
  throw new Error('not found ' + url);
};

test('platform detection', () => {
  assert.equal(socialPlatform('https://youtube.com/shorts/abc123XYZ'), 'youtube');
  assert.equal(socialPlatform('https://youtu.be/abc123XYZ'), 'youtube');
  assert.equal(socialPlatform('https://vm.tiktok.com/ZMabc/'), 'tiktok');
  assert.equal(socialPlatform('https://www.instagram.com/reel/Cabc/'), 'instagram');
  assert.equal(socialPlatform('https://fb.watch/abc/'), 'facebook');
  assert.equal(socialPlatform('https://www.bbcgoodfood.com/recipes/x'), null);
});

test('YouTube Short: reads the full description', async () => {
  const player = { videoDetails: { title: 'Fluffy pancakes in 5 minutes', author: 'Chef Ana', shortDescription: 'Ingredients:\n2 eggs\n200 ml milk\n150 g flour\n\nMethod:\n1. Whisk everything.\n2. Fry on a hot pan.\n\n#shorts #pancakes' } };
  pages['https://www.youtube.com/watch?v=abc123XYZ'] = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)};var x=1;</script></html>`;
  const r = await importSocial('https://www.youtube.com/shorts/abc123XYZ', fetchPage);
  assert.equal(r.title, 'Fluffy pancakes in 5 minutes');
  assert.deepEqual(r.ingredients, ['2 eggs', '200 ml milk', '150 g flour']);
  assert.deepEqual(r.steps, ['Whisk everything.', 'Fry on a hot pan.']);
  assert.equal(r.image, 'https://i.ytimg.com/vi/abc123XYZ/hqdefault.jpg');
  assert.equal(r.sourceUrl, 'https://www.youtube.com/shorts/abc123XYZ');
  assert.ok(r.tags.includes('youtube'));
  assert.equal(r._warning, '');
});

test('TikTok: caption from oEmbed', async () => {
  pages['https://www.tiktok.com/oembed'] = JSON.stringify({ title: 'Баница за 10 минути 😍\n🥚 4 яйца\n🧀 400 г сирене\n🥛 1 чаша кисело мляко\n1️⃣ Разбийте яйцата.\n2️⃣ Добавете сиренето и млякото.\n#баница', author_name: 'mama_gotvi', thumbnail_url: 'https://p16.tiktokcdn.com/x.jpg' });
  const r = await importSocial('https://www.tiktok.com/@mama_gotvi/video/123', fetchPage);
  assert.equal(r.title, 'Баница за 10 минути 😍');
  assert.deepEqual(r.ingredients, ['4 яйца', '400 г сирене', '1 чаша кисело мляко']);
  assert.equal(r.steps.length, 2);
  assert.match(r.notes, /mama_gotvi on TikTok/);
});

test('Instagram: caption from link preview, AI used when available', async () => {
  pages['https://www.instagram.com/reel/Cxyz/'] = () => {
    return `<meta property="og:description" content="1,234 likes, 56 comments - chef.ivan on May 3, 2025: &quot;Best hummus ever! Blend a can of chickpeas with 2 tbsp tahini, juice of 1 lemon and a garlic clove. Drizzle with olive oil.&quot;"><meta property="og:image" content="https://cdn.ig/x.jpg">`;
  };
  let seen;
  const structure = async input => { seen = input; return { title: 'Best hummus', ingredients: ['1 can chickpeas', '2 tbsp tahini', '1 lemon', '1 garlic clove', 'olive oil'], steps: ['Blend everything.', 'Drizzle with olive oil.'], tags: ['dip'], notes: '', _ai: true }; };
  const r = await importSocial('https://www.instagram.com/reel/Cxyz/', fetchPage, { structure });
  assert.equal(seen.platform, 'Instagram');
  assert.match(seen.text, /^Best hummus ever!/);
  assert.equal(r.title, 'Best hummus');
  assert.equal(r.ingredients.length, 5);
  assert.deepEqual(r.tags, ['dip', 'instagram']);
  assert.match(r.notes, /chef\.ivan/);
  assert.equal(r._ai, undefined);
});

test('Instagram blocked: clear message', async () => {
  pages['https://www.instagram.com/p/blocked/'] = '<meta property="og:description" content="Log in to see photos and videos from friends.">';
  await assert.rejects(importSocial('https://www.instagram.com/p/blocked/', fetchPage), /did not share this post's text/);
});

test('Caption without ingredients gives a warning', async () => {
  pages['https://www.tiktok.com/oembed'] = JSON.stringify({ title: 'You have to try this pasta!! 🤤 #foodtok' });
  const r = await importSocial('https://www.tiktok.com/@x/video/9', fetchPage);
  assert.match(r._warning, /doesn't seem to list the ingredients/);
});

test('YouTube bot wall: generic page is not read as the recipe', async () => {
  const blocked = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };
  pages['https://www.youtube.com/watch?v=botwall01'] = `<meta property="og:description" content="Enjoy the videos and music you love, upload original content, and share it all with friends, family, and the world on YouTube."><script>var ytInitialPlayerResponse = ${JSON.stringify(blocked)};</script>`;
  pages['https://www.youtube.com/oembed'] = JSON.stringify({ title: 'Short ribs!', author_name: 'Chef' });
  await assert.rejects(importSocial('https://youtu.be/botwall01', fetchPage), /did not let us read this video/);
  delete pages['https://www.youtube.com/oembed'];
});

test('YouTube Data API key: full description from the official API', async () => {
  pages['https://www.googleapis.com/youtube/v3/videos'] = JSON.stringify({ items: [{ snippet: { title: 'Pancakes', channelTitle: 'Chef Ana', description: 'Ingredients:\n2 eggs\n200 ml milk\n\nMethod:\n1. Whisk.\n2. Fry.' } }] });
  const r = await importSocial('https://www.youtube.com/watch?v=apikey001', fetchPage, { youtubeKey: 'k' });
  assert.equal(r.title, 'Pancakes');
  assert.deepEqual(r.ingredients, ['2 eggs', '200 ml milk']);
  assert.deepEqual(r.steps, ['Whisk.', 'Fry.']);
  assert.match(r.notes, /Chef Ana/);
});

test('TikTok: caption without line breaks is still split into ingredients and steps', async () => {
  pages['https://www.tiktok.com/oembed'] = JSON.stringify({ title: 'Ingredients; -3 Cups flour -1/4 cup sugar -1tsp salt -1cup warm milk -1 large egg -mix the above ingredients together and knead to create a dough. -bake at 180 degrees for 25 mins. #buns #fyp', author_name: 'Eats' });
  const r = await importSocial('https://www.tiktok.com/@eats/video/1', fetchPage);
  assert.deepEqual(r.ingredients, ['3 Cups flour', '1/4 cup sugar', '1tsp salt', '1cup warm milk', '1 large egg']);
  assert.equal(r.steps.length, 2);
  assert.equal(r._warning, '');
});

test('Facebook: full caption from the page title when the preview is cut', async () => {
  const full = 'Ingredients:210g plain flour (1 &amp; 1/2 cups)200g granulated sugar (1 cup)2 eggs100g raspberriesStep 1:Preheat the oven to 210C and line a baking tray.Step 2:In a bowl, combine flour, sugar &amp; baking powder';
  pages['https://www.facebook.com/page/videos/1/'] = `<title>27K views · 904 reactions | ${full} | Heaven Food</title><meta property="og:title" content="27K views · 904 reactions | Ingredients:210g | Heaven Food"><meta property="og:description" content="Ingredients:210g plain flour (1 &amp; 1/2 cups)200g granulated sugar (1 cup)2 eggs100g raspberriesStep 1:Preheat the...">`;
  const r = await importSocial('https://www.facebook.com/page/videos/1/', fetchPage);
  assert.deepEqual(r.ingredients, ['210g plain flour (1 & 1/2 cups)', '200g granulated sugar (1 cup)', '2 eggs', '100g raspberries']);
  assert.equal(r.steps.length, 2);
  assert.match(r.notes, /From Heaven Food on Facebook/);
  assert.equal(r._warning, '');
});
