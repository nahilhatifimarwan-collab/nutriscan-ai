import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  sha256Hex,
  scanCacheKey,
  capturePortionBaseline,
  scaleItemWithMultiplier,
} from '../public/assets/core.js';
import { createLruCache, normalizeLookupKey } from '../netlify/functions/lib/lru-cache.mjs';
import { resetRateLimits } from '../netlify/functions/lib/rate-limit.mjs';
import { resetVercelRateLimits } from '../vercel/lib/security.js';
import barcodeHandler, { clearBarcodeCache } from '../netlify/functions/barcode.mjs';
import vercelBarcodeHandler, { clearVercelBarcodeCache } from '../vercel/api/barcode.js';
import { clearNutritionCache, lookupNutrition } from '../netlify/functions/nutrition.mjs';
import { clearVercelNutritionCache, lookupNutrition as vercelLookupNutrition } from '../vercel/api/nutrition.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    end() { return this; },
  };
}

test('PWA manifest meets standalone native config, theme colors, shortcuts and CSP', async () => {
  const manifest = JSON.parse(await readFile(path.join(ROOT, 'public/manifest.webmanifest'), 'utf8'));
  const vercelCfg = JSON.parse(await readFile(path.join(ROOT, 'vercel/vercel.json'), 'utf8'));
  const hdrs = vercelCfg.routes?.[0]?.headers || {};
  const csp = hdrs['Content-Security-Policy'] || '';

  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.orientation, 'portrait');
  assert.equal(manifest.background_color, '#0E1110');
  assert.equal(manifest.theme_color, '#0E1110');
  assert.ok(manifest.icons.some((i) => i.purpose === 'maskable'));

  const urls = manifest.shortcuts.map((s) => s.url);
  assert.ok(urls.includes('./?action=scan'));
  assert.ok(urls.includes('./?action=coach'));
  assert.ok(csp.includes("manifest-src 'self'"));
  assert.ok(csp.includes("img-src 'self'"));
  assert.ok(csp.includes('upgrade-insecure-requests'));
  assert.equal(hdrs['Cross-Origin-Resource-Policy'], 'same-origin');
  assert.equal(hdrs['X-Permitted-Cross-Domain-Policies'], 'none');
});

test('SHA-256 photo hash dedup key and pure portion multiplier remain drift-free', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const hash1 = await sha256Hex(bytes);
  const hash2 = await sha256Hex(bytes);
  assert.equal(hash1.length, 64);
  assert.equal(hash1, hash2);

  assert.equal(scanCacheKey(hash1, '  Arróz   con   Pollo '), scanCacheKey(hash1, 'arroz con pollo'));

  const item = { name: 'Pollo', grams: 100, calories: 165, protein: 31, carbs: 0, fat: 3.6, nutritionStatus: 'matched' };
  const base = capturePortionBaseline(item);

  scaleItemWithMultiplier(item, base, 0.5);
  assert.equal(item.grams, 50);
  assert.equal(item.calories, 83);
  assert.equal(item.protein, 15.5);

  scaleItemWithMultiplier(item, base, 2);
  assert.equal(item.grams, 200);
  assert.equal(item.calories, 330);
  assert.equal(item.protein, 62);

  scaleItemWithMultiplier(item, base, 1);
  assert.equal(item.grams, 100);
  assert.equal(item.calories, 165);
  assert.equal(item.protein, 31);
});

test('LRU cache normalizes accents/whitespace, promotes recency, and respects TTL', async () => {
  assert.equal(normalizeLookupKey('  Polló   Asadó  '), 'pollo asado');

  const cache = createLruCache({ max: 2, ttlMs: 10_000 });
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // Promotes 'a', 'b' becomes LRU
  cache.set('c', 3); // Evicts 'b'
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('b'), null);
  assert.equal(cache.get('c'), 3);

  const expired = createLruCache({ max: 5, ttlMs: 1 });
  expired.set('x', 42);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(expired.get('x'), null);
});

test('/api/nutrition 24h LRU caches normalized lowercase queries without accents (Netlify + Vercel)', async () => {
  clearNutritionCache();
  clearVercelNutritionCache();

  const origFetch = globalThis.fetch;
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-nutrition';
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    const sUrl = String(url);
    assert.ok(sUrl.includes('api.groq.com'));
    assert.ok(!sUrl.includes('nal.usda.gov'));
    return new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            label: 'Pechuga de pollo a la plancha',
            calories: 165,
            protein: 31,
            carbs: 0,
            sugars: 0,
            fiber: 0,
            fat: 3.6,
            satFat: 1.0,
            sodium: 74,
          }),
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const n1 = await lookupNutrition('Pollo   Asado!', 150);
    const n2 = await lookupNutrition('póllo asado', 200);
    assert.equal(n1.calories, 248);
    assert.equal(n2.calories, 330);
    assert.equal(n2.nutritionBasisGrams, 200);
    assert.equal(calls, 1);

    const v1 = await vercelLookupNutrition('Salmón   Asado', 100);
    const v2 = await vercelLookupNutrition('salmon asado', 200);
    assert.equal(v1.calories, 165);
    assert.equal(v2.calories, 330);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
  }
});

test('/api/barcode prioritizes Spanish product_name_es, hits 24h LRU cache, and resolves via AI only on OFF miss', async () => {
  resetRateLimits();
  resetVercelRateLimits();
  clearBarcodeCache();
  clearVercelBarcodeCache();

  const origFetch = globalThis.fetch;
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-groq-barcode';
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    const sUrl = String(url);
    assert.ok(sUrl.includes('world.openfoodfacts.org'));
    assert.ok(sUrl.includes('product_name_es'));
    assert.ok(!sUrl.includes('generativelanguage.googleapis.com'));
    return new Response(JSON.stringify({
      status: 1,
      product: {
        product_name: 'Natural Yogurt',
        product_name_es: 'Yogur natural entero',
        brands: 'Marca Blanca',
        serving_size: '125 g',
        nutriments: {
          'energy-kcal_100g': 62,
          proteins_100g: 4.1,
          carbohydrates_100g: 4.7,
          fat_100g: 3.2,
        },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const r1 = await barcodeHandler(new Request('http://localhost:8788/api/barcode', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode: '8412345678901' }),
    }));
    const j1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(j1.name, 'Yogur natural entero');
    assert.equal(j1.source, 'Motor NutriScan');
    assert.equal(calls, 1);

    // Repeat request must hit 24h cache with 0 additional fetches.
    const r2 = await barcodeHandler(new Request('http://localhost:8788/api/barcode', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json' },
      body: JSON.stringify({ barcode: '8412345678901' }),
    }));
    assert.equal(r2.status, 200);
    assert.equal(calls, 1);

    // Same on Vercel barcode endpoint.
    const vr1 = createMockRes();
    await vercelBarcodeHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.88' },
      body: { barcode: '8412345678902' },
    }, vr1);
    assert.equal(vr1.statusCode, 200);
    assert.equal(vr1.body.name, 'Yogur natural entero');
    assert.equal(calls, 2);

    const vr2 = createMockRes();
    await vercelBarcodeHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.88' },
      body: { barcode: '8412345678902' },
    }, vr2);
    assert.equal(vr2.statusCode, 200);
    assert.equal(calls, 2);

    // Fallback to text AI ONLY when OFF misses (404 / status:0)
    calls = 0;
    globalThis.fetch = async (url) => {
      calls += 1;
      const sUrl = String(url);
      if (sUrl.includes('world.openfoodfacts.org')) {
        return new Response(JSON.stringify({ status: 0 }), { status: 404 });
      }
      assert.ok(sUrl.includes('api.groq.com'));
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              found: true,
              name: 'Gazpacho suave Hacendado',
              brand: 'Hacendado',
              serving_size: '250 ml',
              calories: 45,
              protein: 0.9,
              carbs: 4.1,
              sugars: 2.8,
              fiber: 1.1,
              fat: 2.6,
              sat_fat: 0.4,
              sodium: 280,
            }),
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const vf = createMockRes();
    await vercelBarcodeHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.89' },
      body: { barcode: '8480000800011' },
    }, vf);
    assert.equal(vf.statusCode, 200);
    assert.equal(vf.body.name, 'Gazpacho suave Hacendado');
    assert.equal(vf.body.source, 'Motor NutriScan');
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
  }
});
