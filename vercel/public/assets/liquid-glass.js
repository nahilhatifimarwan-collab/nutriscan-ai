/**
 * NutriScan AI — Real WebGL Multi-Pass Liquid Glass Engine (Tab Bar Only + Low-Spec Toggle)
 *
 * Adapted for NutriScan AI's fixed glass navigation dock & sliding active tab indicator
 * from `@ybouane/liquidglass` (Copyright (c) Yassine Bouanane, MIT License —
 * https://github.com/ybouane/liquidglass / https://liquid-glass.ybouane.com/).
 *
 * Architecture:
 *   1. DOM Backdrop Capture (`DomBackdropCapture`):
 *      Rasterizes `#main` active view DOM (including live `<canvas>` charts, inline `<svg>`
 *      icons with inlined sprite paths, `data:`/`blob:` images, inputs, and `.aurora`
 *      backdrop) via a zero-dependency same-origin XHTML `<svg><foreignObject>` snapshot.
 *      Snapshots run once on boot/route/DOM changes; scrolling crops at 60fps in <0.5ms.
 *   2. WebGL1 3-Stage FBO Pipeline (`GlassRenderer`, target GLSL ES 1.0 for universal
 *      Chrome / Safari / iOS / Firefox support):
 *      - Blit pass (`VS_QUAD` / `FS_BLIT`) -> local `bg` FBO (`panel + 20px SHADOW_PAD`)
 *      - 6-iteration separable 9-tap Gaussian blur (`FS_BLUR`) -> `blurA` / `blurB` FBOs
 *      - Glass optical composite (`VS_GLASS` / `FS_GLASS`):
 *        • `rrSDF` rounded capsule + circular bevel height field (`bevelHeight`)
 *        • Biconvex dual-surface Snell refraction (`refrPx`, IOR 1.5)
 *        • RGB chromatic dispersion along bevel normal (`u_chroma`)
 *        • Edge-weighted blur mix (`mix(sharp, blur, 1.0 - edge * 0.15)`)
 *        • Grazing-angle Fresnel + multi-light Blinn-Phong specular + top-biased inner stroke
 *        • Smooth external GPU drop shadow inside padded bounds (`SHADOW_PAD = 20`)
 *   3. Nested Dock Compositing:
 *      - Layer 1 (`.tabbar > canvas.lg-bar-canvas`): frosted dark/light biconvex glass dock
 *      - Layer 2 (`#tabIndicator > canvas.lg-pill-canvas`): sliding crystal lens indicator
 *        sampling `.tabbar`'s rendered glass backdrop and tracking spring transitions smoothly.
 *   4. Material You Low-Spec Toggle (`nutriscan_liquid_glass=off`):
 *      Cancels RAF, disconnects observers, removes injected canvases, disposes WebGL FBOs/programs
 *      and `WEBGL_lose_context`, leaving 0 GPU usage.
 */

const LG = (() => {
  'use strict';

  const STORAGE_KEY = 'nutriscan_liquid_glass';
  const SELECTOR = '.tabbar';
  const BLUR_ITERATIONS = 6;
  const SHADOW_PAD = 20;

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const prefersForcedColors = () => window.matchMedia?.('(forced-colors: active)').matches;
  const isDarkMode = () => document.documentElement.dataset.mode !== 'light';

  function readEnabledPref() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'off' || saved === '0' || saved === 'false') return false;
    } catch { /* private browsing */ }
    return true;
  }

  let enabled = readEnabledPref();

  /* ── Exact WebGL 1 (GLSL ES 1.0) Shaders from @ybouane/liquidglass (MIT) ─ */
  const VS_QUAD = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

  const FS_BLIT = `
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_scale;
uniform vec2 u_offset;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv * u_scale + u_offset);
}`;

  const FS_BLUR = `
precision mediump float;
uniform sampler2D u_tex;
uniform vec2 u_dir;
varying vec2 v_uv;
void main() {
  vec4 s  = texture2D(u_tex, v_uv) * 0.227027;
  s += texture2D(u_tex, v_uv + u_dir * 1.0) * 0.194594;
  s += texture2D(u_tex, v_uv - u_dir * 1.0) * 0.194594;
  s += texture2D(u_tex, v_uv + u_dir * 2.0) * 0.121622;
  s += texture2D(u_tex, v_uv - u_dir * 2.0) * 0.121622;
  s += texture2D(u_tex, v_uv + u_dir * 3.0) * 0.054054;
  s += texture2D(u_tex, v_uv - u_dir * 3.0) * 0.054054;
  s += texture2D(u_tex, v_uv + u_dir * 4.0) * 0.016216;
  s += texture2D(u_tex, v_uv - u_dir * 4.0) * 0.016216;
  gl_FragColor = s;
}`;

  const VS_GLASS = `
attribute vec2 a_pos;
uniform vec2 u_center;
uniform vec2 u_size;
uniform vec2 u_res;
uniform float u_pad;
varying vec2 v_localPx;
varying vec2 v_screenUV;

void main() {
  vec2 total = u_size + vec2(u_pad * 2.0);
  v_localPx = a_pos * total;
  vec2 px = u_center + a_pos * total;
  v_screenUV = vec2(px.x / u_res.x, 1.0 - px.y / u_res.y);
  vec2 ndc = (px / u_res) * 2.0 - 1.0;
  ndc.y = -ndc.y;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

  const FS_GLASS = `
precision highp float;

uniform sampler2D u_bgTex;
uniform sampler2D u_blurTex;
uniform vec2 u_size;
uniform float u_radius;
uniform vec2 u_res;

uniform float u_refract;
uniform float u_chroma;
uniform float u_edgeHL;
uniform float u_spec;
uniform float u_fresnel;
uniform float u_distort;
uniform float u_alpha;
uniform float u_sat;
uniform float u_tint;
uniform float u_zRadius;
uniform float u_brightness;
uniform float u_shadowAlpha;
uniform float u_shadowSpread;
uniform float u_shadowOffY;
uniform float u_bevelMode;

varying vec2 v_localPx;
varying vec2 v_screenUV;

float rrSDF(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - r;
}

float bevelHeight(float d, float zR) {
  if (d <= 0.0) return 0.0;
  if (d >= zR) return zR;
  return sqrt(d * (2.0 * zR - d));
}

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

void main() {
  vec2 half_ = u_size * 0.5;
  float r = min(u_radius, min(half_.x, half_.y));
  float sdf = rrSDF(v_localPx, half_, r);

  if (sdf > 0.0) {
    float sdfShadow = rrSDF(v_localPx - vec2(0.0, u_shadowOffY), half_, r);
    float d = max(sdfShadow - 1.0, 0.0);
    float spread = max(u_shadowSpread, 1.0);
    float falloff = 1.0 / (spread * spread);
    float outerShadow = exp(-d * d * falloff) * 0.65;
    float contactShadow = exp(-d * 0.08 / max(spread * 0.04, 0.01)) * 0.35;
    float shadow = (outerShadow + contactShadow) * u_shadowAlpha;
    gl_FragColor = vec4(0.0, 0.0, 0.0, shadow);
    return;
  }

  float mask = 1.0 - smoothstep(-1.5, 0.5, sdf);

  float maxD = min(half_.x, half_.y);
  float inside = -sdf;
  float edge = smoothstep(maxD * 0.35, 0.0, inside);

  float zR = u_zRadius;
  float e = 2.0;
  float dC = inside;
  float dR = -rrSDF(v_localPx + vec2(e, 0.0), half_, r);
  float dL = -rrSDF(v_localPx - vec2(e, 0.0), half_, r);
  float dU = -rrSDF(v_localPx + vec2(0.0, e), half_, r);
  float dD = -rrSDF(v_localPx - vec2(0.0, e), half_, r);
  float hC = bevelHeight(dC, zR);
  float hR = bevelHeight(dR, zR);
  float hL = bevelHeight(dL, zR);
  float hU = bevelHeight(dU, zR);
  float hD = bevelHeight(dD, zR);
  vec2 hGrad = vec2(hR - hL, hU - hD) / (2.0 * e);
  vec3 N = normalize(vec3(-hGrad, 1.0));

  float depth = smoothstep(0.0, zR, inside);

  vec2 pxToUV = vec2(1.0, -1.0) / u_res;
  float ior = 1.5;
  float refrPow = 1.0 - 1.0 / ior;
  float thickness = hC * 2.0;
  float thickNorm = thickness / max(zR * 2.0, 1.0);
  vec2 refrPx;
  if (u_bevelMode < 0.5) {
    vec2 exitRefr = hGrad * refrPow;
    vec2 entryRefr = hGrad * refrPow;
    vec2 throughRefr = entryRefr * thickNorm * 0.5;
    refrPx = (exitRefr + entryRefr + throughRefr) * u_refract * 30.0;
    vec2 centerDir = -v_localPx / max(half_, vec2(1.0));
    refrPx += centerDir * u_refract * 4.0 * depth;
  } else {
    refrPx = -v_localPx * u_refract * depth * 0.35;
  }
  vec2 refr = refrPx * pxToUV;

  vec2 ns = v_localPx * 0.08;
  vec2 absPxToUV = vec2(1.0) / u_res;
  vec2 micro = (vec2(hash(ns), hash(ns + vec2(37.0))) - 0.5) * u_distort * 4.0 * absPxToUV;

  float caS = u_chroma * 18.0 * (edge * 0.7 + 0.3) * 2.0;
  vec2 caD = N.xy * caS * pxToUV;
  vec2 base = v_screenUV + refr + micro;

  vec3 sharp = vec3(
    texture2D(u_bgTex, clamp(base + caD, vec2(0.001), vec2(0.999))).r,
    texture2D(u_bgTex, clamp(base, vec2(0.001), vec2(0.999))).g,
    texture2D(u_bgTex, clamp(base - caD, vec2(0.001), vec2(0.999))).b
  );
  vec3 blur = vec3(
    texture2D(u_blurTex, clamp(base + caD, vec2(0.001), vec2(0.999))).r,
    texture2D(u_blurTex, clamp(base, vec2(0.001), vec2(0.999))).g,
    texture2D(u_blurTex, clamp(base - caD, vec2(0.001), vec2(0.999))).b
  );
  float edgeMix = (1.0 - edge * 0.15);
  vec3 col = mix(sharp, blur, edgeMix);

  col *= 1.0 + u_brightness;

  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(lum), col, 1.0 + u_sat);

  col = mix(col, col * vec3(0.92, 0.95, 1.05), u_tint);
  col *= 1.0 + 0.06 * depth;

  float fres = pow(1.0 - abs(N.z), 4.0) * u_fresnel;

  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 L1 = normalize(vec3(0.4, 0.7, 1.0));
  vec3 H1 = normalize(L1 + V);
  float sp1 = pow(max(dot(N, H1), 0.0), 90.0);
  vec3 L2 = normalize(vec3(-0.3, -0.5, 1.0));
  vec3 H2 = normalize(L2 + V);
  float sp2 = pow(max(dot(N, H2), 0.0), 50.0) * 0.3;
  vec3 L3 = normalize(vec3(0.1, 0.3, 1.0));
  float spB = pow(max(dot(N, L3), 0.0), 6.0) * 0.1;
  vec3 L4 = normalize(vec3(0.0, 0.9, 0.4));
  vec3 H4 = normalize(L4 + V);
  float sp4 = pow(max(dot(N, H4), 0.0), 120.0) * 0.6;
  float totalSpec = (sp1 + sp2 + spB + sp4) * u_spec;

  float borderWidth = 1.5;
  float innerStroke = smoothstep(-borderWidth - 1.0, -borderWidth, sdf)
                    * (1.0 - smoothstep(-1.0, 0.0, sdf));
  float topBias = 0.5 + 0.5 * (-v_localPx.y / half_.y);
  innerStroke *= (0.4 + 0.6 * topBias);

  float rim = edge * u_edgeHL * 0.22;
  float innerGlow = smoothstep(5.0, 0.0, -sdf) * u_edgeHL * 0.15;
  float envRefl = (N.y * 0.5 + 0.5) * fres * 0.08;

  vec3 fin = col;
  fin += vec3(totalSpec);
  fin += vec3(rim + innerGlow);
  fin += vec3(innerStroke * u_edgeHL * 0.55);
  fin += vec3(envRefl);
  fin = mix(fin, vec3(1.0), fres * 0.2);

  gl_FragColor = vec4(fin, mask * u_alpha);
}`;

  /* ── WebGL1 Multi-Pass FBO Renderer (MIT @ybouane/liquidglass) ─────────── */
  class GlassRenderer {
    constructor() {
      this.canvas = document.createElement('canvas');
      this.cropCanvas = document.createElement('canvas');
      this.cropCtx = this.cropCanvas.getContext('2d');
      this.gl = null;
      this.fboCache = new Map();
      this.activeFBOs = null;
      this.bgTex = null;
      this.width = 0;
      this.height = 0;
      this.contextLost = false;
      this.failed = false;

      this._onLost = (e) => {
        e.preventDefault();
        this.contextLost = true;
      };
      this._onRestored = () => {
        this.contextLost = false;
        this.fboCache.clear();
        this.activeFBOs = null;
        this.bgTex = null;
        this._initGL();
        onGlobalDirty();
      };
    }

    init() {
      if (this.gl && !this.failed) return true;
      if (this.failed) return false;
      const gl = this.canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: false,
        antialias: false,
        preserveDrawingBuffer: true,
      }) || this.canvas.getContext('experimental-webgl', {
        alpha: true,
        premultipliedAlpha: false,
        antialias: false,
        preserveDrawingBuffer: true,
      });
      if (!gl) {
        this.failed = true;
        return false;
      }
      this.gl = gl;
      this.canvas.addEventListener('webglcontextlost', this._onLost);
      this.canvas.addEventListener('webglcontextrestored', this._onRestored);
      return this._initGL();
    }

    _initGL() {
      const gl = this.gl;
      if (!gl) return false;
      this.blitP = this._link(VS_QUAD, FS_BLIT);
      this.blurP = this._link(VS_QUAD, FS_BLUR);
      this.glassP = this._link(VS_GLASS, FS_GLASS);
      if (!this.blitP || !this.blurP || !this.glassP) {
        this.failed = true;
        return false;
      }

      this.blitU = this._uloc(this.blitP, ['u_tex', 'u_scale', 'u_offset']);
      this.blurU = this._uloc(this.blurP, ['u_tex', 'u_dir']);
      this.glassU = this._uloc(this.glassP, [
        'u_bgTex', 'u_blurTex', 'u_center', 'u_size', 'u_radius',
        'u_res', 'u_pad', 'u_refract', 'u_chroma',
        'u_edgeHL', 'u_spec', 'u_fresnel', 'u_distort', 'u_alpha',
        'u_sat', 'u_tint', 'u_zRadius', 'u_brightness',
        'u_shadowAlpha', 'u_shadowSpread', 'u_shadowOffY', 'u_bevelMode',
      ]);

      this.quadBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

      this.panelBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.panelBuf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
      return true;
    }

    _compile(src, type) {
      const gl = this.gl;
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.warn('[nutriscan-lg] shader compile error:', gl.getShaderInfoLog(sh));
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    }

    _link(vsSrc, fsSrc) {
      const gl = this.gl;
      const vs = this._compile(vsSrc, gl.VERTEX_SHADER);
      const fs = this._compile(fsSrc, gl.FRAGMENT_SHADER);
      if (!vs || !fs) return null;
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[nutriscan-lg] program link error:', gl.getProgramInfoLog(prog));
        gl.deleteProgram(prog);
        return null;
      }
      return prog;
    }

    _uloc(prog, names) {
      const map = {};
      for (const n of names) map[n] = this.gl.getUniformLocation(prog, n);
      return map;
    }

    _drawQuad(prog, buf) {
      const gl = this.gl;
      const loc = gl.getAttribLocation(prog, 'a_pos');
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    _makeFBO(w, h) {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return { fbo, tex, w, h };
    }

    _freeFBO(obj) {
      if (!obj || !this.gl) return;
      this.gl.deleteFramebuffer(obj.fbo);
      this.gl.deleteTexture(obj.tex);
    }

    _freeFBOSet(set) {
      this._freeFBO(set.bg);
      this._freeFBO(set.blurA);
      this._freeFBO(set.blurB);
    }

    _setActiveSize(w, h) {
      if (w <= 0 || h <= 0) return false;
      this.width = w;
      this.height = h;
      if (this.canvas.width < w || this.canvas.height < h) {
        this.canvas.width = Math.max(this.canvas.width, w);
        this.canvas.height = Math.max(this.canvas.height, h);
      }
      const key = `${w}x${h}`;
      let set = this.fboCache.get(key);
      if (!set) {
        // Blur passes at half resolution match liquid-glass smoothing cleanly
        const bw = Math.max(8, Math.round(w * 0.5));
        const bh = Math.max(8, Math.round(h * 0.5));
        set = {
          bg: this._makeFBO(w, h),
          blurA: this._makeFBO(bw, bh),
          blurB: this._makeFBO(bw, bh),
        };
        if (this.fboCache.size > 6) {
          const oldest = this.fboCache.keys().next().value;
          this._freeFBOSet(this.fboCache.get(oldest));
          this.fboCache.delete(oldest);
        }
        this.fboCache.set(key, set);
      }
      this.activeFBOs = set;
      return true;
    }

    flushSize() {
      if (this.gl && !this.contextLost) {
        for (const set of this.fboCache.values()) this._freeFBOSet(set);
      }
      this.fboCache.clear();
      this.activeFBOs = null;
      this.canvas.width = 0;
      this.canvas.height = 0;
    }

    uploadAndBlur(sourceCanvas, width, height, blurAmount) {
      if (this.contextLost || !this.init()) return false;
      if (!this._setActiveSize(width, height)) return false;
      const gl = this.gl;
      const W = this.width;
      const H = this.height;
      const set = this.activeFBOs;

      if (!this.bgTex) this.bgTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

      gl.bindFramebuffer(gl.FRAMEBUFFER, set.bg.fbo);
      gl.viewport(0, 0, W, H);
      gl.useProgram(this.blitP);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
      gl.uniform1i(this.blitU.u_tex, 0);
      gl.uniform2f(this.blitU.u_scale, 1, 1);
      gl.uniform2f(this.blitU.u_offset, 0, 0);
      this._drawQuad(this.blitP, this.quadBuf);

      const bw = set.blurA.w;
      const bh = set.blurA.h;
      gl.bindFramebuffer(gl.FRAMEBUFFER, set.blurA.fbo);
      gl.viewport(0, 0, bw, bh);
      gl.bindTexture(gl.TEXTURE_2D, set.bg.tex);
      this._drawQuad(this.blitP, this.quadBuf);

      if (blurAmount > 0) {
        const spread = blurAmount * 2.5;
        gl.useProgram(this.blurP);
        gl.uniform1i(this.blurU.u_tex, 0);
        for (let i = 0; i < BLUR_ITERATIONS; i++) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, set.blurB.fbo);
          gl.viewport(0, 0, bw, bh);
          gl.bindTexture(gl.TEXTURE_2D, set.blurA.tex);
          gl.uniform2f(this.blurU.u_dir, spread / bw, 0);
          this._drawQuad(this.blurP, this.quadBuf);

          gl.bindFramebuffer(gl.FRAMEBUFFER, set.blurA.fbo);
          gl.bindTexture(gl.TEXTURE_2D, set.blurB.tex);
          gl.uniform2f(this.blurU.u_dir, 0, spread / bh);
          this._drawQuad(this.blurP, this.quadBuf);
        }
      }
      return true;
    }

    renderGlassPanel(targetCanvas, config, cssW, cssH, dpr) {
      if (this.contextLost || !this.activeFBOs) return false;
      const gl = this.gl;
      const W = this.width;
      const H = this.height;
      const set = this.activeFBOs;

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, this.canvas.height - H, W, H);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, this.canvas.height - H, W, H);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.SCISSOR_TEST);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.glassP);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, set.bg.tex);
      gl.uniform1i(this.glassU.u_bgTex, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, set.blurA.tex);
      gl.uniform1i(this.glassU.u_blurTex, 1);

      gl.uniform2f(this.glassU.u_res, W, H);
      gl.uniform2f(this.glassU.u_center, W * 0.5, H * 0.5);
      gl.uniform2f(this.glassU.u_size, cssW * dpr, cssH * dpr);

      gl.uniform1f(this.glassU.u_radius, config.cornerRadius * dpr);
      gl.uniform1f(this.glassU.u_pad, SHADOW_PAD * dpr);
      gl.uniform1f(this.glassU.u_refract, config.refraction);
      gl.uniform1f(this.glassU.u_chroma, config.chromAberration);
      gl.uniform1f(this.glassU.u_edgeHL, config.edgeHighlight);
      gl.uniform1f(this.glassU.u_spec, config.specular);
      gl.uniform1f(this.glassU.u_fresnel, config.fresnel);
      gl.uniform1f(this.glassU.u_distort, config.distortion);
      gl.uniform1f(this.glassU.u_alpha, config.opacity);
      gl.uniform1f(this.glassU.u_sat, config.saturation);
      gl.uniform1f(this.glassU.u_tint, config.tintStrength);
      gl.uniform1f(this.glassU.u_zRadius, config.zRadius * dpr);
      gl.uniform1f(this.glassU.u_brightness, config.brightness);
      gl.uniform1f(this.glassU.u_shadowAlpha, config.shadowOpacity);
      gl.uniform1f(this.glassU.u_shadowSpread, config.shadowSpread * dpr);
      gl.uniform1f(this.glassU.u_shadowOffY, config.shadowOffsetY * dpr);
      gl.uniform1f(this.glassU.u_bevelMode, config.bevelMode);

      this._drawQuad(this.glassP, this.panelBuf);
      gl.disable(gl.BLEND);

      const ctx = targetCanvas.getContext('2d');
      if (!ctx) return false;
      ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
      ctx.drawImage(this.canvas, 0, 0, W, H, 0, 0, targetCanvas.width, targetCanvas.height);
      return true;
    }

    dispose() {
      this.canvas.removeEventListener('webglcontextlost', this._onLost);
      this.canvas.removeEventListener('webglcontextrestored', this._onRestored);
      if (this.gl) {
        if (!this.contextLost) {
          for (const set of this.fboCache.values()) this._freeFBOSet(set);
          if (this.bgTex) this.gl.deleteTexture(this.bgTex);
          if (this.quadBuf) this.gl.deleteBuffer(this.quadBuf);
          if (this.panelBuf) this.gl.deleteBuffer(this.panelBuf);
          if (this.blitP) this.gl.deleteProgram(this.blitP);
          if (this.blurP) this.gl.deleteProgram(this.blurP);
          if (this.glassP) this.gl.deleteProgram(this.glassP);
        }
        try { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* ignore */ }
      }
      this.fboCache.clear();
      this.activeFBOs = null;
      this.bgTex = null;
      this.gl = null;
      this.failed = false;
      // Replace canvas so future WebGL re-enables get a fresh context after loseContext()
      this.canvas = document.createElement('canvas');
    }
  }

  /* ── Zero-Dependency Same-Origin DOM Backdrop Capture ──────────────────── */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

  const DomCapture = {
    snapCanvas: document.createElement('canvas'),
    capDpr: 1,
    docW: 0,
    docH: 0,
    cachedCss: null,
    capturing: false,
    dirtyAgain: false,
    captureTimer: 0,
    seq: 0,

    collectSameOriginCss() {
      if (this.cachedCss !== null) return this.cachedCss;
      const chunks = [];
      const origin = window.location.origin;
      for (const sheet of Array.from(document.styleSheets || [])) {
        if (sheet.href && !sheet.href.startsWith(origin)) continue;
        try {
          for (const rule of Array.from(sheet.cssRules || [])) {
            const text = rule.cssText || '';
            if (!text) continue;
            if (rule.type === CSSRule.FONT_FACE_RULE && /https?:\/\//i.test(text)) continue;
            chunks.push(text.replace(/url\(\s*['"]?https?:\/\/[^)]+\)/gi, 'none'));
          }
        } catch { /* ignore CORS stylesheets */ }
      }
      this.cachedCss = chunks.join('\n');
      return this.cachedCss;
    },

    inlineSpriteUses(cloneRoot) {
      for (const useEl of cloneRoot.querySelectorAll('use')) {
        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
        if (!href.startsWith('#')) continue;
        const sym = document.getElementById(href.slice(1));
        if (!sym) continue;
        const parentSvg = useEl.closest('svg');
        if (parentSvg && !parentSvg.getAttribute('viewBox') && sym.getAttribute('viewBox')) {
          parentSvg.setAttribute('viewBox', sym.getAttribute('viewBox'));
        }
        const g = document.createElementNS(SVG_NS, 'g');
        for (const child of sym.childNodes) {
          g.appendChild(child.cloneNode(true));
        }
        useEl.replaceWith(g);
      }
    },

    prepareCloneTree() {
      const shell = document.querySelector('.shell');
      if (!shell) return null;
      const clone = shell.cloneNode(true);

      // Remove bottom bar so it never captures its own reflection
      clone.querySelectorAll(SELECTOR).forEach((el) => el.remove());

      // Prune inactive views & invisible banners for speed
      clone.querySelectorAll('.view:not(.active)').forEach((el) => el.remove());

      // Sync live form inputs, selects & checkboxes to cloned DOM attributes
      const liveFields = shell.querySelectorAll('input, select, textarea');
      const cloneFields = clone.querySelectorAll('input, select, textarea');
      for (let i = 0; i < Math.min(liveFields.length, cloneFields.length); i++) {
        const orig = liveFields[i];
        const dest = cloneFields[i];
        if (orig.tagName === 'TEXTAREA') {
          dest.textContent = orig.value;
        } else if (orig.type === 'checkbox' || orig.type === 'radio') {
          if (orig.checked) dest.setAttribute('checked', 'checked');
          else dest.removeAttribute('checked');
        } else {
          dest.setAttribute('value', orig.value);
        }
        if (orig.tagName === 'SELECT') {
          const opts = dest.querySelectorAll('option');
          opts.forEach((opt, idx) => {
            if (idx === orig.selectedIndex) opt.setAttribute('selected', 'selected');
            else opt.removeAttribute('selected');
          });
        }
      }

      // Sync live Canvas charts/donuts into safe data-URI images
      const liveCanvases = shell.querySelectorAll('canvas');
      const cloneCanvases = clone.querySelectorAll('canvas');
      for (let i = 0; i < Math.min(liveCanvases.length, cloneCanvases.length); i++) {
        const origC = liveCanvases[i];
        const destC = cloneCanvases[i];
        if (origC.width <= 0 || origC.height <= 0) {
          destC.remove();
          continue;
        }
        try {
          const img = document.createElementNS(XHTML_NS, 'img');
          img.src = origC.toDataURL('image/png');
          img.className = destC.className;
          const r = origC.getBoundingClientRect();
          img.setAttribute('style', `${destC.getAttribute('style') || ''};width:${Math.round(r.width)}px;height:${Math.round(r.height)}px;display:block;`);
          destC.replaceWith(img);
        } catch {
          destC.remove();
        }
      }

      // Ensure external images never taint SVG snapshot canvas
      const origImgs = shell.querySelectorAll('img');
      const cloneImgs = clone.querySelectorAll('img');
      for (let i = 0; i < Math.min(origImgs.length, cloneImgs.length); i++) {
        const origImg = origImgs[i];
        const destImg = cloneImgs[i];
        const src = origImg.currentSrc || origImg.getAttribute('src') || '';
        if (src.startsWith('data:')) continue;
        if (!origImg.complete || origImg.naturalWidth <= 0) {
          destImg.remove();
          continue;
        }
        try {
          const c = document.createElement('canvas');
          c.width = Math.min(480, origImg.naturalWidth);
          c.height = Math.min(480, origImg.naturalHeight);
          c.getContext('2d').drawImage(origImg, 0, 0, c.width, c.height);
          destImg.setAttribute('src', c.toDataURL('image/jpeg', 0.85));
        } catch {
          destImg.remove();
        }
      }

      this.inlineSpriteUses(clone);
      return clone;
    },

    paintAuroraAndBg(ctx, w, h, scrollY, viewportW, viewportH) {
      const dark = isDarkMode();
      ctx.fillStyle = dark ? '#0E1110' : '#F3F1EB';
      ctx.fillRect(0, 0, w, h);

      const blobs = dark
        ? [
            { x: 0.14, y: 0.12, r: 0.65, c0: 'rgba(56, 178, 122, 0.16)' },
            { x: 0.86, y: 0.84, r: 0.54, c0: 'rgba(30, 130, 118, 0.12)' },
            { x: 0.50, y: 0.94, r: 0.58, c0: 'rgba(56, 178, 122, 0.20)' },
          ]
        : [
            { x: 0.14, y: 0.12, r: 0.62, c0: 'rgba(22, 107, 69, 0.15)' },
            { x: 0.86, y: 0.84, r: 0.54, c0: 'rgba(22, 107, 69, 0.12)' },
            { x: 0.50, y: 0.94, r: 0.56, c0: 'rgba(18, 94, 60, 0.15)' },
          ];

      for (const b of blobs) {
        const cx = b.x * viewportW;
        const cy = b.y * viewportH + scrollY;
        const radius = b.r * Math.max(viewportW, viewportH);
        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        grad.addColorStop(0, b.c0);
        grad.addColorStop(0.7, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, Math.max(0, cy - radius), w, Math.min(h, radius * 2));
      }
    },

    composeViewportRegion(targetCanvas, viewX, viewY, viewW, viewH, includeDom = true) {
      const targetCtx = targetCanvas.getContext('2d');
      if (!targetCtx) return;
      const w = targetCanvas.width;
      const h = targetCanvas.height;
      const dpr = w / Math.max(1, viewW);
      const viewportW = document.documentElement.clientWidth || window.innerWidth || 390;
      const viewportH = window.innerHeight || 844;
      const dark = isDarkMode();

      targetCtx.setTransform(1, 0, 0, 1, 0, 0);
      targetCtx.fillStyle = dark ? '#0E1110' : '#F3F1EB';
      targetCtx.fillRect(0, 0, w, h);

      // Paint fixed .aurora backdrop glow into local viewport coordinates
      const blobs = dark
        ? [
            { x: 0.14, y: 0.12, r: 0.65, c0: 'rgba(56, 178, 122, 0.16)' },
            { x: 0.86, y: 0.84, r: 0.54, c0: 'rgba(30, 130, 118, 0.12)' },
            { x: 0.50, y: 0.95, r: 0.60, c0: 'rgba(56, 178, 122, 0.22)' },
          ]
        : [
            { x: 0.14, y: 0.12, r: 0.62, c0: 'rgba(22, 107, 69, 0.15)' },
            { x: 0.86, y: 0.84, r: 0.54, c0: 'rgba(22, 107, 69, 0.12)' },
            { x: 0.50, y: 0.95, r: 0.58, c0: 'rgba(18, 94, 60, 0.16)' },
          ];
      for (const b of blobs) {
        const cx = (b.x * viewportW - viewX) * dpr;
        const cy = (b.y * viewportH - viewY) * dpr;
        const radius = b.r * Math.max(viewportW, viewportH) * dpr;
        const grad = targetCtx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        grad.addColorStop(0, b.c0);
        grad.addColorStop(0.7, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        targetCtx.fillStyle = grad;
        targetCtx.fillRect(0, 0, w, h);
      }

      if (includeDom && this.snapCanvas.width > 0 && this.snapCanvas.height > 0) {
        const docX = viewX;
        const docY = viewY + window.scrollY;
        const sx = docX * this.capDpr;
        const sy = docY * this.capDpr;
        const sw = viewW * this.capDpr;
        const sh = viewH * this.capDpr;
        const clipX = Math.max(0, sx);
        const clipY = Math.max(0, sy);
        const clipR = Math.min(this.snapCanvas.width, sx + sw);
        const clipB = Math.min(this.snapCanvas.height, sy + sh);
        if (clipR > clipX && clipB > clipY) {
          const dx = ((clipX - sx) / sw) * w;
          const dy = ((clipY - sy) / sh) * h;
          const dw = ((clipR - clipX) / sw) * w;
          const dh = ((clipB - clipY) / sh) * h;
          targetCtx.drawImage(this.snapCanvas, clipX, clipY, clipR - clipX, clipB - clipY, dx, dy, dw, dh);
        }
      } else {
        // Immediate deterministic geometry paint before first SVG foreignObject resolves
        if (includeDom) this.paintQuickDomFallback(targetCtx, viewX, viewY, viewW, viewH, dpr);
      }
    },

    paintQuickDomFallback(ctx, viewX, viewY, viewW, viewH, dpr) {
      const dark = isDarkMode();
      const cards = document.querySelectorAll('.view.active .card, .view.active .scan-cta, .view.active .pill-toggle, .view.active .mood-btn, .view.active .field');
      ctx.save();
      ctx.scale(dpr, dpr);
      for (const el of cards) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.right < viewX || r.left > viewX + viewW || r.bottom < viewY || r.top > viewY + viewH) continue;
        const rx = r.left - viewX;
        const ry = r.top - viewY;
        const isCta = el.classList.contains('scan-cta');
        ctx.fillStyle = isCta
          ? (dark ? 'rgba(56, 178, 122, 0.22)' : 'rgba(18, 94, 60, 0.16)')
          : (dark ? 'rgba(26, 33, 30, 0.90)' : 'rgba(255, 255, 255, 0.92)');
        ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(18, 94, 60, 0.16)';
        ctx.lineWidth = 1;
        roundRectPath(ctx, rx, ry, r.width, r.height, 14);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    },

    scheduleCapture(delayMs = 80) {
      if (!enabled || prefersForcedColors()) return;
      clearTimeout(this.captureTimer);
      this.captureTimer = setTimeout(() => { this.captureNow(); }, delayMs);
    },

    async captureNow() {
      if (!enabled || prefersForcedColors()) return;
      if (this.capturing) {
        this.dirtyAgain = true;
        return;
      }
      const shell = document.querySelector('.shell');
      if (!shell) return;

      this.capturing = true;
      const mySeq = ++this.seq;
      try {
        const docW = Math.max(320, document.documentElement.clientWidth || window.innerWidth || 390);
        const docH = Math.max(
          window.innerHeight || 844,
          Math.min(3400, Math.ceil(shell.offsetTop + shell.scrollHeight + 120)),
        );
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);

        const clone = this.prepareCloneTree();
        if (!clone) return;

        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('xmlns', SVG_NS);
        svg.setAttribute('width', String(docW));
        svg.setAttribute('height', String(docH));

        const fo = document.createElementNS(SVG_NS, 'foreignObject');
        fo.setAttribute('x', '0');
        fo.setAttribute('y', '0');
        fo.setAttribute('width', String(docW));
        fo.setAttribute('height', String(docH));

        const htmlEl = document.createElementNS(XHTML_NS, 'html');
        htmlEl.setAttribute('lang', document.documentElement.lang || 'es');
        htmlEl.setAttribute('data-mode', document.documentElement.dataset.mode || 'dark');
        if (document.documentElement.dataset.theme) {
          htmlEl.setAttribute('data-theme', document.documentElement.dataset.theme);
        }

        const headEl = document.createElementNS(XHTML_NS, 'head');
        const styleEl = document.createElementNS(XHTML_NS, 'style');
        styleEl.textContent = `${this.collectSameOriginCss()}\n*,*::before,*::after{animation:none!important;transition:none!important;}\nhtml,body{margin:0!important;padding:0!important;background:transparent!important;width:${docW}px!important;height:${docH}px!important;overflow:hidden!important;}\nbody{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif!important;}\n.topbar{position:static!important;visibility:hidden!important;pointer-events:none!important;}\n.aurora,.tabbar,.modal,.chat-fab,.chat-panel,.toast,.lg-bar-canvas,.lg-pill-canvas,.lg-el-canvas{display:none!important;}`;
        headEl.appendChild(styleEl);

        const bodyEl = document.createElementNS(XHTML_NS, 'body');
        if (document.body.dataset.mode) bodyEl.setAttribute('data-mode', document.body.dataset.mode);
        if (document.body.dataset.theme) bodyEl.setAttribute('data-theme', document.body.dataset.theme);
        bodyEl.appendChild(clone);

        htmlEl.appendChild(headEl);
        htmlEl.appendChild(bodyEl);
        fo.appendChild(htmlEl);
        svg.appendChild(fo);

        const svgStr = new XMLSerializer().serializeToString(svg);
        const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgStr)}`;

        const img = new Image();
        img.decoding = 'async';
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = dataUri;
        });

        if (!enabled || mySeq !== this.seq) return;
        const cw = Math.max(2, Math.round(docW * dpr));
        const ch = Math.max(2, Math.round(docH * dpr));
        if (this.snapCanvas.width !== cw || this.snapCanvas.height !== ch) {
          this.snapCanvas.width = cw;
          this.snapCanvas.height = ch;
        }
        const sCtx = this.snapCanvas.getContext('2d');
        sCtx.setTransform(1, 0, 0, 1, 0, 0);
        sCtx.clearRect(0, 0, cw, ch);
        sCtx.drawImage(img, 0, 0, cw, ch);
        this.capDpr = dpr;
        this.docW = docW;
        this.docH = docH;
        onGlobalDirty();
      } catch {
        // Silent fallback: quick geometry painter keeps glass working smoothly
      } finally {
        this.capturing = false;
        if (this.dirtyAgain) {
          this.dirtyAgain = false;
          this.scheduleCapture(60);
        }
      }
    },

    dispose() {
      clearTimeout(this.captureTimer);
      this.seq += 1;
      this.capturing = false;
      this.dirtyAgain = false;
      this.snapCanvas.width = 0;
      this.snapCanvas.height = 0;
    },
  };

  function roundRectPath(ctx, x, y, w, h, r) {
    const cr = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + cr, y);
    ctx.arcTo(x + w, y, x + w, y + h, cr);
    ctx.arcTo(x + w, y + h, x, y + h, cr);
    ctx.arcTo(x, y + h, x, y, cr);
    ctx.arcTo(x, y, x + w, y, cr);
    ctx.closePath();
  }

  /* ── Presets Matching https://liquid-glass.ybouane.com/ ────────────────── */
  function getBarConfig(cssH) {
    const dark = isDarkMode();
    const radius = Math.round(cssH * 0.5);
    return dark
      ? {
          blurAmount: 0.12,
          refraction: 1.05,
          chromAberration: 0.06,
          edgeHighlight: 0.30,
          specular: 0.22,
          fresnel: 1.0,
          distortion: 0.0,
          cornerRadius: radius,
          zRadius: 24,
          opacity: 1.0,
          saturation: 0.10,
          tintStrength: 0.14,
          brightness: -0.08,
          shadowOpacity: 0.38,
          shadowSpread: 14,
          shadowOffsetY: 3,
          bevelMode: 0,
        }
      : {
          blurAmount: 0.10,
          refraction: 1.05,
          chromAberration: 0.06,
          edgeHighlight: 0.36,
          specular: 0.22,
          fresnel: 1.0,
          distortion: 0.0,
          cornerRadius: radius,
          zRadius: 24,
          opacity: 1.0,
          saturation: 0.06,
          tintStrength: 0.16,
          brightness: -0.04,
          shadowOpacity: 0.22,
          shadowSpread: 12,
          shadowOffsetY: 3,
          bevelMode: 0,
        };
  }

  function getIndicatorConfig(cssH, scrubActive = false) {
    const dark = isDarkMode();
    const radius = Math.round(cssH * 0.5);
    return {
      blurAmount: 0.0,
      refraction: scrubActive ? 0.90 : 0.72,
      chromAberration: scrubActive ? 0.07 : 0.05,
      edgeHighlight: scrubActive ? 0.30 : 0.22,
      specular: 0.0,
      fresnel: 1.0,
      distortion: 0.0,
      cornerRadius: radius,
      zRadius: scrubActive ? 18 : 16,
      opacity: 1.0,
      saturation: 0.04,
      tintStrength: 0.0,
      brightness: dark ? (scrubActive ? 0.08 : 0.05) : 0.0,
      shadowOpacity: scrubActive ? (dark ? 0.38 : 0.26) : (dark ? 0.25 : 0.18),
      shadowSpread: scrubActive ? 12 : 8,
      shadowOffsetY: scrubActive ? 3 : 1,
      bevelMode: 0,
    };
  }

  /* ── Paint Live Tab Icons & Labels Into Pill Scene For Real Refraction ─── */
  function drawSvgSymbolToCtx(ctx, symId, dx, dy, dw, dh, strokeColor) {
    const sym = document.getElementById(symId);
    if (!sym) return;
    const vb = (sym.getAttribute('viewBox') || '0 0 24 24').trim().split(/[\s,]+/).map(Number);
    const vw = vb[2] || 24;
    const vh = vb[3] || 24;
    ctx.save();
    ctx.translate(dx, dy);
    ctx.scale(dw / vw, dh / vh);
    ctx.strokeStyle = strokeColor;
    ctx.fillStyle = 'none';
    ctx.lineWidth = 1.75;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const child of sym.children) {
      const tag = child.tagName?.toLowerCase();
      if (tag === 'path') {
        const d = child.getAttribute('d');
        if (d && typeof Path2D !== 'undefined') ctx.stroke(new Path2D(d));
      } else if (tag === 'circle') {
        ctx.beginPath();
        ctx.arc(
          Number(child.getAttribute('cx') || 0),
          Number(child.getAttribute('cy') || 0),
          Number(child.getAttribute('r') || 0),
          0,
          Math.PI * 2,
        );
        ctx.stroke();
      } else if (tag === 'rect') {
        ctx.beginPath();
        ctx.rect(
          Number(child.getAttribute('x') || 0),
          Number(child.getAttribute('y') || 0),
          Number(child.getAttribute('width') || 0),
          Number(child.getAttribute('height') || 0),
        );
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function paintTabButtonsIntoScene(pCtx, pillRect, pillMetrics, dpr) {
    if (!mountedTabbar) return;
    const scaleX = (pillRect.width / Math.max(1, pillMetrics.cssW)) || 1;
    const scaleY = (pillRect.height / Math.max(1, pillMetrics.cssH)) || 1;
    const tabs = mountedTabbar.querySelectorAll('.tab');
    for (const tab of tabs) {
      const tr = tab.getBoundingClientRect();
      if (tr.right < pillRect.left - SHADOW_PAD || tr.left > pillRect.right + SHADOW_PAD) continue;
      const ico = tab.querySelector('svg.ico');
      const useEl = ico?.querySelector('use');
      const label = tab.querySelector('span');
      if (ico && useEl) {
        const ir = ico.getBoundingClientRect();
        const href = useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '';
        const symId = href.startsWith('#') ? href.slice(1) : '';
        if (symId) {
          const ix = ((ir.left - pillRect.left) / scaleX + SHADOW_PAD) * dpr;
          const iy = ((ir.top - pillRect.top) / scaleY + SHADOW_PAD) * dpr;
          const iw = (ir.width / scaleX) * dpr;
          const ih = (ir.height / scaleY) * dpr;
          drawSvgSymbolToCtx(pCtx, symId, ix, iy, iw, ih, getComputedStyle(ico).color);
        }
      }
      if (label && label.textContent) {
        const lr = label.getBoundingClientRect();
        const cs = getComputedStyle(label);
        const lx = ((lr.left + lr.width * 0.5 - pillRect.left) / scaleX + SHADOW_PAD) * dpr;
        const ly = ((lr.top + lr.height * 0.5 - pillRect.top) / scaleY + SHADOW_PAD) * dpr;
        const fs = (parseFloat(cs.fontSize) || 11) * dpr;
        pCtx.save();
        pCtx.font = `${cs.fontWeight || '600'} ${fs}px system-ui, -apple-system, sans-serif`;
        pCtx.fillStyle = cs.color;
        pCtx.textAlign = 'center';
        pCtx.textBaseline = 'middle';
        pCtx.fillText(label.textContent.trim(), lx, ly);
        pCtx.restore();
      }
    }
  }

  /* ── Dock + Sliding Indicator Orchestrator ─────────────────────────────── */
  const renderer = new GlassRenderer();
  const sceneBarCanvas = document.createElement('canvas');
  const scenePillCanvas = document.createElement('canvas');

  let mountedTabbar = null;
  let barCanvas = null;
  let pillEl = null;
  let pillCanvas = null;
  let globalDirty = true;
  let pillAnimatingUntil = 0;
  let rafId = 0;
  let lastSizeKey = '';
  let lastRenderKey = '';

  function syncCanvasLayout(canvas, el, dpr) {
    const cssW = Math.round(el.offsetWidth);
    const cssH = Math.round(el.offsetHeight);
    if (cssW <= 0 || cssH <= 0) return null;
    const totalW = cssW + SHADOW_PAD * 2;
    const totalH = cssH + SHADOW_PAD * 2;
    const pxW = Math.round(totalW * dpr);
    const pxH = Math.round(totalH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    canvas.style.left = `${-SHADOW_PAD}px`;
    canvas.style.top = `${-SHADOW_PAD}px`;
    canvas.style.width = `${totalW}px`;
    canvas.style.height = `${totalH}px`;
    return { cssW, cssH, totalW, totalH, pxW, pxH };
  }

  function onGlobalDirty() {
    globalDirty = true;
    scheduleFrame();
  }

  function startPillTransition(ms = 380) {
    pillAnimatingUntil = Math.max(pillAnimatingUntil, performance.now() + ms);
    globalDirty = true;
    scheduleFrame();
  }

  function scheduleFrame() {
    if (!enabled || !mountedTabbar || rafId) return;
    rafId = requestAnimationFrame(renderFrame);
  }

  function renderFrame(now) {
    rafId = 0;
    if (!enabled || !mountedTabbar || prefersForcedColors()) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const barRect = mountedTabbar.getBoundingClientRect();
    const sizeKey = `${mountedTabbar.offsetWidth}x${mountedTabbar.offsetHeight}:${dpr}`;
    if (sizeKey !== lastSizeKey) {
      lastSizeKey = sizeKey;
      renderer.flushSize();
      globalDirty = true;
    }

    const barMetrics = syncCanvasLayout(barCanvas, mountedTabbar, dpr);
    if (!barMetrics) return;

    const isAnimatingPill = now < pillAnimatingUntil;
    const indIdx = pillEl?.dataset?.index || '0';
    const renderKey = `${Math.round(barRect.left)}:${Math.round(barRect.top)}:${Math.round(window.scrollY)}:${isDarkMode() ? 'd' : 'l'}:${indIdx}:${isAnimatingPill ? Math.round(now) : 's'}`;

    if (globalDirty || renderKey !== lastRenderKey || isAnimatingPill) {
      globalDirty = false;
      lastRenderKey = renderKey;

      // 1. Render Outer Capsule Bar (.tabbar) with real DOM backdrop behind it
      if (sceneBarCanvas.width !== barMetrics.pxW || sceneBarCanvas.height !== barMetrics.pxH) {
        sceneBarCanvas.width = barMetrics.pxW;
        sceneBarCanvas.height = barMetrics.pxH;
      }
      const padLeft = barRect.left - SHADOW_PAD;
      const padTop = barRect.top - SHADOW_PAD;
      DomCapture.composeViewportRegion(sceneBarCanvas, padLeft, padTop, barMetrics.totalW, barMetrics.totalH);

      const barCfg = getBarConfig(barMetrics.cssH);
      const uploadedBar = renderer.uploadAndBlur(sceneBarCanvas, barMetrics.pxW, barMetrics.pxH, barCfg.blurAmount);
      const renderedBar = uploadedBar && renderer.renderGlassPanel(barCanvas, barCfg, barMetrics.cssW, barMetrics.cssH, dpr);

      if (renderedBar) {
        document.documentElement.dataset.lgRefract = 'ybouane';
      } else {
        document.documentElement.dataset.lgRefract = 'glass';
        return;
      }

      // 2. Render Nested Sliding Indicator Lens (#tabIndicator) sampling barCanvas + live tab icons!
      if (pillEl && pillCanvas) {
        const pillMetrics = syncCanvasLayout(pillCanvas, pillEl, dpr);
        if (pillMetrics) {
          if (scenePillCanvas.width !== pillMetrics.pxW || scenePillCanvas.height !== pillMetrics.pxH) {
            scenePillCanvas.width = pillMetrics.pxW;
            scenePillCanvas.height = pillMetrics.pxH;
          }
          const pillRect = pillEl.getBoundingClientRect();
          const pCtx = scenePillCanvas.getContext('2d');
          pCtx.setTransform(1, 0, 0, 1, 0, 0);
          pCtx.clearRect(0, 0, pillMetrics.pxW, pillMetrics.pxH);

          // Sample outer bar's rendered canvas directly under indicator (+ SHADOW_PAD crop alignment)
          const sx = ((pillRect.left - SHADOW_PAD) - (barRect.left - SHADOW_PAD)) * dpr;
          const sy = ((pillRect.top - SHADOW_PAD) - (barRect.top - SHADOW_PAD)) * dpr;
          const sw = pillMetrics.pxW;
          const sh = pillMetrics.pxH;
          const cLeft = Math.max(0, sx);
          const cTop = Math.max(0, sy);
          const cRight = Math.min(barCanvas.width, sx + sw);
          const cBottom = Math.min(barCanvas.height, sy + sh);

          // Base fallback behind edges extending near bar rim
          DomCapture.composeViewportRegion(
            scenePillCanvas,
            pillRect.left - SHADOW_PAD,
            pillRect.top - SHADOW_PAD,
            pillMetrics.totalW,
            pillMetrics.totalH,
          );
          if (cRight > cLeft && cBottom > cTop) {
            pCtx.drawImage(
              barCanvas,
              cLeft,
              cTop,
              cRight - cLeft,
              cBottom - cTop,
              cLeft - sx,
              cTop - sy,
              cRight - cLeft,
              cBottom - cTop,
            );
          }

          const pillCfg = getIndicatorConfig(pillMetrics.cssH, Scrub.active);
          if (renderer.uploadAndBlur(scenePillCanvas, pillMetrics.pxW, pillMetrics.pxH, pillCfg.blurAmount)) {
            renderer.renderGlassPanel(pillCanvas, pillCfg, pillMetrics.cssW, pillMetrics.cssH, dpr);
          }
        }
      }
      // 3. Render Extra UI Glass Surfaces (topbar, cards, scan-cta, chat-fab)
      renderExtraSurfaces(dpr);
    }

    if (Scrub.active || performance.now() < pillAnimatingUntil) {
      rafId = requestAnimationFrame(renderFrame);
    }
  }

  /* ── Extra UI Glass Surfaces (Topbar, Cards, CTA, Chat FAB) ────────────── */
  const extraSurfaces = new Map();
  const sceneExtraCanvas = document.createElement('canvas');

  function getExtraConfig(kind, cssH) {
    const dark = isDarkMode();
    if (kind === 'topbar') {
      return {
        blurAmount: 0.18,
        refraction: 0.72,
        chromAberration: 0.04,
        edgeHighlight: dark ? 0.24 : 0.30,
        specular: 0.14,
        fresnel: 0.9,
        distortion: 0.0,
        cornerRadius: 0,
        zRadius: 12,
        opacity: 1.0,
        saturation: 0.08,
        tintStrength: 0.14,
        brightness: dark ? -0.10 : 0.02,
        shadowOpacity: dark ? 0.26 : 0.14,
        shadowSpread: 10,
        shadowOffsetY: 2,
        bevelMode: 0,
      };
    }
    if (kind === 'fab') {
      return {
        blurAmount: 0.06,
        refraction: 0.92,
        chromAberration: 0.06,
        edgeHighlight: 0.34,
        specular: 0.22,
        fresnel: 1.0,
        distortion: 0.0,
        cornerRadius: Math.round(cssH * 0.5),
        zRadius: 16,
        opacity: 1.0,
        saturation: 0.18,
        tintStrength: 0.20,
        brightness: dark ? -0.02 : 0.02,
        shadowOpacity: 0.32,
        shadowSpread: 12,
        shadowOffsetY: 3,
        bevelMode: 0,
      };
    }
    if (kind === 'cta') {
      return {
        blurAmount: 0.16,
        refraction: 0.80,
        chromAberration: 0.05,
        edgeHighlight: dark ? 0.28 : 0.34,
        specular: 0.16,
        fresnel: 1.0,
        distortion: 0.0,
        cornerRadius: 20,
        zRadius: 16,
        opacity: 1.0,
        saturation: 0.10,
        tintStrength: 0.16,
        brightness: dark ? -0.05 : 0.02,
        shadowOpacity: dark ? 0.28 : 0.16,
        shadowSpread: 12,
        shadowOffsetY: 2,
        bevelMode: 0,
      };
    }
    return {
      blurAmount: 0.22,
      refraction: 0.65,
      chromAberration: 0.04,
      edgeHighlight: dark ? 0.20 : 0.28,
      specular: 0.12,
      fresnel: 0.85,
      distortion: 0.0,
      cornerRadius: 22,
      zRadius: 15,
      opacity: 1.0,
      saturation: 0.06,
      tintStrength: 0.12,
      brightness: dark ? -0.06 : 0.03,
      shadowOpacity: dark ? 0.24 : 0.12,
      shadowSpread: 12,
      shadowOffsetY: 2,
      bevelMode: 0,
    };
  }

  function syncExtraSurfaces() {
    if (!enabled || !renderer.gl) return;
    const targets = [];
    const topbar = document.querySelector('.topbar');
    if (topbar) targets.push([topbar, 'topbar']);
    const fab = document.getElementById('chatFab');
    if (fab) targets.push([fab, 'fab']);
    for (const el of document.querySelectorAll('.view.active .hero.glass, .view.active .card.glass, .view.active .scan-card.glass')) {
      targets.push([el, 'card']);
    }
    for (const el of document.querySelectorAll('.view.active .scan-cta.glass')) {
      targets.push([el, 'cta']);
    }

    const wanted = new Set(targets.map(([el]) => el));
    for (const [el, entry] of extraSurfaces) {
      if (!wanted.has(el) || !document.contains(el)) {
        entry.canvas.remove();
        extraSurfaces.delete(el);
      }
    }

    for (const [el, kind] of targets) {
      if (extraSurfaces.has(el)) continue;
      const cv = document.createElement('canvas');
      cv.className = 'lg-el-canvas';
      cv.setAttribute('aria-hidden', 'true');
      cv.style.cssText = 'position:absolute;left:-20px;top:-20px;pointer-events:none;z-index:0;';
      el.insertBefore(cv, el.firstChild);
      extraSurfaces.set(el, { canvas: cv, kind });
    }
  }

  function unmountExtraSurfaces() {
    for (const [, entry] of extraSurfaces) {
      entry.canvas.remove();
    }
    extraSurfaces.clear();
  }

  function renderExtraSurfaces(dpr) {
    syncExtraSurfaces();
    const vh = window.innerHeight || 844;
    for (const [el, entry] of extraSurfaces) {
      if (entry.kind === 'topbar' && !el.classList.contains('is-scrolled')) {
        entry.canvas.style.opacity = '0';
        continue;
      }
      entry.canvas.style.opacity = '1';
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 20 || r.bottom < -24 || r.top > vh + 24) continue;
      const metrics = syncCanvasLayout(entry.canvas, el, dpr);
      if (!metrics) continue;
      if (sceneExtraCanvas.width !== metrics.pxW || sceneExtraCanvas.height !== metrics.pxH) {
        sceneExtraCanvas.width = metrics.pxW;
        sceneExtraCanvas.height = metrics.pxH;
      }
      const includeDom = entry.kind === 'topbar' || entry.kind === 'fab';
      DomCapture.composeViewportRegion(
        sceneExtraCanvas,
        r.left - SHADOW_PAD,
        r.top - SHADOW_PAD,
        metrics.totalW,
        metrics.totalH,
        includeDom,
      );
      if (entry.kind === 'fab') {
        const ctx = sceneExtraCanvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = isDarkMode() ? 'rgba(56, 178, 122, 0.56)' : 'rgba(18, 94, 60, 0.65)';
          ctx.fillRect(0, 0, metrics.pxW, metrics.pxH);
        }
      }
      const cfg = getExtraConfig(entry.kind, metrics.cssH);
      if (renderer.uploadAndBlur(sceneExtraCanvas, metrics.pxW, metrics.pxH, cfg.blurAmount)) {
        renderer.renderGlassPanel(entry.canvas, cfg, metrics.cssW, metrics.cssH, dpr);
      }
    }
  }

  /* ── Interactive Hold-and-Slide Scrub ("mantener y mover") ─────────────── */
  const Scrub = {
    holding: false,
    active: false,
    pointerId: -1,
    startX: 0,
    lastX: 0,
    clampedX: 0,
    holdTimer: 0,
    suppressClickUntil: 0,

    updatePosition(clientX) {
      if (!mountedTabbar || !pillEl) return;
      const barRect = mountedTabbar.getBoundingClientRect();
      const isRtl = getComputedStyle(mountedTabbar).direction === 'rtl';
      const slotW = Math.max(20, pillEl.offsetWidth || (barRect.width - 12) / 5);
      const innerW = Math.max(slotW * 5, mountedTabbar.offsetWidth - 12);
      const maxX = Math.max(0, innerW - slotW);
      const rawX = isRtl
        ? (barRect.right - 6 - clientX - slotW * 0.5)
        : (clientX - barRect.left - 6 - slotW * 0.5);
      this.clampedX = Math.max(0, Math.min(maxX, rawX));
      const vel = Math.min(0.10, Math.abs(clientX - this.lastX) * 0.012);
      this.lastX = clientX;
      const tx = isRtl ? -this.clampedX : this.clampedX;
      pillEl.style.transition = 'none';
      pillEl.style.transform = `translate3d(${tx.toFixed(1)}px, 0, 0) scale(${(1.10 + vel).toFixed(3)}, ${(1.07 - vel * 0.35).toFixed(3)})`;

      const hoverIdx = Math.max(0, Math.min(4, Math.round(this.clampedX / slotW)));
      const tabs = mountedTabbar.querySelectorAll('.tab');
      tabs.forEach((btn, idx) => btn.classList.toggle('active', idx === hoverIdx));
      onGlobalDirty();
    },

    enter(clientX) {
      if (this.active || !mountedTabbar || !pillEl) return;
      this.active = true;
      try { mountedTabbar.setPointerCapture(this.pointerId); } catch { /* ignore */ }
      this.updatePosition(clientX);
    },

    onPointerDown: (e) => {
      if (!enabled || !mountedTabbar || !pillEl || e.button > 0) return;
      Scrub.holding = true;
      Scrub.active = false;
      Scrub.pointerId = e.pointerId;
      Scrub.startX = e.clientX;
      Scrub.lastX = e.clientX;
      clearTimeout(Scrub.holdTimer);
      Scrub.holdTimer = setTimeout(() => {
        if (Scrub.holding && !Scrub.active) Scrub.enter(Scrub.lastX);
      }, 115);
    },

    onPointerMove: (e) => {
      if (!Scrub.holding || e.pointerId !== Scrub.pointerId) return;
      if (!Scrub.active && Math.abs(e.clientX - Scrub.startX) > 5) {
        Scrub.enter(e.clientX);
      } else if (Scrub.active) {
        Scrub.updatePosition(e.clientX);
      }
    },

    onPointerUp: (e) => {
      if (!Scrub.holding || e.pointerId !== Scrub.pointerId) return;
      clearTimeout(Scrub.holdTimer);
      Scrub.holding = false;
      if (Scrub.active && mountedTabbar && pillEl) {
        Scrub.active = false;
        Scrub.suppressClickUntil = performance.now() + 100;
        try { mountedTabbar.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
        const slotW = Math.max(20, pillEl.offsetWidth || 60);
        const targetIdx = Math.max(0, Math.min(4, Math.round(Scrub.clampedX / slotW)));
        pillEl.style.removeProperty('transition');
        pillEl.style.removeProperty('transform');
        const tabs = mountedTabbar.querySelectorAll('.tab');
        const currentIdx = Number.parseInt(pillEl.dataset.index || '0', 10) || 0;
        tabs.forEach((btn, idx) => btn.classList.toggle('active', idx === currentIdx));
        if (tabs[targetIdx] && targetIdx !== currentIdx) {
          tabs[targetIdx].click();
        }
        startPillTransition(420);
      }
    },

    onClickCapture: (e) => {
      if (e.isTrusted && performance.now() < Scrub.suppressClickUntil) {
        e.preventDefault();
        e.stopPropagation();
      }
    },

    attach(el) {
      el.addEventListener('pointerdown', this.onPointerDown);
      el.addEventListener('pointermove', this.onPointerMove);
      el.addEventListener('pointerup', this.onPointerUp);
      el.addEventListener('pointercancel', this.onPointerUp);
      el.addEventListener('click', this.onClickCapture, true);
    },

    detach(el) {
      clearTimeout(this.holdTimer);
      this.holding = false;
      this.active = false;
      el.removeEventListener('pointerdown', this.onPointerDown);
      el.removeEventListener('pointermove', this.onPointerMove);
      el.removeEventListener('pointerup', this.onPointerUp);
      el.removeEventListener('pointercancel', this.onPointerUp);
      el.removeEventListener('click', this.onClickCapture, true);
    },
  };

  /* ── Mount / Unmount / Observers / Toggle Lifecycle ───────────────────── */
  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
        if (!enabled) return;
        DomCapture.scheduleCapture(60);
        onGlobalDirty();
      })
    : null;

  function mount(el) {
    if (!enabled || !el || mountedTabbar === el || prefersForcedColors()) return;
    if (!renderer.init()) {
      document.documentElement.dataset.lgRefract = 'glass';
      document.documentElement.dataset.lgStatus = 'fallback-css';
      return;
    }

    mountedTabbar = el;
    el.style.overflow = 'visible';

    barCanvas = document.createElement('canvas');
    barCanvas.className = 'lg-bar-canvas';
    barCanvas.setAttribute('aria-hidden', 'true');
    barCanvas.style.cssText = 'position:absolute;left:-20px;top:-20px;pointer-events:none;z-index:0;';
    el.insertBefore(barCanvas, el.firstChild);

    pillEl = el.querySelector('.tab-indicator');
    if (pillEl) {
      pillEl.style.overflow = 'visible';
      pillCanvas = document.createElement('canvas');
      pillCanvas.className = 'lg-pill-canvas';
      pillCanvas.setAttribute('aria-hidden', 'true');
      pillCanvas.style.cssText = 'position:absolute;left:-20px;top:-20px;pointer-events:none;z-index:0;';
      pillEl.insertBefore(pillCanvas, pillEl.firstChild);
    }

    Scrub.attach(el);
    ro?.observe(el);
    const mainEl = document.getElementById('main');
    if (mainEl) ro?.observe(mainEl);

    document.documentElement.dataset.lgRefract = 'ybouane';
    document.documentElement.dataset.lgStatus = 'webgl1-ybouane';

    syncExtraSurfaces();
    onGlobalDirty();
    DomCapture.scheduleCapture(30);
  }

  function unmount() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    ro?.disconnect();
    unmountExtraSurfaces();
    if (barCanvas) {
      barCanvas.remove();
      barCanvas = null;
    }
    if (pillCanvas) {
      pillCanvas.remove();
      pillCanvas = null;
    }
    if (pillEl) {
      pillEl.style.removeProperty('overflow');
      pillEl.style.removeProperty('transition');
      pillEl.style.removeProperty('transform');
      pillEl = null;
    }
    if (mountedTabbar) {
      Scrub.detach(mountedTabbar);
      mountedTabbar.style.removeProperty('overflow');
      mountedTabbar = null;
    }
    lastSizeKey = '';
    lastRenderKey = '';
  }

  function refreshAll() {
    if (!enabled) return;
    DomCapture.cachedCss = null;
    DomCapture.scheduleCapture(50);
    onGlobalDirty();
  }

  function applyEnabledState(nextEnabled) {
    enabled = Boolean(nextEnabled);
    try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* ignore */ }
    document.documentElement.dataset.liquidGlass = enabled ? 'on' : 'off';

    if (!enabled || prefersForcedColors()) {
      unmount();
      DomCapture.dispose();
      renderer.dispose();
      document.documentElement.dataset.lgRefract = 'none';
      document.documentElement.dataset.lgStatus = prefersForcedColors() ? 'forced-colors' : 'disabled';
      return false;
    }

    const tb = document.querySelector(SELECTOR);
    if (tb) mount(tb);
    return Boolean(renderer.gl);
  }

  window.addEventListener('scroll', () => {
    if (!enabled || prefersForcedColors()) return;
    globalDirty = true;
    scheduleFrame();
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (!enabled) return;
    DomCapture.scheduleCapture(80);
    onGlobalDirty();
  }, { passive: true });

  const attrObs = new MutationObserver((muts) => {
    if (!enabled) return;
    let shouldSnap = false;
    for (const m of muts) {
      if (m.type === 'attributes' && m.attributeName === 'data-index' && m.target.classList?.contains('tab-indicator')) {
        startPillTransition(prefersRM() ? 40 : 400);
        continue;
      }
      if (m.target === document.documentElement || m.target === document.body) {
        shouldSnap = true;
      }
    }
    if (shouldSnap) {
      DomCapture.scheduleCapture(40);
      onGlobalDirty();
    }
  });

  const mainMutObs = new MutationObserver(() => {
    if (!enabled || !mountedTabbar) return;
    DomCapture.scheduleCapture(120);
  });

  function boot() {
    applyEnabledState(readEnabledPref());
    attrObs.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-index', 'data-theme', 'data-mode'],
    });
    attrObs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-mode', 'data-theme'],
    });
    const mainEl = document.getElementById('main');
    if (mainEl) {
      mainMutObs.observe(mainEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'hidden', 'style'],
      });
    }
    window.addEventListener('hashchange', () => {
      DomCapture.scheduleCapture(90);
      startPillTransition(360);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  const api = {
    mount,
    unmount,
    refreshAll,
    isEnabled: () => enabled,
    setEnabled: applyEnabledState,
    getStats: () => ({
      enabled,
      refraction: document.documentElement.dataset.lgRefract || 'none',
      engine: !enabled ? 'material-you' : (renderer.gl ? 'webgl-ybouane' : 'css-fallback'),
      activeLenses: (mountedTabbar ? 2 : 0) + extraSurfaces.size,
      contextType: enabled && renderer.gl ? 'webgl1' : 'none',
    }),
  };

  window.NutriScanGlass = api;
  return api;
})();

export default LG;
