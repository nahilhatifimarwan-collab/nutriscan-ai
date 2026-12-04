/**
 * NutriScan AI — Dual-Layer Optical Liquid Glass Engine (Tab Bar Only + Low-Spec Toggle)
 *
 * Layer 1 (Chromium / Blink): Generates an optical Snell's Law curved meniscus
 * displacement map (`h(d) = (1 - (1 - d)^4)^(1/4)`, IOR 1.52) via offscreen Canvas
 * -> inline SVG `<feImage>` + `<feDisplacementMap color-interpolation-filters="sRGB">`
 * -> CSS `backdrop-filter: url(#lg-tabbar-filter)`, physically bending REAL live DOM
 * pixels behind `.tabbar`. Safari/Firefox degrade cleanly to frosted high-saturation glass.
 *
 * Layer 2 (WebGL2 Surface Caustics): Transparent GPU fragment shader (`refract`, `sdRoundBox`,
 * `uSceneTex`, `uPillActive`) adds Schlick Fresnel rim catchlights, R/G/B prismatic edge
 * dispersion, pointer-reactive highlights, and liquid-drop pill physics without obscuring DOM refraction.
 *
 * Low-spec toggle (`nutriscan_liquid_glass=off`): removes SVG filters, disposes WebGL completely
 * (`WEBGL_lose_context`), and renders lightweight Material You navigation (`0` GPU usage).
 */

const LG = (() => {
  'use strict';

  const STORAGE_KEY = 'nutriscan_liquid_glass';
  const SELECTOR = '.tabbar';
  const SVG_DEFS_ID = 'lg-svg-defs';
  const FILTER_ID = 'lg-tabbar-filter';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const prefersForcedColors = () => window.matchMedia?.('(forced-colors: active)').matches;
  const isDarkMode = () => document.documentElement.dataset.mode !== 'light';

  function detectSvgBackdropSupport() {
    try {
      const hasUrlSupport = typeof CSS !== 'undefined'
        && (CSS.supports?.('backdrop-filter', `url(#${FILTER_ID})`)
          || CSS.supports?.('-webkit-backdrop-filter', `url(#${FILTER_ID})`));
      if (!hasUrlSupport) return false;
      // Chromium/Blink reliably executes inline SVG <feDisplacementMap> inside backdrop-filter.
      // WebKit/Safari & Gecko ignore or clip SVG backdrop filters even when CSS.supports is true.
      const ua = navigator.userAgent || '';
      const isBlink = /Chrome|Chromium|Edg\/|OPR\/|Brave/i.test(ua) || typeof window.chrome !== 'undefined';
      const isWebKitOnly = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg/i.test(ua);
      return isBlink && !isWebKitOnly;
    } catch {
      return false;
    }
  }

  function readEnabledPref() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === 'off' || saved === '0' || saved === 'false') return false;
    } catch { /* private mode */ }
    return true;
  }

  let enabled = readEnabledPref();

  /* ── Physical Snell's Law SVG Displacement Map Engine (Real DOM Refraction) ─ */
  function signedRoundRectDist(px, py, hw, hh, r) {
    const qx = Math.abs(px) - hw + r;
    const qy = Math.abs(py) - hh + r;
    return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - r;
  }

  function roundedRectNormal(px, py, hw, hh, r) {
    const eps = 1.1;
    const dx = signedRoundRectDist(px + eps, py, hw, hh, r) - signedRoundRectDist(px - eps, py, hw, hh, r);
    const dy = signedRoundRectDist(px, py + eps, hw, hh, r) - signedRoundRectDist(px, py - eps, hw, hh, r);
    const len = Math.hypot(dx, dy);
    return len > 0.0001 ? [dx / len, dy / len] : [0, 0];
  }

  // Smooth convex glass height derivative for h(t) = (1 - (1 - t)^4)^(1/4)
  function bezelSlope(t) {
    const u = Math.max(0.015, Math.min(1, t));
    const oneMinus = Math.max(0.0001, 1 - u);
    const d4 = oneMinus * oneMinus * oneMinus;
    const inner = Math.max(0.0001, 1 - d4 * oneMinus);
    return (d4 * Math.pow(inner, -0.75));
  }

  const SvgRefraction = {
    svgEl: null,
    filterEl: null,
    feImgEl: null,
    feDispEl: null,
    mapCanvas: document.createElement('canvas'),
    blobUrl: '',
    pendingSeq: 0,
    lastKey: '',

    ensureFilter() {
      if (this.svgEl && document.contains(this.svgEl)) return;
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.id = SVG_DEFS_ID;
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.setAttribute('aria-hidden', 'true');
      Object.assign(svg.style, {
        position: 'fixed',
        width: '0',
        height: '0',
        overflow: 'hidden',
        pointerEvents: 'none',
      });

      const defs = document.createElementNS(SVG_NS, 'defs');
      const filter = document.createElementNS(SVG_NS, 'filter');
      filter.id = FILTER_ID;
      filter.setAttribute('x', '0%');
      filter.setAttribute('y', '0%');
      filter.setAttribute('width', '100%');
      filter.setAttribute('height', '100%');
      filter.setAttribute('color-interpolation-filters', 'sRGB');

      const feImg = document.createElementNS(SVG_NS, 'feImage');
      feImg.id = 'lg-disp-img';
      feImg.setAttribute('x', '0');
      feImg.setAttribute('y', '0');
      feImg.setAttribute('width', '100%');
      feImg.setAttribute('height', '100%');
      feImg.setAttribute('preserveAspectRatio', 'none');
      feImg.setAttribute('result', 'dispMap');

      const disp = document.createElementNS(SVG_NS, 'feDisplacementMap');
      disp.setAttribute('in', 'SourceGraphic');
      disp.setAttribute('in2', 'dispMap');
      disp.setAttribute('scale', '42');
      disp.setAttribute('xChannelSelector', 'R');
      disp.setAttribute('yChannelSelector', 'G');

      filter.append(feImg, disp);
      defs.appendChild(filter);
      svg.appendChild(defs);
      document.body.appendChild(svg);

      this.svgEl = svg;
      this.filterEl = filter;
      this.feImgEl = feImg;
      this.feDispEl = disp;
      this.lastKey = '';
    },

    update(el) {
      if (!enabled || !detectSvgBackdropSupport() || prefersForcedColors() || !el) return false;
      const rect = el.getBoundingClientRect();
      const W = Math.round(rect.width);
      const H = Math.round(rect.height);
      if (W < 40 || H < 24) return false;

      const ind = el.querySelector('.tab-indicator');
      const activeIdx = ind?.dataset?.index || '0';
      const br = Math.round(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 20);
      const key = `${W}x${H}:${br}:${activeIdx}`;
      if (key === this.lastKey) return true;
      this.lastKey = key;

      this.ensureFilter();

      const pillInd = ind;
      const hasPill = Boolean(pillInd);
      const activeIdxNum = Math.max(0, Math.min(4, Number.parseInt(activeIdx, 10) || 0));
      const isRtl = getComputedStyle(el).direction === 'rtl';
      const innerW = Math.max(40, W - 12);
      const slotW = innerW / 5;
      const pillCx = isRtl ? (W - 6 - (activeIdxNum + 0.5) * slotW) : (6 + (activeIdxNum + 0.5) * slotW);
      const pillCy = H * 0.5;
      const pillHw = slotW * 0.5;
      const pillHh = Math.max(14, (H - 12) * 0.5);
      const pillR = Math.max(10, Math.min(pillHw, pillHh) * 0.85);

      const scaleFactor = W > 320 ? 0.5 : 0.75;
      const cw = Math.max(80, Math.round(W * scaleFactor));
      const ch = Math.max(24, Math.round(H * scaleFactor));
      this.mapCanvas.width = cw;
      this.mapCanvas.height = ch;

      const ctx = this.mapCanvas.getContext('2d', { willReadFrequently: false });
      const imgData = ctx.createImageData(cw, ch);
      const data = imgData.data;

      const hw = W * 0.5;
      const hh = H * 0.5;
      const radius = Math.min(br, hw, hh);
      const bezel = Math.min(24, Math.min(hw, hh) * 0.72);
      const pillBezel = Math.min(14, Math.min(pillHw, pillHh) * 0.58);
      const maxDisp = 42;
      const maxShiftPx = maxDisp * 0.5;

      for (let py = 0; py < ch; py += 1) {
        const y = (py + 0.5) / scaleFactor;
        const relY = y - hh;
        for (let px = 0; px < cw; px += 1) {
          const x = (px + 0.5) / scaleFactor;
          const relX = x - hw;

          const dist = signedRoundRectDist(relX, relY, hw, hh, radius);
          let dx = 0;
          let dy = 0;

          if (dist < 0) {
            const depth = -dist;
            const [nx, ny] = roundedRectNormal(relX, relY, hw, hh, radius);
            if (depth < bezel) {
              const t = depth / bezel;
              const s = Math.min(3.4, bezelSlope(t));
              const mag = (s / 3.4) * maxShiftPx * 0.94;
              dx -= nx * mag;
              dy -= ny * mag;
            } else {
              dx -= (relX / hw) * 2.8;
              dy -= (relY / hh) * 1.8;
            }

            if (hasPill) {
              const pRelX = x - pillCx;
              const pRelY = y - pillCy;
              const pDist = signedRoundRectDist(pRelX, pRelY, pillHw, pillHh, pillR);
              if (pDist < 0 && -pDist < pillBezel) {
                const pt = -pDist / pillBezel;
                const [pnx, pny] = roundedRectNormal(pRelX, pRelY, pillHw, pillHh, pillR);
                const ps = Math.min(2.8, bezelSlope(pt));
                const pmag = (ps / 2.8) * maxShiftPx * 0.62;
                dx -= pnx * pmag;
                dy -= pny * pmag;
              }
            }
          }

          const clampedDx = Math.max(-maxShiftPx, Math.min(maxShiftPx, dx));
          const clampedDy = Math.max(-maxShiftPx, Math.min(maxShiftPx, dy));
          const rVal = Math.max(0, Math.min(255, Math.round(128 + (clampedDx / maxShiftPx) * 127)));
          const gVal = Math.max(0, Math.min(255, Math.round(128 + (clampedDy / maxShiftPx) * 127)));

          const idx = (py * cw + px) * 4;
          data[idx] = rVal;
          data[idx + 1] = gVal;
          data[idx + 2] = 128;
          data[idx + 3] = 255;
        }
      }

      ctx.putImageData(imgData, 0, 0);
      this.feDispEl.setAttribute('scale', String(maxDisp));

      const seq = ++this.pendingSeq;
      if (typeof this.mapCanvas.toBlob === 'function') {
        this.mapCanvas.toBlob((blob) => {
          if (!blob || !this.feImgEl || seq !== this.pendingSeq || !enabled) return;
          const prevUrl = this.blobUrl;
          const nextUrl = URL.createObjectURL(blob);
          this.blobUrl = nextUrl;
          this.feImgEl.setAttribute('href', nextUrl);
          this.feImgEl.setAttributeNS(XLINK_NS, 'xlink:href', nextUrl);
          if (prevUrl) setTimeout(() => URL.revokeObjectURL(prevUrl), 250);
          lenses.get(el)?.scheduleDraw();
        }, 'image/png');
      } else {
        const dataUrl = this.mapCanvas.toDataURL('image/png');
        this.feImgEl.setAttribute('href', dataUrl);
        this.feImgEl.setAttributeNS(XLINK_NS, 'xlink:href', dataUrl);
      }
      return true;
    },

    dispose() {
      this.pendingSeq += 1;
      if (this.blobUrl) {
        try { URL.revokeObjectURL(this.blobUrl); } catch { /* ignore */ }
        this.blobUrl = '';
      }
      if (this.svgEl) {
        this.svgEl.remove();
        this.svgEl = null;
      }
      this.filterEl = null;
      this.feImgEl = null;
      this.feDispEl = null;
      this.lastKey = '';
    },
  };

  /* ── WebGL2 Crystal-Clear Specular, Prismatic Rim & Drop Pill Lens ────── */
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

    uniform vec2 uSize;
    uniform vec4 uRect;
    uniform vec2 uViewport;
    uniform float uRadius;
    uniform float uTime;
    uniform float uDark;
    uniform float uScroll;
    uniform float uHasRealRefract; // 1.0 when CSS SVG backdrop-filter handles real DOM warp
    uniform vec2 uPointer;
    uniform vec4 uPill;
    uniform float uPillActive;
    uniform float uPillStretch;
    uniform sampler2D uSceneTex;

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

    vec3 sampleFallbackCaustic(vec2 screenUv) {
      vec2 suv = clamp(screenUv, vec2(0.002), vec2(0.998));
      vec2 texUv = vec2(suv.x, 1.0 - suv.y);
      return texture2D(uSceneTex, texUv).rgb;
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
      float bezel = min(20.0, min(halfSize.x, halfSize.y) * 0.62);
      float tBevel = clamp(1.0 - depth / max(bezel, 1.0), 0.0, 1.0);

      vec2 n2d = calcNormal2D(p, halfSize, r);
      float rimSlope = pow(sin(tBevel * 1.5707963), 1.35);
      vec2 xySlope = n2d * rimSlope * 0.96;

      // Liquid-drop metaball meniscus on active pill
      float pillLip = 0.0;
      float pillCore = 0.0;
      if (uPillActive > 0.5) {
        vec2 pp = localPx - uPill.xy;
        vec2 pb = uPill.zw * vec2(1.0 + uPillStretch * 0.16, 1.0 - uPillStretch * 0.08);
        float pr = max(6.0, min(pb.x, pb.y) * 0.82);
        float pDist = sdRoundBox(pp, pb, pr);
        float pDepth = max(0.0, -pDist);
        float pBezel = min(13.0, min(pb.x, pb.y) * 0.56);
        float pt = clamp(1.0 - pDepth / max(pBezel, 1.0), 0.0, 1.0);
        if (pDist < 2.5) {
          vec2 pn = calcNormal2D(pp, pb, pr);
          float pMask = 1.0 - smoothstep(-1.4, 2.2, pDist);
          xySlope += pn * pow(sin(pt * 1.5707963), 1.35) * 0.72 * pMask;
          pillLip = pow(pt, 1.65) * pMask;
          pillCore = pMask * (1.0 - pt * 0.25);
        }
      }

      vec3 normal = normalize(vec3(xySlope.x, -xySlope.y, 0.52));
      vec3 viewDir = vec3(0.0, 0.0, 1.0);

      // Physical Snell refraction + chromatic dispersion rays (drives prismatic rim split)
      vec3 incident = vec3(0.0, 0.0, -1.0);
      vec3 refR = refract(incident, normal, 1.0 / 1.43);
      vec3 refG = refract(incident, normal, 1.0 / 1.52);
      vec3 refB = refract(incident, normal, 1.0 / 1.63);
      float dispStrength = clamp(length(refR.xy - refB.xy) * 14.0, 0.0, 1.0);

      vec2 baseScreenUv = (uRect.xy + localPx) / max(uViewport, vec2(1.0));
      vec3 prismEnv = vec3(
        sampleFallbackCaustic(baseScreenUv + refR.xy * 0.06).r,
        sampleFallbackCaustic(baseScreenUv + refG.xy * 0.05).g,
        sampleFallbackCaustic(baseScreenUv + refB.xy * 0.04).b
      );

      // Schlick Fresnel + Upper Studio Key + Interactive Pointer Glint
      float cosTheta = clamp(dot(normal, viewDir), 0.0, 1.0);
      float fresnel = 0.04 + 0.96 * pow(1.0 - cosTheta, 3.1);

      vec3 keyLight = normalize(vec3(-0.38, 0.72, 0.58));
      float specKey = pow(max(dot(normal, normalize(keyLight + viewDir)), 0.0), 42.0);

      vec2 ptrVec = vec2(uPointer.x, 1.0 - uPointer.y) - vUv;
      vec3 ptrLight = normalize(vec3(ptrVec * 2.2, 0.55));
      float specPtr = pow(max(dot(normal, normalize(ptrLight + viewDir)), 0.0), 28.0) * exp(-length(ptrVec) * 2.2);

      // Subtle chromatic edge dispersion along curved glass bevel only
      vec3 prismTint = vec3(
        0.78 + 0.22 * sin(n2d.x * 2.4 + 0.2),
        0.92 + 0.08 * cos(n2d.y * 2.1 + 1.0),
        0.96 + 0.04 * sin((n2d.x + n2d.y) * 2.2 + 2.1)
      );
      vec3 crystalRim = vec3(1.0);
      vec3 tintRim = mix(crystalRim, prismTint, dispStrength * 0.42);

      float borderLine = 1.0 - smoothstep(0.25, 1.55, depth);
      float dirBorder = 0.36 + 0.64 * clamp(dot(normalize(vec2(-0.45, -0.88)), n2d) * 0.5 + 0.5, 0.0, 1.0);
      float oppositeBounce = 0.16 * clamp(dot(normalize(vec2(0.45, 0.88)), n2d) * 0.5 + 0.5, 0.0, 1.0);

      // Pure crystal specular rim & pill droplet catchlights (never muddy center)
      float rimPower = smoothstep(0.42, 1.0, tBevel);
      float outerSpec = fresnel * rimPower * (uDark > 0.5 ? 0.38 : 0.62)
        + specKey * rimPower * (uDark > 0.5 ? 0.45 : 0.72)
        + specPtr * (0.28 + 0.42 * rimPower);

      float pillSpec = pillLip * (uDark > 0.5 ? 0.46 : 0.75) + pillCore * 0.04;

      vec3 specColor = tintRim * (outerSpec + borderLine * (dirBorder + oppositeBounce) * (uDark > 0.5 ? 0.55 : 0.88));
      specColor += crystalRim * pillSpec;

      if (uHasRealRefract < 0.5) {
        specColor = mix(prismEnv * 0.14, specColor, 0.84);
      }

      // Premultiplied alpha: 0.0 in center so real SVG + CSS backdrop-filter glass shines 100% through!
      float alpha = clamp(
        fresnel * rimPower * 0.42
        + specKey * rimPower * 0.36
        + specPtr * 0.26
        + borderLine * (dirBorder + oppositeBounce) * (uDark > 0.5 ? 0.52 : 0.80)
        + pillLip * 0.42
        + pillCore * 0.05
        + (uHasRealRefract < 0.5 ? 0.06 : 0.0),
        0.0,
        0.86
      ) * mask;

      gl_FragColor = vec4(specColor * alpha, alpha);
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

  /* ── Ambient Environment Texture (used only for Safari/Firefox non-SVG sheen) ─ */
  const EnvTex = {
    canvas: document.createElement('canvas'),
    dirty: true,
    ensure() {
      if (!this.dirty) return false;
      this.dirty = false;
      this.canvas.width = 64;
      this.canvas.height = 16;
      const ctx = this.canvas.getContext('2d');
      const dark = isDarkMode();
      const grad = ctx.createLinearGradient(0, 0, 64, 16);
      if (dark) {
        grad.addColorStop(0, '#101815');
        grad.addColorStop(0.5, '#1D332A');
        grad.addColorStop(1, '#121917');
      } else {
        grad.addColorStop(0, '#E9F2EE');
        grad.addColorStop(0.5, '#FFFFFF');
        grad.addColorStop(1, '#DCEAE3');
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 64, 16);
      return true;
    },
  };

  /* ── Shared Offscreen WebGL2 Renderer (with clean dispose) ──────────────── */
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
      const opts = {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        powerPreference: 'high-performance',
        failIfMajorPerformanceCaveat: false,
      };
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
        hasRealRefract: gl.getUniformLocation(prog, 'uHasRealRefract'),
        pointer: gl.getUniformLocation(prog, 'uPointer'),
        pill: gl.getUniformLocation(prog, 'uPill'),
        pillActive: gl.getUniformLocation(prog, 'uPillActive'),
        pillStretch: gl.getUniformLocation(prog, 'uPillStretch'),
        sceneTex: gl.getUniformLocation(prog, 'uSceneTex'),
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
      const { cw, ch, W, H, rect, radius, ptrX, ptrY, pill, pillActive, pillStretch, timeSec, scrollNorm, hasSvg } = params;
      if (cw <= 0 || ch <= 0) return false;

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
      }

      const gl = this.gl;
      if (EnvTex.ensure()) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, EnvTex.canvas);
      }

      gl.viewport(0, 0, cw, ch);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.prog);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.sceneTex);
      gl.uniform1i(this.uniforms.sceneTex, 0);

      gl.uniform2f(this.uniforms.size, W, H);
      gl.uniform4f(this.uniforms.rect, rect.left, rect.top, W, H);
      gl.uniform2f(this.uniforms.viewport, window.innerWidth || 390, window.innerHeight || 844);
      gl.uniform1f(this.uniforms.radius, radius);
      gl.uniform1f(this.uniforms.time, timeSec);
      gl.uniform1f(this.uniforms.dark, isDarkMode() ? 1.0 : 0.0);
      gl.uniform1f(this.uniforms.scroll, scrollNorm);
      gl.uniform1f(this.uniforms.hasRealRefract, hasSvg ? 1.0 : 0.0);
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

  /* ── Tab Bar Optical Glass Lens ───────────────────────────────────────── */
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
      this.syncSvg();
      this.scheduleDraw();
    }

    syncSvg() {
      const hasSvg = SvgRefraction.update(this.el);
      document.documentElement.dataset.lgRefract = enabled ? (hasSvg ? 'svg' : 'glass') : 'none';
      return hasSvg;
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
      this.syncSvg();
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
      ctx.strokeStyle = dark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(255, 255, 255, 0.90)';
      ctx.stroke();
      ctx.restore();
    }

    draw() {
      if (!this.alive || !enabled || prefersForcedColors()) return;
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;

      const hasSvg = this.syncSvg();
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
        pillActive = true;
        const idx = Math.max(0, Math.min(4, Number.parseInt(ind.dataset.index || '0', 10) || 0));
        const isRtl = getComputedStyle(this.el).direction === 'rtl';
        const innerW = Math.max(40, W - 12);
        const slotW = innerW / 5;
        this.pillTargetCx = isRtl ? (W - 6 - (idx + 0.5) * slotW) : (6 + (idx + 0.5) * slotW);
        if (!this.pillCx) this.pillCx = this.pillTargetCx;
        const delta = this.pillTargetCx - this.pillCx;
        if (prefersRM() || Math.abs(delta) <= 0.45) {
          this.pillCx = this.pillTargetCx;
          this.pillStretch = 0;
        } else {
          this.pillCx += delta * 0.36;
          this.pillStretch = Math.min(1, Math.abs(delta) / 26);
          this.scheduleDraw();
        }
        pill.cx = this.pillCx;
        pill.cy = H * 0.5;
        pill.hw = slotW * 0.5;
        pill.hh = Math.max(14, (H - 12) * 0.5);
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
        hasSvg,
      });

      if (!ok) this.drawFallback2D(W, H, br);
    }

    destroy() {
      this.alive = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.canvas.remove();
    }
  }

  /* ── Registry, Toggle Control & Events ───────────────────────────────── */
  const lenses = new WeakMap();
  const activeEls = new Set();

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
        if (!enabled) return;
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
    EnvTex.dirty = true;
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
      SvgRefraction.dispose();
      document.documentElement.dataset.lgRefract = 'none';
      document.documentElement.dataset.lgStatus = prefersForcedColors() ? 'forced-colors' : 'disabled';
      return false;
    }

    EnvTex.dirty = true;
    const glassOk = SharedWebGL.init();
    if (glassOk) {
      const isGl2 = typeof WebGL2RenderingContext !== 'undefined' && SharedWebGL.gl instanceof WebGL2RenderingContext;
      document.documentElement.dataset.lgStatus = `${isGl2 ? 'webgl2' : 'webgl1'}-ok`;
    } else if (!document.documentElement.dataset.lgStatus) {
      document.documentElement.dataset.lgStatus = 'fallback-2d';
    }
    mountAll();
    refreshAll();
    return true;
  }

  let ptrRAF = 0;
  let lastPtr = null;
  document.addEventListener('pointermove', (e) => {
    if (!enabled || prefersRM() || prefersForcedColors()) return;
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
    refreshAll();
  }, { passive: true });

  const mo = new MutationObserver((muts) => {
    if (!enabled) return;
    for (const m of muts) {
      if (m.type === 'attributes' && m.attributeName === 'data-index' && m.target.classList?.contains('tab-indicator')) {
        const tb = m.target.closest('.tabbar');
        const lens = tb ? lenses.get(tb) : null;
        if (lens) {
          lens.syncSvg();
          lens.scheduleDraw();
        }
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
      refraction: document.documentElement.dataset.lgRefract || 'none',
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
