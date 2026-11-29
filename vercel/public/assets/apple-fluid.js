/**
 * Apple Fluid Interfaces — Web Physics & Gesture Layer
 * Implements WWDC Designing Fluid Interfaces principles:
 * 1. Instant pointer-down response & zero tap delay
 * 2. 1:1 direct manipulation with Pointer Capture
 * 3. Interruptible spring animations reading live presentation transform
 * 4. Velocity handoff from gesture to spring
 * 5. Exponential momentum projection: (v / 1000) * d / (1 - d)
 * 6. Progressive rubber-banding at boundaries
 * 7. Spatial consistency (transform-origin anchored to trigger)
 * 8. Scroll-edge vibrancy on translucent topbar
 * 9. Multimodal utility haptics on meaningful commits
 */

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** Apple's exponential-decay momentum projection (px). */
export function project(initialVelocityPxPerSec, decelerationRate = 0.998) {
  return (initialVelocityPxPerSec / 1000) * decelerationRate / (1 - decelerationRate);
}

/** Apple's progressive rubber-band resistance at boundaries. */
export function rubberband(overshoot, dimension, constant = 0.55) {
  const abs = Math.abs(overshoot);
  const sign = overshoot < 0 ? -1 : 1;
  return sign * (abs * dimension * constant) / (dimension + constant * abs);
}

/** Read current live translateY from computed presentation transform. */
function getLiveTranslateY(el) {
  const tf = getComputedStyle(el).transform;
  if (!tf || tf === 'none') return 0;
  try {
    return new DOMMatrixReadOnly(tf).m42;
  } catch {
    return 0;
  }
}

/** Subtle haptic pulse for meaningful commits (Utility + Causality). */
function haptic(ms = 8) {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(ms);
    }
  } catch { /* ignore */ }
}

/**
 * Interruptible spring animator using requestAnimationFrame (display-synced).
 * @param {HTMLElement} el
 * @param {object} opts
 */
function animateSpringY(el, { fromY, toY, velocity = 0, damping = 1.0, response = 0.32, onUpdate, onComplete }) {
  if (el._springRaf) {
    cancelAnimationFrame(el._springRaf);
    el._springRaf = 0;
  }

  if (prefersReducedMotion()) {
    el.style.transform = toY === 0 ? '' : `translate3d(0, ${toY}px, 0)`;
    onUpdate?.(toY);
    onComplete?.();
    return;
  }

  const omega = (2 * Math.PI) / response;
  const c = 2 * damping * omega;
  const k = omega * omega;

  let y = fromY;
  let v = velocity;
  let lastTime = performance.now();

  function step(now) {
    const dt = Math.min((now - lastTime) / 1000, 0.032);
    lastTime = now;

    const displacement = y - toY;
    const accel = -k * displacement - c * v;
    v += accel * dt;
    y += v * dt;

    el.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
    onUpdate?.(y);

    if (Math.abs(y - toY) < 0.4 && Math.abs(v) < 6) {
      el._springRaf = 0;
      el.style.transform = toY === 0 ? '' : `translate3d(0, ${toY}px, 0)`;
      onUpdate?.(toY);
      onComplete?.();
      return;
    }

    el._springRaf = requestAnimationFrame(step);
  }

  el._springRaf = requestAnimationFrame(step);
}

/** Make every .modal-sheet 1:1 draggable, interruptible, and velocity-aware. */
function initFluidSheets() {
  const sheets = document.querySelectorAll('.modal-sheet');
  for (const sheet of sheets) {
    if (sheet.dataset.fluidBound) continue;
    sheet.dataset.fluidBound = '1';

    const modal = sheet.closest('.modal');
    const backdrop = modal?.querySelector('.modal-backdrop');
    let activePointerId = null;
    let startY = 0;
    let baseY = 0;
    let currentY = 0;
    let dragging = false;
    let history = [];

    sheet.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (e.target.closest('input, textarea, select, button, a, [contenteditable]')) return;
      if (sheet.scrollTop > 2) return;

      // Interruptibility: grab mid-flight from the live presentation Y
      if (sheet._springRaf) {
        cancelAnimationFrame(sheet._springRaf);
        sheet._springRaf = 0;
      }
      baseY = getLiveTranslateY(sheet);
      startY = e.clientY;
      currentY = baseY;
      activePointerId = e.pointerId;
      dragging = false;
      history = [{ y: e.clientY, t: performance.now() }];
      try { sheet.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    });

    sheet.addEventListener('pointermove', (e) => {
      if (activePointerId !== e.pointerId) return;
      const rawDy = e.clientY - startY;

      // Hysteresis (~8px) before committing to drag
      if (!dragging) {
        if (Math.abs(rawDy) < 8) return;
        // Only start sheet drag if pulling down (or already displaced)
        if (rawDy < 0 && baseY <= 0) return;
        dragging = true;
        sheet.classList.add('is-dragging');
      }

      const rawY = baseY + rawDy;
      const height = Math.max(sheet.getBoundingClientRect().height, 260);
      currentY = rawY < 0 ? rubberband(rawY, height, 0.4) : rawY;

      sheet.style.transform = `translate3d(0, ${currentY.toFixed(2)}px, 0)`;
      if (backdrop) {
        const progress = Math.max(0, Math.min(1, 1 - currentY / (height * 0.85)));
        backdrop.style.opacity = String(progress);
      }

      const now = performance.now();
      history.push({ y: e.clientY, t: now });
      if (history.length > 6) history.shift();
    });

    const finishDrag = (e) => {
      if (activePointerId !== e.pointerId) return;
      activePointerId = null;
      try { sheet.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (!dragging) return;
      dragging = false;
      sheet.classList.remove('is-dragging');

      // Compute release velocity (px/s) from recent pointer history
      let releaseVelocity = 0;
      if (history.length >= 2) {
        const first = history[0];
        const last = history[history.length - 1];
        const dt = (last.t - first.t) / 1000;
        if (dt > 0.005) {
          releaseVelocity = (last.y - first.y) / dt;
        }
      }

      const height = Math.max(sheet.getBoundingClientRect().height, 260);
      const projectedY = currentY + project(releaseVelocity, 0.996);
      const shouldDismiss = projectedY > height * 0.34 || currentY > height * 0.42;

      if (shouldDismiss) {
        haptic(10);
        animateSpringY(sheet, {
          fromY: currentY,
          toY: height + 32,
          velocity: Math.max(releaseVelocity, 220),
          damping: 1.0,
          response: 0.28,
          onUpdate: (y) => {
            if (backdrop) {
              backdrop.style.opacity = String(Math.max(0, 1 - y / (height * 0.85)));
            }
          },
          onComplete: () => {
            sheet.style.transform = '';
            if (backdrop) backdrop.style.opacity = '';
            const closeBtn = modal?.querySelector(
              '[data-close-modal], [data-close-profile], [data-close-barcode], [data-close-recipe], [data-close-restaurant], [data-close-shopping], .modal-close',
            );
            if (closeBtn) {
              closeBtn.click();
            } else if (modal) {
              if (typeof modal._barcodeCleanup === 'function') modal._barcodeCleanup();
              modal.hidden = true;
              document.body.style.overflow = '';
            }
          },
        });
      } else {
        animateSpringY(sheet, {
          fromY: currentY,
          toY: 0,
          velocity: releaseVelocity,
          damping: 0.8, // slight momentum settle on sheet gesture release
          response: 0.32,
          onUpdate: (y) => {
            if (backdrop) {
              backdrop.style.opacity = String(Math.max(0, Math.min(1, 1 - y / (height * 0.85))));
            }
          },
          onComplete: () => {
            if (backdrop) backdrop.style.opacity = '';
          },
        });
      }
    };

    sheet.addEventListener('pointerup', finishDrag);
    sheet.addEventListener('pointercancel', finishDrag);
  }
}

/** Spatial consistency: anchor modal/popover transform-origin to last tapped trigger. */
function initSpatialOrigins() {
  let lastTriggerRect = null;

  document.addEventListener(
    'pointerdown',
    (e) => {
      const trigger = e.target.closest('button, a, [role="button"]');
      if (trigger) {
        lastTriggerRect = trigger.getBoundingClientRect();
      }
    },
    { capture: true, passive: true },
  );

  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.attributeName !== 'hidden') continue;
      const el = m.target;
      if (el.hidden) continue;

      const sheet = el.classList.contains('modal')
        ? el.querySelector('.modal-sheet')
        : el;
      if (!sheet) continue;

      if (lastTriggerRect && !prefersReducedMotion()) {
        const sr = sheet.getBoundingClientRect();
        if (sr.width > 0 && sr.height > 0) {
          const ox = Math.max(0, Math.min(sr.width, lastTriggerRect.left + lastTriggerRect.width / 2 - sr.left));
          const oy = Math.max(0, Math.min(sr.height, lastTriggerRect.top + lastTriggerRect.height / 2 - sr.top));
          sheet.style.transformOrigin = `${ox.toFixed(0)}px ${oy.toFixed(0)}px`;
        }
      }
    }
  });

  for (const target of document.querySelectorAll('.modal, .chat-panel')) {
    observer.observe(target, { attributes: true, attributeFilter: ['hidden'] });
  }
}

/** Scroll-edge vibrancy: topbar materializes only when content scrolls beneath it. */
function initScrollEdge() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;

  let ticking = false;
  const update = () => {
    ticking = false;
    topbar.classList.toggle('is-scrolled', window.scrollY > 8);
  };

  window.addEventListener(
    'scroll',
    () => {
      if (!ticking) {
        ticking = true;
        requestAnimationFrame(update);
      }
    },
    { passive: true },
  );
  update();
}

/** Utility haptics on meaningful navigation/theme commits. */
function initCommitHaptics() {
  document.addEventListener('click', (e) => {
    if (e.target.closest('.tabbar .tab, #themeChips .chip, #modeChips .chip, .btn-primary')) {
      haptic(8);
    }
  });
}

function bootAppleFluid() {
  initFluidSheets();
  initSpatialOrigins();
  initScrollEdge();
  initCommitHaptics();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootAppleFluid);
} else {
  bootAppleFluid();
}
