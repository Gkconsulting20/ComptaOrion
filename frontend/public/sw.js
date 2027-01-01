// ComptaOrion — service worker PWA, versionné à chaque build.
// __BUILD_ID__ est remplacé par l'identifiant du build dans dist/sw.js
// (voir buildVersionPlugin dans vite.config.js) : chaque déploiement
// change ce fichier, l'application installée détecte la mise à jour,
// skipWaiting + clients.claim l'activent, l'ancien cache est purgé et
// la page se recharge une fois (voir pwaUpdate.js).
// Vérification forcée des mises à jour (27 déc. 2026) :
// - HTML (navigations), CSS, JS et manifest : network-first, repli cache
//   uniquement si le réseau échoue. HTML/manifest/sw.js sont demandés en
//   'no-store' pour contourner aussi le cache HTTP ; les JS/CSS hashés de
//   /assets/ gardent leur cache HTTP immutable (leur nom change à chaque
//   contenu), mais le cache du service worker n'est jamais servi avant le
//   réseau.
// - Images/icônes même origine : cache-first.
// - /api, /uploads, /lite et autres origines : réseau uniquement, jamais
//   en cache (auth, démo fixe et portail commercial passent par /api).
// - À l'activation : suppression de tous les anciens caches, puis
//   clients.claim() ; skipWaiting dès l'installation.
const BUILD_ID = '__BUILD_ID__';
const CACHE_NAME = 'comptaorion-' + BUILD_ID;
const PRECACHE_URLS = ['/', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.allSettled(
          PRECACHE_URLS.map((url) => cache.add(new Request(url, { cache: 'no-store' }))),
        ),
      )
      .then(() => self.skipWaiting()),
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

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

function isNetworkOnly(url) {
  return (
    url.origin !== self.location.origin ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/uploads' ||
    url.pathname.startsWith('/uploads/') ||
    url.pathname === '/lite' ||
    url.pathname.startsWith('/lite/') ||
    // Contrôle de version de la page : jamais servi depuis un cache.
    url.pathname === '/version.json'
  );
}

function isNetworkFirst(request, url) {
  if (request.mode === 'navigate') return true;
  if (['document', 'script', 'style', 'manifest', 'worker'].includes(request.destination)) return true;
  return /\.(?:html|js|mjs|css|webmanifest)$/.test(url.pathname);
}

function isCacheable(response) {
  if (!response || !response.ok) return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  return !/no-store/i.test(cacheControl);
}

// Un fichier JS/CSS absent ne doit jamais être remplacé par la page HTML
// du repli SPA, ni mis en cache sous son nom : l'import du module échoue
// alors en écran blanc (constaté le 1er janv. 2027). On répond une vraie
// erreur, que la récupération côté page transforme en rechargement unique.
function isHtmlServedForCode(request, url, response) {
  const contentType = response.headers.get('Content-Type') || '';
  if (!/text\/html/i.test(contentType)) return false;
  return (
    request.destination === 'script' ||
    request.destination === 'style' ||
    request.destination === 'worker' ||
    /\.(?:js|mjs|css)$/.test(url.pathname)
  );
}

function putInCache(request, response) {
  if (!isCacheable(response)) return;
  const copy = response.clone();
  caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  if (request.headers.has('range')) return;
  const url = new URL(request.url);
  // API, téléversements, Lite et autres origines : réseau uniquement.
  if (isNetworkOnly(url)) return;

  if (isNetworkFirst(request, url)) {
    // HTML/manifest/sw.js et tout fichier non hashé : 'no-store' pour ne
    // jamais resservir une version périmée depuis le cache HTTP. Les
    // assets Vite hashés (/assets/*) sont immutables : fetch normal, le
    // cache HTTP peut répondre, le cache SW reste un simple repli.
    const bypassHttpCache = !url.pathname.startsWith('/assets/');
    event.respondWith(
      fetch(request, bypassHttpCache ? { cache: 'no-store' } : undefined)
        .then((response) => {
          if (isHtmlServedForCode(request, url, response)) {
            return new Response('Fichier de module périmé ou absent', {
              status: 404,
              headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          }
          putInCache(request, response);
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          if (request.mode === 'navigate') {
            const shell = await caches.match('/');
            if (shell) return shell;
          }
          throw new Error('Réseau indisponible et aucun cache pour ' + url.pathname);
        }),
    );
    return;
  }

  // Autres statics même origine (images, icônes) : cache-first.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        putInCache(request, response);
        return response;
      });
    }),
  );
});
