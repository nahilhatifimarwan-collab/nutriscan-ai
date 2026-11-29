import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readJsonBody,
  assertSameOrigin,
  sanitizeText,
  ApiError,
  methodNotAllowed,
} from '../netlify/functions/lib/http.mjs';

function jsonRequest(url, body, extraHeaders = {}) {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('readJsonBody parses valid JSON', async () => {
  const body = await readJsonBody(jsonRequest('https://app.example/api/analyze', { hello: 'world' }), 1024);
  assert.deepEqual(body, { hello: 'world' });
});

test('readJsonBody rejects the wrong content type', async () => {
  const request = new Request('https://app.example/api/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'hola',
  });
  await assert.rejects(readJsonBody(request, 1024), (error) => error.status === 415);
});

test('readJsonBody rejects oversized and invalid payloads', async () => {
  await assert.rejects(
    readJsonBody(jsonRequest('https://app.example/api/analyze', 'x'.repeat(200)), 50),
    (error) => error.status === 413,
  );
  await assert.rejects(
    readJsonBody(jsonRequest('https://app.example/api/analyze', '{invalid'), 1024),
    (error) => error.status === 400 && error.code === 'invalid_json',
  );
  await assert.rejects(
    readJsonBody(jsonRequest('https://app.example/api/analyze', ''), 1024),
    (error) => error.status === 400,
  );
});

test('assertSameOrigin accepts missing origin and same host', () => {
  assert.doesNotThrow(() => assertSameOrigin(new Request('https://app.example/api/analyze', {
    method: 'POST',
  })));
  assert.doesNotThrow(() => assertSameOrigin(new Request('https://app.example/api/analyze', {
    method: 'POST',
    headers: { Origin: 'https://app.example' },
  })));
});

test('assertSameOrigin blocks cross-site requests', () => {
  assert.throws(
    () => assertSameOrigin(new Request('https://app.example/api/analyze', {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    })),
    (error) => error instanceof ApiError && error.status === 403,
  );
});

test('sanitizeText strips control characters and truncates', () => {
  assert.equal(sanitizeText('  hola\u0000   mundo  ', 20), 'hola mundo');
  assert.equal(sanitizeText('abcdef', 3), 'abc');
  assert.equal(sanitizeText(null, 3), '');
});

test('methodNotAllowed returns 405 with Allow header', async () => {
  const response = methodNotAllowed(['POST']);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'POST');
  const payload = await response.json();
  assert.equal(payload.error.code, 'method_not_allowed');
});
