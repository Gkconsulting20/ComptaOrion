// ComptaOrion — service worker PWA (cache 'comptaorion-v1').
// Remplace l'ancien désinstallateur (qui se désenregistrait lui-même) :
// ce script étant différent octet par octet, les navigateurs qui avaient
// l'ancien worker enregistré installent celui-ci au prochain contrôle de
// mise à jour, puis il prend le relais (skipWaiting + claim).
// - Navigations : network-first avec repli cache.
// - Statics même origine : cache-first.
// - /api, /uploads, /lite et autres origines : réseau uniquement, jamais en cache.
const CACHE_NAME = 'comptaorion-v1';
const PRECACHE_URLS = ['/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // API, téléversements et application Lite : réseau uniquement, jamais de cache.
  if (url.pathname.startsWith('/api') || url.pathname.startsWith('/uploads') || url.pathname.startsWith('/lite')) return;
  // Autres origines : réseau uniquement.
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    // Navigations : network-first, repli cache.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          return response;
        })
        .catch(() => caches.match(request).then((cached) => cached || caches.match('/'))),
    );
    return;
  }
  // Statics même origine : cache-first.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    }),
  );
});
