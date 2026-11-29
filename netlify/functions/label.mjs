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
} from './lib/http.mjs';
import { checkDualRateLimit } from './lib/rate-limit.mjs';
import { analyzeLabelImage, normalizeLang } from './lib/gemini.mjs';
import { decodeImagePayload, validateImageBuffer } from './lib/image.mjs';

const MAX_BODY_BYTES = 1_572_864;
const MAX_IMAGE_BYTES = 1_100_000;
const ALLOWED_UPLOAD_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);
  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('label', ip, { burstLimit: 5, burstWindowMs: 60_000, dailyLimit: 40 });
    if (!limit.allowed) {
      return fail(429, 'rate_limited', `Demasiadas lecturas seguidas. Reintenta en ${limit.retryAfter} s.`, {
        ...corsHeadersFor(req),
        'Retry-After': String(limit.retryAfter),
      });
    }

    const body = await readJsonBody(req, MAX_BODY_BYTES);
    let decoded;
    try {
      decoded = decodeImagePayload(body?.image, body?.mimeType);
    } catch {
      throw new ApiError(400, 'invalid_image', 'Imagen de etiqueta no válida.');
    }

    if (!ALLOWED_UPLOAD_MIME.has(decoded.mimeType)) {
      throw new ApiError(415, 'unsupported_image_type', 'Formato no admitido. Usa JPEG, PNG o WEBP.');
    }

    const buffer = Buffer.from(decoded.base64, 'base64');
    if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
      throw new ApiError(413, 'image_too_large', 'La imagen supera el límite máximo permitido (1.5 MB).');
    }

    let detectedMime;
    try {
      detectedMime = validateImageBuffer(buffer, decoded.mimeType);
    } catch {
      throw new ApiError(415, 'unsupported_image', 'El archivo no corresponde a una imagen válida.');
    }
    if (!ALLOWED_UPLOAD_MIME.has(detectedMime)) {
      throw new ApiError(415, 'unsupported_image', 'Solo se admiten imágenes reales JPEG, PNG o WEBP.');
    }

    const lang = normalizeLang(body?.lang);

    const result = await analyzeLabelImage({
      imageBase64: decoded.base64,
      mimeType: detectedMime,
      lang,
    });

    return json(result, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo leer la etiqueta.', req);
  }
}

export const config = {
  path: '/api/label',
  method: ['POST'],
};
