/**
 * Local-first storage for NutriScan AI.
 * Primary store is IndexedDB; lightweight critical settings & recent meals are
 * mirrored in localStorage so browser restarts/evictions never wipe user state
 * or replay onboarding unexpectedly.
 */

const DB_NAME = 'nutriscan';
const DB_VERSION = 2;
const ACTIVE_PROFILE_KEY = 'nutriscan_active_profile';
const MIRROR_KEY = 'nutriscan_state_mirror_v1';

let activeProfileId = null;
let persistRequested = false;

const SAFE_PROFILE_ID = /^[A-Za-z0-9_-]{1,48}$/;

export function setActiveProfile(id) {
  const clean = SAFE_PROFILE_ID.test(String(id || '')) ? String(id) : 'default';
  activeProfileId = clean;
  try { localStorage.setItem(ACTIVE_PROFILE_KEY, activeProfileId); } catch { /* private mode */ }
}

export function getActiveProfileId() {
  if (activeProfileId) return activeProfileId;
  try {
    const saved = localStorage.getItem(ACTIVE_PROFILE_KEY);
    if (saved && SAFE_PROFILE_ID.test(saved)) { activeProfileId = saved; return saved; }
  } catch { /* ignore */ }
  activeProfileId = 'default';
  return activeProfileId;
}

export const DEFAULT_GOALS = Object.freeze({
  calories: 2000,
  protein: 110,
  carbs: 230,
  fat: 70,
});

export function readMirrorSnapshot() {
  try {
    const raw = localStorage.getItem(MIRROR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function compactMealForMirror(meal) {
  if (!meal || !meal.id) return null;
  return {
    id: meal.id,
    profileId: meal.profileId || 'default',
    date: meal.date,
    createdAt: meal.createdAt,
    name: meal.name,
    mealType: meal.mealType,
    confidence: meal.confidence,
    summary: String(meal.summary || '').slice(0, 180),
    items: Array.isArray(meal.items) ? meal.items.slice(0, 8).map((it) => ({
      name: it.name,
      grams: it.grams,
      calories: it.calories,
      protein: it.protein,
      carbs: it.carbs,
      fat: it.fat,
      nutritionStatus: it.nutritionStatus,
    })) : [],
    totals: meal.totals || null,
    imageId: null,
  };
}

function syncChatLocalKey(key, value) {
  const match = String(key || '').match(/^profile:([A-Za-z0-9_-]{1,48}):chatConversations$/);
  if (!match) return false;
  try {
    localStorage.setItem(`nutriscan_chat_${match[1]}`, JSON.stringify(Array.isArray(value) ? value : []));
  } catch { /* quota/private mode */ }
  return true;
}

function writeMirrorResilient(cur) {
  const limits = [50, 20, 5, 0];
  for (const limit of limits) {
    const attempt = {
      ...cur,
      meals: (cur.meals || []).slice(0, limit).map(compactMealForMirror).filter(Boolean),
    };
    try {
      localStorage.setItem(MIRROR_KEY, JSON.stringify(attempt));
      return true;
    } catch { /* retry with smaller payload */ }
  }
  // Last-resort: strip bulky AI plans so profiles, onboarding_done, bio and goals always survive
  const trimmedMeta = {};
  for (const [k, v] of Object.entries(cur.meta || {})) {
    if (!k.endsWith(':nutriscan_plan') && !k.endsWith(':nutriscan_routine')) trimmedMeta[k] = v;
  }
  try {
    localStorage.setItem(MIRROR_KEY, JSON.stringify({
      meta: trimmedMeta,
      profiles: cur.profiles || [],
      meals: [],
      updatedAt: cur.updatedAt || Date.now(),
    }));
    return true;
  } catch {
    return false;
  }
}

export function updateMirrorSnapshot(mutator) {
  try {
    const cur = readMirrorSnapshot() || { meta: {}, profiles: [], meals: [] };
    if (!cur.meta || typeof cur.meta !== 'object') cur.meta = {};
    if (!Array.isArray(cur.profiles)) cur.profiles = [];
    if (!Array.isArray(cur.meals)) cur.meals = [];
    mutator(cur);
    for (const k of Object.keys(cur.meta)) {
      if (k.endsWith(':chatConversations')) delete cur.meta[k];
    }
    cur.meals = cur.meals.slice(0, 50).map(compactMealForMirror).filter(Boolean);
    cur.updatedAt = Date.now();
    writeMirrorResilient(cur);
  } catch { /* quota/private mode */ }
}

export function hydrateFromMirrorSnapshot() {
  const mirror = readMirrorSnapshot() || { meta: {}, profiles: [], meals: [] };
  const active = getActiveProfileId();
  const profiles = Array.isArray(mirror.profiles) ? mirror.profiles : [];
  const meals = sortMealsLocal((Array.isArray(mirror.meals) ? mirror.meals : []).filter(
    (m) => m && (m.profileId || 'default') === active,
  ));
  const meta = (mirror.meta && typeof mirror.meta === 'object') ? mirror.meta : {};
  return { profiles, activeProfileId: active, meals, meta };
}

export function clearMirrorSnapshot() {
  try { localStorage.removeItem(MIRROR_KEY); } catch { /* ignore */ }
}

export async function requestPersistentStorage() {
  if (persistRequested) return;
  persistRequested = true;
  try {
    if (navigator.storage?.persisted && !(await navigator.storage.persisted())) {
      await navigator.storage.persist?.();
    }
  } catch { /* ignore */ }
}

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  requestPersistentStorage().catch(() => {});
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB no está disponible en este navegador.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('meals')) {
        const meals = db.createObjectStore('meals', { keyPath: 'id' });
        meals.createIndex('date', 'date', { unique: false });
        meals.createIndex('profileId', 'profileId', { unique: false });
      } else {
        const meals = request.transaction.objectStore('meals');
        if (!meals.indexNames.contains('profileId')) {
          meals.createIndex('profileId', 'profileId', { unique: false });
        }
      }
      if (!db.objectStoreNames.contains('images')) {
        db.createObjectStore('images', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('profiles')) {
        db.createObjectStore('profiles', { keyPath: 'id' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        try { db.close(); } catch { /* noop */ }
        dbPromise = null;
      };
      db.onclose = () => { dbPromise = null; };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('No se pudo abrir la base de datos.'));
    };
    request.onblocked = () => {
      dbPromise = null;
      reject(new Error('La base de datos está bloqueada por otra pestaña.'));
    };
  });
  return dbPromise;
}

async function readRequest(storeName, buildRequest) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    let request;
    try {
      request = buildRequest(tx.objectStore(storeName));
    } catch (error) {
      reject(error);
      return;
    }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function writeTransaction(storeNames, populate) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    const tx = db.transaction(names, 'readwrite');
    try {
      populate(tx);
    } catch (error) {
      try { tx.abort(); } catch { /* noop */ }
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('No se pudo guardar en la base de datos.'));
    tx.onabort = () => reject(tx.error || new Error('La operación de guardado se canceló.'));
  });
}

function sortMealsLocal(list) {
  return list.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });
}

export async function getAllMeals() {
  let meals = [];
  try {
    meals = await readRequest('meals', (store) => store.getAll());
  } catch {
    meals = [];
  }
  const active = getActiveProfileId();
  let filtered = (meals || []).filter((meal) => (meal.profileId || 'default') === active);
  if (!filtered.length) {
    const mirror = readMirrorSnapshot();
    const mirrorForActive = Array.isArray(mirror?.meals)
      ? mirror.meals.filter((meal) => meal?.id && (meal.profileId || 'default') === active)
      : [];
    if (mirrorForActive.length) {
      filtered = mirrorForActive;
      // Re-hydrate IndexedDB quietly if mirror survived an eviction
      try {
        await writeTransaction('meals', (tx) => {
          for (const m of mirrorForActive) {
            if (m?.id) tx.objectStore('meals').put(m);
          }
        });
      } catch { /* ignore */ }
    }
  }
  return sortMealsLocal(filtered);
}

export async function getImage(id) {
  if (!id) return null;
  try {
    const record = await readRequest('images', (store) => store.get(id));
    return record || null;
  } catch {
    return null;
  }
}

export async function saveMealWithImage(meal, imageRecord) {
  if (!meal.profileId) meal.profileId = getActiveProfileId();
  // Synchronous localStorage mirror first so closing the window immediately never loses the meal
  updateMirrorSnapshot((cur) => {
    cur.meals = sortMealsLocal([meal, ...cur.meals.filter((m) => m?.id !== meal.id)]).slice(0, 120);
  });
  return writeTransaction(['meals', 'images'], (tx) => {
    if (imageRecord) tx.objectStore('images').put(imageRecord);
    tx.objectStore('meals').put(meal);
  });
}

export async function updateMeal(meal) {
  if (!meal.profileId) meal.profileId = getActiveProfileId();
  updateMirrorSnapshot((cur) => {
    cur.meals = sortMealsLocal([meal, ...cur.meals.filter((m) => m?.id !== meal.id)]).slice(0, 120);
  });
  return writeTransaction('meals', (tx) => {
    tx.objectStore('meals').put(meal);
  });
}

export async function deleteMealCascade(id, imageId) {
  updateMirrorSnapshot((cur) => {
    cur.meals = cur.meals.filter((m) => m?.id !== id);
  });
  return writeTransaction(['meals', 'images'], (tx) => {
    tx.objectStore('meals').delete(id);
    if (imageId) tx.objectStore('images').delete(imageId);
  });
}

export async function getMeta(key, fallback = null) {
  let record = null;
  try {
    record = await readRequest('meta', (store) => store.get(key));
  } catch {
    record = null;
  }
  if (record && record.value !== undefined) return record.value;
  const mirror = readMirrorSnapshot();
  if (mirror?.meta && Object.prototype.hasOwnProperty.call(mirror.meta, key)) {
    const val = mirror.meta[key];
    try { await writeTransaction('meta', (tx) => tx.objectStore('meta').put({ key, value: val })); } catch { /* ignore */ }
    return val;
  }
  return fallback;
}

export async function setMeta(key, value) {
  if (!syncChatLocalKey(key, value)) {
    updateMirrorSnapshot((cur) => {
      cur.meta[key] = value;
    });
  }
  return writeTransaction('meta', (tx) => {
    tx.objectStore('meta').put({ key, value });
  });
}

export async function getAllMeta() {
  const records = await readRequest('meta', (store) => store.getAll());
  const map = {};
  for (const record of records || []) map[record.key] = record.value;
  return map;
}

export async function clearAllData() {
  clearMirrorSnapshot();
  return writeTransaction(['meals', 'images', 'meta', 'profiles'], (tx) => {
    tx.objectStore('meals').clear();
    tx.objectStore('images').clear();
    tx.objectStore('meta').clear();
    tx.objectStore('profiles').clear();
  });
}

/**
 * Imports normalized records. When `replace` is true, wipes ONLY the target profile's
 * meals, unreferenced images, and profile-scoped meta so other profiles remain intact.
 * @param {{meals: Array, images: Array, meta?: Object}} data
 */
export async function importRecords(data, { replace = false, profileId = null } = {}) {
  const targetId = profileId || getActiveProfileId();
  let removedMealIds = new Set();
  const normalizedMeals = (data.meals || []).map((meal) => ({
    ...meal,
    profileId: meal?.profileId || targetId,
  }));

  if (replace) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['meals', 'images', 'meta'], 'readwrite');
      const mealsStore = tx.objectStore('meals');
      const imagesStore = tx.objectStore('images');
      const metaStore = tx.objectStore('meta');
      const allMealsReq = mealsStore.getAll();
      const allMetaReq = metaStore.getAll();

      allMealsReq.onsuccess = () => {
        const allMeals = allMealsReq.result || [];
        const keepImageIds = new Set();
        const candidateDeleteImages = new Set();
        for (const m of allMeals) {
          if ((m.profileId || 'default') === targetId) {
            removedMealIds.add(m.id);
            mealsStore.delete(m.id);
            if (m.imageId) candidateDeleteImages.add(m.imageId);
          } else if (m.imageId) {
            keepImageIds.add(m.imageId);
          }
        }
        for (const imgId of candidateDeleteImages) {
          if (!keepImageIds.has(imgId)) imagesStore.delete(imgId);
        }
        for (const image of data.images || []) {
          if (image?.id && image?.blob) imagesStore.put(image);
        }
        for (const meal of normalizedMeals) {
          if (meal?.id) mealsStore.put(meal);
        }
      };

      allMetaReq.onsuccess = () => {
        const prefix = `profile:${targetId}:`;
        for (const rec of allMetaReq.result || []) {
          if (rec?.key && (rec.key.startsWith(prefix) || rec.key === 'goals')) {
            metaStore.delete(rec.key);
          }
        }
        for (const [key, value] of Object.entries(data.meta || {})) {
          metaStore.put({ key, value });
        }
      };

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('No se pudo importar en la base de datos.'));
      tx.onabort = () => reject(tx.error || new Error('La operación de importación se canceló.'));
    });
  } else {
    await writeTransaction(['meals', 'images', 'meta'], (tx) => {
      for (const image of data.images || []) {
        if (image?.id && image?.blob) tx.objectStore('images').put(image);
      }
      for (const meal of normalizedMeals) {
        if (meal?.id) tx.objectStore('meals').put(meal);
      }
      for (const [key, value] of Object.entries(data.meta || {})) {
        tx.objectStore('meta').put({ key, value });
      }
    });
  }

  updateMirrorSnapshot((cur) => {
    if (replace) {
      cur.meals = cur.meals.filter((m) => (m?.profileId || 'default') !== targetId && !removedMealIds.has(m?.id));
      const prefix = `profile:${targetId}:`;
      for (const key of Object.keys(cur.meta)) {
        if (key.startsWith(prefix) || key === 'goals') delete cur.meta[key];
      }
    }
    const map = new Map(cur.meals.map((m) => [m.id, m]));
    for (const meal of normalizedMeals) {
      if (meal?.id) map.set(meal.id, meal);
    }
    cur.meals = sortMealsLocal([...map.values()]).slice(0, 50);
    for (const [key, value] of Object.entries(data.meta || {})) {
      cur.meta[key] = value;
    }
  });
  return true;
}

export async function countRecords() {
  const db = await openDb();
  const active = getActiveProfileId();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['meals', 'images'], 'readonly');
    const mealsReq = tx.objectStore('meals').getAll();
    const imagesReq = tx.objectStore('images').getAll();
    tx.oncomplete = () => {
      const meals = (mealsReq.result || []).filter((m) => !m.profileId || m.profileId === active);
      const mealImageIds = new Set(meals.map((m) => m.imageId).filter(Boolean));
      const images = (imagesReq.result || []).filter((img) => mealImageIds.has(img.id));
      resolve({ meals: meals.length, images: images.length });
    };
    tx.onerror = () => reject(tx.error);
  });
}

export async function getProfiles() {
  let list = [];
  try {
    list = await readRequest('profiles', (store) => store.getAll());
  } catch {
    list = [];
  }
  const safeList = Array.isArray(list) ? list : [];
  const mirror = readMirrorSnapshot();
  const mirrorProfiles = Array.isArray(mirror?.profiles) ? mirror.profiles : [];
  if (mirrorProfiles.length) {
    const existingIds = new Set(safeList.map((p) => p?.id).filter(Boolean));
    const missing = mirrorProfiles.filter((p) => p?.id && !existingIds.has(p.id));
    if (missing.length) {
      list = [...safeList, ...missing];
      try {
        await writeTransaction('profiles', (tx) => {
          for (const p of missing) {
            if (p?.id) tx.objectStore('profiles').put(p);
          }
        });
      } catch { /* ignore */ }
      return list;
    }
  }
  return safeList;
}

export async function getProfile(id) {
  const cleanId = String(id || '').trim();
  if (!SAFE_PROFILE_ID.test(cleanId)) return null;
  try {
    const record = await readRequest('profiles', (store) => store.get(cleanId));
    if (record) return record;
  } catch { /* fallback to mirror */ }
  const mirror = readMirrorSnapshot();
  return mirror?.profiles?.find((p) => p?.id === cleanId) || null;
}

export async function saveProfile(profile) {
  if (!profile || !SAFE_PROFILE_ID.test(String(profile.id || ''))) throw new Error('Perfil invalido.');
  updateMirrorSnapshot((cur) => {
    cur.profiles = [profile, ...cur.profiles.filter((p) => p?.id !== profile.id)];
  });
  return writeTransaction('profiles', (tx) => {
    tx.objectStore('profiles').put(profile);
  });
}

export async function deleteProfile(id) {
  if (!id) return false;
  const prefix = `profile:${id}:`;
  updateMirrorSnapshot((cur) => {
    cur.profiles = cur.profiles.filter((p) => p?.id !== id);
    cur.meals = cur.meals.filter((m) => (m?.profileId || 'default') !== id);
    for (const k of Object.keys(cur.meta)) {
      if (k.startsWith(prefix)) delete cur.meta[k];
    }
  });
  try {
    localStorage.removeItem(`nutriscan_chat_${id}`);
    localStorage.removeItem(`nutriscan_shopping_${id}`);
  } catch { /* ignore */ }
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['profiles', 'meals', 'images', 'meta'], 'readwrite');
    tx.objectStore('profiles').delete(id);
    const mealsStore = tx.objectStore('meals');
    const imagesStore = tx.objectStore('images');
    const metaStore = tx.objectStore('meta');
    const mealsReq = mealsStore.getAll();
    const metaReq = metaStore.getAll();
    mealsReq.onsuccess = () => {
      const keepImgs = new Set();
      const candidateImgs = new Set();
      for (const m of mealsReq.result || []) {
        if ((m.profileId || 'default') === id) {
          mealsStore.delete(m.id);
          if (m.imageId) candidateImgs.add(m.imageId);
        } else if (m.imageId) {
          keepImgs.add(m.imageId);
        }
      }
      for (const imgId of candidateImgs) {
        if (!keepImgs.has(imgId)) imagesStore.delete(imgId);
      }
    };
    metaReq.onsuccess = () => {
      for (const rec of metaReq.result || []) {
        if (rec?.key && rec.key.startsWith(prefix)) metaStore.delete(rec.key);
      }
    };
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error || new Error('No se pudo eliminar el perfil.'));
    tx.onabort = () => reject(tx.error || new Error('Operación cancelada.'));
  });
}

export function dataUrlToBlob(dataUrl) {
  const match = String(dataUrl || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) throw new Error('Data URL de imagen no válida.');
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const payload = match[2].replace(/\s+/g, '');
  if (!payload || payload.length > 2_800_000) throw new Error('Imagen demasiado grande.');
  const binary = atob(payload);
  if (binary.length > 2_000_000) throw new Error('Imagen demasiado grande.');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('No se pudo leer la imagen.'));
    reader.readAsDataURL(blob);
  });
}

export function blobToBase64(blob) {
  return blobToDataUrl(blob).then((url) => url.split(',')[1] || '');
}
