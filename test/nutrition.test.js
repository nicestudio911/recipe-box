import test from 'node:test';
import assert from 'node:assert/strict';
import { schemaNutrition, sourceNutrition } from '../lib/nutrition.js';
import { cleanRecipe } from '../lib/store.js';
import { extractRecipe } from '../lib/extract.js';
import { importSocial } from '../lib/social.js';

test('source nutrition keeps missing values as null, not 0', () => {
  const n = sourceNutrition({ basis: 'serving', kcal: 250, protein_g: 6.5, salt_g: null });
  assert.equal(n.source, 'recipe');
  assert.equal(n.perServing.protein_g, 6.5);
  assert.equal(n.perServing.salt_g, null);
  assert.equal(sourceNutrition(null), null);
  assert.equal(sourceNutrition({ basis: 'serving', kcal: null }), null);
});

test('saving keeps source values apart from an AI estimate', () => {
  const nutrition = sourceNutrition({ basis: '100g', kcal: 180, fat_g: 0 });
  assert.deepEqual(cleanRecipe({ title: 'x', nutrition }, '1').nutrition, nutrition);
  const est = cleanRecipe({ title: 'x', nutrition: { servings: 4, perServing: { kcal: 100 }, confidence: 'high' } }, '1').nutrition;
  assert.equal(est.source, undefined);
  assert.equal(est.perServing.salt_g, 0);
});

test('schema.org nutrition in the formats sites use', () => {
  const n = schemaNutrition({ calories: '1 250 ккал', proteinContent: '6,5 г', fatContent: '12.4 g', sodiumContent: '400 mg', servingSize: '1 slice' });
  assert.equal(n.basis, 'serving');
  assert.deepEqual([n.perServing.kcal, n.perServing.protein_g, n.perServing.fat_g, n.perServing.salt_g, n.perServing.fiber_g], [1250, 6.5, 12.4, 1, null]);
  assert.equal(schemaNutrition({ calories: '1,234 calories' }).perServing.kcal, 1234);
  assert.equal(schemaNutrition({ calories: '1046 kJ / 250 kcal' }).perServing.kcal, 250);
  assert.equal(schemaNutrition({ calories: '1046 kJ' }).perServing.kcal, 250);
  assert.equal(schemaNutrition({ calories: '90 kcal', servingSize: '100 g' }).basis, '100g');
  assert.equal(schemaNutrition({ '@type': 'NutritionInformation' }), null);
});

test('recipe pages: nutrition from JSON-LD and microdata', () => {
  const page = extra => `<script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name: 'Soup', recipeIngredient: ['1 onion'], ...extra })}</script>`;
  assert.equal(extractRecipe(page({ nutrition: { calories: '250 calories' } })).nutrition.perServing.kcal, 250);
  assert.equal(extractRecipe(page({})).nutrition, undefined);
  const micro = '<h1 itemprop="name">Soup</h1><li itemprop="recipeIngredient">1 onion</li><span itemprop="calories">310 kcal</span>';
  assert.equal(extractRecipe(micro).nutrition.perServing.kcal, 310);
});

test('social import says so and reports it when AI reading fails', async () => {
  const errors = [];
  const fetchPage = async () => ({ html: JSON.stringify({ title: 'Tarator: 1 cucumber, 500 g yogurt', author_name: 'A', thumbnail_url: '' }), finalUrl: '' });
  const r = await importSocial('https://www.tiktok.com/@a/video/1', fetchPage, { structure: async () => { throw new Error('401'); }, onAiError: e => errors.push(e.message) });
  assert.match(r._warning, /AI reading is not working/);
  assert.deepEqual(errors, ['401']);
});
