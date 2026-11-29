const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 400;

export function normalizeLookupKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createLruCache({ max = DEFAULT_MAX_ENTRIES, ttlMs = DEFAULT_TTL_MS } = {}) {
  const store = new Map();

  return {
    get(rawKey) {
      const key = String(rawKey || '');
      if (!key) return null;
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
      }
      store.delete(key);
      store.set(key, entry);
      return entry.value;
    },

    set(rawKey, value, customTtlMs = ttlMs) {
      const key = String(rawKey || '');
      if (!key) return;
      if (store.has(key)) store.delete(key);
      while (store.size >= max) {
        const oldestKey = store.keys().next().value;
        store.delete(oldestKey);
      }
      store.set(key, { value, expiresAt: Date.now() + customTtlMs });
    },

    clear() {
      store.clear();
    },

    get size() {
      return store.size;
    },
  };
}
