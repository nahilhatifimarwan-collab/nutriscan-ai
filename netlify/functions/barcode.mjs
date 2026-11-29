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
import { createLruCache } from './lib/lru-cache.mjs';
import { getLangMeta, lookupBarcodeWithAi, normalizeLang } from './lib/gemini.mjs';

const barcodeCache = createLruCache({ max: 400, ttlMs: 24 * 60 * 60 * 1000 });

export function clearBarcodeCache() {
  barcodeCache.clear();
}

function hasAnyNutrient(nutrition) {
  return nutrition && ['calories', 'protein', 'carbs', 'fat'].some((k) => nutrition[k] !== null && nutrition[k] !== undefined);
}

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);
  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('barcode', ip, { burstLimit: 15, burstWindowMs: 60_000, dailyLimit: 120 });
    if (!limit.allowed) {
      return fail(429, 'rate_limited', `Demasiadas búsquedas seguidas. Reintenta en ${limit.retryAfter} s.`, {
        ...corsHeadersFor(req),
        'Retry-After': String(limit.retryAfter),
      });
    }

    const body = await readJsonBody(req, 4096);
    const lang = normalizeLang(body?.lang);
    const langMeta = getLangMeta(lang);
    const barcode = sanitizeText(body?.barcode, 64).replace(/\s+/g, '');
    if (!barcode || !/^\d{6,14}$/.test(barcode)) {
      throw new ApiError(400, 'invalid_barcode', 'Código de barras no válido.');
    }

    const cacheKey = `${lang}:${barcode}`;
    const cached = barcodeCache.get(cacheKey);
    if (cached) {
      return json(cached, 200, corsHeadersFor(req));
    }

    let offData = null;
    try {
      const fields = `product_name_${lang},generic_name_${lang},product_name_es,generic_name_es,product_name_en,product_name,brands,nutriments,serving_size,quantity`;
      const url = `https://world.openfoodfacts.org/api/v2/product/${barcode}.json?fields=${fields}`;
      const response = await fetch(url, {
        headers: { 'User-Agent': 'NutriScanAI/2.0' },
        signal: AbortSignal.timeout(5500),
      });
      if (response.ok) {
        offData = await response.json().catch(() => null);
      }
    } catch {
      offData = null;
    }

    let result = null;
    let knownName = '';
    let knownBrand = '';
    if (offData && offData.status === 1 && offData.product) {
      const p = offData.product;
      const n = p.nutriments || {};
      const per100 = (key, max = 5000) => {
        const v = Number(n[key]);
        return Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 10) / 10 : null;
      };
      knownName = sanitizeText(
        p[`product_name_${lang}`] || p[`generic_name_${lang}`] || p.product_name_es || p.product_name_en || p.product_name,
        120,
      );
      knownBrand = sanitizeText(p.brands, 80);
      const rawSodium = per100('sodium_100g', 100);
      const nutrition = {
        calories: per100('energy-kcal_100g', 5000),
        protein: per100('proteins_100g', 500),
        carbs: per100('carbohydrates_100g', 500),
        sugars: per100('sugars_100g', 500),
        fiber: per100('fiber_100g', 500),
        fat: per100('fat_100g', 500),
        satFat: per100('saturated-fat_100g', 500),
        sodium: rawSodium !== null ? Math.round(rawSodium * 1000) : null,
      };
      if (hasAnyNutrient(nutrition)) {
        result = {
          barcode,
          name: knownName || langMeta.defaultProduct,
          brand: knownBrand,
          image: null,
          servingSize: sanitizeText(p.serving_size, 40) || '100 g',
          nutrition,
          source: langMeta.providerLabel,
        };
      }
    }

    if (!result) {
      try {
        result = await lookupBarcodeWithAi({ barcode, knownName, knownBrand, lang });
      } catch {
        result = null;
      }
    }

    if (!result) {
      throw new ApiError(404, 'product_not_found', 'Producto no encontrado.');
    }

    barcodeCache.set(cacheKey, result);
    return json(result, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo buscar el producto.', req);
  }
}

export const config = {
  path: '/api/barcode',
  method: ['POST'],
};
