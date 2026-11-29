import { guardEndpoint, parseNutritionRequest, scalePer100Panel } from '../lib/security.js';
import { createLruCache, normalizeLookupKey } from '../lib/lru-cache.js';
import {
  fetchAiNutritionPer100,
  getLangMeta,
  normalizeLang,
  sendAiError,
} from '../lib/ai-prompts.js';

const nutritionCache = createLruCache({ max: 400, ttlMs: 24 * 60 * 60 * 1000 });

export function clearVercelNutritionCache() {
  nutritionCache.clear();
}

export async function lookupNutrition(query, grams, lang = 'es') {
  const safeLang = normalizeLang(lang);
  const norm = normalizeLookupKey(query);
  if (!norm) {
    const err = new Error('Falta el nombre del alimento.');
    err.status = 400;
    err.code = 'empty_query';
    throw err;
  }
  const key = `${safeLang}:${norm}`;
  const panel100 = await (async () => {
    let cached = nutritionCache.get(key);
    if (!cached) {
      cached = await fetchAiNutritionPer100(query, safeLang);
      nutritionCache.set(key, cached);
    }
    return cached;
  })();
  return scalePer100Panel(panel100, grams, query, safeLang);
}

export const config = {
  api: { bodyParser: { sizeLimit: '16kb' } },
};

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'POST',
    maxBytes: 16_384,
    rateScope: 'nutrition',
    burstLimit: 15,
    dailyLimit: 120,
  });
  if (!ctx) return;

  try {
    const lang = normalizeLang(ctx.body?.lang);
    const meta = getLangMeta(lang);
    const { query, grams } = parseNutritionRequest(ctx.body);
    const nutrition = await lookupNutrition(query, grams, lang);

    return res.status(200).json({
      nutrition,
      meta: {
        provider: meta.providerLabel,
        disclaimer: meta.nutritionDisclaimer,
      },
    });
  } catch (err) {
    return sendAiError(res, err, 'nutrition_lookup_failed', 'No se pudo consultar la información nutricional.');
  }
}
