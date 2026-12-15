// node --test tests/engine.test.mjs
// Runs against the real exported file, so run export_web.py first.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import zlib from 'node:zlib';

import { COUNT_OPTIONS, RATING_OPTIONS, TIME_OPTIONS, createEngine, displayName } from '../docs/js/engine.js';

const bytes = zlib.gunzipSync(fs.readFileSync(new URL('../docs/data/recipes.bin.gz', import.meta.url)));
const engine = createEngine(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));

const pantry = ['egg', 'flour', 'milk', 'butter'];
const staples = engine.defaultStaples;

test('autofill ranks common names and finds other spellings', () => {
  const br = engine.suggest('br').map((s) => s.label);
  assert.ok(br.includes('bread') && br.includes('broccoli') && !br.includes('onion'));
  assert.equal(engine.suggest('courg')[0].label, 'zucchini');
  assert.equal(engine.suggest('eggs')[0].label, 'egg');
  assert.ok(engine.suggest('scal').slice(0, 3).some((s) => s.label === 'green onion'));
});

test('autofill hides what was already picked', () => {
  assert.ok(!engine.suggest('eg', ['egg']).some((s) => s.label === 'egg'));
});

test('leeway is respected, and staples alone are not a match', () => {
  for (const maxMissing of [0, 1, 2]) {
    for (const row of engine.search({ pantry, staples, maxMissing }).matches) {
      const recipe = engine.recipe(row, pantry, staples);
      assert.ok(recipe.missing.length <= maxMissing && recipe.used > 0);
    }
  }
});

test('staples only ever add results', () => {
  assert.ok(engine.search({ pantry, staples }).matches.length > engine.search({ pantry }).matches.length);
});

test("each option's count equals the results from picking it", () => {
  const base = { pantry, staples, maxMissing: 2, minRating: 4, minCount: 2, maxMinutes: 60 };
  const { totals } = engine.search(base);
  for (const [key, total, options] of [
    ['minRating', 'rating', RATING_OPTIONS],
    ['minCount', 'count', COUNT_OPTIONS],
    ['maxMinutes', 'time', TIME_OPTIONS],
    ['maxMissing', 'missing', [0, 1, 2]],
  ]) {
    options.forEach((value, i) => {
      assert.equal(engine.search({ ...base, [key]: value }).matches.length, totals[total][i], `${key}=${value}`);
    });
  }
});

test('default sort is number of ratings', () => {
  const counts = engine.search({ pantry, staples }).matches.map((row) => engine.recipe(row).ratingCount);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));
});

test('names get their apostrophes back', () => {
  assert.equal(displayName('pete s can t fail pancakes'), "Pete's can't fail pancakes");
});

test('similar ingredients match, and say so', () => {
  const row = engine.search({ pantry: ['chicken'], staples, maxMissing: 2 }).matches
    .find((r) => engine.recipe(r, ['chicken'], staples).swaps.some((s) => s.need === 'chicken breast'));
  assert.notEqual(row, undefined);
  assert.ok(engine.recipe(row, ['chicken'], staples, false).missing.includes('chicken breast'));
});

test('one pantry item filling two lines still counts as one used', () => {
  const mine = ['chicken'];
  for (const row of engine.search({ pantry: mine, staples, maxMissing: 2 }).matches) {
    assert.equal(engine.recipe(row, mine, staples).used, 1);
  }
});

test('the similar-ingredients count equals what the checkbox gives', () => {
  const base = { pantry, staples, maxMissing: 1, minRating: 4, maxMinutes: 60 };
  const { totals } = engine.search(base);
  [false, true].forEach((related, i) => {
    assert.equal(engine.search({ ...base, related }).matches.length, totals.related[i]);
  });
});

test('the order ingredients were typed in does not matter', () => {
  const mine = ['chicken breast', 'cheddar cheese', 'mozzarella cheese', 'chicken thigh'];
  const run = (list) => engine.search({ pantry: list, staples, maxMissing: 2, sort: 'used' }).matches;
  assert.deepEqual(run(mine), run([...mine].reverse()));
});
