import test from 'node:test';
import assert from 'node:assert/strict';

import { sumTotals } from '../netlify/functions/analyze.mjs';

test('sumTotals adds matched items and rounds output', () => {
  const totals = sumTotals([
    { calories: 248, protein: 46.5, carbs: 0.2, sodium: 111, salt: 0.3 },
    { calories: 234, protein: 4.9, carbs: 51.6, sodium: 2, salt: 0.01 },
  ]);
  assert.equal(totals.calories, 482);
  assert.equal(totals.protein, 51.4);
  assert.equal(totals.carbs, 51.8);
  assert.equal(totals.sodium, 113);
});

test('sumTotals ignores missing or invalid nutrients', () => {
  const totals = sumTotals([
    { calories: 100, protein: 'bad', fat: null },
    { calories: 50, protein: 5 },
  ]);
  assert.equal(totals.calories, 150);
  assert.equal(totals.protein, 5);
  assert.equal(totals.fat, 0);
  assert.equal(totals.omega3, 0);
});
