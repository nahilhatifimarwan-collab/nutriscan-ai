/**
 * NutriScan AI — Glamorous Guided Onboarding
 */
import {
  SUPPORTED_LANGUAGES,
  LANGUAGE_LABELS,
  t,
  getSavedLang,
  applyLanguage,
} from './i18n.js';

const OB = (() => {
  'use strict';

  const prefersRM = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  const ICONS = {
    leaf: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 4C12 4 5 8 5 15c0 3 2 5 5 5 7 0 10-7 10-16Z"/><path d="M4 21c2-6 6-9 11-11"/></svg>',
    camera: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.4-2h6.2l1.4 2h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z"/><circle cx="12" cy="13" r="3.4"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/></svg>',
    sparkle: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7Z"/><path d="M18.5 15.5c.3 2 1 2.7 3 3-2 .3-2.7 1-3 3-.3-2-1-2.7-3-3 2-.3 2.7-1 3-3Z"/></svg>',
    loss: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 7 6 6 4-4 8 8"/><path d="M15 17h6v-6"/></svg>',
    maintain: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M8.5 12h7"/></svg>',
    gain: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 17 6-6 4 4 8-8"/><path d="M15 7h6v6"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5 9.5-10"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
    arrowRight: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2.5 12h2M19.5 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    shield: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6l-7-3Z"/><path d="m9.5 12.2 1.8 1.8 3.5-3.8"/></svg>',
    barcode: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6v12M8 6v12M11 6v12M15 6v12M20 6v12"/></svg>',
  };

  const BADGE_PRESETS = ['INITIAL', '✦', '▲', '◈', '●', '■', '◆', '○'];

  const GOAL_CONFIGS = [
    { id: 'loss', icon: 'loss', labelKey: 'ob_goal_loss_t', subKey: 'ob_goal_loss_s', calories: 1650, split: { p: 0.30, c: 0.40, f: 0.30 } },
    { id: 'maintain', icon: 'maintain', labelKey: 'ob_goal_maint_t', subKey: 'ob_goal_maint_s', calories: 2050, split: { p: 0.25, c: 0.45, f: 0.30 } },
    { id: 'gain', icon: 'gain', labelKey: 'ob_goal_gain_t', subKey: 'ob_goal_gain_s', calories: 2550, split: { p: 0.28, c: 0.48, f: 0.24 } },
  ];

  let overlay = null;
  let resolvePromise = null;
  let currentStep = 0;

  const data = {
    name: '',
    badgeMode: 'INITIAL',
    avatar: 'T',
    mode: 'dark',
    goal: 'maintain',
    calories: 2050,
    lang: 'es',
  };

  const $ = (sel, ctx = overlay) => ctx?.querySelector(sel);
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function defaultInitial() {
    return t('default_you', data.lang).charAt(0).toUpperCase() || 'T';
  }

  function resolveAvatarText() {
    if (data.badgeMode === 'INITIAL') {
      const clean = (data.name || '').trim();
      return clean ? clean.charAt(0).toUpperCase() : defaultInitial();
    }
    return data.badgeMode;
  }

  function calcMacros(kcal, goalId) {
    const g = GOAL_CONFIGS.find((x) => x.id === goalId) || GOAL_CONFIGS[1];
    const k = Math.max(1000, Number(kcal) || 2000);
    return {
      protein: Math.round((k * g.split.p) / 4),
      carbs: Math.round((k * g.split.c) / 4),
      fat: Math.round((k * g.split.f) / 9),
    };
  }

  function applyPreviewMode(mode) {
    data.mode = mode === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.mode = data.mode;
    document.body.dataset.mode = data.mode;
    try { localStorage.setItem('nutriscan_theme_mode', data.mode); } catch { /* ignore */ }
  }

  function springIn(el) {
    if (prefersRM()) {
      el.style.opacity = '1';
      el.style.transform = 'none';
      return;
    }
    el.style.opacity = '0';
    el.style.transform = 'translate3d(0, 10px, 0)';
    el.style.transition = 'none';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.transition =
        'opacity 200ms cubic-bezier(0.22, 1, 0.36, 1), transform 220ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.opacity = '1';
      el.style.transform = 'translate3d(0, 0, 0)';
    }));
  }

  function slideOut(el, dir, fn) {
    if (prefersRM()) {
      fn?.();
      return;
    }
    el.style.transition = 'opacity 140ms cubic-bezier(0.22, 1, 0.36, 1), transform 160ms cubic-bezier(0.22, 1, 0.36, 1)';
    el.style.opacity = '0';
    el.style.transform = `translate3d(${dir > 0 ? '-20px' : '20px'}, 0, 0)`;
    el.addEventListener('transitionend', fn, { once: true });
    setTimeout(() => fn?.(), 190);
  }

  function renderTopHeader(stepIdx) {
    const hdr = $('#ob-topbar');
    if (!hdr) return;
    if (stepIdx === 0) {
      hdr.innerHTML = `
        <div class="ob-brand-pill">
          <span class="ob-brand-dot">${ICONS.leaf}</span>
          <span>NutriScan <strong>AI</strong></span>
        </div>
        <button class="ob-skip-btn" id="ob-skip" type="button">${escapeHtml(t('ob_skip', data.lang))}</button>
      `;
      hdr.querySelector('#ob-skip')?.addEventListener('click', skipOnboarding);
      return;
    }

    const isDone = stepIdx === 4;
    const stepNum = Math.min(3, stepIdx);
    hdr.innerHTML = `
      <button class="ob-back-btn" id="ob-back" type="button" aria-label="${escapeHtml(t('ob_back', data.lang))}">
        ${ICONS.back}
        <span>${escapeHtml(t('ob_back', data.lang))}</span>
      </button>
      <div class="ob-dots-row" aria-label="${escapeHtml(t('progress_aria', data.lang))}">
        ${[1, 2, 3].map((n) => `<span class="ob-dot ${n <= stepNum ? 'ob-dot--filled' : ''} ${n === stepNum && !isDone ? 'ob-dot--active' : ''}"></span>`).join('')}
      </div>
      <span class="ob-step-counter">${isDone ? escapeHtml(t('ob_done_tag', data.lang)) : `${stepNum} / 3`}</span>
    `;
    hdr.querySelector('#ob-back')?.addEventListener('click', () => advance(-1));
  }

  function buildPanel(html) {
    const panel = document.createElement('div');
    panel.className = 'ob-panel glass';
    panel.innerHTML = html;
    return panel;
  }

  const steps = [
    () => {
      const L = data.lang;
      const guides = [
        { icon: 'camera', title: t('ob_g1_t', L), desc: t('ob_g1_d', L) },
        { icon: 'sliders', title: t('ob_g2_t', L), desc: t('ob_g2_d', L) },
        { icon: 'sparkle', title: t('ob_g3_t', L), desc: t('ob_g3_d', L) },
      ];
      return buildPanel(`
        <div class="ob-welcome">
          <div class="ob-lang-row" role="group" aria-label="${escapeHtml(t('language', L))}">
            ${SUPPORTED_LANGUAGES.map((code) => `
              <button type="button" class="ob-lang-btn ${code === L ? 'ob-lang-btn--active' : ''}" data-ob-lang="${code}">${escapeHtml(LANGUAGE_LABELS[code])}</button>
            `).join('')}
          </div>
          <div class="ob-brand-row" aria-hidden="true">${ICONS.leaf}<span>NutriScan AI</span></div>
          <h1 class="ob-title">${escapeHtml(t('ob_welcome_title_1', L))}<br><span class="ob-accent">${escapeHtml(t('ob_welcome_title_2', L))}</span></h1>
          <p class="ob-lead-copy">${escapeHtml(t('ob_welcome_lead', L))}</p>

          <div class="ob-guide-list">
            ${guides.map((g) => `
              <div class="ob-guide-item">
                <span class="ob-guide-ico">${ICONS[g.icon]}</span>
                <div class="ob-guide-text">
                  <strong>${escapeHtml(g.title)}</strong>
                  <span>${escapeHtml(g.desc)}</span>
                </div>
              </div>
            `).join('')}
          </div>

          <div class="ob-privacy-note">
            <span class="ob-privacy-ico">${ICONS.shield}</span>
            <span>${escapeHtml(t('ob_privacy', L))}</span>
          </div>

          <button class="ob-cta btn btn-primary" id="ob-next-0" type="button">
            <span>${escapeHtml(t('ob_create_profile', L))}</span>
            <span class="ob-cta-arrow">${ICONS.arrowRight}</span>
          </button>
        </div>
      `);
    },

    () => {
      const L = data.lang;
      const av = resolveAvatarText();
      return buildPanel(`
        <div class="ob-step">
          <h2 class="ob-step-title">${escapeHtml(t('ob_step1_title', L))}</h2>
          <p class="ob-sub">${escapeHtml(t('ob_step1_sub', L))}</p>

          <div class="ob-identity-row">
            <div class="ob-avatar-preview" id="ob-avatar-preview" aria-hidden="true">${escapeHtml(av)}</div>
            <div class="ob-identity-field">
              <label class="ob-label-sm" for="ob-name">${escapeHtml(t('ob_name_label', L))}</label>
              <input class="ob-input field" id="ob-name" type="text" placeholder="${escapeHtml(t('ob_name_placeholder', L))}" maxlength="30" value="${escapeHtml(data.name)}" autocomplete="off" spellcheck="false">
            </div>
          </div>

          <div>
            <span class="ob-label-sm">${escapeHtml(t('ob_badge_label', L))}</span>
            <div class="ob-avatars" id="ob-avatar-grid">
              ${BADGE_PRESETS.map((b) => {
                const label = b === 'INITIAL' ? escapeHtml((data.name.trim().charAt(0) || defaultInitial()).toUpperCase()) : b;
                const active = data.badgeMode === b;
                return `<button type="button" class="ob-avatar-btn ${active ? 'ob-avatar-btn--active' : ''}" data-badge="${escapeHtml(b)}" aria-pressed="${active}">${label}</button>`;
              }).join('')}
            </div>
          </div>

          <div>
            <span class="ob-label-sm">${escapeHtml(t('ob_style_label', L))}</span>
            <div class="ob-mode-row" id="ob-mode-row">
              <button type="button" class="ob-mode-btn ${data.mode === 'dark' ? 'ob-mode-btn--active' : ''}" data-ob-mode="dark">
                <span class="ob-mode-ico">${ICONS.moon}</span>
                <span>${escapeHtml(t('ob_dark_mode', L))}</span>
              </button>
              <button type="button" class="ob-mode-btn ${data.mode === 'light' ? 'ob-mode-btn--active' : ''}" data-ob-mode="light">
                <span class="ob-mode-ico">${ICONS.sun}</span>
                <span>${escapeHtml(t('ob_light_mode', L))}</span>
              </button>
            </div>
          </div>

          <button class="ob-cta btn btn-primary" id="ob-next-1" type="button">
            <span>${escapeHtml(t('ob_choose_goal', L))}</span>
            <span class="ob-cta-arrow">${ICONS.arrowRight}</span>
          </button>
        </div>
      `);
    },

    () => {
      const L = data.lang;
      return buildPanel(`
        <div class="ob-step">
          <h2 class="ob-step-title">${escapeHtml(t('ob_step2_title', L))}</h2>
          <p class="ob-sub">${escapeHtml(t('ob_step2_sub', L))}</p>
          <div class="ob-goals" id="ob-goal-grid">
            ${GOAL_CONFIGS.map((g) => `
              <button type="button" class="ob-goal-card ${data.goal === g.id ? 'ob-goal-card--active' : ''}" data-goal="${g.id}" aria-pressed="${data.goal === g.id}">
                <span class="ob-goal-icon">${ICONS[g.icon]}</span>
                <span class="ob-goal-copy">
                  <span class="ob-goal-label">${escapeHtml(t(g.labelKey, L))}</span>
                  <span class="ob-goal-sub">${escapeHtml(t(g.subKey, L))}</span>
                </span>
              </button>
            `).join('')}
          </div>
          <button class="ob-cta btn btn-primary" id="ob-next-2" type="button">
            <span>${escapeHtml(t('ob_adjust_cal', L))}</span>
            <span class="ob-cta-arrow">${ICONS.arrowRight}</span>
          </button>
        </div>
      `);
    },

    () => {
      const L = data.lang;
      const m = calcMacros(data.calories, data.goal);
      return buildPanel(`
        <div class="ob-step">
          <h2 class="ob-step-title">${escapeHtml(t('ob_step3_title', L))}</h2>
          <p class="ob-sub">${escapeHtml(t('ob_step3_sub', L))}</p>

          <div class="ob-cal-row">
            <button class="ob-cal-btn" id="ob-cal-minus" type="button" aria-label="-50 kcal">−</button>
            <div class="ob-cal-display">
              <span class="ob-cal-value" id="ob-cal-val">${data.calories}</span>
              <span class="ob-cal-unit">${escapeHtml(t('ob_kcal_day', L))}</span>
            </div>
            <button class="ob-cal-btn" id="ob-cal-plus" type="button" aria-label="+50 kcal">+</button>
          </div>

          <input type="range" class="ob-cal-slider" id="ob-cal-slider" min="1100" max="4500" step="50" value="${data.calories}" aria-label="${escapeHtml(t('ob_step3_title', L))}">

          <div class="ob-macros-preview" id="ob-macros-preview">
            <div class="ob-macro-pill">
              <span class="ob-macro-name">${escapeHtml(t('nut_protein', L))}</span>
              <strong id="ob-macro-p">${m.protein} g</strong>
            </div>
            <div class="ob-macro-pill">
              <span class="ob-macro-name">${escapeHtml(t('nut_carbs', L))}</span>
              <strong id="ob-macro-c">${m.carbs} g</strong>
            </div>
            <div class="ob-macro-pill">
              <span class="ob-macro-name">${escapeHtml(t('nut_fat', L))}</span>
              <strong id="ob-macro-f">${m.fat} g</strong>
            </div>
          </div>

          <button class="ob-cta btn btn-primary" id="ob-next-3" type="button">
            <span>${escapeHtml(t('ob_finish_profile', L))}</span>
            <span class="ob-cta-arrow">${ICONS.check}</span>
          </button>
        </div>
      `);
    },

    () => {
      const L = data.lang;
      const nameClean = (data.name || '').trim() || t('default_you', L);
      const goalObj = GOAL_CONFIGS.find((g) => g.id === data.goal) || GOAL_CONFIGS[1];
      const m = calcMacros(data.calories, data.goal);
      return buildPanel(`
        <div class="ob-done">
          <div class="ob-done-badge" id="ob-done-badge" aria-hidden="true">${ICONS.check}</div>
          <h2 class="ob-done-title">${escapeHtml(t('ob_ready_title', L, { name: nameClean }))}</h2>
          <p class="ob-sub ob-done-sub">${escapeHtml(t('ob_ready_sub', L))}</p>

          <div class="ob-done-recap">
            <div class="ob-recap-row">
              <span class="ob-recap-avatar">${escapeHtml(resolveAvatarText())}</span>
              <div class="ob-recap-info">
                <strong>${escapeHtml(nameClean)} · ${escapeHtml(t(goalObj.labelKey, L))}</strong>
                <span>${data.calories} kcal · ${m.protein}g ${escapeHtml(t('nut_short_p', L))} · ${m.carbs}g ${escapeHtml(t('nut_short_c', L))} · ${m.fat}g ${escapeHtml(t('nut_short_f', L))}</span>
              </div>
            </div>
          </div>

          <div class="ob-next-tips">
            <div class="ob-tip-row">
              <span class="ob-tip-ico">${ICONS.camera}</span>
              <span>${escapeHtml(t('ob_tip1', L))}</span>
            </div>
            <div class="ob-tip-row">
              <span class="ob-tip-ico">${ICONS.barcode}</span>
              <span>${escapeHtml(t('ob_tip2', L))}</span>
            </div>
          </div>

          <button class="ob-cta btn btn-primary" id="ob-finish" type="button">
            <span>${escapeHtml(t('ob_open_diary', L))}</span>
            <span class="ob-cta-arrow">${ICONS.arrowRight}</span>
          </button>
        </div>
      `);
    },
  ];

  function mountStep(idx, dir = 1) {
    const container = $('#ob-step-container');
    if (!container) return;

    const old = container.querySelector('.ob-panel');
    const panel = steps[idx]();
    container.appendChild(panel);
    springIn(panel);

    if (old) {
      let removed = false;
      slideOut(old, dir, () => {
        if (!removed) {
          removed = true;
          old.remove();
        }
      });
    }

    renderTopHeader(idx);
    wireStep(idx, panel);
  }

  function wireStep(idx, panel) {
    if (idx === 0) {
      panel.querySelectorAll('[data-ob-lang]').forEach((btn) => {
        btn.addEventListener('click', () => {
          data.lang = applyLanguage(btn.dataset.obLang);
          document.dispatchEvent(new CustomEvent('onboardingLanguageChange', { detail: { lang: data.lang } }));
          mountStep(0, 1);
        });
      });
      panel.querySelector('#ob-next-0')?.addEventListener('click', () => advance(1));
      return;
    }

    if (idx === 1) {
      const inp = panel.querySelector('#ob-name');
      const preview = panel.querySelector('#ob-avatar-preview');
      const initialBtn = panel.querySelector('[data-badge="INITIAL"]');

      const refreshBadges = () => {
        const letter = ((inp?.value || '').trim().charAt(0) || defaultInitial()).toUpperCase();
        if (initialBtn) initialBtn.textContent = letter;
        if (preview) preview.textContent = data.badgeMode === 'INITIAL' ? letter : data.badgeMode;
      };

      inp?.addEventListener('input', (e) => {
        data.name = e.target.value;
        refreshBadges();
      });
      inp?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          panel.querySelector('#ob-next-1')?.click();
        }
      });

      panel.querySelector('#ob-avatar-grid')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-badge]');
        if (!btn) return;
        data.badgeMode = btn.dataset.badge;
        panel.querySelectorAll('.ob-avatar-btn').forEach((b) => {
          const on = b === btn;
          b.classList.toggle('ob-avatar-btn--active', on);
          b.setAttribute('aria-pressed', String(on));
        });
        refreshBadges();
      });

      panel.querySelector('#ob-mode-row')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ob-mode]');
        if (!btn) return;
        applyPreviewMode(btn.dataset.obMode);
        panel.querySelectorAll('.ob-mode-btn').forEach((b) => {
          b.classList.toggle('ob-mode-btn--active', b === btn);
        });
      });

      panel.querySelector('#ob-next-1')?.addEventListener('click', () => {
        data.name = (inp?.value || '').trim() || t('default_you', data.lang);
        data.avatar = resolveAvatarText();
        advance(1);
      });
      return;
    }

    if (idx === 2) {
      panel.querySelector('#ob-goal-grid')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-goal]');
        if (!btn) return;
        data.goal = btn.dataset.goal;
        const gObj = GOAL_CONFIGS.find((g) => g.id === data.goal);
        if (gObj) data.calories = gObj.calories;
        panel.querySelectorAll('.ob-goal-card').forEach((b) => {
          const on = b === btn;
          b.classList.toggle('ob-goal-card--active', on);
          b.setAttribute('aria-pressed', String(on));
        });
      });
      panel.querySelector('#ob-next-2')?.addEventListener('click', () => advance(1));
      return;
    }

    if (idx === 3) {
      const valEl = panel.querySelector('#ob-cal-val');
      const slider = panel.querySelector('#ob-cal-slider');
      const pEl = panel.querySelector('#ob-macro-p');
      const cEl = panel.querySelector('#ob-macro-c');
      const fEl = panel.querySelector('#ob-macro-f');

      const syncCalories = (next) => {
        data.calories = clamp(next, 1100, 4500);
        if (valEl) valEl.textContent = String(data.calories);
        if (slider) slider.value = String(data.calories);
        const m = calcMacros(data.calories, data.goal);
        if (pEl) pEl.textContent = `${m.protein} g`;
        if (cEl) cEl.textContent = `${m.carbs} g`;
        if (fEl) fEl.textContent = `${m.fat} g`;
      };

      slider?.addEventListener('input', (e) => syncCalories(Number(e.target.value)));
      panel.querySelector('#ob-cal-minus')?.addEventListener('click', () => syncCalories(data.calories - 50));
      panel.querySelector('#ob-cal-plus')?.addEventListener('click', () => syncCalories(data.calories + 50));
      panel.querySelector('#ob-next-3')?.addEventListener('click', () => advance(1));
      return;
    }

    if (idx === 4) {
      panel.querySelector('#ob-finish')?.addEventListener('click', finishOnboarding);
    }
  }

  function advance(dir) {
    currentStep = clamp(currentStep + dir, 0, steps.length - 1);
    mountStep(currentStep, dir);
  }

  function closeOverlay(payload) {
    document.body.classList.remove('ob-open');
    if (!overlay) {
      resolvePromise?.(payload);
      return;
    }
    const el = overlay;
    overlay = null;
    if (prefersRM()) {
      el.remove();
      resolvePromise?.(payload);
      return;
    }
    el.style.transition = 'opacity 180ms cubic-bezier(0.22, 1, 0.36, 1)';
    el.style.opacity = '0';
    el.addEventListener('transitionend', () => el.remove(), { once: true });
    setTimeout(() => el.remove(), 220);
    resolvePromise?.(payload);
  }

  function skipOnboarding() {
    try { localStorage.setItem('nutriscan_ob_done', '1'); } catch { /* ignore */ }
    document.dispatchEvent(new CustomEvent('onboardingSkipped', { detail: { lang: data.lang } }));
    closeOverlay({ skipped: true });
  }

  function finishOnboarding() {
    try { localStorage.setItem('nutriscan_ob_done', '1'); } catch { /* ignore */ }
    const cleanName = (data.name || '').trim() || t('default_you', data.lang);
    const avatar = resolveAvatarText();
    const macros = calcMacros(data.calories, data.goal);
    const detail = {
      name: cleanName,
      avatar,
      goal: data.goal,
      calories: data.calories,
      macros,
      mode: data.mode,
      lang: data.lang,
    };
    document.dispatchEvent(new CustomEvent('onboardingComplete', { detail }));
    closeOverlay(detail);
  }

  function buildOverlay() {
    const el = document.createElement('div');
    el.id = 'ob-overlay';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-label', 'NutriScan AI');
    el.innerHTML = `
      <div class="ob-bg" aria-hidden="true">
        <span class="ob-orb ob-orb-a"></span>
        <span class="ob-orb ob-orb-b"></span>
      </div>
      <div class="ob-scroll">
        <div class="ob-inner">
          <div class="ob-topbar" id="ob-topbar"></div>
          <div class="ob-step-container" id="ob-step-container"></div>
        </div>
      </div>
    `;
    return el;
  }

  function show(prefill = {}) {
    if (overlay) return Promise.resolve(null);
    data.lang = prefill.lang || getSavedLang();
    data.mode = document.documentElement.dataset.mode === 'light' ? 'light' : 'dark';
    const defYou = t('default_you', data.lang);
    if (prefill.name && !['Tú', 'You', 'Toi', 'Você', 'أنت', defYou].includes(prefill.name)) {
      data.name = prefill.name;
    }

    return new Promise((resolve) => {
      resolvePromise = resolve;
      currentStep = 0;
      overlay = buildOverlay();
      document.body.classList.add('ob-open');
      document.body.appendChild(overlay);
      overlay.style.opacity = '0';
      overlay.style.transition = prefersRM() ? 'none' : 'opacity 200ms cubic-bezier(0.22, 1, 0.36, 1)';
      requestAnimationFrame(() => requestAnimationFrame(() => {
        overlay.style.opacity = '1';
        mountStep(0, 1);
      }));
    });
  }

  return { show };
})();

window.__nutriscanOnboarding = OB;
export default OB;
