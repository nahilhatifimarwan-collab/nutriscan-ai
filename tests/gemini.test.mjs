import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeAnalysis,
  normalizeCoachPlan,
  parseAnalysisText,
  extractOutputText,
  ANALYSIS_SCHEMA,
} from '../netlify/functions/lib/gemini.mjs';

test('normalizeAnalysis clamps items, limits to 8 and defaults enums with direct macros', () => {
  const raw = {
    meal_name: '  Plato   enorme  ',
    meal_type: 'Cena',
    confidence: 'high',
    summary: 'Resumen',
    items: Array.from({ length: 12 }, (_, index) => ({
      name: `Alimento ${index}`,
      grams: index === 0 ? 1 : (index === 1 ? 9999 : 100 + index),
      uncertainty: 'low',
      calories: 250,
      protein: 22.4,
      carbs: 15.1,
      fat: 9.2,
    })),
  };
  const analysis = normalizeAnalysis(raw);
  assert.equal(analysis.mealName, 'Plato enorme');
  assert.equal(analysis.mealType, 'Cena');
  assert.equal(analysis.confidence, 'high');
  assert.equal(analysis.items.length, 8);
  assert.equal(analysis.items[0].grams, 5);
  assert.equal(analysis.items[1].grams, 2000);
  assert.equal(analysis.items[0].calories, 250);
  assert.equal(analysis.items[0].protein, 22.4);
  assert.equal(analysis.items[0].nutritionStatus, 'matched');
  assert.equal(analysis.items[0].nutritionBasisGrams, 5);
  assert.equal(analysis.items[0].referenceId, null);
});

test('normalizeAnalysis falls back to safe enums and Spanish name', () => {
  const analysis = normalizeAnalysis({
    meal_name: '',
    meal_type: 'Brunch',
    confidence: 'certain',
    items: [{ name: 'Pan de barra', grams: '80', calories: 210, protein: 7, carbs: 42, fat: 1.2, sodium: 400 }],
  });
  assert.equal(analysis.mealName, 'Comida sin nombre');
  assert.equal(analysis.mealType, 'Otro');
  assert.equal(analysis.confidence, 'low');
  assert.equal(analysis.items[0].searchQuery, 'Pan de barra');
  assert.equal(analysis.items[0].grams, 80);
  assert.equal(analysis.items[0].uncertainty, 'medium');
  assert.equal(analysis.items[0].salt, 1);
  assert.equal(analysis.items[0].nutritionStatus, 'matched');
});

test('normalizeAnalysis rejects empty food lists with 422', () => {
  assert.throws(
    () => normalizeAnalysis({ meal_name: 'Nada', items: [] }),
    (error) => error.status === 422 && error.code === 'no_food_detected',
  );
});

test('parseAnalysisText accepts raw JSON and fenced JSON', () => {
  assert.deepEqual(parseAnalysisText('{"a":1}'), { a: 1 });
  assert.deepEqual(parseAnalysisText('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseAnalysisText('texto antes {"a":3} texto después'), { a: 3 });
  assert.throws(() => parseAnalysisText('sin json'), (error) => error.status === 502);
});

test('extractOutputText reads model_output text parts first', () => {
  const text = extractOutputText({
    steps: [
      { type: 'thought', content: [{ type: 'text', text: 'ignored' }] },
      { type: 'model_output', content: [{ type: 'text', text: '{"ok":true}' }] },
    ],
  });
  assert.equal(text, '{"ok":true}');
});

test('schema keeps single-call JSON contract with direct Spanish macros', () => {
  assert.equal(ANALYSIS_SCHEMA.type, 'object');
  assert.deepEqual(ANALYSIS_SCHEMA.required, ['meal_name', 'meal_type', 'confidence', 'summary', 'items']);
  assert.deepEqual(
    ANALYSIS_SCHEMA.properties.items.items.required,
    ['name', 'grams', 'uncertainty', 'calories', 'protein', 'carbs', 'fat'],
  );
  assert.equal('search_query' in ANALYSIS_SCHEMA.properties.items.items.properties, false);
});

test('normalizeCoachPlan keeps nutrition and training, clamps numbers', () => {
  const plan = normalizeCoachPlan({
    summary: '  Plan semanal  ',
    coachAdvice: '  Constancia  ',
    nutrition: {
      dailyCalories: 99999,
      protein: 120,
      carbs: 250,
      fat: 70,
      hydration: '2 L al día',
      days: [{
        dayName: 'Lunes',
        meals: [{
          name: 'Desayuno',
          title: 'Avena con frutos rojos',
          time: '08:00',
          kcal: 420,
          protein: 22,
          carbs: 55,
          fat: 10,
          foods: ['Avena 60 g', 'Frutos rojos 80 g'],
        }],
      }],
    },
    weeklyPlan: [{
      dayName: 'Lunes',
      focus: 'Fuerza',
      exercises: [{ name: 'Sentadilla', sets: 99, reps: '10', rest: '60 s', notes: '' }],
      cardio: '10 min de caminata',
    }],
  }, { goals: { calories: 2200, protein: 130, carbs: 240, fat: 70 } });

  assert.equal(plan.summary, 'Plan semanal');
  assert.equal('model' in plan, false);
  assert.equal(plan.nutrition.dailyCalories, 6000);
  assert.equal(plan.nutrition.days[0].meals[0].foods.length, 2);
  assert.equal(plan.weeklyPlan[0].exercises[0].sets, 12);
});

test('normalizeCoachPlan rejects a response without usable content', () => {
  assert.throws(
    () => normalizeCoachPlan({ summary: '', coachAdvice: '', nutrition: null, weeklyPlan: [] }),
    (error) => error.status === 502,
  );
});
