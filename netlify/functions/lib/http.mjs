const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Permitted-Cross-Domain-Policies': 'none',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  Pragma: 'no-cache',
  Vary: 'Origin',
};

const PROD_ORIGINS = [
  'https://vercel-omega-gray-64.vercel.app',
  ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',') : []),
  ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : []),
  ...(process.env.URL ? [process.env.URL] : []),
  ...(process.env.DEPLOY_PRIME_URL ? [process.env.DEPLOY_PRIME_URL] : []),
  ...(process.env.VERCEL_URL ? [`https://${process.env.VERCEL_URL}`] : []),
]
  .map((o) => String(o || '').trim().replace(/\/$/, ''))
  .filter(Boolean);

const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isProductionEnv() {
  return process.env.VERCEL_ENV === 'production'
    || process.env.CONTEXT === 'production'
    || process.env.NODE_ENV === 'production';
}

function parseOrigin(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return '';
  }
}

export function isOriginAllowed(req, candidateOrigin) {
  const origin = parseOrigin(candidateOrigin);
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  const prod = isProductionEnv();
  const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (isLocal) {
    if (prod) return false;
    const reqHost = (req?.headers?.get?.('host') || '').toLowerCase().split(':')[0];
    return !reqHost || reqHost === 'localhost' || reqHost === '127.0.0.1';
  }

  if (parsed.protocol !== 'https:') return false;
  const reqHost = (req?.headers?.get?.('host') || '').toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) return true;
  if (PROD_ORIGINS.some((allowed) => allowed.toLowerCase() === origin)) return true;

  try {
    const urlHost = new URL(req.url).host.toLowerCase();
    if (urlHost && parsed.host.toLowerCase() === urlHost) return true;
  } catch { /* ignore */ }
  return false;
}

export function corsHeadersFor(req) {
  const origin = parseOrigin(req?.headers?.get?.('origin'));
  if (!origin || !isOriginAllowed(req, origin)) {
    return { Vary: 'Origin' };
  }
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
  };
}

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function fail(status, code, message, extraHeaders = {}) {
  return json({ error: { code, message } }, status, extraHeaders);
}

export function methodNotAllowed(allowed = ['POST']) {
  return fail(405, 'method_not_allowed', 'Método no permitido.', {
    Allow: allowed.join(', '),
  });
}

export function getClientIp(req) {
  const forwarded = req.headers.get('x-nf-client-connection-ip')
    || req.headers.get('x-real-ip')
    || req.headers.get('x-forwarded-for')
    || '';
  const ip = forwarded.split(',')[0].trim();
  return ip || 'unknown';
}

export function assertSameOrigin(req, { requireOrigin = req?.method !== 'GET' } = {}) {
  const secFetchSite = String(req?.headers?.get?.('sec-fetch-site') || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') {
    throw new ApiError(403, 'bad_origin', 'Origen de la petición no permitido.');
  }

  const rawOrigin = req.headers.get('origin');
  const rawReferer = req.headers.get('referer');

  if (!rawOrigin && !rawReferer) {
    if (requireOrigin && isProductionEnv()) {
      throw new ApiError(403, 'bad_origin', 'Origen de la petición no permitido.');
    }
    return;
  }

  if (rawOrigin) {
    if (!isOriginAllowed(req, rawOrigin)) {
      throw new ApiError(403, 'bad_origin', 'Origen de la petición no permitido.');
    }
    return;
  }

  if (rawReferer && !isOriginAllowed(req, rawReferer)) {
    throw new ApiError(403, 'bad_origin', 'Referrer de la petición no permitido.');
  }
}

export async function readJsonBody(req, maxBytes) {
  const contentType = (req.headers.get('content-type') || '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new ApiError(415, 'unsupported_media_type', 'El cuerpo debe enviarse como application/json.');
  }
  const declared = Number(req.headers.get('content-length') || 0);
  if (declared && declared > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'La petición es demasiado grande.');
  }
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'La petición es demasiado grande.');
  }
  if (!text.trim()) {
    throw new ApiError(400, 'empty_body', 'La petición está vacía.');
  }
  try {
    return JSON.parse(text, (key, value) => (DANGEROUS_JSON_KEYS.has(key) ? undefined : value));
  } catch {
    throw new ApiError(400, 'invalid_json', 'El cuerpo de la petición no es JSON válido.');
  }
}

export function handleError(error, fallbackMessage, req = null) {
  const cors = req ? corsHeadersFor(req) : {};
  if (error instanceof ApiError) {
    return fail(error.status, error.code, error.message, { ...cors, ...(error.details || {}) });
  }
  console.error('[nutriscan] internal error:', error?.name || 'Error');
  return fail(500, 'internal_error', fallbackMessage || 'Ha ocurrido un error inesperado. Inténtalo de nuevo.', cors);
}

export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
