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
import { createLruCache, normalizeLookupKey } from './lib/lru-cache.mjs';
import { analyzeNutritionPer100, getLangMeta, normalizeLang, scalePer100Panel } from './lib/gemini.mjs';

const nutritionCache = createLruCache({ max: 400, ttlMs: 24 * 60 * 60 * 1000 });

export function clearNutritionCache() {
  nutritionCache.clear();
}

export async function lookupNutrition(query, grams, lang = 'es') {
  const safeLang = normalizeLang(lang);
  const norm = normalizeLookupKey(query);
  if (!norm) {
    throw new ApiError(400, 'empty_query', 'Falta el nombre del alimento que quieres buscar.');
  }
  const key = `${safeLang}:${norm}`;
  let panel100 = nutritionCache.get(key);
  if (!panel100) {
    panel100 = await analyzeNutritionPer100(query, safeLang);
    nutritionCache.set(key, panel100);
  }
  return scalePer100Panel(panel100, grams, query, safeLang);
}

export function parseRequest(body) {
  const query = sanitizeText(body?.query, 110);
  if (!query) {
    throw new ApiError(400, 'empty_query', 'Falta el nombre del alimento que quieres buscar.');
  }
  const gramsNumber = Number(body?.grams);
  if (!Number.isFinite(gramsNumber) || gramsNumber < 1 || gramsNumber > 2000) {
    throw new ApiError(400, 'invalid_grams', 'La cantidad debe estar entre 1 y 2000 gramos.');
  }
  return { query, grams: Math.round(gramsNumber) };
}

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);

  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('nutrition', ip, { burstLimit: 15, burstWindowMs: 60_000, dailyLimit: 120 });
    if (!limit.allowed) {
      return fail(
        429,
        'rate_limited',
        `Demasiadas búsquedas seguidas. Vuelve a intentarlo en ${limit.retryAfter} segundos.`,
        { ...corsHeadersFor(req), 'Retry-After': String(limit.retryAfter) },
      );
    }

    const body = await readJsonBody(req, 16_384);
    const { query, grams } = parseRequest(body);
    const lang = normalizeLang(body?.lang);
    const langMeta = getLangMeta(lang);
    const nutrition = await lookupNutrition(query, grams, lang);

    return json({
      nutrition,
      meta: {
        provider: langMeta.providerLabel,
        disclaimer: langMeta.nutritionDisclaimer,
      },
    }, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo consultar la información nutricional.', req);
  }
}

export const config = {
  path: '/api/nutrition',
  method: ['POST'],
};
