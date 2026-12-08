/**
 * NutriScan AI — application controller.
 * Local-first nutrition journal; all personal data stays in IndexedDB.
 */

import {
  DEFAULT_GOALS,
  getAllMeals,
  getImage,
  saveMealWithImage,
  updateMeal,
  deleteMealCascade,
  getMeta,
  setMeta,
  importRecords,
  getProfiles,
  getProfile,
  saveProfile,
  deleteProfile,
  setActiveProfile,
  getActiveProfileId,
  requestPersistentStorage,
  hydrateFromMirrorSnapshot,
  updateMirrorSnapshot,
  dataUrlToBlob,
  blobToDataUrl,
} from './db.js';
import {
  VERSION,
  VIEWS,
  esc,
  num,
  clamp,
  cleanText,
  uid,
  greeting,
  todayLabel,
  localDateKey,
  rangeStartKey,
  formatLongDate,
  formatTime,
  normalizeSearch,
  computeTotals,
  scaleNutrition,
  normalizeItem,
  validGoals,
  validMealType,
  validConfidence,
  sortMeals,
  fmt,
  safeJsonParse,
  sanitizeProfileId,
  createPinRecord,
  verifyPinRecord,
} from './core.js';
import {
  emptyState,
  mealRowHtml,
  macroRowHtml,
  modalMealViewHtml,
  modalMealEditHtml,
  rangeSummaryHtml,
} from './render.js';
import { createScanner, prepareSafeUploadImage } from './scanner.js';
import { setupSettings } from './settings.js';
import {
  TRANSLATIONS,
  t,
  tCount,
  localeFor,
  localizeMealType,
  localizeApiError,
  getSavedLang,
  normalizeLang,
  applyLanguage,
} from './i18n.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const THEME_MODE_KEY = 'nutriscan_theme_mode';
const LEGACY_THEME_MODE_KEY = 'themeMode';

function readThemeMode() {
  try {
    const saved = localStorage.getItem(THEME_MODE_KEY) || localStorage.getItem(LEGACY_THEME_MODE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
    return 'dark';
  } catch {
    return 'dark';
  }
}

function applyThemeMode(mode) {
  const next = mode === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-mode', next);
  if (document.body) document.body.setAttribute('data-mode', next);
  document.documentElement.style.colorScheme = next;
  const meta = document.querySelector('meta[name="theme-color"]:not([media])');
  if (meta) meta.setAttribute('content', next === 'light' ? '#F3F1EB' : '#0E1110');
  return next;
}

function setThemeMode(mode) {
  const next = applyThemeMode(mode);
  try {
    localStorage.setItem(THEME_MODE_KEY, next);
    localStorage.removeItem(LEGACY_THEME_MODE_KEY);
  } catch (error) {
    console.warn('[nutriscan] no se pudo guardar el modo visual', error);
  }
  return next;
}

// Paint the saved mode & language as early as possible before init().
applyThemeMode(readThemeMode());
const initialLang = getSavedLang();
applyLanguage(initialLang);
try {
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', (e) => {
      const hasSaved = localStorage.getItem(THEME_MODE_KEY) || localStorage.getItem(LEGACY_THEME_MODE_KEY);
      if (hasSaved) return;
      const next = e.matches ? 'light' : 'dark';
      applyThemeMode(next);
      const toggleBtn = document.querySelector('#theme-toggle');
      if (toggleBtn) toggleBtn.textContent = t(next === 'dark' ? 'to_light_mode' : 'to_dark_mode', state.language);
    });
  }
} catch { /* ignore */ }

const state = {
  view: 'home',
  meals: [],
  goals: { ...DEFAULT_GOALS },
  profile: '',
  bio: null,
  language: initialLang,
  theme: 'emerald',
  profiles: [],
  activeProfileId: null,
  plan: null,
  planTab: 'nutrition',
  planDayIndex: { nutrition: 0, training: 0 },
  favorites: [],
  wellness: {},
  fasting: null,
  weightHistory: [],
  chatConversations: [],
  currentChatId: null,
  advancedMode: true,
  liquidGlassMode: true,
  notifications: null,
  badges: [],
  routineProgress: {},
  range: 'week',
  historyView: 'list',
  search: '',
  quickTab: 'recent',
  detailId: null,
  editMeal: null,
};

const imageUrls = new Map();

function profileMetaKey(key) {
  const id = state.activeProfileId || getActiveProfileId();
  return 'profile:' + id + ':' + key;
}

function activeProfile() {
  return state.profiles.find((p) => p.id === (state.activeProfileId || getActiveProfileId())) || null;
}
let scanner = null;
let settings = null;
let toastTimer = null;
let profileAbort = new AbortController();
let barcodeAbort = null;
let recipeAbort = null;
let labelBusy = false;
let notificationTimers = [];

function resetProfileAbort() {
  profileAbort.abort(new DOMException('Profile switched', 'AbortError'));
  profileAbort = new AbortController();
}

/* ── Shared utilities ─────────────────────────────────────── */

function toast(message, type = '') {
  const element = $('#toast');
  element.textContent = message;
  element.className = `toast${type ? ` ${type}` : ''}`;
  element.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { element.hidden = true; }, 4600);
}

function releaseImage(imageId) {
  if (!imageId) return;
  const url = imageUrls.get(imageId);
  if (url && String(url).startsWith('blob:')) URL.revokeObjectURL(url);
  imageUrls.delete(imageId);
}

function releaseAllImages() {
  for (const imageId of [...imageUrls.keys()]) releaseImage(imageId);
}

async function ensureImageUrls(meals) {
  const pending = meals.filter((meal) => meal.imageId && !imageUrls.has(meal.imageId));
  await Promise.all(pending.map(async (meal) => {
    try {
      const record = await getImage(meal.imageId);
      imageUrls.set(meal.imageId, record?.blob ? URL.createObjectURL(record.blob) : null);
    } catch {
      imageUrls.set(meal.imageId, null);
    }
  }));
}

const apiCircuit = {
  failures: 0,
  windowStart: 0,
  blockedUntil: 0,
};

const inFlightPosts = new Map();

function buildComposedSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  const onExternalAbort = () => controller.abort(externalSignal?.reason || new DOMException('Aborted', 'AbortError'));
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

let clientSecurityToken = '';
let clientTokenPromise = null;

async function ensureClientToken(force = false) {
  if (clientSecurityToken && !force) return clientSecurityToken;
  if (clientTokenPromise && !force) return clientTokenPromise;
  clientTokenPromise = (async () => {
    try {
      const res = await fetch('/api/health?token=1', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data?.token && typeof data.token === 'string') {
          clientSecurityToken = data.token;
        }
      }
    } catch { /* ignore */ }
    clientTokenPromise = null;
    return clientSecurityToken;
  })();
  return clientTokenPromise;
}

async function postJson(path, body, timeoutMs = 60_000, { signal = null, dedupKey = '', _retriedToken = false } = {}) {
  const activeLang = state.language || getSavedLang();
  const now = Date.now();
  if (now < apiCircuit.blockedUntil) {
    const secs = Math.max(1, Math.ceil((apiCircuit.blockedUntil - now) / 1000));
    const err = new Error(t('wait_seconds_err', activeLang, { secs }));
    err.status = 429;
    err.code = 'circuit_open';
    throw err;
  }

  let flightKey = '';
  if (dedupKey) {
    flightKey = `${path}|${dedupKey}`;
  } else {
    const serialized = JSON.stringify(body || {});
    if (serialized.length <= 4096) flightKey = `${path}|${serialized}`;
  }
  if (flightKey && inFlightPosts.has(flightKey)) {
    return inFlightPosts.get(flightKey);
  }

  const runPromise = (async () => {
    const token = await ensureClientToken();
    const composed = buildComposedSignal(timeoutMs, signal);
    let response;
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (token) headers['X-NutriScan-Token'] = token;
      response = await fetch(path, {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify(body),
        signal: composed.signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      const tNow = Date.now();
      if (tNow - apiCircuit.windowStart > 30_000) {
        apiCircuit.windowStart = tNow;
        apiCircuit.failures = 0;
      }
      apiCircuit.failures += 1;
      if (apiCircuit.failures >= 3) {
        apiCircuit.blockedUntil = tNow + 15_000;
        apiCircuit.failures = 0;
      }
      const errLang = state.language || getSavedLang();
      if (error?.name === 'TimeoutError' || composed.signal.reason?.name === 'TimeoutError') {
        throw new Error(t('timeout_err', errLang));
      }
      throw new Error(t('network_err', errLang));
    } finally {
      composed.cleanup();
    }

    let payload = null;
    try { payload = await response.json(); } catch { payload = null; }
    if (!response.ok) {
      if (response.status === 403 && payload?.error?.code === 'invalid_client_token' && !_retriedToken) {
        clientSecurityToken = '';
        await ensureClientToken(true);
        return postJson(path, body, timeoutMs, { signal, dedupKey, _retriedToken: true });
      }
      const retrySec = Number(response.headers.get('Retry-After')) || null;
      if (response.status === 429) {
        apiCircuit.blockedUntil = Date.now() + Math.min(120, Math.max(5, retrySec || 30)) * 1000;
      } else if (response.status >= 500) {
        const sNow = Date.now();
        if (sNow - apiCircuit.windowStart > 30_000) {
          apiCircuit.windowStart = sNow;
          apiCircuit.failures = 0;
        }
        apiCircuit.failures += 1;
        if (apiCircuit.failures >= 3) {
          apiCircuit.blockedUntil = Date.now() + 15_000;
          apiCircuit.failures = 0;
        }
      }
      const errLang = state.language || getSavedLang();
      const errCode = payload?.error?.code || '';
      const fallbackMsg = response.status === 404
        ? t('service_unavailable_err', errLang)
        : (errLang === 'es' && payload?.error?.message ? payload.error.message : t('server_err', errLang));
      const message = localizeApiError(errCode, fallbackMsg, errLang, retrySec);
      const error = new Error(message);
      error.status = response.status;
      error.code = errCode;
      throw error;
    }
    apiCircuit.failures = 0;
    return payload;
  })();

  if (flightKey) {
    inFlightPosts.set(flightKey, runPromise);
    runPromise.finally(() => inFlightPosts.delete(flightKey)).catch(() => {});
  }
  return runPromise;
}

function localizedGreeting(lang) {
  const safe = normalizeLang(lang || state.language);
  return greeting(new Date(), safe);
}

/* ── Rendering: home ──────────────────────────────────────── */

function renderHeader() {
  const lang = state.language || getSavedLang();
  $('#topbarDate').textContent = new Intl.DateTimeFormat(localeFor(lang), {
    day: 'numeric', month: 'short',
  }).format(new Date());
  const prof = activeProfile();
  const defaultYou = t('default_you', lang);
  const rawAvatar = String(prof?.avatar || '').trim();
  const isEmojiAvatar = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(rawAvatar);
  const fallbackChar = (prof?.name || state.profile || defaultYou).trim().charAt(0).toUpperCase() || 'T';
  const safeAvatar = (!rawAvatar || isEmojiAvatar) ? fallbackChar : rawAvatar;
  const avatarEl = $('#profileAvatar');
  if (avatarEl) avatarEl.textContent = safeAvatar;
  const nameTop = $('#profileNameTop');
  const rawName = (prof?.name || state.profile || '').trim();
  const displayTopName = (!rawName || ['Tú', 'You', 'Toi', 'Você', 'أنت'].includes(rawName)) ? defaultYou : rawName;
  if (nameTop) nameTop.textContent = displayTopName;
  const g = localizedGreeting(lang);
  $('#homeGreeting').textContent = rawName && displayTopName !== defaultYou ? `${g}, ${rawName}` : g;
  $('#homeDate').textContent = todayLabel(new Date(), lang);
}

function renderHome() {
  renderHeader();
  const lang = state.language || getSavedLang();
  const today = localDateKey();
  const todayMeals = state.meals.filter((meal) => meal.date === today);
  const totals = computeTotals(todayMeals.flatMap((meal) => meal.items));
  const goals = state.goals;
  const goalKcal = Math.max(1, goals.calories || DEFAULT_GOALS.calories);
  const pct = clamp(totals.calories / goalKcal, 0, 1);

  $('#homeKcal').textContent = fmt(totals.calories, 0, lang);
  const circumference = 2 * Math.PI * 84;
  $('#ringFill').style.strokeDashoffset = String(circumference * (1 - pct));

  const remaining = goalKcal - totals.calories;
  const remainingElement = $('#homeRemaining');
  if (remaining >= 0) {
    remainingElement.textContent = t('kcal_remaining', lang, {
      rem: fmt(remaining, 0, lang),
      goal: fmt(goalKcal, 0, lang),
    });
    remainingElement.classList.remove('over');
  } else {
    remainingElement.textContent = t('kcal_over', lang, { over: fmt(Math.abs(remaining), 0, lang) });
    remainingElement.classList.add('over');
  }

  $('#homeMacros').innerHTML = [
    { name: t('nut_protein', lang), className: 'protein', value: totals.protein, goal: goals.protein },
    { name: t('nut_carbs', lang), className: 'carbs', value: totals.carbs, goal: goals.carbs },
    { name: t('nut_fat', lang), className: 'fat', value: totals.fat, goal: goals.fat },
  ].map(macroRowHtml).join('');

  $('#homeMeals').innerHTML = todayMeals.length
    ? todayMeals.map((meal) => mealRowHtml(meal, imageUrls.get(meal.imageId))).join('')
    : emptyState('camera', t('no_meals_today_title', lang), t('no_meals_today_text', lang));
  renderFavorites();
  renderWellness();
  renderFastingStatus();
  renderStreak();
}

/* ── Rendering: history ───────────────────────────────────── */

function renderHistory() {
  const lang = state.language || getSavedLang();
  const listEl = $('#historyList');
  const calEl = $('#historyCalendar');
  if (listEl) listEl.hidden = state.historyView !== 'list';
  if (calEl) calEl.hidden = state.historyView !== 'calendar';
  const start = rangeStartKey(state.range);
  const query = normalizeSearch(state.search);
  const filtered = state.meals.filter((meal) => {
    if (start && meal.date < start) return false;
    if (!query) return true;
    const haystack = normalizeSearch([
      meal.name, meal.mealType, meal.summary,
      ...meal.items.map((item) => item.name),
    ].join(' '));
    return haystack.includes(query);
  });

  const groups = new Map();
  for (const meal of filtered) {
    if (!groups.has(meal.date)) groups.set(meal.date, []);
    groups.get(meal.date).push(meal);
  }
  const days = [...groups.keys()].sort((a, b) => (a < b ? 1 : -1));
  const totalCalories = filtered.reduce((sum, meal) => sum + computeTotals(meal.items).calories, 0);

  $('#rangeSummary').innerHTML = rangeSummaryHtml({
    calories: totalCalories,
    meals: filtered.length,
    days: days.length ? totalCalories / days.length : 0,
  });

  renderHistoryChart(filtered, start);
  renderHistoryCalendar(filtered);

  if (!filtered.length) {
    $('#historyList').innerHTML = emptyState(
      'history',
      t(query ? 'no_matches_title' : 'no_history_title', lang),
      t(query ? 'no_matches_text' : 'no_history_text', lang),
    );
    return;
  }

  $('#historyList').innerHTML = days.map((day) => {
    const meals = groups.get(day);
    const dayCalories = meals.reduce((sum, meal) => sum + computeTotals(meal.items).calories, 0);
    return `<section class="day-group">
      <div class="day-head">
        <h3>${esc(formatLongDate(day, lang))}</h3>
        <span>${fmt(dayCalories, 0, lang)} kcal</span>
      </div>
      <div class="day-meals">
        ${meals.map((meal) => mealRowHtml(meal, imageUrls.get(meal.imageId))).join('')}
      </div>
    </section>`;
  }).join('');
}

async function generatePlan() {
  const lang = state.language || getSavedLang();
  const btn = $('#generateRoutineBtn');
  const status = $('#coachStatus');
  if (btn?.disabled) return;
  if (!state.bio) {
    toast(t('coach_need_bio', lang), 'error');
    navigate('settings');
    return;
  }
  const targetProfileId = state.activeProfileId || getActiveProfileId();
  const mySignal = profileAbort.signal;
  if (btn) btn.disabled = true;
  if (status) {
    status.textContent = t('coach_generating', lang);
    status.className = 'status';
  }
  try {
    const days = Number($('#coachDays')?.value || 3);
    const level = $('#coachLevel')?.value || 'beginner';
    const equipment = $('#coachEquipment')?.value || 'bodyweight';
    const planType = $('#coachPlanType')?.value || 'full';
    const notes = cleanText($('#coachNotes')?.value || '', 200);
    const goalMap = { cut: 'fat_loss', bulk: 'bulk', maintain: 'maintain' };
    const userProfile = {
      name: state.profile || t('default_you', lang),
      age: state.bio.age,
      weightKg: state.bio.weight,
      heightCm: state.bio.height,
      goal: goalMap[state.bio.goal] || 'fat_loss',
      activityLevel: state.bio.activity,
      daysPerWeek: days,
      equipment,
      experience: level,
    };
    const data = await postJson('/api/coach', {
      userProfile,
      currentDailyDeficit: state.goals.calories,
      dailyGoals: state.goals,
      planType,
      notes,
      lang,
    }, 120_000, { signal: mySignal });
    if (mySignal.aborted || state.activeProfileId !== targetProfileId) return;
    state.plan = data;
    state.planTab = planType === 'training' ? 'training' : 'nutrition';
    state.planDayIndex = { nutrition: 0, training: 0 };
    await setMeta(profileMetaKey('nutriscan_plan'), data);
    renderPlan();
    if (status) {
      status.textContent = t('coach_saved', state.language || lang);
      status.className = 'status good';
    }
    toast(t('coach_updated_toast', state.language || lang));
  } catch (error) {
    if (error?.name === 'AbortError' || state.activeProfileId !== targetProfileId) return;
    console.error('[nutriscan] coach error', error);
    if (status) {
      status.textContent = error.message;
      status.className = 'status error';
    }
    toast(error.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function hasNutritionPlan() {
  return Boolean(state.plan?.nutrition?.days?.length);
}

function hasTrainingPlan() {
  return Boolean(state.plan?.weeklyPlan?.length);
}

function renderPlanTargets(nutrition) {
  const container = $('#coachNutritionTargets');
  if (!container) return;
  if (!nutrition) {
    container.innerHTML = '';
    return;
  }
  const lang = state.language || getSavedLang();
  const rows = [
    [t('goal_kcal_label', lang).replace(/\s*\(.*\)/, ''), nutrition.dailyCalories, 'kcal'],
    [t('nut_protein', lang), nutrition.protein, 'g'],
    [t('nut_carbs', lang), nutrition.carbs, 'g'],
    [t('nut_fat', lang), nutrition.fat, 'g'],
  ];
  container.innerHTML = rows.map(([label, value, unit]) => `
    <div class="plan-target">
      <span>${esc(label)}</span>
      <strong>${fmt(value, 0, lang)}${unit === 'g' ? ' g' : ''}</strong>
    </div>
  `).join('');
}

function syncPlanSwitch() {
  for (const button of $$('#planSwitch [data-plan-tab]')) {
    const active = button.dataset.planTab === state.planTab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
  }
}

function renderPlan() {
  const lang = state.language || getSavedLang();
  const plan = state.plan;
  const summaryCard = $('#coachSummaryCard');
  const adviceCard = $('#coachAdviceCard');
  const nutritionCard = $('#coachNutritionCard');
  const trainingCard = $('#coachPlanCard');
  const switchCard = $('#planSwitchCard');

  if (!plan) {
    for (const card of [summaryCard, adviceCard, nutritionCard, trainingCard, switchCard]) {
      if (card) card.hidden = true;
    }
    return;
  }

  const nutrition = hasNutritionPlan();
  const training = hasTrainingPlan();
  const hasBoth = nutrition && training;

  if (summaryCard) {
    summaryCard.hidden = !(plan.summary || plan.coachAdvice || nutrition);
    const summaryElement = $('#coachSummary');
    if (summaryElement) {
      summaryElement.textContent = plan.summary
        || t(nutrition ? 'plan_ready_both' : 'plan_ready_train', lang);
    }
    const modelElement = $('#coachPlanModel');
    if (modelElement) modelElement.textContent = nutrition || training ? t('plan_custom', lang) : '';
    renderPlanTargets(plan.nutrition);
  }

  if (adviceCard) {
    adviceCard.hidden = !plan.coachAdvice;
    const advice = $('#coachAdvice');
    if (advice) advice.textContent = plan.coachAdvice || '';
  }

  if (switchCard) switchCard.hidden = !hasBoth;

  if (!hasBoth) {
    state.planTab = nutrition ? 'nutrition' : 'training';
  } else if (state.planTab === 'nutrition' && !nutrition) {
    state.planTab = 'training';
  } else if (state.planTab === 'training' && !training) {
    state.planTab = 'nutrition';
  }

  if (nutritionCard) nutritionCard.hidden = !nutrition || (hasBoth && state.planTab !== 'nutrition');
  if (trainingCard) trainingCard.hidden = !training || (hasBoth && state.planTab !== 'training');

  syncPlanSwitch();
  if (nutrition) renderNutrition();
  if (training) renderTraining();
}

function renderNutrition() {
  const lang = state.language || getSavedLang();
  const nutrition = state.plan?.nutrition;
  if (!nutrition?.days?.length) return;
  const index = clamp(Number(state.planDayIndex.nutrition) || 0, 0, nutrition.days.length - 1);
  state.planDayIndex.nutrition = index;

  const meta = $('#coachNutritionMeta');
  if (meta) meta.textContent = t('days_count', lang, { n: nutrition.days.length });

  const tabs = $('#coachNutritionDays');
  if (tabs) {
    tabs.innerHTML = nutrition.days.map((day, dayIndex) => `
      <button type="button" role="tab" data-plan-nutrition-day="${dayIndex}" aria-selected="${dayIndex === index}" class="${dayIndex === index ? 'active' : ''}">${esc(day.dayName)}</button>
    `).join('');
  }

  const container = $('#coachNutritionDay');
  if (container) {
    const day = nutrition.days[index];
    container.innerHTML = day.meals.map((meal) => `
      <article class="plan-meal">
        <div class="plan-meal-head">
          <span class="plan-meal-name">${esc(meal.name)}</span>
          ${meal.time ? `<span class="plan-meal-time">${esc(meal.time)}</span>` : ''}
          <strong class="plan-meal-kcal">${fmt(meal.kcal, 0, lang)} kcal</strong>
        </div>
        <h3>${esc(meal.title)}</h3>
        <p class="plan-meal-macros">${esc(t('nut_short_p', lang))} ${fmt(meal.protein, 0, lang)} g · ${esc(t('nut_short_c', lang))} ${fmt(meal.carbs, 0, lang)} g · ${esc(t('nut_short_f', lang))} ${fmt(meal.fat, 0, lang)} g</p>
        ${meal.foods.length
          ? `<ul class="plan-foods">${meal.foods.map((food) => `<li>${esc(food)}</li>`).join('')}</ul>`
          : ''}
      </article>
    `).join('') || `<p class="plan-empty">${esc(t('day_no_meals', lang))}</p>`;
  }

  const hydration = $('#coachHydration');
  if (hydration) hydration.textContent = nutrition.hydration ? `${t('hydration_prefix', lang)}: ${nutrition.hydration}` : '';
}

function renderTraining() {
  const lang = state.language || getSavedLang();
  const plan = state.plan;
  if (!plan?.weeklyPlan?.length) return;
  const index = clamp(Number(state.planDayIndex.training) || 0, 0, plan.weeklyPlan.length - 1);
  state.planDayIndex.training = index;

  const meta = $('#coachPlanMeta');
  if (meta) meta.textContent = t('days_count', lang, { n: plan.weeklyPlan.length });

  const tabs = $('#coachTabs');
  if (tabs) {
    tabs.innerHTML = plan.weeklyPlan.map((day, dayIndex) => `
      <button type="button" role="tab" data-coach-day="${dayIndex}" aria-selected="${dayIndex === index}" class="${dayIndex === index ? 'active' : ''}">${esc(day.dayName)}</button>
    `).join('');
  }

  showCoachDay(index);
}

function showCoachDay(index) {
  const lang = state.language || getSavedLang();
  const plan = state.plan;
  if (!plan?.weeklyPlan?.[index]) return;
  state.planDayIndex.training = index;
  const day = plan.weeklyPlan[index];
  const container = $('#coachDay');
  if (!container) return;
  const completed = state.routineProgress?.[index] || [];
  container.innerHTML = `
    <p class="muted small">${esc(day.focus || '')}</p>
    <div class="plan-exercises">
      ${day.exercises.map((exercise, exerciseIndex) => `
        <label class="plan-exercise">
          <input type="checkbox" data-coach-ex="${index}-${exerciseIndex}" ${completed.includes(exerciseIndex) ? 'checked' : ''}>
          <span>
            <strong>${esc(exercise.name)}</strong>
            <span class="plan-exercise-meta">${exercise.sets} × ${esc(exercise.reps)} · ${esc(t('rest_label', lang))} ${esc(exercise.rest)}</span>
            ${exercise.notes ? `<span class="plan-exercise-notes">${esc(exercise.notes)}</span>` : ''}
          </span>
        </label>
      `).join('')}
    </div>
    ${day.cardio ? `<p class="plan-cardio"><strong>${esc(t('cardio_label', lang))}:</strong> ${esc(day.cardio)}</p>` : ''}
  `;

  const tabs = $('#coachTabs');
  if (tabs) {
    for (const button of tabs.querySelectorAll('[data-coach-day]')) {
      const active = Number(button.dataset.coachDay) === index;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
    }
  }
}

function renderAll() {
  renderHome();
  renderHistory();
  settings?.refreshStorage();
  if (state.view === 'coach' && typeof renderCoachDashboard === 'function') {
    renderCoachDashboard();
  }
}

/* ── Navigation ───────────────────────────────────────────── */

function showView(name) {
  const view = VIEWS.includes(name) ? name : 'home';
  state.view = view;
  for (const section of $$('.view')) {
    section.classList.toggle('active', section.dataset.view === view);
  }
  for (const tab of $$('.tab')) {
    const active = tab.dataset.nav === view;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  $('#tabIndicator').dataset.index = String(VIEWS.indexOf(view));

  if (view === 'home') renderHome();
  if (view === 'history') renderHistory();
  if (view === 'coach') {
    renderPlan();
    if (typeof renderCoachDashboard === 'function') renderCoachDashboard();
    const dateInput = $('#weightEntryDate');
    if (dateInput && !dateInput.value) dateInput.value = localDateKey();
  }
  if (view === 'settings') { settings?.onShow(); if (typeof renderBadges === 'function') renderBadges(); }

  applyAdvancedMode();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

window.renderPlan = renderPlan;

function navigate(name) {
  const view = VIEWS.includes(name) ? name : 'home';
  showView(view);
  const hash = `#${view}`;
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

/* ── Meal detail modal ────────────────────────────────────── */

function openModal() {
  const modal = $('#mealModal');
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  requestAnimationFrame(() => modal.querySelector('.modal-close')?.focus({ preventScroll: true }));
}

function closeModal() {
  const modal = $('#mealModal');
  modal.hidden = true;
  document.body.style.overflow = '';
  state.detailId = null;
  state.editMeal = null;
}

function showMealModal(id, edit = false) {
  const meal = state.meals.find((entry) => entry.id === id);
  if (!meal) {
    toast(t('meal_not_found', state.language), 'error');
    return;
  }
  state.detailId = id;
  if (edit) {
    state.editMeal = JSON.parse(JSON.stringify(meal));
    renderModalEdit();
  } else {
    state.editMeal = null;
    $('#modalContent').innerHTML = modalMealViewHtml(meal, imageUrls.get(meal.imageId));
    $('#modalContent [data-edit-meal]')?.addEventListener('click', () => showMealModal(id, true));
    $('#modalContent [data-delete-meal]')?.addEventListener('click', () => deleteMeal(id));
  }
  openModal();
}

function renderModalEdit() {
  if (!state.editMeal) return;
  $('#modalContent').innerHTML = modalMealEditHtml(state.editMeal);
  $('#editCancelBtn')?.addEventListener('click', () => showMealModal(state.editMeal.id, false));
  $('#editSaveBtn')?.addEventListener('click', saveMealEdits);
  $('#modalContent [data-delete-meal]')?.addEventListener('click', () => deleteMeal(state.editMeal.id));
  for (const button of $$('#modalContent [data-edit-remove]')) {
    button.addEventListener('click', () => {
      gatherEditForm();
      state.editMeal.items.splice(Number(button.dataset.editRemove), 1);
      renderModalEdit();
    });
  }
}

function gatherEditForm() {
  const meal = state.editMeal;
  if (!meal) return;
  meal.name = cleanText($('#editMealName')?.value, 90) || meal.name;
  meal.mealType = validMealType($('#editMealType')?.value);
  const items = [];
  for (const row of $$('#modalContent .edit-item-row')) {
    const index = Number(row.dataset.index);
    const original = meal.items[index];
    if (!original) continue;
    const name = cleanText(row.querySelector('[data-edit-name]')?.value, 90) || original.name;
    const grams = clamp(Math.round(num(row.querySelector('[data-edit-grams]')?.value) || original.grams), 1, 2000);
    const next = { ...original, name };
    scaleNutrition(next, grams);
    items.push(next);
  }
  meal.items = items;
}

async function saveMealEdits() {
  const lang = state.language || getSavedLang();
  const meal = state.editMeal;
  if (!meal) return;
  gatherEditForm();
  if (!meal.items.length) {
    toast(t('need_one_food_edit', lang), 'error');
    return;
  }
  meal.name = cleanText(meal.name, 90) || t('meal_type_lunch', lang);
  meal.totals = computeTotals(meal.items);
  try {
    await updateMeal(meal);
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  state.meals = sortMeals(state.meals.map((entry) => (entry.id === meal.id ? meal : entry)));
  renderAll();
  showMealModal(meal.id, false);
  toast(t('changes_saved_toast', lang));
}

async function deleteMeal(id) {
  const lang = state.language || getSavedLang();
  const meal = state.meals.find((entry) => entry.id === id);
  if (!meal) return;
  if (!window.confirm(t('delete_meal_confirm', lang, { name: meal.name }))) return;
  try {
    await deleteMealCascade(meal.id, meal.imageId);
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  state.meals = state.meals.filter((entry) => entry.id !== meal.id);
  releaseImage(meal.imageId);
  closeModal();
  renderAll();
  toast(t('meal_deleted_toast', lang));
}

/* ── Data loading & migration ─────────────────────────────── */

async function ensureProfiles() {
  let profiles = await getProfiles();
  if (!profiles.length) {
    const legacyName = cleanText(await getMeta('profile', ''), 40);
    const defaultProfile = {
      id: 'default',
      name: legacyName || t('default_you', state.language),
      avatar: (legacyName || t('default_you', state.language)).trim().charAt(0).toUpperCase() || 'T',
      createdAt: new Date().toISOString(),
    };
    await saveProfile(defaultProfile);
    const legacyGoals = await getMeta('goals', null);
    const legacyBio = await getMeta('bio', null);
    const legacyPlan = await getMeta('nutriscan_plan', null);
    const legacyRoutine = await getMeta('nutriscan_routine', null);
    const legacyProgress = await getMeta('routine_progress', null);
    if (legacyGoals) await setMeta('profile:default:goals', legacyGoals);
    if (legacyBio) await setMeta('profile:default:bio', legacyBio);
    if (legacyPlan) await setMeta('profile:default:nutriscan_plan', legacyPlan);
    if (legacyRoutine) await setMeta('profile:default:nutriscan_routine', legacyRoutine);
    if (legacyProgress) await setMeta('profile:default:routine_progress', legacyProgress);
    await setMeta('activeProfile', 'default');
    try { localStorage.setItem('nutriscan_active_profile', 'default'); } catch { /* ignore */ }
    profiles = [defaultProfile];
  }
  state.profiles = profiles;
  let activeId = null;
  try { activeId = localStorage.getItem('nutriscan_active_profile'); } catch { /* ignore */ }
  if (!activeId) activeId = await getMeta('activeProfile', profiles[0].id);
  if (!profiles.some((p) => p.id === activeId)) activeId = profiles[0].id;
  state.activeProfileId = activeId;
  setActiveProfile(activeId);
  await setMeta('activeProfile', activeId);
}

async function loadData() {
  await ensureProfiles();
  const active = state.activeProfileId;
  const mk = (key) => `profile:${active}:${key}`;

  const [meals, goals, profileName, languageMeta, bio, plan, routine, routineProgress, theme, favorites, wellness, fasting, notifications, advancedMode, liquidGlassMeta, badges] = await Promise.all([
    getAllMeals(),
    getMeta(mk('goals'), {}),
    getMeta(mk('profile'), ''),
    getMeta('language', ''),
    getMeta(mk('bio'), null),
    getMeta(mk('nutriscan_plan'), null),
    getMeta(mk('nutriscan_routine'), null),
    getMeta(mk('routine_progress'), {}),
    getMeta('theme', 'emerald'),
    getMeta(mk('favorites'), []),
    getMeta(mk('wellness'), {}),
    getMeta(mk('fasting'), null),
    getMeta(mk('notifications'), null),
    getMeta('advancedMode', true),
    getMeta('liquidGlass', null),
    getMeta(mk('badges'), []),
  ]);
  state.meals = meals;
  state.favorites = Array.isArray(favorites) ? favorites : [];
  state.wellness = (wellness && typeof wellness === 'object') ? wellness : {};
  state.fasting = fasting || null;
  state.notifications = notifications || null;
  state.advancedMode = Boolean(advancedMode);
  let savedGlassLocal = '';
  try { savedGlassLocal = (localStorage.getItem('nutriscan_liquid_glass') || '').toLowerCase(); } catch { /* ignore */ }
  if (savedGlassLocal === 'off' || savedGlassLocal === '0' || savedGlassLocal === 'false') {
    state.liquidGlassMode = false;
  } else if (savedGlassLocal === 'on' || savedGlassLocal === '1' || savedGlassLocal === 'true') {
    state.liquidGlassMode = true;
  } else if (liquidGlassMeta === 'off' || liquidGlassMeta === false) {
    state.liquidGlassMode = false;
  } else {
    state.liquidGlassMode = true;
  }
  state.badges = Array.isArray(badges) ? badges : [];

  let resolvedGoals = goals;
  let resolvedBio = bio;
  if (!resolvedGoals || typeof resolvedGoals !== 'object' || !Object.keys(resolvedGoals).length) {
    const legacyGoals = await getMeta('goals', null);
    if (legacyGoals && typeof legacyGoals === 'object' && Object.keys(legacyGoals).length) {
      resolvedGoals = legacyGoals;
      try { await setMeta(mk('goals'), legacyGoals); } catch { /* ignore */ }
    }
  }
  if (!resolvedBio || typeof resolvedBio !== 'object') {
    const legacyBio = await getMeta('bio', null);
    if (legacyBio) {
      resolvedBio = legacyBio;
      try { await setMeta(mk('bio'), legacyBio); } catch { /* ignore */ }
    }
  }

  let resolvedPlan = plan;
  if (!resolvedPlan) {
    const legacyPlan = await getMeta('nutriscan_plan', null);
    if (legacyPlan) {
      resolvedPlan = legacyPlan;
      try { await setMeta(mk('nutriscan_plan'), legacyPlan); } catch { /* ignore */ }
    }
  }

  let resolvedProgress = routineProgress;
  if (!resolvedProgress || !Object.keys(resolvedProgress).length) {
    const legacyProg = await getMeta('routine_progress', null);
    if (legacyProg && Object.keys(legacyProg).length) {
      resolvedProgress = legacyProg;
      try { await setMeta(mk('routine_progress'), legacyProg); } catch { /* ignore */ }
    }
  }

  state.goals = validGoals(resolvedGoals, DEFAULT_GOALS);
  const prof = activeProfile();
  state.profile = prof ? prof.name : cleanText(profileName || '', 40);
  const localLang = getSavedLang();
  state.language = normalizeLang(languageMeta || localLang || 'es');
  if (!languageMeta && localLang) {
    try { await setMeta('language', state.language); } catch { /* ignore */ }
  }
  state.theme = theme || 'emerald';
  document.body.dataset.theme = state.theme;
  state.bio = resolvedBio || null;
  const wh = await getMeta(mk('weightHistory'), []);
  state.weightHistory = Array.isArray(wh) ? wh : [];
  const ch = await getMeta(mk('chatConversations'), []);
  let resolvedChats = Array.isArray(ch) ? ch : [];
  let localChat = [];
  try {
    const parsedLocal = safeJsonParse(localStorage.getItem(`nutriscan_chat_${active || 'default'}`) || '[]');
    if (Array.isArray(parsedLocal)) localChat = parsedLocal;
  } catch { /* ignore */ }
  const countMsgs = (list) => list.reduce((acc, c) => acc + (Array.isArray(c?.messages) ? c.messages.length : 0), 0);
  if (localChat.length && (!resolvedChats.length || countMsgs(localChat) > countMsgs(resolvedChats))) {
    resolvedChats = localChat;
    try { await setMeta(mk('chatConversations'), localChat); } catch { /* ignore */ }
  }
  state.chatConversations = resolvedChats.map((c) => ({
    ...c,
    messages: Array.isArray(c?.messages)
      ? c.messages.filter((m) => !(m?.role === 'ai' && m?.text === '…'))
      : [],
  }));
  state.currentChatId = state.chatConversations.length ? state.chatConversations[0].id : null;
  applyLanguage(state.language);
  state.plan = resolvedPlan || (routine && routine.weeklyPlan
    ? {
      summary: routine.summary || '',
      coachAdvice: routine.coachAdvice || '',
      weeklyPlan: routine.weeklyPlan,
    }
    : null);
  state.routineProgress = resolvedProgress || {};
  state.planDayIndex = { nutrition: 0, training: 0 };
  await ensureImageUrls(state.meals);
}
async function reloadData() {
  await loadData();
  renderHome();
  renderHistory();
  settings?.refreshStorage();
}

function migrateLegacyMeals() {
  let legacy = [];
  try {
    legacy = JSON.parse(localStorage.getItem('nutriscan_meals_v1') || '[]');
  } catch {
    legacy = [];
  }
  if (!Array.isArray(legacy) || !legacy.length) return { meals: [], images: [] };

  const meals = [];
  const images = [];
  for (const raw of legacy.slice(0, 500)) {
    if (!raw || !Array.isArray(raw.items) || !raw.items.length) continue;
    let imageId = null;
    if (typeof raw.photo === 'string' && raw.photo.startsWith('data:')) {
      try {
        const blob = dataUrlToBlob(raw.photo);
        if (blob.size) {
          imageId = uid('img');
          images.push({
            id: imageId,
            blob,
            mime: blob.type || 'image/jpeg',
            createdAt: raw.date || new Date().toISOString(),
          });
        }
      } catch { /* skip broken legacy photo */ }
    }
    const items = raw.items.map((item) => normalizeItem({
      ...item,
      grams: item.grams ?? item.portion_g,
      searchQuery: item.searchQuery ?? item.query ?? item.name,
      nutritionStatus: item.nutritionStatus
        || (num(item.calories) || num(item.protein) || num(item.carbs) || num(item.fat) ? 'matched' : 'unavailable'),
    }))
      .filter((item) => item.name && item.name !== 'Alimento' && item.name !== 'Food');
    if (!items.length) continue;
    const date = localDateKey(raw.date || new Date());
    const createdAt = raw.date && !Number.isNaN(new Date(raw.date).getTime())
      ? new Date(raw.date).toISOString()
      : new Date().toISOString();
    meals.push({
      id: uid('meal'),
      profileId: 'default',
      date,
      createdAt,
      name: cleanText(raw.mealName, 90) || 'Comida',
      mealType: validMealType(raw.mealType),
      confidence: validConfidence(raw.confidence),
      summary: cleanText(raw.note, 500),
      note: '',
      items,
      totals: computeTotals(items),
      imageId,
      source: { model: '', nutritionProvider: 'Motor NutriScan' },
    });
  }
  return { meals, images };
}

async function runLegacyMigration() {
  const alreadyDone = await getMeta('migrated_v1', false);
  if (alreadyDone) return 0;
  const { meals, images } = migrateLegacyMeals();
  if (meals.length) await importRecords({ meals, images });
  await setMeta('migrated_v1', true);
  return meals.length;
}

/* ── Save from scanner ────────────────────────────────────── */

async function saveScannerMeal(meal, blob, previewUrl) {
  const imageRecord = blob && meal.imageId
    ? { id: meal.imageId, blob, mime: blob.type || 'image/jpeg', createdAt: meal.createdAt }
    : null;
  await saveMealWithImage(meal, imageRecord);
  if (meal.imageId && previewUrl) imageUrls.set(meal.imageId, previewUrl);
  state.meals = sortMeals([meal, ...state.meals.filter((entry) => entry.id !== meal.id)]);
  renderAll();
}

/* ── Shell events ─────────────────────────────────────────── */

function bindShell() {
  document.addEventListener('click', (event) => {
    const nav = event.target.closest('[data-nav]');
    if (nav) {
      event.preventDefault();
      navigate(nav.dataset.nav);
      return;
    }
    const mealButton = event.target.closest('[data-meal]');
    if (mealButton) {
      showMealModal(mealButton.dataset.meal);
    }
    const generateButton = event.target.closest('#generateRoutineBtn');
    if (generateButton) {
      event.preventDefault();
      generatePlan();
      return;
    }
    const planTabButton = event.target.closest('[data-plan-tab]');
    if (planTabButton) {
      state.planTab = planTabButton.dataset.planTab === 'training' ? 'training' : 'nutrition';
      renderPlan();
      return;
    }
    const nutritionDayButton = event.target.closest('[data-plan-nutrition-day]');
    if (nutritionDayButton) {
      state.planDayIndex.nutrition = Number(nutritionDayButton.dataset.planNutritionDay) || 0;
      renderNutrition();
    }
  });

  $('#rangeChips').addEventListener('click', (event) => {
    const button = event.target.closest('[data-range]');
    if (!button) return;
    state.range = button.dataset.range;
    for (const chip of $$('#rangeChips [data-range]')) {
      const active = chip === button;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-selected', String(active));
    }
    renderHistory();
  });

  $('#historyViewToggle')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-history-view]');
    if (!button) return;
    state.historyView = button.dataset.historyView === 'calendar' ? 'calendar' : 'list';
    for (const chip of $$('#historyViewToggle [data-history-view]')) {
      const active = chip === button;
      chip.classList.toggle('active', active);
      chip.setAttribute('aria-selected', String(active));
    }
    renderHistory();
  });

  let searchTimer = null;
  $('#historySearch').addEventListener('input', (event) => {
    clearTimeout(searchTimer);
    const value = event.target.value;
    searchTimer = setTimeout(() => {
      state.search = value;
      renderHistory();
    }, 140);
  });

  $('#profileSwitcherBtn')?.addEventListener('click', openProfileSwitcher);
  $('#lockProfileBtn')?.addEventListener('click', lockActiveProfile);
  $('#barcodeBtn')?.addEventListener('click', openBarcodeScanner);
  $('#labelBtn')?.addEventListener('click', openLabelScanner);
  $('#favoriteDraftBtn')?.addEventListener('click', saveCurrentDraftAsFavorite);
  $('#homeFavoritesHead')?.addEventListener('click', (event) => {
    const tabBtn = event.target.closest('[data-quick-tab]');
    if (!tabBtn) return;
    state.quickTab = tabBtn.dataset.quickTab === 'favorites' ? 'favorites' : 'recent';
    renderFavorites();
  });
  $('#suggestRecipeBtn')?.addEventListener('click', suggestRecipe);
  $('#printPlanBtn')?.addEventListener('click', printPlan);
  $('#shoppingListBtn')?.addEventListener('click', openShoppingList);
  for (const element of $$('[data-close-shopping]')) {
    element.addEventListener('click', closeShoppingList);
  }
  for (const element of $$('[data-close-recipe]')) {
    element.addEventListener('click', closeRecipeModal);
  }
  for (const element of $$('[data-close-barcode]')) {
    element.addEventListener('click', closeBarcodeScanner);
  }
  for (const element of $$('[data-close-profile]')) {
    element.addEventListener('click', closeProfileSwitcher);
  }
  for (const element of $$('[data-close-modal]')) {
    element.addEventListener('click', closeModal);
  }
  for (const element of $$('[data-close-restaurant]')) {
    element.addEventListener('click', closeRestaurantMode);
  }

  $('#coachQuickActions')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-coach-action]');
    if (!button) return;
    const action = button.dataset.coachAction;
    if (action === 'water') {
      const current = Number(todayWellness().water) || 0;
      await saveWellness({ water: Math.min(8, current + 1) });
      renderWellness();
      renderCoachDashboard();
      toast(t(current >= 8 ? 'water_done_toast' : 'water_added_toast', state.language));
      return;
    }
    if (action === 'recipe') {
      await suggestRecipe();
      return;
    }
    if (action === 'history') {
      navigate('history');
      return;
    }
    if (action === 'shopping') {
      openShoppingList();
      return;
    }
    if (action === 'restaurant') {
      openRestaurantMode();
    }
  });

  $('#challengeDoneBtn')?.addEventListener('click', toggleWeeklyChallenge);
  $('#exportCsvBtn')?.addEventListener('click', exportMealsCsv);
  $('#addWeightBtn')?.addEventListener('click', addWeightEntry);

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!$('#mealModal').hidden) closeModal();
      else if (!$('#profileModal').hidden) closeProfileSwitcher();
      else if (!$('#barcodeModal').hidden) closeBarcodeScanner();
      else if (!$('#recipeModal').hidden) closeRecipeModal();
      else if (!$('#shoppingModal').hidden) closeShoppingList();
      else if (!$('#restaurantModal').hidden) closeRestaurantMode();
    }
  });

  window.addEventListener('online', updateConnectivity);
  window.addEventListener('offline', updateConnectivity);
  window.addEventListener('hashchange', () => navigate(location.hash.replace('#', '')));
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      navigate('history');
      setTimeout(() => $('#historySearch')?.focus(), 50);
    }
  });

  const chatFab = $('#chatFab');
  const chatPanel = $('#chatPanel');
  const chatClose = $('#chatClose');
  const chatForm = $('#chatForm');
  const chatInput = $('#chatInput');
  const chatMessages = $('#chatMessages');

  if (chatFab && chatPanel) {
    chatFab.addEventListener('click', () => {
      if (!state.chatConversations.length) createNewChat();
      renderChatSidebar();
      const current = state.chatConversations.find((c) => c.id === state.currentChatId);
      if (current) renderChatMessages(current);
      chatPanel.hidden = !chatPanel.hidden;
      if (!chatPanel.hidden) {
        setTimeout(() => chatInput?.focus(), 150);
      }
    });
  }
  if (chatClose && chatPanel) {
    chatClose.addEventListener('click', () => { chatPanel.hidden = true; });
  }
  let chatBusy = false;
  if (chatForm && chatInput && chatMessages) {
    chatForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (chatBusy) return;
      const text = cleanText(chatInput.value, 600);
      if (!text) return;
      if (!state.currentChatId) createNewChat();
      const reqProfileId = state.activeProfileId || getActiveProfileId();
      const targetChatId = state.currentChatId;
      const mySignal = profileAbort.signal;
      chatInput.value = '';
      chatBusy = true;

      appendChatMessage('user', text, true);
      // Render pending indicator in DOM only so closing mid-request never persists '…'
      appendChatMessage('ai', '…', false);
      const pendingBubble = chatMessages.querySelector('.chat-bubble.ai:last-child');
      const conv = state.chatConversations.find((c) => c.id === targetChatId);

      const finishBubble = (replyText) => {
        const cleanReply = String(replyText || '').replace(/\r\n?/g, '\n').trim().slice(0, 6000) || t('no_reply', state.language);
        if (conv) {
          conv.messages.push({ role: 'ai', text: cleanReply, createdAt: new Date().toISOString() });
          conv.updatedAt = new Date().toISOString();
        }
        saveChatConversations(reqProfileId);
        if (state.activeProfileId !== reqProfileId) return;
        if (state.currentChatId === targetChatId) {
          if (pendingBubble && pendingBubble.isConnected) {
            pendingBubble.innerHTML = formatChatMarkdown(cleanReply);
          } else {
            const bubbles = chatMessages.querySelectorAll('.chat-bubble.ai');
            if (bubbles.length) bubbles[bubbles.length - 1].innerHTML = formatChatMarkdown(cleanReply);
          }
          chatMessages.scrollTop = chatMessages.scrollHeight;
        }
        renderChatSidebar();
      };

      try {
        const recent = conv ? conv.messages.slice(-5, -1) : [];
        const context = recent
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${cleanText(m.text, 350)}`)
          .join('\n')
          .slice(0, 1600);
        const data = await postJson('/api/chat', { message: text, context, lang: state.language }, 60_000, { signal: mySignal });
        finishBubble(data?.reply || t('no_reply', state.language));
      } catch (error) {
        if (error?.name === 'AbortError' || state.activeProfileId !== reqProfileId) return;
        finishBubble(error.message);
      } finally {
        chatBusy = false;
      }
    });
  }
}

function updateConnectivity() {
  $('#offlineBanner').hidden = navigator.onLine;
}

function registerServiceWorker() {
  // boot.js owns registration and the one-time cache reset. If it could not
  // load for any reason, fall back to a minimal registration.
  if (window.NutriScanBoot) {
    window.NutriScanBoot.checkForUpdate?.();
    return;
  }
  if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
  navigator.serviceWorker.register(`/sw.js?v=${encodeURIComponent(VERSION)}`, { updateViaCache: 'none' })
    .then((registration) => registration.update().catch(() => {}))
    .catch((error) => console.warn('[nutriscan] service worker registration failed', error));
}

/* -- Security PIN Lock & AES-256 Backup Dialog ------------ */
const SESSION_UNLOCK_KEY = 'nutriscan_unlocked_profiles_v1';
const SESSION_PIN_FAIL_KEY = 'nutriscan_pin_failures_v1';
let unlockedProfiles = (() => {
  try {
    const raw = sessionStorage.getItem(SESSION_UNLOCK_KEY);
    const list = raw ? safeJsonParse(raw) : [];
    return new Set(Array.isArray(list) ? list.map((id) => sanitizeProfileId(id, '')) : []);
  } catch {
    return new Set();
  }
})();

function saveUnlockedSession() {
  try {
    sessionStorage.setItem(SESSION_UNLOCK_KEY, JSON.stringify([...unlockedProfiles].filter(Boolean)));
  } catch { /* ignore */ }
}

function readPinFailMap() {
  try {
    const raw = sessionStorage.getItem(SESSION_PIN_FAIL_KEY);
    const parsed = raw ? safeJsonParse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePinFailMap(map) {
  try { sessionStorage.setItem(SESSION_PIN_FAIL_KEY, JSON.stringify(map)); } catch { /* ignore */ }
}

function isProfileLocked(profile) {
  return Boolean(profile?.pinHash && profile?.pinSalt) && !unlockedProfiles.has(profile.id);
}

function syncSecurityButtons() {
  const hasPin = Boolean(activeProfile()?.pinHash && activeProfile()?.pinSalt);
  const topBtn = $('#lockProfileBtn');
  if (topBtn) topBtn.hidden = !hasPin;
  const setBtn = $('#lockProfileSettingsBtn');
  if (setBtn) setBtn.hidden = !hasPin;
}

function openSecurityDialog(opts = {}) {
  return new Promise((resolve) => {
    const modal = $('#authModal');
    const titleEl = $('#authModalTitle');
    const subEl = $('#authModalSub');
    const inputEl = $('#authModalInput');
    const errEl = $('#authModalError');
    const primaryBtn = $('#authModalPrimaryBtn');
    const secondaryBtn = $('#authModalSecondaryBtn');
    const cancelBtn = $('#authModalCancelBtn');
    const closeBtn = $('#authCloseBtn');
    const form = $('#authModalForm');
    if (!modal || !form || !inputEl) {
      resolve({ action: 'cancel' });
      return;
    }

    const lang = state.language || getSavedLang();
    const { mode = 'pin-unlock', profile = null, envelope = null, dismissible = true } = opts;

    errEl.hidden = true;
    errEl.textContent = '';
    inputEl.value = '';
    secondaryBtn.hidden = mode !== 'backup-encrypt';
    cancelBtn.hidden = !dismissible;
    if (closeBtn) closeBtn.hidden = !dismissible;
    const backdrop = modal.querySelector('.modal-backdrop');
    if (backdrop) backdrop.style.pointerEvents = dismissible ? 'auto' : 'none';

    if (mode === 'pin-unlock') {
      titleEl.textContent = t('pin_unlock_title', lang);
      subEl.textContent = t('pin_unlock_sub', lang, { name: profile?.name || t('profile_default_name', lang) });
      inputEl.placeholder = 'PIN';
      inputEl.inputMode = 'numeric';
      primaryBtn.textContent = t('pin_unlock_btn', lang);
    } else if (mode === 'backup-encrypt') {
      titleEl.textContent = t('backup_encrypt_title', lang);
      subEl.textContent = t('backup_encrypt_sub', lang);
      inputEl.placeholder = t('backup_pass_placeholder', lang);
      inputEl.inputMode = 'text';
      primaryBtn.textContent = t('backup_encrypt_btn', lang);
      secondaryBtn.textContent = t('backup_plain_btn', lang);
    } else {
      titleEl.textContent = t('backup_decrypt_title', lang);
      subEl.textContent = t('backup_decrypt_sub', lang);
      inputEl.placeholder = t('backup_pass_placeholder', lang);
      inputEl.inputMode = 'text';
      primaryBtn.textContent = t('backup_decrypt_btn', lang);
    }

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      form.removeEventListener('submit', onSubmit);
      secondaryBtn.removeEventListener('click', onSecondary);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      backdrop?.removeEventListener('click', onBackdrop);
      modal.hidden = true;
      document.body.style.overflow = '';
      if (backdrop) backdrop.style.pointerEvents = '';
      resolve(result);
    };

    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.hidden = false;
    };

    const onCancel = () => {
      if (!dismissible) return;
      finish({ action: 'cancel' });
    };

    const onBackdrop = () => {
      if (dismissible) finish({ action: 'cancel' });
    };

    const onSecondary = () => finish({ action: 'plain' });

    const onSubmit = async (e) => {
      e.preventDefault();
      errEl.hidden = true;
      const val = inputEl.value;

      if (mode === 'backup-encrypt') {
        if (String(val).trim().length < 4) {
          showErr(t('pass_too_short_err', lang));
          return;
        }
        finish({ action: 'primary', value: val });
        return;
      }

      if (mode === 'backup-decrypt') {
        if (!val) {
          showErr(t('pass_too_short_err', lang));
          return;
        }
        primaryBtn.disabled = true;
        try {
          const { decryptJsonPayload } = await import('./core.js');
          const decryptedPayload = await decryptJsonPayload(envelope, val);
          finish({ action: 'decrypted', payload: decryptedPayload });
        } catch {
          showErr(t('backup_decrypt_err', lang));
        } finally {
          primaryBtn.disabled = false;
        }
        return;
      }

      // pin-unlock mode with brute-force cooldown
      const failMap = readPinFailMap();
      const pid = sanitizeProfileId(profile?.id, 'default');
      const rec = failMap[pid] || { count: 0, until: 0 };
      const now = Date.now();
      if (rec.until > now) {
        const secs = Math.ceil((rec.until - now) / 1000);
        showErr(t('pin_locked_err', lang, { s: secs }));
        return;
      }

      primaryBtn.disabled = true;
      try {
        const ok = await verifyPinRecord(val, profile);
        if (ok) {
          delete failMap[pid];
          writePinFailMap(failMap);
          unlockedProfiles.add(pid);
          saveUnlockedSession();
          finish({ action: 'unlocked' });
        } else {
          rec.count += 1;
          if (rec.count >= 5) {
            rec.until = Date.now() + 30_000;
            rec.count = 0;
          }
          failMap[pid] = rec;
          writePinFailMap(failMap);
          inputEl.value = '';
          if (rec.until > Date.now()) {
            showErr(t('pin_locked_err', lang, { s: 30 }));
          } else {
            showErr(t('pin_wrong_err', lang));
          }
        }
      } finally {
        primaryBtn.disabled = false;
      }
    };

    form.addEventListener('submit', onSubmit);
    secondaryBtn.addEventListener('click', onSecondary);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    backdrop?.addEventListener('click', onBackdrop);

    modal.hidden = false;
    document.body.style.overflow = 'hidden';
    setTimeout(() => inputEl.focus(), 60);
  });
}

async function lockActiveProfile() {
  const prof = activeProfile();
  if (!prof?.pinHash || !prof?.pinSalt) return;
  unlockedProfiles.delete(prof.id);
  saveUnlockedSession();
  document.body.classList.add('account-locked');
  toast(t('pin_locked_toast', state.language));
  const res = await openSecurityDialog({ mode: 'pin-unlock', profile: prof, dismissible: false });
  if (res.action === 'unlocked') {
    document.body.classList.remove('account-locked');
    toast(t('pin_unlocked_toast', state.language));
  }
}

window.openSecurityDialog = openSecurityDialog;
window.lockActiveProfile = lockActiveProfile;
window.syncSecurityButtons = syncSecurityButtons;

/* -- Profiles (Local multi-user switcher) ----------------- */
const PROFILE_AVATARS = ['T', 'A', 'M', 'C', 'L', '✦', '▲', '◈', '●', '■', '◆', '○'];

function openProfileSwitcher() {
  const modal = $('#profileModal');
  if (!modal) return;
  renderProfileSwitcher();
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeProfileSwitcher() {
  const modal = $('#profileModal');
  if (!modal) return;
  modal.hidden = true;
  document.body.style.overflow = '';
}

function renderProfileSwitcher() {
  const container = $('#profileModalContent');
  if (!container) return;
  const lang = state.language;
  const activeId = state.activeProfileId || getActiveProfileId();
  const tiles = state.profiles.map((profile) => {
    const safeId = sanitizeProfileId(profile.id, 'default');
    const raw = String(profile.avatar || '').trim();
    const isEmoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(raw);
    const tileAvatar = (!raw || isEmoji) ? ((profile.name || t('default_you', lang)).trim().charAt(0).toUpperCase() || 'T') : raw;
    const hasPin = Boolean(profile.pinHash && profile.pinSalt);
    return `
    <div class="profile-tile-wrap" style="position:relative;display:grid">
      <button type="button" class="icon-btn profile-edit-mini" data-profile-edit="${esc(safeId)}" aria-label="${esc(t('edit_btn', lang))} ${esc(profile.name || '')}">
        <svg class="ico"><use href="#i-edit"></use></svg>
      </button>
      <button type="button" class="profile-tile ${safeId === activeId ? 'active' : ''}" data-profile-id="${esc(safeId)}">
        <span class="profile-tile-avatar">${esc(tileAvatar)}</span>
        <span class="profile-tile-name">${esc(profile.name || t('profile_default_name', lang))}</span>
        ${hasPin ? `<span class="profile-tile-lock"><svg class="ico"><use href="#i-lock"></use></svg>${esc(t('pin_badge_protected', lang))}</span>` : ''}
        ${safeId === activeId ? `<span class="profile-tile-badge">${esc(t('profile_active_badge', lang))}</span>` : ''}
      </button>
    </div>
  `;
  }).join('');
  container.innerHTML = `
    <h2 class="display" id="profileModalTitle" style="font-size:26px;margin-bottom:6px">${esc(t('profiles_modal_title', lang))}</h2>
    <p class="muted small" style="margin-bottom:14px">${esc(t('profiles_modal_sub', lang))}</p>
    <div class="profile-grid">${tiles}
      <button type="button" class="profile-tile profile-tile-add" data-profile-add>
        <span class="profile-tile-avatar"><svg class="ico" aria-hidden="true"><use href="#i-plus"></use></svg></span>
        <span class="profile-tile-name">${esc(t('profile_add', lang))}</span>
      </button>
    </div>
    <div id="profileEditor" hidden></div>
  `;
  for (const button of container.querySelectorAll('[data-profile-id]')) {
    button.addEventListener('click', () => switchProfile(button.dataset.profileId));
  }
  for (const editBtn of container.querySelectorAll('[data-profile-edit]')) {
    editBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      const targetId = sanitizeProfileId(editBtn.dataset.profileEdit, '');
      const prof = state.profiles.find((p) => p.id === targetId);
      if (!prof) return;
      if (isProfileLocked(prof)) {
        const res = await openSecurityDialog({ mode: 'pin-unlock', profile: prof, dismissible: true });
        if (res.action !== 'unlocked') return;
      }
      openProfileEditor(prof);
    });
  }
  const addButton = container.querySelector('[data-profile-add]');
  if (addButton) addButton.addEventListener('click', () => openProfileEditor(null));
}

async function switchProfile(id) {
  const safeId = sanitizeProfileId(id, '');
  if (!safeId || safeId === state.activeProfileId) {
    closeProfileSwitcher();
    return;
  }
  const target = state.profiles.find((p) => p.id === safeId) || await getProfile(safeId);
  if (isProfileLocked(target)) {
    closeProfileSwitcher();
    const res = await openSecurityDialog({ mode: 'pin-unlock', profile: target, dismissible: true });
    if (res.action !== 'unlocked') return;
    document.body.classList.remove('account-locked');
  } else {
    document.body.classList.remove('account-locked');
  }
  resetProfileAbort();
  scanner?.reset?.();
  setActiveProfile(safeId);
  state.activeProfileId = safeId;
  await setMeta('activeProfile', safeId);
  await loadData();
  syncSecurityButtons();
  renderHeader();
  renderHome();
  renderHistory();
  renderPlan();
  renderCoachDashboard();
  renderBadges();
  renderChatSidebar();
  const currentChat = state.chatConversations.find((c) => c.id === state.currentChatId);
  if (currentChat) renderChatMessages(currentChat);
  settings?.refreshStorage?.();
  settings?.fillProfile?.();
  settings?.fillBio?.();
  settings?.fillGoals?.();
  settings?.fillFasting?.();
  settings?.fillNotif?.();
  closeProfileSwitcher();
  toast(t('profile_switched_toast', state.language, {
    name: activeProfile()?.name || t('profile_new_fallback', state.language),
  }));
}

function openProfileEditor(existing) {
  const container = $('#profileModalContent');
  const editor = container?.querySelector('#profileEditor');
  if (!editor) return;
  const lang = state.language;
  const profile = existing || { id: '', name: '', avatar: PROFILE_AVATARS[0] };
  const hasExistingPin = Boolean(existing?.pinHash && existing?.pinSalt);
  editor.hidden = false;
  editor.innerHTML = `
    <div class="profile-editor">
      <h3>${esc(t(existing ? 'profile_edit_title' : 'profile_new_title', lang))}</h3>
      <label class="field-label" for="profileEditorName">${esc(t('name_label', lang))}</label>
      <input class="field" id="profileEditorName" type="text" maxlength="40" value="${esc(profile.name || '')}" placeholder="${esc(t('name_placeholder', lang))}">
      <p class="field-label" style="margin-top:10px">${esc(t('avatar_label', lang))}</p>
      <div class="avatar-grid">
        ${PROFILE_AVATARS.map((avatar) => `
          <button type="button" class="avatar-option ${avatar === (profile.avatar || PROFILE_AVATARS[0]) ? 'active' : ''}" data-avatar="${esc(avatar)}">${esc(avatar)}</button>
        `).join('')}
      </div>
      <div class="pin-box">
        <p class="field-label" style="margin:0">${esc(t('pin_section_title', lang))}</p>
        ${hasExistingPin ? `<input class="field" id="profilePinCurrent" type="password" inputmode="numeric" maxlength="32" autocomplete="off" placeholder="${esc(t('pin_current_placeholder', lang))}">` : ''}
        <input class="field" id="profilePinNew" type="password" inputmode="numeric" maxlength="32" autocomplete="off" placeholder="${esc(t('pin_set_placeholder', lang))}">
        ${hasExistingPin ? `<label class="pin-check"><input type="checkbox" id="profilePinRemove"> <span>${esc(t('pin_remove_label', lang))}</span></label>` : ''}
      </div>
      <div class="profile-editor-actions">
        <button class="btn btn-primary btn-sm" type="button" id="profileEditorSave">${esc(t('save_btn', lang))}</button>
        ${existing ? `<button class="btn btn-quiet btn-sm danger-text" type="button" id="profileEditorDelete">${esc(t('delete_profile_btn', lang))}</button>` : ''}
        <button class="btn btn-secondary btn-sm" type="button" id="profileEditorCancel">${esc(t('cancel_btn', lang))}</button>
      </div>
    </div>
  `;
  let selectedAvatar = profile.avatar || PROFILE_AVATARS[0];
  for (const button of editor.querySelectorAll('[data-avatar]')) {
    button.addEventListener('click', () => {
      selectedAvatar = button.dataset.avatar;
      for (const b of editor.querySelectorAll('[data-avatar]')) b.classList.toggle('active', b === button);
    });
  }
  editor.querySelector('#profileEditorCancel')?.addEventListener('click', () => {
    editor.hidden = true;
    editor.innerHTML = '';
  });
  editor.querySelector('#profileEditorSave')?.addEventListener('click', async () => {
    const name = cleanText(editor.querySelector('#profileEditorName')?.value || '', 40);
    if (!name) { toast(t('profile_need_name', state.language), 'error'); return; }
    const newPin = String(editor.querySelector('#profilePinNew')?.value || '').trim();
    const currentPin = String(editor.querySelector('#profilePinCurrent')?.value || '').trim();
    const removePin = Boolean(editor.querySelector('#profilePinRemove')?.checked);

    let pinFields = hasExistingPin
      ? { pinHash: existing.pinHash, pinSalt: existing.pinSalt, pinIterations: existing.pinIterations }
      : {};

    if (newPin || removePin) {
      if (hasExistingPin) {
        const verified = await verifyPinRecord(currentPin, existing);
        if (!verified) {
          toast(t('pin_current_wrong_err', state.language), 'error');
          return;
        }
      }
      if (removePin) {
        pinFields = {};
      } else {
        if (newPin.length < 4) {
          toast(t('pin_too_short_err', state.language), 'error');
          return;
        }
        pinFields = await createPinRecord(newPin);
      }
    }

    const id = existing?.id ? sanitizeProfileId(existing.id) : uid('profile');
    const record = {
      id,
      name,
      avatar: selectedAvatar,
      createdAt: existing?.createdAt || new Date().toISOString(),
      ...pinFields,
    };
    try {
      await saveProfile(record);
      if (record.pinHash) {
        unlockedProfiles.add(id);
        saveUnlockedSession();
      }
      if (!state.profiles.some((p) => p.id === id)) state.profiles.push(record);
      else {
        const idx = state.profiles.findIndex((p) => p.id === id);
        if (idx >= 0) state.profiles[idx] = record;
      }
      syncSecurityButtons();
      if (!existing) {
        await switchProfile(id);
      } else {
        renderProfileSwitcher();
        renderHeader();
        toast(t('profile_updated_toast', state.language));
      }
    } catch (error) {
      toast(t('profile_save_err', state.language, { msg: error.message }), 'error');
    }
  });
  if (existing) {
    editor.querySelector('#profileEditorDelete')?.addEventListener('click', async () => {
      if (state.profiles.length <= 1) {
        toast(t('profile_last_err', state.language), 'error');
        return;
      }
      if (!window.confirm(t('profile_delete_confirm', state.language, { name: existing.name }))) return;
      try {
        await deleteProfile(existing.id);
        unlockedProfiles.delete(existing.id);
        saveUnlockedSession();
        state.profiles = state.profiles.filter((p) => p.id !== existing.id);
        if (state.activeProfileId === existing.id) {
          await switchProfile(state.profiles[0].id);
        } else {
          renderProfileSwitcher();
        }
        toast(t('profile_deleted_toast', state.language));
      } catch (error) {
        toast(t('profile_delete_err', state.language, { msg: error.message }), 'error');
      }
    });
  }
}

window.renderProfileSwitcher = renderProfileSwitcher;
window.openProfileSwitcher = openProfileSwitcher;
window.closeProfileSwitcher = closeProfileSwitcher;

/* -- Barcode scanning (packaged products) ------------------- */
async function openBarcodeScanner() {
  const modal = $('#barcodeModal');
  if (!modal) return;
  const lang = state.language;
  const content = $('#barcodeModalContent');
  content.innerHTML = `
    <h2 class="display" style="font-size:24px;margin-bottom:6px">${esc(t('barcode_btn', lang))}</h2>
    <p class="muted small" style="margin-bottom:12px">${esc(t('barcode_sub', lang))}</p>
    <div id="barcodeCameraWrap" hidden>
      <video id="barcodeVideo" playsinline autoplay muted style="width:100%;border-radius:14px;background:#000"></video>
      <p class="status" id="barcodeStatus">${esc(t('barcode_pointing', lang))}</p>
    </div>
    <div class="manual-add" style="margin-top:10px">
      <div class="manual-add-fields">
        <input class="field" id="barcodeInput" type="text" inputmode="numeric" placeholder="${esc(t('barcode_input_placeholder', lang))}" autocomplete="off">
      </div>
      <button class="btn btn-primary btn-sm" type="button" id="barcodeLookupBtn">${esc(t('search_btn', lang))}</button>
    </div>
    <div id="barcodeResult" style="margin-top:12px"></div>
  `;
  modal.hidden = false;
  document.body.style.overflow = 'hidden';

  const video = content.querySelector('#barcodeVideo');
  const status = content.querySelector('#barcodeStatus');
  const wrap = content.querySelector('#barcodeCameraWrap');
  let stream = null;
  let detector = null;
  let scanning = false;

  if ('BarcodeDetector' in window && navigator.mediaDevices?.getUserMedia) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      video.srcObject = stream;
      await video.play();
      wrap.hidden = false;
      detector = new BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39'] });
      scanning = true;
      const scanLoop = async () => {
        if (!scanning) return;
        try {
          const codes = await detector.detect(video);
          if (codes.length) {
            scanning = false;
            const code = codes[0].rawValue;
            status.textContent = t('barcode_detected', state.language, { code });
            await lookupBarcode(code, content);
            return;
          }
        } catch { /* ignore */ }
        requestAnimationFrame(scanLoop);
      };
      requestAnimationFrame(scanLoop);
    } catch {
      wrap.hidden = true;
      if (status) status.textContent = t('barcode_camera_err', state.language);
    }
  } else {
    if (status) status.textContent = t('barcode_unsupported', state.language);
  }

  const lookupBtn = content.querySelector('#barcodeLookupBtn');
  const input = content.querySelector('#barcodeInput');
  lookupBtn?.addEventListener('click', async () => {
    if (lookupBtn.disabled) return;
    const code = (input?.value || '').trim();
    if (!code) { toast(t('barcode_write_code', state.language), 'error'); return; }
    lookupBtn.disabled = true;
    try {
      await lookupBarcode(code, content);
    } finally {
      lookupBtn.disabled = false;
    }
  });

  modal.dataset.cleanup = 'barcode';
  modal._barcodeCleanup = () => {
    scanning = false;
    if (stream) stream.getTracks().forEach((tr) => tr.stop());
  };
}

async function lookupBarcode(code, content) {
  const resultEl = content.querySelector('#barcodeResult');
  const lang = state.language;
  const reqProfileId = state.activeProfileId || getActiveProfileId();
  if (barcodeAbort) barcodeAbort.abort();
  barcodeAbort = new AbortController();
  const { signal } = barcodeAbort;
  if (resultEl) resultEl.innerHTML = `<p class="status">${esc(t('barcode_searching', lang))}</p>`;
  try {
    const data = await postJson('/api/barcode', { barcode: code, lang }, 30_000, { signal });
    if (signal.aborted || state.activeProfileId !== reqProfileId || $('#barcodeModal')?.hidden) return;
    renderBarcodeResult(data, content);
  } catch (error) {
    if (error?.name === 'AbortError' || state.activeProfileId !== reqProfileId) return;
    if (resultEl) resultEl.innerHTML = `<p class="status error">${esc(error.message)}</p>`;
  }
}

function renderBarcodeResult(data, content) {
  const resultEl = content.querySelector('#barcodeResult');
  if (!resultEl) return;
  const lang = state.language;
  const n = data.nutrition || {};
  const item = {
    name: data.name,
    searchQuery: data.name,
    grams: 100,
    uncertainty: 'medium',
    nutritionStatus: n.calories != null ? 'matched' : 'unavailable',
    ...n,
  };
  for (const k of ['calories', 'protein', 'carbs', 'sugars', 'fiber', 'fat', 'satFat', 'sodium']) {
    if (item[k] == null) item[k] = 0;
  }
  item.nutritionBasisGrams = 100;
  resultEl.innerHTML = `
    <div class="glass card" style="padding:12px">
      <div class="card-head"><h3 style="font-size:15px">${esc(data.name)}</h3><span class="muted small">${esc(data.brand || '')}</span></div>
      <p class="muted small">${esc(data.servingSize)} · ${esc(data.source)}</p>
      <p class="muted small" style="margin-top:6px">${esc(t('barcode_per_100', lang))}: ${n.calories ?? '?'} kcal · ${esc(t('nut_short_p', lang))} ${n.protein ?? '?'} g · ${esc(t('nut_short_c', lang))} ${n.carbs ?? '?'} g · ${esc(t('nut_short_f', lang))} ${n.fat ?? '?'} g</p>
      <button class="btn btn-primary btn-sm" type="button" id="barcodeAddBtn" style="margin-top:10px">${esc(t('barcode_add_btn', lang))}</button>
    </div>
  `;
  const addBtn = resultEl.querySelector('#barcodeAddBtn');
  addBtn?.addEventListener('click', async () => {
    if (addBtn.disabled) return;
    addBtn.disabled = true;
    const reqProfileId = state.activeProfileId || getActiveProfileId();
    const meal = {
      id: uid('meal'),
      profileId: reqProfileId,
      date: localDateKey(),
      createdAt: new Date().toISOString(),
      name: data.name,
      mealType: 'Otro',
      confidence: 'medium',
      summary: t('barcode_summary', state.language, { code: data.barcode }),
      note: '',
      items: [normalizeItem(item)],
      totals: null,
      imageId: null,
      source: { model: '', nutritionProvider: data.source || t('engine_label', state.language) },
    };
    meal.totals = computeTotals(meal.items);
    try {
      await saveMealWithImage(meal, null);
      if (state.activeProfileId !== reqProfileId) return;
      state.meals = sortMeals([meal, ...state.meals.filter((e) => e.id !== meal.id)]);
      renderAll();
      toast(t('barcode_added_toast', state.language));
      closeBarcodeScanner();
    } catch (error) {
      toast(t('save_err', state.language, { msg: error.message }), 'error');
    } finally {
      addBtn.disabled = false;
    }
  });
}

function closeBarcodeScanner() {
  if (barcodeAbort) {
    barcodeAbort.abort();
    barcodeAbort = null;
  }
  const modal = $('#barcodeModal');
  if (!modal) return;
  if (typeof modal._barcodeCleanup === 'function') modal._barcodeCleanup();
  modal.hidden = true;
  document.body.style.overflow = '';
}

window.openBarcodeScanner = openBarcodeScanner;
window.closeBarcodeScanner = closeBarcodeScanner;
/* -- Quick log (Recientes | Favoritos), wellness & fasting -- */
function recentQuickMeals(limit = 4) {
  const seen = new Set();
  const out = [];
  for (const meal of state.meals) {
    if (!meal || !Array.isArray(meal.items) || !meal.items.length) continue;
    const key = normalizeSearch(meal.name || 'Comida').replace(/\s+/g, ' ').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(meal);
    if (out.length >= limit) break;
  }
  return out;
}

async function cloneMealLocally(source, summaryText, successMessage) {
  if (!source) return;
  const items = (source.items || []).map((item) => normalizeItem(item));
  if (!items.length) return;
  const lang = state.language;
  const meal = {
    id: uid('meal'),
    date: localDateKey(),
    createdAt: new Date().toISOString(),
    name: source.name || t('meal_default_name', lang),
    mealType: source.mealType || 'Otro',
    confidence: source.confidence || 'medium',
    summary: summaryText,
    note: '',
    items,
    totals: computeTotals(items),
    imageId: null,
    source: { model: '', nutritionProvider: t('engine_label', lang) },
  };
  try {
    await saveMealWithImage(meal, null);
    state.meals = sortMeals([meal, ...state.meals.filter((e) => e.id !== meal.id)]);
    renderAll();
    toast(successMessage);
  } catch (error) {
    toast(t('add_err', state.language, { msg: error.message }), 'error');
  }
}

function renderFavorites() {
  const container = $('#homeFavorites');
  if (!container) return;
  const lang = state.language;
  const tabRecent = $('#quickTabRecent');
  const tabFav = $('#quickTabFav');
  const activeTab = state.quickTab === 'favorites' ? 'favorites' : 'recent';
  if (tabRecent) {
    tabRecent.classList.toggle('active', activeTab === 'recent');
    tabRecent.setAttribute('aria-selected', String(activeTab === 'recent'));
  }
  if (tabFav) {
    tabFav.classList.toggle('active', activeTab === 'favorites');
    tabFav.setAttribute('aria-selected', String(activeTab === 'favorites'));
  }

  if (activeTab === 'recent') {
    const recents = recentQuickMeals(4);
    if (!recents.length) {
      container.innerHTML = `<p class="muted small">${esc(t('no_recents_text', lang))}</p>`;
      return;
    }
    container.innerHTML = recents.map((meal) => {
      const kcal = fmt(meal.totals?.calories ?? computeTotals(meal.items).calories, 0, lang);
      return `<button class="chip" type="button" data-recent-add="${esc(meal.id)}">${esc(meal.name || t('meal_default_name', lang))} · <span class="num">${kcal} kcal</span></button>`;
    }).join('');
    for (const button of container.querySelectorAll('[data-recent-add]')) {
      button.addEventListener('click', () => {
        const meal = state.meals.find((m) => m.id === button.dataset.recentAdd);
        cloneMealLocally(meal, t('repeated_summary', state.language), t('repeated_toast', state.language));
      });
    }
    return;
  }

  const visibleFavs = state.favorites.slice(0, 4);
  if (!visibleFavs.length) {
    container.innerHTML = `<p class="muted small">${esc(t('no_favs_text', lang))}</p>`;
    return;
  }
  container.innerHTML = visibleFavs.map((fav, index) => `
    <span class="fav-pill">
      <button class="chip" type="button" data-fav-add="${index}">${esc(fav.name || t('fav_default_name', lang))}</button>
      <button class="chip chip-quiet fav-remove" type="button" data-fav-remove="${index}" title="${esc(t('remove_fav', lang))}" aria-label="${esc(t('remove_fav', lang))}"><svg class="ico" aria-hidden="true"><use href="#i-close"></use></svg></button>
    </span>
  `).join('');
  for (const button of container.querySelectorAll('[data-fav-add]')) {
    button.addEventListener('click', () => addFavoriteToToday(Number(button.dataset.favAdd)));
  }
  for (const button of container.querySelectorAll('[data-fav-remove]')) {
    button.addEventListener('click', async (event) => {
      event.stopPropagation();
      const index = Number(button.dataset.favRemove);
      state.favorites.splice(index, 1);
      await setMeta(profileMetaKey('favorites'), state.favorites);
      renderFavorites();
      toast(t('fav_removed', state.language));
    });
  }
}

async function saveCurrentDraftAsFavorite() {
  const draft = scanner?.getDraft?.();
  if (!draft || !Array.isArray(draft.items) || !draft.items.length) {
    toast(t('no_draft_fav', state.language), 'error');
    return;
  }
  const name = cleanText(draft.name || t('fav_default_name', state.language), 90);
  const fav = { id: uid('fav'), name, mealType: draft.mealType || 'Otro', items: draft.items, totals: computeTotals(draft.items) };
  state.favorites = [fav, ...state.favorites].slice(0, 30);
  await setMeta(profileMetaKey('favorites'), state.favorites);
  state.quickTab = 'favorites';
  renderFavorites();
  toast(t('fav_saved', state.language));
}

async function addFavoriteToToday(index) {
  const fav = state.favorites[index];
  if (!fav) return;
  await cloneMealLocally(fav, t('fav_added_summary', state.language), t('fav_added_toast', state.language));
}

/* -- Wellness (water, sleep, mood) -------------------------- */
function todayWellness() {
  const key = localDateKey();
  return state.wellness[key] || { water: 0, sleep: '', mood: '' };
}

async function saveWellness(patch) {
  const key = localDateKey();
  const current = todayWellness();
  state.wellness[key] = { ...current, ...patch };
  await setMeta(profileMetaKey('wellness'), state.wellness);
}

function renderWellness() {
  const card = $('#wellnessCard');
  if (!card) return;
  const lang = state.language;
  const w = todayWellness();
  const water = $('#waterGlasses');
  if (water) {
    water.innerHTML = Array.from({ length: 8 }, (_, i) => `
      <button class="water-glass ${i < (w.water || 0) ? 'filled' : ''}" type="button" data-water="${i + 1}" aria-label="${esc(t('glass_aria', lang, { n: i + 1 }))}" title="${esc(t('glass_title', lang, { n: i + 1 }))}"><svg class="ico" aria-hidden="true"><use href="#i-drop"></use></svg></button>
    `).join('');
    for (const button of water.querySelectorAll('[data-water]')) {
      button.addEventListener('click', async () => {
        const value = Number(button.dataset.water);
        await saveWellness({ water: value === (todayWellness().water || 0) ? value - 1 : value });
        renderWellness();
      });
    }
  }
  const sleep = $('#sleepInput');
  if (sleep) {
    sleep.value = w.sleep ?? '';
    sleep.onchange = async () => {
      await saveWellness({ sleep: sleep.value });
    };
  }
  for (const button of $$('#moodChips [data-mood]')) {
    button.classList.toggle('active', button.dataset.mood === (w.mood || ''));
    button.onclick = async () => {
      await saveWellness({ mood: button.dataset.mood });
      renderWellness();
    };
  }
}

/* -- Fasting ------------------------------------------------ */
function renderFastingStatus() {
  const element = $('#fastingStatus');
  if (!element) return;
  const lang = state.language;
  const f = state.fasting;
  if (!f || !f.enabled) {
    element.textContent = t('fasting_off', lang);
    return;
  }
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = (f.startHour || 12) * 60;
  const end = (f.endHour || 20) * 60;
  const inWindow = start < end
    ? (minutes >= start && minutes < end)
    : (minutes >= start || minutes < end);
  if (inWindow) {
    const remaining = (end - minutes + 1440) % 1440;
    const h = Math.floor(remaining / 60);
    const m = remaining % 60;
    element.textContent = t('fasting_open', lang, { h, m });
  } else {
    const untilStart = (start - minutes + 1440) % 1440;
    const h = Math.floor(untilStart / 60);
    const m = untilStart % 60;
    element.textContent = t('fasting_closed', lang, { h, m });
  }
}

window.renderFastingStatus = renderFastingStatus;
window.renderFavorites = renderFavorites;
window.renderWellness = renderWellness;
/* -- History chart (calories per day) ----------------------- */
function getThemeChartPalette() {
  const styles = getComputedStyle(document.documentElement);
  return {
    accent: styles.getPropertyValue('--accent').trim() || '#38B27A',
    accentStrong: styles.getPropertyValue('--accent-strong').trim() || '#2E9B69',
    muted: styles.getPropertyValue('--muted').trim() || '#9CA39E',
    hairline: styles.getPropertyValue('--hairline').trim() || 'rgba(236, 234, 227, 0.14)',
    bgMain: styles.getPropertyValue('--bg-main').trim() || '#0E1110',
  };
}

function renderHistoryChart(filtered, start) {
  const canvas = $('#historyChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  const pal = getThemeChartPalette();

  const map = new Map();
  for (const meal of filtered || []) {
    const cals = computeTotals(meal.items).calories;
    map.set(meal.date, (map.get(meal.date) || 0) + cals);
  }
  const dates = [...map.keys()].sort();
  if (!dates.length) {
    ctx.fillStyle = pal.muted;
    ctx.font = '13px Figtree, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(t('no_chart_data', state.language), width / 2, height / 2);
    return;
  }

  const goalKcal = state.goals?.calories || 2000;
  const max = Math.max(...dates.map((d) => map.get(d)), goalKcal * 0.4, 1);
  const padding = 24;
  const plotH = height - padding * 2;
  const barWidth = Math.max(6, (width - padding * 2) / dates.length - 6);
  const step = (width - padding * 2) / dates.length;

  // Baseline axis
  ctx.strokeStyle = pal.hairline;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padding, height - padding);
  ctx.lineTo(width - padding, height - padding);
  ctx.stroke();

  // Subtle dashed calorie goal guide line
  if (goalKcal <= max * 1.1) {
    const goalY = height - padding - (Math.min(goalKcal, max) / max) * plotH;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = pal.muted;
    ctx.globalAlpha = 0.45;
    ctx.beginPath();
    ctx.moveTo(padding, goalY);
    ctx.lineTo(width - padding, goalY);
    ctx.stroke();
    ctx.restore();
  }

  dates.forEach((date, i) => {
    const value = map.get(date);
    const barHeight = Math.max(2, (value / max) * plotH);
    const x = padding + i * step + (step - barWidth) / 2;
    const y = height - padding - barHeight;
    const gradient = ctx.createLinearGradient(0, y, 0, height - padding);
    gradient.addColorStop(0, pal.accent);
    gradient.addColorStop(1, pal.accentStrong);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x, y, barWidth, barHeight, [Math.min(5, barWidth * 0.4), Math.min(5, barWidth * 0.4), 0, 0]);
    } else {
      ctx.rect(x, y, barWidth, barHeight);
    }
    ctx.fill();
    ctx.fillStyle = pal.muted;
    ctx.font = '9px DM Mono, ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(date.slice(5), x + barWidth / 2, height - 6);
  });
}

/* -- Recipe suggestions & PDF export ------------------------ */
async function suggestRecipe() {
  const modal = $('#recipeModal');
  const content = $('#recipeModalContent');
  const triggerBtn = $('#suggestRecipeBtn');
  if (!modal || !content || triggerBtn?.disabled) return;
  const lang = state.language;
  const reqProfileId = state.activeProfileId || getActiveProfileId();
  if (recipeAbort) recipeAbort.abort();
  recipeAbort = new AbortController();
  const { signal } = recipeAbort;
  if (triggerBtn) triggerBtn.disabled = true;
  content.innerHTML = `<p class="status">${esc(t('recipe_thinking', lang))}</p>`;
  modal.hidden = false;
  document.body.style.overflow = 'hidden';

  const today = localDateKey();
  const todayMeals = state.meals.filter((m) => m.date === today);
  const totals = computeTotals(todayMeals.flatMap((m) => m.items));
  const remainingKcal = Math.max(0, (state.goals.calories || 2000) - totals.calories);
  const remainingP = Math.max(0, (state.goals.protein || 110) - totals.protein);
  const remainingC = Math.max(0, (state.goals.carbs || 230) - totals.carbs);
  const remainingF = Math.max(0, (state.goals.fat || 70) - totals.fat);

  const prompt = t('recipe_prompt', lang, {
    kcal: Math.round(remainingKcal),
    p: Math.round(remainingP),
    c: Math.round(remainingC),
    f: Math.round(remainingF),
    notes: cleanText($('#coachNotes')?.value || '-', 120),
  });
  try {
    const data = await postJson('/api/chat', { message: prompt, context: '', lang }, 60_000, { signal });
    if (signal.aborted || state.activeProfileId !== reqProfileId || modal.hidden) return;
    content.innerHTML = `
      <h2 class="display" style="font-size:22px;margin-bottom:8px">${esc(t('recipe_title', state.language))}</h2>
      <div class="glass card" style="padding:12px;white-space:pre-wrap;line-height:1.5">${esc(data?.reply || t('no_reply', state.language))}</div>
      <p class="fineprint" style="margin-top:8px">${esc(t('recipe_disclaimer', state.language))}</p>
    `;
  } catch (error) {
    if (error?.name === 'AbortError' || state.activeProfileId !== reqProfileId || modal.hidden) return;
    content.innerHTML = `<p class="status error">${esc(error.message)}</p>`;
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

function closeRecipeModal() {
  if (recipeAbort) {
    recipeAbort.abort();
    recipeAbort = null;
  }
  const modal = $('#recipeModal');
  if (!modal) return;
  modal.hidden = true;
  document.body.style.overflow = '';
}

function printPlan() {
  window.print();
}

window.suggestRecipe = suggestRecipe;
window.closeRecipeModal = closeRecipeModal;
window.printPlan = printPlan;
/* -- App mode (essential / advanced) ------------------------ */
function applyAdvancedMode() {
  const show = Boolean(state.advancedMode);
  for (const element of document.querySelectorAll('.advanced-only')) {
    element.hidden = !show;
  }
  // update chips
  for (const button of document.querySelectorAll('#appModeChips [data-appmode]')) {
    button.classList.toggle('active', button.dataset.appmode === (show ? 'advanced' : 'essential'));
  }
}

async function setAdvancedMode(enabled) {
  state.advancedMode = Boolean(enabled);
  try { await setMeta('advancedMode', state.advancedMode); } catch { /* ignore */ }
  applyAdvancedMode();
}

window.applyAdvancedMode = applyAdvancedMode;
window.setAdvancedMode = setAdvancedMode;

function applyLiquidGlassMode() {
  const show = state.liquidGlassMode !== false;
  document.documentElement.dataset.liquidGlass = show ? 'on' : 'off';
  if (window.NutriScanGlass && window.NutriScanGlass.isEnabled?.() !== show) {
    window.NutriScanGlass.setEnabled?.(show);
  }
  for (const button of document.querySelectorAll('#glassModeChips [data-glassmode]')) {
    button.classList.toggle('active', button.dataset.glassmode === (show ? 'on' : 'off'));
  }
}

async function setLiquidGlassMode(enabled) {
  state.liquidGlassMode = Boolean(enabled);
  const val = state.liquidGlassMode ? 'on' : 'off';
  try { localStorage.setItem('nutriscan_liquid_glass', val); } catch { /* ignore */ }
  try { await setMeta('liquidGlass', val); } catch { /* ignore */ }
  applyLiquidGlassMode();
  flushStateToLocalMirror();
}

window.applyLiquidGlassMode = applyLiquidGlassMode;
window.setLiquidGlassMode = setLiquidGlassMode;
/* -- Streak & badges ---------------------------------------- */
const BADGE_DEFS = [
  { id: 'first_meal', nameKey: 'badge_first_meal', icon: 'utensils', test: (s) => s.mealCount >= 1 },
  { id: 'week_streak', nameKey: 'badge_week_streak', icon: 'flame', test: (s) => s.streak >= 7 },
  { id: 'month_streak', nameKey: 'badge_month_streak', icon: 'award', test: (s) => s.streak >= 30 },
  { id: 'hundred_meals', nameKey: 'badge_hundred_meals', icon: 'check', test: (s) => s.mealCount >= 100 },
  { id: 'first_plan', nameKey: 'badge_first_plan', icon: 'sparkle', test: (s) => Boolean(s.hasPlan) },
  { id: 'water_master', nameKey: 'badge_water_master', icon: 'drop', test: (s) => s.waterToday >= 8 },
];

function computeStreak() {
  const dates = new Set(state.meals.map((m) => m.date));
  let streak = 0;
  const cur = new Date();
  if (!dates.has(localDateKey(cur))) cur.setDate(cur.getDate() - 1);
  while (dates.has(localDateKey(cur))) { streak++; cur.setDate(cur.getDate() - 1); }
  return streak;
}

function streakStats() {
  const waterToday = todayWellness ? todayWellness().water || 0 : 0;
  return {
    mealCount: state.meals.length,
    streak: computeStreak(),
    hasPlan: Boolean(state.plan),
    waterToday,
  };
}

async function checkBadges() {
  const stats = streakStats();
  const unlocked = new Set(state.badges || []);
  let changed = false;
  for (const badge of BADGE_DEFS) {
    if (!unlocked.has(badge.id) && badge.test(stats)) {
      unlocked.add(badge.id);
      changed = true;
      toast(t('badge_unlocked_toast', state.language, { name: t(badge.nameKey, state.language) }));
    }
  }
  if (changed) {
    state.badges = [...unlocked];
    await setMeta(profileMetaKey('badges'), state.badges);
  }
}

function renderStreak() {
  const chip = $('#streakChip');
  if (!chip) return;
  const streak = computeStreak();
  const text = $('#streakText');
  if (text) text.textContent = tCount('streak_one', 'streak_many', streak, state.language);
  const icon = $('#streakIcon');
  if (icon) {
    const symbolId = streak >= 7 ? 'i-flame' : 'i-leaf';
    icon.innerHTML = `<svg class="ico" aria-hidden="true"><use href="#${symbolId}"></use></svg>`;
  }
  chip.hidden = state.meals.length === 0;
  checkBadges().catch(() => { /* badges are optional */ });
}

function renderBadges() {
  const list = $('#badgesList');
  if (!list) return;
  const lang = state.language;
  const unlocked = new Set(state.badges || []);
  list.innerHTML = BADGE_DEFS.map((badge) => {
    const label = t(badge.nameKey, lang);
    const done = unlocked.has(badge.id);
    return `<span class="chip ${done ? '' : 'chip-quiet'}" title="${esc(label)}"><svg class="ico" aria-hidden="true"><use href="#i-${esc(badge.icon)}"></use></svg> ${esc(label)}${done ? '' : ` (${esc(t('badge_locked', lang))})`}</span>`;
  }).join('');
  const count = $('#badgeCount');
  if (count) count.textContent = `${unlocked.size}/${BADGE_DEFS.length}`;
}

window.renderStreak = renderStreak;
window.renderBadges = renderBadges;
/* -- History calendar view ---------------------------------- */
function renderHistoryCalendar(filtered) {
  const container = $('#historyCalendar');
  if (!container) return;
  if (state.historyView !== 'calendar') { container.innerHTML = ''; return; }
  const lang = state.language;

  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const startWeekday = (firstDay.getDay() + 6) % 7;

  const map = new Map();
  for (const meal of filtered || []) {
    map.set(meal.date, (map.get(meal.date) || 0) + computeTotals(meal.items).calories);
  }
  const goal = state.goals.calories || 2000;

  const cells = [];
  for (let i = 0; i < startWeekday; i++) cells.push('<div class="cal-cell empty"></div>');
  for (let d = 1; d <= lastDay.getDate(); d++) {
    const key = `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const cals = map.get(key);
    let cls = 'cal-cell';
    if (cals != null) {
      if (cals <= goal * 1.1) cls += ' cal-ok';
      else cls += ' cal-over';
    }
    cells.push(`<div class="${cls}"><span class="cal-day">${d}</span>${cals != null ? `<span class="cal-kcal">${Math.round(cals)}</span>` : ''}</div>`);
  }

  const monthName = new Intl.DateTimeFormat(localeFor(lang), { month: 'long', year: 'numeric' }).format(firstDay);
  const weekdays = (TRANSLATIONS[lang]?.weekdays_short) || TRANSLATIONS.es.weekdays_short;
  container.innerHTML = `
    <div class="cal-head">${esc(monthName.charAt(0).toUpperCase() + monthName.slice(1))}</div>
    <div class="cal-grid">
      ${weekdays.map((wd) => `<div class="cal-weekday">${esc(wd)}</div>`).join('')}
      ${cells.join('')}
    </div>
    <p class="fineprint" style="margin-top:8px">${esc(t('cal_legend', lang))}</p>
  `;
}

window.renderHistoryCalendar = renderHistoryCalendar;
/* -- Shopping list from plan -------------------------------- */
function openShoppingList() {
  const modal = $('#shoppingModal');
  const content = $('#shoppingModalContent');
  if (!modal || !content) return;
  const lang = state.language;
  const plan = state.plan;
  const foods = new Set();
  if (plan?.nutrition?.days) {
    for (const day of plan.nutrition.days) {
      for (const meal of day.meals || []) {
        for (const food of meal.foods || []) foods.add(String(food).trim());
      }
    }
  }
  for (const fav of state.favorites || []) {
    if (fav?.name) foods.add(String(fav.name).trim());
  }
  const list = [...foods].filter(Boolean).sort();
  const storageKey = 'nutriscan_shopping_' + (state.activeProfileId || 'default');
  let checked = {};
  try { checked = safeJsonParse(localStorage.getItem(storageKey) || '{}') || {}; } catch { checked = {}; }

  content.innerHTML = `
    <h2 class="display" style="font-size:22px;margin-bottom:6px">${esc(t('shopping_title', lang))}</h2>
    <p class="muted small" style="margin-bottom:10px">${esc(t('shopping_sub', lang))}</p>
    ${list.length ? `<ul class="shopping-list">${list.map((food, i) => `
      <li>
        <label><input type="checkbox" data-shop="${i}" ${checked[i] ? 'checked' : ''}> ${esc(food)}</label>
      </li>`).join('')}</ul>` : `<p class="muted small">${esc(t('shopping_empty', lang))}</p>`}
    <button class="btn btn-secondary btn-sm" id="clearShoppingBtn" type="button" style="margin-top:10px">${esc(t('shopping_clear', lang))}</button>
  `;
  const inputs = content.querySelectorAll('[data-shop]');
  for (const input of inputs) {
    input.addEventListener('change', () => {
      checked[input.dataset.shop] = input.checked;
      try { localStorage.setItem(storageKey, JSON.stringify(checked)); } catch { /* ignore */ }
    });
  }
  content.querySelector('#clearShoppingBtn')?.addEventListener('click', () => {
    checked = {};
    try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
    openShoppingList();
  });
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeShoppingList() {
  const modal = $('#shoppingModal');
  if (!modal) return;
  modal.hidden = true;
  document.body.style.overflow = '';
}

window.openShoppingList = openShoppingList;
window.closeShoppingList = closeShoppingList;
/* -- Local notifications scheduler -------------------------- */
function scheduleNotifications() {
  for (const timerId of notificationTimers) clearTimeout(timerId);
  notificationTimers = [];
  const n = state.notifications;
  if (!n || !n.enabled) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const lang = state.language;
  const now = new Date();
  const slots = [
    { hour: n.breakfast, title: t('meal_type_breakfast', lang), body: t('notif_breakfast_body', lang) },
    { hour: n.lunch, title: t('meal_type_lunch', lang), body: t('notif_lunch_body', lang) },
    { hour: n.dinner, title: t('meal_type_dinner', lang), body: t('notif_dinner_body', lang) },
  ];
  for (const slot of slots) {
    const target = new Date(now);
    target.setHours(slot.hour, 0, 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    const delay = target.getTime() - now.getTime();
    const timerId = setTimeout(() => {
      try { new Notification(`NutriScan - ${slot.title}`, { body: slot.body, icon: './icons/icon-192.png' }); } catch { /* ignore */ }
    }, delay);
    notificationTimers.push(timerId);
  }
}

window.scheduleNotifications = scheduleNotifications;
/* -- Nutrition label OCR ------------------------------------ */
function openLabelScanner() {
  const input = $('#labelInput');
  if (!input || labelBusy) return;
  input.value = '';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file || labelBusy) return;
    labelBusy = true;
    const lang = state.language;
    const reqProfileId = state.activeProfileId || getActiveProfileId();
    const mySignal = profileAbort.signal;
    toast(t('label_analyzing', lang));
    try {
      const prepared = await prepareSafeUploadImage(file, { maxDim: 1024, initialQuality: 0.82, lang });
      const dataUrl = await blobToDataUrl(prepared.blob);
      const data = await postJson('/api/label', { image: dataUrl, lang }, 90_000, { signal: mySignal });
      if (mySignal.aborted || state.activeProfileId !== reqProfileId) return;
      const n = data.nutrition || {};
      const item = normalizeItem({
        name: data.productName,
        searchQuery: data.productName,
        grams: 100,
        nutritionStatus: n.calories != null ? 'matched' : 'unavailable',
        ...n,
      });
      const meal = {
        id: uid('meal'),
        profileId: reqProfileId,
        date: localDateKey(),
        createdAt: new Date().toISOString(),
        name: data.productName,
        mealType: 'Otro',
        confidence: 'medium',
        summary: t('label_summary', lang, { serving: data.servingSize }),
        note: '',
        items: [item],
        totals: null,
        imageId: null,
        source: { model: '', nutritionProvider: data.source || t('engine_label', lang) },
      };
      meal.totals = computeTotals(meal.items);
      await saveMealWithImage(meal, null);
      if (state.activeProfileId !== reqProfileId) return;
      state.meals = sortMeals([meal, ...state.meals.filter((e) => e.id !== meal.id)]);
      renderAll();
      toast(t('label_added', state.language));
    } catch (error) {
      if (error?.name === 'AbortError' || state.activeProfileId !== reqProfileId) return;
      toast(t('label_err', state.language, { msg: error.message }), 'error');
    } finally {
      labelBusy = false;
      input.value = '';
    }
  };
  input.click();
}

window.openLabelScanner = openLabelScanner;
/* ── Personal coach dashboard ─────────────────────────────── */
function coachDayKey(offset) {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return localDateKey(d);
}

function coachLastDays(n, offset = 0) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push(coachDayKey(-i - offset));
  return out;
}

function coachDayStats(dateKey) {
  const meals = state.meals.filter((meal) => meal.date === dateKey);
  const totals = computeTotals(meals.flatMap((meal) => meal.items));
  const wellness = state.wellness?.[dateKey] || {};
  return { meals, totals, water: Number(wellness.water) || 0, wellness };
}

function coachRangeStats(days) {
  let kcal = 0;
  let protein = 0;
  let water = 0;
  let logged = 0;
  for (const day of days) {
    const data = coachDayStats(day);
    if (data.meals.length) {
      logged += 1;
      kcal += data.totals.calories;
      protein += data.totals.protein;
    }
    water += data.water;
  }
  return {
    days: days.length,
    logged,
    avgKcal: logged ? Math.round(kcal / logged) : 0,
    avgProtein: logged ? Math.round(protein / logged) : 0,
    avgWater: days.length ? water / days.length : 0,
  };
}

function renderCoachBrief() {
  const statsEl = $('#coachStats');
  if (!statsEl) return;
  const lang = state.language;
  const today = coachDayStats(localDateKey());
  const goals = state.goals || { calories: 2000, protein: 110, carbs: 230, fat: 70 };
  const remainingKcal = Math.round((goals.calories || 2000) - today.totals.calories);
  const remainingProtein = Math.round((goals.protein || 110) - today.totals.protein);
  const water = today.water;
  const streak = computeStreak();
  const greetText = localizedGreeting(lang);
  const name = (state.profile || '').trim();

  const greetEl = $('#coachGreeting');
  const displayName = /^(tú|tu|you|toi|você|voce|أنت)$/i.test(name) ? '' : name;
  if (greetEl) greetEl.textContent = displayName ? `${greetText}, ${displayName}` : greetText;

  let focus;
  if (!today.meals.length) {
    focus = t('coach_empty_focus', lang);
  } else if (remainingKcal < -100) {
    focus = t('coach_over_focus', lang, { kcal: Math.abs(remainingKcal) });
  } else if (remainingProtein > 40) {
    focus = t('coach_protein_focus', lang, { p: remainingProtein });
  } else if (remainingKcal > 600) {
    focus = t('coach_rem_focus', lang, { kcal: remainingKcal });
  } else if (water < 4) {
    focus = t('coach_water_focus', lang, { w: water });
  } else {
    focus = t('coach_good_focus', lang);
  }

  const fasting = state.fasting;
  if (fasting?.enabled) {
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const start = (fasting.startHour || 12) * 60;
    const end = (fasting.endHour || 20) * 60;
    const inWindow = start < end
      ? (minutes >= start && minutes < end)
      : (minutes >= start || minutes < end);
    focus += t(inWindow ? 'coach_fasting_open' : 'coach_fasting_closed', lang);
  }

  const focusEl = $('#coachFocusText');
  if (focusEl) focusEl.textContent = focus;
  const titleEl = $('#coachFocusTitle');
  if (titleEl) {
    titleEl.textContent = !today.meals.length
      ? t('coach_title_empty', lang)
      : (remainingKcal < 0 ? t('coach_title_over', lang) : t('coach_title_active', lang));
  }

  statsEl.innerHTML = [
    {
      value: remainingKcal < 0 ? `+${Math.abs(remainingKcal)}` : `${remainingKcal}`,
      label: t(remainingKcal < 0 ? 'stat_kcal_over' : 'stat_kcal_left', lang),
      over: remainingKcal < 0,
    },
    { value: `${Math.max(0, remainingProtein)} g`, label: t('stat_p_left', lang) },
    { value: `${water}/8`, label: t('stat_water_glasses', lang), over: water < 4 },
    { value: `${streak}`, label: t(streak === 1 ? 'stat_streak_one' : 'stat_streak_many', lang) },
  ].map((stat) => `<div class="coach-stat${stat.over ? ' over' : ''}">
      <strong>${esc(stat.value)}</strong>
      <span>${esc(stat.label)}</span>
    </div>`).join('');

  const insights = [];
  if (water < 8) insights.push(t('insight_water_left', lang, { n: 8 - water }));
  else insights.push(t('insight_water_done', lang));
  if (streak >= 2) insights.push(t('insight_streak', lang, { n: streak }));
  insights.push(t('insight_goal', lang, { kcal: goals.calories, p: goals.protein }));
  const list = $('#coachInsights');
  if (list) list.innerHTML = insights.map((text) => `<li class="coach-insight">${esc(text)}</li>`).join('');
}

function coachIsoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function coachChallengeKey() {
  return `nutriscan_challenge_${state.activeProfileId || 'default'}_${coachIsoWeek()}`;
}

function coachReadChallenge() {
  try {
    const value = safeJsonParse(localStorage.getItem(coachChallengeKey()) || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function coachWriteChallenge(days) {
  try {
    localStorage.setItem(coachChallengeKey(), JSON.stringify(days));
  } catch { /* storage unavailable */ }
}

function pickWeeklyChallenge() {
  const lang = state.language;
  const stats = coachRangeStats(coachLastDays(7));
  if (stats.logged < 5) {
    return { goal: 5, text: t('challenge_log_days', lang, { n: stats.logged }) };
  }
  if (stats.avgWater < 6) {
    return { goal: 5, text: t('challenge_water_days', lang, { avg: stats.avgWater.toFixed(1) }) };
  }
  const proteinGoal = state.goals.protein || 110;
  if (stats.avgProtein < proteinGoal * 0.8) {
    return { goal: 5, text: t('challenge_protein_days', lang, { goal: proteinGoal }) };
  }
  return { goal: 7, text: t('challenge_keep_streak', lang) };
}

function renderWeeklyChallenge() {
  const textEl = $('#challengeText');
  if (!textEl) return;
  const lang = state.language;
  const challenge = pickWeeklyChallenge();
  const days = coachReadChallenge();
  const done = Math.min(days.length, challenge.goal);
  textEl.textContent = challenge.text;
  const progressEl = $('#challengeProgress');
  if (progressEl) progressEl.textContent = `${done}/${challenge.goal}`;
  const bar = $('#challengeBar');
  if (bar) bar.style.transform = `scaleX(${Math.min(1, Math.max(0, done / challenge.goal)).toFixed(4)})`;
  const btn = $('#challengeDoneBtn');
  const isDone = days.includes(localDateKey());
  if (btn) btn.textContent = t(isDone ? 'challenge_done_today' : 'challenge_mark_done', lang);
}

function toggleWeeklyChallenge() {
  const today = localDateKey();
  const days = coachReadChallenge();
  const next = days.includes(today) ? days.filter((day) => day !== today) : [...days, today];
  coachWriteChallenge(next);
  renderWeeklyChallenge();
  toast(t(next.includes(today) ? 'challenge_marked_toast' : 'challenge_unmarked_toast', state.language));
}

function renderWeeklyCompare() {
  const el = $('#weeklyCompare');
  if (!el) return;
  const lang = state.language;
  const current = coachRangeStats(coachLastDays(7));
  const previous = coachRangeStats(coachLastDays(7, 7));
  if (!current.logged && !previous.logged) {
    el.innerHTML = `<p class="muted small">${esc(t('compare_empty', lang))}</p>`;
    return;
  }
  const unitGlasses = t('glasses_unit', lang);
  const rows = [
    { label: t('compare_days_logged', lang), cur: `${current.logged}/7`, prev: `${previous.logged}/7` },
    { label: t('compare_avg_kcal', lang), cur: current.avgKcal ? `${current.avgKcal} kcal` : '—', prev: previous.avgKcal ? `${previous.avgKcal} kcal` : '—' },
    { label: t('compare_avg_p', lang), cur: current.avgProtein ? `${current.avgProtein} g` : '—', prev: previous.avgProtein ? `${previous.avgProtein} g` : '—' },
    { label: t('compare_water_day', lang), cur: `${current.avgWater.toFixed(1)} ${unitGlasses}`, prev: `${previous.avgWater.toFixed(1)} ${unitGlasses}` },
  ];
  el.innerHTML = `<div class="compare-head"><span>${esc(t('compare_metric', lang))}</span><span>${esc(t('compare_now', lang))}</span><span>${esc(t('compare_prev', lang))}</span></div>`
    + rows.map((row) => `<div class="compare-row"><span>${esc(row.label)}</span><strong>${esc(row.cur)}</strong><span class="muted">${esc(row.prev)}</span></div>`).join('');
}

function computeCoachTdee() {
  const bio = state.bio;
  if (!bio || !Number(bio.weight) || !Number(bio.height) || !Number(bio.age)) return null;
  const sexOffset = bio.sex === 'female' ? -161 : 5;
  const bmr = 10 * Number(bio.weight) + 6.25 * Number(bio.height) - 5 * Number(bio.age) + sexOffset;
  const activity = Number(bio.activity) || 1.55;
  return { bmr, tdee: bmr * activity };
}

function renderWeightForecast() {
  const el = $('#weightForecast');
  if (!el) return;
  const lang = state.language;
  const bio = state.bio;
  if (!bio || !Number(bio.weight)) {
    el.innerHTML = `<p class="muted small">${esc(t('forecast_need_bio', lang))}</p>`;
    return;
  }
  const energy = computeCoachTdee();
  const stats = coachRangeStats(coachLastDays(14));
  if (!energy || !stats.logged) {
    el.innerHTML = `<p class="muted small">${esc(t('forecast_need_days', lang))}</p>`;
    return;
  }
  const dailyDelta = stats.avgKcal - energy.tdee;
  const weeklyKg = (dailyDelta * 7) / 7700;
  const current = Number(bio.weight);
  const w2 = current + weeklyKg * 2;
  const w4 = current + weeklyKg * 4;
  const dirKey = Math.abs(weeklyKg) < 0.05 ? 'forecast_stable' : (weeklyKg > 0 ? 'forecast_up' : 'forecast_down');
  const direction = t(dirKey, lang);
  const fewDaysNote = stats.logged < 4 ? t('forecast_few_days_note', lang) : '';
  const mainNote = t('forecast_note', lang, {
    dir: direction,
    avg: stats.avgKcal,
    tdee: Math.round(energy.tdee),
  });
  el.innerHTML = `
    <div class="weight-now"><strong>${current.toFixed(1)} kg</strong><span class="muted small">${esc(t('forecast_current', lang))}</span></div>
    <div class="weight-grid">
      <div><strong>${weeklyKg >= 0 ? '+' : ''}${weeklyKg.toFixed(2)} kg</strong><span>${esc(t('forecast_per_week', lang))}</span></div>
      <div><strong>${w2.toFixed(1)} kg</strong><span>${esc(t('forecast_2w', lang))}</span></div>
      <div><strong>${w4.toFixed(1)} kg</strong><span>${esc(t('forecast_4w', lang))}</span></div>
    </div>
    <p class="fineprint">${esc(`${mainNote}${fewDaysNote}${t('forecast_water_note', lang)}`)}</p>
  `;
}

function detectCoachPatterns() {
  const lang = state.language;
  const days = coachLastDays(14);
  const stats = coachRangeStats(days);
  if (!stats.logged) {
    return [{ text: t('pattern_empty', lang) }];
  }
  const patterns = [];
  if (stats.logged < 7) {
    patterns.push({ text: t('pattern_logged', lang, { n: stats.logged }) });
  }
  const proteinGoal = state.goals.protein || 110;
  if (stats.avgProtein < proteinGoal * 0.8) {
    patterns.push({ text: t('pattern_low_p', lang, { avg: stats.avgProtein, goal: proteinGoal }) });
  }
  if (stats.avgWater < 6) {
    patterns.push({ text: t('pattern_low_water', lang, { avg: stats.avgWater.toFixed(1) }) });
  }
  const weekend = [];
  const weekday = [];
  for (const day of days) {
    const data = coachDayStats(day);
    if (!data.meals.length) continue;
    const dow = new Date(`${day}T12:00:00`).getDay();
    if (dow === 0 || dow === 6) weekend.push(data.totals.calories);
    else weekday.push(data.totals.calories);
  }
  const average = (list) => (list.length ? list.reduce((sum, value) => sum + value, 0) / list.length : 0);
  if (weekend.length && weekday.length) {
    const weekendAvg = average(weekend);
    const weekdayAvg = average(weekday);
    if (weekdayAvg > 0 && weekendAvg > weekdayAvg * 1.2) {
      patterns.push({
        text: t('pattern_weekend', lang, {
          pct: Math.round(((weekendAvg - weekdayAvg) / weekdayAvg) * 100),
        }),
      });
    }
  }
  if (!patterns.length) {
    patterns.push({ text: t('pattern_balanced', lang) });
  }
  return patterns.slice(0, 4);
}

function renderPatterns() {
  const el = $('#patternsList');
  if (!el) return;
  el.innerHTML = detectCoachPatterns().map((pattern) => `<li class="coach-insight">${esc(pattern.text)}</li>`).join('');
}

function renderWeightHistory() {
  const lang = state.language;
  const canvas = $('#weightHistoryChart');
  const list = $('#weightHistoryList');
  const count = $('#weightHistoryCount');
  const history = (state.weightHistory || []).slice().sort((a, b) => a.date.localeCompare(b.date));
  if (count) count.textContent = tCount('records_one', 'records_many', history.length, lang);
  if (list) {
    if (!history.length) {
      list.innerHTML = `<li class="coach-insight">${esc(t('weight_empty_list', lang))}</li>`;
    } else {
      list.innerHTML = history.slice().reverse().slice(0, 8).map((entry) => `
        <li class="coach-insight">
          <strong>${entry.weight.toFixed(1)} kg</strong> · ${esc(entry.date)}
          <button class="chip chip-quiet fav-remove" type="button" data-del-weight="${esc(entry.date)}" aria-label="${esc(t('weight_delete_aria', lang))}"><svg class="ico" aria-hidden="true"><use href="#i-close"></use></svg></button>
        </li>`).join('');
      for (const btn of list.querySelectorAll('[data-del-weight]')) {
        btn.addEventListener('click', () => deleteWeightEntry(btn.dataset.delWeight));
      }
    }
  }
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  const pal = getThemeChartPalette();
  if (history.length < 2) {
    ctx.fillStyle = pal.muted;
    ctx.font = '13px Figtree, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(t(history.length ? 'weight_add_more' : 'weight_no_data', lang), width / 2, height / 2);
    return;
  }
  const values = history.map((entry) => entry.weight);
  const min = Math.min(...values) - 1;
  const max = Math.max(...values) + 1;
  const padding = 24;
  const plotW = width - padding * 2;
  const plotH = height - padding * 2;
  const stepX = plotW / (history.length - 1);

  ctx.strokeStyle = pal.hairline;
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const y = padding + (plotH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(padding, y);
    ctx.lineTo(width - padding, y);
    ctx.stroke();
  }

  // Subtle emerald area wash beneath trend line
  ctx.save();
  ctx.beginPath();
  history.forEach((entry, i) => {
    const x = padding + i * stepX;
    const y = padding + plotH - ((entry.weight - min) / (max - min)) * plotH;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.lineTo(padding + (history.length - 1) * stepX, padding + plotH);
  ctx.lineTo(padding, padding + plotH);
  ctx.closePath();
  ctx.fillStyle = pal.accent;
  ctx.globalAlpha = 0.14;
  ctx.fill();
  ctx.restore();

  ctx.strokeStyle = pal.accent;
  ctx.lineWidth = 2.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  history.forEach((entry, i) => {
    const x = padding + i * stepX;
    const y = padding + plotH - ((entry.weight - min) / (max - min)) * plotH;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  history.forEach((entry, i) => {
    const x = padding + i * stepX;
    const y = padding + plotH - ((entry.weight - min) / (max - min)) * plotH;
    ctx.beginPath();
    ctx.arc(x, y, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = pal.accent;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = pal.bgMain;
    ctx.stroke();
  });

  ctx.fillStyle = pal.muted;
  ctx.font = '9px DM Mono, ui-monospace, monospace';
  ctx.textAlign = 'center';
  history.forEach((entry, i) => {
    if (history.length <= 8 || i % Math.ceil(history.length / 8) === 0 || i === history.length - 1) {
      const x = padding + i * stepX;
      ctx.fillText(entry.date.slice(5), x, height - 6);
    }
  });
  ctx.textAlign = 'left';
  ctx.fillText(`${max.toFixed(1)}`, 2, padding + 4);
  ctx.fillText(`${min.toFixed(1)}`, 2, height - padding);
}

async function addWeightEntry() {
  const input = $('#weightEntryInput');
  const dateInput = $('#weightEntryDate');
  const weight = Number(input?.value);
  if (!Number.isFinite(weight) || weight < 30 || weight > 300) {
    toast(t('weight_invalid', state.language), 'error');
    return;
  }
  const date = dateInput?.value || localDateKey();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    toast(t('date_invalid', state.language), 'error');
    return;
  }
  if (!state.weightHistory) state.weightHistory = [];
  state.weightHistory = state.weightHistory.filter((entry) => entry.date !== date);
  state.weightHistory.push({ date, weight: Math.round(weight * 10) / 10 });
  try {
    await setMeta(profileMetaKey('weightHistory'), state.weightHistory);
  } catch { /* ignore */ }
  if (state.bio) {
    const latest = state.weightHistory.slice().sort((a, b) => b.date.localeCompare(a.date))[0];
    if (latest) state.bio.weight = latest.weight;
  }
  if (input) input.value = '';
  renderWeightHistory();
  renderWeightForecast();
  toast(t('weight_saved', state.language));
}

function deleteWeightEntry(date) {
  if (!state.weightHistory) return;
  state.weightHistory = state.weightHistory.filter((entry) => entry.date !== date);
  setMeta(profileMetaKey('weightHistory'), state.weightHistory).catch(() => {});
  renderWeightHistory();
  renderWeightForecast();
  toast(t('weight_deleted', state.language));
}

/* ── Chat IA con historial de conversaciones ─────────────────────── */

function getChatStorageKey(profileId = state.activeProfileId || 'default') {
  return `nutriscan_chat_${profileId}`;
}

function cleanChatList(conversations) {
  return (Array.isArray(conversations) ? conversations : []).map((conv) => ({
    ...conv,
    messages: Array.isArray(conv?.messages)
      ? conv.messages.filter((m) => !(m?.role === 'ai' && m?.text === '…'))
      : [],
  }));
}

async function saveChatConversations(profileId = state.activeProfileId || getActiveProfileId()) {
  const clean = cleanChatList(state.chatConversations);
  // Synchronous localStorage save FIRST so closing the window never drops messages
  try {
    localStorage.setItem(getChatStorageKey(profileId), JSON.stringify(clean));
  } catch { /* ignore */ }
  try {
    await setMeta(`profile:${profileId}:chatConversations`, clean);
  } catch { /* ignore */ }
}

function createNewChat() {
  const id = uid('chat');
  const conversation = {
    id,
    title: t('chat_new', state.language),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    messages: [],
  };
  state.chatConversations.unshift(conversation);
  state.currentChatId = id;
  saveChatConversations();
  renderChatSidebar();
  renderChatMessages(conversation);
  toast(t('chat_new_toast', state.language));
}

async function switchChat(id) {
  const conv = state.chatConversations.find((c) => c.id === id);
  if (!conv) return;
  state.currentChatId = id;
  renderChatSidebar();
  renderChatMessages(conv);
}

async function deleteChat(id) {
  state.chatConversations = state.chatConversations.filter((c) => c.id !== id);
  if (state.currentChatId === id) {
    state.currentChatId = state.chatConversations.length ? state.chatConversations[0].id : null;
  }
  await saveChatConversations();
  renderChatSidebar();
  const current = state.chatConversations.find((c) => c.id === state.currentChatId);
  if (current) renderChatMessages(current);
  else {
    const el = $('#chatMessages');
    if (el) el.innerHTML = `<p class="muted small">${esc(t('chat_no_active', state.language))}</p>`;
  }
}

function getChatTitle(messages) {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return t('chat_new', state.language);
  return first.text.slice(0, 40) + (first.text.length > 40 ? '…' : '');
}

function renderChatSidebar() {
  const list = $('#chatConversationList');
  if (!list) return;
  const lang = state.language;
  const current = state.currentChatId;
  list.innerHTML = state.chatConversations.map((conv) => {
    const active = conv.id === current ? 'active' : '';
    return `<div class="chat-list-item ${active}" data-chat-id="${conv.id}">
      <div class="chat-list-title">${esc(conv.title)}</div>
      <div class="chat-list-date">${new Date(conv.updatedAt).toLocaleDateString(localeFor(lang), { day: 'numeric', month: 'short' })}</div>
      <button class="chat-list-delete" type="button" data-chat-del="${conv.id}" aria-label="${esc(t('delete_short_aria', lang))}"><svg class="ico" aria-hidden="true"><use href="#i-close"></use></svg></button>
    </div>`;
  }).join('');
  for (const item of list.querySelectorAll('.chat-list-item')) {
    item.addEventListener('click', (event) => {
      if (event.target.closest('.chat-list-delete')) return;
      switchChat(item.dataset.chatId);
    });
  }
  for (const btn of list.querySelectorAll('.chat-list-delete')) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      deleteChat(btn.dataset.chatDel);
    });
  }
  const newBtn = $('#newChatBtn');
  if (newBtn) newBtn.onclick = createNewChat;
}

function renderChatMessages(conv) {
  const el = $('#chatMessages');
  if (!el) return;
  el.innerHTML = '';
  if (!conv || !conv.messages.length) {
    el.innerHTML = `<p class="muted small">${esc(t('chat_empty_list', state.language))}</p>`;
    return;
  }
  for (const msg of conv.messages) {
    appendChatMessage(msg.role, msg.text, false);
  }
  el.scrollTop = el.scrollHeight;
}

/**
 * Escapa el texto recibido y convierte Markdown básico (encabezados, tablas,
 * listas con viñetas/numeradas, negrita, cursiva y código) en HTML seguro.
 */
function formatChatMarkdown(rawText) {
  const normalized = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\|\s+\|(?=(?:[-:]{2,}|[^|\n]+\|))/g, '|\n|')
    .replace(/([^\n])\s+(\*\*\d+\.[^*\n]+\*\*)/g, '$1\n\n$2')
    .replace(/([^\n])\s+(#{1,4}\s+)/g, '$1\n\n$2')
    .replace(/([^\n])\s+-\s+(?=\*\*|[A-ZÁÉÍÓÚÑ0-9])/g, '$1\n- ');
  const safe = esc(normalized);
  const lines = safe.split('\n');
  const out = [];
  let listType = null;

  const closeList = () => {
    if (listType) {
      out.push(`</${listType}>`);
      listType = null;
    }
  };

  const inline = (line) => line
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');

  const isTableRow = (l) => l.startsWith('|') && l.endsWith('|') && l.includes('|');
  const isTableSep = (l) => /^\|[\s:-]+(?:\|[\s:-]+)+\|$/.test(l);
  const splitCells = (l) => l.slice(1, -1).split('|').map((c) => inline(c.trim()));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) {
      closeList();
      continue;
    }

    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1].trim())) {
      closeList();
      const headers = splitCells(line);
      out.push('<div class="chat-table-wrap"><table><thead><tr>');
      out.push(headers.map((h) => `<th>${h}</th>`).join(''));
      out.push('</tr></thead><tbody>');
      i += 2;
      while (i < lines.length && isTableRow(lines[i].trim())) {
        const cells = splitCells(lines[i].trim());
        out.push('<tr>' + cells.map((c) => `<td>${c}</td>`).join('') + '</tr>');
        i += 1;
      }
      i -= 1;
      out.push('</tbody></table></div>');
      continue;
    }

    const bulletMatch = line.match(/^(?:[-*•])\s+(.+)$/);
    if (bulletMatch) {
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inline(bulletMatch[1])}</li>`);
      continue;
    }

    const orderedMatch = line.match(/^\d+[.)]\s+(.+)$/);
    if (orderedMatch) {
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inline(orderedMatch[1])}</li>`);
      continue;
    }

    closeList();
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      out.push(`<p class="chat-heading"><strong>${inline(headingMatch[1])}</strong></p>`);
    } else if (/^\*\*[^*\n]+\*\*$/.test(line)) {
      out.push(`<p class="chat-heading">${inline(line)}</p>`);
    } else {
      out.push(`<p>${inline(line)}</p>`);
    }
  }
  closeList();
  return out.join('');
}

function appendChatMessage(role, text, save = true) {
  const el = $('#chatMessages');
  if (!el) return;
  if (save) {
    const emptyHint = el.querySelector(':scope > p.muted.small:only-child');
    if (emptyHint) emptyHint.remove();
  }
  const normalizedRole = role === 'assistant' ? 'ai' : role;
  const bubble = document.createElement('div');
  bubble.className = `chat-bubble ${normalizedRole}`;
  if (normalizedRole === 'ai') {
    bubble.innerHTML = formatChatMarkdown(text);
  } else {
    bubble.textContent = text;
  }
  el.appendChild(bubble);
  el.scrollTop = el.scrollHeight;
  if (save && state.currentChatId) {
    const conv = state.chatConversations.find((c) => c.id === state.currentChatId);
    if (conv) {
      conv.messages.push({ role, text, createdAt: new Date().toISOString() });
      conv.updatedAt = new Date().toISOString();
      if (conv.messages.length === 1 && role === 'user') conv.title = getChatTitle(conv.messages);
      saveChatConversations();
      renderChatSidebar();
    }
  }
}

function renderCoachDashboard() {
  renderCoachBrief();
  renderWeeklyChallenge();
  renderWeeklyCompare();
  renderWeightForecast();
  renderWeightHistory();
  renderPatterns();
}

window.renderCoachDashboard = renderCoachDashboard;
window.toggleWeeklyChallenge = toggleWeeklyChallenge;

/* ── CSV export ───────────────────────────────────────────── */
function csvEscape(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function exportMealsCsv() {
  const lang = state.language;
  if (!state.meals.length) {
    toast(t('csv_empty_toast', lang), 'error');
    return;
  }
  const header = (TRANSLATIONS[lang]?.csv_headers) || TRANSLATIONS.es.csv_headers;
  const rows = [];
  for (const meal of state.meals) {
    const time = meal.createdAt ? new Date(meal.createdAt).toTimeString().slice(0, 5) : '';
    const items = Array.isArray(meal.items) && meal.items.length ? meal.items : [null];
    for (const item of items) {
      rows.push([
        meal.date || '',
        time,
        localizeMealType(meal.mealType || '', lang),
        meal.name || '',
        item?.name || meal.name || '',
        item?.grams ?? '',
        item?.calories ?? '',
        item?.protein ?? '',
        item?.carbs ?? '',
        item?.fat ?? '',
        item?.fiber ?? '',
        item?.sugars ?? '',
        item?.satFat ?? '',
        item?.sodium != null ? Math.round(Number(item.sodium) * 1000) : '',
      ]);
    }
  }
  const csv = `\uFEFF${[header, ...rows].map((row) => row.map(csvEscape).join(',')).join('\r\n')}`;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `nutriscan-meals-${localDateKey()}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(t('csv_exported_toast', lang));
}

window.exportMealsCsv = exportMealsCsv;

/* ── Restaurant mode ──────────────────────────────────────── */
const RESTAURANT_FOOD_VALUES = {
  burger: { kcal: 850, protein: 35, carbs: 90, fat: 38 },
  pizza: { kcal: 800, protein: 32, carbs: 95, fat: 30 },
  pasta: { kcal: 650, protein: 22, carbs: 90, fat: 20 },
  sushi: { kcal: 550, protein: 28, carbs: 75, fat: 12 },
  asian: { kcal: 700, protein: 30, carbs: 85, fat: 24 },
  mexican: { kcal: 750, protein: 32, carbs: 80, fat: 30 },
  salad: { kcal: 450, protein: 28, carbs: 30, fat: 25 },
  sandwich: { kcal: 500, protein: 22, carbs: 55, fat: 20 },
  dessert: { kcal: 350, protein: 5, carbs: 45, fat: 16 },
};

const RESTAURANT_PORTION_FACTORS = { small: 0.7, normal: 1, large: 1.35 };

const RESTAURANT_EXTRA_VALUES = {
  none: { kcal: 0, protein: 0, carbs: 0, fat: 0 },
  sauce: { kcal: 120, protein: 1, carbs: 6, fat: 11 },
  bread: { kcal: 150, protein: 5, carbs: 28, fat: 2 },
  dessert: { kcal: 300, protein: 4, carbs: 40, fat: 14 },
  alcohol: { kcal: 150, protein: 0, carbs: 5, fat: 0 },
};

function getRestaurantCatalog(lang) {
  const pack = TRANSLATIONS[normalizeLang(lang)] || TRANSLATIONS.es;
  return {
    foods: pack.rest_foods || TRANSLATIONS.es.rest_foods,
    portions: pack.rest_portions || TRANSLATIONS.es.rest_portions,
    extras: pack.rest_extras || TRANSLATIONS.es.rest_extras,
  };
}

function restaurantEstimate() {
  const lang = state.language;
  const catalog = getRestaurantCatalog(lang);
  const foodKey = RESTAURANT_FOOD_VALUES[$('#restFood')?.value] ? $('#restFood').value : 'burger';
  const portionKey = RESTAURANT_PORTION_FACTORS[$('#restPortion')?.value] ? $('#restPortion').value : 'normal';
  const extraKey = RESTAURANT_EXTRA_VALUES[$('#restExtra')?.value] ? $('#restExtra').value : 'none';
  const food = RESTAURANT_FOOD_VALUES[foodKey];
  const factor = RESTAURANT_PORTION_FACTORS[portionKey];
  const extra = RESTAURANT_EXTRA_VALUES[extraKey];
  return {
    name: catalog.foods[foodKey] || foodKey,
    detail: `${catalog.portions[portionKey] || portionKey}${extraKey !== 'none' ? ` + ${catalog.extras[extraKey] || extraKey}` : ''}`,
    calories: Math.round(food.kcal * factor + extra.kcal),
    protein: Math.round((food.protein * factor + extra.protein) * 10) / 10,
    carbs: Math.round((food.carbs * factor + extra.carbs) * 10) / 10,
    fat: Math.round((food.fat * factor + extra.fat) * 10) / 10,
  };
}

function renderRestaurantEstimate() {
  const el = $('#restEstimate');
  if (!el) return;
  const lang = state.language;
  const estimate = restaurantEstimate();
  el.innerHTML = `<div class="rest-estimate-grid">
    <div><strong>${estimate.calories}</strong><span>${esc(t('rest_kcal_unit', lang))}</span></div>
    <div><strong>${estimate.protein} g</strong><span>${esc(t('nut_protein', lang).toLowerCase())}</span></div>
    <div><strong>${estimate.carbs} g</strong><span>${esc(t('nut_carbs', lang).toLowerCase())}</span></div>
    <div><strong>${estimate.fat} g</strong><span>${esc(t('nut_fat', lang).toLowerCase())}</span></div>
  </div>`;
}

function openRestaurantMode() {
  const modal = $('#restaurantModal');
  const content = $('#restaurantContent');
  if (!modal || !content) return;
  const lang = state.language;
  const catalog = getRestaurantCatalog(lang);
  content.innerHTML = `
    <h2 class="display" id="restaurantTitle" style="font-size:22px;margin-bottom:6px">${esc(t('rest_title', lang))}</h2>
    <p class="muted small" style="margin-bottom:12px">${esc(t('rest_sub', lang))}</p>
    <label class="field-label" for="restFood">${esc(t('rest_food_label', lang))}</label>
    <select class="field" id="restFood">
      ${Object.keys(RESTAURANT_FOOD_VALUES).map((key) => `<option value="${key}">${esc(catalog.foods[key] || key)}</option>`).join('')}
    </select>
    <label class="field-label" for="restPortion" style="margin-top:10px">${esc(t('rest_portion_label', lang))}</label>
    <select class="field" id="restPortion">
      ${Object.keys(RESTAURANT_PORTION_FACTORS).map((key) => `<option value="${key}" ${key === 'normal' ? 'selected' : ''}>${esc(catalog.portions[key] || key)}</option>`).join('')}
    </select>
    <label class="field-label" for="restExtra" style="margin-top:10px">${esc(t('rest_extra_label', lang))}</label>
    <select class="field" id="restExtra">
      ${Object.keys(RESTAURANT_EXTRA_VALUES).map((key) => `<option value="${key}">${esc(catalog.extras[key] || key)}</option>`).join('')}
    </select>
    <div id="restEstimate" style="margin-top:12px"></div>
    <button class="btn btn-primary btn-sm" type="button" id="restaurantAddBtn" style="margin-top:12px">${esc(t('rest_add_btn', lang))}</button>
    <p class="fineprint">${esc(t('rest_disclaimer', lang))}</p>
  `;
  for (const id of ['restFood', 'restPortion', 'restExtra']) {
    $(`#${id}`)?.addEventListener('change', renderRestaurantEstimate);
  }
  $('#restaurantAddBtn')?.addEventListener('click', addRestaurantMeal);
  renderRestaurantEstimate();
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeRestaurantMode() {
  const modal = $('#restaurantModal');
  if (!modal) return;
  modal.hidden = true;
  document.body.style.overflow = '';
}

async function addRestaurantMeal() {
  const lang = state.language;
  const estimate = restaurantEstimate();
  const hour = new Date().getHours();
  const mealType = hour < 11 ? 'Desayuno' : (hour < 16 ? 'Comida' : (hour < 21 ? 'Cena' : 'Otro'));
  const item = normalizeItem({
    name: estimate.name,
    searchQuery: estimate.name,
    grams: 100,
    nutritionStatus: 'matched',
    calories: estimate.calories,
    protein: estimate.protein,
    carbs: estimate.carbs,
    fat: estimate.fat,
  });
  const meal = {
    id: uid('meal'),
    date: localDateKey(),
    createdAt: new Date().toISOString(),
    name: `${estimate.name} (${estimate.detail})`,
    mealType,
    confidence: 'low',
    summary: t('rest_summary', lang),
    note: '',
    items: [item],
    totals: null,
    imageId: null,
    source: { model: '', nutritionProvider: t('rest_local_source', lang) },
  };
  meal.totals = computeTotals(meal.items);
  try {
    await saveMealWithImage(meal, null);
    state.meals = sortMeals([meal, ...state.meals.filter((entry) => entry.id !== meal.id)]);
    renderAll();
    closeRestaurantMode();
    toast(t('rest_added_toast', state.language));
  } catch (error) {
    toast(t('add_err', state.language, { msg: error.message }), 'error');
  }
}

window.openRestaurantMode = openRestaurantMode;
window.closeRestaurantMode = closeRestaurantMode;


/* ── Boot ─────────────────────────────────────────────────── */

function syncLocalizedControls(lang = state.language) {
  const safe = applyLanguage(lang);
  state.language = safe;
  const toggleBtn = $('#theme-toggle');
  if (toggleBtn) {
    const mode = readThemeMode();
    toggleBtn.textContent = t(mode === 'dark' ? 'to_light_mode' : 'to_dark_mode', safe);
    toggleBtn.setAttribute('aria-pressed', String(mode === 'light'));
  }
  const daysSelect = $('#coachDays');
  if (daysSelect) {
    for (const option of daysSelect.querySelectorAll('option')) {
      const n = Number(option.value);
      if (n) option.textContent = t('per_week_n', safe, { n });
    }
  }
}

function refreshSettingsLocaleUI() {
  settings?.refreshStorage?.();
  settings?.fillLanguage?.();
  settings?.fillProfile?.();
  settings?.fillBio?.();
  settings?.fillGoals?.();
  settings?.fillFasting?.();
  settings?.fillNotif?.();
  settings?.updateInstallUI?.();
}

function handleLanguageChange(nextLang) {
  const safe = normalizeLang(nextLang);
  state.language = safe;
  syncLocalizedControls(safe);
  scanner?.refreshLanguage?.();
  renderAll();
  renderBadges();
  renderFastingStatus();
  renderChatSidebar();
  const currentChat = state.chatConversations.find((c) => c.id === state.currentChatId);
  if (currentChat) renderChatMessages(currentChat);
  refreshSettingsLocaleUI();
}

function hasAnyUserSavedData() {
  if (state.meals.length > 0) return true;
  if (state.bio && typeof state.bio === 'object' && Object.keys(state.bio).length > 0) return true;
  if (state.plan && typeof state.plan === 'object') return true;
  if (state.favorites && state.favorites.length > 0) return true;
  if (state.weightHistory && state.weightHistory.length > 0) return true;
  if (state.chatConversations && state.chatConversations.length > 0) return true;
  if (state.wellness && typeof state.wellness === 'object' && Object.keys(state.wellness).length > 0) return true;
  if (state.fasting?.enabled) return true;
  if (state.notifications?.enabled) return true;
  if (state.badges && state.badges.length > 0) return true;
  if (state.routineProgress && Object.keys(state.routineProgress).length > 0) return true;
  if (state.profiles && state.profiles.length > 1) return true;
  if (state.profile && !/^(tú|tu|you|toi|você|voce|أنت)$/i.test(state.profile.trim())) return true;
  return false;
}

function flushStateToLocalMirror() {
  const active = state.activeProfileId || getActiveProfileId();
  const mk = (key) => `profile:${active}:${key}`;
  try {
    localStorage.setItem('nutriscan_active_profile', active);
    localStorage.setItem(getChatStorageKey(active), JSON.stringify(cleanChatList(state.chatConversations)));
    if (hasAnyUserSavedData()) localStorage.setItem('nutriscan_ob_done', '1');
  } catch { /* ignore */ }
  updateMirrorSnapshot((cur) => {
    if (Array.isArray(state.profiles) && state.profiles.length) {
      cur.profiles = state.profiles;
    }
    if (Array.isArray(state.meals) && state.meals.length) {
      const map = new Map((cur.meals || []).map((m) => [m.id, m]));
      for (const m of state.meals) {
        if (m?.id) map.set(m.id, { ...m, profileId: m.profileId || active });
      }
      cur.meals = sortMeals([...map.values()]).slice(0, 120);
    }
    cur.meta.activeProfile = active;
    cur.meta.language = state.language;
    cur.meta.theme = state.theme;
    cur.meta.advancedMode = state.advancedMode;
    cur.meta.liquidGlass = state.liquidGlassMode ? 'on' : 'off';
    if (hasAnyUserSavedData()) cur.meta.onboarding_done = true;
    cur.meta[mk('goals')] = state.goals;
    if (state.profile) cur.meta[mk('profile')] = state.profile;
    if (state.bio) cur.meta[mk('bio')] = state.bio;
    if (state.plan) cur.meta[mk('nutriscan_plan')] = state.plan;
    if (state.routineProgress && Object.keys(state.routineProgress).length) {
      cur.meta[mk('routine_progress')] = state.routineProgress;
    }
    if (state.favorites?.length) cur.meta[mk('favorites')] = state.favorites;
    if (state.wellness && Object.keys(state.wellness).length) cur.meta[mk('wellness')] = state.wellness;
    if (state.fasting) cur.meta[mk('fasting')] = state.fasting;
    if (state.notifications) cur.meta[mk('notifications')] = state.notifications;
    if (state.badges?.length) cur.meta[mk('badges')] = state.badges;
    if (state.weightHistory?.length) cur.meta[mk('weightHistory')] = state.weightHistory;
  });
}

function recoverStateFromMirror() {
  const snap = hydrateFromMirrorSnapshot();
  const active = snap.activeProfileId || 'default';
  const mk = (key) => `profile:${active}:${key}`;
  if (snap.profiles.length) state.profiles = snap.profiles;
  state.activeProfileId = active;
  if (snap.meals.length) state.meals = sortMeals(snap.meals);
  const m = snap.meta || {};
  state.goals = validGoals(m[mk('goals')] || m.goals, DEFAULT_GOALS);
  const prof = activeProfile();
  state.profile = prof?.name || cleanText(m[mk('profile')] || m.profile || '', 40);
  state.bio = m[mk('bio')] || m.bio || null;
  state.plan = m[mk('nutriscan_plan')] || m.nutriscan_plan || null;
  state.routineProgress = m[mk('routine_progress')] || m.routine_progress || {};
  state.favorites = Array.isArray(m[mk('favorites')]) ? m[mk('favorites')] : [];
  state.wellness = (m[mk('wellness')] && typeof m[mk('wellness')] === 'object') ? m[mk('wellness')] : {};
  state.fasting = m[mk('fasting')] || null;
  state.notifications = m[mk('notifications')] || null;
  state.badges = Array.isArray(m[mk('badges')]) ? m[mk('badges')] : [];
  state.weightHistory = Array.isArray(m[mk('weightHistory')]) ? m[mk('weightHistory')] : [];
  state.language = normalizeLang(m.language || getSavedLang() || 'es');
  if (m.liquidGlass === 'off' || m.liquidGlass === false) state.liquidGlassMode = false;
  else if (m.liquidGlass === 'on' || m.liquidGlass === true) state.liquidGlassMode = true;
  try {
    const localChat = safeJsonParse(localStorage.getItem(getChatStorageKey(active)) || '[]');
    if (Array.isArray(localChat)) {
      state.chatConversations = cleanChatList(localChat);
      state.currentChatId = state.chatConversations.length ? state.chatConversations[0].id : null;
    }
  } catch { /* ignore */ }
}

async function persistOnboardingDone() {
  try { localStorage.setItem('nutriscan_ob_done', '1'); } catch { /* ignore */ }
  try { await setMeta('onboarding_done', true); } catch { /* ignore */ }
}

async function init() {
  renderHeader();
  bindShell();
  updateConnectivity();

  scanner = createScanner({
    toast,
    postJson,
    navigate,
    saveMeal: saveScannerMeal,
    isViewActive: () => state.view === 'scanner',
    getLanguage: () => state.language,
  });

  settings = setupSettings({
    state,
    toast,
    renderHome,
    renderHistory,
    reloadData,
    releaseAllImages,
    onLanguageChanged: handleLanguageChange,
  });

  $('#coachTabs')?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-coach-day]');
    if (!button) return;
    showCoachDay(Number(button.dataset.coachDay));
  });

  $('#coachDay')?.addEventListener('change', (event) => {
    const checkbox = event.target.closest('input[type="checkbox"][data-coach-ex]');
    if (!checkbox || !state.plan) return;
    const [day, exercise] = checkbox.dataset.coachEx.split('-').map(Number);
    state.routineProgress = state.routineProgress || {};
    const completed = new Set(state.routineProgress[day] || []);
    if (checkbox.checked) completed.add(exercise);
    else completed.delete(exercise);
    state.routineProgress[day] = [...completed];
    setMeta(profileMetaKey('routine_progress'), state.routineProgress).catch(() => {});
  });

  document.addEventListener('onboardingLanguageChange', async (e) => {
    const nextLang = normalizeLang(e.detail?.lang || state.language);
    try { await setMeta('language', nextLang); } catch { /* ignore */ }
    handleLanguageChange(nextLang);
  });

  document.addEventListener('onboardingSkipped', async (e) => {
    await persistOnboardingDone();
    if (e.detail?.lang) {
      const nextLang = normalizeLang(e.detail.lang);
      try { await setMeta('language', nextLang); } catch { /* ignore */ }
      handleLanguageChange(nextLang);
    }
  });

  document.addEventListener('onboardingComplete', async (e) => {
    await persistOnboardingDone();
    const { name, avatar, goal, calories, macros, mode, lang } = e.detail || {};
    const targetId = state.activeProfileId || 'default';
    if (lang) {
      const safeLang = normalizeLang(lang);
      state.language = safeLang;
      applyLanguage(safeLang);
      try { await setMeta('language', safeLang); } catch { /* ignore */ }
    }
    if (name) {
      const cleanName = cleanText(name, 40) || t('default_you', state.language);
      const existingProf = activeProfile();
      const prof = {
        id: targetId,
        name: cleanName,
        avatar: avatar || cleanName.charAt(0).toUpperCase() || 'T',
        createdAt: existingProf?.createdAt || new Date().toISOString(),
      };
      try { await saveProfile(prof); } catch { /* ignore */ }
      try { await setMeta('activeProfile', targetId); } catch { /* ignore */ }
    }
    if (calories) {
      const mk = (key) => `profile:${targetId}:${key}`;
      const goals = validGoals({
        calories: Number(calories),
        protein: Number(macros?.protein || 0),
        carbs: Number(macros?.carbs || 0),
        fat: Number(macros?.fat || 0),
      }, DEFAULT_GOALS);
      try { await setMeta(mk('goals'), goals); } catch { /* ignore */ }
    }
    if (goal) {
      const goalMap = { loss: 'cut', maintain: 'maintain', gain: 'bulk' };
      const existingBio = (state.bio && typeof state.bio === 'object') ? { ...state.bio } : {};
      existingBio.goal = goalMap[goal] || existingBio.goal || 'maintain';
      try { await setMeta(`profile:${targetId}:bio`, existingBio); } catch { /* ignore */ }
    }
    if (mode) {
      setThemeMode(mode);
    }
    await loadData();
    syncLocalizedControls(state.language);
    scanner?.refreshLanguage?.();
    renderAll();
    renderBadges();
    renderFastingStatus();
    refreshSettingsLocaleUI();
  });

  try {
    await requestPersistentStorage();
    await ensureProfiles();
    const startupProfile = activeProfile();
    if (isProfileLocked(startupProfile)) {
      applyThemeMode(readThemeMode());
      applyLiquidGlassMode();
      renderHeader();
      document.body.classList.add('account-locked');
      await openSecurityDialog({ mode: 'pin-unlock', profile: startupProfile, dismissible: false });
      document.body.classList.remove('account-locked');
    }
    const migrated = await runLegacyMigration();
    await loadData();
    syncSecurityButtons();
    syncLocalizedControls(state.language);

    const paramsOb = new URLSearchParams(location.search);
    const isReset = paramsOb.get('ob_reset') === '1';
    if (isReset) {
      try { localStorage.removeItem('nutriscan_ob_done'); } catch { /* ignore */ }
      try { await setMeta('onboarding_done', false); } catch { /* ignore */ }
    }
    const obDoneMeta = await getMeta('onboarding_done', false);
    let obDoneLocal = false;
    try { obDoneLocal = localStorage.getItem('nutriscan_ob_done') === '1'; } catch { obDoneLocal = false; }
    const hasSaved = hasAnyUserSavedData();

    if (!isReset && hasSaved && (!obDoneMeta || !obDoneLocal)) {
      await persistOnboardingDone();
    } else if ((isReset || (!obDoneMeta && !obDoneLocal && !hasSaved)) && window.__nutriscanOnboarding) {
      window.__nutriscanOnboarding.show({ name: state.profile, lang: state.language });
    }

    renderHeader();
    renderHome();
    renderHistory();
    renderPlan();
    renderBadges();
    renderFastingStatus();
    settings.refreshStorage();
    applyAdvancedMode();
    applyLiquidGlassMode();
    if (typeof scheduleNotifications === 'function') scheduleNotifications();

    const toggleBtn = $('#theme-toggle');
    const syncToggle = (mode) => {
      if (!toggleBtn) return;
      toggleBtn.textContent = t(mode === 'dark' ? 'to_light_mode' : 'to_dark_mode', state.language);
      toggleBtn.setAttribute('aria-pressed', String(mode === 'light'));
    };
    syncToggle(applyThemeMode(readThemeMode()));
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        const next = setThemeMode(readThemeMode() === 'dark' ? 'light' : 'dark');
        syncToggle(next);
      });
    }
    if (migrated) {
      toast(tCount('migrated_one', 'migrated_many', migrated, state.language));
    }
  } catch (error) {
    console.error('[nutriscan] storage error', error);
    recoverStateFromMirror();
    syncLocalizedControls(state.language);
    applyLiquidGlassMode();
    toast(t('storage_open_err', state.language, { msg: error.message }), 'error');
    renderHeader();
    renderHome();
    renderHistory();
    renderPlan();
    renderBadges();
    renderFastingStatus();
  }

  window.addEventListener('pagehide', flushStateToLocalMirror);
  window.addEventListener('beforeunload', flushStateToLocalMirror);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushStateToLocalMirror();
  });

  const actionParam = (new URLSearchParams(location.search).get('action') || '').toLowerCase();
  const mappedAction = actionParam === 'scan' || actionParam === 'scanner'
    ? 'scanner'
    : (actionParam === 'coach' ? 'coach' : (actionParam === 'history' ? 'history' : ''));
  const initial = mappedAction || location.hash.replace('#', '');
  showView(VIEWS.includes(initial) ? initial : 'home');
  registerServiceWorker();
  console.info(`[nutriscan] v${VERSION} ready`);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
  init();
}
