// Connects the page to the search engine.

import { combobox } from './combobox.js';
import {
  COUNT_OPTIONS, MISSING_OPTIONS, RATING_OPTIONS, SORTS, TIME_OPTIONS, createEngine,
} from './engine.js';
import {
  FILTER_DEFAULTS, loadSaved, loadSearch, parseSearchLink, recipeLink, searchLink, storeSaved, storeSearch,
} from './state.js';

const DATA_URL = new URL('../data/recipes.bin.gz', import.meta.url);
const PAGE_SIZE = 24;

const $ = (id) => document.getElementById(id);

// Always builds text nodes, never HTML: recipe text and share links are untrusted
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((child) => child !== null));
  return node;
}

const number = (n) => n.toLocaleString();
const plural = (n, word) => `${number(n)} ${word}${n === 1 ? '' : 's'}`;

function duration(minutes) {
  if (!minutes) return 'time unknown';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} hr${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  return plural(Math.round(minutes / (24 * 60)), 'day');
}

let engine;
let state;
let saved = [];
let result = { matches: [], totals: null };
let shown = PAGE_SIZE;
let isShared = false; // viewing someone's link, so don't overwrite this person's own pantry
let dialogReturn = '#';
let openRow = null;
let toastTimer;

const activeStaples = () => (state.staplesOn ? state.staples : []);

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
}

function update(changes) {
  Object.assign(state, changes);
  if (!isShared) storeSearch(state);
  shown = PAGE_SIZE;
  renderSearch();
}

// ---------- share and save ----------

async function share(url, title) {
  // the share sheet is great on phones, copying is more useful on computers
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try {
      await navigator.share({ title, url });
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied');
  } catch {
    $('copy-text').value = url;
    $('copy').showModal();
    $('copy-text').select();
  }
}

function toggleSaved(id) {
  // re-read first, in case another tab saved something
  const current = loadSaved();
  const wasSaved = current.includes(id);
  const changed = wasSaved ? current.filter((x) => x !== id) : [id, ...current];
  if (!storeSaved(changed)) {
    toast("Couldn't save. This browser is blocking storage.");
    return;
  }
  saved = changed;
  toast(wasSaved ? 'Removed from saved' : 'Saved');
  renderSaved();
  // update buttons in place, so keyboard focus isn't lost
  document.querySelectorAll('button[data-save]').forEach(paintSaveButton);
}

function paintSaveButton(button) {
  const on = saved.includes(Number(button.dataset.save));
  button.textContent = on ? 'Saved ✓' : 'Save';
  button.setAttribute('aria-pressed', String(on));
}

function saveButton(id) {
  const button = el('button', { type: 'button', className: 'quiet', onclick: () => toggleSaved(id) });
  button.dataset.save = id;
  paintSaveButton(button);
  return button;
}

function shareButton(recipe) {
  return el('button', {
    type: 'button',
    className: 'quiet',
    textContent: 'Share',
    onclick: () => share(recipeLink(recipe.id), recipe.name),
  });
}

// ---------- recipes ----------

function metaText(recipe) {
  const stars = recipe.ratingCount
    ? `★ ${recipe.rating.toFixed(2)} (${plural(recipe.ratingCount, 'rating')})`
    : 'Not rated';
  return `${stars} · ${duration(recipe.minutes)}`;
}

function swapText(swaps) {
  const first = swaps.slice(0, 2).map(({ need, have }) => `${have} for ${need}`).join(', ');
  return swaps.length > 2 ? `${first} +${swaps.length - 2} more` : first;
}

function recipeCard(row) {
  const recipe = engine.recipe(row, state.pantry, activeStaples(), state.related);
  let match = null;
  if (state.pantry.length) {
    const extra = recipe.missing.slice(0, 3).join(', ') + (recipe.missing.length > 3 ? '…' : '');
    match = el(
      'p',
      { className: 'match' },
      el('span', {
        className: 'pill pantry',
        textContent: `Uses ${recipe.used} of your ${plural(state.pantry.length, 'item')}`,
      }),
      recipe.swaps.length
        ? el('span', { className: 'pill similar', textContent: `Swap: ${swapText(recipe.swaps)}` })
        : null,
      recipe.missing.length
        ? el('span', { className: 'pill missing', textContent: `Need ${recipe.missing.length}: ${extra}` })
        : null,
    );
  }
  return el(
    'li',
    { className: 'recipe' },
    el('a', { className: 'title', href: `#recipe/${recipe.id}`, textContent: recipe.name }),
    el('p', { className: 'meta', textContent: metaText(recipe) }),
    match,
    el('div', { className: 'row' }, saveButton(recipe.id), shareButton(recipe)),
  );
}

function showRecipe(row) {
  openRow = row;
  const recipe = engine.recipe(row, state.pantry, activeStaples(), state.related);
  const hasPantry = state.pantry.length > 0;
  const labels = { pantry: 'have it', staple: 'staple', missing: 'need it' };

  $('recipe-title').textContent = recipe.name;
  $('recipe-meta').textContent = metaText(recipe);
  $('recipe-ingredients').replaceChildren(...recipe.items.map((item) => el(
    'li',
    {},
    el('span', { textContent: item.text }),
    hasPantry
      ? el('span', {
        className: `pill ${item.status}`,
        textContent: item.status === 'similar' ? `use ${item.using.join(' + ')}` : labels[item.status],
      })
      : null,
  )));
  $('recipe-actions').replaceChildren(
    el('a', {
      className: 'button',
      href: recipe.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      textContent: 'Full recipe on Food.com ↗',
    }),
    saveButton(recipe.id),
    shareButton(recipe),
  );
  if (!$('recipe').open) $('recipe').showModal();
}

// Fix the URL right away: the dialog's own close event can come a few frames late,
// and until then clicking the same recipe again would do nothing.
function closeRecipe() {
  $('recipe').close();
  openRow = null;
  if (location.hash.startsWith('#recipe/')) history.replaceState(null, '', dialogReturn);
}

// ---------- rendering ----------

function renderChips(key) {
  const chips = state[key].map((name, index) => el(
    'li',
    { className: 'chip' },
    name,
    el('button', {
      type: 'button',
      textContent: '×',
      ariaLabel: `Remove ${name}`,
      onclick: () => {
        update({ [key]: state[key].filter((x) => x !== name) });
        const buttons = $(`${key}-chips`).querySelectorAll('button');
        (buttons[Math.min(index, buttons.length - 1)] ?? $(`${key}-input`)).focus();
      },
    }),
  ));
  $(`${key}-chips`).replaceChildren(...chips);
}

function renderFilters() {
  const { totals } = result;
  const paint = (id, options, key, label, counts) => {
    const select = $(id);
    options.forEach((value, i) => {
      select.options[i].textContent = `${label(value)} (${number(counts[i])})`;
    });
    select.value = String(state[key]);
  };
  paint('filter-rating', RATING_OPTIONS, 'minRating',
    (v) => (!v ? 'Any' : v === 5 ? '5 only' : `${v}+`), totals.rating);
  paint('filter-count', COUNT_OPTIONS, 'minCount', (v) => (v ? `${v}+` : 'Any'), totals.count);
  paint('filter-time', TIME_OPTIONS, 'maxMinutes', (v) => (v ? `≤ ${duration(v)}` : 'Any'), totals.time);
  $('filter-category').value = state.category;
  $('sort').value = state.sort;

  $('related').checked = state.related;
  const added = totals.related[1] - totals.related[0];
  $('related-total').textContent = state.pantry.length ? `(+${number(added)})` : '';

  MISSING_OPTIONS.forEach((value, i) => {
    $(`missing-${value}`).checked = state.maxMissing === value;
    $(`missing-total-${value}`).textContent = state.pantry.length ? `(${number(totals.missing[i])})` : '';
  });
}

function renderResults() {
  const { matches } = result;
  const hasPantry = state.pantry.length > 0;
  $('results-title').textContent = hasPantry ? plural(matches.length, 'recipe') : '3. Get your recipes';
  $('results-tools').hidden = !hasPantry;

  let message = '';
  if (!hasPantry) {
    message = `Add an ingredient to search ${number(engine.count)} recipes.`;
  } else if (!matches.length) {
    message = state.maxMissing < 2
      ? 'No matches. Try allowing more missing items, or loosening the filters.'
      : 'No matches. Try loosening the filters, or adding more ingredients.';
  }
  $('results-empty').textContent = message;
  $('results-empty').hidden = !message;

  $('results-list').replaceChildren(...matches.slice(0, shown).map(recipeCard));
  $('more').hidden = matches.length <= shown;
}

function renderSearch() {
  result = engine.search({ ...state, staples: activeStaples() });
  renderChips('pantry');
  renderChips('staples');
  $('pantry-clear').hidden = !state.pantry.length;
  $('staples-on').checked = state.staplesOn;
  $('staples-count').textContent = state.staplesOn ? state.staples.length : 'off';
  $('staples-chips').classList.toggle('off', !state.staplesOn);
  $('shared-banner').hidden = !isShared;
  renderFilters();
  renderResults();
}

function renderSaved() {
  const rows = saved.map(engine.rowOf).filter((row) => row !== undefined);
  $('saved-count').textContent = rows.length;
  $('saved-empty').hidden = rows.length > 0;
  $('saved-list').replaceChildren(...rows.map(recipeCard));
}

// ---------- navigation ----------

function showView(view) {
  $('search-view').hidden = view !== 'search';
  $('saved-view').hidden = view !== 'saved';
  for (const name of ['search', 'saved']) {
    if (name === view) $(`nav-${name}`).setAttribute('aria-current', 'page');
    else $(`nav-${name}`).removeAttribute('aria-current');
  }
}

// #  ·  #saved  ·  #recipe/137739  ·  #search?have=egg&have=flour
function route() {
  const hash = location.hash;

  const recipeId = hash.match(/^#recipe\/(\d+)$/)?.[1];
  if (recipeId) {
    if ($('search-view').hidden && $('saved-view').hidden) showView('search');
    dialogReturn = $('saved-view').hidden ? '#' : '#saved';
    const row = engine.rowOf(recipeId);
    if (row !== undefined) return showRecipe(row);
    toast("That recipe isn't in this collection.");
  }
  if ($('recipe').open) {
    $('recipe').close();
    openRow = null;
  }

  if (hash.startsWith('#search?')) {
    const parsed = parseSearchLink(hash.slice('#search?'.length), engine);
    state = parsed.state;
    isShared = true;
    shown = PAGE_SIZE;
    renderSearch();
    if (parsed.unknown.length) toast(`Skipped unknown ingredients: ${parsed.unknown.join(', ')}`);
  }

  const view = hash === '#saved' ? 'saved' : 'search';
  if (view === 'saved') renderSaved(); // the pantry may have changed since it was last drawn
  showView(view);
}

function leaveShared(keep) {
  isShared = false;
  if (keep) storeSearch(state);
  else state = loadSearch(engine);
  history.replaceState(null, '', '#');
  shown = PAGE_SIZE;
  renderSearch();
}

// ---------- setup ----------

function buildControls() {
  $('missing').append(...MISSING_OPTIONS.map((value) => el(
    'label',
    { className: 'check' },
    el('input', {
      type: 'radio',
      name: 'missing',
      id: `missing-${value}`,
      onchange: () => update({ maxMissing: value }),
    }),
    el('span', { textContent: value ? `Missing up to ${plural(value, 'item')}` : 'I have everything' }),
    el('small', { id: `missing-total-${value}` }),
  )));

  for (const [id, key, options] of [
    ['filter-rating', 'minRating', RATING_OPTIONS],
    ['filter-count', 'minCount', COUNT_OPTIONS],
    ['filter-time', 'maxMinutes', TIME_OPTIONS],
  ]) {
    $(id).append(...options.map((value) => el('option', { value: String(value) })));
    $(id).onchange = (event) => update({ [key]: Number(event.target.value) });
  }

  const category = $('filter-category');
  category.append(el('option', { value: '', textContent: 'Any' }));
  for (const [group, tags] of Object.entries(engine.categories)) {
    category.append(el('optgroup', { label: group }, ...tags.map((tag) => {
      const text = tag.replaceAll('-', ' ');
      return el('option', { value: tag, textContent: text.charAt(0).toUpperCase() + text.slice(1) });
    })));
  }
  category.onchange = (event) => update({ category: event.target.value });

  $('sort').append(...Object.entries(SORTS).map(([value, textContent]) => el('option', { value, textContent })));
  $('sort').onchange = (event) => update({ sort: event.target.value });

  for (const key of ['pantry', 'staples']) {
    combobox({
      input: $(`${key}-input`),
      list: $(`${key}-list`),
      suggest: (text) => engine.suggest(text, state[key]),
      onPick: (names) => update({ [key]: [...new Set([...state[key], ...names])] }),
    });
  }

  $('pantry-clear').onclick = () => {
    update({ pantry: [] });
    $('pantry-input').focus();
  };
  $('related').onchange = (event) => update({ related: event.target.checked });
  $('staples-on').onchange = (event) => update({ staplesOn: event.target.checked });
  $('staples-reset').onclick = () => update({ staples: [...engine.defaultStaples], staplesOn: true });
  $('filters-clear').onclick = () => update({ ...FILTER_DEFAULTS });
  $('share-search').onclick = () => share(searchLink(state), 'Pantry Cleaner search');
  $('shared-keep').onclick = () => leaveShared(true);
  $('shared-leave').onclick = () => leaveShared(false);
  $('more').onclick = () => {
    const first = shown;
    shown += PAGE_SIZE;
    renderResults();
    $('results-list').children[first]?.querySelector('a').focus();
  };

  $('recipe-close').onclick = closeRecipe;
  $('copy-close').onclick = () => $('copy').close();
  $('recipe').onclick = (event) => {
    // clicks on the dimmed background land on the dialog itself
    if (event.target !== event.currentTarget) return;
    const box = event.currentTarget.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right
      && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) closeRecipe();
  };
  // Esc, or the back gesture on Android
  $('recipe').addEventListener('close', () => {
    if (!$('recipe').open && openRow !== null) closeRecipe();
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('storage', () => {
    saved = loadSaved();
    if (!isShared) state = loadSearch(engine);
    renderSearch();
    renderSaved();
    if (openRow !== null) showRecipe(openRow);
  });
}

async function loadData() {
  const response = await fetch(DATA_URL);
  if (!response.ok) throw new Error(`Couldn't download the recipes (error ${response.status}).`);
  const bytes = await response.arrayBuffer();

  // some hosts unzip .gz files on the way, so check for the gzip signature
  const start = new Uint8Array(bytes, 0, 2);
  if (start[0] !== 0x1f || start[1] !== 0x8b) return bytes;
  if (!('DecompressionStream' in window)) throw new Error('Please update your browser to use this site.');
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

async function start() {
  try {
    engine = createEngine(await loadData());
    state = loadSearch(engine);
    saved = loadSaved();
    buildControls();
    renderSearch();
    renderSaved();
    $('status').hidden = true;
    route();
  } catch (error) {
    console.error(error);
    $('status').hidden = false;
    $('status').textContent = `Something went wrong: ${error.message}`;
  }
}

start();
