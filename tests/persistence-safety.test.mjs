import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  localizeApiError,
  t,
} from '../public/assets/i18n.js';
import { blankItem } from '../public/assets/core.js';
import {
  readMirrorSnapshot,
  updateMirrorSnapshot,
  clearMirrorSnapshot,
  hydrateFromMirrorSnapshot,
  setActiveProfile,
  getActiveProfileId,
} from '../public/assets/db.js';
import {
  normalizeAnalysis,
  normalizeCoachPlan,
  parseAnalysisText,
  scalePer100Panel,
} from '../vercel/lib/nutrition-schemas.js';
import {
  normalizeAnalysis as netlifyNormalizeAnalysis,
  parseAnalysisText as netlifyParseAnalysisText,
} from '../netlify/functions/lib/gemini.mjs';
import vercelLabelHandler from '../vercel/api/label.js';
import netlifyHealthHandler from '../netlify/functions/health.mjs';
import { resetRateLimits } from '../netlify/functions/lib/rate-limit.mjs';
import { resetVercelRateLimits } from '../vercel/lib/security.js';
import { clearGroqModelCache as clearVercelGroqCache } from '../vercel/lib/ai-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
}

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

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

test('parseAnalysisText rejects non-object JSON payloads (null, array, primitive)', () => {
  for (const parser of [parseAnalysisText, netlifyParseAnalysisText]) {
    assert.throws(() => parser('null'), (e) => e.code === 'invalid_analysis_output');
    assert.throws(() => parser('[1,2,3]'), (e) => e.code === 'invalid_analysis_output');
    assert.throws(() => parser('"text"'), (e) => e.code === 'invalid_analysis_output');
    assert.throws(() => parser('123'), (e) => e.code === 'invalid_analysis_output');
    assert.throws(() => parser('   '), (e) => e.code === 'empty_analysis_output');
  }
});

test('Schema normalizers and localizeApiError localize fallbacks cleanly across all 5 languages', () => {
  const enMeal = normalizeAnalysis({ meal_name: '', items: [{ name: '', calories: 120, protein: 5, carbs: 10, fat: 3 }] }, 'en');
  assert.equal(enMeal.mealName, 'Unnamed meal');
  assert.equal(enMeal.items[0].name, 'Food');
  assert.equal(enMeal.items[0].nutritionSource, 'NutriScan Engine');

  const arMeal = netlifyNormalizeAnalysis({ meal_name: '', items: [{ name: '', calories: 120, protein: 5, carbs: 10, fat: 3 }] }, 'ar');
  assert.match(arMeal.mealName, /[\u0600-\u06FF]/);
  assert.match(arMeal.items[0].nutritionSource, /[\u0600-\u06FF]/);

  const frScaled = scalePer100Panel({ calories: 100, protein: 10, carbs: 10, fat: 2 }, 150, '', 'fr');
  assert.equal(frScaled.nutritionSource, 'Moteur NutriScan');
  assert.equal(frScaled.referenceLabel, 'Aliment');

  const enCoach = normalizeCoachPlan({
    weeklyPlan: [{ focus: '', exercises: [{ name: 'Squat', sets: 3, reps: '10', rest: '60s' }] }],
  }, { lang: 'en' });
  assert.equal(enCoach.weeklyPlan[0].dayName, 'Day 1');
  assert.equal(enCoach.weeklyPlan[0].focus, 'Training');

  assert.match(localizeApiError('no_food_detected', 'Err', 'ar'), /[\u0600-\u06FF]/);
  assert.equal(localizeApiError('rate_limited', 'Err', 'en', 12), 'Please wait 12 seconds before trying again.');
  assert.equal(localizeApiError('network_err_unknown', null, 'fr'), 'Le serveur n’a pas pu traiter la requête.');
  assert.equal(blankItem({ name: '', lang: 'en' }).name, 'Food');
});

test('/api/label returns 422 no_nutrition_label when vision detects zero nutrients and empty product name', async () => {
  resetVercelRateLimits();
  clearVercelGroqCache();
  const origFetch = globalThis.fetch;
  const prevGem = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gem-label';

  globalThis.fetch = async () => new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ text: '{"product_name":"","calories":0,"protein":0,"carbs":0,"fat":0}' }] } }],
  }), { status: 200 });

  try {
    const res = createMockRes();
    await vercelLabelHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.71' },
      body: { image: VALID_PNG_BASE64, mimeType: 'image/png', lang: 'en' },
    }, res);
    assert.equal(res.statusCode, 422);
    assert.equal(res.body.error.code, 'no_nutrition_label');
  } finally {
    globalThis.fetch = origFetch;
    if (prevGem === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGem;
  }
});

test('Netlify /api/health matches Vercel rate limiting (429 + Retry-After)', async () => {
  resetRateLimits();
  for (let i = 0; i < 15; i += 1) {
    const okRes = await netlifyHealthHandler(new Request('http://localhost:8788/api/health', {
      method: 'GET',
      headers: { 'x-nf-client-connection-ip': '203.0.113.55' },
    }));
    assert.equal(okRes.status, 200);
  }
  const blocked = await netlifyHealthHandler(new Request('http://localhost:8788/api/health', {
    method: 'GET',
    headers: { 'x-nf-client-connection-ip': '203.0.113.55' },
  }));
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
});

test('localStorage mirror compacts meals cleanly while preserving onboarding_done, profiles and active profile', () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: createMemoryStorage(),
  });
  try {
    setActiveProfile('kid_1');
    assert.equal(getActiveProfileId(), 'kid_1');

    updateMirrorSnapshot((cur) => {
      cur.meta.onboarding_done = true;
      cur.meta.language = 'ar';
      cur.profiles.push({ id: 'kid_1', name: 'Sam', avatar: 'S' });
      for (let i = 0; i < 65; i += 1) {
        cur.meals.push({
          id: `meal_${i}`,
          profileId: 'kid_1',
          date: '2026-11-29',
          createdAt: '2026-11-29T12:00:00Z',
          name: `Dish ${i}`,
          summary: 'x'.repeat(500),
          items: [{ name: 'Rice', grams: 100, calories: 130, protein: 2.7, carbs: 28, fat: 0.3, nutritionStatus: 'matched' }],
          totals: { calories: 130 },
          imageId: `img_${i}`,
        });
      }
    });

    const snap = readMirrorSnapshot();
    assert.equal(snap.meta.onboarding_done, true);
    assert.equal(snap.meta.language, 'ar');
    assert.equal(snap.profiles[0].name, 'Sam');
    assert.equal(snap.meals.length, 50); // Capped at 50 compact meals
    assert.equal(snap.meals[0].imageId, null); // Blobs/heavy refs stripped
    assert.equal(snap.meals[0].summary.length, 180);

    clearMirrorSnapshot();
    assert.equal(readMirrorSnapshot(), null);
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else delete globalThis.localStorage;
  }
});

test('localStorage mirror survives tight quota and hydrates profile/goals/bio without onboarding', () => {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const inner = createMemoryStorage();
  const cappedStorage = {
    getItem: (k) => inner.getItem(k),
    removeItem: (k) => inner.removeItem(k),
    clear: () => inner.clear(),
    setItem: (k, v) => {
      if (k === 'nutriscan_state_mirror_v1' && String(v).length > 3500) {
        throw new Error('QuotaExceededError');
      }
      inner.setItem(k, v);
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: cappedStorage,
  });
  try {
    setActiveProfile('default');
    updateMirrorSnapshot((cur) => {
      cur.meta.onboarding_done = true;
      cur.meta['profile:default:goals'] = { calories: 2300, protein: 140, carbs: 260, fat: 70 };
      cur.meta['profile:default:bio'] = { age: 22, weight: 74, height: 178, sex: 'male', activity: 1.55, goal: 'bulk' };
      cur.meta['profile:default:chatConversations'] = [{ id: 'c1', messages: [{ role: 'user', text: 'x'.repeat(2000) }] }];
      cur.profiles = [{ id: 'default', name: 'Marwan', avatar: 'M' }];
      for (let i = 0; i < 40; i += 1) {
        cur.meals.push({
          id: `m_${i}`,
          profileId: 'default',
          date: '2026-12-01',
          createdAt: '2026-12-01T12:00:00Z',
          name: `Plato muy largo ${i} ${'a'.repeat(120)}`,
          summary: 's'.repeat(180),
          items: [{ name: 'Arroz', grams: 150, calories: 200, protein: 4, carbs: 44, fat: 0.4, nutritionStatus: 'matched' }],
          totals: { calories: 200 },
        });
      }
    });

    const recovered = hydrateFromMirrorSnapshot();
    assert.equal(recovered.meta.onboarding_done, true);
    assert.equal(recovered.meta['profile:default:chatConversations'], undefined);
    assert.equal(recovered.meta['profile:default:goals'].calories, 2300);
    assert.equal(recovered.meta['profile:default:bio'].weight, 74);
    assert.equal(recovered.profiles[0].name, 'Marwan');
    assert.ok(recovered.meals.length <= 20);
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'localStorage', prevDesc);
    else delete globalThis.localStorage;
  }
});

test('Zero USDA or legacy <datos_no_confiables> prompt triggers remain in repo active sources', async () => {
  const filesToCheck = [
    '.env.example',
    'vercel/lib/ai-prompts.js',
    'vercel/api/analyze.js',
    'vercel/api/coach.js',
    'vercel/api/chat.js',
    'netlify/functions/lib/gemini.mjs',
    'public/assets/app.js',
    'public/assets/scanner.js',
    'public/assets/settings.js',
    'public/assets/core.js',
  ];
  for (const rel of filesToCheck) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    assert.equal(/nal\.usda\.gov|USDA_API_KEY/i.test(content), false, `Found USDA reference in ${rel}`);
    assert.equal(/datos_no_confiables|datos_usuario_no_confiables/.test(content), false, `Found triggering XML tag in ${rel}`);
  }
});
