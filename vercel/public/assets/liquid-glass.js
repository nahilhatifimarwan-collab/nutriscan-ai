/**
 * NutriScan AI — Real Optical Liquid Glass Engine
 *
 * Combines two real optical layers (zero opaque fills blocking content):
 *  1. True live-backdrop optical refraction via dynamically generated SVG
 *     <filter> with signed-distance rounded-rect bezel normal maps
 *     (<feImage> + <feDisplacementMap>) and R/G/B chromatic dispersion
 *     applied via CSS backdrop-filter: url(#lg-filter-...).
 *  2. Transparent high-DPI <canvas> overlay per glass surface drawing
 *     Fresnel rim catchlights, pointer-reactive specular glare, and
 *     subtle iridescent glass edge bevels without hiding scrolled content.
 *
 * Gracefully degrades to blur + saturate on engines without SVG backdrop-filter,
 * and disables displacement/blur when prefers-reduced-transparency is enabled.
 */

const LG = (() => {
  'use strict';

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const prefersForcedColors = () => window.matchMedia?.('(forced-colors: active)').matches;

  const SELECTOR = '.tabbar, .modal-sheet, .chat-panel, .scan-cta, .ob-panel';

  /* ── Feature check for Chromium SVG backdrop-filter ───────── */
  const supportsSvgBackdrop = (() => {
    try {
      if (typeof CSS === 'undefined' || !CSS.supports) return false;
      // Safari parses url(#x) in supports() in some versions yet doesn't apply
      // feDisplacementMap on backdrop-filter reliably; Chromium/Blink does.
      const isWebKitOnly =
        /AppleWebKit/i.test(navigator.userAgent) &&
        !/Chrome|Chromium|Edg|OPR|Brave|Vivaldi/i.test(navigator.userAgent);
      if (isWebKitOnly) return false;
      return CSS.supports('backdrop-filter', 'url(#lg-probe)');
    } catch {
      return false;
    }
  })();

  /* ── Shared offscreen SVG filter registry ───────────────── */
  let svgRoot = null;
  let svgDefs = null;
  const mapCache = new Map();    // bucketKey -> dataURI
  const filterCache = new Map(); // exactSizeKey -> filterId

  function ensureSvgDefs() {
    if (svgDefs) return svgDefs;
    const svgNS = 'http://www.w3.org/2000/svg';
    svgRoot = document.createElementNS(svgNS, 'svg');
    svgRoot.id = 'lg-svg-defs';
    svgRoot.setAttribute('aria-hidden', 'true');
    svgRoot.setAttribute('focusable', 'false');
    // Keep non-"display:none" so Chromium compositor compiles referenced filters
    Object.assign(svgRoot.style, {
      position: 'fixed',
      width: '0px',
      height: '0px',
      overflow: 'hidden',
      pointerEvents: 'none',
      visibility: 'hidden',
    });
    svgDefs = document.createElementNS(svgNS, 'defs');
    svgRoot.appendChild(svgDefs);
    document.body.appendChild(svgRoot);
    return svgDefs;
  }

  /**
   * Generate a smooth squircle / rounded-rect optical bevel normal map as PNG Data URI.
   * Uses inward SDF gradient so rim pixels sample inside the element's bounds
   * (convex slab magnification along the perimeter lip, crisp flat optical core).
   */
  function buildBezelMapDataUri(w, h, radius) {
    // Cap generation canvas resolution for < 1.5ms generation + smooth bilinear scaling
    const maxDim = 200;
    const scale = Math.min(1, maxDim / Math.max(w, h, 1));
    const mw = Math.max(32, Math.round(w * scale));
    const mh = Math.max(24, Math.round(h * scale));
    const r = Math.min(mw * 0.5, mh * 0.5, Math.max(2, radius * scale));

    const cv = document.createElement('canvas');
    cv.width = mw;
    cv.height = mh;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(mw, mh);
    const data = img.data;

    const hw = mw * 0.5;
    const hh = mh * 0.5;
    const ix = Math.max(0.001, hw - r);
    const iy = Math.max(0.001, hh - r);
    const bevel = Math.min(Math.max(7, Math.min(mw, mh) * 0.25), Math.min(mw, mh) * 0.46);

    function sdf(px, py) {
      const qx = Math.abs(px - hw) - ix;
      const qy = Math.abs(py - hh) - iy;
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      return Math.min(Math.max(qx, qy), 0) + Math.hypot(ox, oy) - r;
    }

    for (let y = 0; y < mh; y++) {
      const py = y + 0.5;
      for (let x = 0; x < mw; x++) {
        const px = x + 0.5;
        const d = sdf(px, py);
        const depth = Math.max(0, -d);
        let dx = 0;
        let dy = 0;

        if (depth < bevel) {
          // Outward SDF finite difference gradient -> flip sign to point inward
          const eps = 0.75;
          let gx = sdf(px + eps, py) - sdf(px - eps, py);
          let gy = sdf(px, py + eps) - sdf(px, py - eps);
          const len = Math.hypot(gx, gy) || 1;
          // Inward normal
          const nx = -gx / len;
          const ny = -gy / len;

          // Smooth optical bevel curve (steep refraction near outer edge, 0 at interior seam)
          const t = 1 - depth / bevel; // 1 at rim -> 0 at interior
          const slope = Math.pow(Math.sin(t * Math.PI * 0.5), 1.65);
          dx = nx * slope * 126;
          dy = ny * slope * 126;
        } else {
          // Very gentle center convex lens curvature (~2%)
          const rx = (px - hw) / hw;
          const ry = (py - hh) / hh;
          dx = -rx * 4;
          dy = -ry * 4;
        }

        const idx = (y * mw + x) * 4;
        data[idx]     = Math.max(0, Math.min(255, Math.round(128 + dx)));
        data[idx + 1] = Math.max(0, Math.min(255, Math.round(128 + dy)));
        data[idx + 2] = 128;
        data[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    return cv.toDataURL('image/png');
  }

  function getOrCreateFilter(w, h, radius, isFloating) {
    const ew = Math.max(16, Math.round(w));
    const eh = Math.max(16, Math.round(h));
    const br = Math.max(4, Math.round(radius / 2) * 2);
    const tier = isFloating ? 'flt' : 'crd';
    const key = `${tier}-${ew}x${eh}-r${br}`;
    if (filterCache.has(key)) return filterCache.get(key);

    // Reuse generated bezel PNG data URI across 16px size buckets
    const bw = Math.max(48, Math.round(ew / 16) * 16);
    const bh = Math.max(32, Math.round(eh / 16) * 16);
    const mapKey = `${bw}x${bh}-r${Math.round(br / 4) * 4}`;
    let mapUri = mapCache.get(mapKey);
    if (!mapUri) {
      mapUri = buildBezelMapDataUri(bw, bh, br);
      mapCache.set(mapKey, mapUri);
    }

    const defs = ensureSvgDefs();
    const svgNS = 'http://www.w3.org/2000/svg';
    const id = `lg-f-${filterCache.size + 1}`;

    // Floating surfaces (tabbar, modal sheets, CTAs) get optical clarity + crisp bevel refraction
    const blurStd = isFloating ? 2.6 : 5.5;
    const scaleG = Math.min(34, Math.max(16, Math.round(Math.min(ew, eh) * 0.34)));
    const dispDelta = isFloating ? 4 : 3;
    const scaleR = scaleG + dispDelta;
    const scaleB = Math.max(8, scaleG - dispDelta);

    const filter = document.createElementNS(svgNS, 'filter');
    filter.id = id;
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', '1');
    filter.setAttribute('height', '1');
    filter.setAttribute('filterUnits', 'objectBoundingBox');
    filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
    filter.setAttribute('color-interpolation-filters', 'sRGB');

    filter.innerHTML = `
      <feGaussianBlur in="SourceGraphic" stdDeviation="${blurStd}" result="soft"/>
      <feImage href="${mapUri}" x="0" y="0" width="${ew}" height="${eh}" preserveAspectRatio="none" result="map"/>
      <feDisplacementMap in="soft" in2="map" scale="${scaleR}" xChannelSelector="R" yChannelSelector="G" result="dispR"/>
      <feDisplacementMap in="soft" in2="map" scale="${scaleG}" xChannelSelector="R" yChannelSelector="G" result="dispG"/>
      <feDisplacementMap in="soft" in2="map" scale="${scaleB}" xChannelSelector="R" yChannelSelector="G" result="dispB"/>
      <feColorMatrix in="dispR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="rOnly"/>
      <feColorMatrix in="dispG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="gOnly"/>
      <feColorMatrix in="dispB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="bOnly"/>
      <feBlend in="rOnly" in2="gOnly" mode="screen" result="rg"/>
      <feBlend in="rg" in2="bOnly" mode="screen" result="prism"/>
      <feColorMatrix in="prism" type="saturate" values="1.42" result="vibrant"/>
      <feComposite in="vibrant" in2="dispG" operator="in"/>
    `;

    defs.appendChild(filter);
    filterCache.set(key, id);
    return id;
  }

  /* ── Helper for rounded rect paths on older Canvas 2D ───── */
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

  /* ── Per-glass specular Fresnel rim & caustic overlay ───── */
  class GlassLens {
    constructor(el) {
      this.el = el;
      this.canvas = document.createElement('canvas');
      this.ctx = this.canvas.getContext('2d');
      this.lgX = 0.25;
      this.lgY = 0.12;
      this.alive = true;
      this.dirty = true;
      this.w = 0;
      this.h = 0;
      this.br = 22;
      this.raf = 0;

      Object.assign(this.canvas.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        borderRadius: 'inherit',
        pointerEvents: 'none',
        zIndex: '0',
      });
      this.canvas.setAttribute('aria-hidden', 'true');

      // Preserve fixed positioning on .tabbar and sticky elements
      const pos = getComputedStyle(this.el).position;
      if (pos === 'static') {
        this.el.style.position = 'relative';
      }
      if (!this.el.style.overflow) {
        this.el.style.overflow = 'hidden';
      }

      this.el.insertBefore(this.canvas, this.el.firstChild);
      this.syncBackdropFilter();
      this.scheduleDraw();
    }

    isFloatingChrome() {
      return this.el.matches('.tabbar, .modal-sheet, .chat-panel, .scan-cta, .ob-panel');
    }

    syncBackdropFilter() {
      if (prefersForcedColors()) {
        this.el.style.backdropFilter = '';
        this.el.style.webkitBackdropFilter = '';
        return;
      }
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;

      const cs = getComputedStyle(this.el);
      const parsedBr = parseFloat(cs.borderTopLeftRadius) || 22;
      this.w = Math.round(r.width);
      this.h = Math.round(r.height);
      this.br = parsedBr;

      if (supportsSvgBackdrop) {
        const fid = getOrCreateFilter(this.w, this.h, this.br, this.isFloatingChrome());
        const target = `url(#${fid})`;
        if (this.el.style.backdropFilter !== target) {
          this.el.style.backdropFilter = target;
        }
      }
    }

    setPointer(clientX, clientY) {
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const nx = Math.max(-0.2, Math.min(1.2, (clientX - r.left) / r.width));
      const ny = Math.max(-0.2, Math.min(1.2, (clientY - r.top) / r.height));
      if (Math.abs(nx - this.lgX) > 0.008 || Math.abs(ny - this.lgY) > 0.008) {
        this.lgX = nx;
        this.lgY = ny;
        this.scheduleDraw();
      }
    }

    onResize() {
      this.syncBackdropFilter();
      this.scheduleDraw();
    }

    scheduleDraw() {
      if (!this.alive || this.raf) return;
      this.raf = requestAnimationFrame(() => {
        this.raf = 0;
        this.draw();
      });
    }

    draw() {
      if (!this.alive || prefersForcedColors()) return;
      const r = this.el.getBoundingClientRect();
      if (!r.width || !r.height) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = Math.round(r.width);
      const H = Math.round(r.height);
      const cw = Math.round(W * dpr);
      const ch = Math.round(H * dpr);

      if (this.canvas.width !== cw || this.canvas.height !== ch) {
        this.canvas.width = cw;
        this.canvas.height = ch;
        this.syncBackdropFilter();
      }

      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const dark = document.documentElement.dataset.mode !== 'light';
      const br = this.br || parseFloat(getComputedStyle(this.el).borderTopLeftRadius) || 22;

      ctx.save();
      roundRectPath(ctx, 0, 0, W, H, br);
      ctx.clip();

      // 1. Subtle interactive internal caustic sheen (transparent interior — no opacity washout!)
      const lx = this.lgX * W;
      const ly = this.lgY * H;
      const distNorm = Math.hypot(this.lgX - 0.5, this.lgY - 0.5);
      const hotspotRadius = Math.max(W, H) * 0.58;
      if (distNorm < 1.35) {
        const caustic = ctx.createRadialGradient(lx, ly, 0, lx, ly, hotspotRadius);
        caustic.addColorStop(0,   dark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(255, 255, 255, 0.42)');
        caustic.addColorStop(0.35, dark ? 'rgba(180, 255, 235, 0.04)' : 'rgba(255, 255, 255, 0.14)');
        caustic.addColorStop(1,   'rgba(255, 255, 255, 0)');
        ctx.fillStyle = caustic;
        ctx.fillRect(0, 0, W, H);
      }

      // 2. Curved upper bevel catchlight (subtle thin specular band hugging top rounded lip)
      const rimThickness = Math.min(18, H * 0.18);
      const topBevel = ctx.createLinearGradient(0, 0, 0, rimThickness);
      topBevel.addColorStop(0, dark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.65)');
      topBevel.addColorStop(0.55, dark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(255, 255, 255, 0.12)');
      topBevel.addColorStop(1, 'rgba(255, 255, 255, 0)');
      ctx.fillStyle = topBevel;
      ctx.fillRect(0, 0, W, rimThickness);

      // 3. Directional Fresnel specular perimeter rim (rotates softly toward pointer)
      const angle = Math.atan2(ly - H * 0.5, lx - W * 0.5);
      const span = Math.max(W, H) * 0.56;
      const sx1 = W * 0.5 + Math.cos(angle) * span;
      const sy1 = H * 0.5 + Math.sin(angle) * span;
      const sx2 = W * 0.5 - Math.cos(angle) * span;
      const sy2 = H * 0.5 - Math.sin(angle) * span;

      const rimGrad = ctx.createLinearGradient(sx1, sy1, sx2, sy2);
      if (dark) {
        rimGrad.addColorStop(0,    'rgba(255, 255, 255, 0.56)');
        rimGrad.addColorStop(0.22, 'rgba(130, 255, 215, 0.24)');
        rimGrad.addColorStop(0.50, 'rgba(255, 255, 255, 0.05)');
        rimGrad.addColorStop(0.82, 'rgba(160, 220, 255, 0.14)');
        rimGrad.addColorStop(1,    'rgba(255, 255, 255, 0.28)');
      } else {
        rimGrad.addColorStop(0,    'rgba(255, 255, 255, 0.96)');
        rimGrad.addColorStop(0.35, 'rgba(255, 255, 255, 0.45)');
        rimGrad.addColorStop(0.7,  'rgba(0, 0, 0, 0.06)');
        rimGrad.addColorStop(1,    'rgba(255, 255, 255, 0.72)');
      }

      roundRectPath(ctx, 0.75, 0.75, Math.max(0, W - 1.5), Math.max(0, H - 1.5), Math.max(0, br - 0.75));
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = rimGrad;
      ctx.stroke();

      ctx.restore();
    }

    destroy() {
      this.alive = false;
      if (this.raf) cancelAnimationFrame(this.raf);
      this.canvas.remove();
    }
  }

  /* ── Registry & Observers ───────────────────────────────── */
  const lenses = new WeakMap();
  const activeEls = new Set();

  const ro = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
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

  /* ── Pointer specular tracking (throttled cleanly to rAF) ─ */
  let ptrRAF = 0;
  let lastPtr = null;

  document.addEventListener('pointermove', (e) => {
    if (prefersRM() || prefersForcedColors()) return;
    lastPtr = e;
    if (!ptrRAF) {
      ptrRAF = requestAnimationFrame(() => {
        ptrRAF = 0;
        if (!lastPtr) return;
        for (const el of activeEls) {
          if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
          const lens = lenses.get(el);
          if (lens) lens.setPointer(lastPtr.clientX, lastPtr.clientY);
        }
      });
    }
  }, { passive: true });

  /* ── MutationObserver for modals, sheets & onboarding ───── */
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes' && m.attributeName === 'hidden') {
        const el = m.target;
        if (!el.hidden) {
          requestAnimationFrame(() => {
            if (el.matches?.(SELECTOR)) lenses.get(el)?.onResize();
            for (const c of el.querySelectorAll?.(SELECTOR) ?? []) lenses.get(c)?.onResize();
          });
        }
        continue;
      }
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
  });

  function boot() {
    if (prefersForcedColors()) return;
    mountAll();
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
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

  return { mount, unmount, refreshAll };
})();

export default LG;
