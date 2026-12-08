import test from 'node:test';
import assert from 'node:assert/strict';

import {
  esc,
  safeJsonParse,
  stripDangerousKeys,
  safeHttpsUrl,
} from '../public/assets/core.js';
import {
  assertSameOrigin,
  corsHeadersFor,
  readJsonBody,
} from '../netlify/functions/lib/http.mjs';
import {
  checkDualRateLimit,
  resetRateLimits,
} from '../netlify/functions/lib/rate-limit.mjs';
import analyzeHandler from '../netlify/functions/analyze.mjs';
import healthHandler from '../netlify/functions/health.mjs';
import labelHandler from '../netlify/functions/label.mjs';
import chatHandler from '../netlify/functions/chat.mjs';
import {
  guardEndpoint,
  decodeAndValidateUploadImage,
  resetVercelRateLimits,
} from '../vercel/lib/security.js';
import vercelHealthHandler from '../vercel/api/health.js';
import vercelAnalyzeHandler from '../vercel/api/analyze.js';
import vercelChatHandler from '../vercel/api/chat.js';

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    ended: false,
    setHeader(k, v) { headers[String(k).toLowerCase()] = String(v); },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; this.ended = true; return this; },
    end() { this.ended = true; return this; },
    _headers: headers,
  };
  return res;
}

test('esc neutralizes XSS payloads completely', () => {
  const xss = '<img src=x onerror="alert(1)"><script>fetch("https://evil.test")</script>';
  const escaped = esc(xss);
  assert.equal(escaped.includes('<'), false);
  assert.equal(escaped.includes('>'), false);
  assert.equal(escaped.includes('"'), false);
  assert.ok(escaped.includes('&lt;script&gt;'));
});

test('safeHttpsUrl allows only HTTPS and blocks dangerous protocols', () => {
  assert.equal(safeHttpsUrl('https://nutriscan.example/info?a=1'), 'https://nutriscan.example/info?a=1');
  assert.equal(safeHttpsUrl('javascript:alert(1)'), '');
  assert.equal(safeHttpsUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(safeHttpsUrl('vbscript:msgbox(1)'), '');
  assert.equal(safeHttpsUrl('http://insecure.example/'), '');
});

test('safeJsonParse and stripDangerousKeys prevent Prototype Pollution', () => {
  const maliciousJson = '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"admin":true}},"prototype":{"x":1},"meals":[{"name":"Avena"}]}';
  const parsed = safeJsonParse(maliciousJson);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).admin, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'prototype'), false);
  assert.equal(parsed.meals[0].name, 'Avena');

  const directObj = JSON.parse('{"__proto__":{"hack":1},"ok":true}');
  const cleaned = stripDangerousKeys(directObj);
  assert.equal(({}).hack, undefined);
  assert.equal(cleaned.ok, true);
});

test('assertSameOrigin and corsHeadersFor enforce strict Origin/Referer rules', () => {
  const prevProd = process.env.VERCEL_ENV;
  try {
    process.env.VERCEL_ENV = 'production';
    assert.throws(
      () => assertSameOrigin(new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
        method: 'POST',
        headers: { Origin: 'http://localhost:8788' },
      })),
      (err) => err.status === 403,
    );
    assert.throws(
      () => assertSameOrigin(new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
        method: 'POST',
        headers: { Referer: 'https://attacker.evil/steal.html' },
      })),
      (err) => err.status === 403,
    );
    assert.throws(
      () => assertSameOrigin(new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
        method: 'POST',
      })),
      (err) => err.status === 403,
    );

    const allowedReq = new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
      method: 'POST',
      headers: { Origin: 'https://vercel-omega-gray-64.vercel.app' },
    });
    assert.doesNotThrow(() => assertSameOrigin(allowedReq));
    assert.equal(
      corsHeadersFor(allowedReq)['Access-Control-Allow-Origin'],
      'https://vercel-omega-gray-64.vercel.app',
    );
    const evilReq = new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(corsHeadersFor(evilReq)['Access-Control-Allow-Origin'], undefined);
  } finally {
    if (prevProd === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevProd;
  }
});

test('checkDualRateLimit enforces burst (5/min) and daily limits with 429 behavior', async () => {
  resetRateLimits();
  for (let i = 0; i < 5; i += 1) {
    assert.equal(checkDualRateLimit('test', '198.51.100.1', { burstLimit: 5, dailyLimit: 40 }).allowed, true);
  }
  const blocked = checkDualRateLimit('test', '198.51.100.1', { burstLimit: 5, dailyLimit: 40 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter >= 1);

  const req = new Request('http://localhost:8788/api/analyze', {
    method: 'POST',
    headers: {
      Origin: 'http://localhost:8788',
      'Content-Type': 'application/json',
      'x-forwarded-for': '203.0.113.9',
    },
    body: JSON.stringify({ image: 'invalid' }),
  });
  for (let i = 0; i < 5; i += 1) {
    await analyzeHandler(req.clone());
  }
  const rateRes = await analyzeHandler(req.clone());
  assert.equal(rateRes.status, 429);
  assert.ok(Number(rateRes.headers.get('Retry-After')) >= 1);
  resetRateLimits();
});

test('decodeAndValidateUploadImage & endpoints reject oversized (>1.5MB), SVG and disguised binaries', async () => {
  resetRateLimits();
  resetVercelRateLimits();

  const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
  const svgCheck = decodeAndValidateUploadImage(`data:image/svg+xml;base64,${svgBase64}`);
  assert.equal(svgCheck.ok, false);
  assert.equal(svgCheck.status, 415);

  const fakeExeBase64 = Buffer.from('MZ\x90\x00This is an executable disguised as jpg').toString('base64');
  const spoofCheck = decodeAndValidateUploadImage(`data:image/jpeg;base64,${fakeExeBase64}`);
  assert.equal(spoofCheck.ok, false);
  assert.equal(spoofCheck.status, 415);

  const jpegBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
  const okCheck = decodeAndValidateUploadImage(`data:image/jpeg;base64,${jpegBytes.toString('base64')}`);
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.mimeType, 'image/jpeg');

  const bigReq = new Request('http://localhost:8788/api/label', {
    method: 'POST',
    headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json' },
    body: JSON.stringify({ image: 'A'.repeat(1_600_000) }),
  });
  const labelRes = await labelHandler(bigReq);
  assert.equal(labelRes.status, 413);

  const vReq = {
    method: 'POST',
    headers: {
      origin: 'https://vercel-omega-gray-64.vercel.app',
      host: 'vercel-omega-gray-64.vercel.app',
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.55',
    },
    body: { image: `data:image/svg+xml;base64,${svgBase64}` },
  };
  const vRes = createMockRes();
  await vercelAnalyzeHandler(vReq, vRes);
  assert.ok([415, 503].includes(vRes.statusCode));
});

test('/api/health returns strictly { ok: true } and APIs never leak keys, models or third-party providers', async () => {
  resetRateLimits();
  resetVercelRateLimits();

  const hRes = await healthHandler(new Request('http://localhost:8788/api/health', { method: 'GET' }));
  assert.equal(hRes.status, 200);
  const hJson = await hRes.json();
  assert.deepEqual(hJson, { ok: true });
  const hRaw = JSON.stringify(hJson).toLowerCase();
  for (const banned of ['gemini', 'groq', 'google', 'llama', 'meta', 'usda', 'fooddata', 'openfoodfacts', 'model', 'services']) {
    assert.equal(hRaw.includes(banned), false, `/api/health leaked ${banned}`);
  }

  const vhRes = createMockRes();
  await vercelHealthHandler({
    method: 'GET',
    headers: { origin: 'http://localhost:8788', host: 'localhost:8788', 'x-forwarded-for': '203.0.113.70' },
  }, vhRes);
  assert.equal(vhRes.statusCode, 200);
  assert.deepEqual(vhRes.body, { ok: true });
  const vhRaw = JSON.stringify(vhRes.body).toLowerCase();
  for (const banned of ['gemini', 'groq', 'google', 'llama', 'meta', 'usda', 'fooddata', 'openfoodfacts', 'model', 'services']) {
    assert.equal(vhRaw.includes(banned), false, `vercel /api/health leaked ${banned}`);
  }

  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGroqKey = process.env.GROQ_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    const cRes = await chatHandler(new Request('http://localhost:8788/api/chat', {
      method: 'POST',
      headers: { Origin: 'http://localhost:8788', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: '¿Cuánta proteína necesito?' }),
    }));
    const cJson = await cRes.json();
    assert.equal(cRes.status, 503);
    const cRaw = JSON.stringify(cJson).toLowerCase();
    assert.equal(cRaw.includes('gemini') || cRaw.includes('groq') || cRaw.includes('usda'), false);

    const vcRes = createMockRes();
    await vercelChatHandler({
      method: 'POST',
      headers: {
        origin: 'http://localhost:8788',
        host: 'localhost:8788',
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.71',
      },
      body: { message: 'Hola' },
    }, vcRes);
    assert.equal(vcRes.statusCode, 503);
    const vcRaw = JSON.stringify(vcRes.body).toLowerCase();
    assert.equal(vcRaw.includes('gemini') || vcRaw.includes('groq') || vcRaw.includes('usda'), false);
  } finally {
    if (prevGeminiKey !== undefined) process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGroqKey !== undefined) process.env.GROQ_API_KEY = prevGroqKey;
  }

  const badOriginRes = createMockRes();
  await guardEndpoint({
    method: 'POST',
    headers: { origin: 'https://evil.site', host: 'vercel-omega-gray-64.vercel.app', 'content-type': 'application/json' },
    body: {},
  }, badOriginRes, { rateScope: 'testguard' });
  assert.equal(badOriginRes.statusCode, 403);
  assert.equal(badOriginRes.getHeader('access-control-allow-origin'), undefined);

  const foreignDomainRes = createMockRes();
  await guardEndpoint({
    method: 'POST',
    headers: { origin: 'https://nutri-scan.ai', host: 'vercel-omega-gray-64.vercel.app', 'content-type': 'application/json' },
    body: {},
  }, foreignDomainRes, { rateScope: 'testguard' });
  assert.equal(foreignDomainRes.statusCode, 403);
  assert.equal(foreignDomainRes.getHeader('access-control-allow-origin'), undefined);

  const prevProdEnv = process.env.VERCEL_ENV;
  const prevProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  try {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_PROJECT_PRODUCTION_URL = 'nutri-scan-prod.vercel.app';

    // Automatic acceptance of Vercel production URL on CORS & Origin
    const prodAllowedRes = createMockRes();
    await vercelHealthHandler({
      method: 'GET',
      headers: {
        origin: 'https://nutri-scan-prod.vercel.app',
        'x-forwarded-host': 'nutri-scan-prod.vercel.app',
        'x-forwarded-for': '203.0.113.72',
      },
    }, prodAllowedRes);
    assert.equal(prodAllowedRes.statusCode, 200);
    assert.equal(prodAllowedRes.getHeader('access-control-allow-origin'), 'https://nutri-scan-prod.vercel.app');
    assert.deepEqual(prodAllowedRes.body, { ok: true });

    // Direct GET /api/health without Origin works in prod, while POST without Origin stays 403
    const directHealthRes = createMockRes();
    await vercelHealthHandler({
      method: 'GET',
      headers: { host: 'nutri-scan-prod.vercel.app', 'x-forwarded-for': '203.0.113.73' },
    }, directHealthRes);
    assert.equal(directHealthRes.statusCode, 200);

    const postNoOriginRes = createMockRes();
    await guardEndpoint({
      method: 'POST',
      headers: { host: 'nutri-scan-prod.vercel.app', 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.74' },
      body: {},
    }, postNoOriginRes, { rateScope: 'testguard2' });
    assert.equal(postNoOriginRes.statusCode, 403);
  } finally {
    if (prevProdEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = prevProdEnv;
    if (prevProdUrl === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevProdUrl;
  }
});

test('readJsonBody strips dangerous keys in backend JSON parsing', async () => {
  const req = new Request('https://vercel-omega-gray-64.vercel.app/api/nutrition', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"query":"rice","grams":100,"__proto__":{"polluted":"yes"}}',
  });
  const parsed = await readJsonBody(req, 4096);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false);
  assert.equal(parsed.query, 'rice');
});

test('User PIN PBKDF2 hashing and AES-256-GCM encrypted backup verify and reject tampering', async () => {
  const { createPinRecord, verifyPinRecord, encryptJsonPayload, decryptJsonPayload } = await import('../public/assets/core.js');
  const rec1 = await createPinRecord('2468');
  const rec2 = await createPinRecord('2468');
  assert.notEqual(rec1.pinSalt, rec2.pinSalt);
  assert.notEqual(rec1.pinHash, '2468');
  assert.equal(await verifyPinRecord('2468', rec1), true);
  assert.equal(await verifyPinRecord('9999', rec1), false);

  const secretData = { app: 'NutriScan AI', meals: [{ id: 'm1', name: 'Avena' }], goals: { calories: 2200 } };
  const envelope = await encryptJsonPayload(secretData, 'MiClaveSegura!');
  assert.equal(envelope.format, 'nutriscan-encrypted-backup');
  assert.equal(envelope.cipher, 'AES-GCM');
  assert.equal(JSON.stringify(envelope).includes('Avena'), false);

  const opened = await decryptJsonPayload(envelope, 'MiClaveSegura!');
  assert.deepEqual(opened, secretData);
  await assert.rejects(() => decryptJsonPayload(envelope, 'WrongPass'));
});

test('Backend APIs block Sec-Fetch-Site cross-site, strip zero-width prompt injections, prefer x-vercel-forwarded-for, and block SSRF', async () => {
  const { sanitizeText: nSanitize } = await import('../netlify/functions/lib/http.mjs');
  const { sanitizeText: vSanitize, getClientIp } = await import('../vercel/lib/security.js');
  const { geminiConfig } = await import('../vercel/lib/ai-router.js');

  assert.throws(
    () => assertSameOrigin(new Request('https://vercel-omega-gray-64.vercel.app/api/analyze', {
      method: 'POST',
      headers: {
        Origin: 'https://vercel-omega-gray-64.vercel.app',
        'Sec-Fetch-Site': 'cross-site',
      },
    })),
    (err) => err.status === 403,
  );

  const crossSiteRes = createMockRes();
  await guardEndpoint({
    method: 'POST',
    headers: {
      origin: 'https://vercel-omega-gray-64.vercel.app',
      host: 'vercel-omega-gray-64.vercel.app',
      'sec-fetch-site': 'cross-site',
      'content-type': 'application/json',
    },
    body: {},
  }, crossSiteRes, { rateScope: 'testsecfetch' });
  assert.equal(crossSiteRes.statusCode, 403);
  assert.equal(crossSiteRes.getHeader('cross-origin-resource-policy'), 'same-origin');

  const dirtyPrompt = 'pollo\u200B\u202E\uFEFF con arroz';
  assert.equal(vSanitize(dirtyPrompt, 100), 'pollo con arroz');
  assert.equal(nSanitize(dirtyPrompt, 100), 'pollo con arroz');

  assert.equal(
    getClientIp({ headers: { 'x-vercel-forwarded-for': '198.51.100.77', 'x-forwarded-for': '1.2.3.4' } }),
    '198.51.100.77',
  );

  const prevBase = process.env.GEMINI_BASE_URL;
  try {
    process.env.GEMINI_BASE_URL = 'http://169.254.169.254/latest/meta-data';
    assert.equal(geminiConfig().base, 'https://generativelanguage.googleapis.com');
  } finally {
    if (prevBase === undefined) delete process.env.GEMINI_BASE_URL;
    else process.env.GEMINI_BASE_URL = prevBase;
  }
});


test('Security hardening: ephemeral client token, same-site block, and sensitive error redaction', async () => {
  const { issueClientToken, verifyClientToken } = await import('../vercel/lib/security.js');
  const { redactSensitiveText } = await import('../vercel/lib/ai-prompts.js');

  const req = { headers: { 'user-agent': 'NutriScanTestUA/1.0' } };
  const token = issueClientToken(req);
  assert.equal(verifyClientToken(req, token), true);
  assert.equal(verifyClientToken({ headers: { 'user-agent': 'OtherBot/2.0' } }, token), false);
  assert.equal(verifyClientToken(req, `${token}x`), false);

  const sameSiteRes = createMockRes();
  await guardEndpoint({
    method: 'POST',
    headers: {
      origin: 'https://vercel-omega-gray-64.vercel.app',
      host: 'vercel-omega-gray-64.vercel.app',
      'sec-fetch-site': 'same-site',
      'content-type': 'application/json',
    },
    body: {},
  }, sameSiteRes, { rateScope: 'test_samesite' });
  assert.equal(sameSiteRes.statusCode, 403);

  assert.equal(redactSensitiveText('Error with AIzaSySecretKey1234567890', 'Safe fallback'), 'Safe fallback');
  assert.equal(redactSensitiveText('Error calling https://api.groq.com/v1', 'Safe fallback'), 'Safe fallback');
  assert.equal(redactSensitiveText('Gemini failed at line 42', 'Safe fallback'), 'Safe fallback');
  assert.equal(redactSensitiveText('Mensaje limpio para el usuario.', 'Safe fallback'), 'Mensaje limpio para el usuario.');
});
