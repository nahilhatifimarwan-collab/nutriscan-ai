import crypto from 'node:crypto';
import {
  normalizeAnalysis,
  normalizeCoachPlan,
  normalizePer100Panel,
  parseAnalysisText,
  parseCoachRequest,
  parseNutritionRequest,
  scalePer100Panel,
  sumTotals,
} from './nutrition-schemas.js';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const buckets = new Map();
const MAX_BUCKETS = 5000;
let ephemeralGuardSecret = '';

function getGuardSecret() {
  const env = String(
    process.env.API_GUARD_SECRET
    || process.env.GEMINI_API_KEY
    || process.env.GROQ_API_KEY
    || '',
  ).trim();
  if (env.length >= 12) return env;
  if (!ephemeralGuardSecret) ephemeralGuardSecret = crypto.randomBytes(32).toString('hex');
  return ephemeralGuardSecret;
}

function uaHash(req) {
  const ua = String(req?.headers?.['user-agent'] || '').slice(0, 200);
  return crypto.createHash('sha256').update(ua).digest('base64url').slice(0, 16);
}

export function issueClientToken(req, ttlMs = 30 * 60 * 1000) {
  const payload = Buffer.from(JSON.stringify({
    exp: Date.now() + ttlMs,
    ua: uaHash(req),
    n: crypto.randomBytes(8).toString('base64url'),
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', getGuardSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyClientToken(req, tokenOverride = '') {
  const raw = String(tokenOverride || req?.headers?.['x-nutriscan-token'] || '').trim();
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;
  const expected = crypto.createHmac('sha256', getGuardSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return false;
    if (!parsed.exp || Date.now() > Number(parsed.exp)) return false;
    if (parsed.ua && parsed.ua !== uaHash(req)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isProdEnv() {
  return process.env.VERCEL_ENV === 'production' || process.env.NODE_ENV === 'production';
}

function normalizeHostEnv(raw) {
  const clean = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/$/, '');
  return clean ? `https://${clean}` : '';
}

function allowedOriginsList() {
  const list = [
    'https://vercel-omega-gray-64.vercel.app',
    'https://vercel-marwan-e38f.vercel.app',
    ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',') : []),
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : []),
    ...(process.env.VERCEL_PROJECT_PRODUCTION_URL ? [normalizeHostEnv(process.env.VERCEL_PROJECT_PRODUCTION_URL)] : []),
    ...(process.env.VERCEL_BRANCH_URL ? [normalizeHostEnv(process.env.VERCEL_BRANCH_URL)] : []),
    ...(process.env.VERCEL_URL ? [normalizeHostEnv(process.env.VERCEL_URL)] : []),
  ];
  return list.map((s) => String(s || '').trim().replace(/\/$/, '').toLowerCase()).filter(Boolean);
}

function parseOrigin(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return '';
  }
}

export function isOriginAllowed(req, candidate) {
  const origin = parseOrigin(candidate);
  if (!origin) return false;
  let u;
  try { u = new URL(origin); } catch { return false; }

  const prod = isProdEnv();
  const rawHost = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim().toLowerCase();
  const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (isLocal) {
    if (prod) return false;
    const reqHost = rawHost.split(':')[0];
    return !reqHost || reqHost === 'localhost' || reqHost === '127.0.0.1';
  }

  if (u.protocol !== 'https:') return false;
  if (rawHost && u.host.toLowerCase() === rawHost) return true;
  return allowedOriginsList().includes(origin);
}

export function setSecurityHeaders(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Origin');
  const origin = parseOrigin(req?.headers?.origin);
  if (origin && isOriginAllowed(req, origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
}

export function getClientIp(req) {
  const raw = req?.headers?.['x-vercel-forwarded-for']
    || req?.headers?.['x-real-ip']
    || req?.headers?.['x-forwarded-for']
    || req?.socket?.remoteAddress
    || '';
  return String(raw).split(',')[0].trim() || 'unknown';
}

export function checkRate(key, { limit, windowMs }) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    bucket = { count: 0, startedAt: now };
    buckets.set(key, bucket);
    if (buckets.size > MAX_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
  }
  bucket.count += 1;
  return {
    allowed: bucket.count <= limit,
    retryAfter: Math.max(1, Math.ceil((bucket.startedAt + windowMs - now) / 1000)),
  };
}

export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

export function promptSafe(value, maxLength) {
  return sanitizeText(value, maxLength).replace(/[<>`]/g, '');
}

export function stripDangerousKeys(value, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => stripDangerousKeys(v, depth + 1));
  const out = {};
  for (const k of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    out[k] = stripDangerousKeys(value[k], depth + 1);
  }
  return out;
}

async function readBodySafe(req, maxBytes) {
  const declared = Number(req?.headers?.['content-length'] || 0);
  if (declared && declared > maxBytes) {
    const err = new Error('Payload too large');
    err.status = 413;
    err.code = 'payload_too_large';
    throw err;
  }
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        const err = new Error('Payload too large');
        err.status = 413;
        err.code = 'payload_too_large';
        throw err;
      }
      return stripDangerousKeys(JSON.parse(req.body, (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v)));
    }
    const serialized = JSON.stringify(req.body);
    if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      err.code = 'payload_too_large';
      throw err;
    }
    return stripDangerousKeys(req.body);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.status = 413;
      err.code = 'payload_too_large';
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) {
    const err = new Error('Empty body');
    err.status = 400;
    err.code = 'empty_body';
    throw err;
  }
  return stripDangerousKeys(JSON.parse(text, (k, v) => (DANGEROUS_KEYS.has(k) ? undefined : v)));
}

export async function guardEndpoint(req, res, {
  method = 'POST',
  maxBytes = 32_768,
  rateScope = 'api',
  burstLimit = 5,
  dailyLimit = 40,
  requireBody = true,
  requireOrigin = method !== 'GET',
} = {}) {
  setSecurityHeaders(req, res);

  if (req.method === 'OPTIONS') {
    const origin = parseOrigin(req?.headers?.origin);
    if (!origin || !isOriginAllowed(req, origin)) {
      res.status(403).json({ error: { code: 'forbidden_origin', message: 'Origen no permitido.' } });
      return null;
    }
    res.setHeader('Access-Control-Allow-Methods', method);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
    return null;
  }

  if (req.method !== method) {
    res.setHeader('Allow', method);
    res.status(405).json({ error: { code: 'method_not_allowed', message: 'Método no permitido.' } });
    return null;
  }

  const secFetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    res.status(403).json({ error: { code: 'forbidden_origin', message: 'Origen de la petición no permitido.' } });
    return null;
  }

  const origin = req?.headers?.origin;
  const referer = req?.headers?.referer;
  if (!origin && !referer) {
    if (requireOrigin && isProdEnv()) {
      res.status(403).json({ error: { code: 'forbidden_origin', message: 'Origen de la petición no permitido.' } });
      return null;
    }
  } else if (origin ? !isOriginAllowed(req, origin) : !isOriginAllowed(req, referer)) {
    res.status(403).json({ error: { code: 'forbidden_origin', message: 'Origen de la petición no permitido.' } });
    return null;
  }

  const ip = getClientIp(req);
  const globalBurst = checkRate(`global:${rateScope}:b`, { limit: Math.max(burstLimit * 20, 120), windowMs: 60_000 });
  if (!globalBurst.allowed) {
    res.setHeader('Retry-After', String(globalBurst.retryAfter));
    res.status(429).json({
      error: {
        code: 'rate_limited',
        message: `Has alcanzado el límite de consultas por minuto. Reintenta en ${globalBurst.retryAfter} segundos.`,
      },
    });
    return null;
  }
  const burst = checkRate(`${rateScope}:b:${ip}`, { limit: burstLimit, windowMs: 60_000 });
  if (!burst.allowed) {
    res.setHeader('Retry-After', String(burst.retryAfter));
    res.status(429).json({
      error: {
        code: 'rate_limited',
        message: `Has alcanzado el límite de consultas por minuto. Reintenta en ${burst.retryAfter} segundos.`,
      },
    });
    return null;
  }
  const daily = checkRate(`${rateScope}:d:${ip}`, { limit: dailyLimit, windowMs: 86_400_000 });
  if (!daily.allowed) {
    res.setHeader('Retry-After', String(daily.retryAfter));
    res.status(429).json({
      error: {
        code: 'daily_quota_exceeded',
        message: 'Has alcanzado el límite diario de solicitudes.',
      },
    });
    return null;
  }

  if (method === 'POST' && isProdEnv() && !verifyClientToken(req)) {
    res.status(403).json({ error: { code: 'invalid_client_token', message: 'Sesión de seguridad caducada. Recarga la página.' } });
    return null;
  }

  if (!requireBody) return { ip };

  const ctype = String(req?.headers?.['content-type'] || '').toLowerCase();
  if (!ctype.includes('application/json')) {
    res.status(415).json({ error: { code: 'unsupported_media_type', message: 'Envía los datos en formato application/json.' } });
    return null;
  }

  try {
    const body = await readBodySafe(req, maxBytes);
    if (!body || typeof body !== 'object') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'Petición JSON no válida.' } });
      return null;
    }
    return { ip, body };
  } catch (err) {
    if (err.status === 413) {
      res.status(413).json({ error: { code: 'payload_too_large', message: 'La petición supera el tamaño máximo permitido.' } });
      return null;
    }
    if (err.code === 'empty_body') {
      res.status(400).json({ error: { code: 'empty_body', message: 'La petición está vacía.' } });
      return null;
    }
    res.status(400).json({ error: { code: 'invalid_json', message: 'El cuerpo de la petición no es JSON válido.' } });
    return null;
  }
}

export function detectMagicMime(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) return 'image/png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export function decodeAndValidateUploadImage(rawImage, declaredMime = '') {
  if (typeof rawImage !== 'string' || !rawImage.trim()) {
    return { ok: false, status: 400, code: 'missing_image', message: 'Falta la imagen.' };
  }
  let base64 = rawImage.trim();
  let mimeType = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (mimeType === 'image/jpg') mimeType = 'image/jpeg';

  const m = base64.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  if (m) {
    mimeType = m[1].trim().toLowerCase();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    base64 = m[2];
  }

  if (mimeType && !ALLOWED_IMAGE_MIMES.has(mimeType)) {
    return { ok: false, status: 415, code: 'unsupported_image_type', message: 'Solo se admiten imágenes JPEG, PNG o WEBP.' };
  }

  base64 = base64.replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    return { ok: false, status: 400, code: 'invalid_image', message: 'Imagen base64 no válida.' };
  }
  if (base64.length > 1_550_000) {
    return { ok: false, status: 413, code: 'image_too_large', message: 'La imagen supera el límite permitido (1.5 MB).' };
  }

  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length) {
    return { ok: false, status: 400, code: 'invalid_image', message: 'La imagen está vacía.' };
  }
  if (buffer.length > 1_100_000) {
    return { ok: false, status: 413, code: 'image_too_large', message: 'La imagen supera el límite permitido (1.5 MB).' };
  }
  const realMime = detectMagicMime(buffer);
  if (!realMime || !ALLOWED_IMAGE_MIMES.has(realMime)) {
    return { ok: false, status: 415, code: 'unsupported_image', message: 'El contenido del archivo no corresponde a una imagen JPEG, PNG o WEBP real.' };
  }
  return { ok: true, base64, mimeType: realMime };
}

export function clampNum(value, min, max, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.min(max, Math.max(min, n));
  if (digits === 0) return Math.round(clamped);
  const f = 10 ** digits;
  return Math.round(clamped * f) / f;
}

export function resetVercelRateLimits() {
  buckets.clear();
}

export {
  normalizeAnalysis,
  normalizeCoachPlan,
  normalizePer100Panel,
  parseAnalysisText,
  parseCoachRequest,
  parseNutritionRequest,
  scalePer100Panel,
  sumTotals,
};
