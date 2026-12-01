/**
 * NutriScan AI — Real WebGL Optical Liquid Glass Engine
 *
 * Renders genuine GPU-accelerated optical Liquid Glass using WebGL shaders:
 *  1. `#lg-aurora-gl` fullscreen background shader: organic mineral/emerald liquid
 *     caustics reactive to scroll & pointer in real time.
 *  2. `WebGLGlassRenderer`: single shared offscreen WebGL context executing a
 *     real GLSL fragment shader per floating glass surface:
 *       - Exact rounded-rect / capsule SDF geometry
 *       - Physical convex meniscus surface normal field (thick perimeter lip)
 *       - Snell's Law refraction (`refract`) with R/G/B chromatic dispersion (prism)
 *       - Real-time DOM backdrop scene texture (`uSceneTex`) sampling visible cards,
 *         rings, meal rows & accent buttons behind each panel on scroll/resize
 *       - Schlick Fresnel + pointer-reactive Blinn-Phong specular rim catchlights
 *       - Interactive liquid-drop metaball meniscus for the active `.tabbar` pill
 *
 * Respects prefers-reduced-motion, prefers-reduced-transparency, and forced-colors,
 * and falls back cleanly to CSS glass if WebGL is unavailable.
 */

const LG = (() => {
  'use strict';

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const prefersRT = () => window.matchMedia?.('(prefers-reduced-transparency: reduce)').matches;
  const prefersForcedColors = () => window.matchMedia?.('(forced-colors: active)').matches;

  const SELECTOR = '.tabbar, .modal-sheet, .chat-panel, .scan-cta, .ob-panel, .topbar';

  const isDarkMode = () => document.documentElement.dataset.mode !== 'light';

  /* ── Shared GLSL Utilities ───────────────────────────────── */
  const VERT_SRC = `
    attribute vec2 aPos;
    varying vec2 vUv;
    void main() {
      vUv = aPos * 0.5 + 0.5;
      gl_Position = vec4(aPos, 0.0, 1.0);
    }
  `;

  // Analytical liquid aurora used both by the background canvas and inside the glass shader
  const GLSL_AURORA_FN = `
    vec3 evalAurora(vec2 uv, float t, float darkMode, float scrollShift) {
      vec2 p = uv - 0.5;
      p.y += scrollShift * 0.06;

      float w1 = sin(p.x * 3.1 + t * 0.35) * cos(p.y * 2.6 - t * 0.25);
      float w2 = sin((p.x + p.y) * 4.2 - t * 0.42) * 0.5 + 0.5;
      float blobA = exp(-length(p - vec2(-0.28 + 0.09 * sin(t * 0.28), -0.24 + 0.07 * cos(t * 0.22))) * 2.4);
      float blobB = exp(-length(p - vec2( 0.30 + 0.08 * cos(t * 0.31),  0.26 + 0.08 * sin(t * 0.24))) * 2.3);
      float blobC = exp(-length(p - vec2( 0.16 * sin(t * 0.19), -0.04 + 0.14 * cos(t * 0.27))) * 3.1);

      if (darkMode > 0.5) {
        vec3 base = vec3(0.050, 0.064, 0.060);       // #0D100F
        vec3 emerald = vec3(0.14, 0.54, 0.36);
        vec3 mintGlow = vec3(0.24, 0.78, 0.54);      // #3CC78A
        vec3 tealSpec = vec3(0.12, 0.45, 0.50);
        vec3 col = base;
        col += emerald * (blobA * 0.52 + w2 * 0.08);
        col += mintGlow * (blobB * 0.38 + max(0.0, w1) * 0.07);
        col += tealSpec * (blobC * 0.34);
        return clamp(col, 0.0, 1.0);
      } else {
        vec3 base = vec3(0.957, 0.965, 0.961);       // #F4F6F5
        vec3 sage = vec3(0.72, 0.90, 0.82);
        vec3 mint = vec3(0.66, 0.86, 0.78);
        vec3 ice  = vec3(0.80, 0.91, 0.94);
        vec3 col = base;
        col = mix(col, sage, clamp(blobA * 0.62 + w2 * 0.10, 0.0, 0.60));
        col = mix(col, mint, clamp(blobB * 0.52, 0.0, 0.50));
        col = mix(col, ice,  clamp(blobC * 0.45 + max(0.0, w1) * 0.08, 0.0, 0.40));
        return clamp(col, 0.0, 1.0);
      }
    }
  `;

  const GLASS_FRAG = `
    precision highp float;
    varying vec2 vUv;

    uniform vec2 uSize;          // CSS px of element
    uniform vec4 uRect;          // (left, top, width, height) in CSS px
    uniform vec2 uViewport;      // (innerWidth, innerHeight) in CSS px
    uniform float uRadius;       // border-radius in CSS px
    uniform float uTime;
    uniform float uDark;
    uniform float uScroll;
    uniform float uIsFloating;   // 1.0 floating chrome, 0.0 bar/card
    uniform float uOnlyAurora;   // 1.0 renders full-screen ambient aurora
    uniform vec2 uPointer;       // normalized pointer inside element (0..1)
    uniform vec4 uPill;          // active tab pill (cx, cy, halfW, halfH) in local px
    uniform float uPillActive;   // 1.0 if tabbar pill enabled
    uniform float uPillStretch;  // velocity stretch factor (0..1)
    uniform sampler2D uSceneTex; // offscreen raster of DOM elements below
    uniform float uHasSceneTex;

    ${GLSL_AURORA_FN}

    float sdRoundBox(vec2 p, vec2 b, float r) {
      vec2 q = abs(p) - b + r;
      return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    }

    // Approximate squircle softness using rounded box SDF + smooth corner blend
    float sdGlass(vec2 p, vec2 b, float r) {
      return sdRoundBox(p, b, r);
    }

    vec2 calcNormal2D(vec2 p, vec2 b, float r) {
      float eps = 1.25;
      float dx = sdGlass(p + vec2(eps, 0.0), b, r) - sdGlass(p - vec2(eps, 0.0), b, r);
      float dy = sdGlass(p + vec2(0.0, eps), b, r) - sdGlass(p - vec2(0.0, eps), b, r);
      vec2 g = vec2(dx, dy);
      float len = length(g);
      return len > 0.0001 ? g / len : vec2(0.0);
    }

    vec3 sampleBackdrop(vec2 screenUv, float blurPx) {
      vec2 suv = clamp(screenUv, vec2(0.002), vec2(0.998));
      // Canvas origin is top-left in DOM; flip Y for WebGL texture coords when needed
      vec2 texUv = vec2(suv.x, 1.0 - suv.y);
      vec3 bg = evalAurora(suv, uTime, uDark, uScroll);

      if (uHasSceneTex < 0.5) return bg;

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
      return mix(bg, scene, 0.85);
    }

    void main() {
      if (uOnlyAurora > 0.5) {
        vec3 col = evalAurora(vec2(vUv.x, 1.0 - vUv.y), uTime, uDark, uScroll);
        float ptrGlow = exp(-length(vec2(vUv.x, 1.0 - vUv.y) - uPointer) * 3.2);
        col += (uDark > 0.5 ? vec3(0.18, 0.58, 0.40) : vec3(0.14, 0.42, 0.30)) * ptrGlow * 0.14;
        gl_FragColor = vec4(col, 1.0);
        return;
      }

      // Top-left pixel coordinates matching CSS layout
      vec2 localPx = vec2(vUv.x * uSize.x, (1.0 - vUv.y) * uSize.y);
      vec2 halfSize = uSize * 0.5;
      vec2 p = localPx - halfSize;
      float r = clamp(uRadius, 4.0, min(halfSize.x, halfSize.y));

      float dist = sdGlass(p, halfSize, r);
      float mask = 1.0 - smoothstep(-0.8, 1.2, dist);
      if (mask <= 0.001) discard;

      float depth = max(0.0, -dist);
      float bezel = min(24.0, min(halfSize.x, halfSize.y) * 0.46);
      float tBevel = clamp(1.0 - depth / max(bezel, 1.0), 0.0, 1.0);

      // Physical meniscus curvature: steep convex curve along rim, subtle polished lens dome inside
      vec2 n2d = calcNormal2D(p, halfSize, r);
      float rimSlope = pow(sin(tBevel * 1.5707963), 1.35) * 0.94;
      vec2 dome = (p / max(halfSize, vec2(1.0))) * 0.085;
      vec2 xySlope = n2d * rimSlope + dome * (1.0 - tBevel * 0.65);

      // Optional liquid-drop metaball meniscus around the active tab pill
      float pillLip = 0.0;
      float pillCore = 0.0;
      if (uPillActive > 0.5) {
        vec2 pp = localPx - uPill.xy;
        vec2 pb = uPill.zw * vec2(1.0 + uPillStretch * 0.14, 1.0 - uPillStretch * 0.07);
        float pr = max(4.0, min(pb.x, pb.y) * 0.72);
        float pDist = sdRoundBox(pp, pb, pr);
        float pDepth = max(0.0, -pDist);
        float pBezel = min(14.0, min(pb.x, pb.y) * 0.58);
        float pt = clamp(1.0 - pDepth / max(pBezel, 1.0), 0.0, 1.0);
        if (pDist < 3.0) {
          vec2 pn = calcNormal2D(pp, pb, pr);
          float pMask = 1.0 - smoothstep(-1.5, 2.5, pDist);
          xySlope += pn * pow(sin(pt * 1.5707963), 1.35) * 0.60 * pMask;
          pillLip = pow(pt, 1.65) * pMask;
          pillCore = pMask * (1.0 - pt * 0.25);
        }
      }

      vec3 normal = normalize(vec3(xySlope.x, -xySlope.y, 0.52));
      vec3 viewDir = vec3(0.0, 0.0, 1.0);

      // Snell's Law refraction with R/G/B chromatic dispersion (prism effect)
      vec3 incident = vec3(0.0, 0.0, -1.0);
      vec3 refR = refract(incident, normal, 1.0 / 1.43);
      vec3 refG = refract(incident, normal, 1.0 / 1.52);
      vec3 refB = refract(incident, normal, 1.0 / 1.63);

      vec2 baseScreenUv = (uRect.xy + localPx) / max(uViewport, vec2(1.0));
      float refractScale = mix(0.028, 0.095, clamp(tBevel + pillLip * 0.75, 0.0, 1.0));
      vec2 uvR = baseScreenUv + refR.xy * refractScale * 1.24;
      vec2 uvG = baseScreenUv + refG.xy * refractScale * 1.00;
      vec2 uvB = baseScreenUv + refB.xy * refractScale * 0.76;

      float blurAmt = mix(5.0, 1.0, tBevel);
      float chR = sampleBackdrop(uvR, blurAmt).r;
      float chG = sampleBackdrop(uvG, blurAmt).g;
      float chB = sampleBackdrop(uvB, blurAmt).b;
      vec3 refracted = vec3(chR, chG, chB);

      // Slight vibrancy boost inside crystal glass
      float luma = dot(refracted, vec3(0.299, 0.587, 0.114));
      refracted = mix(vec3(luma), refracted, 1.45);

      // Schlick Fresnel + Dual Specular Glints (fixed sky light + interactive pointer light)
      float cosTheta = clamp(dot(normal, viewDir), 0.0, 1.0);
      float fresnel = 0.06 + 0.94 * pow(1.0 - cosTheta, 3.0);

      vec3 keyLight = normalize(vec3(-0.45, 0.65, 0.62));
      vec3 halfKey = normalize(keyLight + viewDir);
      float specKey = pow(max(dot(normal, halfKey), 0.0), 38.0);

      vec2 ptrVec = (vec2(uPointer.x, 1.0 - uPointer.y) - vUv);
      vec3 ptrLight = normalize(vec3(ptrVec * 2.2, 0.58));
      vec3 halfPtr = normalize(ptrLight + viewDir);
      float specPtr = pow(max(dot(normal, halfPtr), 0.0), 26.0) * exp(-length(ptrVec) * 1.8);

      // Subtle chromatic rim tint (emerald + crisp ice glass)
      vec3 tintRim = uDark > 0.5
        ? mix(vec3(0.55, 1.0, 0.85), vec3(0.75, 0.90, 1.0), 0.5 + 0.5 * n2d.x)
        : vec3(1.0);

      // Inner caustic sheen tracking pointer
      float caustic = exp(-length(ptrVec) * 2.35) * (uDark > 0.5 ? 0.12 : 0.28);

      // Glass interior tint & edge bevel brightness
      vec3 glassColor = refracted;
      if (uDark > 0.5) {
        glassColor *= 0.94;
        glassColor += vec3(0.08, 0.12, 0.10) * 0.25;
      } else {
        glassColor = mix(glassColor, vec3(0.97, 0.99, 0.98), 0.22);
      }

      // Highlight the curved perimeter lip and liquid tabbar drop
      float rimGlow = fresnel * (uDark > 0.5 ? 0.48 : 0.74) * smoothstep(0.0, 0.85, tBevel);
      glassColor += tintRim * (rimGlow + specKey * (uDark > 0.5 ? 0.54 : 0.78) + specPtr * 0.58);
      glassColor += vec3(0.28, 0.85, 0.58) * (caustic + pillLip * 0.42 + pillCore * 0.10);

      // Hairline outer specular lip (<1.5px inside border)
      float borderLine = 1.0 - smoothstep(0.3, 1.8, depth);
      float directionalBorder = 0.45 + 0.55 * clamp(dot(normalize(vec2(-0.5, -0.8)), n2d) * 0.5 + 0.5, 0.0, 1.0);
      glassColor += tintRim * borderLine * directionalBorder * (uDark > 0.5 ? 0.45 : 0.85);

      // Blend opacity: rich optical refraction & specular at the curved bezel,
      // crisp optical translucency in the center so DOM content scrolling behind passes clearly!
      float coreAlpha = uIsFloating > 0.5 ? (uDark > 0.5 ? 0.30 : 0.34) : (uDark > 0.5 ? 0.22 : 0.26);
      float bevelAlpha = mix(coreAlpha, 0.92, pow(tBevel, 1.45));
      float finalAlpha = clamp(max(bevelAlpha, clamp(borderLine * 0.85 + specPtr * 0.6 + pillLip * 0.75, 0.0, 0.96)), 0.0, 1.0);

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
      const msg = gl.getShaderInfoLog(sh) || 'shader compile failed';
      lastGlError = msg;
      console.warn('[nutriscan-lg] shader compile error:', msg);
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
      const msg = gl.getProgramInfoLog(prog) || 'program link failed';
      lastGlError = msg;
      console.warn('[nutriscan-lg] program link error:', msg);
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  function createQuadBuffer(gl) {
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    return buf;
  }

  /* ── 1. Fullscreen Live WebGL Aurora Background ──────────── */
  const AuroraGL = {
    canvas: null,
    ctx: null,
    active: false,
    raf: 0,
    startTime: performance.now(),
    pointerX: 0.25,
    pointerY: 0.22,
    scrollNorm: 0,
    lastPaint: 0,

    init() {
      const host = document.querySelector('.aurora');
      if (!host) { document.documentElement.dataset.lgAuroraFail = 'no-host'; return false; }
      if (this.canvas) return true;
      if (prefersRT()) { document.documentElement.dataset.lgAuroraFail = 'reduced-transparency'; return false; }
      if (prefersForcedColors()) { document.documentElement.dataset.lgAuroraFail = 'forced-colors'; return false; }
      if (!SharedWebGL.init() || !SharedWebGL.prog) { document.documentElement.dataset.lgAuroraFail = 'no-prog'; return false; }

      const cv = document.createElement('canvas');
      cv.id = 'lg-aurora-gl';
      cv.setAttribute('aria-hidden', 'true');
      Object.assign(cv.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        display: 'block',
      });

      const ctx = cv.getContext('2d');
      if (!ctx) { document.documentElement.dataset.lgAuroraFail = 'no-2d-ctx'; return false; }

      this.canvas = cv;
      this.ctx = ctx;
      this.active = true;

      host.innerHTML = '';
      host.appendChild(cv);
      this.resize();
      this.draw(performance.now(), true);
      this.startLoop();
      return true;
    },

    resize() {
      if (!this.canvas) return;
      const w = Math.max(160, Math.round(window.innerWidth * 0.42));
      const h = Math.max(160, Math.round(window.innerHeight * 0.42));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
    },

    draw(now, force = false) {
      if (!this.active || !this.canvas || !this.ctx) return;
      if (!force && now - this.lastPaint < 34) return;
      this.lastPaint = now;

      const t = prefersRM() ? 1.5 : (now - this.startTime) * 0.001;
      SharedWebGL.renderAurora(this.canvas, this.ctx, {
        w: this.canvas.width,
        h: this.canvas.height,
        timeSec: t,
        dark: isDarkMode() ? 1.0 : 0.0,
        scroll: this.scrollNorm,
        ptrX: this.pointerX,
        ptrY: this.pointerY,
      });
    },

    startLoop() {
      if (this.raf || prefersRM()) return;
      const tick = (now) => {
        this.raf = 0;
        if (document.visibilityState === 'visible') {
          this.draw(now, false);
          this.raf = requestAnimationFrame(tick);
        }
      };
      this.raf = requestAnimationFrame(tick);
    },

    stopLoop() {
      if (this.raf) {
        cancelAnimationFrame(this.raf);
        this.raf = 0;
      }
    },
  };

  /* ── 2. Lightweight DOM Scene Rasterizer (Feeds `uSceneTex`) ── */
  const SceneSampler = {
    canvas: document.createElement('canvas'),
    ctx: null,
    dirty: true,
    lastCapture: 0,

    init() {
      this.ctx = this.canvas.getContext('2d', { alpha: false });
      this.resize();
    },

    resize() {
      const vw = Math.max(320, window.innerWidth || 390);
      const vh = Math.max(480, window.innerHeight || 844);
      const scale = Math.min(0.32, 360 / vw);
      this.canvas.width = Math.max(120, Math.round(vw * scale));
      this.canvas.height = Math.max(180, Math.round(vh * scale));
      this.scale = scale;
      this.dirty = true;
    },

    capture() {
      if (!this.ctx) this.init();
      const now = performance.now();
      if (!this.dirty && now - this.lastCapture < 60) return false;
      this.dirty = false;
      this.lastCapture = now;

      const ctx = this.ctx;
      const s = this.scale;
      const W = this.canvas.width;
      const H = this.canvas.height;
      const dark = isDarkMode();

      ctx.fillStyle = dark ? '#0E1110' : '#F4F6F5';
      ctx.fillRect(0, 0, W, H);

      // Paint visible content containers & accents behind floating glass chrome
      const blocks = document.querySelectorAll('.hero, .card, .btn-primary, .macro, .meal-row, .ring, .scan-cta, .view.active h1');
      for (const el of blocks) {
        if (el.closest('[hidden]') || el.offsetParent === null) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) continue;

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
        } else if (el.tagName === 'H1') {
          ctx.fillStyle = dark ? 'rgba(236, 234, 227, 0.28)' : 'rgba(24, 29, 26, 0.25)';
          ctx.fillRect(x, y, w * 0.72, Math.max(4, h * 0.65));
        } else {
          ctx.fillStyle = dark ? 'rgba(29, 36, 33, 0.92)' : 'rgba(255, 255, 255, 0.92)';
          ctx.fillRect(x, y, w, h);
          ctx.strokeStyle = dark ? 'rgba(56, 178, 122, 0.22)' : 'rgba(18, 94, 60, 0.18)';
          ctx.lineWidth = 1;
          ctx.strokeRect(x, y, w, h);
        }
      }
      return true;
    },
  };

  /* ── 3. Shared Offscreen WebGL Glass Lens Renderer ────────── */
  const SharedWebGL = {
    canvas: null,
    gl: null,
    prog: null,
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
      createQuadBuffer(gl);

      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      this.canvas = cv;
      this.gl = gl;
      this.prog = prog;
      this.sceneTex = tex;
      this.uniforms = {
        size: gl.getUniformLocation(prog, 'uSize'),
        rect: gl.getUniformLocation(prog, 'uRect'),
        viewport: gl.getUniformLocation(prog, 'uViewport'),
        radius: gl.getUniformLocation(prog, 'uRadius'),
        time: gl.getUniformLocation(prog, 'uTime'),
        dark: gl.getUniformLocation(prog, 'uDark'),
        scroll: gl.getUniformLocation(prog, 'uScroll'),
        isFloating: gl.getUniformLocation(prog, 'uIsFloating'),
        onlyAurora: gl.getUniformLocation(prog, 'uOnlyAurora'),
        pointer: gl.getUniformLocation(prog, 'uPointer'),
        pill: gl.getUniformLocation(prog, 'uPill'),
        pillActive: gl.getUniformLocation(prog, 'uPillActive'),
        pillStretch: gl.getUniformLocation(prog, 'uPillStretch'),
        sceneTex: gl.getUniformLocation(prog, 'uSceneTex'),
        hasSceneTex: gl.getUniformLocation(prog, 'uHasSceneTex'),
      };
      return true;
    },

    renderAurora(targetCanvas, targetCtx, params) {
      if (!this.gl || !this.prog || !this.uniforms) return false;
      const { w, h, timeSec, dark, scroll, ptrX, ptrY } = params;
      if (w <= 0 || h <= 0) return false;
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      const gl = this.gl;
      gl.viewport(0, 0, w, h);
      gl.useProgram(this.prog);
      gl.uniform1f(this.uniforms.onlyAurora, 1.0);
      gl.uniform1f(this.uniforms.time, timeSec);
      gl.uniform1f(this.uniforms.dark, dark);
      gl.uniform1f(this.uniforms.scroll, scroll);
      gl.uniform2f(this.uniforms.pointer, ptrX, ptrY);
      gl.uniform1f(this.uniforms.hasSceneTex, 0.0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      targetCtx.drawImage(this.canvas, 0, 0, w, h, 0, 0, w, h);
      return true;
    },

    uploadSceneIfDirty() {
      if (!this.gl || !this.sceneTex) return;
      if (SceneSampler.capture()) {
        const gl = this.gl;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, SceneSampler.canvas);
      }
    },

    renderLens(targetCanvas, targetCtx, params) {
      if (!this.init()) return false;
      const { cw, ch, W, H, rect, radius, isFloating, ptrX, ptrY, pill, pillActive, pillStretch, timeSec } = params;
      if (cw <= 0 || ch <= 0) return false;

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }

      const gl = this.gl;
      this.uploadSceneIfDirty();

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
      gl.uniform1f(this.uniforms.scroll, AuroraGL.scrollNorm);
      gl.uniform1f(this.uniforms.isFloating, isFloating ? 1.0 : 0.0);
      gl.uniform1f(this.uniforms.onlyAurora, 0.0);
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

  /* ── 4. Per-Surface Lens Overlay ─────────────────────────── */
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
      this.w = 0;
      this.h = 0;
      this.br = 20;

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

      const pos = getComputedStyle(this.el).position;
      if (pos === 'static') this.el.style.position = 'relative';

      this.el.insertBefore(this.canvas, this.el.firstChild);
      this.scheduleDraw();
    }

    isFloatingChrome() {
      return this.el.matches('.tabbar, .modal-sheet, .chat-panel, .scan-cta, .ob-panel');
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
      if (!this.alive || this.raf) return;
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
      roundRectPath(ctx, 0, 0, W, H, br);
      ctx.clip();

      const rimH = Math.min(20, H * 0.22);
      const topSpec = ctx.createLinearGradient(0, 0, 0, rimH);
      topSpec.addColorStop(0, dark ? 'rgba(255, 255, 255, 0.20)' : 'rgba(255, 255, 255, 0.72)');
      topSpec.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = topSpec;
      ctx.fillRect(0, 0, W, rimH);

      const lx = this.lgX * W;
      const ly = this.lgY * H;
      const g = ctx.createRadialGradient(lx, ly, 0, lx, ly, Math.max(W, H) * 0.6);
      g.addColorStop(0, dark ? 'rgba(130, 255, 215, 0.12)' : 'rgba(255, 255, 255, 0.35)');
      g.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);

      const borderGrad = ctx.createLinearGradient(0, 0, W, H);
      borderGrad.addColorStop(0, dark ? 'rgba(255, 255, 255, 0.50)' : 'rgba(255, 255, 255, 0.96)');
      borderGrad.addColorStop(0.5, dark ? 'rgba(110, 240, 195, 0.22)' : 'rgba(255, 255, 255, 0.48)');
      borderGrad.addColorStop(1, dark ? 'rgba(255, 255, 255, 0.30)' : 'rgba(255, 255, 255, 0.85)');
      roundRectPath(ctx, 0.75, 0.75, Math.max(0, W - 1.5), Math.max(0, H - 1.5), Math.max(0, br - 0.75));
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = borderGrad;
      ctx.stroke();
      ctx.restore();
    }

    draw() {
      if (!this.alive || prefersForcedColors() || prefersRT()) {
        if (this.ctx && this.canvas.width) {
          this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        }
        return;
      }
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      if (this.el.classList.contains('topbar') && !this.el.classList.contains('is-scrolled')) {
        if (this.ctx && this.canvas.width) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        return;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = Math.round(r.width);
      const H = Math.round(r.height);
      const cw = Math.max(2, Math.round(W * dpr));
      const ch = Math.max(2, Math.round(H * dpr));
      this.w = W;
      this.h = H;

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }

      const cs = getComputedStyle(this.el);
      const br = parseFloat(cs.borderTopLeftRadius) || 20;
      this.br = br;

      // Liquid-drop indicator tracking for .tabbar
      let pillActive = false;
      const pill = { cx: W * 0.5, cy: H * 0.5, hw: 40, hh: 20 };
      if (this.el.classList.contains('tabbar')) {
        const ind = this.el.querySelector('.tab-indicator');
        if (ind) {
          const ir = ind.getBoundingClientRect();
          if (ir.width > 0 && ir.height > 0) {
            pillActive = true;
            this.pillTargetCx = ir.left - r.left + ir.width * 0.5;
            if (!this.pillCx) this.pillCx = this.pillTargetCx;
            const delta = this.pillTargetCx - this.pillCx;
            this.pillCx += delta * 0.34;
            this.pillStretch = Math.min(1, Math.abs(delta) / 28);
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
      }

      const timeSec = prefersRM() ? 1.5 : (performance.now() - AuroraGL.startTime) * 0.001;
      const ok = SharedWebGL.renderLens(this.canvas, this.ctx, {
        cw,
        ch,
        W,
        H,
        rect: r,
        radius: br,
        isFloating: this.isFloatingChrome(),
        ptrX: this.lgX,
        ptrY: this.lgY,
        pill,
        pillActive,
        pillStretch: this.pillStretch,
        timeSec,
      });

      if (!ok) this.drawFallback2D(W, H, br);
    }

    destroy() {
      this.alive = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.canvas.remove();
    }
  }

  /* ── 5. Registry, Events & Public API ────────────────────── */
  const lenses = new WeakMap();
  const activeEls = new Set();

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
        SceneSampler.dirty = true;
        for (const entry of entries) {
          lenses.get(entry.target)?.onResize();
        }
      })
    : null;

  function mount(el) {
    if (!el || lenses.has(el) || prefersForcedColors()) return;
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

  function refreshAll() {
    SceneSampler.dirty = true;
    AuroraGL.draw(performance.now(), true);
    for (const el of activeEls) {
      if (!document.contains(el)) {
        unmount(el);
        continue;
      }
      lenses.get(el)?.onResize();
    }
  }

  function mountAll() {
    if (prefersForcedColors()) return;
    for (const el of document.querySelectorAll(SELECTOR)) {
      mount(el);
    }
  }

  let ptrRAF = 0;
  let lastPtr = null;
  document.addEventListener('pointermove', (e) => {
    if (prefersRM() || prefersForcedColors() || prefersRT()) return;
    lastPtr = e;
    if (!ptrRAF) {
      ptrRAF = requestAnimationFrame(() => {
        ptrRAF = 0;
        if (!lastPtr) return;
        AuroraGL.pointerX = Math.max(0, Math.min(1, lastPtr.clientX / Math.max(1, window.innerWidth)));
        AuroraGL.pointerY = Math.max(0, Math.min(1, lastPtr.clientY / Math.max(1, window.innerHeight)));
        for (const el of activeEls) {
          if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
          lenses.get(el)?.setPointer(lastPtr.clientX, lastPtr.clientY);
        }
      });
    }
  }, { passive: true });

  let scrollRAF = 0;
  window.addEventListener('scroll', () => {
    if (prefersForcedColors() || prefersRT()) return;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    AuroraGL.scrollNorm = Math.min(1, Math.max(0, window.scrollY / maxScroll));
    SceneSampler.dirty = true;
    if (!scrollRAF) {
      scrollRAF = requestAnimationFrame(() => {
        scrollRAF = 0;
        for (const el of activeEls) {
          if (el.offsetParent !== null || getComputedStyle(el).position === 'fixed') {
            lenses.get(el)?.scheduleDraw();
          }
        }
      });
    }
  }, { passive: true });

  window.addEventListener('resize', () => {
    AuroraGL.resize();
    SceneSampler.resize();
    refreshAll();
  }, { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      AuroraGL.startLoop();
      refreshAll();
    } else {
      AuroraGL.stopLoop();
    }
  });

  const mo = new MutationObserver((muts) => {
    let sceneChanged = false;
    for (const m of muts) {
      if (m.type === 'attributes') {
        const el = m.target;
        if (m.attributeName === 'hidden' && !el.hidden) {
          sceneChanged = true;
          requestAnimationFrame(() => {
            if (el.matches?.(SELECTOR)) lenses.get(el)?.onResize();
            for (const c of el.querySelectorAll?.(SELECTOR) ?? []) lenses.get(c)?.onResize();
          });
        } else if (m.attributeName === 'data-index' && el.classList?.contains('tab-indicator')) {
          const tb = el.closest('.tabbar');
          if (tb) lenses.get(tb)?.scheduleDraw();
        } else if (m.attributeName === 'class' && el.classList?.contains('topbar')) {
          lenses.get(el)?.scheduleDraw();
        }
        continue;
      }
      sceneChanged = true;
      for (const node of m.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches?.(SELECTOR)) mount(node);
        for (const child of node.querySelectorAll?.(SELECTOR) ?? []) mount(child);
      }
      for (const node of m.removedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches?.(SELECTOR)) unmount(node);
        for (const child of node.querySelectorAll?.(SELECTOR) ?? []) unmount(child);
      }
    }
    if (sceneChanged) SceneSampler.dirty = true;
  });

  function boot() {
    if (prefersForcedColors()) return;
    const glassOk = SharedWebGL.init();
    const auroraOk = glassOk ? AuroraGL.init() : false;
    if (glassOk) {
      const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && SharedWebGL.gl instanceof WebGL2RenderingContext;
      document.documentElement.dataset.lgStatus = `${isGl2 ? 'webgl2' : 'webgl1'}-${auroraOk ? 'ok' : 'lens-only'}`;
    } else if (!document.documentElement.dataset.lgStatus) {
      document.documentElement.dataset.lgStatus = 'fallback-2d';
    }
    mountAll();

    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', 'data-index', 'class'],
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
    getStats: () => ({
      engine: SharedWebGL.gl ? 'webgl' : 'canvas2d-fallback',
      auroraWebGL: Boolean(AuroraGL.active && SharedWebGL.prog),
      activeLenses: activeEls.size,
      contextType: SharedWebGL.gl && typeof WebGL2RenderingContext !== 'undefined' && SharedWebGL.gl instanceof WebGL2RenderingContext
        ? 'webgl2'
        : (SharedWebGL.gl ? 'webgl1' : 'none'),
    }),
  };

  window.NutriScanGlass = api;
  return api;
})();

export default LG;
