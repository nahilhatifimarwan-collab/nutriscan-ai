/**
 * Pure HTML templates. All user-controlled strings go through esc().
 */

import {
  esc, fmt, num, computeTotals, confidenceLabel, confidenceClass,
  formatLongDate, formatTime, MEAL_TYPES, validMealType,
} from './core.js';
import { t, tCount, localizeMealType, getSavedLang } from './i18n.js';

export function icon(name, className = 'ico') {
  return `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

export function emptyState(iconName, title, text) {
  return `<div class="empty-state">${icon(iconName)}<strong>${esc(title)}</strong><p>${esc(text)}</p></div>`;
}

export function macroRowHtml({ name, className, value, goal }) {
  const ratio = goal > 0 ? Math.min(1, Math.max(0, num(value) / goal)) : 0;
  const over = goal > 0 && num(value) > goal;
  return `<div class="macro-row">
    <span class="macro-name">${esc(name)}</span>
    <div class="macro-bar ${className}"><span style="transform:scaleX(${ratio.toFixed(4)})"></span></div>
    <span class="macro-value"${over ? ' style="color:var(--amber)"' : ''}>${fmt(value, 0)}/${fmt(goal, 0)}g</span>
  </div>`;
}

function itemNutrient(item, key, unit = '', digits = 1) {
  if (item?.[key] === null || item?.[key] === undefined) return '—';
  return `${fmt(item[key], digits)}${unit}`;
}

export function mealRowHtml(meal, imageUrl) {
  const lang = getSavedLang();
  const totals = computeTotals(meal.items);
  const kcal = Array.isArray(totals.unavailable) && totals.unavailable.includes('calories')
    ? '—'
    : fmt(totals.calories, 0);
  const thumb = imageUrl
    ? `<img src="${esc(imageUrl)}" alt="" loading="lazy">`
    : icon('leaf');
  return `<button class="meal-row" type="button" data-meal="${esc(meal.id)}">
    <span class="meal-thumb">${thumb}</span>
    <span class="meal-row-main">
      <strong>${esc(meal.name)}</strong>
      <span>${esc(localizeMealType(validMealType(meal.mealType), lang))} · ${esc(formatTime(meal.createdAt, lang))} · ${esc(tCount('food_one', 'food_many', meal.items.length, lang))}</span>
    </span>
    <span class="meal-row-kcal"><strong>${kcal}</strong><span>kcal</span></span>
  </button>`;
}

const MICRO_ROWS = [
  ['nut_sugars', 'sugars', 'g', 1],
  ['nut_satfat', 'satFat', 'g', 1],
  ['nut_sodium', 'sodium', 'mg', 0],
  ['nut_salt', 'salt', 'g', 1],
  ['nut_chol', 'cholesterol', 'mg', 0],
  ['nut_potassium', 'potassium', 'mg', 0],
  ['nut_calcium', 'calcium', 'mg', 0],
  ['nut_iron', 'iron', 'mg', 1],
  ['nut_vitc', 'vitaminC', 'mg', 1],
  ['nut_vitd', 'vitaminD', 'µg', 1],
  ['nut_omega3', 'omega3', 'g', 2],
  ['nut_folate', 'folate', 'µg', 0],
];

const MACRO_TILES = [
  ['nut_protein', 'protein', 'g', 1],
  ['nut_carbs', 'carbs', 'g', 1],
  ['nut_fat', 'fat', 'g', 1],
  ['nut_fiber', 'fiber', 'g', 1],
];

function nutrientValue(totals, key, unit = '', digits = 1) {
  const missing = Array.isArray(totals.unavailable) && totals.unavailable.includes(key);
  if (missing) return '—';
  return `${fmt(totals[key], digits)}${unit}`;
}

export function totalsBlockHtml(totals, { items = 0, matched = 0 } = {}) {
  const lang = getSavedLang();
  return `<div class="totals-hero">
    <div>
      <p class="totals-kcal">${nutrientValue(totals, 'calories', '', 0)}<small>kcal</small></p>
      <p class="muted small">${esc(t('est_total', lang))}</p>
    </div>
    <div class="totals-sub">${esc(tCount('food_one', 'food_many', items, lang))}<br>${esc(tCount('verified_one', 'verified_many', matched, lang))}</div>
  </div>
  <div class="macro-tiles">
    ${MACRO_TILES.map(([labelKey, key, unit, digits], index) => `<div class="macro-tile${index === 0 ? ' highlight' : ''}">
      <span>${esc(t(labelKey, lang))}</span><strong>${nutrientValue(totals, key, unit, digits)}</strong>
    </div>`).join('')}
  </div>
  <div class="micro-grid">
    ${MICRO_ROWS.map(([labelKey, key, unit, digits]) => `<div>
      <span>${esc(t(labelKey, lang))}</span><strong>${nutrientValue(totals, key, ` ${unit}`, digits)}</strong>
    </div>`).join('')}
  </div>
  ${Array.isArray(totals.unavailable) && totals.unavailable.length
    ? `<p class="fineprint">${esc(t('unavailable_dash_note', lang))}</p>` : ''}`;
}

function truncate(value, max) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function itemStatus(item, lang) {
  if (item.nutritionStatus === 'matched') {
    const refLabel = item.referenceLabel;
    const reference = refLabel ? ` · ${truncate(refLabel, 52)}` : '';
    return { text: `${t('engine_label', lang)}${reference}`, warn: false };
  }
  if (item.nutritionStatus === 'pending') {
    return { text: t('searching_nutrition', lang), warn: false };
  }
  return {
    text: item.nutritionNote || t('no_nutrition_item', lang),
    warn: true,
  };
}

export function reviewItemHtml(item, index) {
  const lang = getSavedLang();
  const status = itemStatus(item, lang);
  const uncertaintyText = item.uncertainty === 'low'
    ? t('qty_clear', lang)
    : item.uncertainty === 'high'
      ? t('qty_uncertain', lang)
      : t('qty_approx', lang);
  return `<article class="item-card${item.nutritionStatus === 'unavailable' ? ' unavailable' : ''}" data-item="${index}">
    <div class="item-top">
      <span class="item-index">${index + 1}</span>
      <input class="field" type="text" data-name="${index}" value="${esc(item.name)}" maxlength="90" autocomplete="off" aria-label="${esc(t('lookup_placeholder', lang))} ${index + 1}">
      <button class="icon-btn item-remove" type="button" data-remove="${index}" aria-label="${esc(t('remove_btn', lang))} ${esc(item.name)}">${icon('close')}</button>
    </div>
    <div class="item-controls">
      <label class="grams-field">
        <input type="number" inputmode="decimal" min="1" max="2000" step="1" data-grams="${index}" value="${Math.round(num(item.grams)) || 100}" aria-label="${esc(item.name)} (g)">
        <span>g</span>
      </label>
      <span class="item-kcal"><strong>${itemNutrient(item, 'calories', '', 0)}</strong> kcal</span>
      <span class="badge ${item.uncertainty === 'low' ? '' : 'badge-soft'}">${esc(uncertaintyText)}</span>
    </div>
    <p class="item-status${status.warn ? ' warn' : ''}">${esc(status.text)}</p>
    <details class="item-details">
      <summary>${esc(t('details_lookup', lang))}</summary>
      <div class="item-details-body">
        <div class="item-macros">
          <div><span>${esc(t('nut_short_p', lang))}</span><strong>${itemNutrient(item, 'protein', 'g')}</strong></div>
          <div><span>${esc(t('nut_short_c', lang))}</span><strong>${itemNutrient(item, 'carbs', 'g')}</strong></div>
          <div><span>${esc(t('nut_short_f', lang))}</span><strong>${itemNutrient(item, 'fat', 'g')}</strong></div>
          <div><span>${esc(t('nut_short_s', lang))}</span><strong>${itemNutrient(item, 'sugars', 'g')}</strong></div>
        </div>
        <div class="lookup-row">
          <input class="field" type="text" data-query="${index}" value="${esc(item.searchQuery || '')}" maxlength="110" autocomplete="off" placeholder="${esc(t('lookup_placeholder', lang))}" aria-label="${esc(t('lookup_placeholder', lang))}">
          <button class="btn btn-secondary btn-sm" type="button" data-lookup="${index}">${esc(t('search_btn', lang))}</button>
        </div>
        <p class="lookup-note">${esc(item.nutritionStatus === 'matched'
    ? t('lookup_note_matched', lang, { g: Math.round(num(item.nutritionBasisGrams) || num(item.grams)) })
    : t('lookup_note_unmatched', lang))}</p>
      </div>
    </details>
  </article>`;
}

export function modalMealViewHtml(meal, imageUrl) {
  const lang = getSavedLang();
  const totals = computeTotals(meal.items);
  const matched = meal.items.filter((item) => item.nutritionStatus === 'matched').length;
  const items = meal.items.map((item) => `<div class="detail-item">
    <div class="detail-item-head">
      <strong>${esc(item.name)}</strong>
      <span>${Math.round(num(item.grams))} g · ${itemNutrient(item, 'calories', ' kcal', 0)}</span>
    </div>
    <p class="detail-item-nutrients">${esc(t('nut_short_p', lang))} ${itemNutrient(item, 'protein', ' g')} · ${esc(t('nut_short_c', lang))} ${itemNutrient(item, 'carbs', ' g')} · ${esc(t('nut_short_f', lang))} ${itemNutrient(item, 'fat', ' g')}${item.nutritionStatus === 'matched' ? '' : ` · ${esc(t('weight_no_data', lang))}`}</p>
  </div>`).join('');

  return `${imageUrl ? `<div class="modal-hero"><img src="${esc(imageUrl)}" alt="${esc(meal.name)}"></div>` : ''}
    <h2 class="modal-title" id="modalTitle">${esc(meal.name)}</h2>
    <p class="modal-meta">${esc(localizeMealType(validMealType(meal.mealType), lang))} · ${esc(formatLongDate(meal.date, lang))} · ${esc(formatTime(meal.createdAt, lang))}</p>
    <div style="margin-top:10px"><span class="badge ${confidenceClass(meal.confidence)}">${esc(confidenceLabel(meal.confidence, lang))}</span></div>
    ${meal.summary ? `<p class="muted small" style="margin-top:12px">${esc(meal.summary)}</p>` : ''}
    <div class="modal-section">
      <h3>${esc(t('modal_summary_title', lang))}</h3>
      ${totalsBlockHtml(totals, { items: meal.items.length, matched })}
    </div>
    <div class="modal-section">
      <h3>${esc(t('modal_foods_title', lang))}</h3>
      ${items}
    </div>
    ${meal.note ? `<div class="modal-section"><h3>${esc(t('modal_context_title', lang))}</h3><p class="muted small">${esc(meal.note)}</p></div>` : ''}
    <p class="fineprint">${esc(t('modal_disclaimer', lang))}</p>
    <div class="modal-actions">
      <button class="btn btn-secondary" type="button" data-edit-meal="${esc(meal.id)}">${icon('edit')} ${esc(t('edit_btn', lang))}</button>
      <button class="btn btn-quiet danger-text" type="button" data-delete-meal="${esc(meal.id)}">${icon('trash')} ${esc(t('delete_btn', lang))}</button>
    </div>`;
}

export function modalMealEditHtml(meal) {
  const lang = getSavedLang();
  const rows = meal.items.map((item, index) => `<div class="edit-item-row" data-index="${index}">
    <input class="edit-name" type="text" data-edit-name="${index}" value="${esc(item.name)}" maxlength="90" aria-label="${esc(t('lookup_placeholder', lang))} ${index + 1}">
    <input type="number" inputmode="decimal" min="1" max="2000" step="1" data-edit-grams="${index}" value="${Math.round(num(item.grams)) || 100}" aria-label="${esc(item.name)} (g)">
    <button class="icon-btn item-remove" type="button" data-edit-remove="${index}" aria-label="${esc(t('remove_btn', lang))} ${esc(item.name)}">${icon('close')}</button>
  </div>`).join('');

  return `<h2 class="modal-title" id="modalTitle">${esc(t('edit_meal_title', lang))}</h2>
    <p class="modal-meta">${esc(formatLongDate(meal.date, lang))} · ${esc(formatTime(meal.createdAt, lang))}</p>
    <div class="modal-section modal-edit-fields">
      <div>
        <label class="field-label" for="editMealName">${esc(t('meal_name_label', lang))}</label>
        <input class="field" id="editMealName" type="text" maxlength="90" value="${esc(meal.name)}" autocomplete="off">
      </div>
      <div>
        <label class="field-label" for="editMealType">${esc(t('meal_type_label', lang))}</label>
        <select class="field" id="editMealType">
          ${MEAL_TYPES.map((type) => `<option value="${esc(type)}"${type === validMealType(meal.mealType) ? ' selected' : ''}>${esc(localizeMealType(type, lang))}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="modal-section">
      <h3>${esc(t('foods_grams_title', lang))}</h3>
      <div id="editItems">${rows}</div>
      <p class="fineprint">${esc(t('edit_recalc_note', lang))}</p>
    </div>
    <div class="modal-actions">
      <button class="btn btn-secondary" type="button" id="editCancelBtn">${esc(t('cancel_btn', lang))}</button>
      <button class="btn btn-primary" type="button" id="editSaveBtn">${icon('check')} ${esc(t('save_changes_btn', lang))}</button>
    </div>
    <div style="text-align:center;margin-top:12px">
      <button class="text-btn danger-text" type="button" data-delete-meal="${esc(meal.id)}">${esc(t('delete_this_meal', lang))}</button>
    </div>`;
}

export function rangeSummaryHtml({ calories, meals, days }) {
  const lang = getSavedLang();
  return `<div class="stat"><strong>${fmt(calories, 0)}</strong><span>${esc(t('kcal_total', lang))}</span></div>
    <div class="stat"><strong>${meals}</strong><span>${esc(t(meals === 1 ? 'meal_one' : 'meal_many', lang))}</span></div>
    <div class="stat"><strong>${fmt(days, 0)}</strong><span>${esc(t('avg_day', lang))}</span></div>`;
}
