import test from 'node:test';
import assert from 'node:assert/strict';

import { parseRequest } from '../netlify/functions/coach.mjs';

test('parseRequest accepts a valid coach payload', () => {
  const result = parseRequest({
    userProfile: {
      name: 'María',
      age: 30,
      weightKg: 70,
      heightCm: 170,
      goal: 'fat_loss',
      activityLevel: 1.55,
      daysPerWeek: 3,
      equipment: 'gym',
      experience: 'beginner',
    },
    currentDailyDeficit: 1800,
  });
  assert.equal(result.userProfile.name, 'María');
  assert.equal(result.userProfile.daysPerWeek, 3);
  assert.equal(result.currentDailyDeficit, 1800);
});

test('parseRequest rejects missing profile', () => {
  assert.throws(() => parseRequest({ currentDailyDeficit: 1800 }), (error) => error.status === 400);
});

test('parseRequest rejects invalid equipment', () => {
  assert.throws(() => parseRequest({
    userProfile: {
      name: 'María',
      age: 30,
      weightKg: 70,
      heightCm: 170,
      goal: 'fat_loss',
      activityLevel: 1.55,
      daysPerWeek: 3,
      equipment: 'spaceship',
      experience: 'beginner',
    },
    currentDailyDeficit: 1800,
  }), (error) => error.status === 400);
});

test('parseRequest fills plan defaults and clamps daily goals', () => {
  const result = parseRequest({
    userProfile: {
      name: 'María',
      age: 30,
      weightKg: 70,
      heightCm: 170,
      goal: 'fat_loss',
      activityLevel: 1.55,
      daysPerWeek: 4,
      equipment: 'gym',
      experience: 'intermediate',
    },
    currentDailyDeficit: 1800,
    dailyGoals: { calories: 99999, protein: 120, carbs: 250, fat: 70 },
    planType: 'nutrition',
    notes: '  vegetariana, sin lactosa  ',
  });
  assert.equal(result.planType, 'nutrition');
  assert.equal(result.notes, 'vegetariana, sin lactosa');
  assert.equal(result.dailyGoals.calories, 6000);
  assert.equal(result.dailyGoals.protein, 120);
});

test('parseRequest ignores unknown plan types', () => {
  const result = parseRequest({
    userProfile: {
      name: 'María',
      age: 30,
      weightKg: 70,
      heightCm: 170,
      goal: 'maintain',
      activityLevel: 1.55,
      daysPerWeek: 3,
      equipment: 'bodyweight',
      experience: 'beginner',
    },
    currentDailyDeficit: 2000,
    planType: 'spaceship',
  });
  assert.equal(result.planType, 'full');
  assert.deepEqual(result.dailyGoals, { calories: 2000, protein: 110, carbs: 230, fat: 70 });
});