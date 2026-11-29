const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SCHEMA_TEXT = {
  es: {
    meal: 'Comida sin nombre', food: 'Alimento', provider: 'Motor NutriScan',
    day: 'Día', mealSlot: 'Comida', dish: 'Plato', focus: 'Entrenamiento', exercise: 'Ejercicio',
  },
  en: {
    meal: 'Unnamed meal', food: 'Food', provider: 'NutriScan Engine',
    day: 'Day', mealSlot: 'Meal', dish: 'Dish', focus: 'Training', exercise: 'Exercise',
  },
  fr: {
    meal: 'Repas sans nom', food: 'Aliment', provider: 'Moteur NutriScan',
    day: 'Jour', mealSlot: 'Repas', dish: 'Plat', focus: 'Entraînement', exercise: 'Exercice',
  },
  pt: {
    meal: 'Refeição sem nome', food: 'Alimento', provider: 'Motor NutriScan',
    day: 'Dia', mealSlot: 'Refeição', dish: 'Prato', focus: 'Treino', exercise: 'Exercício',
  },
  ar: {
    meal: 'وجبة', food: 'طعام', provider: 'محرك NutriScan',
    day: 'اليوم', mealSlot: 'وجبة', dish: 'طبق', focus: 'تدريب', exercise: 'تمرين',
  },
};

function schemaLocale(lang = 'es') {
  const code = String(lang || 'es').toLowerCase().slice(0, 2);
  return SCHEMA_TEXT[code] || SCHEMA_TEXT.es;
}

function cleanText(value, max = 200) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function safeNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return clamp(Math.round(Number(fallback) || min), min, max);
  return clamp(Math.round(n), min, max);
}

function optionalMacro(value, max = 500) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return round1(clamp(n, 0, max));
}

function requiredMacro(value, max = 500) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return round1(clamp(n, 0, max));
}

function validEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

export function parseAnalysisText(text) {
  const trimmed = String(text || '').trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const cleaned = (fence ? fence[1] : trimmed).trim();
  if (!cleaned) {
    const err = new Error('El motor de análisis no devolvió resultado.');
    err.status = 502;
    err.code = 'empty_analysis_output';
    throw err;
  }
  const reviver = (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v);
  const ensureObj = (val) => {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      const err = new Error('El motor de análisis devolvió un formato no válido.');
      err.status = 502;
      err.code = 'invalid_analysis_output';
      throw err;
    }
    return val;
  };
  try {
    return ensureObj(JSON.parse(cleaned, reviver));
  } catch (err) {
    if (err?.code === 'invalid_analysis_output') throw err;
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return ensureObj(JSON.parse(cleaned.slice(start, end + 1), reviver));
      } catch { /* fall through */ }
    }
    const invalidErr = new Error('El motor de análisis devolvió un formato no válido.');
    invalidErr.status = 502;
    invalidErr.code = 'invalid_analysis_output';
    throw invalidErr;
  }
}

export function normalizeAnalysis(raw, lang = 'es') {
  const txt = schemaLocale(lang);
  const mealName = cleanText(raw?.meal_name ?? raw?.mealName, 90) || txt.meal;
  const mealType = validEnum(raw?.meal_type ?? raw?.mealType, ['Desayuno', 'Comida', 'Merienda', 'Cena', 'Otro'], 'Otro');
  const confidence = validEnum(raw?.confidence, ['low', 'medium', 'high'], 'low');
  const summary = cleanText(raw?.summary, 500);
  const rawItems = Array.isArray(raw?.items) ? raw.items : [];
  const items = rawItems.slice(0, 8).map((item) => {
    const name = cleanText(item?.name, 90) || txt.food;
    const grams = clamp(Math.round(Number(item?.grams) || 100), 5, 2000);
    const uncertainty = validEnum(item?.uncertainty, ['low', 'medium', 'high'], 'medium');
    const calories = clamp(Math.round(Number(item?.calories ?? item?.kcal) || 0), 0, 5000);
    const protein = requiredMacro(item?.protein, 500);
    const carbs = requiredMacro(item?.carbs, 500);
    const sugars = optionalMacro(item?.sugars, 500);
    const fiber = optionalMacro(item?.fiber, 500);
    const fat = requiredMacro(item?.fat, 500);
    const satFat = optionalMacro(item?.satFat ?? item?.sat_fat, 500);
    const sodium = optionalMacro(item?.sodium, 10000);
    const salt = sodium === null ? optionalMacro(item?.salt, 50) : round1((sodium * 2.5) / 1000);

    return {
      name,
      searchQuery: cleanText(item?.search_query ?? item?.searchQuery ?? item?.name, 110) || name,
      grams,
      uncertainty,
      calories,
      protein,
      carbs,
      sugars,
      fiber,
      fat,
      satFat,
      sodium,
      salt,
      potassium: optionalMacro(item?.potassium, 20000),
      calcium: optionalMacro(item?.calcium, 10000),
      iron: optionalMacro(item?.iron, 500),
      magnesium: optionalMacro(item?.magnesium, 5000),
      zinc: optionalMacro(item?.zinc, 500),
      cholesterol: optionalMacro(item?.cholesterol, 5000),
      omega3: optionalMacro(item?.omega3, 200),
      vitaminC: optionalMacro(item?.vitaminC, 5000),
      vitaminD: optionalMacro(item?.vitaminD, 1000),
      b12: optionalMacro(item?.b12, 1000),
      folate: optionalMacro(item?.folate, 5000),
      referenceId: null,
      referenceLabel: name,
      nutritionSource: txt.provider,
      nutritionBasisGrams: grams,
      nutritionStatus: 'matched',
      nutritionNote: '',
    };
  });
  if (!items.length) {
    const err = new Error('No se ha podido identificar comida en la foto.');
    err.status = 422;
    err.code = 'no_food_detected';
    throw err;
  }
  return { mealName, mealType, confidence, summary, items };
}

export function sumTotals(items) {
  const keys = [
    'calories', 'protein', 'carbs', 'sugars', 'fiber', 'fat', 'satFat',
    'sodium', 'salt', 'potassium', 'calcium', 'iron', 'magnesium', 'zinc',
    'cholesterol', 'omega3', 'vitaminC', 'vitaminD', 'b12', 'folate',
  ];
  const total = Object.fromEntries(keys.map((k) => [k, 0]));
  for (const it of items) {
    for (const k of keys) {
      const v = Number(it?.[k]);
      if (Number.isFinite(v)) total[k] += v;
    }
  }
  total.calories = Math.round(total.calories);
  for (const k of keys) {
    if (k !== 'calories') total[k] = round1(total[k]);
  }
  return total;
}

export function normalizePer100Panel(raw, fallbackLabel = '', lang = 'es') {
  const txt = schemaLocale(lang);
  const calories = clamp(Math.round(Number(raw?.calories ?? raw?.kcal) || 0), 0, 5000);
  const sodium = optionalMacro(raw?.sodium, 10000);
  return {
    label: cleanText(raw?.label || raw?.name || fallbackLabel, 120) || txt.food,
    calories,
    protein: requiredMacro(raw?.protein, 500),
    carbs: requiredMacro(raw?.carbs, 500),
    sugars: optionalMacro(raw?.sugars, 500),
    fiber: optionalMacro(raw?.fiber, 500),
    fat: requiredMacro(raw?.fat, 500),
    satFat: optionalMacro(raw?.satFat ?? raw?.sat_fat, 500),
    sodium,
    salt: sodium === null ? null : round1((sodium * 2.5) / 1000),
    potassium: optionalMacro(raw?.potassium, 20000),
    calcium: optionalMacro(raw?.calcium, 10000),
    iron: optionalMacro(raw?.iron, 500),
    magnesium: optionalMacro(raw?.magnesium, 5000),
    zinc: optionalMacro(raw?.zinc, 500),
    cholesterol: optionalMacro(raw?.cholesterol, 5000),
    omega3: optionalMacro(raw?.omega3, 200),
    vitaminC: optionalMacro(raw?.vitaminC, 5000),
    vitaminD: optionalMacro(raw?.vitaminD, 1000),
    b12: optionalMacro(raw?.b12, 1000),
    folate: optionalMacro(raw?.folate, 5000),
  };
}

export function scalePer100Panel(panel100, grams, query = '', lang = 'es') {
  const txt = schemaLocale(lang);
  const safeGrams = clamp(Math.round(Number(grams) || 100), 1, 2000);
  const factor = safeGrams / 100;
  const scaleNullable = (v, max) => (v === null || v === undefined ? null : round1(clamp(Number(v) * factor, 0, max)));
  const scaledSodium = scaleNullable(panel100.sodium, 20000);
  return {
    calories: clamp(Math.round((Number(panel100.calories) || 0) * factor), 0, 15000),
    protein: round1(clamp((Number(panel100.protein) || 0) * factor, 0, 1500)),
    carbs: round1(clamp((Number(panel100.carbs) || 0) * factor, 0, 1500)),
    sugars: scaleNullable(panel100.sugars, 1500),
    fiber: scaleNullable(panel100.fiber, 1500),
    fat: round1(clamp((Number(panel100.fat) || 0) * factor, 0, 1500)),
    satFat: scaleNullable(panel100.satFat, 1500),
    sodium: scaledSodium,
    salt: scaledSodium === null ? null : round1((scaledSodium * 2.5) / 1000),
    potassium: scaleNullable(panel100.potassium, 40000),
    calcium: scaleNullable(panel100.calcium, 20000),
    iron: scaleNullable(panel100.iron, 1500),
    magnesium: scaleNullable(panel100.magnesium, 10000),
    zinc: scaleNullable(panel100.zinc, 1500),
    cholesterol: scaleNullable(panel100.cholesterol, 10000),
    omega3: scaleNullable(panel100.omega3, 500),
    vitaminC: scaleNullable(panel100.vitaminC, 10000),
    vitaminD: scaleNullable(panel100.vitaminD, 2000),
    b12: scaleNullable(panel100.b12, 2000),
    folate: scaleNullable(panel100.folate, 10000),
    referenceId: null,
    referenceLabel: cleanText(panel100.label || query, 120) || txt.food,
    nutritionSource: txt.provider,
    nutritionBasisGrams: safeGrams,
    nutritionStatus: 'matched',
  };
}

export function normalizeCoachPlan(raw, { goals = null, lang = 'es' } = {}) {
  const txt = schemaLocale(lang);
  const fallback = { calories: 2000, protein: 110, carbs: 230, fat: 70, ...(goals && typeof goals === 'object' ? goals : {}) };
  const summary = cleanText(raw?.summary, 600);
  const coachAdvice = cleanText(raw?.coachAdvice, 1200);

  let nutrition = null;
  if (raw?.nutrition && Array.isArray(raw.nutrition.days)) {
    const days = raw.nutrition.days.slice(0, 7).map((day, idx) => ({
      dayName: cleanText(day?.dayName, 40) || `${txt.day} ${idx + 1}`,
      meals: (Array.isArray(day?.meals) ? day.meals : []).slice(0, 6).map((m) => ({
        name: cleanText(m?.name, 40) || txt.mealSlot,
        title: cleanText(m?.title, 140) || txt.dish,
        time: cleanText(m?.time, 20),
        kcal: safeNumber(m?.kcal, 0, 5000, 0),
        protein: safeNumber(m?.protein, 0, 500, 0),
        carbs: safeNumber(m?.carbs, 0, 700, 0),
        fat: safeNumber(m?.fat, 0, 300, 0),
        foods: (Array.isArray(m?.foods) ? m.foods : []).slice(0, 12).map((f) => cleanText(f, 90)).filter(Boolean),
      })).filter((m) => m.title || m.foods.length),
    })).filter((d) => d.meals.length);
    if (days.length) {
      nutrition = {
        dailyCalories: safeNumber(raw.nutrition.dailyCalories, 800, 6000, fallback.calories),
        protein: safeNumber(raw.nutrition.protein, 10, 400, fallback.protein),
        carbs: safeNumber(raw.nutrition.carbs, 10, 700, fallback.carbs),
        fat: safeNumber(raw.nutrition.fat, 10, 300, fallback.fat),
        hydration: cleanText(raw.nutrition.hydration, 240),
        days,
      };
    }
  }

  const weeklyPlan = (Array.isArray(raw?.weeklyPlan) ? raw.weeklyPlan : []).slice(0, 7).map((d, idx) => ({
    dayName: cleanText(d?.dayName, 40) || `${txt.day} ${idx + 1}`,
    focus: cleanText(d?.focus, 120) || txt.focus,
    exercises: (Array.isArray(d?.exercises) ? d.exercises : []).slice(0, 12).map((e) => ({
      name: cleanText(e?.name, 90) || txt.exercise,
      sets: safeNumber(e?.sets, 1, 12, 3),
      reps: cleanText(e?.reps, 40) || '8-12',
      rest: cleanText(e?.rest, 40) || '60 s',
      notes: cleanText(e?.notes, 180),
    })).filter((e) => e.name),
    cardio: cleanText(d?.cardio, 240),
  })).filter((d) => d.exercises.length || d.cardio);

  if (!nutrition && !weeklyPlan.length) {
    const err = new Error('El planificador no devolvió un plan utilizable.');
    err.status = 502;
    err.code = 'invalid_analysis_output';
    throw err;
  }
  return { summary, coachAdvice, nutrition, weeklyPlan };
}

export function parseCoachRequest(body) {
  const profile = body?.userProfile;
  if (!profile || typeof profile !== 'object') {
    const err = new Error('Falta el perfil de usuario.');
    err.status = 400;
    err.code = 'invalid_profile';
    throw err;
  }
  const age = Number(profile.age);
  const weightKg = Number(profile.weightKg);
  const heightCm = Number(profile.heightCm);
  const goal = String(profile.goal || 'fat_loss');
  const activityLevel = Number(profile.activityLevel);
  const daysPerWeek = Number(profile.daysPerWeek);
  const equipment = String(profile.equipment || 'bodyweight');
  const experience = String(profile.experience || 'beginner');
  const bad = (code, message) => { const e = new Error(message); e.status = 400; e.code = code; return e; };

  if (!Number.isFinite(age) || age < 10 || age > 100) throw bad('invalid_age', 'Edad no válida.');
  if (!Number.isFinite(weightKg) || weightKg < 30 || weightKg > 300) throw bad('invalid_weight', 'Peso no válido.');
  if (!Number.isFinite(heightCm) || heightCm < 100 || heightCm > 230) throw bad('invalid_height', 'Altura no válida.');
  if (!['fat_loss', 'maintain', 'bulk'].includes(goal)) throw bad('invalid_goal', 'Objetivo no válido.');
  if (!Number.isFinite(activityLevel) || activityLevel < 1 || activityLevel > 2) throw bad('invalid_activity', 'Nivel de actividad no válido.');
  if (!Number.isFinite(daysPerWeek) || daysPerWeek < 1 || daysPerWeek > 7) throw bad('invalid_days', 'Días por semana no válidos.');
  if (!['gym', 'home_dumbbells', 'bodyweight'].includes(equipment)) throw bad('invalid_equipment', 'Material no válido.');
  if (!['beginner', 'intermediate'].includes(experience)) throw bad('invalid_experience', 'Experiencia no válida.');
  const currentDailyDeficit = Number(body?.currentDailyDeficit);
  if (!Number.isFinite(currentDailyDeficit)) throw bad('invalid_deficit', 'Déficit diario no válido.');

  const rawGoals = body?.dailyGoals && typeof body.dailyGoals === 'object' ? body.dailyGoals : {};
  return {
    userProfile: {
      name: cleanText(profile.name, 40),
      age: Math.round(age),
      weightKg,
      heightCm,
      goal,
      activityLevel,
      daysPerWeek: Math.round(daysPerWeek),
      equipment,
      experience,
    },
    currentDailyDeficit: clamp(Math.round(currentDailyDeficit), -3000, 6000),
    dailyGoals: {
      calories: safeNumber(rawGoals.calories, 800, 6000, 2000),
      protein: safeNumber(rawGoals.protein, 10, 400, 110),
      carbs: safeNumber(rawGoals.carbs, 10, 700, 230),
      fat: safeNumber(rawGoals.fat, 10, 300, 70),
    },
    planType: ['full', 'nutrition', 'training'].includes(String(body?.planType || '')) ? String(body.planType) : 'full',
    notes: cleanText(body?.notes, 240),
  };
}

export function parseNutritionRequest(body) {
  const query = cleanText(body?.query, 110);
  if (!query) {
    const e = new Error('Falta el nombre del alimento.');
    e.status = 400;
    e.code = 'empty_query';
    throw e;
  }
  const gramsNumber = Number(body?.grams);
  if (!Number.isFinite(gramsNumber) || gramsNumber < 1 || gramsNumber > 2000) {
    const e = new Error('La cantidad debe estar entre 1 y 2000 gramos.');
    e.status = 400;
    e.code = 'invalid_grams';
    throw e;
  }
  return { query, grams: Math.round(gramsNumber) };
}
