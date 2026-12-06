import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  buildAuthUrl,
  generatePkce,
  getConfiguredProviders,
  signToken,
  verifyToken,
} from '../vercel/lib/oauth.js';
import authHandler from '../vercel/api/auth.js';

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    headers,
    body: '',
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
    end() { return this; },
  };
  return res;
}

test('OAuth HMAC tokens verify valid payloads and reject tampered or expired tokens', () => {
  const secret = 'test_secret_at_least_16_chars';
  const tok = signToken({ state: 'abc', exp: Date.now() + 60_000 }, secret);
  assert.equal(verifyToken(tok, secret)?.state, 'abc');

  const tampered = `${tok.slice(0, -2)}zz`;
  assert.equal(verifyToken(tampered, secret), null);

  const expired = signToken({ state: 'old', exp: Date.now() - 1000 }, secret);
  assert.equal(verifyToken(expired, secret), null);
});

test('PKCE generates valid S256 challenge matching verifier', () => {
  const { verifier, challenge } = generatePkce();
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
});

test('buildAuthUrl builds official Google, Apple and Facebook authorize URLs', () => {
  process.env.GOOGLE_CLIENT_ID = 'g-id';
  process.env.APPLE_CLIENT_ID = 'a-id';
  process.env.FACEBOOK_APP_ID = 'f-id';

  const gUrl = new URL(buildAuthUrl('google', 'https://app.example.com', 'st1', 'ch1'));
  assert.equal(gUrl.origin, 'https://accounts.google.com');
  assert.equal(gUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(gUrl.searchParams.get('state'), 'st1');

  const aUrl = new URL(buildAuthUrl('apple', 'https://app.example.com', 'st2', 'ch2'));
  assert.equal(aUrl.origin, 'https://appleid.apple.com');
  assert.equal(aUrl.searchParams.get('response_mode'), 'form_post');

  const fUrl = new URL(buildAuthUrl('facebook', 'https://app.example.com', 'st3', 'ch3'));
  assert.equal(fUrl.origin, 'https://www.facebook.com');
  assert.equal(fUrl.searchParams.get('state'), 'st3');

  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.APPLE_CLIENT_ID;
  delete process.env.FACEBOOK_APP_ID;
});

test('/api/auth reports provider readiness without leaking secrets and enforces SameOrigin on unlink', async () => {
  const reqProviders = {
    method: 'GET',
    url: '/api/auth?action=providers',
    headers: { host: 'vercel-omega-gray-64.vercel.app', 'x-forwarded-proto': 'https' },
  };
  const resProviders = createMockRes();
  await authHandler(reqProviders, resProviders);
  assert.equal(resProviders.statusCode, 200);
  assert.deepEqual(resProviders.body.providers, getConfiguredProviders());

  const reqUnlinkCross = {
    method: 'POST',
    url: '/api/auth?action=unlink',
    headers: {
      host: 'vercel-omega-gray-64.vercel.app',
      origin: 'https://evil.example.com',
      'content-type': 'application/json',
    },
    body: { provider: 'google' },
  };
  const resUnlinkCross = createMockRes();
  await authHandler(reqUnlinkCross, resUnlinkCross);
  assert.equal(resUnlinkCross.statusCode, 403);
});
