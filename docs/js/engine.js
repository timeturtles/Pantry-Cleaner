// Search logic. Nothing in this file touches the page, so it can be tested with Node.

const FORMAT_VERSION = 2;
const ARRAY_TYPES = { I: Uint32Array, H: Uint16Array, B: Uint8Array };

// Ingredients in fewer recipes than this only show up once enough letters are typed
const RARE = 5;
const RARE_MIN_LETTERS = 4;
// Names at least this common rank above other spellings of other ingredients
const COMMON = 50;

// For "highest rated": act as if every recipe had 5 extra ratings of 4.4 stars,
// so one 5-star review can't beat five hundred 4.8s.
const PRIOR_COUNT = 5;
const PRIOR_RATING = 440;

export const SORTS = {
  popular: 'Most ratings',
  used: 'Uses most of my ingredients',
  missing: 'Fewest missing',
  rated: 'Highest rated',
  quick: 'Quickest',
};
export const RATING_OPTIONS = [0, 3, 3.5, 4, 4.5, 4.75, 5];
export const COUNT_OPTIONS = [0, 2, 5, 10, 25, 100];
export const TIME_OPTIONS = [0, 15, 30, 45, 60, 120, 240];
export const MISSING_OPTIONS = [0, 1, 2];

export const cleanText = (text) => text.toLowerCase().trim().replace(/\s+/g, ' ').replace(/^of /, '');

// The dataset lost its apostrophes: "pete s pancakes", "can t fail fudge"
export function displayName(name) {
  const fixed = name
    .replace(/(\w) s\b/g, "$1's")
    .replace(/\b(can|won|don|didn|doesn|isn|ain|couldn|wouldn) t\b/g, "$1't");
  return fixed.charAt(0).toUpperCase() + fixed.slice(1);
}

function singularGuesses(text) {
  const guesses = [];
  if (text.endsWith('ies')) guesses.push(`${text.slice(0, -3)}y`);
  if (text.endsWith('es')) guesses.push(text.slice(0, -2));
  if (text.endsWith('s')) guesses.push(text.slice(0, -1));
  return guesses;
}

export function createEngine(buffer) {
  const headerLength = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)));
  if (header.version !== FORMAT_VERSION) {
    throw new Error('The recipe file and the page are different versions. Try a hard refresh.');
  }

  const bodyStart = 4 + headerLength;
  const read = (key) => {
    const { type, offset, length } = header.sections[key];
    if (type === 'text') return new TextDecoder().decode(new Uint8Array(buffer, bodyStart + offset, length));
    return new ARRAY_TYPES[type](buffer, bodyStart + offset, length);
  };

  const { count, ingredients, spellings } = header;
  const ids = read('ids');
  const minutes = read('minutes');
  const categoryMask = read('categoryMask');
  const rating = read('rating');
  const ratingCount = read('ratingCount');
  const links = read('links');
  const sizes = read('sizes');
  const names = read('names').split('\n');

  const aliases = new Map(header.aliases);
  const covers = new Map(header.covers); // from hierarchy.toml
  const meanings = spellings.map((spelling) => {
    const meaning = aliases.get(cleanText(spelling));
    if (!meaning) throw new Error(`No alias for "${spelling}". Run export_web.py again.`);
    return meaning;
  });
  const categories = Object.values(header.categories).flat();
  const rowById = new Map();
  ids.forEach((id, row) => rowById.set(id, row));

  // Build ingredient -> recipes. A recipe listing "egg" and "eggs" counts as one egg.
  const linkStart = new Uint32Array(count + 1);
  const required = new Uint8Array(count);
  const uses = new Uint32Array(ingredients.length);
  const lastSeen = new Int32Array(ingredients.length).fill(-1);
  const pairRecipe = [];
  const pairIngredient = [];
  for (let r = 0; r < count; r++) {
    linkStart[r + 1] = linkStart[r] + sizes[r];
    for (let k = linkStart[r]; k < linkStart[r + 1]; k++) {
      for (const g of meanings[links[k]]) {
        if (lastSeen[g] === r) continue;
        lastSeen[g] = r;
        required[r]++;
        uses[g]++;
        pairRecipe.push(r);
        pairIngredient.push(g);
      }
    }
  }
  const postingStart = new Uint32Array(ingredients.length + 1);
  for (let g = 0; g < ingredients.length; g++) postingStart[g + 1] = postingStart[g] + uses[g];
  const postings = new Uint32Array(pairRecipe.length);
  const next = postingStart.slice();
  for (let p = 0; p < pairRecipe.length; p++) postings[next[pairIngredient[p]]++] = pairRecipe[p];

  const score = new Float32Array(count);
  for (let r = 0; r < count; r++) {
    const n = ratingCount[r];
    score[r] = n ? (rating[r] * n + PRIOR_RATING * PRIOR_COUNT) / (n + PRIOR_COUNT) : 0;
  }

  // Names are what gets saved and shared, because ingredient numbers change when the data is rebuilt.
  function resolve(list) {
    const found = new Set();
    const unknown = [];
    for (const item of list) {
      const meaning = aliases.get(cleanText(item));
      if (meaning) meaning.forEach((g) => found.add(ingredients[g]));
      else unknown.push(item);
    }
    return { names: [...found], unknown };
  }

  const toIndexes = (list) => new Set(list.flatMap((name) => aliases.get(cleanText(name)) ?? []));

  function suggest(typed, exclude = [], limit = 8) {
    const query = cleanText(typed);
    if (!query) return [];
    const excluded = toIndexes(exclude);

    function match(text) {
      const best = new Map();
      for (const [alias, meaning] of aliases) {
        const at = alias.indexOf(text);
        if (at < 0) continue;

        const name = meaning.map((g) => ingredients[g]).join(' + ');
        const total = Math.min(...meaning.map((g) => uses[g]));
        const own = alias === name;
        let tier;
        if (alias === text) tier = 0;
        else if (at === 0) tier = !own ? 2 : total >= COMMON ? 1 : 2.5;
        else if (alias.includes(` ${text}`)) tier = own ? 3 : 4; // start of a later word
        else continue;

        if (meaning.every((g) => excluded.has(g))) continue;
        if (!total) continue;
        if (tier && total < RARE && text.length < RARE_MIN_LETTERS) continue;

        const previous = best.get(name);
        if (previous && previous.tier <= tier) continue;
        best.set(name, {
          tier,
          label: name,
          names: meaning.map((g) => ingredients[g]),
          // say why it matched, e.g. zucchini (courgette)
          via: name.includes(text) ? '' : alias,
          uses: total,
        });
      }
      return [...best.values()].sort((a, b) => a.tier - b.tier || b.uses - a.uses).slice(0, limit);
    }

    let results = match(query);
    for (const guess of singularGuesses(query)) {
      if (results.length) break;
      results = match(guess);
    }
    return results;
  }

  // Decides what fills in for each ingredient: the exact thing if you have it (pantry before
  // staples), otherwise the closest similar one. Search and display both use this.
  function assign(pantry, staples, related) {
    const mine = toIndexes(pantry);
    const always = toIndexes(staples);
    const filled = new Map();
    for (const g of always) filled.set(g, { source: g, own: false, distance: 0 });
    for (const g of mine) filled.set(g, { source: g, own: true, distance: 0 });
    if (!related) return { mine, filled };

    // in number order, so the order you typed things in can't change the results
    const ordered = (set) => [...set].sort((a, b) => a - b);
    for (const [own, sources] of [[true, ordered(mine)], [false, ordered(always)]]) {
      for (const source of sources) {
        const list = covers.get(source) ?? [];
        for (let i = 0; i < list.length; i += 2) {
          const current = filled.get(list[i]);
          const distance = list[i + 1];
          if (!current || distance < current.distance) filled.set(list[i], { source, own, distance });
        }
      }
    }
    return { mine, filled };
  }

  function search({
    pantry = [],
    staples = [],
    maxMissing = 0,
    related = true,
    minRating = 0,
    minCount = 0,
    maxMinutes = 0,
    category = '',
    sort = 'popular',
  } = {}) {
    // always worked out with similar ingredients, so the checkbox can say what it adds
    const { mine, filled } = assign(pantry, staples, true);
    const usedExact = new Uint8Array(count); // from the pantry
    const haveExact = new Uint8Array(count); // from the pantry or staples
    const usedSimilar = new Uint8Array(count);
    const haveSimilar = new Uint8Array(count);

    const bySource = new Map();
    for (const [g, { source, own, distance }] of filled) {
      if (!bySource.has(source)) bySource.set(source, []);
      bySource.get(source).push({ g, own, exact: distance === 0 });
    }
    // one chicken can fill two lines of a recipe, but it's still one pantry item used
    const countedFor = new Uint32Array(count);
    let stamp = 0;
    for (const fills of bySource.values()) {
      stamp++;
      for (const { g, own, exact } of fills) {
        for (let p = postingStart[g]; p < postingStart[g + 1]; p++) {
          const r = postings[p];
          haveSimilar[r]++;
          if (exact) {
            haveExact[r]++;
            if (own) usedExact[r]++;
          }
          if (own && countedFor[r] !== stamp) {
            countedFor[r] = stamp;
            usedSimilar[r]++;
          }
        }
      }
    }
    const used = related ? usedSimilar : usedExact;
    const have = related ? haveSimilar : haveExact;

    const bit = category ? 1 << categories.indexOf(category) : 0;
    const ratingLimit = Math.round(minRating * 100);
    const hasPantry = mine.size > 0;
    const matches = [];
    // each option's count applies all the *other* filters, so it's what you'd get by picking it
    const totals = {
      missing: new Uint32Array(MISSING_OPTIONS.length),
      rating: new Uint32Array(RATING_OPTIONS.length),
      count: new Uint32Array(COUNT_OPTIONS.length),
      time: new Uint32Array(TIME_OPTIONS.length),
      related: new Uint32Array(2), // [exact only, with similar]
    };

    for (let r = 0; r < count; r++) {
      // staples alone don't make a match
      if (hasPantry && !usedSimilar[r]) continue; // no exact match is possible without a similar one
      if (bit && !(categoryMask[r] & bit)) continue;

      const missing = required[r] - have[r];
      const okMissing = !hasPantry || missing <= maxMissing;
      const okRating = rating[r] >= ratingLimit;
      const okCount = ratingCount[r] >= minCount;
      const okTime = !maxMinutes || (minutes[r] > 0 && minutes[r] <= maxMinutes);

      if (hasPantry && okRating && okCount && okTime) {
        if (required[r] - haveSimilar[r] <= maxMissing) totals.related[1]++;
        if (usedExact[r] && required[r] - haveExact[r] <= maxMissing) totals.related[0]++;
      }
      if (hasPantry && !used[r]) continue;
      if (hasPantry && okRating && okCount && okTime) {
        MISSING_OPTIONS.forEach((n, i) => { if (missing <= n) totals.missing[i]++; });
      }
      if (!okMissing) continue;
      if (okCount && okTime) {
        for (let i = 0; i < RATING_OPTIONS.length && rating[r] >= Math.round(RATING_OPTIONS[i] * 100); i++) {
          totals.rating[i]++;
        }
      }
      if (okRating && okTime) {
        for (let i = 0; i < COUNT_OPTIONS.length && ratingCount[r] >= COUNT_OPTIONS[i]; i++) totals.count[i]++;
      }
      if (okRating && okCount) {
        for (let i = 0; i < TIME_OPTIONS.length; i++) {
          const max = TIME_OPTIONS[i];
          if (!max || (minutes[r] > 0 && minutes[r] <= max)) totals.time[i]++;
        }
        if (okTime && hasPantry) matches.push(r);
      }
    }

    const missingOf = (r) => required[r] - have[r];
    // rows are already most-rated first, so "a - b" breaks every tie by popularity
    const compare = {
      used: (a, b) => used[b] - used[a] || missingOf(a) - missingOf(b) || a - b,
      missing: (a, b) => missingOf(a) - missingOf(b) || a - b,
      rated: (a, b) => score[b] - score[a] || a - b,
      quick: (a, b) => (minutes[a] || Infinity) - (minutes[b] || Infinity) || a - b,
    }[sort];
    if (compare) matches.sort(compare);

    return { matches, totals };
  }

  function recipe(row, pantry = [], staples = [], related = true) {
    const { filled } = assign(pantry, staples, related);
    const usedSet = new Set();
    const missingSet = new Set();
    const swaps = new Map();
    const items = [];
    for (let k = linkStart[row]; k < linkStart[row + 1]; k++) {
      const meaning = meanings[links[k]];
      let status = 'pantry';
      const using = new Set();
      for (const g of meaning) {
        const fill = filled.get(g);
        if (!fill) {
          missingSet.add(g);
          status = 'missing';
          continue;
        }
        if (fill.own) usedSet.add(fill.source);
        if (fill.distance) {
          using.add(ingredients[fill.source]);
          if (status !== 'missing') status = 'similar';
          // distance 1 is just another name for it, which isn't worth a warning
          if (fill.distance > 1) swaps.set(g, { need: ingredients[g], have: ingredients[fill.source] });
        } else if (!fill.own && status === 'pantry') {
          status = 'staple';
        }
      }
      items.push({ text: spellings[links[k]], status, using: [...using] });
    }

    return {
      id: ids[row],
      name: displayName(names[row]),
      minutes: minutes[row],
      rating: rating[row] / 100,
      ratingCount: ratingCount[row],
      url: `https://www.food.com/recipe/${names[row].replace(/ /g, '-')}-${ids[row]}/`,
      items,
      used: usedSet.size,
      missing: [...missingSet].map((g) => ingredients[g]),
      swaps: [...swaps.values()],
    };
  }

  return {
    count,
    categories: header.categories,
    defaultStaples: header.defaultStaples,
    resolve,
    suggest,
    search,
    recipe,
    rowOf: (id) => rowById.get(Number(id)),
  };
}
