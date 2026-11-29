import { guardEndpoint, sanitizeText } from '../lib/security.js';
import { createLruCache } from '../lib/lru-cache.js';
import {
  getLangMeta,
  lookupBarcodeWithAi,
  normalizeLang,
  sendAiError,
} from '../lib/ai-prompts.js';

const barcodeCache = createLruCache({ max: 400, ttlMs: 24 * 60 * 60 * 1000 });

export function clearVercelBarcodeCache() {
  barcodeCache.clear();
}

function hasAnyNutrient(nutrition) {
  return nutrition && ['calories', 'protein', 'carbs', 'fat'].some((k) => nutrition[k] !== null && nutrition[k] !== undefined);
}

export const config = {
  api: { bodyParser: { sizeLimit: '8kb' } },
};

export default async function handler(req, res) {
  const ctx = await guardEndpoint(req, res, {
    method: 'POST',
    maxBytes: 4096,
    rateScope: 'barcode',
    burstLimit: 15,
    dailyLimit: 120,
  });
  if (!ctx) return;

  try {
    const lang = normalizeLang(ctx.body?.lang);
    const meta = getLangMeta(lang);
    const barcode = sanitizeText(ctx.body?.barcode, 64).replace(/\s+/g, '');
    if (!barcode || !/^\d{6,14}$/.test(barcode)) {
      return res.status(400).json({ error: { code: 'invalid_barcode', message: 'Código de barras no válido.' } });
    }

    const cacheKey = `${lang}:${barcode}`;
    const cached = barcodeCache.get(cacheKey);
    if (cached) {
      return res.status(200).json(cached);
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
        p[`product_name_${lang}`]
        || p[`generic_name_${lang}`]
        || p.product_name_es
        || p.generic_name_es
        || p.product_name_en
        || p.product_name,
        120,
      );
      knownBrand = sanitizeText(p.brands, 80);
      const rawSodiumG = per100('sodium_100g', 100);
      const nutrition = {
        calories: per100('energy-kcal_100g', 5000),
        protein: per100('proteins_100g', 500),
        carbs: per100('carbohydrates_100g', 500),
        sugars: per100('sugars_100g', 500),
        fiber: per100('fiber_100g', 500),
        fat: per100('fat_100g', 500),
        satFat: per100('saturated-fat_100g', 500),
        sodium: rawSodiumG !== null ? Math.round(rawSodiumG * 1000) : null,
      };
      if (hasAnyNutrient(nutrition)) {
        result = {
          barcode,
          name: knownName || meta.defaultProduct,
          brand: knownBrand,
          image: null,
          servingSize: sanitizeText(p.serving_size, 40) || '100 g',
          nutrition,
          source: meta.providerLabel,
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
      return res.status(404).json({ error: { code: 'product_not_found', message: 'Producto no encontrado.' } });
    }

    barcodeCache.set(cacheKey, result);
    return res.status(200).json(result);
  } catch (err) {
    return sendAiError(res, err, 'barcode_lookup_failed', 'No se pudo buscar el producto.');
  }
}
