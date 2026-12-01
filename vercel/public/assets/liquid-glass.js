/**
 * NutriScan AI — WebGL2 Optical Liquid Glass Engine (Tab Bar Only + Low-Spec Toggle)
 *
 * Applies real GPU Snell refraction, R/G/B chromatic dispersion, Fresnel rim
 * catchlights, and a liquid-drop metaball pill exclusively to `.tabbar` (the bottom
 * section switcher), keeping `.topbar`, cards, and panels serene and glare-free.
 *
 * Users on low-spec hardware can toggle Liquid Glass off (`nutriscan_liquid_glass=off`),
 * disposing WebGL resources completely and switching `.tabbar` to lightweight Material You.
 */

const LG = (() => {
  'use strict';

  const STORAGE_KEY = 'nutriscan_liquid_glass';
  const SELECTOR = '.tabbar';

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const prefersForcedColors = () => window.matchMedia?.('(forced-colors: active)').matches;
  const isDarkMode = () => document.documentElement.dataset.mode !== 'light';

  function readEnabledPref() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'off' || saved === '0' || saved === 'false') return false;
    } catch { /* private mode */ }
    return true;
  }

  let enabled = readEnabledPref();

  const VERT_SRC = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  const GLASS_FRAG = `
    precision highp float;
    varying vec2 vUv;

    uniform vec2 uSize;          // CSS px of .tabbar
    uniform vec4 uRect;          // (left, top, width, height) in CSS px
    uniform vec2 uViewport;      // (innerWidth, innerHeight) in CSS px
    uniform float uRadius;       // border-radius in CSS px
    uniform float uTime;
    uniform float uDark;
    uniform float uScroll;
    uniform vec2 uPointer;       // normalized pointer inside element (0..1)
    uniform vec4 uPill;          // active tab pill (cx, cy, halfW, halfH) in local px
    uniform float uPillActive;
    uniform float uPillStretch;  // spring velocity stretch factor (0..1)
    uniform sampler2D uSceneTex; // offscreen DOM backdrop under .tabbar
    uniform float uHasSceneTex;

    float sdRoundBox(vec2 p, vec2 b, float r) {
      vec2 q = abs(p) - b + r;
      return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    }

    vec2 calcNormal2D(vec2 p, vec2 b, float r) {
      float eps = 1.25;
      float dx = sdRoundBox(p + vec2(eps, 0.0), b, r) - sdRoundBox(p - vec2(eps, 0.0), b, r);
      float dy = sdRoundBox(p + vec2(0.0, eps), b, r) - sdRoundBox(p - vec2(0.0, eps), b, r);
      vec2 g = vec2(dx, dy);
      float len = length(g);
      return len > 0.0001 ? g / len : vec2(0.0);
    }

    vec3 sampleScene(vec2 screenUv, float blurPx) {
      vec2 suv = clamp(screenUv, vec2(0.002), vec2(0.998));
      vec2 texUv = vec2(suv.x, 1.0 - suv.y);
      vec3 base = uDark > 0.5
        ? mix(vec3(0.055, 0.070, 0.065), vec3(0.095, 0.145, 0.125), 0.5 + 0.5 * sin(suv.x * 3.2 + uScroll * 1.6))
        : mix(vec3(0.945, 0.960, 0.953), vec3(0.86, 0.92, 0.89), 0.5 + 0.5 * cos(suv.x * 2.8 + uScroll * 1.4));

      if (uHasSceneTex < 0.5) return base;

      vec3 scene = texture2D(uSceneTex, texUv).rgb;
      if (blurPx > 0.25) {
        vec2 off = vec2(blurPx) / max(uViewport, vec2(1.0));
        vec3 acc = scene * 0.28;
        acc += texture2D(uSceneTex, clamp(texUv + vec2( off.x,  off.y), 0.002, 0.998)).rgb * 0.18;
        acc += texture2D(uSceneTex, clamp(texUv + vec2(-off.x,  off.y), 0.002, 0.998)).rgb * 0.18;
        acc += texture2D(uSceneTex, clamp(texUv + vec2( off.x, -off.y), 0.002, 0.998)).rgb * 0.18;
        acc += texture2D(uSceneTex, clamp(texUv + vec2(-off.x, -off.y), 0.002, 0.998)).rgb * 0.18;
        scene = acc;
      }
      return mix(base, scene, 0.88);
    }

    void main() {
      vec2 localPx = vec2(vUv.x * uSize.x, (1.0 - vUv.y) * uSize.y);
      vec2 halfSize = uSize * 0.5;
      vec2 p = localPx - halfSize;
      float r = clamp(uRadius, 4.0, min(halfSize.x, halfSize.y));

      float dist = sdRoundBox(p, halfSize, r);
      float mask = 1.0 - smoothstep(-0.8, 1.2, dist);
      if (mask <= 0.001) discard;

      float depth = max(0.0, -dist);
      float bezel = min(20.0, min(halfSize.x, halfSize.y) * 0.56);
      float tBevel = clamp(1.0 - depth / max(bezel, 1.0), 0.0, 1.0);

      // Thick convex glass meniscus around the bar perimeter
      vec2 n2d = calcNormal2D(p, halfSize, r);
      float rimSlope = pow(sin(tBevel * 1.5707963), 1.32) * 0.95;
      vec2 dome = (p / max(halfSize, vec2(1.0))) * 0.065;
      vec2 xySlope = n2d * rimSlope + dome * (1.0 - tBevel * 0.65);

      // Liquid-drop metaball meniscus on the active navigation pill
      float pillLip = 0.0;
      float pillCore = 0.0;
      if (uPillActive > 0.5) {
        vec2 pp = localPx - uPill.xy;
        vec2 pb = uPill.zw * vec2(1.0 + uPillStretch * 0.16, 1.0 - uPillStretch * 0.08);
        float pr = max(6.0, min(pb.x, pb.y) * 0.78);
        float pDist = sdRoundBox(pp, pb, pr);
        float pDepth = max(0.0, -pDist);
        float pBezel = min(13.0, min(pb.x, pb.y) * 0.58);
        float pt = clamp(1.0 - pDepth / max(pBezel, 1.0), 0.0, 1.0);
        if (pDist < 3.0) {
          vec2 pn = calcNormal2D(pp, pb, pr);
          float pMask = 1.0 - smoothstep(-1.5, 2.5, pDist);
          xySlope += pn * pow(sin(pt * 1.5707963), 1.35) * 0.64 * pMask;
          pillLip = pow(pt, 1.6) * pMask;
          pillCore = pMask * (1.0 - pt * 0.22);
        }
      }

      vec3 normal = normalize(vec3(xySlope.x, -xySlope.y, 0.50));
      vec3 viewDir = vec3(0.0, 0.0, 1.0);

      // Physical Snell refraction + R/G/B chromatic dispersion
      vec3 incident = vec3(0.0, 0.0, -1.0);
      vec3 refR = refract(incident, normal, 1.0 / 1.43);
      vec3 refG = refract(incident, normal, 1.0 / 1.52);
      vec3 refB = refract(incident, normal, 1.0 / 1.64);

      vec2 baseScreenUv = (uRect.xy + localPx) / max(uViewport, vec2(1.0));
      float refractScale = mix(0.025, 0.105, clamp(tBevel + pillLip * 0.8, 0.0, 1.0));
      vec2 uvR = baseScreenUv + refR.xy * refractScale * 1.24;
      vec2 uvG = baseScreenUv + refG.xy * refractScale * 1.00;
      vec2 uvB = baseScreenUv + refB.xy * refractScale * 0.76;

      float blurAmt = mix(4.2, 0.9, tBevel);
      vec3 refracted = vec3(
        sampleScene(uvR, blurAmt).r,
        sampleScene(uvG, blurAmt).g,
        sampleScene(uvB, blurAmt).b
      );

      float luma = dot(refracted, vec3(0.299, 0.587, 0.114));
      refracted = mix(vec3(luma), refracted, 1.42);

      // Schlick Fresnel + Dual Specular Glints
      float cosTheta = clamp(dot(normal, viewDir), 0.0, 1.0);
      float fresnel = 0.06 + 0.94 * pow(1.0 - cosTheta, 3.0);

      vec3 keyLight = normalize(vec3(-0.42, 0.68, 0.60));
      float specKey = pow(max(dot(normal, normalize(keyLight + viewDir)), 0.0), 40.0);

      vec2 ptrVec = vec2(uPointer.x, 1.0 - uPointer.y) - vUv;
      vec3 ptrLight = normalize(vec3(ptrVec * 2.1, 0.58));
      float specPtr = pow(max(dot(normal, normalize(ptrLight + viewDir)), 0.0), 26.0) * exp(-length(ptrVec) * 2.0);

      vec3 tintRim = uDark > 0.5
        ? mix(vec3(0.55, 1.0, 0.85), vec3(0.76, 0.91, 1.0), 0.5 + 0.5 * n2d.x)
        : vec3(1.0);

      float caustic = exp(-length(ptrVec) * 2.4) * (uDark > 0.5 ? 0.11 : 0.25);

      vec3 glassColor = refracted;
      if (uDark > 0.5) {
        glassColor *= 0.92;
        glassColor += vec3(0.07, 0.11, 0.09) * 0.24;
      } else {
        glassColor = mix(glassColor, vec3(0.97, 0.99, 0.98), 0.28);
      }

      float rimGlow = fresnel * (uDark > 0.5 ? 0.46 : 0.72) * smoothstep(0.0, 0.85, tBevel);
      glassColor += tintRim * (rimGlow + specKey * (uDark > 0.5 ? 0.52 : 0.76) + specPtr * 0.54);
      glassColor += vec3(0.26, 0.84, 0.58) * (caustic + pillLip * 0.44 + pillCore * 0.11);

      float borderLine = 1.0 - smoothstep(0.3, 1.7, depth);
      float directionalBorder = 0.45 + 0.55 * clamp(dot(normalize(vec2(-0.5, -0.8)), n2d) * 0.5 + 0.5, 0.0, 1.0);
      glassColor += tintRim * borderLine * directionalBorder * (uDark > 0.5 ? 0.46 : 0.84);

      float coreAlpha = uDark > 0.5 ? 0.28 : 0.34;
      float bevelAlpha = mix(coreAlpha, 0.92, pow(tBevel, 1.45));
      float finalAlpha = clamp(max(bevelAlpha, clamp(borderLine * 0.86 + specPtr * 0.6 + pillLip * 0.78, 0.0, 0.96)), 0.0, 1.0);

      gl_FragColor = vec4(glassColor * finalAlpha, finalAlpha * mask);
    }
  `;

  let lastGlError = '';

  function compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      lastGlError = gl.getShaderInfoLog(sh) || 'shader compile failed';
      console.warn('[nutriscan-lg] shader compile error:', lastGlError);
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      lastGlError = gl.getProgramInfoLog(prog) || 'program link failed';
      console.warn('[nutriscan-lg] program link error:', lastGlError);
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  /* ── On-demand DOM Scene Sampler for .tabbar Backdrop ─────── */
  const SceneSampler = {
    canvas: document.createElement('canvas'),
    ctx: null,
    dirty: true,
    lastCapture: 0,
    scale: 0.28,

    init() {
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.resize();
    },

    resize() {
      const vw = Math.max(320, window.innerWidth || 390);
      const vh = Math.max(480, window.innerHeight || 844);
      this.scale = Math.min(0.28, 320 / vw);
      this.canvas.width = Math.max(100, Math.round(vw * this.scale));
      this.canvas.height = Math.max(150, Math.round(vh * this.scale));
      this.dirty = true;
    },

    capture() {
      if (!this.ctx) this.init();
      const now = performance.now();
      if (!this.dirty && now - this.lastCapture < 64) return false;
      this.dirty = false;
      this.lastCapture = now;

      const ctx = this.ctx;
      const s = this.scale;
      const W = this.canvas.width;
      const H = this.canvas.height;
      const dark = isDarkMode();

      ctx.fillStyle = dark ? '#0E1110' : '#F4F6F5';
      ctx.fillRect(0, 0, W, H);

      const blocks = document.querySelectorAll('.hero, .card, .btn-primary, .macro, .meal-row, .ring, .scan-cta, .empty-card');
      for (const el of blocks) {
        if (el.closest('[hidden]') || el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.bottom < window.innerHeight - 170 || r.top > window.innerHeight) continue;

        const x = r.left * s;
        const y = r.top * s;
        const w = r.width * s;
        const h = r.height * s;

        if (el.classList.contains('btn-primary')) {
          ctx.fillStyle = dark ? '#38B27A' : '#125E3C';
          ctx.fillRect(x, y, w, h);
        } else if (el.classList.contains('ring')) {
          ctx.strokeStyle = dark ? '#38B27A' : '#125E3C';
          ctx.lineWidth = Math.max(2, 10 * s);
          ctx.beginPath();
          ctx.arc(x + w * 0.5, y + h * 0.5, Math.min(w, h) * 0.4, 0, Math.PI * 1.45);
          ctx.stroke();
        } else {
          ctx.fillStyle = dark ? 'rgba(28, 36, 33, 0.92)' : 'rgba(255, 255, 255, 0.92)';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = dark ? 'rgba(56, 178, 122, 0.25)' : 'rgba(18, 94, 60, 0.2)';
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, w, h);
        }
      }
      return true;
    },
  };

  /* ── Shared Offscreen WebGL2 Renderer (with clean dispose) ─ */
  const SharedWebGL = {
    canvas: null,
    gl: null,
    prog: null,
    buf: null,
    sceneTex: null,
    uniforms: null,
    failed: false,

    init() {
      if (this.gl) return true;
      if (this.failed) return false;
      const cv = document.createElement('canvas');
      const opts = { alpha: true, premultipliedAlpha: true, antialias: true, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: false };
      const gl = cv.getContext('webgl2', opts) || cv.getContext('webgl', opts);
      if (!gl) {
        this.failed = true;
        document.documentElement.dataset.lgStatus = 'no-webgl-ctx';
        return false;
      }
      const prog = createProgram(gl, VERT_SRC, GLASS_FRAG);
      if (!prog) {
        this.failed = true;
        document.documentElement.dataset.lgStatus = `glass-shader-err:${lastGlError.slice(0, 80)}`;
        return false;
      }

      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      this.canvas = cv;
      this.gl = gl;
      this.prog = prog;
      this.buf = buf;
      this.sceneTex = tex;
      this.uniforms = {
        size: gl.getUniformLocation(prog, 'uSize'),
        rect: gl.getUniformLocation(prog, 'uRect'),
        viewport: gl.getUniformLocation(prog, 'uViewport'),
        radius: gl.getUniformLocation(prog, 'uRadius'),
        time: gl.getUniformLocation(prog, 'uTime'),
        dark: gl.getUniformLocation(prog, 'uDark'),
        scroll: gl.getUniformLocation(prog, 'uScroll'),
        pointer: gl.getUniformLocation(prog, 'uPointer'),
        pill: gl.getUniformLocation(prog, 'uPill'),
        pillActive: gl.getUniformLocation(prog, 'uPillActive'),
        pillStretch: gl.getUniformLocation(prog, 'uPillStretch'),
        sceneTex: gl.getUniformLocation(prog, 'uSceneTex'),
        hasSceneTex: gl.getUniformLocation(prog, 'uHasSceneTex'),
      };
      return true;
    },

    dispose() {
      const gl = this.gl;
      if (!gl) return;
      try {
        if (this.sceneTex) gl.deleteTexture(this.sceneTex);
        if (this.buf) gl.deleteBuffer(this.buf);
        if (this.prog) gl.deleteProgram(this.prog);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch { /* ignore */ }
      this.gl = null;
      this.prog = null;
      this.buf = null;
      this.sceneTex = null;
      this.uniforms = null;
      this.canvas = null;
      this.failed = false;
    },

    renderLens(targetCtx, params) {
      if (!this.init()) return false;
      const { cw, ch, W, H, rect, radius, ptrX, ptrY, pill, pillActive, pillStretch, timeSec, scrollNorm } = params;
      if (cw <= 0 || ch <= 0) return false;

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }

      const gl = this.gl;
      if (SceneSampler.capture()) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, SceneSampler.canvas);
      }

      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.prog);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.uniform1i(this.uniforms.sceneTex, 0);
      gl.uniform1f(this.uniforms.hasSceneTex, 1.0);

      gl.uniform2f(this.uniforms.size, W, H);
      gl.uniform4f(this.uniforms.rect, rect.left, rect.top, W, H);
      gl.uniform2f(this.uniforms.viewport, window.innerWidth || 390, window.innerHeight || 844);
      gl.uniform1f(this.uniforms.radius, radius);
      gl.uniform1f(this.uniforms.time, timeSec);
      gl.uniform1f(this.uniforms.dark, isDarkMode() ? 1.0 : 0.0);
      gl.uniform1f(this.uniforms.scroll, scrollNorm);
      gl.uniform2f(this.uniforms.pointer, ptrX, ptrY);
      gl.uniform4f(this.uniforms.pill, pill.cx, pill.cy, pill.hw, pill.hh);
      gl.uniform1f(this.uniforms.pillActive, pillActive ? 1.0 : 0.0);
      gl.uniform1f(this.uniforms.pillStretch, pillStretch);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      targetCtx.setTransform(1, 0, 0, 1, 0, 0);
      targetCtx.clearRect(0, 0, cw, ch);
      targetCtx.drawImage(this.canvas, 0, 0, cw, ch, 0, 0, cw, ch);
      return true;
    },
  };

  function roundRectPath(ctx, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, w, h, cr);
    } else {
      ctx.moveTo(x + cr, y);
      ctx.arcTo(x + w, y, x + w, y + h, cr);
      ctx.arcTo(x + w, y + h, x, y + h, cr);
      ctx.arcTo(x, y + h, x, y, cr);
      ctx.arcTo(x, y, x + w, y, cr);
      ctx.closePath();
    }
  }

  /* ── Tab Bar Optical Glass Lens ──────────────────────────── */
  class GlassLens {
    constructor(el) {
      this.el = el;
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d');
      this.lgX = 0.25;
      this.lgY = 0.14;
      this.alive = true;
      this.raf = 0;
      this.pillCx = 0;
      this.pillTargetCx = 0;
      this.pillStretch = 0;
      this.scrollNorm = 0;
      this.startTime = performance.now();

      Object.assign(this.canvas.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        borderRadius: 'inherit',
        pointerEvents: 'none',
        zIndex: '0',
      });
      this.canvas.className = 'lg-gl-canvas';
      this.canvas.setAttribute('aria-hidden', 'true');

      this.el.insertBefore(this.canvas, this.el.firstChild);
      this.scheduleDraw();
    }

    setPointer(clientX, clientY) {
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const nx = Math.max(-0.2, Math.min(1.2, (clientX - r.left) / r.width));
      const ny = Math.max(-0.2, Math.min(1.2, (clientY - r.top) / r.height));
      if (Math.abs(nx - this.lgX) > 0.006 || Math.abs(ny - this.lgY) > 0.006) {
        this.lgX = nx;
        this.lgY = ny;
        this.scheduleDraw();
      }
    }

    onResize() {
      this.scheduleDraw();
    }

    scheduleDraw() {
      if (!this.alive || this.raf || !enabled) return;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.draw();
      });
    }

    drawFallback2D(W, H, br) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const dark = isDarkMode();
      ctx.save();
      roundRectPath(ctx, 0.75, 0.75, Math.max(0, W - 1.5), Math.max(0, H - 1.5), Math.max(0, br - 0.75));
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.32)' : 'rgba(255, 255, 255, 0.88)';
      ctx.stroke();
      ctx.restore();
    }

    draw() {
      if (!this.alive || !enabled || prefersForcedColors()) return;
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = Math.round(r.width);
      const H = Math.round(r.height);
      const cw = Math.max(2, Math.round(W * dpr));
      const ch = Math.max(2, Math.round(H * dpr));

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }

      const br = parseFloat(getComputedStyle(this.el).borderTopLeftRadius) || 20;

      let pillActive = false;
      const pill = { cx: W * 0.5, cy: H * 0.5, hw: 40, hh: 20 };
      const ind = this.el.querySelector('.tab-indicator');
      if (ind) {
        const ir = ind.getBoundingClientRect();
        if (ir.width > 0 && ir.height > 0) {
          pillActive = true;
          this.pillTargetCx = ir.left - r.left + ir.width * 0.5;
          if (!this.pillCx) this.pillCx = this.pillTargetCx;
          const delta = this.pillTargetCx - this.pillCx;
          this.pillCx += delta * 0.34;
          this.pillStretch = Math.min(1, Math.abs(delta) / 26);
          pill.cx = this.pillCx;
          pill.cy = ir.top - r.top + ir.height * 0.5;
          pill.hw = ir.width * 0.5;
          pill.hh = ir.height * 0.5;
          if (Math.abs(delta) > 0.6 && !prefersRM()) {
            this.scheduleDraw();
          } else {
            this.pillCx = this.pillTargetCx;
            this.pillStretch = 0;
          }
        }
      }

      const timeSec = prefersRM() ? 1.5 : (performance.now() - this.startTime) * 0.001;
      const ok = SharedWebGL.renderLens(this.ctx, {
        cw,
        ch,
        W,
        H,
        rect: r,
        radius: br,
        ptrX: this.lgX,
        ptrY: this.lgY,
        pill,
        pillActive,
        pillStretch: this.pillStretch,
        timeSec,
        scrollNorm: this.scrollNorm,
      });

      if (!ok) this.drawFallback2D(W, H, br);
    }

    destroy() {
      this.alive = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.canvas.remove();
    }
  }

  /* ── Registry, Toggle Control & Events ───────────────────── */
  const lenses = new WeakMap();
  const activeEls = new Set();

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
        if (!enabled) return;
        SceneSampler.dirty = true;
        for (const entry of entries) {
          lenses.get(entry.target)?.onResize();
        }
      })
    : null;

  function mount(el) {
    if (!enabled || !el || lenses.has(el) || prefersForcedColors()) return;
    const lens = new GlassLens(el);
    lenses.set(el, lens);
    activeEls.add(el);
    ro?.observe(el);
  }

  function unmount(el) {
    const lens = lenses.get(el);
    if (!lens) return;
    lens.destroy();
    lenses.delete(el);
    activeEls.delete(el);
    ro?.unobserve(el);
  }

  function unmountAll() {
    for (const el of [...activeEls]) unmount(el);
  }

  function mountAll() {
    if (!enabled || prefersForcedColors()) return;
    for (const el of document.querySelectorAll(SELECTOR)) mount(el);
  }

  function refreshAll() {
    if (!enabled) return;
    SceneSampler.dirty = true;
    for (const el of activeEls) {
      if (!document.contains(el)) {
        unmount(el);
        continue;
      }
      lenses.get(el)?.onResize();
    }
  }

  function applyEnabledState(nextEnabled) {
    enabled = Boolean(nextEnabled);
    try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* ignore */ }
    document.documentElement.dataset.liquidGlass = enabled ? 'on' : 'off';

    if (!enabled || prefersForcedColors()) {
      unmountAll();
      SharedWebGL.dispose();
      document.documentElement.dataset.lgStatus = prefersForcedColors() ? 'forced-colors' : 'disabled';
      return false;
    }

    const glassOk = SharedWebGL.init();
    if (glassOk) {
      const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && SharedWebGL.gl instanceof WebGL2RenderingContext;
      document.documentElement.dataset.lgStatus = `${isGl2 ? 'webgl2' : 'webgl1'}-ok`;
    } else if (!document.documentElement.dataset.lgStatus) {
      document.documentElement.dataset.lgStatus = 'fallback-2d';
    }
    SceneSampler.dirty = true;
    mountAll();
    refreshAll();
    return true;
  }

  let ptrRAF = 0;
  let lastPtr = null;
  document.addEventListener('pointermove', (e) => {
    if (!enabled || prefersRM() || prefersForcedColors()) return;
    // Only wake WebGL tabbar highlight when pointer nears the bottom navigation bar
    if (e.clientY < window.innerHeight - 170) return;
    lastPtr = e;
    if (!ptrRAF) {
      ptrRAF = requestAnimationFrame(() => {
        ptrRAF = 0;
        if (!lastPtr || !enabled) return;
        for (const el of activeEls) {
          lenses.get(el)?.setPointer(lastPtr.clientX, lastPtr.clientY);
        }
      });
    }
  }, { passive: true });

  let scrollRAF = 0;
  window.addEventListener('scroll', () => {
    if (!enabled || prefersForcedColors()) return;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const norm = Math.min(1, Math.max(0, window.scrollY / maxScroll));
    SceneSampler.dirty = true;
    if (!scrollRAF) {
      scrollRAF = requestAnimationFrame(() => {
        scrollRAF = 0;
        if (!enabled) return;
        for (const el of activeEls) {
          const lens = lenses.get(el);
          if (lens) {
            lens.scrollNorm = norm;
            lens.scheduleDraw();
          }
        }
      });
    }
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (!enabled) return;
    SceneSampler.resize();
    refreshAll();
  }, { passive: true });

  const mo = new MutationObserver((muts) => {
    if (!enabled) return;
    for (const m of muts) {
      if (m.type === 'attributes' && m.attributeName === 'data-index' && m.target.classList?.contains('tab-indicator')) {
        const tb = m.target.closest('.tabbar');
        if (tb) lenses.get(tb)?.scheduleDraw();
      }
    }
  });

  function boot() {
    applyEnabledState(readEnabledPref());
    mo.observe(document.body, {
      attributes: true,
      subtree: true,
      attributeFilter: ['data-index'],
    });
    const themeObs = new MutationObserver(() => requestAnimationFrame(refreshAll));
    themeObs.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'data-mode'] });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] });
    window.addEventListener('hashchange', () => requestAnimationFrame(refreshAll));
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
      engine: !enabled ? 'material-you' : (SharedWebGL.gl ? 'webgl' : 'canvas2d-fallback'),
      activeLenses: activeEls.size,
      contextType: enabled && SharedWebGL.gl && typeof WebGL2RenderingContext !== 'undefined' && SharedWebGL.gl instanceof WebGL2RenderingContext
        ? 'webgl2'
        : (enabled && SharedWebGL.gl ? 'webgl1' : 'none'),
    }),
  };

  window.NutriScanGlass = api;
  return api;
})();

export default LG;
