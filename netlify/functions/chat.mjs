import {
  ApiError,
  assertSameOrigin,
  corsHeadersFor,
  fail,
  getClientIp,
  handleError,
  json,
  methodNotAllowed,
  readJsonBody,
  sanitizeText,
} from './lib/http.mjs';
import { checkDualRateLimit } from './lib/rate-limit.mjs';
import { analyzeChatMessage, normalizeLang } from './lib/gemini.mjs';

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);

  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('chat', ip, { burstLimit: 5, burstWindowMs: 60_000, dailyLimit: 40 });
    if (!limit.allowed) {
      return fail(429, 'rate_limited', `Demasiados mensajes seguidos. Reintenta en ${limit.retryAfter} s.`, {
        ...corsHeadersFor(req),
        'Retry-After': String(limit.retryAfter),
      });
    }

    const body = await readJsonBody(req, 16_384);
    const message = sanitizeText(body?.message, 600);
    if (!message) throw new ApiError(400, 'empty_message', 'Mensaje vacío.');
    const context = sanitizeText(body?.context, 1600);
    const lang = normalizeLang(body?.lang);

    const reply = await analyzeChatMessage({ message, context, lang });
    return json({ reply }, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo procesar el chat.', req);
  }
}

export const config = {
  path: '/api/chat',
  method: ['POST'],
};
