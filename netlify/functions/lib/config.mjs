const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const DEFAULT_GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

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
    modelsEndpoint: 'https://api.groq.com/openai/v1/models',
    visionModel: (process.env.GROQ_VISION_MODEL || VISION_GROQ_MODEL).trim(),
    textModel: (process.env.GROQ_TEXT_MODEL || TEXT_GROQ_MODEL).trim(),
  };
}
