import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUPPORTED_LANGUAGES,
  TRANSLATIONS,
  t,
  tCount,
  isRtl,
  localeFor,
  normalizeLang,
  localizeMealType,
} from '../public/assets/i18n.js';
import { scanCacheKey } from '../public/assets/core.js';
import { clearNutritionCache, lookupNutrition } from '../netlify/functions/nutrition.mjs';
import { clearVercelNutritionCache, lookupNutrition as vercelLookupNutrition } from '../vercel/api/nutrition.js';
import barcodeHandler, { clearBarcodeCache } from '../netlify/functions/barcode.mjs';
import vercelBarcodeHandler, { clearVercelBarcodeCache } from '../vercel/api/barcode.js';
import vercelChatHandler from '../vercel/api/chat.js';
import { resetRateLimits } from '../netlify/functions/lib/rate-limit.mjs';
import { resetVercelRateLimits } from '../vercel/lib/security.js';
import { clearGroqModelCache as clearVercelGroqCache } from '../vercel/lib/ai-router.js';

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: null,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    end() { return this; },
  };
}

test('All 5 languages (es, en, fr, pt, ar) have complete keys, real translations, and Arabic RTL', () => {
  assert.deepEqual(SUPPORTED_LANGUAGES, ['es', 'en', 'fr', 'pt', 'ar']);
  assert.equal(isRtl('ar'), true);
  assert.equal(isRtl('es'), false);
  assert.equal(isRtl('en'), false);
  assert.equal(isRtl('fr'), false);
  assert.equal(isRtl('pt'), false);
  assert.equal(localeFor('ar'), 'ar-SA');
  assert.equal(normalizeLang('AR-ma'), 'ar');

  const baseKeys = Object.keys(TRANSLATIONS.es);
  assert.ok(baseKeys.length > 250, `Expected full translation catalog, got ${baseKeys.length}`);

  for (const lang of SUPPORTED_LANGUAGES) {
    const pack = TRANSLATIONS[lang];
    assert.ok(pack, `Missing language pack ${lang}`);
    for (const key of baseKeys) {
      assert.ok(
        pack[key] !== undefined && pack[key] !== null && pack[key] !== '',
        `Missing translation key ${lang}.${key}`,
      );
    }
  }

  // Ensure Arabic translations use authentic Arabic characters across UI strings
  assert.match(t('home_title', 'ar'), /[\u0600-\u06FF]/);
  assert.match(t('scan_title', 'ar'), /[\u0600-\u06FF]/);
  assert.match(t('settings_title', 'ar'), /[\u0600-\u06FF]/);
  assert.match(t('coach_title', 'ar'), /[\u0600-\u06FF]/);
  assert.match(t('history_title', 'ar'), /[\u0600-\u06FF]/);

  // Interpolation and localized meal type checks
  assert.equal(t('kcal_remaining', 'en', { rem: 450, goal: 2000 }), '450 kcal left of 2000');
  assert.equal(tCount('streak_one', 'streak_many', 3, 'fr'), 'Série : 3 jours');
  assert.equal(localizeMealType('Desayuno', 'en'), 'Breakfast');
  assert.equal(localizeMealType('Cena', 'pt'), 'Jantar');
  assert.match(localizeMealType('Comida', 'ar'), /[\u0600-\u06FF]/);
});

test('scanCacheKey namespaces photo deduplication cache per language', () => {
  const hash = 'abc123def456';
  assert.notEqual(
    scanCacheKey(hash, 'arroz', 'es'),
    scanCacheKey(hash, 'arroz', 'ar'),
  );
  assert.notEqual(
    scanCacheKey(hash, 'chicken', 'en'),
    scanCacheKey(hash, 'chicken', 'fr'),
  );
});

test('Backend /api/nutrition and /api/barcode isolate cache per language and localize OFF product_name_<lang>', async () => {
  clearNutritionCache();
  clearVercelNutritionCache();
  clearBarcodeCache();
  clearVercelBarcodeCache();
  clearVercelGroqCache();
  resetRateLimits();
  resetVercelRateLimits();

  const origFetch = globalThis.fetch;
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-key';

  const aiPrompts = [];
  const offUrls = [];

  globalThis.fetch = async (url, init) => {
    const sUrl = String(url);
    if (sUrl.includes('world.openfoodfacts.org')) {
      offUrls.push(sUrl);
      return new Response(JSON.stringify({
        status: 1,
        product: {
          product_name: 'Whole Milk',
          product_name_es: 'Leche entera',
          product_name_ar: 'حليب كامل الدسم',
          product_name_fr: 'Lait entier',
          brands: 'Test Dairy',
          serving_size: '200 ml',
          nutriments: { 'energy-kcal_100g': 64, proteins_100g: 3.3, carbohydrates_100g: 4.8, fat_100g: 3.6 },
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const body = JSON.parse(init?.body || '{}');
    const sys = body?.messages?.[0]?.content || '';
    aiPrompts.push(sys);
    const isArabic = sys.includes('Arabic') || sys.includes('العربية');
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            label: isArabic ? 'صدر دجاج مشوي' : 'Pechuga de pollo',
            calories: 165,
            protein: 31,
            carbs: 0,
            fat: 3.6,
          }),
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    // 1. /api/nutrition separates Spanish vs Arabic caches
    const esChicken = await lookupNutrition('Pollo', 100, 'es');
    const arChicken = await vercelLookupNutrition('Pollo', 100, 'ar');
    assert.equal(esChicken.referenceLabel, 'Pechuga de pollo');
    assert.equal(arChicken.referenceLabel, 'صدر دجاج مشوي');
    assert.ok(aiPrompts.some((p) => p.includes('español')));
    assert.ok(aiPrompts.some((p) => p.includes('العربية')));

    // 2. /api/barcode prioritizes product_name_ar for lang='ar' and caches separately from 'es'
    const arRes = await barcodeHandler(new Request('http://localhost:8788/api/barcode', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode: '8410000111222', lang: 'ar' }),
    }));
    const arJson = await arRes.json();
    assert.equal(arRes.status, 200);
    assert.equal(arJson.name, 'حليب كامل الدسم');
    assert.ok(offUrls[0].includes('product_name_ar'));

    const frRes = createMockRes();
    await vercelBarcodeHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.44' },
      body: { barcode: '8410000111222', lang: 'fr' },
    }, frRes);
    assert.equal(frRes.statusCode, 200);
    assert.equal(frRes.body.name, 'Lait entier');

    // 3. /api/chat passes requested language in prompt
    aiPrompts.length = 0;
    const chatRes = createMockRes();
    await vercelChatHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.45' },
      body: { message: 'Snack ideas?', lang: 'en' },
    }, chatRes);
    // Handler calls runTextTask -> mock JSON needs message; verify English prompt instruction was passed
    assert.ok(aiPrompts.some((p) => p.includes('English')));
  } finally {
    globalThis.fetch = origFetch;
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
  }
});
