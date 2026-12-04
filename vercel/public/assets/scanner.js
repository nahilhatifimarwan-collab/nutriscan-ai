/**
 * Scanner flow: image preparation, AI analysis, review and save.
 */

import { blobToBase64 } from './db.js';
import {
  NUTRIENT_KEYS,
  num,
  clamp,
  cleanText,
  uid,
  fmt,
  localDateKey,
  computeTotals,
  scaleNutrition,
  normalizeItem,
  blankItem,
  validMealType,
  validConfidence,
  confidenceLabel,
  confidenceClass,
  formatTime,
  safeJsonParse,
  sha256Hex,
  scanCacheKey,
  capturePortionBaseline,
  scaleItemWithMultiplier,
} from './core.js';
import { reviewItemHtml, totalsBlockHtml } from './render.js';
import { esc } from './core.js';
import { t, tCount, getSavedLang } from './i18n.js';

const SCAN_CACHE_KEY = 'nutriscan_scan_cache_v1';
const SCAN_CACHE_MAX = 20;
const SCAN_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function readScanCacheStore() {
  try {
    const raw = localStorage.getItem(SCAN_CACHE_KEY);
    if (!raw) return {};
    const parsed = safeJsonParse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readCachedScanAnalysis(key) {
  if (!key) return null;
  const store = readScanCacheStore();
  const entry = store[key];
  if (!entry || !entry.payload || Number(entry.expiresAt) <= Date.now()) {
    if (entry) {
      delete store[key];
      try { localStorage.setItem(SCAN_CACHE_KEY, JSON.stringify(store)); } catch { /* ignore */ }
    }
    return null;
  }
  return entry.payload;
}

export function writeCachedScanAnalysis(key, payload) {
  if (!key || !payload?.meal) return;
  const store = readScanCacheStore();
  delete store[key];
  store[key] = {
    payload,
    cachedAt: Date.now(),
    expiresAt: Date.now() + SCAN_CACHE_TTL_MS,
  };
  const keys = Object.keys(store);
  while (keys.length > SCAN_CACHE_MAX) {
    const oldest = keys.shift();
    delete store[oldest];
  }
  try { localStorage.setItem(SCAN_CACHE_KEY, JSON.stringify(store)); } catch { /* ignore */ }
}

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 1_050_000;
const MAX_BASE64_LENGTH = 1_450_000;
const MAX_IMAGE_DIM = 1024;
const SAFE_UPLOAD_QUALITY = 0.82;

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(t('scan_empty_sub')));
    image.src = url;
  });
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve) => {
    if (canvas.toBlob) {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
    } else {
      resolve(null);
    }
  });
}

export async function prepareSafeUploadImage(file, {
  maxDim = MAX_IMAGE_DIM,
  initialQuality = SAFE_UPLOAD_QUALITY,
  maxBytes = MAX_IMAGE_BYTES,
  lang = null,
} = {}) {
  const L = lang || getSavedLang();
  const mime = String(file?.type || '').toLowerCase();
  const extOk = /\.(jpe?g|png|webp|heic|heif)$/i.test(file?.name || '');
  if (!file || (!mime.startsWith('image/') && !extOk) || mime === 'image/svg+xml' || /\.svg$/i.test(file?.name || '')) {
    throw new Error(t('img_invalid_type', L));
  }
  if (file.size > MAX_FILE_BYTES) throw new Error(t('img_over_20mb', L));

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await loadImage(objectUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) throw new Error(t('img_invalid_dim', L));

    const scale = Math.min(1, maxDim / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error(t('img_canvas_err', L));
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);

    let quality = initialQuality;
    let blob = await canvasToBlob(canvas, quality);
    while (blob && blob.size > maxBytes && quality > 0.5) {
      quality = Math.round((quality - 0.08) * 100) / 100;
      blob = await canvasToBlob(canvas, quality);
    }
    if (!blob || !blob.size) throw new Error(t('img_compress_err', L));
    if (blob.size > maxBytes) throw new Error(t('img_too_large', L));
    return {
      blob,
      previewUrl: canvas.toDataURL('image/jpeg', quality),
      mime: 'image/jpeg',
      compressed: true,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function createScanner(ctx) {
  const { toast, postJson, navigate, saveMeal } = ctx;
  const $ = (selector, root = document) => root.querySelector(selector);

  let scan = null;
  let draft = null;
  let busy = false;
  let addingManual = false;
  let scanGeneration = 0;
  let draftGeneration = 0;
  let analyzeAbort = null;
  let progressTimer = null;
  let progressStep = 0;

  const elements = {
    stage: $('#scanStage'),
    review: $('#reviewStage'),
    empty: $('#scanEmpty'),
    previewWrap: $('#scanPreviewWrap'),
    preview: $('#scanPreview'),
    frame: $('#scanFrame'),
    analyze: $('#analyzeBtn'),
    analyzeLabel: $('#analyzeBtnLabel'),
    status: $('#scanStatus'),
    progress: $('#scanProgress'),
    progressFill: $('#scanProgressFill'),
    progressText: $('#scanProgressText'),
    dropzone: $('#dropzone'),
    cameraInput: $('#cameraInput'),
    galleryInput: $('#galleryInput'),
    note: $('#scanNote'),
    noteToggle: $('#noteToggle'),
    noteField: $('#noteField'),
    reviewPhoto: $('#reviewPhoto'),
    reviewName: $('#reviewName'),
    reviewType: $('#reviewType'),
    reviewSummary: $('#reviewSummary'),
    reviewAnalyzedAt: $('#reviewAnalyzedAt'),
    reviewConfidence: $('#reviewConfidence'),
    sourceBadge: $('#reviewSourceBadge'),
    reviewKcal: $('#reviewKcal'),
    totalsCard: $('#reviewTotalsCard'),
    items: $('#reviewItems'),
    count: $('#reviewCount'),
    warnings: $('#reviewWarnings'),
    manualForm: $('#manualAddForm'),
    manualName: $('#manualName'),
    manualGrams: $('#manualGrams'),
  };

  const BLANK_IMG = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/%3E";

  function lang() {
    return ctx.getLanguage?.() || getSavedLang();
  }

  function setStatus(message, type = '') {
    elements.status.textContent = message;
    elements.status.className = `status${type ? ` ${type}` : ''}`;
  }

  function setAnalyzing(active) {
    busy = active;
    elements.analyze.disabled = active || !scan;
    elements.analyzeLabel.textContent = t(active ? 'analyzing' : 'analyze', lang());
    elements.frame.classList.toggle('scanning', active);
    if (active) setStatus('');
  }

  function startProgress() {
    clearInterval(progressTimer);
    progressStep = 0;
    const L = lang();
    const messages = [t('prog_1', L), t('prog_2', L), t('prog_3', L), t('prog_4', L), t('prog_5', L)];
    elements.progress.hidden = false;
    elements.progressFill.style.transform = 'scaleX(0.09)';
    elements.progressText.textContent = messages[0];
    progressTimer = setInterval(() => {
      progressStep = Math.min(progressStep + 1, messages.length - 1);
      elements.progressText.textContent = messages[progressStep];
      elements.progressFill.style.transform = `scaleX(${Math.min(0.88, 0.09 + progressStep * 0.18).toFixed(2)})`;
    }, 4200);
  }

  function finishProgress(success) {
    clearInterval(progressTimer);
    progressTimer = null;
    if (success) {
      elements.progressFill.style.transform = 'scaleX(1)';
      setTimeout(() => {
        elements.progress.hidden = true;
        elements.progressFill.style.transform = 'scaleX(0.09)';
      }, 450);
    } else {
      elements.progress.hidden = true;
      elements.progressFill.style.transform = 'scaleX(0.09)';
    }
  }

  async function prepareImage(file) {
    const prepared = await prepareSafeUploadImage(file, {
      maxDim: MAX_IMAGE_DIM,
      initialQuality: SAFE_UPLOAD_QUALITY,
      maxBytes: MAX_IMAGE_BYTES,
      lang: lang(),
    });
    const hashPromise = prepared.blob.arrayBuffer()
      .then((buf) => sha256Hex(buf))
      .catch(() => '');
    return { ...prepared, hashPromise };
  }

  function setScan(nextScan) {
    scanGeneration += 1;
    scan = nextScan;
    elements.preview.src = nextScan.previewUrl;
    elements.previewWrap.hidden = false;
    elements.empty.hidden = true;
    elements.analyze.disabled = false;
    elements.frame.classList.remove('scanning');
    setStatus(t('photo_ready', lang()), 'good');
  }

  function clearPhoto() {
    scanGeneration += 1;
    if (analyzeAbort) {
      analyzeAbort.abort();
      analyzeAbort = null;
    }
    scan = null;
    elements.preview.src = BLANK_IMG;
    elements.previewWrap.hidden = true;
    elements.empty.hidden = false;
    elements.analyze.disabled = true;
    elements.frame.classList.remove('scanning');
    elements.cameraInput.value = '';
    elements.galleryInput.value = '';
    setStatus('');
  }

  async function handleFile(file) {
    if (!file || busy) return;
    setStatus(t('prep_image', lang()));
    elements.analyze.disabled = true;
    try {
      setScan(await prepareImage(file));
    } catch (error) {
      setStatus(error.message || t('scan_empty_sub', lang()), 'error');
    } finally {
      elements.cameraInput.value = '';
      elements.galleryInput.value = '';
    }
  }

  function fillReviewFields() {
    if (!draft) return;
    const L = lang();
    elements.reviewName.value = draft.name;
    elements.reviewType.value = validMealType(draft.mealType);
    elements.reviewSummary.textContent = draft.summary || t('review_prompt_hint', L);
    elements.reviewAnalyzedAt.textContent = formatTime(draft.analyzedAt, L) || '—';
    elements.reviewPhoto.src = draft.previewUrl;
    elements.reviewConfidence.textContent = confidenceLabel(draft.confidence, L);
    elements.reviewConfidence.className = `badge ${confidenceClass(draft.confidence)}`;
    elements.sourceBadge.textContent = t('engine_label', L);
  }

  function renderReview() {
    if (!draft) return;
    const L = lang();
    const totals = computeTotals(draft.items);
    const matched = draft.items.filter((item) => item.nutritionStatus === 'matched').length;
    elements.reviewKcal.textContent = fmt(totals.calories, 0, L);
    elements.totalsCard.innerHTML = totalsBlockHtml(totals, {
      items: draft.items.length,
      matched,
    });
    elements.count.textContent = `${tCount('food_one', 'food_many', draft.items.length, L)} · ${tCount('verified_one', 'verified_many', matched, L)}`;
    elements.items.innerHTML = draft.items.map(reviewItemHtml).join('')
      || `<p class="muted small">${esc(t('no_items_left', L))}</p>`;

    const missing = draft.items.filter((item) => item.nutritionStatus === 'unavailable');
    const pending = draft.items.filter((item) => item.nutritionStatus === 'pending');
    const notices = [];
    if (missing.length) {
      notices.push(`<strong>${esc(t('missing_items_warn', L, { count: tCount('food_one', 'food_many', missing.length, L) }))}</strong>`);
    }
    if (pending.length) {
      notices.push(`<strong>${esc(t('pending_items_warn', L, { count: tCount('food_one', 'food_many', pending.length, L) }))}</strong>`);
    }
    elements.warnings.innerHTML = notices.length
      ? `<div class="warning-list">${notices.join('<br>')}</div>`
      : '';
  }

  function showReview() {
    elements.stage.hidden = true;
    elements.review.hidden = false;
    fillReviewFields();
    renderReview();
    navigate('scanner');
  }

  function renderPortionButtons(multiplier = 1) {
    const bar = $('#reviewPortionBar');
    if (!bar) return;
    for (const btn of bar.querySelectorAll('[data-portion]')) {
      const active = Number(btn.dataset.portion) === Number(multiplier);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    }
  }

  function applyPortionMultiplier(multiplier) {
    if (!draft) return;
    const next = clamp(Number(multiplier) || 1, 0.25, 4);
    draft.portionMultiplier = next;
    for (const item of draft.items) {
      if (!item._base) item._base = capturePortionBaseline(item);
      scaleItemWithMultiplier(item, item._base, next);
    }
    renderPortionButtons(next);
    renderReview();
  }

  function resetScanner() {
    scanGeneration += 1;
    draftGeneration += 1;
    if (analyzeAbort) {
      analyzeAbort.abort();
      analyzeAbort = null;
    }
    draft = null;
    addingManual = false;
    const addBtn = $('#addItemBtn');
    if (addBtn) addBtn.disabled = false;
    clearPhoto();
    elements.review.hidden = true;
    elements.stage.hidden = false;
    renderPortionButtons(1);
    elements.reviewPhoto.src = BLANK_IMG;
    elements.reviewName.value = '';
    elements.reviewType.value = 'Comida';
    elements.reviewSummary.textContent = '';
    elements.reviewAnalyzedAt.textContent = '—';
    elements.totalsCard.innerHTML = '';
    elements.items.innerHTML = '';
    elements.warnings.innerHTML = '';
    elements.manualName.value = '';
    elements.manualGrams.value = '100';
    elements.note.value = '';
    elements.noteField.hidden = true;
    elements.noteToggle.setAttribute('aria-expanded', 'false');
    elements.progress.hidden = true;
    clearInterval(progressTimer);
    progressTimer = null;
    setStatus('');
    setAnalyzing(false);
  }

  function normalizeServerItem(raw) {
    const item = normalizeItem({
      ...raw,
      grams: raw?.grams,
      searchQuery: raw?.searchQuery || raw?.name,
      nutritionStatus: raw?.nutritionStatus,
    });
    item._base = capturePortionBaseline(item);
    return item;
  }

  function hydrateDraftFromResponse(scanRef, data, note) {
    const meal = data?.meal;
    if (!meal || !Array.isArray(meal.items) || !meal.items.length) {
      throw new Error(t('no_items_left', lang()));
    }
    const items = meal.items.map(normalizeServerItem).filter(Boolean).slice(0, 12);
    if (!items.length) throw new Error(t('no_items_left', lang()));
    return {
      blob: scanRef.blob,
      previewUrl: scanRef.previewUrl,
      name: cleanText(meal.name, 90) || t('meal_type_lunch', lang()),
      mealType: validMealType(meal.mealType),
      confidence: validConfidence(meal.confidence),
      summary: cleanText(meal.summary, 500),
      note: cleanText(meal.note || note, 300),
      analyzedAt: data?.meta?.analyzedAt || new Date().toISOString(),
      portionMultiplier: 1,
      source: {
        model: '',
        nutritionProvider: cleanText(data?.meta?.nutritionProvider, 80) || t('engine_label', lang()),
      },
      items,
    };
  }

  async function analyze() {
    if (!scan || busy) return;
    const L = lang();
    const myScanGen = scanGeneration;
    const scanSnapshot = scan;
    if (analyzeAbort) analyzeAbort.abort();
    const myAbort = new AbortController();
    analyzeAbort = myAbort;
    setAnalyzing(true);
    try {
      const note = cleanText(elements.note.value, 300);
      const hash = scanSnapshot.hash || (scanSnapshot.hashPromise
        ? await scanSnapshot.hashPromise
        : await sha256Hex(await scanSnapshot.blob.arrayBuffer()));
      if (myAbort.signal.aborted || myScanGen !== scanGeneration) return;
      scanSnapshot.hash = hash;
      const cacheKey = scanCacheKey(hash, note, L);
      const cached = readCachedScanAnalysis(cacheKey);
      if (cached) {
        draftGeneration += 1;
        draft = hydrateDraftFromResponse(scanSnapshot, cached, note);
        renderPortionButtons(1);
        setAnalyzing(false);
        showReview();
        toast(t('analysis_cached_toast', L));
        return;
      }

      startProgress();
      const base64 = await blobToBase64(scanSnapshot.blob);
      if (myAbort.signal.aborted || myScanGen !== scanGeneration) return;
      if (!base64 || base64.length > MAX_BASE64_LENGTH) {
        throw new Error(t('img_too_large', L));
      }
      const data = await postJson('/api/analyze', {
        image: base64,
        mimeType: scanSnapshot.mime,
        note,
        lang: L,
      }, 95_000, { signal: myAbort.signal, dedupKey: cacheKey || hash });

      if (myAbort.signal.aborted || myScanGen !== scanGeneration) return;
      draftGeneration += 1;
      draft = hydrateDraftFromResponse(scanSnapshot, data, note);
      if (cacheKey) writeCachedScanAnalysis(cacheKey, data);

      renderPortionButtons(1);
      finishProgress(true);
      setAnalyzing(false);
      showReview();
      toast(t('analysis_ready_toast', L));
    } catch (error) {
      if (error?.name === 'AbortError' || myAbort.signal.aborted || myScanGen !== scanGeneration) {
        finishProgress(false);
        setAnalyzing(false);
        return;
      }
      console.error('[nutriscan] analyze failed', error);
      finishProgress(false);
      setAnalyzing(false);
      setStatus(error.message, 'error');
      toast(error.message, 'error');
    } finally {
      if (analyzeAbort === myAbort) analyzeAbort = null;
    }
  }

  async function lookupItem(index, button = null) {
    const myDraftGen = draftGeneration;
    const activeDraft = draft;
    const item = activeDraft?.items[index];
    if (!item) return;
    const L = lang();
    const query = cleanText(item.searchQuery || item.name, 110);
    if (!query) {
      toast(t('write_food_first', L), 'error');
      return;
    }
    const originalLabel = button?.textContent;
    if (button) {
      button.disabled = true;
      button.textContent = t('searching_btn', L);
    }
    try {
      const data = await postJson('/api/nutrition', { query, grams: item.grams, lang: L }, 30_000);
      if (myDraftGen !== draftGeneration || draft !== activeDraft || !draft.items.includes(item)) return;
      const nutrition = data?.nutrition;
      if (!nutrition) throw new Error(t('no_nutrient_found', L));
      for (const key of NUTRIENT_KEYS) item[key] = num(nutrition[key]);
      item.referenceId = nutrition.referenceId ?? null;
      item.referenceLabel = cleanText(nutrition.referenceLabel, 200);
      item.nutritionStatus = 'matched';
      item.nutritionNote = '';
      item.nutritionBasisGrams = num(nutrition.nutritionBasisGrams) || item.grams;
      item.grams = item.nutritionBasisGrams;
      item._base = capturePortionBaseline(item);
      draft.portionMultiplier = 1;
      renderPortionButtons(1);
      renderReview();
      toast(t('nutrients_updated', L));
    } catch (error) {
      if (myDraftGen !== draftGeneration || draft !== activeDraft || !draft.items.includes(item)) return;
      item.nutritionStatus = 'unavailable';
      item.nutritionNote = error.message;
      renderReview();
      toast(error.message, 'error');
    } finally {
      if (button && document.contains(button)) {
        button.disabled = false;
        button.textContent = originalLabel || t('search_btn', L);
      }
    }
  }

  async function addManualItem(event) {
    event.preventDefault();
    if (!draft || addingManual) return;
    const L = lang();
    const name = cleanText(elements.manualName.value, 90);
    if (!name) {
      toast(t('write_food_first', L), 'error');
      return;
    }
    addingManual = true;
    const addBtn = $('#addItemBtn');
    if (addBtn) addBtn.disabled = true;
    try {
      const grams = clamp(Math.round(num(elements.manualGrams.value) || 100), 1, 2000);
      const item = blankItem({ name, searchQuery: name, grams, lang: L });
      draft.items.push(item);
      elements.manualName.value = '';
      renderReview();
      await lookupItem(draft.items.length - 1);
    } finally {
      addingManual = false;
      if (addBtn) addBtn.disabled = false;
    }
  }

  async function saveDraft() {
    if (!draft || busy) return;
    const L = lang();
    if (!draft.items.length) {
      toast(t('need_one_food', L), 'error');
      return;
    }
    const button = $('#saveMealBtn');
    button.disabled = true;
    try {
      const now = new Date();
      const items = draft.items.map((item) => {
        const { _base, ...cleanItem } = item;
        void _base;
        return {
          ...cleanItem,
          grams: clamp(Math.round(num(cleanItem.grams)) || 1, 1, 2000),
        };
      });
      const imageId = draft.blob ? uid('img') : null;
      const meal = {
        id: uid('meal'),
        date: localDateKey(now),
        createdAt: now.toISOString(),
        name: cleanText(elements.reviewName.value, 90) || draft.name || t('meal_type_lunch', L),
        mealType: validMealType(elements.reviewType.value || draft.mealType),
        confidence: draft.confidence,
        summary: draft.summary,
        note: draft.note,
        items,
        totals: computeTotals(items),
        imageId,
        source: draft.source,
      };
      await saveMeal(meal, draft.blob, draft.previewUrl);
      resetScanner();
      navigate('home');
      toast(t('saved_meal_toast', L));
    } catch (error) {
      console.error('[nutriscan] save failed', error);
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  }

  function discardDraft() {
    if (!draft) return;
    const L = lang();
    if (!window.confirm(t('discard_confirm', L))) return;
    resetScanner();
    toast(t('discarded_toast', L));
  }

  $('#cameraBtn').addEventListener('click', () => elements.cameraInput.click());
  $('#galleryBtn').addEventListener('click', () => elements.galleryInput.click());
  $('#replaceBtn').addEventListener('click', () => elements.galleryInput.click());
  $('#removeBtn').addEventListener('click', clearPhoto);
  elements.cameraInput.addEventListener('change', (event) => handleFile(event.target.files?.[0]));
  elements.galleryInput.addEventListener('change', (event) => handleFile(event.target.files?.[0]));

  elements.preview.addEventListener('error', () => {
    if (scan) setStatus(t('photo_ready', lang()), '');
  });

  elements.noteToggle.addEventListener('click', () => {
    const expanded = elements.noteToggle.getAttribute('aria-expanded') === 'true';
    elements.noteToggle.setAttribute('aria-expanded', String(!expanded));
    elements.noteField.hidden = expanded;
    if (!expanded) elements.note.focus();
  });

  for (const eventName of ['dragenter', 'dragover']) {
    elements.dropzone.addEventListener(eventName, (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
  }
  for (const eventName of ['dragleave', 'drop']) {
    elements.dropzone.addEventListener(eventName, (event) => event.preventDefault());
  }
  elements.dropzone.addEventListener('drop', (event) => {
    handleFile(event.dataTransfer?.files?.[0]);
  });

  elements.analyze.addEventListener('click', analyze);
  $('#saveMealBtn').addEventListener('click', saveDraft);
  $('#discardDraftBtn').addEventListener('click', discardDraft);
  elements.manualForm.addEventListener('submit', addManualItem);

  elements.reviewName.addEventListener('input', (event) => {
    if (draft) draft.name = String(event.target.value).slice(0, 90);
  });
  elements.reviewType.addEventListener('change', (event) => {
    if (draft) draft.mealType = validMealType(event.target.value);
  });

  elements.items.addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove]');
    if (remove && draft) {
      draft.items.splice(Number(remove.dataset.remove), 1);
      renderReview();
      return;
    }
    const lookup = event.target.closest('[data-lookup]');
    if (lookup) lookupItem(Number(lookup.dataset.lookup), lookup);
  });

  const extras = $('#extraChips');
  if (extras) {
    extras.addEventListener('click', (event) => {
      const button = event.target.closest('[data-extra]');
      if (!button || !draft) return;
      addExtra(button.dataset.extra);
    });
  }

  const portionBar = $('#reviewPortionBar');
  if (portionBar) {
    portionBar.addEventListener('click', (event) => {
      const button = event.target.closest('[data-portion]');
      if (!button || !draft) return;
      applyPortionMultiplier(Number(button.dataset.portion));
    });
  }

  function addExtra(type) {
    if (!draft) return;
    const L = lang();
    const presets = {
      oil: { name: t('extra_oil_name', L), grams: 10, calories: 90, protein: 0, carbs: 0, fat: 10, sugars: 0 },
      bread: { name: t('extra_bread_name', L), grams: 30, calories: 75, protein: 2, carbs: 14, fat: 0.5, sugars: 1 },
      coffee: { name: t('extra_coffee_name', L), grams: 60, calories: 2, protein: 0.1, carbs: 0, fat: 0, sugars: 0 },
      water: { name: t('extra_water_name', L), grams: 250, calories: 0, protein: 0, carbs: 0, fat: 0, sugars: 0 },
      zero: { name: t('extra_zero_name', L), grams: 330, calories: 0, protein: 0, carbs: 0, fat: 0, sugars: 0 },
      juice: { name: t('extra_juice_name', L), grams: 200, calories: 90, protein: 1, carbs: 22, fat: 0, sugars: 20 },
    };
    const preset = presets[type];
    if (!preset) return;
    draft.items.push({
      name: preset.name,
      searchQuery: preset.name,
      grams: preset.grams,
      nutritionBasisGrams: preset.grams,
      calories: preset.calories,
      protein: preset.protein,
      carbs: preset.carbs,
      fat: preset.fat,
      sugars: preset.sugars,
      fiber: null,
      sodium: null,
      satFat: null,
      salt: null,
      potassium: null,
      calcium: null,
      iron: null,
      magnesium: null,
      zinc: null,
      cholesterol: null,
      omega3: null,
      vitaminC: null,
      vitaminD: null,
      b12: null,
      folate: null,
      uncertainty: 'low',
      nutritionStatus: 'matched',
      nutritionNote: '',
      referenceId: null,
      referenceLabel: '',
    });
    const last = draft.items[draft.items.length - 1];
    last._base = capturePortionBaseline(last);
    draft.portionMultiplier = 1;
    renderPortionButtons(1);
    renderReview();
  }

  elements.items.addEventListener('change', (event) => {
    const gramsInput = event.target.closest('[data-grams]');
    if (!gramsInput || !draft) return;
    const index = Number(gramsInput.dataset.grams);
    const item = draft.items[index];
    if (!item) return;
    scaleNutrition(item, gramsInput.value);
    for (const entry of draft.items) entry._base = capturePortionBaseline(entry);
    draft.portionMultiplier = 1;
    renderPortionButtons(1);
    renderReview();
  });

  elements.items.addEventListener('input', (event) => {
    if (!draft) return;
    const nameInput = event.target.closest('[data-name]');
    if (nameInput) {
      const item = draft.items[Number(nameInput.dataset.name)];
      if (item) item.name = String(nameInput.value).slice(0, 90);
      return;
    }
    const queryInput = event.target.closest('[data-query]');
    if (queryInput) {
      const item = draft.items[Number(queryInput.dataset.query)];
      if (item) item.searchQuery = String(queryInput.value).slice(0, 110);
    }
  });

  return {
    reset: resetScanner,
    isBusy: () => busy,
    refreshLanguage: () => {
      setAnalyzing(busy);
      if (draft && !elements.review.hidden) {
        fillReviewFields();
        renderReview();
      }
    },
    getDraft: () => {
      if (!draft) return null;
      const clone = JSON.parse(JSON.stringify(draft));
      clone.items = (clone.items || []).map(({ _base, ...rest }) => rest);
      return clone;
    },
  };
}
