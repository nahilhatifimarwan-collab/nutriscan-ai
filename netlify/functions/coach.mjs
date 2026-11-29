import {
  ApiError,
  assertSameOrigin,
  corsHeadersFor,
  fail,
  getClientIp,
  handleError,
  json,
  methodNotAllowed,
  readJsonBody,
  sanitizeText,
} from './lib/http.mjs';
import { checkDualRateLimit } from './lib/rate-limit.mjs';
import { analyzeCoach, getLangMeta, normalizeLang } from './lib/gemini.mjs';

const VALID_EQUIPMENT = ['gym', 'home_dumbbells', 'bodyweight'];
const VALID_EXPERIENCE = ['beginner', 'intermediate'];
const VALID_GOALS = ['fat_loss', 'maintain', 'bulk'];
const VALID_PLAN_TYPES = ['full', 'nutrition', 'training'];

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function parseRequest(body) {
  const profile = body?.userProfile;
  if (!profile || typeof profile !== 'object') {
    throw new ApiError(400, 'invalid_profile', 'Falta el perfil de usuario.');
  }
  const name = sanitizeText(profile.name, 40);
  const age = Number(profile.age);
  const weightKg = Number(profile.weightKg);
  const heightCm = Number(profile.heightCm);
  const goal = String(profile.goal || 'fat_loss');
  const activityLevel = Number(profile.activityLevel);
  const daysPerWeek = Number(profile.daysPerWeek);
  const equipment = String(profile.equipment || 'bodyweight');
  const experience = String(profile.experience || 'beginner');

  if (!Number.isFinite(age) || age < 10 || age > 100) {
    throw new ApiError(400, 'invalid_age', 'Edad no válida.');
  }
  if (!Number.isFinite(weightKg) || weightKg < 30 || weightKg > 300) {
    throw new ApiError(400, 'invalid_weight', 'Peso no válido.');
  }
  if (!Number.isFinite(heightCm) || heightCm < 100 || heightCm > 230) {
    throw new ApiError(400, 'invalid_height', 'Altura no válida.');
  }
  if (!VALID_GOALS.includes(goal)) {
    throw new ApiError(400, 'invalid_goal', 'Objetivo no válido.');
  }
  if (!Number.isFinite(activityLevel) || activityLevel < 1 || activityLevel > 2) {
    throw new ApiError(400, 'invalid_activity', 'Nivel de actividad no válido.');
  }
  if (!Number.isFinite(daysPerWeek) || daysPerWeek < 1 || daysPerWeek > 7) {
    throw new ApiError(400, 'invalid_days', 'Días por semana no válidos.');
  }
  if (!VALID_EQUIPMENT.includes(equipment)) {
    throw new ApiError(400, 'invalid_equipment', 'Material no válido.');
  }
  if (!VALID_EXPERIENCE.includes(experience)) {
    throw new ApiError(400, 'invalid_experience', 'Experiencia no válida.');
  }

  const currentDailyDeficit = Number(body?.currentDailyDeficit);
  if (!Number.isFinite(currentDailyDeficit)) {
    throw new ApiError(400, 'invalid_deficit', 'Déficit diario no válido.');
  }

  const rawGoals = body?.dailyGoals && typeof body.dailyGoals === 'object' ? body.dailyGoals : {};
  const dailyGoals = {
    calories: clampNumber(rawGoals.calories, 800, 6000, 2000),
    protein: clampNumber(rawGoals.protein, 10, 400, 110),
    carbs: clampNumber(rawGoals.carbs, 10, 700, 230),
    fat: clampNumber(rawGoals.fat, 10, 300, 70),
  };
  const planType = VALID_PLAN_TYPES.includes(String(body?.planType || ''))
    ? String(body.planType)
    : 'full';
  const notes = sanitizeText(body?.notes, 240);

  return {
    userProfile: { name, age, weightKg, heightCm, goal, activityLevel, daysPerWeek, equipment, experience },
    currentDailyDeficit,
    dailyGoals,
    planType,
    notes,
  };
}

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);

  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('coach', ip, { burstLimit: 5, burstWindowMs: 60_000, dailyLimit: 30 });
    if (!limit.allowed) {
      return fail(429, 'rate_limited', `Demasiadas solicitudes seguidas. Reintenta en ${limit.retryAfter} s.`, {
        ...corsHeadersFor(req),
        'Retry-After': String(limit.retryAfter),
      });
    }

    const body = await readJsonBody(req, 64_000);
    const lang = normalizeLang(body?.lang);
    const langMeta = getLangMeta(lang);
    const { userProfile, currentDailyDeficit, dailyGoals, planType, notes } = parseRequest(body);

    const result = await analyzeCoach({ userProfile, currentDailyDeficit, dailyGoals, planType, notes, lang });
    const { summary, coachAdvice, nutrition, weeklyPlan } = result;

    return json({
      summary,
      coachAdvice,
      nutrition,
      weeklyPlan,
      meta: {
        disclaimer: langMeta.coachDisclaimer,
      },
    }, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo generar el plan.', req);
  }
}

export const config = {
  path: '/api/coach',
  method: ['POST'],
};