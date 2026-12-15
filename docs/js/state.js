// What the user chose, kept in this browser (localStorage) and in share links.

import { COUNT_OPTIONS, MISSING_OPTIONS, RATING_OPTIONS, SORTS, TIME_OPTIONS } from './engine.js';

// *.github.io/<project> sites all share one localStorage, hence the prefix
const SEARCH_KEY = 'pantry-cleaner:search';
const SAVED_KEY = 'pantry-cleaner:saved';

export const FILTER_DEFAULTS = { minRating: 0, minCount: 0, maxMinutes: 0, category: '' };

export function defaultState(engine) {
  return {
    pantry: [],
    staples: [...engine.defaultStaples],
    staplesOn: true,
    maxMissing: 0,
    related: true,
    sort: 'popular',
    ...FILTER_DEFAULTS,
  };
}

// Storage and links can contain anything, so only accept values the app knows
export function sanitize(input, engine) {
  const base = defaultState(engine);
  const value = input && typeof input === 'object' ? input : {};
  const oneOf = (key, options) => (options.includes(value[key]) ? value[key] : base[key]);

  const unknown = [];
  const list = (key) => {
    if (!Array.isArray(value[key])) return base[key];
    const result = engine.resolve(value[key].filter((item) => typeof item === 'string'));
    unknown.push(...result.unknown);
    return result.names;
  };

  const state = {
    pantry: list('pantry'),
    staples: list('staples'),
    staplesOn: value.staplesOn !== false,
    related: value.related !== false,
    maxMissing: oneOf('maxMissing', MISSING_OPTIONS),
    sort: oneOf('sort', Object.keys(SORTS)),
    minRating: oneOf('minRating', RATING_OPTIONS),
    minCount: oneOf('minCount', COUNT_OPTIONS),
    maxMinutes: oneOf('maxMinutes', TIME_OPTIONS),
    category: oneOf('category', ['', ...Object.values(engine.categories).flat()]),
  };
  return { state, unknown };
}

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null; // blocked or corrupted
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // full or blocked
  }
}

export const loadSearch = (engine) => sanitize(readStorage(SEARCH_KEY), engine).state;
export const storeSearch = (state) => writeStorage(SEARCH_KEY, state);
export const storeSaved = (ids) => writeStorage(SAVED_KEY, ids);

export function loadSaved() {
  const ids = readStorage(SAVED_KEY);
  return Array.isArray(ids) ? ids.filter(Number.isInteger) : [];
}

// Everything goes after the "#", which browsers never send to the web server
const baseUrl = () => location.href.split('#')[0];

export const recipeLink = (id) => `${baseUrl()}#recipe/${id}`;

export function searchLink(state) {
  const params = new URLSearchParams();
  state.pantry.forEach((name) => params.append('have', name));
  // always send staples, so the other person sees the same results
  const staples = state.staplesOn ? state.staples : [];
  staples.forEach((name) => params.append('staple', name));
  if (!state.related) params.set('exact', '1');
  if (state.maxMissing) params.set('missing', state.maxMissing);
  if (state.minRating) params.set('rating', state.minRating);
  if (state.minCount) params.set('ratings', state.minCount);
  if (state.maxMinutes) params.set('time', state.maxMinutes);
  if (state.category) params.set('category', state.category);
  if (state.sort !== 'popular') params.set('sort', state.sort);
  return `${baseUrl()}#search?${params}`;
}

export function parseSearchLink(query, engine) {
  const params = new URLSearchParams(query);
  return sanitize(
    {
      pantry: params.getAll('have'),
      staples: params.getAll('staple'),
      related: params.get('exact') !== '1',
      maxMissing: Number(params.get('missing')),
      minRating: Number(params.get('rating')),
      minCount: Number(params.get('ratings')),
      maxMinutes: Number(params.get('time')),
      category: params.get('category') ?? '',
      sort: params.get('sort') ?? 'popular',
    },
    engine,
  );
}
