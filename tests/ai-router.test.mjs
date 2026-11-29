import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runVisionTask as netlifyVisionTask,
  runTextTask as netlifyTextTask,
  clearGroqModelCache as clearNetlifyGroqCache,
} from '../netlify/functions/lib/ai-router.mjs';
import {
  runVisionTask as vercelVisionTask,
  runTextTask as vercelTextTask,
  clearGroqModelCache as clearVercelGroqCache,
} from '../vercel/lib/ai-router.js';
import { resetRateLimits } from '../netlify/functions/lib/rate-limit.mjs';
import { resetVercelRateLimits } from '../vercel/lib/security.js';
import analyzeHandler from '../netlify/functions/analyze.mjs';
import vercelAnalyzeHandler from '../vercel/api/analyze.js';
import vercelChatHandler from '../vercel/api/chat.js';

const FAKE_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48]).toString('base64');

function snapshotEnv() {
  return {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GEMINI_VISION_MODEL: process.env.GEMINI_VISION_MODEL,
    GEMINI_TEXT_MODEL: process.env.GEMINI_TEXT_MODEL,
    GROQ_VISION_MODEL: process.env.GROQ_VISION_MODEL,
    GROQ_TEXT_MODEL: process.env.GROQ_TEXT_MODEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
  };
}

function restoreEnv(snap) {
  for (const [k, v] of Object.entries(snap)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function createMockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { res.headers[k] = v; },
    status(code) { res.statusCode = code; return res; },
    json(payload) { res.body = payload; return res; },
  };
  return res;
}

function assertOpaqueText(text) {
  const forbidden = ['gemini', 'groq', 'google', 'meta-llama', 'meta ai', 'llama', 'qwen', 'gpt-oss', 'openai', 'usda', 'open food facts', '3.1-flash', '2.5-flash'];
  const lower = String(text || '').toLowerCase();
  for (const term of forbidden) {
    assert.equal(lower.includes(term), false, `Respuesta expone término prohibido: ${term}`);
  }
}

test('Vision uses Gemini 2.5 with thinkingBudget=0, retries 2.5-flash-lite on 404, and ignores broken 3.1/2.0 models', async () => {
  const snap = snapshotEnv();
  const origFetch = globalThis.fetch;
  clearNetlifyGroqCache();
  clearVercelGroqCache();
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.GEMINI_MODEL = 'gemini-3.1-flash-lite';

  const calls = [];
  globalThis.fetch = async (url, init) => {
    const sUrl = String(url);
    const body = JSON.parse(init.body);
    calls.push({ url: sUrl, body });
    if (sUrl.includes('gemini-2.5-flash:')) {
      return new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '{"meal_name":"Tortilla española"}' }] } }],
    }), { status: 200 });
  };

  try {
    const vOut = await vercelVisionTask({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: FAKE_JPEG_BASE64,
      mimeType: 'image/jpeg',
    });
    assert.match(vOut.text, /Tortilla española/);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes('gemini-2.5-flash:generateContent'));
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    assert.ok(!calls[0].url.includes('3.1-flash-lite'));
    assert.ok(calls[1].url.includes('gemini-2.5-flash-lite:generateContent'));

    calls.length = 0;
    const nOut = await netlifyVisionTask({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: FAKE_JPEG_BASE64,
      mimeType: 'image/jpeg',
    });
    assert.match(nOut.text, /Tortilla española/);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes('gemini-2.5-flash:generateContent'));
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(snap);
  }
});

test('Vision automatically falls back to Groq Vision (qwen/qwen3.8-27b) when Gemini hits 429 or timeout', async () => {
  const snap = snapshotEnv();
  const origFetch = globalThis.fetch;
  clearNetlifyGroqCache();
  clearVercelGroqCache();
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';

  const requests = [];
  globalThis.fetch = async (url, init) => {
    const sUrl = String(url);
    requests.push({ url: sUrl, body: JSON.parse(init.body) });
    if (sUrl.includes('generativelanguage.googleapis.com')) {
      return new Response('{}', { status: 429 });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: '<think>reasoning</think>\n{"meal_name":"Paella valenciana"}' } }],
    }), { status: 200 });
  };

  try {
    const vOut = await vercelVisionTask({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: FAKE_JPEG_BASE64,
      mimeType: 'image/jpeg',
    });
    assert.equal(vOut.text, '{"meal_name":"Paella valenciana"}');
    assert.equal(requests.length, 2);
    assert.ok(requests[1].url.includes('api.groq.com/openai/v1/chat/completions'));
    assert.equal(requests[1].body.model, 'qwen/qwen3.8-27b');
    assert.equal(requests[1].body.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${FAKE_JPEG_BASE64}`);

    // Test Netlify router with timeout on Gemini -> Groq Vision fallback
    requests.length = 0;
    globalThis.fetch = async (url, init) => {
      const sUrl = String(url);
      requests.push({ url: sUrl, body: JSON.parse(init.body) });
      if (sUrl.includes('generativelanguage.googleapis.com')) {
        const err = new Error('Timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: '{"meal_name":"Gazpacho andaluz"}' } }],
      }), { status: 200 });
    };
    const nOut = await netlifyVisionTask({
      systemPrompt: 'sys',
      userPrompt: 'usr',
      imageBase64: FAKE_JPEG_BASE64,
      mimeType: 'image/jpeg',
    });
    assert.match(nOut.text, /Gazpacho andaluz/);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].url.includes('api.groq.com'));
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(snap);
  }
});

test('Text calls Groq openai/gpt-oss-120b first, discovers active model on 404, and falls back to Gemini 2.5', async () => {
  const snap = snapshotEnv();
  const origFetch = globalThis.fetch;
  clearNetlifyGroqCache();
  clearVercelGroqCache();
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';

  const calls = [];
  globalThis.fetch = async (url, init) => {
    const sUrl = String(url);
    calls.push({ url: sUrl, body: init?.body ? JSON.parse(init.body) : null });
    if (sUrl.includes('api.groq.com/openai/v1/chat/completions')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Respuesta rápida de texto' } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Fallback Gemini' }] } }],
    }), { status: 200 });
  };

  try {
    const out1 = await vercelTextTask({ systemPrompt: 's', userPrompt: 'u', expectJson: false });
    assert.equal(out1.text, 'Respuesta rápida de texto');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].url.includes('api.groq.com'));
    assert.equal(calls[0].body.model, 'openai/gpt-oss-120b');

    // Test dynamic Groq /models discovery on 404
    calls.length = 0;
    clearVercelGroqCache();
    globalThis.fetch = async (url, init) => {
      const sUrl = String(url);
      if (sUrl.endsWith('/openai/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'custom-active-fast-model' }] }), { status: 200 });
      }
      const b = JSON.parse(init.body);
      calls.push(b.model);
      if (b.model !== 'custom-active-fast-model') {
        return new Response('{}', { status: 404 });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Descubierto en vivo' } }],
      }), { status: 200 });
    };
    const outDiscovered = await vercelTextTask({ systemPrompt: 's', userPrompt: 'u' });
    assert.equal(outDiscovered.text, 'Descubierto en vivo');
    assert.ok(calls.includes('custom-active-fast-model'));

    // Force Groq outage -> verifies Gemini fallback on Netlify
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      const sUrl = String(url);
      calls.push({ url: sUrl, body: JSON.parse(init.body) });
      if (sUrl.includes('api.groq.com')) {
        return new Response('{}', { status: 503 });
      }
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Respuesta respaldo' }] } }],
      }), { status: 200 });
    };

    const out2 = await netlifyTextTask({ systemPrompt: 's', userPrompt: 'u', expectJson: false });
    assert.equal(out2.text, 'Respuesta respaldo');
    assert.equal(calls.length, 2);
    assert.ok(calls[0].url.includes('api.groq.com'));
    assert.ok(calls[1].url.includes('gemini-2.5-flash:generateContent'));
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(snap);
  }
});

test('/api/analyze & /api/chat return single-call macros with zero provider or USDA leaks', async () => {
  const snap = snapshotEnv();
  const origFetch = globalThis.fetch;
  resetRateLimits();
  resetVercelRateLimits();
  clearNetlifyGroqCache();
  clearVercelGroqCache();
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  process.env.GROQ_API_KEY = 'test-groq-key';

  globalThis.fetch = async (url) => {
    const sUrl = String(url);
    assert.equal(sUrl.includes('nal.usda.gov'), false, 'Nunca debe invocar USDA');
    if (sUrl.includes('api.groq.com')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Incluye proteína magra y verduras.' } }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              meal_name: 'Salmón al horno con patatas panadera',
              meal_type: 'Cena',
              confidence: 'high',
              summary: 'Salmón a la plancha con patata asada y un hilo de aceite de oliva.',
              items: [
                { name: 'Lomo de salmón', grams: 160, uncertainty: 'low', calories: 332, protein: 32.5, carbs: 0, sugars: 0, fiber: 0, fat: 22.1, satFat: 4.8, sodium: 95 },
                { name: 'Patata panadera', grams: 150, uncertainty: 'medium', calories: 145, protein: 3.1, carbs: 28.4, sugars: 1.2, fiber: 2.7, fat: 2.2, satFat: 0.3, sodium: 18 },
              ],
            }),
          }],
        },
      }],
    }), { status: 200 });
  };

  try {
    const vRes = createMockRes();
    await vercelAnalyzeHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
      body: { image: `data:image/jpeg;base64,${FAKE_JPEG_BASE64}`, mimeType: 'image/jpeg' },
    }, vRes);
    assert.equal(vRes.statusCode, 200);
    assert.equal(vRes.body.meal.name, 'Salmón al horno con patatas panadera');
    assert.equal(vRes.body.meal.totals.calories, 477);
    assert.equal(vRes.body.meta.nutritionProvider, 'Motor NutriScan');
    assertOpaqueText(JSON.stringify(vRes.body));

    const nRes = await analyzeHandler(new Request('http://localhost:8788/api/analyze', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.56' },
      body: JSON.stringify({ image: FAKE_JPEG_BASE64, mimeType: 'image/jpeg' }),
    }));
    const nJson = await nRes.json();
    assert.equal(nRes.status, 200);
    assert.equal(nJson.meal.totals.protein, 35.6);
    assertOpaqueText(JSON.stringify(nJson));

    const chatRes = createMockRes();
    await vercelChatHandler({
      method: 'POST',
      headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
      body: { message: '¿Qué ceno hoy?' },
    }, chatRes);
    assert.equal(chatRes.statusCode, 200);
    assertOpaqueText(JSON.stringify(chatRes.body));
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv(snap);
  }
});
