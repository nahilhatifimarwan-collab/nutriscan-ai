/* NutriScan AI — build guard + service worker controller.
 * Runs before the app modules so a new deployment can invalidate old
 * service workers and caches without asking the user to clear anything.
 */
(function boot() {
  'use strict';

  var BUILD = '7.9.5';
  var BUILD_KEY = 'nutriscan_build';
  var RESET_GUARD = 'nutriscan_reset_guard';
  var reloading = false;

  // Apply saved language, RTL direction & Liquid Glass toggle immediately before first paint.
  try {
    var root = document.documentElement;
    var savedLang = (localStorage.getItem('nutriscan_language') || '').toLowerCase();
    if (['es', 'en', 'fr', 'pt', 'ar'].indexOf(savedLang) !== -1) {
      root.lang = savedLang;
      root.dir = savedLang === 'ar' ? 'rtl' : 'ltr';
    }
    var savedGlass = (localStorage.getItem('nutriscan_liquid_glass') || '').toLowerCase();
    root.dataset.liquidGlass = (savedGlass === 'off' || savedGlass === '0' || savedGlass === 'false') ? 'off' : 'on';
  } catch (e) { /* private mode */ }

  function safeGet(storage, key) {
    try { return storage.getItem(key); } catch (error) { return null; }
  }

  function safeSet(storage, key, value) {
    try { storage.setItem(key, value); } catch (error) { /* private mode */ }
  }

  function registrations() {
    if (!('serviceWorker' in navigator)) return Promise.resolve([]);
    return navigator.serviceWorker.getRegistrations().catch(function () { return []; });
  }

  function clearAllCaches() {
    if (!('caches' in window)) return Promise.resolve();
    return caches.keys()
      .then(function (keys) {
        return Promise.all(keys.map(function (key) {
          return caches.delete(key).catch(function () { return false; });
        }));
      })
      .catch(function () { return []; });
  }

  function unregisterAll() {
    return registrations().then(function (list) {
      return Promise.all(list.map(function (registration) {
        return registration.unregister().catch(function () { return false; });
      }));
    });
  }

  /**
   * Removes every service worker and cache for this origin, then reloads
   * with a cache-busting marker. IndexedDB (meals, photos, settings) is
   * never touched.
   */
  function hardReset(options) {
    var config = options || {};
    if (reloading && !config.force) return Promise.resolve(false);
    reloading = true;

    var target = config.targetBuild || BUILD;
    safeSet(sessionStorage, RESET_GUARD, String(Date.now()));

    return Promise.all([unregisterAll(), clearAllCaches()])
      .catch(function () { /* continue anyway */ })
      .then(function () {
        safeSet(localStorage, BUILD_KEY, target);
        try {
          var url = new URL(window.location.href);
          url.searchParams.set('_v', target);
          window.location.replace(url.toString());
        } catch (error) {
          window.location.reload();
        }
        return true;
      });
  }

  function checkForUpdate() {
    return fetch('/version.json?_=' + Date.now(), { cache: 'no-store' })
      .then(function (response) { return response.ok ? response.json() : null; })
      .then(function (payload) {
        var remoteBuild = payload && payload.build ? String(payload.build) : '';
        if (remoteBuild && remoteBuild !== BUILD) {
          hardReset({ force: true, targetBuild: remoteBuild });
          return true;
        }
        return false;
      })
      .catch(function () { return false; });
  }

  function registerWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (!window.isSecureContext && location.hostname !== 'localhost') return;

    navigator.serviceWorker
      .register('/sw.js?v=' + BUILD, { updateViaCache: 'none' })
      .then(function (registration) {
        registration.update().catch(function () {});

        function activateWaiting() {
          if (registration.waiting) {
            registration.waiting.postMessage({ action: 'skipWaiting' });
          }
        }

        if (registration.waiting) activateWaiting();

        registration.addEventListener('updatefound', function () {
          var installing = registration.installing;
          if (!installing) return;
          installing.addEventListener('statechange', function () {
            if (installing.state !== 'installed') return;
            if (!navigator.serviceWorker.controller) return;
            // A previous version is controlling the page: activate the new
            // worker immediately and let controllerchange reload the app.
            activateWaiting();
          });
        });

        navigator.serviceWorker.addEventListener('controllerchange', function () {
          if (reloading) return;
          reloading = true;
          window.location.reload();
        });

        setInterval(function () {
          registration.update().catch(function () {});
        }, 60 * 1000);

        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible') {
            registration.update().catch(function () {});
          }
        });
      })
      .catch(function (error) {
        console.warn('[nutriscan] service worker registration failed', error);
      });
  }

  window.NutriScanBoot = {
    build: BUILD,
    hardReset: hardReset,
    checkForUpdate: checkForUpdate,
  };

  function isStorageWritable(storage) {
    try {
      var probe = '__ns_probe__';
      storage.setItem(probe, '1');
      var ok = storage.getItem(probe) === '1';
      storage.removeItem(probe);
      return ok;
    } catch (e) {
      return false;
    }
  }

  // One reset per build. The `_v` marker avoids a reload loop when storage
  // is unavailable (private mode, blocked cookies, etc.).
  var canPersist = isStorageWritable(localStorage);
  var storedBuild = safeGet(localStorage, BUILD_KEY);
  var params = new URLSearchParams(location.search);
  var alreadyReset = params.get('_v') === BUILD;
  var guardedAt = Number(safeGet(sessionStorage, RESET_GUARD) || 0);
  var recentlyReset = Date.now() - guardedAt < 20 * 1000;

  if (canPersist && storedBuild !== BUILD && !alreadyReset && !recentlyReset) {
    hardReset({ force: true });
    return;
  }

  if (document.readyState === 'complete') registerWorker();
  else window.addEventListener('load', registerWorker, { once: true });

  // Detect a new deployment even if the service worker check is slow.
  window.setTimeout(checkForUpdate, 5000);
  window.setInterval(checkForUpdate, 5 * 60 * 1000);
})();
