const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

const VISION_GEMINI_PRIMARY = 'gemini-2.5-flash';
const VISION_GEMINI_SECONDARY = 'gemini-2.5-flash-lite';
const VISION_GROQ_MODEL = 'qwen/qwen3.8-27b';

const TEXT_GROQ_MODEL = 'openai/gpt-oss-120b';
const TEXT_GEMINI_PRIMARY = 'gemini-2.5-flash';
const TEXT_GEMINI_SECONDARY = 'gemini-2.5-flash-lite';

const BROKEN_MODEL_IDS = new Set([
  'gemini-3.1-flash-lite',
  'gemini-3.1-flash',
  'gemini-2.0-flash',
]);

let cachedGroqModels = { ids: null, expiresAt: 0 };

export function clearGroqModelCache() {
  cachedGroqModels = { ids: null, expiresAt: 0 };
}

function safeGeminiModel(envName, fallback) {
  const raw = String(process.env[envName] || process.env.GEMINI_MODEL || '').trim();
  if (!raw || BROKEN_MODEL_IDS.has(raw.toLowerCase())) return fallback;
  return raw;
}

function safeGeminiBaseUrl() {
  const raw = (process.env.GEMINI_BASE_URL || DEFAULT_GEMINI_BASE).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const isPrivateOrLocal = host === 'localhost'
      || host === '0.0.0.0'
      || host === '[::1]'
      || /^127\./.test(host)
      || /^10\./.test(host)
      || /^192\.168\./.test(host)
      || /^169\.254\./.test(host)
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (parsed.protocol !== 'https:' || isPrivateOrLocal) {
      return DEFAULT_GEMINI_BASE;
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return DEFAULT_GEMINI_BASE;
  }
}

export function geminiConfig() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const base = safeGeminiBaseUrl();
  return {
    apiKey,
    base,
    visionModel: safeGeminiModel('GEMINI_VISION_MODEL', VISION_GEMINI_PRIMARY),
    visionFallbackModel: VISION_GEMINI_SECONDARY,
    textModel: safeGeminiModel('GEMINI_TEXT_MODEL', TEXT_GEMINI_PRIMARY),
    textFallbackModel: TEXT_GEMINI_SECONDARY,
  };
}

export function groqConfig() {
  return {
    apiKey: (process.env.GROQ_API_KEY || '').trim(),
    endpoint: DEFAULT_GROQ_URL,
    modelsEndpoint: DEFAULT_GROQ_MODELS_URL,
    visionModel: (process.env.GROQ_VISION_MODEL || VISION_GROQ_MODEL).trim(),
    textModel: (process.env.GROQ_TEXT_MODEL || TEXT_GROQ_MODEL).trim(),
  };
}

function makeHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function extractGeminiText(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    const joined = parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').trim();
    if (joined) return joined;
  }
  const steps = Array.isArray(payload?.steps) ? payload.steps : [];
  for (const step of steps) {
    const content = Array.isArray(step?.content) ? step.content : [];
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        return part.text.trim();
      }
    }
  }
  return '';
}

function stripReasoningTags(text) {
  return String(text || '').replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim();
}

function supportsZeroThinking(model) {
  const m = String(model || '').toLowerCase();
  return m.includes('2.5') || m.includes('3.');
}

async function callGemini({
  model,
  systemPrompt,
  userParts,
  expectJson = false,
  temperature = 0.2,
  maxTokens = 2048,
  timeoutMs = 12_000,
  cfg = geminiConfig(),
}) {
  if (!cfg.apiKey) {
    throw makeHttpError(503, 'service_unavailable', 'El motor de análisis no está disponible.');
  }
  const url = `${cfg.base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generationConfig = {
    temperature,
    maxOutputTokens: maxTokens,
    ...(expectJson ? { responseMimeType: 'application/json' } : {}),
    ...(supportsZeroThinking(model) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
  };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cfg.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: userParts }],
        generationConfig,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw makeHttpError(504, 'analysis_timeout', 'El análisis ha tardado demasiado.');
    }
    throw makeHttpError(502, 'analysis_unreachable', 'No se pudo conectar con el servicio de análisis.');
  }

  if (!res.ok) {
    console.error('[nutriscan] primary status:', res.status);
    if (res.status === 429) throw makeHttpError(429, 'rate_limited', 'Límite temporal alcanzado. Inténtalo de nuevo en un momento.');
    throw makeHttpError(res.status === 404 ? 404 : 502, 'analysis_failed', 'No se pudo completar la operación.');
  }

  const data = await res.json().catch(() => null);
  const text = extractGeminiText(data);
  if (!text) {
    throw makeHttpError(502, 'empty_analysis_output', 'El motor de análisis no devolvió contenido.');
  }
  return text;
}

async function discoverGroqModels(cfg) {
  const now = Date.now();
  if (cachedGroqModels.ids && now < cachedGroqModels.expiresAt) {
    return cachedGroqModels.ids;
  }
  try {
    const res = await fetch(cfg.modelsEndpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.apiKey}` },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const data = await res.json().catch(() => null);
    const ids = (Array.isArray(data?.data) ? data.data : [])
      .filter((m) => m?.id && m.active !== false)
      .map((m) => String(m.id));
    cachedGroqModels = { ids, expiresAt: now + 10 * 60 * 1000 };
    return ids;
  } catch {
    return [];
  }
}

function pickDiscoveredGroqModel(ids, kind, triedSet) {
  const isUtility = (id) => /(whisper|tts|orpheus|guard|safeguard|embed)/i.test(id);
  const candidates = ids.filter((id) => !triedSet.has(id) && !isUtility(id));
  if (kind === 'vision') {
    return candidates.find((id) => /(qwen|vision|scout|maverick|vl|multimodal)/i.test(id)) || null;
  }
  return (
    candidates.find((id) => /(gpt-oss-120b|gpt-oss-20b|qwen|llama)/i.test(id))
    || candidates[0]
    || null
  );
}

async function callGroq({
  model,
  systemPrompt,
  userContent,
  expectJson = false,
  temperature = 0.2,
  maxTokens = 2048,
  timeoutMs = 12_000,
  cfg = groqConfig(),
}) {
  if (!cfg.apiKey) {
    throw makeHttpError(503, 'service_unavailable', 'El motor de análisis no está disponible.');
  }
  let res;
  try {
    res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature,
        max_tokens: maxTokens,
        ...(expectJson ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw makeHttpError(504, 'analysis_timeout', 'El análisis ha tardado demasiado.');
    }
    throw makeHttpError(502, 'analysis_unreachable', 'No se pudo conectar con el servicio de análisis.');
  }

  if (!res.ok) {
    console.error('[nutriscan] secondary status:', res.status);
    if (res.status === 429) throw makeHttpError(429, 'rate_limited', 'Límite temporal alcanzado. Inténtalo de nuevo en un momento.');
    throw makeHttpError(res.status === 404 ? 404 : 502, 'analysis_failed', 'No se pudo completar la operación.');
  }

  const data = await res.json().catch(() => null);
  const text = stripReasoningTags(data?.choices?.[0]?.message?.content || '');
  if (!text) {
    throw makeHttpError(502, 'empty_analysis_output', 'El motor de análisis no devolvió contenido.');
  }
  return text;
}

async function runGroqWithDiscovery({ kind, preferredModels, cfg, ...rest }) {
  const tried = new Set();
  let lastErr = null;

  for (const model of preferredModels) {
    if (!model || tried.has(model)) continue;
    tried.add(model);
    try {
      return await callGroq({ ...rest, model, cfg });
    } catch (err) {
      lastErr = err;
      if (err?.status !== 404) throw err;
    }
  }

  const available = await discoverGroqModels(cfg);
  const discovered = pickDiscoveredGroqModel(available, kind, tried);
  if (discovered) {
    return callGroq({ ...rest, model: discovered, cfg });
  }
  throw lastErr || makeHttpError(502, 'analysis_failed', 'No se pudo completar la operación.');
}

async function runGeminiWithModelRetry(opts) {
  const gCfg = geminiConfig();
  if (!gCfg.apiKey) {
    throw makeHttpError(503, 'service_unavailable', 'El servicio no está disponible en este momento.');
  }
  try {
    return await callGemini({
      ...opts,
      model: opts.primaryModel,
      cfg: gCfg,
    });
  } catch (err) {
    const canRetryModel = opts.secondaryModel
      && opts.secondaryModel !== opts.primaryModel
      && err?.code !== 'analysis_timeout'
      && err?.status !== 429;
    if (!canRetryModel) throw err;
    return callGemini({
      ...opts,
      model: opts.secondaryModel,
      timeoutMs: Math.min(9000, opts.timeoutMs || 9000),
      cfg: gCfg,
    });
  }
}

export async function runVisionTask({
  systemPrompt,
  userPrompt,
  imageBase64,
  mimeType,
  temperature = 0.2,
  maxTokens = 2200,
}) {
  const gCfg = geminiConfig();
  const qCfg = groqConfig();
  let lastErr = null;

  if (gCfg.apiKey) {
    try {
      const text = await runGeminiWithModelRetry({
        primaryModel: gCfg.visionModel,
        secondaryModel: gCfg.visionFallbackModel,
        systemPrompt,
        userParts: [
          { text: userPrompt },
          { inlineData: { mimeType, data: imageBase64 } },
        ],
        expectJson: true,
        temperature,
        maxTokens,
        timeoutMs: 12_000,
      });
      return { text };
    } catch (err) {
      lastErr = err;
      console.error('[nutriscan] vision primary fallback triggered:', err?.code || err?.status || 'err');
    }
  }

  if (qCfg.apiKey) {
    try {
      const dataUrl = `data:${mimeType};base64,${imageBase64}`;
      const text = await runGroqWithDiscovery({
        kind: 'vision',
        preferredModels: [qCfg.visionModel, 'qwen/qwen3.8-27b'],
        systemPrompt,
        userContent: [
          { type: 'text', text: userPrompt },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
        expectJson: true,
        temperature,
        maxTokens,
        timeoutMs: 12_000,
        cfg: qCfg,
      });
      return { text };
    } catch (err) {
      lastErr = err;
    }
  }

  if (!gCfg.apiKey && !qCfg.apiKey) {
    throw makeHttpError(503, 'service_unavailable', 'El servicio de análisis no está disponible en este momento.');
  }
  throw lastErr || makeHttpError(502, 'analysis_failed', 'No se pudo completar el análisis.');
}

export async function runTextTask({
  systemPrompt,
  userPrompt,
  expectJson = false,
  temperature = 0.4,
  maxTokens = 1600,
}) {
  const qCfg = groqConfig();
  const gCfg = geminiConfig();
  let lastErr = null;

  if (qCfg.apiKey) {
    try {
      const text = await runGroqWithDiscovery({
        kind: 'text',
        preferredModels: [qCfg.textModel, 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'],
        systemPrompt,
        userContent: userPrompt,
        expectJson,
        temperature,
        maxTokens,
        timeoutMs: 9000,
        cfg: qCfg,
      });
      return { text };
    } catch (err) {
      lastErr = err;
      console.error('[nutriscan] text primary fallback triggered:', err?.code || err?.status || 'err');
    }
  }

  if (gCfg.apiKey) {
    try {
      const text = await runGeminiWithModelRetry({
        primaryModel: gCfg.textModel,
        secondaryModel: gCfg.textFallbackModel,
        systemPrompt,
        userParts: [{ text: userPrompt }],
        expectJson,
        temperature,
        maxTokens,
        timeoutMs: 15_000,
      });
      return { text };
    } catch (err) {
      lastErr = err;
    }
  }

  if (!gCfg.apiKey && !qCfg.apiKey) {
    throw makeHttpError(503, 'service_unavailable', 'El servicio no está disponible en este momento.');
  }
  throw lastErr || makeHttpError(502, 'analysis_failed', 'No se pudo completar la solicitud.');
}
