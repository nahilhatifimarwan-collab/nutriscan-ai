/**
 * Local development server for NutriScan AI.
 *
 *   npm run dev        → real backend functions (needs GEMINI_API_KEY / GROQ_API_KEY)
 *   npm run dev:mock   → mock AI analysis for offline UI development
 *
 * This is a development convenience only; production runs on Vercel/Netlify Functions.
 */

import http from 'node:http';
import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import analyzeHandler, { sumTotals } from '../netlify/functions/analyze.mjs';
import nutritionHandler from '../netlify/functions/nutrition.mjs';
import healthHandler from '../netlify/functions/health.mjs';
import coachHandler from '../netlify/functions/coach.mjs';
import chatHandler from '../netlify/functions/chat.mjs';
import barcodeHandler from '../netlify/functions/barcode.mjs';
import labelHandler from '../netlify/functions/label.mjs';
import { normalizeAnalysis, getLangMeta, normalizeLang } from '../netlify/functions/lib/gemini.mjs';
import {
  ApiError,
  assertSameOrigin,
  corsHeadersFor,
  fail,
  handleError,
  json,
  methodNotAllowed,
  readJsonBody,
} from '../netlify/functions/lib/http.mjs';
import { decodeImagePayload, validateImageBuffer } from '../netlify/functions/lib/image.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT) || 8788;
const MOCK = process.argv.includes('--mock') || process.env.MOCK_AI === '1';

try {
  if (typeof process.loadEnvFile === 'function') process.loadEnvFile(path.resolve(__dirname, '../.env'));
} catch { /* .env is optional */ }

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const ROUTES = {
  '/api/analyze': analyzeHandler,
  '/api/nutrition': nutritionHandler,
  '/api/health': healthHandler,
  '/api/coach': coachHandler,
  '/api/chat': chatHandler,
  '/api/barcode': barcodeHandler,
  '/api/label': labelHandler,
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=(), payment=(), usb=()',
};

async function mockAnalyze(lang = 'es') {
  const safeLang = normalizeLang(lang);
  const meta = getLangMeta(safeLang);
  const analysis = normalizeAnalysis({
    meal_name: safeLang === 'en' ? 'Grilled chicken breast with rice & salad'
      : safeLang === 'fr' ? 'Poulet grillé, riz blanc et salade'
      : safeLang === 'pt' ? 'Frango grelhado com arroz e salada'
      : safeLang === 'ar' ? 'صدر دجاج مشوي مع الأرز والسلطة'
      : 'Pollo a la plancha con arroz y ensalada',
    meal_type: 'Comida',
    confidence: 'medium',
    summary: safeLang === 'en' ? 'Sample local mock meal estimation.'
      : safeLang === 'fr' ? 'Estimation locale simulée.'
      : safeLang === 'pt' ? 'Estimativa local simulada.'
      : safeLang === 'ar' ? 'تقدير محلي تجريبي للوجبة.'
      : 'Plato compuesto con pollo a la plancha, arroz blanco y ensalada mixta. La cantidad de aceite es una estimación; ajústala si añadiste aliño.',
    items: [
      { name: safeLang === 'en' ? 'Grilled chicken breast' : safeLang === 'ar' ? 'صدر دجاج مشوي' : 'Pechuga de pollo a la plancha', grams: 150, uncertainty: 'medium', calories: 248, protein: 46.5, carbs: 0, sugars: 0, fiber: 0, fat: 5.4, satFat: 1.5, sodium: 111 },
      { name: safeLang === 'en' ? 'Cooked white rice' : safeLang === 'ar' ? 'أرز أبيض مطبوخ' : 'Arroz blanco cocido', grams: 180, uncertainty: 'medium', calories: 234, protein: 4.9, carbs: 51.6, sugars: 0.1, fiber: 0.7, fat: 0.5, satFat: 0.1, sodium: 2 },
      { name: safeLang === 'en' ? 'Mixed salad' : safeLang === 'ar' ? 'سلطة خضراء' : 'Ensalada mixta', grams: 70, uncertainty: 'high', calories: 18, protein: 0.9, carbs: 3.1, sugars: 1.4, fiber: 1.3, fat: 0.2, satFat: 0, sodium: 18 },
      { name: safeLang === 'en' ? 'Olive oil' : safeLang === 'ar' ? 'زيت زيتون' : 'Aceite de oliva virgen extra', grams: 10, uncertainty: 'high', calories: 88, protein: 0, carbs: 0, sugars: 0, fiber: 0, fat: 10, satFat: 1.4, sodium: 0 },
    ],
  }, safeLang);

  return {
    meal: {
      name: analysis.mealName,
      mealType: analysis.mealType,
      confidence: analysis.confidence,
      summary: analysis.summary,
      note: 'Local dev mock',
      items: analysis.items,
      totals: sumTotals(analysis.items),
    },
    meta: {
      nutritionProvider: meta.providerLabel,
      matchedItems: analysis.items.length,
      totalItems: analysis.items.length,
      imageMime: 'image/jpeg',
      analyzedAt: new Date().toISOString(),
      disclaimer: meta.analyzeDisclaimer,
    },
  };
}

function toRequest(req, url) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(key, value);
  }
  return new Request(url, { method: req.method, headers });
}

async function readBody(req, maxBytes = 2_097_152) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ApiError(413, 'payload_too_large', 'La petición supera el tamaño máximo permitido.');
    }
    chunks.push(chunk);
  }
  return chunks.length ? Buffer.concat(chunks) : null;
}

async function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  const filePath = path.resolve(ROOT, `.${pathname}`);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const info = await stat(filePath);
    if (info.isDirectory()) throw new Error('directory');
    const data = await readFile(filePath);
    const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    if (req.headers.accept?.includes('text/html')) {
      const fallback = await readFile(path.join(ROOT, 'index.html'));
      res.writeHead(200, {
        'Content-Type': CONTENT_TYPES['.html'],
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      });
      res.end(req.method === 'HEAD' ? undefined : fallback);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
  const handler = ROUTES[url.pathname];

  if (!handler) {
    await serveStatic(req, res, url);
    return;
  }

  try {
    let response;
    if (url.pathname === '/api/health') {
      response = await handler(toRequest(req, url));
    } else {
      const body = await readBody(req);
      const request = new Request(url, {
        method: req.method,
        headers: (() => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(req.headers)) {
            if (typeof value === 'string') headers.set(key, value);
          }
          return headers;
        })(),
        body: body && body.length ? body : undefined,
      });

      if (MOCK && url.pathname === '/api/analyze') {
        if (request.method !== 'POST') {
          response = methodNotAllowed(['POST']);
        } else {
          try {
            assertSameOrigin(request);
            const payload = await readJsonBody(request, 1_572_864);
            const rawImage = payload?.image || payload?.imageBase64;
            if (!rawImage) {
              response = fail(400, 'missing_image', 'Falta la fotografía.', corsHeadersFor(request));
            } else {
              let detectedMime = '';
              try {
                const decoded = decodeImagePayload(rawImage, payload?.mimeType);
                const imgBuffer = Buffer.from(decoded.base64, 'base64');
                if (imgBuffer.length > 1_100_000) {
                  throw new ApiError(413, 'image_too_large', 'La foto supera el límite permitido (1.5 MB).');
                }
                detectedMime = validateImageBuffer(imgBuffer, decoded.mimeType);
              } catch (imgErr) {
                if (imgErr instanceof ApiError) throw imgErr;
                throw new ApiError(415, 'unsupported_image', 'Solo se admiten fotografías reales en formato JPEG, PNG o WEBP.');
              }
              if (!['image/jpeg', 'image/png', 'image/webp'].includes(detectedMime)) {
                throw new ApiError(415, 'unsupported_image', 'Solo se admiten fotografías reales en formato JPEG, PNG o WEBP.');
              }
              await new Promise((resolve) => setTimeout(resolve, 400));
              response = json(await mockAnalyze(payload?.lang), 200, corsHeadersFor(request));
            }
          } catch (mockErr) {
            response = handleError(mockErr, 'Error validando la imagen.', request);
          }
        }
      } else {
        response = await handler(request);
      }
    }

    const headers = Object.fromEntries(response.headers.entries());
    const text = await response.text();
    res.writeHead(response.status, headers);
    res.end(text);
  } catch (error) {
    console.error('[dev] handler error:', error?.name || 'Error');
    const status = error instanceof ApiError ? error.status : 500;
    const code = error instanceof ApiError ? error.code : 'dev_error';
    const message = error instanceof ApiError ? error.message : 'Error interno en el servidor local.';
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify({ error: { code, message } }));
  }
});

server.listen(PORT, () => {
  console.log(`\n  NutriScan AI → http://localhost:${PORT}`);
  console.log(`  Modo: ${MOCK ? 'MOCK (análisis simulado local)' : 'real (híbrido multi-motor)'}`);
  console.log(`  Sirviendo: ${ROOT}\n`);
});
