import { library, resolveList, allRecipes, getRecipe, saveRecipe, saveCached, pendingCount, syncOutbox, deleteRecipe, importAll, api, currentUser, resetPassword, signUp, logIn, logOut, deleteAccount, legacyRecipes, moveLegacyRecipes, uploadVideo } from './db.js';
import { parseRecipeText } from './parse-text.js';
import { t, tn, lang, setLang } from './i18n.js';
import { $, $$, view, esc, lines, toast, fmtMins, resizeImage, pickFiles, openSheet, download, soupBowl } from './ui.js';
import { renderShopping, offerToShopping } from './shopping.js';
import { renderPlan, addToPlan } from './planner.js';
import { MEAL_PLAN } from './features.js';
import { renderCook } from './cook.js';
import { stepHtml } from './timers.js';
import { convertLine, convertTemps } from './units.js';

let draft = null;        // recipe being created from an import, before it's saved
let listQuery = '';
let listTag = '';
let user = null;         // logged-in account
let pendingSharedUrl = null;
let emailEnabled = false; // server has an email service for verification / reset
let aiEnabled = false;    // server has AI for imports
let speechEnabled = false; // server can turn speech in videos into text
let googleEnabled = false; // "Sign in with Google" is set up
let verifyBannerClosed = false;
let units = (() => { try { return localStorage.getItem('rb-units') || ''; } catch { return ''; } })(); // '' | 'metric' | 'us'
let cookFactor = 1;

// Scale numbers at the start of an ingredient line ("1 1/2 cups" x2 -> "3 cups")
const FRAC = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125 };
function scaleLine(line, f) {
  if (f === 1) return line;
  return line.replace(/^(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?|[½¼¾⅓⅔⅛])(\s*[-–]\s*(\d+(?:[.,]\d+)?))?/, (m, a, _r, b) => {
    const val = s => {
      if (FRAC[s]) return FRAC[s];
      if (/\d+\s+\d+\/\d+/.test(s)) { const [w, fr] = s.split(/\s+/); const [n, d] = fr.split('/'); return +w + n / d; }
      if (s.includes('/')) { const [n, d] = s.split('/'); return n / d; }
      return parseFloat(s.replace(',', '.'));
    };
    const out = v => { const x = Math.round(v * f * 100) / 100; return String(x).replace('.', /[,]/.test(a) ? ',' : '.'); };
    return b ? `${out(val(a))}–${out(val(b))}` : out(val(a));
  });
}

// ---------- views ----------
async function renderList(loaded) {
  const book = loaded ?? await library();
  const { recipes, metadata } = book;
  if (listTag || listQuery) {
    while (book.hasMore()) await book.more();
  }
  if (location.hash && location.hash !== '#/' && location.hash !== '#') return;
  const tags = [...new Set(metadata.flatMap(r => r.tags || []))].sort();
  const collections = [...new Set(metadata.flatMap(r => r.collections || []))].sort();
  const q = listQuery.toLowerCase();
  const shown = recipes.filter(r =>
    (!listTag || (listTag === '★' ? r.favorite : listTag.startsWith('c:') ? (r.collections || []).includes(listTag.slice(2)) : (r.tags || []).includes(listTag))) &&
    (!q || [r.title, ...(r.ingredients || []), ...(r.tags || [])].join(' ').toLowerCase().includes(q)));

  view.innerHTML = `
    ${emailEnabled && !user.emailVerified && !verifyBannerClosed ? `<div class="banner">
      <span>${t('📧 Please confirm your email. We sent a link to <b>{email}</b>.', { email: esc(user.email) })}</span>
      <span class="banner-actions"><button class="link" data-act="resend">${t('Send again')}</button><button class="link" data-act="close-banner" aria-label="${t('Hide')}">✕</button></span>
    </div>` : ''}
    <div class="search"><input id="q" type="search" placeholder="${t('Search recipes or ingredients')}" value="${esc(listQuery)}" aria-label="${t('Search')}"></div>
    ${recipes.length ? `<div class="chips">
      <button class="chip ${!listTag ? 'on' : ''}" data-tag="">${t('All')}</button>
      <button class="chip ${listTag === '★' ? 'on' : ''}" data-tag="★">${t('★ Favourites')}</button>
      ${collections.map(c => `<button class="chip coll ${listTag === `c:${c}` ? 'on' : ''}" data-tag="c:${esc(c)}">📁 ${esc(c)}</button>`).join('')}
      ${tags.map(t => `<button class="chip ${listTag === t ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}
    </div>` : ''}
    ${!recipes.length ? `
      <div class="empty">
        <div class="empty-icon">🍲</div>
        <h2>${t('No recipes yet')}</h2>
        <p>${t('Tap “Add new” below. Write it yourself, snap a photo of a cookbook page, or paste a link.')}</p>
      </div>` :
      shown.length ? `<div class="grid">${shown.slice(0, 40).map(card).join('')}</div>` : `<p class="muted center">${t('Nothing matches “{q}”.', { q: esc(listQuery) })}</p>`}`;

  if (shown.length > 40 || book.hasMore()) {
    const more = document.createElement('button');
    more.className = 'btn';
    more.textContent = t('Show more');
    let count = 40;
    more.onclick = async () => {
      more.disabled = true;
      try {
        if (count >= shown.length && book.hasMore()) {
          const start = recipes.length;
          await book.more();
          shown.push(...recipes.slice(start));
        }
        if (!more.isConnected) return;
        $('.grid').insertAdjacentHTML('beforeend', shown.slice(count, count + 40).map(card).join(''));
        count += 40;
        if (count >= shown.length && !book.hasMore()) more.remove();
      } catch (error) { toast(error.message); }
      finally { more.disabled = false; }
    };
    view.append(more);
  }
  const resend = $('[data-act=resend]');
  if (resend) {
    resend.onclick = () => resendVerification(resend);
    $('[data-act=close-banner]').onclick = () => { verifyBannerClosed = true; $('.banner').remove(); };
  }
  const qi = $('#q');
  qi.oninput = async () => {
    listQuery = qi.value;
    try {
      await renderList(book);
      const next = $('#q');
      if (!next) return;
      next.focus();
      next.setSelectionRange(next.value.length, next.value.length);
    } catch (error) { toast(error.message); }
  };
  view.querySelectorAll('.chip').forEach(c => (c.onclick = () => { listTag = c.dataset.tag; renderList(book); }));
}

function card(r) {
  const time = r.totalTime || ((r.prepTime || 0) + (r.cookTime || 0));
  return `<a class="card" href="#/recipe/${r.id}">
    <div class="thumb">${r.image ? `<img src="${esc(r.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : soupBowl}</div>
    <div class="card-body">
      <h3>${r.favorite ? '<span class="star">★</span> ' : ''}${esc(r.title)}${r._pending ? ` <span class="pending" title="${t('Waiting to sync')}">⏳</span>` : ''}</h3>
      <p class="muted small">${[tn((r.ingredients || []).length, 'ingredient', 'ingredients'), fmtMins(time)].filter(Boolean).join(' · ')}</p>
    </div></a>`;
}

async function renderRecipe(id) {
  const r = await getRecipe(id);
  if (!r) { location.hash = '#/'; return; }
  let factor = 1;
  const baseServings = parseFloat(String(r.servings).match(/\d+(?:[.,]\d+)?/)?.[0]?.replace(',', '.')) || null;

  const draw = () => {
    const ing = (r.ingredients || []).map(l => convertLine(scaleLine(l, factor), units));
    view.innerHTML = `
      <article class="recipe">
        ${r.image ? `<img class="hero" src="${esc(r.image)}" alt="" referrerpolicy="no-referrer">` : ''}
        <div class="recipe-head">
          <h1>${esc(r.title)}</h1>
          <button class="icon-btn ${r.favorite ? 'fav' : ''}" data-action="fav" aria-label="${t('Favourite')}">${r.favorite ? '★' : '☆'}</button>
        </div>
        ${r.description ? `<p class="muted">${esc(r.description)}</p>` : ''}
        <div class="facts">
          ${r.servings ? `<span>🍽️ ${esc(r.servings)}${factor !== 1 && baseServings ? ` → ${Math.round(baseServings * factor * 10) / 10}` : ''}</span>` : ''}
          ${r.prepTime ? `<span>${t('Prep {t}', { t: fmtMins(r.prepTime) })}</span>` : ''}
          ${r.cookTime ? `<span>${t('Cook {t}', { t: fmtMins(r.cookTime) })}</span>` : ''}
          ${r.totalTime ? `<span>⏱ ${fmtMins(r.totalTime)}</span>` : ''}
        </div>
        ${(r.tags || []).length || (r.collections || []).length ? `<div class="chips static">${(r.collections || []).map(c => `<a class="chip coll" href="#/" data-coll="${esc(c)}">📁 ${esc(c)}</a>`).join('')}${(r.tags || []).map(t => `<span class="chip">${esc(t)}</span>`).join('')}</div>` : ''}
        <div class="quick-actions">
          <button class="btn small" data-action="shop">🛒 ${t('Shopping list')}</button>
          ${MEAL_PLAN ? `<button class="btn small" data-action="plan">📅 ${t('Meal plan')}</button>` : ''}
          <button class="btn small" data-action="coll">📁 ${t('Collections')}</button>
        </div>

        <section>
          <div class="section-head">
            <h2>${t('Ingredients')}</h2>
            <div class="scaler" aria-label="${t('Scale recipe')}">
              ${[0.5, 1, 2, 3].map(f => `<button class="${f === factor ? 'on' : ''}" data-scale="${f}">${f === 0.5 ? '½' : f}×</button>`).join('')}
            </div>
            <select class="units" aria-label="${t('Units')}">
              <option value="">${t('Original units')}</option>
              <option value="metric" ${units === 'metric' ? 'selected' : ''}>${t('Metric (g, ml)')}</option>
              <option value="us" ${units === 'us' ? 'selected' : ''}>${t('US (cups, oz)')}</option>
            </select>
          </div>
          <ul class="ingredients">${ing.map((l, i) => l.startsWith('## ') ? `<li class="sub">${esc(l.slice(3))}</li>` :
            `<li><label><input type="checkbox" data-i="${i}"><span>${esc(l)}</span></label></li>`).join('')}</ul>
        </section>

        ${(r.steps || []).length ? `<section>
          <h2>${t('Steps')}</h2>
          <ol class="steps">${r.steps.map(s => s.startsWith('## ') ? `<li class="sub">${esc(s.slice(3))}</li>` : `<li>${stepHtml(convertTemps(s, units), r.title)}</li>`).join('')}</ol>
        </section>` : ''}

        ${r.notes ? `<section><h2>${t('Notes')}</h2><p class="notes">${esc(r.notes)}</p></section>` : ''}
        ${nutritionHtml(r)}
        ${r.sourceUrl ? `<p class="small muted">${t('Source:')} <a href="${esc(r.sourceUrl)}" target="_blank" rel="noopener">${esc(new URL(r.sourceUrl).hostname)}</a></p>` : ''}

        <div class="actions">
          <button class="btn" data-action="cook">${t('👩‍🍳 Cooking mode')}</button>
          <a class="btn" href="#/edit/${r.id}">${t('Edit')}</a>
          <button class="btn" data-action="share">${t('Share')}</button>
          <button class="btn danger" data-action="delete">${t('Delete')}</button>
        </div>
      </article>`;

    view.querySelectorAll('[data-scale]').forEach(b => (b.onclick = () => { factor = +b.dataset.scale; draw(); }));
    $('select.units').onchange = e => { units = e.target.value; try { localStorage.setItem('rb-units', units); } catch {} draw(); };
    view.querySelectorAll('.steps li:not(.sub)').forEach(li => (li.onclick = () => li.classList.toggle('done')));
    $('[data-action=fav]').onclick = async () => {
      try { Object.assign(r, await saveRecipe({ ...r, favorite: !r.favorite })); draw(); } catch (e) { toast(e.message); }
    };
    $('[data-action=delete]').onclick = async () => {
      if (!confirm(t('Delete “{title}”?', { title: r.title }))) return;
      try { await deleteRecipe(r.id, r.updatedAt); toast(t('Recipe deleted')); location.hash = '#/'; } catch (e) { toast(e.message); }
    };
    $('[data-action=share]').onclick = () => shareRecipe(r);
    $('[data-action=cook]').onclick = () => { cookFactor = factor; location.hash = `#/cook/${r.id}`; };
    $('[data-action=shop]').onclick = () => offerToShopping([{ title: r.title, lines: (r.ingredients || []).map(l => scaleLine(l, factor)) }]);
    if (MEAL_PLAN) $('[data-action=plan]').onclick = () => addToPlan(r);
    const nb = $('[data-action=nutrition]');
    if (nb) nb.onclick = async () => {
      nb.disabled = true; nb.textContent = t('Calculating… (about 15 seconds)');
      try {
        Object.assign(r, await api(`/api/recipes/${encodeURIComponent(r.id)}/nutrition`, { method: 'POST', body: {} }));
        await saveCached(r);
        draw();
      } catch (e) { toast(e.message, 4000); nb.disabled = false; nb.textContent = t('Estimate with AI'); }
    };
    $('[data-action=coll]').onclick = () => editCollections(r, saved => { Object.assign(r, saved); draw(); });
    $$('[data-coll]').forEach(a => (a.onclick = () => { listTag = `c:${a.dataset.coll}`; listQuery = ''; }));
  };
  draw();
}

// Nutrition values: given by the recipe's source (source 'recipe'), or estimated by AI from the ingredients
const NUTRITION_BASIS = { serving: 'per serving', '100g': 'per 100 g', recipe: 'for the whole recipe' };
function nutritionSummary({ basis, perServing: p }) {
  const part = (label, v, unit) => (v == null ? '' : `${label ? `${label} ` : ''}${String(v).replace('.', lang === 'bg' ? ',' : '.')} ${unit}`);
  return `${t(NUTRITION_BASIS[basis] || 'per serving')}: ` + [part('', p.kcal, 'kcal'), part(t('Protein'), p.protein_g, t('g')), part(t('Carbohydrates'), p.carbs_g, t('g')),
    part(t('of which sugars'), p.sugar_g, t('g')), part(t('Fat'), p.fat_g, t('g')), part(t('of which saturates'), p.saturated_fat_g, t('g')),
    part(t('Fibre'), p.fiber_g, t('g')), part(t('Salt'), p.salt_g, t('g'))].filter(Boolean).join(', ');
}
function nutritionHtml(r) {
  const n = r.nutrition;
  const hasIng = (r.ingredients || []).some(l => !l.startsWith('## '));
  if (!n) return aiEnabled && hasIng ? `<section class="nutrition">
      <h2>${t('Nutrition')}</h2>
      <p class="muted small">${t('Get an estimate of calories, protein, carbs and fat per serving.')}</p>
      <button class="btn small" data-action="nutrition">✨ ${t('Estimate with AI')}</button>
    </section>` : '';
  const p = n.perServing;
  const fromSource = n.source === 'recipe';
  const row = (label, v, unit, sub = false) => v == null ? '' : `<tr class="${sub ? 'sub' : ''}"><td>${label}</td><td>${String(v).replace('.', lang === 'bg' ? ',' : '.')} ${unit}</td></tr>`;
  return `<section class="nutrition">
    <h2>${t('Nutrition')} <span class="muted small">${t(NUTRITION_BASIS[n.basis] || 'per serving')}</span></h2>
    ${p.kcal == null ? '' : `<div class="kcal"><b>${p.kcal}</b> kcal</div>`}
    <table>
      ${row(t('Protein'), p.protein_g, t('g'))}
      ${row(t('Carbohydrates'), p.carbs_g, t('g'))}
      ${row(t('of which sugars'), p.sugar_g, t('g'), true)}
      ${row(t('Fat'), p.fat_g, t('g'))}
      ${row(t('of which saturates'), p.saturated_fat_g, t('g'), true)}
      ${row(t('Fibre'), p.fiber_g, t('g'))}
      ${row(t('Salt'), p.salt_g, t('g'))}
    </table>
    <p class="muted small">${fromSource ? t('Values given in the recipe itself.') : `${t('AI estimate for {n} servings, accuracy: {c}.', { n: String(n.servings).replace('.', lang === 'bg' ? ',' : '.'), c: t(n.confidence) })} ${esc(n.note)}
      ${aiEnabled ? `<button class="link" data-action="nutrition">${t('Recalculate')}</button>` : ''}`}</p>
  </section>`;
}

// Put a recipe into your own collections ("Christmas", "Quick dinners"...)
async function editCollections(r, onSaved) {
  const all = [...new Set([...(await allRecipes()).flatMap(x => x.collections || []), ...(r.collections || [])])].sort();
  openSheet(`
    <h2>${t('Collections')}</h2>
    <p class="muted small">${esc(r.title)}</p>
    <form class="stack">
      ${all.length ? `<div class="pick-list">${all.map(c => `<label><input type="checkbox" value="${esc(c)}" ${(r.collections || []).includes(c) ? 'checked' : ''}><span>📁 ${esc(c)}</span></label>`).join('')}</div>` : `<p class="muted small">${t('Collections group recipes your way, for example “Christmas” or “Quick dinners”.')}</p>`}
      <input name="name" maxlength="60" placeholder="${t('New collection, e.g. Quick dinners')}" autocomplete="off">
      <button class="btn primary">${t('Save')}</button>
    </form>`, (panel, close) => {
    panel.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const collections = [...$$('input[type=checkbox]:checked', panel).map(i => i.value), e.target.name.value.trim()].filter(Boolean);
      try { onSaved(await saveRecipe({ ...r, collections })); close(); toast(t('Saved')); } catch (ex) { toast(ex.message); }
    };
  });
}

async function shareRecipe(r) {
  openSheet(`
    <h2>${t('Share')}</h2>
    <div class="add-options">
      <button data-a="text"><span>💬</span><b>${t('Send as text')}</b><small>${t('The whole recipe in a message')}</small></button>
      <button data-a="link"><span>🔗</span><b>${t('Share a link')}</b><small>${t('Anyone with the link can view it and save it to their Recipe Box')}</small></button>
    </div>
    <div class="share-link" hidden></div>`, (panel, close) => {
    panel.querySelector('[data-a=text]').onclick = () => { close(); shareAsText(r); };
    panel.querySelector('[data-a=link]').onclick = async () => {
      const box = panel.querySelector('.share-link');
      try {
        const { url } = await api(`/api/recipes/${encodeURIComponent(r.id)}/share`, { method: 'POST', body: {} });
        panel.querySelector('.add-options').hidden = true;
        box.hidden = false;
        box.innerHTML = `<p class="muted small">${t('Anyone with this link can view this recipe.')}</p>
          <input readonly value="${esc(url)}" aria-label="${t('Link')}">
          <div class="actions">
            <button class="btn primary" data-a="send">${navigator.share ? t('Send link') : t('Copy link')}</button>
            <button class="btn danger" data-a="stop">${t('Stop sharing')}</button>
          </div>`;
        box.querySelector('input').onclick = e => e.target.select();
        box.querySelector('[data-a=send]').onclick = async () => {
          if (navigator.share) { try { await navigator.share({ title: r.title, url }); } catch {} return; }
          try { await navigator.clipboard.writeText(url); toast(t('Link copied')); } catch { box.querySelector('input').select(); }
        };
        box.querySelector('[data-a=stop]').onclick = async () => {
          try { await api(`/api/recipes/${encodeURIComponent(r.id)}/share`, { method: 'DELETE' }); close(); toast(t('The link no longer works')); } catch (e) { toast(e.message); }
        };
      } catch (e) { toast(e.message); }
    };
  });
}

async function shareAsText(r) {
  const text = `${r.title}\n\n${r.servings ? `${t('Servings: {s}', { s: r.servings })}\n\n` : ''}${t('Ingredients:')}\n${(r.ingredients || []).map(i => `• ${i}`).join('\n')}\n\n${t('Steps:')}\n${(r.steps || []).map((s, i) => `${i + 1}. ${s}`).join('\n')}${r.sourceUrl ? `\n\n${r.sourceUrl}` : ''}`;
  if (navigator.share) { try { await navigator.share({ title: r.title, text }); } catch {} return; }
  await navigator.clipboard.writeText(text); toast(t('Recipe copied to clipboard'));
}

async function renderEdit(id) {
  const existing = id ? await getRecipe(id) : null;
  const r = existing || draft || { title: '', ingredients: [], steps: [], tags: [] };
  const isImport = !existing && draft;
  view.innerHTML = `
    <form class="edit" autocomplete="off">
      <h1>${existing ? t('Edit recipe') : isImport ? t('Check the imported recipe') : t('New recipe')}</h1>
      ${isImport ? `<p class="hint">${draft._from === 'photo' && !draft._ai ? t('Text recognition is not perfect. Check the lines below and fix anything it misread, then save.') : t('Here is what we found. Make any changes, then save.')}</p>` : ''}
      ${isImport && draft._warning ? `<p class="hint warn">⚠️ ${esc(draft._warning)}</p>` : ''}

      <div class="photo-field">
        <div class="photo-prev">${r.image ? `<img src="${esc(r.image)}" alt="" referrerpolicy="no-referrer">` : `<span>${t('No photo')}</span>`}</div>
        <div class="photo-btns">
          <button type="button" class="btn small" data-act="cam">${t('📷 Take photo')}</button>
          <button type="button" class="btn small" data-act="pick">${t('Choose photo')}</button>
          ${r.image ? `<button type="button" class="btn small ghost" data-act="rm">${t('Remove')}</button>` : ''}
        </div>
      </div>

      <label>${t('Title')}<input name="title" required value="${esc(r.title)}" placeholder="${esc(t("e.g. Grandma's banitsa"))}"></label>
      <label>${t('Short description')}<input name="description" value="${esc(r.description)}"></label>
      <div class="row">
        <label>${t('Servings')}<input name="servings" value="${esc(r.servings)}" placeholder="4"></label>
        <label>${t('Prep (min)')}<input name="prepTime" type="number" min="0" inputmode="numeric" value="${r.prepTime ?? ''}"></label>
        <label>${t('Cook (min)')}<input name="cookTime" type="number" min="0" inputmode="numeric" value="${r.cookTime ?? ''}"></label>
        <label>${t('Total (min)')}<input name="totalTime" type="number" min="0" inputmode="numeric" value="${r.totalTime ?? ''}"></label>
      </div>
      <label>${t('Ingredients')} <span class="muted small">${t('one per line')}</span>
        <textarea name="ingredients" rows="8" placeholder="${esc(t('500 g flour\n2 eggs\n1 tsp salt')).replace(/\n/g, '&#10;')}">${esc((r.ingredients || []).join('\n'))}</textarea></label>
      <label>${t('Steps')} <span class="muted small">${t('one per line')}</span>
        <textarea name="steps" rows="8" placeholder="${esc(t('Mix the flour and salt.\nAdd the eggs...')).replace(/\n/g, '&#10;')}">${esc((r.steps || []).join('\n'))}</textarea></label>
      <label>${t('Tags')} <span class="muted small">${t('comma separated')}</span><input name="tags" value="${esc((r.tags || []).join(', '))}" placeholder="${t('dinner, vegetarian')}"></label>
      <label>${t('Notes')}<textarea name="notes" rows="3">${esc(r.notes)}</textarea></label>
      ${r.nutrition?.source === 'recipe' ? `<label class="check"><input type="checkbox" name="keepNutrition" checked><span>${t('Save the nutrition values from the source')}<small class="muted">${esc(nutritionSummary(r.nutrition))}</small></span></label>` : ''}
      <label>${t('Source link')}<input name="sourceUrl" type="url" value="${esc(r.sourceUrl)}" placeholder="https://"></label>
      ${r._rawText ? `<details class="raw"><summary>${draft?._from === 'photo' ? t('Recognised text from the photo') : draft?._from === 'video' ? t('What is said in the video') : draft?._from === 'voice' ? t('What you said') : t('Original text from the post')}</summary><pre>${esc(r._rawText)}</pre></details>` : ''}

      <div class="actions sticky">
        <button type="button" class="btn" data-act="cancel">${t('Cancel')}</button>
        <button class="btn primary" type="submit">${t('Save recipe')}</button>
      </div>
    </form>`;

  const form = $('form.edit');
  let image = r.image || '';
  const setPhoto = async camera => {
    const [f] = await pickFiles({ camera });
    if (!f) return;
    try { image = await resizeImage(f); } catch (e) { toast(e.message, 4000); return; }
    $('.photo-prev').innerHTML = `<img src="${image}" alt="">`;
  };
  form.querySelector('[data-act=cam]').onclick = () => setPhoto(true);
  form.querySelector('[data-act=pick]').onclick = () => setPhoto(false);
  const rm = form.querySelector('[data-act=rm]');
  if (rm) rm.onclick = () => { image = ''; $('.photo-prev').innerHTML = `<span>${t('No photo')}</span>`; rm.remove(); };
  form.querySelector('[data-act=cancel]').onclick = () => { draft = null; history.length > 1 ? history.back() : (location.hash = '#/'); };

  form.onsubmit = async e => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    const num = v => (v === '' ? null : Math.max(0, parseInt(v, 10)) || null);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true; btn.textContent = t('Saving…');
    let saved;
    try {
      saved = await saveRecipe({
      ...(existing || {}),
      title: d.title.trim(), description: d.description.trim(), image,
      servings: d.servings.trim(), prepTime: num(d.prepTime), cookTime: num(d.cookTime), totalTime: num(d.totalTime),
      ingredients: lines(d.ingredients), steps: lines(d.steps),
      tags: d.tags.split(',').map(t => t.trim().toLowerCase()).filter(Boolean),
      notes: d.notes.trim(), sourceUrl: d.sourceUrl.trim(),
      nutrition: r.nutrition?.source === 'recipe' ? (d.keepNutrition ? r.nutrition : null)
        : existing && lines(d.ingredients).join('\n') === (existing.ingredients || []).join('\n') && d.servings.trim() === (existing.servings || '') ? existing.nutrition : null,
      });
    } catch (ex) {
      btn.disabled = false; btn.textContent = t('Save recipe');
      toast(ex.message, 4000);
      return;
    }
    draft = null;
    toast(saved._pending ? t('Saved on this device. It will sync when you are back online.') : t('Saved'), saved._pending ? 4000 : 2600);
    location.replace(`#/recipe/${saved.id}`);
  };
}

function renderSettings() {
  view.innerHTML = `
    <div class="settings">
      <h1>${t('Account')}</h1>
      <p class="muted">${t('Logged in as <b>{email}</b>. Your recipes are saved to your account, so they appear on every phone and computer where you log in.', { email: esc(user.email) })}</p>
      ${emailEnabled ? `<p class="small">${user.emailVerified ? t('✅ Email confirmed') : `${t('⚠️ Email not confirmed yet.')} <button class="link" data-act="resend">${t('Send the link again')}</button>`}</p>` : ''}
      <div class="actions"><button class="btn" data-act="logout">${t('Log out')}</button></div>

      <h2>${t('Language')}</h2>
      <div class="scaler lang-pick">
        <button class="${lang === 'bg' ? 'on' : ''}" data-lang="bg">Български</button>
        <button class="${lang === 'en' ? 'on' : ''}" data-lang="en">English</button>
      </div>

      <h2>${user.hasPassword === false ? t('Set a password') : t('Change password')}</h2>
      ${user.hasPassword === false ? `<p class="muted small">${t('You sign in with Google. Set a password if you also want to log in with your email.')}</p>` : ''}
      <form class="stack pw-form" autocomplete="on">
        <input type="email" name="username" value="${esc(user.email)}" autocomplete="username" hidden>
        ${user.hasPassword === false ? '' : `<label>${t('Current password')}<input name="current" type="password" required autocomplete="current-password"></label>`}
        <label>${t('New password')}<input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="${t('At least 8 characters')}"></label>
        <p class="error" hidden></p>
        <button class="btn">${t('Change password')}</button>
      </form>

      <h2>${t('Trash')}</h2>
      <p class="muted">${t('Deleted recipes can be restored for 30 days.')}</p>
      <button class="btn" data-act="trash">${t('View deleted recipes')}</button>
      <h2>${t('Backup')}</h2>
      <p class="muted">${t('Restore adds missing recipes and skips existing ones.')}</p>
      <div class="actions">
        <button class="btn" data-act="export">${t('Download backup')}</button>
        <button class="btn" data-act="import">${t('Restore from backup')}</button>
      </div>

      <h2>${t('Install on your phone')}</h2>
      <p class="muted">${t("Open this page in your phone's browser. On iPhone tap Share, then “Add to Home Screen”. On Android tap the menu, then “Install app”. It then opens like a normal app.")}</p>

      <h2>${t('Your data and privacy')}</h2>
      <p class="muted">${t('Download everything we store about you: your account details and all your recipes.')}</p>
      <div class="actions"><a class="btn" href="/api/account/export" download>${t('Download all my data')}</a></div>
      <p class="small legal-links"><a href="/privacy.html">${t('Privacy policy')}</a> · <a href="/terms.html">${t('Terms of use')}</a></p>

      <h2>${t('Delete account')}</h2>
      <p class="muted">${t('Permanently deletes your account and all your recipes. Download a backup first if you want to keep them.')}</p>
      <div class="actions"><button class="btn danger" data-act="delete">${t('Delete my account')}</button></div>
    </div>`;
  const resendBtn = $('[data-act=resend]');
  if (resendBtn) resendBtn.onclick = () => resendVerification(resendBtn);
  $$('[data-lang]').forEach(b => (b.onclick = () => { setLang(b.dataset.lang); renderChrome(); renderSettings(); }));
  const pw = $('.pw-form');
  pw.onsubmit = async e => {
    e.preventDefault();
    const btn = pw.querySelector('button'); const err = pw.querySelector('.error');
    btn.disabled = true; err.hidden = true;
    try {
      await api('/api/password', { method: 'POST', body: { current: pw.current?.value || '', password: pw.password.value } });
      pw.reset(); toast(t('Password changed. Other devices were logged out.'), 4000);
      if (user.hasPassword === false) { user.hasPassword = true; renderSettings(); }
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    btn.disabled = false;
  };
  $('[data-act=trash]').onclick = async () => {
    try {
      const { recipes } = await api('/api/trash');
      openSheet(`<h2>${t('Trash')}</h2>
        ${recipes.length ? recipes.map(r => `<div class="actions"><span>${esc(r.title)}</span>
          <button class="btn small" data-restore="${esc(r.id)}">${t('Restore')}</button></div>`).join('')
          : `<p>${t('Trash is empty')}</p>`}`, (panel, close) => {
        for (const button of panel.querySelectorAll('[data-restore]')) {
          button.onclick = async () => {
            button.disabled = true;
            try {
              const restored = await api('/api/trash/' + button.dataset.restore + '/restore', { method: 'POST', body: {} });
              await saveCached(restored);
              close();
              location.hash = '#/recipe/' + restored.id;
            } catch (error) { button.disabled = false; toast(error.message); }
          };
        }
      });
    } catch (error) { toast(error.message); }
  };
  $('[data-act=logout]').onclick = async () => {
    try { await logOut(); user = null; location.hash = '#/'; route(); } catch (e) { toast(e.message); }
  };
  $('[data-act=delete]').onclick = async () => {
    if (prompt(t('This deletes your account and all your recipes forever. Type DELETE to confirm.')) !== 'DELETE') return;
    try { await deleteAccount(); user = null; toast(t('Your account was deleted')); location.hash = '#/'; route(); } catch (e) { toast(e.message); }
  };
  $('[data-act=export]').onclick = async () => {
    const recipes = await allRecipes();
    try {
      for (const recipe of recipes) {
        if (recipe.image?.startsWith('/api/')) recipe.image = (await api('/api/recipes/' + recipe.id)).image;
      }
    } catch (error) { toast(error.message); return; }
    const data = JSON.stringify({ app: 'recipe-box', version: 2, exportedAt: new Date().toISOString(), recipes });
    download(`recipes-${new Date().toISOString().slice(0, 10)}.json`, data);
  };
  $('[data-act=import]').onclick = async () => {
    const [file] = await pickFiles({ accept: 'application/json,.json' });
    if (!file) return;
    let list;
    try { const data = JSON.parse(await file.text()); list = Array.isArray(data) ? data : data.recipes; if (!Array.isArray(list)) throw 0; }
    catch { toast(t('That file is not a recipe backup')); return; }
    try { const n = await importAll(list, k => toast(t('Restoring… {k} of {n}', { k, n: list.length }))); toast(t('Restored {n} recipes', { n })); }
    catch (e) { toast(e.message, 4000); }
  };
}

const LOGIN_ERRORS = {
  google: 'Signing in with Google did not work. Please try again.',
  state: 'That sign-in took too long or was opened in another browser. Please try again.',
  linked: 'This email is already linked to a different Google account.',
  limit: 'Too many attempts. Please wait 15 minutes and try again.',
};
function renderAuth(mode = 'login', error = '') {
  const signup = mode === 'signup';
  $('#back').hidden = true; $('#settings-link').hidden = true;
  view.innerHTML = `
    <div class="auth">
      <div class="auth-hero">
        <div class="empty-icon">🍲</div>
        <h1>${signup ? t('Create your recipe box') : t('Welcome back')}</h1>
        <p class="muted">${t('Save your recipes, snap them from a cookbook with your camera, or import them from any recipe website. They follow you to every device.')}</p>
      </div>
      ${googleEnabled ? `<a class="btn google-btn" href="/api/auth/google"><svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>${t('Continue with Google')}</a>
      <p class="or"><span>${t('or with email')}</span></p>` : ''}
      <form class="stack" autocomplete="on">
        ${signup ? `<label>${t('Your name')}<input name="name" autocomplete="name" placeholder="${t('Optional')}"></label>` : ''}
        <label>${t('Email')}<input name="email" type="email" required autocomplete="email" inputmode="email"></label>
        <label>${t('Password')}<input name="password" type="password" required minlength="${signup ? 8 : 1}" autocomplete="${signup ? 'new-password' : 'current-password'}" placeholder="${signup ? t('At least 8 characters') : ''}"></label>
        <p class="error" hidden></p>
        <button class="btn primary">${signup ? t('Create account') : t('Log in')}</button>
        ${!signup && emailEnabled ? `<a href="#" class="center small" data-forgot>${t('Forgot your password?')}</a>` : ''}
      </form>
      <p class="center muted">${signup ? t('Already have an account?') : t('New here?')}
        <a href="#" data-switch>${signup ? t('Log in') : t('Create an account')}</a></p>
      <p class="center small muted legal-links"><a href="/privacy.html">${t('Privacy policy')}</a> · <a href="/terms.html">${t('Terms of use')}</a></p>
    </div>`;
  if (error) { const el = $('.auth .error'); el.textContent = t(LOGIN_ERRORS[error] || LOGIN_ERRORS.google); el.hidden = false; }
  $('[data-switch]').onclick = e => { e.preventDefault(); renderAuth(signup ? 'login' : 'signup'); };
  const forgot = $('[data-forgot]');
  if (forgot) forgot.onclick = e => { e.preventDefault(); renderForgot($('.auth [name=email]').value); };
  const form = $('.auth form');
  form.onsubmit = async e => {
    e.preventDefault();
    const btn = form.querySelector('button'); const err = form.querySelector('.error');
    btn.disabled = true; err.hidden = true;
    const body = Object.fromEntries(new FormData(form));
    try {
      user = await (signup ? signUp(body) : logIn(body));
      renderChrome();
      await offerLegacyMove();
      await savePendingShare();
      route();
      if (pendingSharedUrl) { openUrlSheet(pendingSharedUrl); pendingSharedUrl = null; }
    } catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; }
  };
}

async function resendVerification(btn) {
  btn.disabled = true;
  try { await api('/api/verify/send', { method: 'POST', body: {} }); toast(t('Sent. Check your inbox at {email}', { email: user.email }), 4000); }
  catch (e) { toast(e.message, 4000); btn.disabled = false; }
}

function authShell(title, text, inner) {
  $('#back').hidden = true;
  view.innerHTML = `<div class="auth"><div class="auth-hero"><div class="empty-icon">🍲</div><h1>${title}</h1>${text ? `<p class="muted">${text}</p>` : ''}</div>${inner}</div>`;
}

function renderForgot(email = '') {
  authShell(t('Forgot your password?'), t('Enter your email and we will send you a link to choose a new password.'), `
    <form class="stack">
      <label>${t('Email')}<input name="email" type="email" required autocomplete="email" inputmode="email" value="${esc(email)}"></label>
      <p class="error" hidden></p>
      <button class="btn primary">${t('Send reset link')}</button>
    </form>
    <p class="center muted"><a href="#" data-back>${t('Back to log in')}</a></p>`);
  $('[data-back]').onclick = e => { e.preventDefault(); renderAuth(); };
  const form = $('.auth form');
  form.onsubmit = async e => {
    e.preventDefault();
    const btn = form.querySelector('button'); const err = form.querySelector('.error');
    btn.disabled = true; err.hidden = true;
    try {
      await api('/api/forgot', { method: 'POST', body: { email: form.email.value } });
      authShell(t('Check your email'), t('If there is an account for <b>{email}</b>, we just sent it a link to choose a new password. The link works for 1 hour. Check your spam folder too.', { email: esc(form.email.value) }),
        `<p class="center"><a href="#" data-back>${t('Back to log in')}</a></p>`);
      $('[data-back]').onclick = ev => { ev.preventDefault(); renderAuth(); };
    } catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; }
  };
}

function renderReset(token) {
  authShell(t('Choose a new password'), '', `
    <form class="stack">
      <label>${t('New password')}<input name="password" type="password" required minlength="8" autocomplete="new-password" placeholder="${t('At least 8 characters')}"></label>
      <p class="error" hidden></p>
      <button class="btn primary">${t('Save new password')}</button>
    </form>`);
  const form = $('.auth form');
  form.onsubmit = async e => {
    e.preventDefault();
    const btn = form.querySelector('button'); const err = form.querySelector('.error');
    btn.disabled = true; err.hidden = true;
    try {
      user = await resetPassword({ token, password: form.password.value });
      renderChrome();
      toast(t('Password changed. You are logged in.'), 4000);
      location.replace('#/');
    } catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; }
  };
}

async function renderVerify(token) {
  authShell(t('Confirming your email…'), '', '');
  try {
    const res = await api('/api/verify', { method: 'POST', body: { token } });
    if (user && user.id === res.user.id) user = res.user;
    authShell(t('Email confirmed ✅'), t('Thanks! Your email address is confirmed.'), `<p class="center"><a class="btn primary" href="#/">${user ? t('Go to my recipes') : t('Log in')}</a></p>`);
  } catch (e) {
    authShell(t('Link not valid'), esc(e.message), `<p class="center"><a class="btn" href="#/">${t('Open Recipe Box')}</a></p>`);
  }
}

// "Save to my Recipe Box" on a shared page while logged out: finish it once logged in
async function savePendingShare() {
  if (!user) return; // kept until after log in / sign up
  let token = null;
  try { token = localStorage.getItem('rb-pending-share'); localStorage.removeItem('rb-pending-share'); } catch {}
  if (!token) return;
  try {
    const saved = await api(`/api/shared/${encodeURIComponent(token)}/save`, { method: 'POST', body: {} });
    toast(t('Saved “{title}” to your recipes', { title: saved.title }), 3500);
    location.hash = `#/recipe/${saved.id}`;
  } catch (e) { toast(e.message, 4000); }
}

// Recipes saved on this device before accounts existed: move them into the account
async function offerLegacyMove() {
  let list = [];
  try { list = await legacyRecipes(); } catch { return; }
  if (!list.length) return;
  if (!confirm(t('This device has {n} recipes saved from before you had an account. Add them to your account?', { n: list.length }))) return;
  try { toast(t('Added {n} recipes to your account', { n: await moveLegacyRecipes() })); } catch (e) { toast(e.message, 4000); }
}

// ---------- add / import ----------
function openAddSheet() {
  openSheet(`
    <h2>${t('Add a recipe')}</h2>
    <div class="add-options">
      <button data-a="cam"><span>📷</span><b>${t('Take a photo')}</b><small>${t('Of a cookbook page or a handwritten card')}</small></button>
      <button data-a="upload"><span>🖼️</span><b>${t('Upload photos')}</b><small>${t('One or more pictures of a recipe')}</small></button>
      ${aiEnabled ? `<button data-a="video"><span>🎬</span><b>${t('From a video')}</b><small>${t('A recipe video saved on your phone, e.g. from TikTok or Instagram. We read the text shown on screen.')}</small></button>` : ''}
      ${voiceMode() ? `<button data-a="voice"><span>🎙️</span><b>${t('Dictate it')}</b><small>${t('Say the ingredients and how to make it. We write the recipe down for you.')}</small></button>` : ''}
      <button data-a="url"><span>🔗</span><b>${t('From a link')}</b><small>${t('Recipe website, YouTube, TikTok, Instagram or Facebook')}</small></button>
      <button data-a="paste"><span>📋</span><b>${t('Paste text')}</b><small>${t('Copied from a message or a document')}</small></button>
      <button data-a="manual"><span>✍️</span><b>${t('Write it myself')}</b><small>${t('Start with an empty recipe')}</small></button>
    </div>`, (panel, close) => {
    panel.querySelector('[data-a=manual]').onclick = () => { close(); draft = null; location.hash = '#/new'; };
    panel.querySelector('[data-a=cam]').onclick = async () => { close(); importFromPhotos(await pickFiles({ camera: true })); };
    panel.querySelector('[data-a=upload]').onclick = async () => { close(); importFromPhotos(await pickFiles({ multiple: true })); };
    panel.querySelector('[data-a=url]').onclick = () => { close(); openUrlSheet(); };
    const video = panel.querySelector('[data-a=video]');
    if (video) video.onclick = async () => { close(); importFromVideo((await pickFiles({ accept: 'video/*' }))[0]); };
    const voice = panel.querySelector('[data-a=voice]');
    if (voice) voice.onclick = () => { close(); importFromVoice(); };
    panel.querySelector('[data-a=paste]').onclick = () => { close(); openPasteSheet(); };
  });
}

function openUrlSheet(prefill = '') {
  openSheet(`
    <h2>${t('Import from a link')}</h2>
    <p class="muted small">${aiEnabled ? t('Recipe websites, YouTube videos and Shorts, TikTok, Instagram and Facebook posts. From a post, we read the recipe from its caption and, for YouTube, from what is said in the video.') : t('Recipe websites, YouTube videos and Shorts, TikTok, Instagram and Facebook posts. From a post, we read the recipe from its caption.')}${aiEnabled ? ` ${t('If a TikTok or Instagram recipe is only spoken or shown in the video, save the video to your phone and use "From a video".')}` : ''}</p>
    <form class="stack">
      <input name="url" type="url" required placeholder="https://www.example.com/recipe" value="${esc(prefill)}" autofocus>
      <p class="error" hidden></p>
      <button class="btn primary">${t('Import')}</button>
    </form>`, (panel, close) => {
    const form = panel.querySelector('form');
    form.onsubmit = async e => {
      e.preventDefault();
      const btn = form.querySelector('button'); const err = form.querySelector('.error');
      btn.disabled = true; btn.textContent = /youtu|tiktok|instagram|facebook|fb\.watch/i.test(form.url.value) ? t('Reading the post… (can take up to 30 seconds)') : t('Reading the page…'); err.hidden = true;
      try {
        const data = await api(`/api/import?url=${encodeURIComponent(form.url.value.trim())}&lang=${lang}`);
        draft = { ...data, _from: 'url' };
        close(); location.hash = '#/new';
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false; btn.disabled = false; btn.textContent = t('Import');
      }
    };
  });
}

function openPasteSheet() {
  openSheet(`
    <h2>${t('Paste recipe text')}</h2>
    <form class="stack">
      <textarea name="text" rows="10" required placeholder="${t('Paste the whole recipe here. We will find the title, ingredients and steps.')}"></textarea>
      <button class="btn primary">${t('Continue')}</button>
    </form>`, (panel, close) => {
    panel.querySelector('form').onsubmit = e => {
      e.preventDefault();
      const text = e.target.text.value;
      if (/^https?:\/\/\S+$/.test(text.trim())) { close(); openUrlSheet(text.trim()); return; }
      draft = { ...parseRecipeText(text), _from: 'paste' };
      close(); location.hash = '#/new';
    };
  });
}

async function importFromVideo(file) {
  if (!file) return;
  if (file.size > 200 * 1024 * 1024) return toast(t('That video is too large (200 MB at most).'), 4000);
  let cancelled = false;
  const close = openSheet(`
    <h2>${t('Reading the video')}</h2>
    <div class="progress"><div class="bar"></div></div>
    <p class="muted small status">${t('Uploading the video… {p}%', { p: 0 })}</p>
    <button class="btn ghost" data-a="cancel">${t('Cancel')}</button>`, (panel, closeFn) => {
    panel.querySelector('[data-a=cancel]').onclick = () => { cancelled = true; closeFn(); };
  });
  const panel = $('#sheet .sheet-panel');
  const status = text => panel && (panel.querySelector('.status').textContent = text);
  try {
    const data = await uploadVideo(file, `/api/import/video?lang=${lang}`, p => {
      if (p < 1) { panel.querySelector('.bar').style.width = `${Math.round(p * 100)}%`; status(t('Uploading the video… {p}%', { p: Math.round(p * 100) })); return; }
      panel.querySelector('.bar').style.width = '100%';
      panel.querySelector('.progress').classList.add('busy');
      status(speechEnabled ? t('Listening to what is said and reading the text on screen… (can take up to a minute)') : t('Reading the text on screen… (can take up to a minute)'));
    });
    if (cancelled) return;
    draft = { ...data, _from: 'video' };
    close(); location.hash = '#/new';
  } catch (e) {
    if (cancelled) return;
    status(e.message); panel.querySelector('.status').classList.add('error');
    panel.querySelector('.progress').classList.remove('busy');
    panel.querySelector('[data-a=cancel]').textContent = t('Close');
  }
}

// ---------- dictate a recipe ----------
// 'record': the server has speech-to-text, so we record the sound and upload it.
// 'browser': no speech-to-text on the server, but the browser can recognise speech itself (Chrome, Safari).
const SpeechRec = typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition);
function voiceMode() {
  if (!aiEnabled) return null;
  if (speechEnabled && navigator.mediaDevices?.getUserMedia && window.MediaRecorder) return 'record';
  if (SpeechRec) return 'browser';
  return null;
}
const MAX_DICTATION_SECONDS = 10 * 60;

function importFromVoice() {
  const mode = voiceMode();
  if (!mode) return;
  let speech = lang;            // language spoken: 'bg' | 'en'
  let stream = null, recorder = null, chunks = [], recognition = null;
  let recording = false, started = 0, tick = null, finalText = '', cancelled = false;

  const close = openSheet(`
    <h2>${t('Dictate a recipe')}</h2>
    <p class="muted small">${t('Say the name of the dish, the ingredients with their amounts, then how to make it. Speak naturally, we will sort it out.')}</p>
    <div class="voice-lang" role="group" aria-label="${t('Language you speak')}">
      <button type="button" class="chip" data-speech="bg">Български</button>
      <button type="button" class="chip" data-speech="en">English</button>
    </div>
    <div class="voice-rec">
      <button type="button" class="mic" data-a="mic" aria-label="${t('Start recording')}">🎙️</button>
      <div><b class="voice-label">${t('Tap to start')}</b><div class="muted small voice-time"></div></div>
    </div>
    ${mode === 'browser' ? `<textarea class="voice-text" rows="6" hidden placeholder="${t('What you say appears here. You can correct it before you continue.')}"></textarea>` : ''}
    <div class="progress" hidden><div class="bar"></div></div>
    <p class="muted small status"></p>
    <div class="actions">
      <button class="btn ghost" data-a="cancel">${t('Cancel')}</button>
      <button class="btn primary" data-a="done" hidden>${t('Continue')}</button>
    </div>`, (panel, closeFn) => {
    const cancel = () => { cancelled = true; stopAll(); closeFn(); };
    panel.querySelector('[data-a=cancel]').onclick = cancel;
    document.querySelector('#sheet .sheet-backdrop').onclick = cancel;
  });
  const panel = $('#sheet .sheet-panel');
  const q = sel => panel.querySelector(sel);
  const status = (text, isError = false) => { q('.status').textContent = text; q('.status').classList.toggle('error', isError); };
  const textBox = q('.voice-text');

  const showLang = () => panel.querySelectorAll('[data-speech]').forEach(b => b.classList.toggle('on', b.dataset.speech === speech));
  showLang();
  panel.querySelectorAll('[data-speech]').forEach(b => b.onclick = () => { if (!recording) { speech = b.dataset.speech; showLang(); } });

  const fmt = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  function setRecording(on) {
    recording = on;
    q('.mic').classList.toggle('on', on);
    q('.mic').setAttribute('aria-label', on ? t('Stop recording') : t('Start recording'));
    q('.voice-label').textContent = on ? t('Listening… tap to stop') : t('Tap to start');
    panel.querySelectorAll('[data-speech]').forEach(b => { b.disabled = on; });
    clearInterval(tick);
    if (on) {
      started = Date.now();
      q('.voice-time').textContent = fmt(0);
      tick = setInterval(() => {
        const secs = Math.floor((Date.now() - started) / 1000);
        q('.voice-time').textContent = fmt(secs);
        if (secs >= MAX_DICTATION_SECONDS) stop();
      }, 500);
    }
  }
  function stopAll() {
    clearInterval(tick);
    recording = false;
    try { recorder?.state === 'recording' && recorder.stop(); } catch {}
    try { recognition?.abort(); } catch {}
    stream?.getTracks().forEach(tr => tr.stop());
  }

  async function start() {
    status('');
    if (mode === 'record') {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      } catch {
        return status(t('We could not use the microphone. Allow microphone access for this site and try again.'), true);
      }
      if (cancelled) return stopAll();
      const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm'].find(m => MediaRecorder.isTypeSupported?.(m));
      recorder = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
      chunks = [];
      recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
      recorder.onstop = () => { stream.getTracks().forEach(tr => tr.stop()); if (!cancelled) upload(new Blob(chunks, { type: (recorder.mimeType || type || 'audio/webm').split(';')[0] })); };
      recorder.start(1000);
      setRecording(true);
    } else {
      recognition = new SpeechRec();
      recognition.lang = speech === 'bg' ? 'bg-BG' : 'en-US';
      recognition.continuous = true;
      recognition.interimResults = true;
      textBox.hidden = false;
      const base = textBox.value.trim();
      finalText = base ? base + ' ' : '';
      recognition.onresult = e => {
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finalText += r[0].transcript.trim() + ' '; else interim += r[0].transcript;
        }
        textBox.value = (finalText + interim).trim();
        textBox.scrollTop = textBox.scrollHeight;
      };
      recognition.onerror = e => {
        if (e.error === 'no-speech' || e.error === 'aborted') return;
        stopAll(); setRecording(false);
        status(e.error === 'not-allowed' || e.error === 'service-not-allowed'
          ? t('We could not use the microphone. Allow microphone access for this site and try again.')
          : t('Speech recognition stopped. Check your connection and try again.'), true);
      };
      // Phones end recognition after a pause: keep listening until the user taps stop
      recognition.onend = () => { if (recording) { try { recognition.start(); } catch { setRecording(false); } } };
      try { recognition.start(); } catch { return status(t('Speech recognition stopped. Check your connection and try again.'), true); }
      setRecording(true);
    }
  }

  function stop() {
    setRecording(false);
    if (mode === 'record') { try { recorder.stop(); } catch {} return; }
    try { recognition.stop(); } catch {}
    q('[data-a=done]').hidden = !textBox.value.trim();
    q('.voice-label').textContent = t('Tap to add more');
    if (textBox.value.trim()) status(t('Check the text, then tap Continue.'));
  }

  q('[data-a=mic]').onclick = () => (recording ? stop() : start());
  q('[data-a=done]').onclick = () => {
    const text = textBox.value.trim();
    if (text) send(() => api(`/api/import/voice?lang=${lang}&speech=${speech}`, { method: 'POST', body: { transcript: text } }));
  };

  async function upload(blob) {
    if (blob.size < 1000) return status(t('The recording is empty. Please try again and speak a little longer.'), true);
    send(onProgress => uploadVideo(blob, `/api/import/voice?lang=${lang}&speech=${speech}`, onProgress));
  }

  async function send(request) {
    q('.voice-rec').hidden = true;
    q('.voice-lang').hidden = true;
    if (textBox) textBox.hidden = true;
    q('[data-a=done]').hidden = true;
    q('.progress').hidden = false;
    q('.progress').classList.add('busy');
    status(t('Writing down your recipe… (can take up to a minute)'));
    try {
      const data = await request(p => { if (p < 1) status(t('Uploading the recording… {p}%', { p: Math.round(p * 100) })); else status(t('Writing down your recipe… (can take up to a minute)')); });
      if (cancelled) return;
      draft = { ...data, _from: 'voice' };
      close(); location.hash = '#/new';
    } catch (e) {
      if (cancelled) return;
      q('.progress').hidden = true;
      status(e.message, true);
      q('.voice-rec').hidden = false;
      q('.voice-lang').hidden = false;
      q('.voice-label').textContent = t('Tap to try again');
      if (textBox) { textBox.hidden = false; q('[data-a=done]').hidden = !textBox.value.trim(); }
    }
  }
}

let tesseractLoading;
function loadTesseract() {
  tesseractLoading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/tesseract/tesseract.min.js';
    s.onload = () => resolve(window.Tesseract);
    s.onerror = () => { tesseractLoading = null; reject(new Error(t('Could not load text recognition. Check your connection and try again.'))); };
    document.head.appendChild(s);
  });
  return tesseractLoading;
}

async function importFromPhotos(files) {
  if (!files?.length) return;
  let cancelled = false;
  const close = openSheet(`
    <h2>${t('Reading your recipe')}</h2>
    <div class="ocr-thumbs"></div>
    <div class="progress"><div class="bar"></div></div>
    <p class="muted small status">${t('Preparing…')}</p>
    <button class="btn ghost" data-a="cancel">${t('Cancel')}</button>`, (panel, closeFn) => {
    panel.querySelector('[data-a=cancel]').onclick = () => { cancelled = true; closeFn(); };
  });
  const panel = $('#sheet .sheet-panel');
  const status = text => panel && (panel.querySelector('.status').textContent = text);
  const bar = p => panel && (panel.querySelector('.bar').style.width = `${Math.round(p * 100)}%`);
  const askAfterAiFailure = e => new Promise(resolve => {
    panel.querySelector('.progress').hidden = true;
    status(e.status === 429 ? e.message : t('AI reading is not working right now, so the photo was not read. Try again in a little while.'));
    panel.querySelector('.status').classList.add('error');
    const choices = document.createElement('div');
    choices.className = 'stack ai-failed';
    choices.innerHTML = `<button class="btn primary" data-a="retry">${t('Try again')}</button>
      <button class="btn" data-a="device">${t('Read on this device (less accurate)')}</button>`;
    panel.querySelector('.status').after(choices);
    for (const b of choices.children) b.onclick = () => {
      choices.remove();
      panel.querySelector('.progress').hidden = false;
      panel.querySelector('.status').classList.remove('error');
      resolve(b.dataset.a);
    };
  });

  try {
    const images = await Promise.all(files.map(f => resizeImage(f, 2200, 0.9)));
    panel.querySelector('.ocr-thumbs').innerHTML = images.map(src => `<img src="${src}" alt="">`).join('');
    if (aiEnabled && navigator.onLine !== false) {
      // Best quality: Claude reads the photos (handwriting too). Falls back to on-device reading if that fails.
      status(t('Reading the recipe with AI… (can take up to 30 seconds)'));
      panel.querySelector('.progress').classList.add('busy');
      try {
        const small = await Promise.all(files.slice(0, 4).map(f => resizeImage(f, 1600, 0.85)));
        const data = await api('/api/import/photo', { method: 'POST', body: { images: small } });
        if (cancelled) return;
        draft = { ...data, image: await resizeImage(files[0]), _from: 'photo' };
        close(); location.hash = '#/new';
        return;
      } catch (e) {
        if (cancelled) return;
        if (e.status === 422) throw e; // the AI looked and found no recipe: on-device reading won't do better
        // On-device reading is much weaker (it mixes up columns and Bulgarian letters), so the user chooses it knowingly
        panel.querySelector('.progress').classList.remove('busy');
        const choice = await askAfterAiFailure(e);
        if (cancelled) return;
        if (choice === 'retry') { close(); return importFromPhotos(files); }
      }
    }
    status(t('Loading text recognition (first time takes a little longer)…'));
    const Tesseract = await loadTesseract();
    let current = 0;
    const worker = await Tesseract.createWorker(['bul', 'eng'], 1, {
      workerPath: '/vendor/tesseract/worker.min.js', corePath: '/vendor/core', langPath: '/vendor/lang',
      logger: m => {
        if (m.status !== 'recognizing text') return;
        const p = Math.round(m.progress * 100);
        bar((current + m.progress) / images.length);
        status(images.length > 1 ? t('Reading text (photo {i} of {n})… {p}%', { i: current + 1, n: images.length, p }) : t('Reading text… {p}%', { p }));
      },
    });
    const texts = [];
    for (current = 0; current < images.length; current++) {
      if (cancelled) break;
      const { data } = await worker.recognize(images[current]);
      texts.push(data.text);
    }
    await worker.terminate();
    if (cancelled) return;
    const raw = texts.join('\n');
    if (raw.replace(/\s/g, '').length < 15) throw new Error(t('No readable text found. Try a sharper, well lit photo taken straight on.'));
    draft = { ...parseRecipeText(raw), image: await resizeImage(files[0]), _rawText: raw, _from: 'photo' };
    close(); location.hash = '#/new';
  } catch (e) {
    if (cancelled) return;
    status(e.message); panel.querySelector('.status').classList.add('error');
    panel.querySelector('[data-a=cancel]').textContent = t('Close');
  }
}

// Top bar: language switch and labels that depend on the language
// Offline / waiting-to-sync pill in the top bar
async function updateNetPill() {
  const pill = $('#net');
  let n = 0; try { n = await pendingCount(); } catch {}
  const offline = navigator.onLine === false;
  pill.hidden = !user || (!offline && !n);
  pill.textContent = offline ? (n ? t('Offline · {n} to sync', { n }) : t('Offline')) : t('{n} pending', { n });
}
window.addEventListener('online', updateNetPill);
window.addEventListener('offline', updateNetPill);
window.addEventListener('rb-list-conflict', async event => {
  const key = event.detail;
  const title = key === 'shopping' ? t('Shopping') : t('Meal plan');
  openSheet(`<h2>${title}</h2><p>${t('This list changed on another device. Choose which version to keep.')}</p>
    <div class="actions"><button class="btn" data-local>${t('Keep this device')}</button>
    <button class="btn" data-server>${t('Use server version')}</button></div>`, (panel, close) => {
    for (const button of panel.querySelectorAll('button')) {
      button.onclick = async () => {
        try {
          await resolveList(key, button.hasAttribute('data-local'));
          close();
          if (location.hash === '#/' + key) route();
        } catch (error) { toast(error.message); }
      };
    }
  });
});
window.addEventListener('rb-sync-error', e => toast(e.detail, 6000));
window.addEventListener('rb-pending', updateNetPill);
window.addEventListener('rb-synced', async () => { if (!await pendingCount()) toast(t('Back online. Your changes are saved.')); updateNetPill(); if (!location.hash.replace(/^#\/?/, '')) route(); });

function renderChrome() {
  updateNetPill();
  $('#settings-link').hidden = !user;
  const labels = { '': t('Recipes'), plan: t('Meal plan'), shopping: t('Shopping') };
  $$('#tabs a').forEach(a => (a.querySelector('b').textContent = labels[a.dataset.tab]));
  $('#tabs [data-tab=plan]').hidden = !MEAL_PLAN;
  $('#tabs .tab-add b').textContent = t('Add new');
  $('#back').setAttribute('aria-label', t('Back'));
  const lb = $('#lang-btn');
  lb.textContent = lang === 'bg' ? 'EN' : 'БГ';
  lb.setAttribute('aria-label', lang === 'bg' ? 'Switch to English' : 'Превключи на български');
}

// ---------- router ----------
async function route() {
  const [, page, id] = location.hash.replace(/^#\/?/, '/').split('/');
  document.body.classList.remove('cooking');
  $('#back').hidden = !page || page === 'plan' || page === 'shopping';
  const tabs = !!user && !['edit', 'new', 'verify', 'reset', 'cook'].includes(page);
  $('#tabs').hidden = !tabs;
  document.body.classList.toggle('has-tabs', tabs);
  $$('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === (page === 'recipe' ? '' : page || '')));
  window.scrollTo(0, 0);
  if (page === 'verify') return renderVerify(id);
  if (page === 'reset') return renderReset(id);
  if (page === 'login-error') { history.replaceState(null, '', '/#/'); return user ? renderList() : renderAuth('login', id); }
  if (!user) return renderAuth();
  if (!page) return renderList();
  if (page === 'recipe') return renderRecipe(id);
  if (page === 'edit') return renderEdit(id);
  if (page === 'new') return renderEdit(null);
  if (page === 'settings') return renderSettings();
  if (page === 'plan' && MEAL_PLAN) return renderPlan();
  if (page === 'cook') return renderCook(id, { transform: l => convertLine(scaleLine(l, cookFactor), units), stepTransform: s => convertTemps(s, units) });
  if (page === 'shopping') return renderShopping();
  location.hash = '#/';
}

document.addEventListener('click', e => {
  if (e.target.closest('[data-action=add]')) openAddSheet();
});
$('#back').onclick = () => (history.length > 1 ? history.back() : (location.hash = '#/'));
$('#lang-btn').onclick = () => { setLang(lang === 'bg' ? 'en' : 'bg'); renderChrome(); route(); };
window.addEventListener('hashchange', route);

// Share target: Android "Share → Recipe Box" with a link
const shared = new URLSearchParams(location.search);
const sharedUrl = shared.get('url') || (shared.get('text') || '').match(/https?:\/\/\S+/)?.[0];
if (sharedUrl) history.replaceState(null, '', '/#/');

(async () => {
  try { user = await currentUser(); } catch { user = null; }
  try { ({ emailEnabled, aiEnabled, googleEnabled, speechEnabled } = await api('/api/config')); } catch { /* offline */ }
  renderChrome();
  await savePendingShare();
  await route();
  if (sharedUrl) { if (user) openUrlSheet(sharedUrl); else pendingSharedUrl = sharedUrl; }
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
