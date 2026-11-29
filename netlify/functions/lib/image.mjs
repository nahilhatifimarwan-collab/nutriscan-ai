const MIME_ALIASES = new Map([
  ['image/jpg', 'image/jpeg'],
  ['image/pjpeg', 'image/jpeg'],
  ['image/x-png', 'image/png'],
]);

export const ALLOWED_IMAGE_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

export function normalizeMimeType(value) {
  const mime = String(value || '').split(';')[0].trim().toLowerCase();
  return MIME_ALIASES.get(mime) || mime;
}

/**
 * Removes an optional data URL prefix and validates that the payload is base64.
 * Returns { base64, mimeType } using the declared MIME type (or the data URL one).
 */
export function decodeImagePayload(rawImage, declaredMime) {
  if (typeof rawImage !== 'string' || !rawImage.trim()) {
    throw new Error('missing_image');
  }
  let base64 = rawImage.trim();
  let mimeType = normalizeMimeType(declaredMime);

  const dataUrl = base64.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  if (dataUrl) {
    mimeType = normalizeMimeType(dataUrl[1]) || mimeType;
    base64 = dataUrl[2];
  }

  base64 = base64.replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
    throw new Error('invalid_base64');
  }
  return { base64, mimeType };
}

function startsWithBytes(buffer, bytes) {
  if (buffer.length < bytes.length) return false;
  return bytes.every((byte, index) => buffer[index] === byte);
}

function isHeif(buffer) {
  if (buffer.length < 12) return false;
  if (buffer.toString('ascii', 4, 8) !== 'ftyp') return false;
  const brand = buffer.toString('ascii', 8, 12).toLowerCase();
  return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif'].includes(brand);
}

/**
 * Detects the real MIME type from magic bytes. Returns null when unknown.
 */
export function detectImageMime(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (
    buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP'
  ) return 'image/webp';
  if (isHeif(buffer)) return 'image/heic';
  return null;
}

/**
 * Validates a decoded image and returns the actual MIME type.
 * Throws Error with a machine-readable message.
 */
export function validateImageBuffer(buffer, declaredMime) {
  const detected = detectImageMime(buffer);
  if (!detected) throw new Error('unsupported_image');
  // HEIF brands such as mif1 can also be AVIF; only accept declared HEIC/HEIF.
  if (detected === 'image/heic' && !['image/heic', 'image/heif'].includes(declaredMime)) {
    throw new Error('unsupported_image');
  }
  return detected;
}
