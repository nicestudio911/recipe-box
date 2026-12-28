// Small shared UI helpers used by every screen.
import { t } from './i18n.js';

export const $ = (sel, el = document) => el.querySelector(sel);
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
export const view = document.getElementById('view');
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const lines = s => String(s || '').split('\n').map(l => l.trim()).filter(Boolean);

// Picture for recipes without a photo: a steaming bowl of soup. Colours are in styles.css (.soup), so it follows dark mode.
export const soupBowl = `<svg class="soup" viewBox="0 0 120 120" aria-hidden="true">
  <g class="soup-steam"><path d="M42 45c-8-10 7-15 0-27"/><path d="M60 41c-9-12 8-18 0-32"/><path d="M78 45c-8-10 7-15 0-27"/></g>
  <path class="soup-foot" d="M44 98h32l3 9a3 3 0 0 1-3 4H44a3 3 0 0 1-3-4z"/>
  <path class="soup-bowl" d="M14 62c0 25 19 42 46 42s46-17 46-42z"/>
  <path class="soup-shine" d="M25 76c4 9 10 14 18 18"/>
  <ellipse class="soup-rim" cx="60" cy="62" rx="48" ry="13"/>
  <ellipse class="soup-broth" cx="60" cy="63" rx="40" ry="8.5"/>
  <g class="soup-carrot"><ellipse cx="45" cy="63" rx="7" ry="3"/><ellipse cx="73" cy="66" rx="6" ry="2.6"/></g>
  <g class="soup-herb"><ellipse cx="59" cy="60" rx="5" ry="1.9" transform="rotate(-14 59 60)"/><ellipse cx="82" cy="60.5" rx="4.5" ry="1.7" transform="rotate(12 82 60.5)"/></g>
</svg>`;

export function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (el.hidden = true), ms);
}

export function fmtMins(m) {
  if (!m) return '';
  const h = Math.floor(m / 60), r = m % 60;
  return h ? `${h} ${t('h')}${r ? ` ${r} ${t('min')}` : ''}` : `${r} ${t('min')}`;
}

// Shrink photos before storing them, so the database stays small
export function resizeImage(file, max = 1400, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => reject(new Error(t('Could not read that image')));
    img.src = URL.createObjectURL(file);
  });
}

// The input has to be in the page while the picker is open: iPhone browsers can throw away an input that is not,
// and then the chosen photo never arrives and nothing happens.
let picker = null;
export function pickFiles({ camera = false, multiple = false, accept = 'image/*' } = {}) {
  picker?.remove(); // left over if an older browser did not tell us the picker was closed
  return new Promise(resolve => {
    const input = picker = document.createElement('input');
    input.type = 'file'; input.accept = accept; input.multiple = multiple;
    if (camera) input.capture = 'environment';
    input.className = 'file-picker'; input.tabIndex = -1; input.setAttribute('aria-hidden', 'true');
    const done = files => { input.remove(); if (picker === input) picker = null; resolve(files); };
    input.onchange = () => done([...input.files]);
    input.oncancel = () => done([]);
    document.body.append(input);
    input.click();
  });
}

export function openSheet(html, onMount) {
  const sheet = $('#sheet');
  sheet.innerHTML = `<div class="sheet-backdrop"></div><div class="sheet-panel" role="dialog" aria-modal="true">${html}</div>`;
  sheet.hidden = false;
  const close = () => { sheet.hidden = true; sheet.innerHTML = ''; };
  sheet.querySelector('.sheet-backdrop').onclick = close;
  onMount?.(sheet.querySelector('.sheet-panel'), close);
  return close;
}

export function download(filename, text, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

// Report errors in the browser to the server, so the owner hears about bugs (a few per page load at most)
let reported = 0;
function reportError(message, stack) {
  if (reported++ >= 3 || !message) return;
  fetch('/api/client-error', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
    body: JSON.stringify({ message: String(message).slice(0, 300), stack: String(stack || '').slice(0, 2000), page: location.hash.split('/').slice(0, 2).join('/') }) }).catch(() => {});
}
if (typeof window !== 'undefined') {
window.addEventListener('error', e => { if (e.error || e.message) reportError(e.message, e.error?.stack); });
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  if (r?.status !== undefined) return; // API errors are already shown to the person
  reportError(r?.message || String(r), r?.stack);
});
}
