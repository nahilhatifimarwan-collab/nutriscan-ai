import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectImageMime,
  validateImageBuffer,
  decodeImagePayload,
  normalizeMimeType,
} from '../netlify/functions/lib/image.mjs';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(16),
]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]);
const HEIC = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypheic'), Buffer.alloc(8)]);

test('detectImageMime recognises supported containers', () => {
  assert.equal(detectImageMime(JPEG), 'image/jpeg');
  assert.equal(detectImageMime(PNG), 'image/png');
  assert.equal(detectImageMime(WEBP), 'image/webp');
  assert.equal(detectImageMime(HEIC), 'image/heic');
  assert.equal(detectImageMime(Buffer.from('not an image')), null);
});

test('validateImageBuffer only accepts real image bytes', () => {
  assert.equal(validateImageBuffer(JPEG, 'image/jpeg'), 'image/jpeg');
  assert.throws(() => validateImageBuffer(Buffer.from('plain text'), 'image/jpeg'));
  assert.throws(() => validateImageBuffer(HEIC, 'image/png'));
  assert.equal(validateImageBuffer(HEIC, 'image/heif'), 'image/heic');
});

test('decodeImagePayload accepts raw base64 and data URLs', () => {
  const base64 = JPEG.toString('base64');
  assert.deepEqual(decodeImagePayload(base64, 'image/jpeg'), { base64, mimeType: 'image/jpeg' });
  assert.deepEqual(
    decodeImagePayload(`data:image/jpg;base64,${base64}`, ''),
    { base64, mimeType: 'image/jpeg' },
  );
  assert.throws(() => decodeImagePayload('not base64!!', 'image/jpeg'));
  assert.throws(() => decodeImagePayload('', 'image/jpeg'));
});

test('normalizeMimeType normalises aliases', () => {
  assert.equal(normalizeMimeType('IMAGE/JPG; charset=utf-8'), 'image/jpeg');
  assert.equal(normalizeMimeType('image/png'), 'image/png');
});
