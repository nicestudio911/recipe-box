// Nutrition values that the recipe's own source gives (a cookbook page, a recipe site, a post or a video),
// as opposed to the AI estimate. Values the source does not give stay null, so the app does not show them as 0.
export const NUTRIENTS = ['kcal', 'protein_g', 'carbs_g', 'sugar_g', 'fat_g', 'saturated_fat_g', 'fiber_g', 'salt_g'];
export const BASES = ['serving', '100g', 'recipe'];

const amount = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v * 10) / 10, 100000) : null);

export function sourceNutrition(n) {
  if (!n || typeof n !== 'object') return null;
  const values = Object.fromEntries(NUTRIENTS.map(k => [k, amount(n[k])]));
  if (values.kcal !== null) values.kcal = Math.round(values.kcal);
  if (NUTRIENTS.every(k => values[k] === null)) return null;
  return { source: 'recipe', basis: BASES.includes(n.basis) ? n.basis : 'serving', perServing: values };
}

// "15,8 g" / "250 calories" / 7.5 -> a number, or null
function parse(v) {
  const m = String(v ?? '').replace(/(\d)[\s\u00a0](?=\d{3}(?!\d))/g, '$1').match(/\d+(?:[.,]\d+)?/);
  return m ? parseFloat(/^[1-9]\d{0,2},\d{3}$/.test(m[0]) ? m[0].replace(',', '') : m[0].replace(',', '.')) : null;
}
const grams = v => { const n = parse(v); return n === null ? null : /\d\s*(mg|мг|milligram)/i.test(String(v)) ? n / 1000 : n; };
function calories(v) {
  const s = String(v ?? '');
  const kcal = s.match(/(\d[\d\s.,]*)\s*(?:kcal|ккал|cal|кал)/i);
  if (kcal) return parse(kcal[1]);
  const n = parse(s);
  return n !== null && /kj|кдж/i.test(s) ? n / 4.184 : n;
}

// schema.org NutritionInformation, as recipe sites publish it
export function schemaNutrition(n) {
  if (Array.isArray(n)) n = n[0];
  if (!n || typeof n !== 'object') return null;
  const sodium = grams(n.sodiumContent);
  return sourceNutrition({
    basis: /^\s*100\s*(g|gr|grams?|г|гр|грама|ml|мл)\.?\s*$/i.test(String(n.servingSize ?? '')) ? '100g' : 'serving',
    kcal: calories(n.calories), protein_g: grams(n.proteinContent), carbs_g: grams(n.carbohydrateContent), sugar_g: grams(n.sugarContent),
    fat_g: grams(n.fatContent), saturated_fat_g: grams(n.saturatedFatContent), fiber_g: grams(n.fiberContent),
    salt_g: sodium === null ? null : sodium * 2.5,
  });
}
