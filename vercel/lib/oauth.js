import crypto from 'node:crypto';

export const PROVIDERS = ['google', 'apple', 'facebook'];

let fallbackSecret = '';

export function getSessionSecret() {
  const env = String(process.env.AUTH_SESSION_SECRET || '').trim();
  if (env.length >= 16) return env;
  if (!fallbackSecret) {
    fallbackSecret = crypto.randomBytes(32).toString('hex');
  }
  return fallbackSecret;
}

export function getConfiguredProviders() {
  return {
    google: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    apple: Boolean(
      process.env.APPLE_CLIENT_ID
      && process.env.APPLE_TEAM_ID
      && process.env.APPLE_KEY_ID
      && process.env.APPLE_PRIVATE_KEY,
    ),
    facebook: Boolean(process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET),
  };
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signToken(payload, secret = getSessionSecret()) {
  const data = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token, secret = getSessionSecret()) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.exp && Date.now() > Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function generatePkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function parseCookies(cookieHeader) {
  const out = Object.create(null);
  const raw = String(cookieHeader || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function serializeCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  parts.push(`Path=${opts.path || '/'}`);
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${opts.sameSite || 'Lax'}`);
  if (opts.secure) parts.push('Secure');
  if (typeof opts.maxAge === 'number') parts.push(`Max-Age=${Math.max(0, Math.floor(opts.maxAge))}`);
  return parts.join('; ');
}

function createAppleClientSecret() {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({
    alg: 'ES256',
    kid: process.env.APPLE_KEY_ID,
    typ: 'JWT',
  }));
  const payload = b64url(JSON.stringify({
    iss: process.env.APPLE_TEAM_ID,
    iat: now,
    exp: now + 300,
    aud: 'https://appleid.apple.com',
    sub: process.env.APPLE_CLIENT_ID,
  }));
  const unsigned = `${header}.${payload}`;
  const key = String(process.env.APPLE_PRIVATE_KEY || '').replace(/\\n/g, '\n');
  const sig = crypto.createSign('SHA256').update(unsigned).sign({
    key,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `${unsigned}.${sig}`;
}

export function buildAuthUrl(provider, origin, state, codeChallenge) {
  const redirectUri = `${origin}/api/auth?action=callback&provider=${encodeURIComponent(provider)}`;
  if (provider === 'google') {
    const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    u.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'openid email profile');
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    u.searchParams.set('prompt', 'select_account');
    return u.toString();
  }
  if (provider === 'apple') {
    const u = new URL('https://appleid.apple.com/auth/authorize');
    u.searchParams.set('client_id', process.env.APPLE_CLIENT_ID);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('response_mode', 'form_post');
    u.searchParams.set('scope', 'name email');
    u.searchParams.set('state', state);
    return u.toString();
  }
  if (provider === 'facebook') {
    const u = new URL('https://www.facebook.com/v20.0/dialog/oauth');
    u.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('scope', 'email,public_profile');
    u.searchParams.set('state', state);
    return u.toString();
  }
  throw new Error('unsupported_provider');
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export async function exchangeOAuthCode(provider, code, origin, codeVerifier, appleUserRaw = '') {
  const redirectUri = `${origin}/api/auth?action=callback&provider=${encodeURIComponent(provider)}`;

  if (provider === 'google') {
    const body = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    const tokRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!tokRes.ok) throw new Error('google_token_exchange_failed');
    const tok = await tokRes.json();
    const userRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    if (!userRes.ok) throw new Error('google_userinfo_failed');
    const u = await userRes.json();
    return {
      provider: 'google',
      sub: String(u.sub || ''),
      name: String(u.name || u.email || 'Google').slice(0, 80),
      email: String(u.email || '').slice(0, 120),
      linkedAt: new Date().toISOString(),
    };
  }

  if (provider === 'apple') {
    const body = new URLSearchParams({
      client_id: process.env.APPLE_CLIENT_ID,
      client_secret: createAppleClientSecret(),
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    const tokRes = await fetch('https://appleid.apple.com/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!tokRes.ok) throw new Error('apple_token_exchange_failed');
    const tok = await tokRes.json();
    const claims = decodeJwtPayload(tok.id_token);
    if (!claims || claims.aud !== process.env.APPLE_CLIENT_ID || claims.iss !== 'https://appleid.apple.com') {
      throw new Error('apple_id_token_invalid');
    }
    let fullName = '';
    if (appleUserRaw) {
      try {
        const parsedUser = JSON.parse(appleUserRaw);
        const fn = parsedUser?.name?.firstName || '';
        const ln = parsedUser?.name?.lastName || '';
        fullName = `${fn} ${ln}`.trim();
      } catch { /* ignore */ }
    }
    return {
      provider: 'apple',
      sub: String(claims.sub || ''),
      name: String(fullName || claims.email || 'Apple ID').slice(0, 80),
      email: String(claims.email || '').slice(0, 120),
      linkedAt: new Date().toISOString(),
    };
  }

  if (provider === 'facebook') {
    const tokUrl = new URL('https://graph.facebook.com/v20.0/oauth/access_token');
    tokUrl.searchParams.set('client_id', process.env.FACEBOOK_APP_ID);
    tokUrl.searchParams.set('client_secret', process.env.FACEBOOK_APP_SECRET);
    tokUrl.searchParams.set('redirect_uri', redirectUri);
    tokUrl.searchParams.set('code', code);
    const tokRes = await fetch(tokUrl.toString());
    if (!tokRes.ok) throw new Error('facebook_token_exchange_failed');
    const tok = await tokRes.json();

    const meUrl = new URL('https://graph.facebook.com/v20.0/me');
    meUrl.searchParams.set('fields', 'id,name,email');
    meUrl.searchParams.set('access_token', tok.access_token);
    const meRes = await fetch(meUrl.toString());
    if (!meRes.ok) throw new Error('facebook_userinfo_failed');
    const u = await meRes.json();
    return {
      provider: 'facebook',
      sub: String(u.id || ''),
      name: String(u.name || u.email || 'Facebook').slice(0, 80),
      email: String(u.email || '').slice(0, 120),
      linkedAt: new Date().toISOString(),
    };
  }

  throw new Error('unsupported_provider');
}
