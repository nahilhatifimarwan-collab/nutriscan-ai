import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Liquid Glass engine uses real @ybouane WebGL multi-pass FBO refraction + DOM capture on tabbar only, with Material You low-spec toggle', async () => {
  const src = await readFile(path.join(ROOT, 'public/assets/liquid-glass.js'), 'utf8');
  const css = await readFile(path.join(ROOT, 'public/assets/app.css'), 'utf8');

  assert.ok(src.includes("getContext('webgl'"));
  assert.ok(src.includes("SELECTOR = '.tabbar'"));
  assert.ok(!src.includes("'.topbar.is-scrolled'"));
  assert.ok(!src.includes('#lg-aurora-gl'));
  assert.ok(!src.includes('lg-el-canvas'));
  assert.ok(src.includes('FS_BLUR'));
  assert.ok(src.includes('FS_GLASS'));
  assert.ok(src.includes('bevelHeight'));
  assert.ok(src.includes('rrSDF'));
  assert.ok(src.includes('u_chroma'));
  assert.ok(src.includes('u_refract'));
  assert.ok(src.includes('SHADOW_PAD'));
  assert.ok(src.includes('foreignObject'));
  assert.ok(src.includes('lg-bar-canvas'));
  assert.ok(src.includes('lg-pill-canvas'));
  assert.ok(src.includes('nutriscan_liquid_glass'));
  assert.ok(src.includes('setEnabled'));
  assert.ok(src.includes('dispose'));
  assert.ok(src.includes('prefers-reduced-motion: reduce'));
  assert.ok(src.includes('forced-colors: active'));

  assert.ok(css.includes('data-lg-refract="ybouane"'));
  assert.ok(css.includes('data-lg-refract="glass"'));
  assert.ok(css.includes('data-liquid-glass="off"'));
  assert.ok(css.includes('prefers-reduced-transparency: reduce'));
  assert.ok(css.includes('--surface-glass'));
});

test('All frontend scripts in public/assets pass strict Node syntax validation', async () => {
  const assetsDir = path.join(ROOT, 'public/assets');
  const files = (await readdir(assetsDir)).filter((f) => f.endsWith('.js'));
  assert.ok(files.includes('liquid-glass.js'));
  assert.ok(files.includes('app.js'));
  for (const file of files) {
    execFileSync(process.execPath, ['--check', path.join(assetsDir, file)], { stdio: 'pipe' });
  }
});
