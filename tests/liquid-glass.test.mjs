import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Liquid Glass engine uses real WebGL refraction shaders, scene backdrop sampling, and accessibility guards', async () => {
  const src = await readFile(path.join(ROOT, 'public/assets/liquid-glass.js'), 'utf8');
  const css = await readFile(path.join(ROOT, 'public/assets/app.css'), 'utf8');

  assert.ok(src.includes("getContext('webgl2'"));
  assert.ok(src.includes("getContext('webgl'"));
  assert.ok(src.includes('refract(incident, normal'));
  assert.ok(src.includes('sdRoundBox'));
  assert.ok(src.includes('uSceneTex'));
  assert.ok(src.includes('uPillActive'));
  assert.ok(src.includes('prefers-reduced-motion: reduce'));
  assert.ok(src.includes('prefers-reduced-transparency: reduce'));
  assert.ok(src.includes('forced-colors: active'));

  assert.ok(css.includes('prefers-reduced-transparency: reduce'));
  assert.ok(css.includes('--surface-glass'));
});
