/**
 * Shared helpers: formatting, nutrition math and import normalization.
 */

export const VERSION = '8.1.0';
export const SAFE_PROFILE_ID = /^[A-Za-z0-9_-]{1,48}$/;

export function sanitizeProfileId(value, fallback = 'default') {
  const clean = String(value || '').trim();
  return SAFE_PROFILE_ID.test(clean) ? clean : fallback;
}
export const VIEWS = ['home', 'scanner', 'history', 'coach', 'settings'];
export const MEAL_TYPES = ['Desayuno', 'Comida', 'Merienda', 'Cena', 'Otro'];
export const NUTRIENT_KEYS = [
  'calories', 'protein', 'carbs', 'sugars', 'fiber', 'fat', 'satFat', 'sodium',
  'salt', 'potassium', 'calcium', 'iron', 'magnesium', 'zinc', 'cholesterol',
  'omega3', 'vitaminC', 'vitaminD', 'b12', 'folate',
];

const LOCALE_BY_LANG = { es: 'es-ES', en: 'en-US', fr: 'fr-FR', pt: 'pt-PT', ar: 'ar-SA' };

function activeLocale(lang = null) {
  const candidate = lang
    || (typeof document !== 'undefined' ? document.documentElement?.lang : '');
  const code = String(candidate || '').toLowerCase().slice(0, 2);
  return LOCALE_BY_LANG[code] || 'es-ES';
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

export function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function round1(value) {
  return Math.round(num(value) * 10) / 10;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function fmt(value, digits = 1, lang = null) {
  return num(value).toLocaleString(activeLocale(lang), { maximumFractionDigits: digits });
}

export function cleanText(value, max = 200) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function uid(prefix = 'id') {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

export function normalizeSearch(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function validMealType(value) {
  return MEAL_TYPES.includes(value) ? value : 'Otro';
}

export function validConfidence(value) {
  return ['low', 'medium', 'high'].includes(value) ? value : 'low';
}

export function confidenceLabel(value, lang = null) {
  const code = String(lang || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'es').toLowerCase().slice(0, 2);
  const byLang = {
    es: { high: 'Confianza alta', medium: 'Confianza media', low: 'Confianza baja' },
    en: { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence' },
    fr: { high: 'Confiance élevée', medium: 'Confiance moyenne', low: 'Confiance faible' },
    pt: { high: 'Confiança alta', medium: 'Confiança média', low: 'Confiança baixa' },
    ar: { high: 'دقة عالية', medium: 'دقة متوسطة', low: 'دقة منخفضة' },
  };
  const table = byLang[code] || byLang.es;
  return table[value] || table.low;
}

export function confidenceClass(value) {
  return value === 'low' ? 'warn' : '';
}

/* ── Dates ────────────────────────────────────────────────── */

export function localDateKey(input = new Date()) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return localDateKey();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateFromKey(key) {
  const [year, month, day] = String(key).split('-').map(Number);
  return new Date(year, (month || 1) - 1, day || 1);
}

function capitalize(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

export function formatLongDate(key, lang = null) {
  return capitalize(new Intl.DateTimeFormat(activeLocale(lang), {
    weekday: 'long', day: 'numeric', month: 'long',
  }).format(dateFromKey(key)));
}

export function formatShortDate(key, lang = null) {
  return new Intl.DateTimeFormat(activeLocale(lang), {
    day: 'numeric', month: 'short',
  }).format(dateFromKey(key));
}

export function formatTime(iso, lang = null) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(activeLocale(lang), { hour: '2-digit', minute: '2-digit' }).format(date);
}

export function greeting(date = new Date(), lang = null) {
  const code = String(lang || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'es').toLowerCase().slice(0, 2);
  const sets = {
    es: ['Buenos días', 'Buenas tardes', 'Buenas noches'],
    en: ['Good morning', 'Good afternoon', 'Good evening'],
    fr: ['Bonjour', 'Bon après-midi', 'Bonsoir'],
    pt: ['Bom dia', 'Boa tarde', 'Boa noite'],
    ar: ['صباح الخير', 'مساء الخير', 'مساء النور'],
  }[code] || ['Buenos días', 'Buenas tardes', 'Buenas noches'];
  const hour = date.getHours();
  if (hour < 6) return sets[2];
  if (hour < 13) return sets[0];
  if (hour < 20) return sets[1];
  return sets[2];
}

export function todayLabel(date = new Date(), lang = null) {
  return capitalize(new Intl.DateTimeFormat(activeLocale(lang), {
    weekday: 'long', day: 'numeric', month: 'long',
  }).format(date));
}

export function rangeStartKey(range) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (range === 'today') return localDateKey(start);
  if (range === 'week') {
    start.setDate(start.getDate() - 6);
    return localDateKey(start);
  }
  if (range === 'month') {
    start.setDate(start.getDate() - 29);
    return localDateKey(start);
  }
  return null;
}

/* ── Nutrition math ───────────────────────────────────────── */

export function computeTotals(items) {
  const list = Array.isArray(items) ? items : [];
  const totals = {};
  for (const key of NUTRIENT_KEYS) totals[key] = 0;
  for (const item of list) {
    for (const key of NUTRIENT_KEYS) {
      const value = Number(item?.[key]);
      if (Number.isFinite(value)) totals[key] += value;
    }
  }
  totals.calories = Math.round(totals.calories);
  for (const key of NUTRIENT_KEYS) {
    if (key !== 'calories') totals[key] = round1(totals[key]);
  }
  // Nutrients without values across all usable items are shown as a dash instead
  // of a misleading zero.
  totals.unavailable = NUTRIENT_KEYS.filter((key) => !list.some((item) => {
    if (!item || item.nutritionStatus === 'unavailable' || item.nutritionStatus === 'pending') return false;
    const value = item[key];
    return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
  }));
  return totals;
}

const DEFAULT_FOOD_NAME = {
  es: 'Alimento', en: 'Food', fr: 'Aliment', pt: 'Alimento', ar: 'طعام',
};
const IMPORTED_NO_NUTRITION = {
  es: 'Esta comida se importó sin datos nutricionales para este alimento.',
  en: 'This meal was imported without nutritional data for this item.',
  fr: 'Ce repas a été importé sans données nutritionnelles pour cet aliment.',
  pt: 'Esta refeição foi importada sem dados nutricionais para este alimento.',
  ar: 'تم استيراد هذه الوجبة بدون بيانات غذائية لهذا العنصر.',
};

function currentLangCode(lang = null) {
  const candidate = lang || (typeof document !== 'undefined' ? document.documentElement?.lang : '');
  const code = String(candidate || '').toLowerCase().slice(0, 2);
  return LOCALE_BY_LANG[code] ? code : 'es';
}

export function blankItem({ name = '', searchQuery = '', grams = 100, lang = null } = {}) {
  const fallbackFood = DEFAULT_FOOD_NAME[currentLangCode(lang)] || 'Alimento';
  const cleanName = cleanText(name, 90) || fallbackFood;
  const queryText = cleanText(searchQuery || cleanName, 110);
  const item = {
    name: cleanName,
    searchQuery: queryText,
    grams: clamp(Math.round(num(grams) || 100), 1, 2000),
    uncertainty: 'high',
    nutritionStatus: 'pending',
    nutritionNote: '',
    referenceId: null,
    referenceLabel: '',
    nutritionBasisGrams: clamp(Math.round(num(grams) || 100), 1, 2000),
  };
  for (const key of NUTRIENT_KEYS) item[key] = 0;
  return item;
}

/**
 * Rescales an item's nutrients when the user edits its weight.
 * Uses the last reference basis to avoid cumulative rounding drift.
 */
export function scaleNutrition(item, nextGrams) {
  const grams = clamp(Math.round(num(nextGrams) || 0), 1, 2000);
  const basis = num(item.nutritionBasisGrams) || num(item.grams) || grams;
  const ratio = basis > 0 ? grams / basis : 1;
  if (item.nutritionStatus === 'matched') {
    for (const key of NUTRIENT_KEYS) {
      if (item[key] === null || item[key] === undefined) continue;
      item[key] = key === 'calories'
        ? Math.round(num(item[key]) * ratio)
        : round1(num(item[key]) * ratio);
    }
  }
  item.grams = grams;
  item.nutritionBasisGrams = grams;
  return item;
}

export function normalizeItem(raw) {
  const grams = clamp(Math.round(num(raw?.grams ?? raw?.portion_g) || 100), 1, 2000);
  const item = blankItem({
    name: cleanText(raw?.name, 90),
    searchQuery: cleanText(raw?.searchQuery ?? raw?.query ?? raw?.name, 110),
    grams,
  });
  item.uncertainty = validConfidence(raw?.uncertainty);
  item.referenceId = raw?.referenceId ?? null;
  item.referenceLabel = cleanText(raw?.referenceLabel, 200);
  item.nutritionNote = cleanText(raw?.nutritionNote, 300);
  for (const key of NUTRIENT_KEYS) {
    const value = raw?.[key];
    item[key] = value === null || value === undefined || value === '' ? null : num(value);
  }
  item.nutritionBasisGrams = num(raw?.nutritionBasisGrams) || grams;
  const hasData = NUTRIENT_KEYS.some((key) => key !== 'calories' && item[key] > 0) || item.calories > 0;
  item.nutritionStatus = raw?.nutritionStatus === 'unavailable'
    ? 'unavailable'
    : (hasData ? 'matched' : 'unavailable');
  if (!item.nutritionNote && raw?.nutritionStatus === 'unavailable') {
    item.nutritionNote = IMPORTED_NO_NUTRITION[currentLangCode()] || IMPORTED_NO_NUTRITION.es;
  }
  return item;
}

export function validGoals(raw, fallback) {
  if (!raw || typeof raw !== 'object') return fallback;
  const goals = {
    calories: clamp(Math.round(num(raw.calories) || fallback.calories), 800, 6000),
    protein: clamp(Math.round(num(raw.protein) || fallback.protein), 10, 400),
    carbs: clamp(Math.round(num(raw.carbs) || fallback.carbs), 10, 700),
    fat: clamp(Math.round(num(raw.fat) || fallback.fat), 10, 300),
  };
  return goals;
}

export function sortMeals(meals) {
  return [...meals].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });
}

const DANGEROUS_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function stripDangerousKeys(value, depth = 0) {
  if (depth > 12) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((entry) => stripDangerousKeys(entry, depth + 1));
  }
  const clean = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_JSON_KEYS.has(key)) continue;
    clean[key] = stripDangerousKeys(value[key], depth + 1);
  }
  return clean;
}

export function safeJsonParse(rawText) {
  const parsed = JSON.parse(String(rawText ?? ''), (key, value) => (
    DANGEROUS_JSON_KEYS.has(key) ? undefined : value
  ));
  return stripDangerousKeys(parsed);
}

export function safeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const cleaned = rawUrl.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/**
 * Computes lowercase SHA-256 hex digest using WebCrypto for compressed image bytes.
 */
export async function sha256Hex(bufferOrView) {
  const bytes = bufferOrView instanceof Uint8Array
    ? bufferOrView
    : new Uint8Array(bufferOrView || 0);
  if (!bytes.byteLength || !globalThis.crypto?.subtle) return '';
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function scanCacheKey(hashHex, note = '', lang = '') {
  const cleanHash = String(hashHex || '').trim().toLowerCase();
  if (!cleanHash) return '';
  const cleanNote = normalizeSearch(cleanText(note, 300)).replace(/\s+/g, ' ').trim();
  const cleanLang = normalizeSearch(lang).slice(0, 4);
  return cleanLang ? `${cleanHash}:${cleanLang}:${cleanNote}` : `${cleanHash}:${cleanNote}`;
}

export function capturePortionBaseline(item) {
  const baseline = {
    grams: clamp(Math.round(num(item?.grams) || 100), 1, 2000),
  };
  for (const key of NUTRIENT_KEYS) {
    baseline[key] = item?.[key] === null || item?.[key] === undefined ? null : num(item[key]);
  }
  return baseline;
}

/**
 * Scales a review item proportionally from an immutable baseline snapshot (no drift, zero API calls).
 */
export function scaleItemWithMultiplier(item, baseline, multiplier) {
  const mult = clamp(Number(multiplier) || 1, 0.25, 4);
  const base = baseline || capturePortionBaseline(item);
  const nextGrams = clamp(Math.round(num(base.grams) * mult), 1, 2000);
  const actualFactor = num(base.grams) > 0 ? nextGrams / num(base.grams) : mult;
  item.grams = nextGrams;
  item.nutritionBasisGrams = nextGrams;
  if (item.nutritionStatus === 'matched') {
    for (const key of NUTRIENT_KEYS) {
      if (base[key] === null || base[key] === undefined) {
        item[key] = null;
        continue;
      }
      item[key] = key === 'calories'
        ? Math.round(num(base[key]) * actualFactor)
        : round1(num(base[key]) * actualFactor);
    }
  }
  return item;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(str) {
  const clean = String(str || '').replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function getSubtleCrypto() {
  const c = globalThis.crypto?.subtle;
  if (!c) throw new Error('WebCrypto no está disponible en este entorno seguro.');
  return c;
}

function randomSaltBytes(len = 16) {
  const bytes = new Uint8Array(len);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export async function derivePinHash(pin, saltBase64, iterations = 150_000) {
  const subtle = getSubtleCrypto();
  const rawPin = new TextEncoder().encode(String(pin ?? ''));
  const salt = base64ToBytes(saltBase64);
  const key = await subtle.importKey('raw', rawPin, 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return bytesToBase64(new Uint8Array(bits));
}

export async function createPinRecord(pin) {
  const cleanPin = String(pin ?? '').trim();
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    throw new Error('PIN must be 4-32 characters.');
  }
  const salt = bytesToBase64(randomSaltBytes(16));
  const iterations = 150_000;
  const pinHash = await derivePinHash(cleanPin, salt, iterations);
  return {
    pinHash,
    pinSalt: salt,
    pinIterations: iterations,
    updatedAt: new Date().toISOString(),
  };
}

export async function verifyPinRecord(pin, record) {
  if (!record?.pinHash || !record?.pinSalt) return true;
  const candidateHash = await derivePinHash(
    String(pin ?? '').trim(),
    record.pinSalt,
    Number(record.pinIterations) || 150_000,
  );
  const a = base64ToBytes(candidateHash);
  const b = base64ToBytes(record.pinHash);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function encryptJsonPayload(payload, passphrase) {
  const pass = String(passphrase ?? '');
  if (pass.length < 4) throw new Error('Passphrase must be at least 4 characters.');
  const subtle = getSubtleCrypto();
  const salt = randomSaltBytes(16);
  const iv = randomSaltBytes(12);
  const iterations = 210_000;
  const keyMaterial = await subtle.importKey(
    'raw',
    new TextEncoder().encode(pass),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const cipherBuffer = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, encoded);
  return {
    app: 'NutriScan AI',
    format: 'nutriscan-encrypted-backup',
    version: 3,
    kdf: 'PBKDF2-SHA256',
    iterations,
    cipher: 'AES-GCM',
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuffer)),
    exportedAt: new Date().toISOString(),
  };
}

export async function decryptJsonPayload(envelope, passphrase) {
  if (!envelope || envelope.format !== 'nutriscan-encrypted-backup' || !envelope.ciphertext) {
    throw new Error('Encrypted backup format invalid.');
  }
  const subtle = getSubtleCrypto();
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const iterations = Math.min(500_000, Math.max(100_000, Number(envelope.iterations) || 210_000));
  const keyMaterial = await subtle.importKey(
    'raw',
    new TextEncoder().encode(String(passphrase ?? '')),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  const aesKey = await subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const plainBuf = await subtle.decrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    base64ToBytes(envelope.ciphertext),
  );
  return safeJsonParse(new TextDecoder().decode(plainBuf));
}
