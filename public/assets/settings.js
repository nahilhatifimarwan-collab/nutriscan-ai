/**
 * Settings: goals, backup/restore, storage and installation.
 */

import {
  DEFAULT_GOALS,
  getImage,
  setMeta,
  saveProfile as saveProfileRecord,
  getProfile,
  countRecords,
  clearAllData,
  importRecords,
  dataUrlToBlob,
  blobToDataUrl,
} from './db.js';
import {
  num,
  clamp,
  cleanText,
  uid,
  localDateKey,
  validGoals,
  validMealType,
  validConfidence,
  computeTotals,
  normalizeItem,
  safeJsonParse,
  encryptJsonPayload,
  decryptJsonPayload,
} from './core.js';
import { icon } from './render.js';
import { applyLanguage, t, tCount, normalizeLang } from './i18n.js';

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)));
  return `${(value / (1024 ** index)).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function setupSettings(ctx) {
  const { state, toast } = ctx;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  let deferredPrompt = null;
  let importMode = 'merge';

  const lang = () => state.language || 'es';

  function fillGoals() {
    $('#goalKcal').value = state.goals.calories;
    $('#goalProtein').value = state.goals.protein;
    $('#goalCarbs').value = state.goals.carbs;
    $('#goalFat').value = state.goals.fat;
  }

  function fillFasting() {
    const f = state.fasting || {};
    const enabled = $('#fastingEnabled');
    if (enabled) enabled.checked = Boolean(f.enabled);
    if ($('#fastingStart')) $('#fastingStart').value = f.startHour ?? 12;
    if ($('#fastingEnd')) $('#fastingEnd').value = f.endHour ?? 20;
  }

  async function saveFasting(event) {
    event.preventDefault();
    const fasting = {
      enabled: Boolean($('#fastingEnabled')?.checked),
      startHour: Number($('#fastingStart')?.value || 12),
      endHour: Number($('#fastingEnd')?.value || 20),
    };
    state.fasting = fasting;
    const activeId = state.activeProfileId || 'default';
    try {
      await setMeta('profile:' + activeId + ':fasting', fasting);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    if (typeof window.renderFastingStatus === 'function') window.renderFastingStatus();
    toast(t('fasting_saved_toast', lang()));
  }

  function fillProfile() {
    const input = $('#profileName');
    if (input) input.value = state.profile || '';
  }

  function fillLanguage() {
    const select = $('#languageSelect');
    if (select) select.value = state.language || 'es';
  }

  async function saveLanguage() {
    const select = $('#languageSelect');
    if (!select) return;
    const nextLang = normalizeLang(select.value || 'es');
    state.language = nextLang;
    applyLanguage(nextLang);
    try {
      await setMeta('language', nextLang);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    ctx.onLanguageChanged?.(nextLang);
    toast(t('language_updated', nextLang));
  }

  async function saveProfile(event) {
    event.preventDefault();
    const L = lang();
    const name = cleanText($('#profileName')?.value || '', 40);
    state.profile = name;
    const activeId = state.activeProfileId || 'default';
    try {
      await setMeta(`profile:${activeId}:profile`, name);
      const existing = await getProfile(activeId);
      if (existing) {
        await saveProfileRecord({ ...existing, name: name || existing.name });
      }
      const idx = state.profiles.findIndex((p) => p.id === activeId);
      if (idx >= 0) state.profiles[idx].name = name || state.profiles[idx].name;
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    ctx.renderHome();
    fillProfile();
    if (typeof window.renderProfileSwitcher === 'function') window.renderProfileSwitcher();
    toast(name ? t('profile_saved_toast', L, { name }) : t('profile_cleared_toast', L));
  }

  function fillNotif() {
    const n = state.notifications || {};
    const L = lang();
    const enabled = $('#notifEnabled');
    if (enabled) enabled.checked = Boolean(n.enabled);
    if ($('#notifBreakfast')) $('#notifBreakfast').value = n.breakfast ?? 8;
    if ($('#notifLunch')) $('#notifLunch').value = n.lunch ?? 13;
    if ($('#notifDinner')) $('#notifDinner').value = n.dinner ?? 20;
    const status = $('#notifStatus');
    if (status) {
      status.textContent = ('Notification' in window)
        ? (Notification.permission === 'granted' ? t('notif_granted', L) : t('notif_prompt', L))
        : t('notif_unsupported', L);
    }
  }

  async function saveNotif(event) {
    if (event) event.preventDefault();
    const L = lang();
    const notifications = {
      enabled: Boolean($('#notifEnabled')?.checked),
      breakfast: Number($('#notifBreakfast')?.value || 8),
      lunch: Number($('#notifLunch')?.value || 13),
      dinner: Number($('#notifDinner')?.value || 20),
    };
    state.notifications = notifications;
    const activeId = state.activeProfileId || 'default';
    try {
      await setMeta('profile:' + activeId + ':notifications', notifications);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    if (notifications.enabled && 'Notification' in window) {
      try {
        const perm = await Notification.requestPermission();
        const status = $('#notifStatus');
        if (status) status.textContent = perm === 'granted' ? t('notif_granted', L) : t('notif_prompt', L);
      } catch {
        const status = $('#notifStatus');
        if (status) status.textContent = t('notif_prompt', L);
      }
    }
    if (typeof window.scheduleNotifications === 'function') window.scheduleNotifications();
    toast(t('notif_saved', L));
  }

  function fillBio() {
    const bio = state.bio || {};
    if ($('#bioAge')) $('#bioAge').value = bio.age ?? '';
    if ($('#bioWeight')) $('#bioWeight').value = bio.weight ?? '';
    if ($('#bioHeight')) $('#bioHeight').value = bio.height ?? '';
    if ($('#bioSex')) $('#bioSex').value = bio.sex || 'male';
    if ($('#bioActivity')) $('#bioActivity').value = bio.activity || '1.55';
    if ($('#bioGoal')) {
      const legacyMap = { 'Perder grasa': 'cut', 'Mantener bienestar': 'maintain', 'Ganar músculo': 'bulk', fat_loss: 'cut', loss: 'cut', gain: 'bulk' };
      const normalizedGoal = legacyMap[bio.goal] || bio.goal;
      $('#bioGoal').value = ['cut', 'maintain', 'bulk'].includes(normalizedGoal) ? normalizedGoal : 'maintain';
    }
  }

  async function saveBio(event) {
    event.preventDefault();
    const L = lang();
    const form = $('#bioForm');
    if (!form.reportValidity()) return;
    const age = Number($('#bioAge').value);
    const weight = Number($('#bioWeight').value);
    const height = Number($('#bioHeight').value);
    const sex = $('#bioSex').value;
    const activity = Number($('#bioActivity').value);
    const goal = $('#bioGoal').value;
    if (!Number.isFinite(age) || !Number.isFinite(weight) || !Number.isFinite(height) || !Number.isFinite(activity)) {
      toast(t('bio_complete_err', L), 'error');
      return;
    }
    const bmr = 10 * weight + 6.25 * height - 5 * age + (sex === 'male' ? 5 : -161);
    const tdee = bmr * activity;
    let calories = tdee;
    if (goal === 'cut') calories = tdee - 500;
    if (goal === 'bulk') calories = tdee + 300;
    calories = Math.round(Math.max(800, Math.min(6000, calories)));
    const proteinFactor = goal === 'cut' ? 2.0 : goal === 'bulk' ? 1.8 : 1.6;
    const fatFactor = 0.9;
    const protein = Math.round(weight * proteinFactor);
    const fat = Math.round(weight * fatFactor);
    const carbs = Math.max(10, Math.round((calories - protein * 4 - fat * 9) / 4));
    const goals = validGoals({ calories, protein, carbs, fat }, state.goals);
    const bio = { age, weight, height, sex, activity, goal };
    state.bio = bio;
    state.goals = goals;
    try {
      await setMeta('profile:' + (state.activeProfileId || 'default') + ':bio', bio);
      await setMeta('profile:' + (state.activeProfileId || 'default') + ':goals', goals);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    ctx.renderHome();
    fillGoals();
    fillBio();
    toast(t('goals_recalc_toast', L));
  }

  async function saveGoals(event) {
    event.preventDefault();
    const L = lang();
    const form = $('#goalsForm');
    if (!form.reportValidity()) return;
    const goals = validGoals({
      calories: $('#goalKcal').value,
      protein: $('#goalProtein').value,
      carbs: $('#goalCarbs').value,
      fat: $('#goalFat').value,
    }, DEFAULT_GOALS);
    state.goals = goals;
    try {
      await setMeta('profile:' + (state.activeProfileId || 'default') + ':goals', goals);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    ctx.renderHome();
    fillGoals();
    toast(t('goals_saved_toast', L));
  }

  async function refreshStorage() {
    const element = $('#storageInfo');
    if (!element) return;
    const L = lang();
    try {
      const counts = await countRecords();
      let usage = '';
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        if (Number.isFinite(estimate?.usage) && Number.isFinite(estimate?.quota) && estimate.quota > 0) {
          usage = ` (${formatBytes(estimate.usage)} / ${formatBytes(estimate.quota)})`;
        }
      }
      const mealsText = `${counts.meals} ${t(counts.meals === 1 ? 'meal_one' : 'meal_many', L)}`;
      const photosText = tCount('photo_one', 'photo_many', counts.images, L);
      element.textContent = t('storage_summary', L, { meals: mealsText, photos: photosText, usage });
    } catch {
      element.textContent = t('calculating_storage', L);
    }
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportBackup() {
    const button = $('#exportBtn');
    const L = lang();
    if (!state.meals.length) {
      toast(t('clear_all_empty', L), 'error');
      return;
    }

    let encryptionPass = '';
    if (typeof window.openSecurityDialog === 'function') {
      const choice = await window.openSecurityDialog({ mode: 'backup-encrypt' });
      if (choice.action === 'cancel') return;
      if (choice.action === 'primary') encryptionPass = choice.value;
    }

    button.disabled = true;
    try {
      const cache = new Map();
      for (const meal of state.meals) {
        if (!meal.imageId || cache.has(meal.imageId)) continue;
        try {
          const record = await getImage(meal.imageId);
          if (record?.blob) cache.set(meal.imageId, await blobToDataUrl(record.blob));
        } catch { /* ignore broken image */ }
      }
      const meals = state.meals.map((meal) => ({
        id: cleanText(meal.id, 90),
        date: cleanText(meal.date, 20),
        createdAt: cleanText(meal.createdAt, 40),
        name: cleanText(meal.name, 90),
        mealType: validMealType(meal.mealType),
        confidence: validConfidence(meal.confidence),
        summary: cleanText(meal.summary, 500),
        note: cleanText(meal.note, 300),
        items: Array.isArray(meal.items) ? meal.items.map((item) => normalizeItem(item)) : [],
        totals: meal.totals || computeTotals(meal.items || []),
        image: meal.imageId ? cache.get(meal.imageId) || null : null,
      }));
      const plainPayload = {
        app: 'NutriScan AI',
        format: 'nutriscan-backup',
        version: 2,
        exportedAt: new Date().toISOString(),
        goals: state.goals,
        meals,
      };
      const outPayload = encryptionPass
        ? await encryptJsonPayload(plainPayload, encryptionPass)
        : plainPayload;
      const blob = new Blob([JSON.stringify(outPayload, null, 2)], { type: 'application/json' });
      downloadBlob(blob, `nutriscan-backup${encryptionPass ? '-encrypted' : ''}-${localDateKey()}.json`);
      toast(t('backup_done', L, { size: formatBytes(blob.size) }));
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  function normalizeImportedMeal(raw, { merge, existingIds }) {
    if (!raw || !Array.isArray(raw.items)) return null;
    let id = cleanText(raw.id, 90) || uid('meal');
    if (merge && existingIds.has(id)) id = uid('meal');
    existingIds.add(id);

    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.date || ''))
      ? raw.date
      : localDateKey(raw.createdAt || new Date());
    const createdAt = raw.createdAt && !Number.isNaN(new Date(raw.createdAt).getTime())
      ? new Date(raw.createdAt).toISOString()
      : new Date(`${date}T12:00:00`).toISOString();

    const items = raw.items
      .map((item) => normalizeItem(item))
      .filter((item) => item.name && item.name !== 'Alimento');
    if (!items.length) return null;

    let imageRecord = null;
    const embedded = typeof raw.image === 'string'
      ? raw.image
      : (typeof raw.photo === 'string' ? raw.photo : '');
    if (embedded.startsWith('data:')) {
      try {
        const blob = dataUrlToBlob(embedded);
        if (blob.size) {
          imageRecord = {
            id: uid('img'),
            blob,
            mime: blob.type || 'image/jpeg',
            createdAt,
          };
        }
      } catch { /* skip invalid image */ }
    }

    const activeId = state.activeProfileId || 'default';
    return {
      meal: {
        id,
        profileId: activeId,
        date,
        createdAt,
        name: cleanText(raw.name ?? raw.mealName, 90) || t('meal_default_name', lang()),
        mealType: validMealType(raw.mealType),
        confidence: validConfidence(raw.confidence),
        summary: cleanText(raw.summary ?? raw.note, 500),
        note: cleanText(raw.note, 300),
        items,
        totals: computeTotals(items),
        imageId: imageRecord?.id || null,
        source: {
          model: '',
          nutritionProvider: t('engine_label', lang()),
        },
      },
      imageRecord,
    };
  }

  const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

  async function handleImport(file) {
    if (!file) return;
    const L = lang();
    if (file.size > MAX_IMPORT_BYTES) {
      toast(t('import_max_size', L), 'error');
      return;
    }
    const button = importMode === 'replace' ? $('#importReplaceBtn') : $('#importMergeBtn');
    button.disabled = true;
    try {
      let payload = safeJsonParse(await file.text());
      if (payload?.format === 'nutriscan-encrypted-backup' && payload?.ciphertext) {
        if (typeof window.openSecurityDialog !== 'function') {
          toast(t('backup_decrypt_err', L), 'error');
          return;
        }
        const decrypted = await window.openSecurityDialog({
          mode: 'backup-decrypt',
          envelope: payload,
        });
        if (!decrypted || decrypted.action !== 'decrypted') return;
        payload = decrypted.payload;
      }
      const rawMeals = Array.isArray(payload)
        ? payload
        : (Array.isArray(payload?.meals) ? payload.meals : []);
      if (!rawMeals.length) {
        toast(t('import_empty', L), 'error');
        return;
      }

      const merge = importMode === 'merge';
      const activeId = state.activeProfileId || 'default';
      const existingIds = new Set(state.meals.map((meal) => meal.id));
      const meals = [];
      const images = [];
      for (const raw of rawMeals.slice(0, 2000)) {
        const normalized = normalizeImportedMeal(raw, { merge, existingIds });
        if (!normalized) continue;
        meals.push(normalized.meal);
        if (normalized.imageRecord) images.push(normalized.imageRecord);
      }
      if (!meals.length) {
        toast(t('import_no_valid', L), 'error');
        return;
      }

      const goals = payload?.goals ? validGoals(payload.goals, state.goals) : state.goals;
      if (!merge) ctx.releaseAllImages();
      await importRecords(
        {
          meals,
          images,
          meta: {
            [`profile:${activeId}:goals`]: goals,
            onboarding_done: true,
          },
        },
        { replace: !merge, profileId: activeId },
      );
      try { localStorage.setItem('nutriscan_ob_done', '1'); } catch { /* ignore */ }
      await ctx.reloadData();
      fillGoals();
      toast(tCount('import_done_one', 'import_done_many', meals.length, L));
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
      $('#importInput').value = '';
    }
  }

  async function clearEverything() {
    const L = lang();
    const hasCustomName = Boolean(state.profile && !/^(tú|tu|you|toi|você|voce|أنت)$/i.test(state.profile.trim()));
    const hasData = state.meals.length > 0
      || Boolean(state.bio)
      || Boolean(state.plan)
      || (state.favorites?.length > 0)
      || (state.weightHistory?.length > 0)
      || (state.chatConversations?.length > 0)
      || (state.badges?.length > 0)
      || (Object.keys(state.wellness || {}).length > 0)
      || Boolean(state.fasting?.enabled)
      || Boolean(state.notifications?.enabled)
      || (state.profiles?.length > 1)
      || hasCustomName;
    if (!hasData) {
      toast(t('clear_all_empty', L));
      return;
    }
    const confirmed = window.confirm(t('clear_all_confirm', L));
    if (!confirmed) return;
    try {
      await clearAllData();
      try {
        const preserve = new Set(['nutriscan_language', 'nutriscan_theme_mode', 'nutriscan_build']);
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('nutriscan_') && !preserve.has(k)) {
            localStorage.removeItem(k);
          }
        }
      } catch { /* ignore */ }
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    ctx.releaseAllImages();
    state.meals = [];
    state.goals = { ...DEFAULT_GOALS };
    state.bio = null;
    state.plan = null;
    state.profile = '';
    state.favorites = [];
    state.wellness = {};
    state.fasting = null;
    state.notifications = null;
    state.weightHistory = [];
    state.chatConversations = [];
    state.currentChatId = null;
    state.badges = [];
    state.routineProgress = {};
    await ctx.reloadData();
    fillProfile();
    fillGoals();
    fillBio();
    fillFasting();
    fillNotif();
    if (typeof window.renderCoachDashboard === 'function') window.renderCoachDashboard();
    if (typeof window.renderPlan === 'function') window.renderPlan();
    if (typeof window.renderBadges === 'function') window.renderBadges();
    if (typeof window.renderProfileSwitcher === 'function') window.renderProfileSwitcher();
    toast(t('clear_all_done', L));
  }

  function isStandalone() {
    return window.matchMedia('(display-mode: standalone)').matches
      || window.navigator.standalone === true;
  }

  function updateInstallUI() {
    const L = lang();
    const standalone = isStandalone();
    const button = $('#installBtn');
    if (button) {
      button.disabled = standalone;
      button.innerHTML = standalone
        ? `${icon('check')} ${t('app_installed_btn', L)}`
        : `${icon('install')} ${t('install_app_btn', L)}`;
    }
    const hint = $('#installHint');
    if (hint) {
      if (standalone) hint.textContent = t('install_hint_standalone', L);
      else if (/iphone|ipad|ipod/i.test(navigator.userAgent)) hint.textContent = t('install_hint_ios', L);
      else if (deferredPrompt) hint.textContent = t('install_hint_ready', L);
      else hint.textContent = t('install_hint_default', L);
    }
  }

  async function promptInstall() {
    if (isStandalone() || !deferredPrompt) {
      toast(t(isStandalone() ? 'install_hint_standalone' : 'install_hint_ios', lang()));
      return;
    }
    try {
      await deferredPrompt.prompt();
      await deferredPrompt.userChoice;
    } catch {
      /* prompt cancelled or unsupported */
    } finally {
      deferredPrompt = null;
      updateInstallUI();
    }
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event;
    updateInstallUI();
  });
  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    updateInstallUI();
  });

  $('#goalsForm').addEventListener('submit', saveGoals);
  $('#fastingForm')?.addEventListener('submit', saveFasting);
  $('#saveNotifBtn')?.addEventListener('click', saveNotif);
  $('#profileForm')?.addEventListener('submit', saveProfile);
  $('#languageSelect')?.addEventListener('change', saveLanguage);
  $('#bioForm')?.addEventListener('submit', saveBio);
  $('#exportBtn').addEventListener('click', exportBackup);
  $('#importMergeBtn').addEventListener('click', () => {
    importMode = 'merge';
    $('#importInput').click();
  });
  $('#importReplaceBtn').addEventListener('click', () => {
    importMode = 'replace';
    $('#importInput').click();
  });
  $('#importInput').addEventListener('change', (event) => handleImport(event.target.files?.[0]));
  $('#clearBtn').addEventListener('click', clearEverything);
  $('#installBtn').addEventListener('click', promptInstall);
  $('#appModeChips')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-appmode]');
    if (!button) return;
    const L = lang();
    const advanced = button.dataset.appmode === 'advanced';
    if (typeof window.setAdvancedMode === 'function') await window.setAdvancedMode(advanced);
    else { state.advancedMode = advanced; window.applyAdvancedMode?.(); }
    toast(t(advanced ? 'mode_advanced_on' : 'mode_essential_on', L));
  });
  $('#glassModeChips')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-glassmode]');
    if (!button) return;
    const L = lang();
    const enabled = button.dataset.glassmode === 'on';
    if (typeof window.setLiquidGlassMode === 'function') await window.setLiquidGlassMode(enabled);
    else {
      state.liquidGlassMode = enabled;
      window.NutriScanGlass?.setEnabled?.(enabled);
      window.applyLiquidGlassMode?.();
    }
    toast(t(enabled ? 'glass_mode_on_toast' : 'glass_mode_off_toast', L));
  });
  $('#manageProfilesBtn')?.addEventListener('click', () => window.openProfileSwitcher?.());
  $('#lockProfileSettingsBtn')?.addEventListener('click', () => window.lockActiveProfile?.());
  $('#replayOnboardingBtn')?.addEventListener('click', () => {
    window.__nutriscanOnboarding?.show({ name: state.profile, lang: lang() });
  });

  function updateVersionLabel() {
    const label = $('#appVersion');
    if (label) label.textContent = `v${window.NutriScanBoot?.build || '7.9.6'}`;
  }

  $('#forceUpdateBtn')?.addEventListener('click', async () => {
    const button = $('#forceUpdateBtn');
    const hint = $('#forceUpdateHint');
    if (button) button.disabled = true;
    if (hint) hint.textContent = t('force_updating', lang());
    try {
      if (window.NutriScanBoot?.hardReset) {
        await window.NutriScanBoot.hardReset({ force: true });
        return;
      }
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((key) => caches.delete(key)));
      }
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        await Promise.all(registrations.map((registration) => registration.unregister()));
      }
      window.location.reload();
    } catch {
      if (button) button.disabled = false;
      if (hint) hint.textContent = t('force_update_hint', lang());
    }
  });

  let oauthProviders = { google: false, apple: false, facebook: false };

  function renderLinkedAccounts() {
    const L = lang();
    const linked = state.linkedAccounts && typeof state.linkedAccounts === 'object' ? state.linkedAccounts : {};
    const map = [
      { id: 'google', statusId: '#linkedStatusGoogle', btnId: '#linkGoogleBtn' },
      { id: 'apple', statusId: '#linkedStatusApple', btnId: '#linkAppleBtn' },
      { id: 'facebook', statusId: '#linkedStatusFacebook', btnId: '#linkFacebookBtn' },
    ];
    for (const item of map) {
      const statusEl = $(item.statusId);
      const btnEl = $(item.btnId);
      const acc = linked[item.id];
      if (acc && (acc.email || acc.name || acc.sub)) {
        if (statusEl) statusEl.textContent = acc.email || acc.name || acc.sub;
        if (btnEl) {
          btnEl.textContent = t('unlink_btn', L);
          btnEl.dataset.linked = '1';
        }
      } else {
        if (statusEl) statusEl.textContent = t('not_linked_status', L);
        if (btnEl) {
          btnEl.textContent = t('link_btn', L);
          btnEl.dataset.linked = '0';
        }
      }
    }
    const hint = $('#linkedAccountsHint');
    if (hint) {
      const anyConfigured = oauthProviders.google || oauthProviders.apple || oauthProviders.facebook;
      hint.hidden = anyConfigured;
    }
  }

  async function syncLinkedAccounts() {
    const L = lang();
    const activeId = state.activeProfileId || 'default';
    const hash = window.location.hash || '';
    const qIndex = hash.indexOf('?');
    let hashParams = null;
    if (qIndex !== -1) {
      hashParams = new URLSearchParams(hash.slice(qIndex + 1));
    }

    try {
      const res = await fetch('./api/auth?action=session', { credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        if (data?.providers) oauthProviders = data.providers;
        if (data?.linked && typeof data.linked === 'object') {
          state.linkedAccounts = { ...(state.linkedAccounts || {}), ...data.linked };
          try { await setMeta(`profile:${activeId}:linkedAccounts`, state.linkedAccounts); } catch { /* ignore */ }
        }
      }
    } catch { /* offline */ }

    if (hashParams) {
      const linkedProvider = hashParams.get('linked');
      const authErr = hashParams.get('auth_error');
      const errProvider = hashParams.get('provider') || '';
      if (linkedProvider) {
        toast(t('oauth_linked_toast', L).replace('{provider}', linkedProvider));
      } else if (authErr) {
        const msg = authErr === 'not_configured'
          ? t('oauth_not_configured_hint', L)
          : t('oauth_error_toast', L).replace('{provider}', errProvider || 'OAuth');
        toast(msg, 'error');
      }
      if (linkedProvider || authErr) {
        history.replaceState(null, '', '#settings');
      }
    }
    renderLinkedAccounts();
  }

  $('#linkedAccountsBlock')?.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-oauth-btn]');
    if (!btn) return;
    const provider = btn.dataset.oauthBtn;
    const L = lang();
    if (btn.dataset.linked === '1') {
      try {
        await fetch('./api/auth?action=unlink', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ provider }),
        });
      } catch { /* ignore */ }
      if (state.linkedAccounts && typeof state.linkedAccounts === 'object') {
        delete state.linkedAccounts[provider];
        const activeId = state.activeProfileId || 'default';
        try { await setMeta(`profile:${activeId}:linkedAccounts`, state.linkedAccounts); } catch { /* ignore */ }
      }
      renderLinkedAccounts();
      toast(t('oauth_unlinked_toast', L).replace('{provider}', provider));
      return;
    }

    if (!oauthProviders[provider]) {
      toast(t('oauth_not_configured_hint', L), 'error');
      return;
    }
    window.location.href = `./api/auth?action=login&provider=${encodeURIComponent(provider)}`;
  });

  function onShow() {
    fillProfile();
    fillLanguage();
    fillBio();
    fillGoals();
    fillFasting();
    fillNotif();
    refreshStorage();
    updateInstallUI();
    updateVersionLabel();
    syncLinkedAccounts();
    if (typeof window.applyAdvancedMode === 'function') window.applyAdvancedMode();
    if (typeof window.applyLiquidGlassMode === 'function') window.applyLiquidGlassMode();
    if (typeof window.syncSecurityButtons === 'function') window.syncSecurityButtons();
  }

  return {
    onShow,
    refreshStorage,
    fillProfile,
    fillGoals,
    fillBio,
    fillFasting,
    fillNotif,
    fillLanguage,
    updateInstallUI,
  };
}
