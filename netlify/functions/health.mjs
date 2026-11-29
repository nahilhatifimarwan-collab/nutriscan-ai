import {
  assertSameOrigin,
  corsHeadersFor,
  fail,
  getClientIp,
  handleError,
  json,
  methodNotAllowed,
} from './lib/http.mjs';
import { checkDualRateLimit } from './lib/rate-limit.mjs';

export default async function handler(req) {
  if (req.method !== 'GET') return methodNotAllowed(['GET']);
  try {
    assertSameOrigin(req);
    const limit = checkDualRateLimit('health', getClientIp(req), {
      burstLimit: 15,
      burstWindowMs: 60_000,
      dailyLimit: 240,
    });
    if (!limit.allowed) {
      return fail(429, 'rate_limited', `Demasiadas consultas seguidas. Reintenta en ${limit.retryAfter} s.`, {
        ...corsHeadersFor(req),
        'Retry-After': String(limit.retryAfter),
      });
    }
    return json({ ok: true }, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'El estado del servicio no está disponible.', req);
  }
}

export const config = {
  path: '/api/health',
  method: ['GET'],
};
