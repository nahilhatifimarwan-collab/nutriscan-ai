/* NutriScan AI — offline shell. API calls are never cached.
 * Every deployment bumps VERSION; old caches are deleted on activate.
 */
const VERSION = 'v7.6.4';
const CACHE_NAME = `nutriscan-${VERSION}`;
const CORE = [
  './',
  './index.html',
  './version.json',
  './manifest.webmanifest',
  './assets/boot.js',
  './assets/app.css',
  './assets/app.js',
  './assets/apple-fluid.js',
  './assets/liquid-glass.js',
  './assets/onboarding.js',
  './assets/core.js',
  './assets/db.js',
  './assets/render.js',
  './assets/scanner.js',
  './assets/settings.js',
  './assets/i18n.js',
  './icons/icon-180.png?v=7.6.4',
  './icons/icon-192.png?v=7.6.4',
  './icons/icon-512.png?v=7.6.4',
  './icons/maskable-512.png?v=7.6.4',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(
        CORE.map(async (url) => {
          // Bypass the HTTP cache so a new deployment never seeds the cache
          // with stale HTML/CSS/JS from the CDN.
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response.ok) await cache.put(url, response);
          } catch {
            // Offline install is not fatal; the runtime cache will fill in later.
          }
        }),
      ))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const action = typeof event.data === 'string' ? event.data : event.data?.action;
  if (action === 'SKIP_WAITING' || action === 'skipWaiting') {
    self.skipWaiting();
    return;
  }
  if (action === 'clearCaches' || action === 'CLEAR_CACHES') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))));
  }
});

function cachePut(request, response) {
  if (!response || !response.ok) return response;
  const copy = response.clone();
  caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
  return response;
}

function offlineResponse() {
  return new Response('Offline — cached shell unavailable.', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.netlify/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .then((response) => {
          // A dead local server or a captive portal can answer with 5xx while
          // fetch itself "succeeds". Treat that as offline too.
          if (!response.ok) throw new Error(`navigation ${response.status}`);
          return cachePut(request, response);
        })
        .catch(async () => (
          (await caches.match(request))
          || (await caches.match('./index.html'))
          || (await caches.match('./'))
          || offlineResponse()
        )),
    );
    return;
  }

  // Network-first for CSS/JS so updates are applied immediately while offline
  // still works through the cache fallback.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      fetch(request, { cache: 'no-store' })
        .then((response) => cachePut(request, response))
        .catch(async () => (
          (await caches.match(request))
          || (await caches.match(request, { ignoreSearch: true }))
          || offlineResponse()
        )),
    );
    return;
  }

  // Icons and other static files: cached copy first, refresh in background.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => cachePut(request, response))
        .catch(() => cached);
      return cached || network;
    }),
  );
});
