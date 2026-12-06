import crypto from 'node:crypto';
import {
  checkRate,
  getClientIp,
  guardEndpoint,
  setSecurityHeaders,
} from '../lib/security.js';
import {
  PROVIDERS,
  buildAuthUrl,
  exchangeOAuthCode,
  generatePkce,
  getConfiguredProviders,
  parseCookies,
  serializeCookie,
  signToken,
  verifyToken,
} from '../lib/oauth.js';

const TX_COOKIE = 'nutriscan_oauth_tx';
const SESSION_COOKIE = 'nutriscan_linked';

function getRequestOrigin(req) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return `${proto}://${host}`;
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https' || process.env.VERCEL_ENV === 'production';
}

function parseFormBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 32768) raw = raw.slice(0, 32768);
    });
    req.on('end', () => {
      try {
        resolve(Object.fromEntries(new URLSearchParams(raw)));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function redirect(res, location, cookies = []) {
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

export default async function handler(req, res) {
  setSecurityHeaders(req, res);

  const url = new URL(req.url || '/api/auth', getRequestOrigin(req));
  const action = String(url.searchParams.get('action') || 'session').toLowerCase();
  const provider = String(url.searchParams.get('provider') || '').toLowerCase();
  const ip = getClientIp(req);
  const secure = isHttpsRequest(req);
  const origin = getRequestOrigin(req);

  const rate = checkRate(`auth:${ip}:b`, { limit: 25, windowMs: 60_000 });
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfter));
    return res.status(429).json({ error: 'rate_limited' });
  }

  if (req.method === 'GET' && action === 'providers') {
    return res.status(200).json({ providers: getConfiguredProviders() });
  }

  if (req.method === 'GET' && action === 'session') {
    const cookies = parseCookies(req.headers.cookie);
    const session = verifyToken(cookies[SESSION_COOKIE]);
    const linked = session?.linked && typeof session.linked === 'object' ? session.linked : {};
    return res.status(200).json({
      linked,
      providers: getConfiguredProviders(),
    });
  }

  if (req.method === 'GET' && action === 'login') {
    if (!PROVIDERS.includes(provider)) {
      return redirect(res, `${origin}/#settings?auth_error=unsupported_provider`);
    }
    const configured = getConfiguredProviders();
    if (!configured[provider]) {
      return redirect(res, `${origin}/#settings?auth_error=not_configured&provider=${encodeURIComponent(provider)}`);
    }

    const state = crypto.randomBytes(24).toString('base64url');
    const { verifier, challenge } = generatePkce();
    const txToken = signToken({
      state,
      provider,
      verifier,
      exp: Date.now() + 10 * 60 * 1000,
    });

    const txCookie = serializeCookie(TX_COOKIE, txToken, {
      path: '/api/auth',
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      maxAge: 600,
    });

    const authUrl = buildAuthUrl(provider, origin, state, challenge);
    return redirect(res, authUrl, [txCookie]);
  }

  if ((req.method === 'GET' || req.method === 'POST') && action === 'callback') {
    if (!PROVIDERS.includes(provider)) {
      return redirect(res, `${origin}/#settings?auth_error=unsupported_provider`);
    }

    const form = req.method === 'POST' ? await parseFormBody(req) : {};
    const code = String(form.code || url.searchParams.get('code') || '');
    const state = String(form.state || url.searchParams.get('state') || '');
    const oauthErr = String(form.error || url.searchParams.get('error') || '');
    const appleUser = String(form.user || '');

    const clearTx = serializeCookie(TX_COOKIE, '', {
      path: '/api/auth',
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      maxAge: 0,
    });

    if (oauthErr || !code || !state) {
      return redirect(res, `${origin}/#settings?auth_error=oauth_cancelled&provider=${encodeURIComponent(provider)}`, [clearTx]);
    }

    const cookies = parseCookies(req.headers.cookie);
    const tx = verifyToken(cookies[TX_COOKIE]);
    if (!tx || tx.provider !== provider || typeof tx.state !== 'string') {
      return redirect(res, `${origin}/#settings?auth_error=invalid_state&provider=${encodeURIComponent(provider)}`, [clearTx]);
    }

    const a = Buffer.from(state);
    const b = Buffer.from(tx.state);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return redirect(res, `${origin}/#settings?auth_error=invalid_state&provider=${encodeURIComponent(provider)}`, [clearTx]);
    }

    try {
      const account = await exchangeOAuthCode(provider, code, origin, tx.verifier || '', appleUser);
      const existing = verifyToken(cookies[SESSION_COOKIE]);
      const linked = existing?.linked && typeof existing.linked === 'object' ? { ...existing.linked } : {};
      linked[provider] = account;

      const nextSession = signToken({
        linked,
        exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
      });
      const sessionCookie = serializeCookie(SESSION_COOKIE, nextSession, {
        path: '/',
        httpOnly: true,
        sameSite: 'Lax',
        secure,
        maxAge: 30 * 24 * 60 * 60,
      });

      return redirect(res, `${origin}/#settings?linked=${encodeURIComponent(provider)}`, [clearTx, sessionCookie]);
    } catch {
      return redirect(res, `${origin}/#settings?auth_error=exchange_failed&provider=${encodeURIComponent(provider)}`, [clearTx]);
    }
  }

  if (req.method === 'POST' && action === 'unlink') {
    const guarded = await guardEndpoint(req, res, {
      method: 'POST',
      rateScope: 'auth-unlink',
      burstLimit: 15,
      dailyLimit: 100,
      requireBody: true,
      requireOrigin: true,
    });
    if (!guarded) return;
    const target = String(guarded.body?.provider || '').toLowerCase();
    if (!PROVIDERS.includes(target)) {
      return res.status(400).json({ error: 'unsupported_provider' });
    }

    const cookies = parseCookies(req.headers.cookie);
    const existing = verifyToken(cookies[SESSION_COOKIE]);
    const linked = existing?.linked && typeof existing.linked === 'object' ? { ...existing.linked } : {};
    delete linked[target];

    const nextSession = signToken({
      linked,
      exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, nextSession, {
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
      secure,
      maxAge: 30 * 24 * 60 * 60,
    }));
    return res.status(200).json({ ok: true, linked });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'method_not_allowed' });
}
