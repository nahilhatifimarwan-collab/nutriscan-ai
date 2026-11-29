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
import { analyzeImage, getLangMeta, normalizeLang, sumTotals } from './lib/gemini.mjs';
import { decodeImagePayload, validateImageBuffer } from './lib/image.mjs';

export { sumTotals };

const MAX_BODY_BYTES = 1_572_864;
const MAX_IMAGE_BYTES = 1_100_000;
const MAX_NOTE_LENGTH = 300;
const ALLOWED_UPLOAD_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

function intEnv(name, fallback) {
  const value = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const RATE_LIMIT = intEnv('ANALYZE_RATE_LIMIT', 5);
const RATE_WINDOW_MS = intEnv('ANALYZE_RATE_WINDOW_MS', 60 * 1000);
const DAILY_LIMIT = intEnv('ANALYZE_DAILY_LIMIT', 40);

export default async function handler(req) {
  if (req.method !== 'POST') return methodNotAllowed(['POST']);

  try {
    assertSameOrigin(req);

    const ip = getClientIp(req);
    const limit = checkDualRateLimit('analyze', ip, {
      burstLimit: RATE_LIMIT,
      burstWindowMs: RATE_WINDOW_MS,
      dailyLimit: DAILY_LIMIT,
    });
    if (!limit.allowed) {
      return fail(
        429,
        'rate_limited',
        `Demasiados análisis seguidos. Vuelve a intentarlo en ${limit.retryAfter} segundos.`,
        { ...corsHeadersFor(req), 'Retry-After': String(limit.retryAfter) },
      );
    }

    const body = await readJsonBody(req, MAX_BODY_BYTES);
    let decoded;
    try {
      decoded = decodeImagePayload(body?.image, body?.mimeType);
    } catch (error) {
      if (error.message === 'missing_image') {
        throw new ApiError(400, 'missing_image', 'Falta la fotografía que se quiere analizar.');
      }
      throw new ApiError(400, 'invalid_image', 'La imagen enviada no es válida. Vuelve a seleccionarla.');
    }

    if (!ALLOWED_UPLOAD_MIME.has(decoded.mimeType)) {
      throw new ApiError(
        415,
        'unsupported_image_type',
        'Formato de imagen no admitido. Usa JPEG, PNG o WEBP.',
      );
    }

    const buffer = Buffer.from(decoded.base64, 'base64');
    if (!buffer.length) {
      throw new ApiError(400, 'invalid_image', 'La imagen enviada está vacía.');
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new ApiError(
        413,
        'image_too_large',
        'La foto supera el límite permitido (1.5 MB). Elige una imagen más ligera.',
      );
    }

    let detectedMime;
    try {
      detectedMime = validateImageBuffer(buffer, decoded.mimeType);
    } catch {
      throw new ApiError(415, 'unsupported_image', 'El archivo no parece ser una imagen válida.');
    }
    if (!ALLOWED_UPLOAD_MIME.has(detectedMime)) {
      throw new ApiError(415, 'unsupported_image', 'Solo se admiten fotografías reales en formato JPEG, PNG o WEBP.');
    }

    const note = sanitizeText(body?.note, MAX_NOTE_LENGTH);
    const lang = normalizeLang(body?.lang);
    const langMeta = getLangMeta(lang);

    const { analysis } = await analyzeImage({
      imageBase64: decoded.base64,
      mimeType: detectedMime,
      note,
      lang,
    });

    const items = analysis.items;
    const totals = sumTotals(items);
    const matched = items.filter((item) => item.nutritionStatus === 'matched').length;

    return json({
      meal: {
        name: analysis.mealName,
        mealType: analysis.mealType,
        confidence: analysis.confidence,
        summary: analysis.summary,
        note,
        items,
        totals,
      },
      meta: {
        nutritionProvider: langMeta.providerLabel,
        matchedItems: matched,
        totalItems: items.length,
        imageMime: detectedMime,
        analyzedAt: new Date().toISOString(),
        disclaimer: langMeta.analyzeDisclaimer,
      },
    }, 200, corsHeadersFor(req));
  } catch (error) {
    return handleError(error, 'No se pudo analizar la fotografía. Inténtalo de nuevo.', req);
  }
}

export const config = {
  path: '/api/analyze',
  method: ['POST'],
};
