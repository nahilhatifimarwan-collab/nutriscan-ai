import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeTotals,
  scaleNutrition,
  normalizeItem,
  localDateKey,
  validGoals,
  blankItem,
  fmt,
} from '../public/assets/core.js';

test('computeTotals sums every nutrient and rounds appropriately', () => {
  const totals = computeTotals([
    { calories: 120.4, protein: 10.04, carbs: 20.06, fat: 3.33, sodium: 100.2 },
    { calories: 80.3, protein: 5.05, carbs: 1.04, fat: 1.11, sodium: 50.1 },
  ]);
  assert.equal(totals.calories, 201);
  assert.equal(totals.protein, 15.1);
  assert.equal(totals.carbs, 21.1);
  assert.equal(totals.fat, 4.4);
  assert.equal(totals.sodium, 150.3);
});

test('scaleNutrition rescales from the last reference basis without drift', () => {
  const item = blankItem({ name: 'Arroz', grams: 100 });
  item.nutritionStatus = 'matched';
  item.calories = 130;
  item.protein = 2.7;
  item.nutritionBasisGrams = 100;

  scaleNutrition(item, 250);
  assert.equal(item.grams, 250);
  assert.equal(item.calories, 325);
  assert.equal(item.protein, 6.8);

  scaleNutrition(item, 100);
  assert.equal(item.calories, 130);
  assert.equal(item.protein, 2.7);
});

test('computeTotals marks nutrients that no item reported', () => {
  const totals = computeTotals([
    { nutritionStatus: 'matched', calories: 100, protein: 5, potassium: null },
  ]);
  assert.equal(totals.calories, 100);
  assert.equal(totals.protein, 5);
  assert.ok(totals.unavailable.includes('potassium'));
  assert.ok(!totals.unavailable.includes('protein'));
});

test('normalizeItem and scaleNutrition preserve missing nutrients as null', () => {
  const item = normalizeItem({
    name: 'Banana', grams: 100, calories: 90, potassium: null, nutritionStatus: 'matched',
  });
  assert.equal(item.potassium, null);
  scaleNutrition(item, 200);
  assert.equal(item.potassium, null);
});

test('scaleNutrition clamps weights and leaves unmatched items untouched', () => {
  const item = blankItem({ name: 'Salsa', grams: 50 });
  item.nutritionStatus = 'unavailable';
  scaleNutrition(item, 5000);
  assert.equal(item.grams, 2000);
  assert.equal(item.calories, 0);
});

test('normalizeItem keeps imported nutrients and flags unavailable data', () => {
  const matched = normalizeItem({ name: 'Pollo', grams: '150', calories: 250, protein: 40 });
  assert.equal(matched.nutritionStatus, 'matched');
  assert.equal(matched.grams, 150);

  const missing = normalizeItem({ name: 'Salsa', grams: 30, nutritionStatus: 'unavailable' });
  assert.equal(missing.nutritionStatus, 'unavailable');
  assert.match(missing.nutritionNote, /sin datos nutricionales/i);
});

test('localDateKey uses local calendar dates', () => {
  assert.equal(localDateKey(new Date(2026, 10, 5, 23, 59)), '2026-11-05');
  assert.equal(localDateKey(new Date(2026, 0, 1, 0, 1)), '2026-01-01');
});

test('validGoals clamps out-of-range values and keeps fallbacks', () => {
  const goals = validGoals({ calories: 99999, protein: 0, carbs: '300', fat: 20 }, {
    calories: 2000, protein: 110, carbs: 230, fat: 70,
  });
  assert.deepEqual(goals, { calories: 6000, protein: 110, carbs: 300, fat: 20 });
});

test('fmt formats Spanish decimals', () => {
  assert.equal(fmt(1234.56, 1), '1234,6');
});
