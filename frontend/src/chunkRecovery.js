// Récupération des fichiers de module périmés (1er janv. 2027).
//
// Les modules sont chargés à la demande (lazy). Après un déploiement, une
// page déjà ouverte peut demander l'ancien fichier hashé d'un onglet pas
// encore visité : le fichier n'existe plus, l'import dynamique échoue et,
// sans filet, React démonte tout l'écran (page blanche, rechargement
// manuel nécessaire — constaté par Cap en test le 1er janv. 2027).
//
// Filet : si l'erreur est un échec de chargement de module, la page se
// recharge une seule fois automatiquement (garde anti-boucle), ce qui
// récupère le nouvel index et les nouveaux fichiers. Si le rechargement
// a déjà eu lieu récemment, on ne boucle pas : l'erreur remonte à la
// barrière d'erreur, qui affiche un message clair avec bouton Recharger.

export const CHUNK_RELOAD_GUARD_MS = 60 * 1000;
const STORAGE_KEY = 'comptaorion-chunk-last-reload';

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /importing a module script failed/i,
  /loading chunk [\w-]+ failed/i,
  /chunkloaderror/i,
  /unable to preload css/i,
  /vite:preloaderror/i,
  // Ancien fichier absent servi en page HTML par le repli SPA :
  // le navigateur refuse le module pour type MIME text/html.
  /mime type.*text\/html/i,
  /expected a javascript.*module script/i,
];

export function isChunkLoadError(error) {
  if (!error) return false;
  const text = `${error.name || ''} ${error.message || error}`;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

// Rechargement DUR (1er janv. 2027, module Comptabilité/Dépenses bloqués
// dans l'application installée de Cap) : un simple location.reload()
// peut ramener la même ancienne page gardée par l'ancien service worker,
// en boucle. On désenregistre les service workers et on purge les
// caches avant de recharger : le navigateur repart du serveur, nouvel
// index et nouveaux fichiers de modules. Le service worker se
// réenregistre au chargement suivant.
export function hardReload(win) {
  const w = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!w) return Promise.resolve(false);
  const tasks = [];
  try {
    const sw = w.navigator?.serviceWorker;
    if (sw?.getRegistrations) {
      tasks.push(sw.getRegistrations().then((regs) =>
        Promise.all(regs.map((r) => r.unregister()))));
    }
  } catch { /* service worker indisponible */ }
  try {
    if (w.caches?.keys) {
      tasks.push(w.caches.keys().then((keys) =>
        Promise.all(keys.map((k) => w.caches.delete(k)))));
    }
  } catch { /* caches indisponibles */ }
  if (!tasks.length) {
    w.location.reload();
    return Promise.resolve(true);
  }
  return Promise.allSettled(tasks).then(() => {
    w.location.reload();
    return true;
  });
}

export function decideChunkReload({ lastReloadAt, now }) {
  if (lastReloadAt && now - lastReloadAt < CHUNK_RELOAD_GUARD_MS) return 'skip-loop-guard';
  return 'reload';
}

// Retourne true si un rechargement automatique a été déclenché.
export function recoverFromChunkError(error, env = {}) {
  if (!isChunkLoadError(error)) return false;
  const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return false;
  const storage = env.storage ?? (() => {
    try { return win.sessionStorage; } catch { return null; }
  })();
  const now = env.now ?? (() => Date.now());
  let lastReloadAt = 0;
  try { lastReloadAt = Number(storage?.getItem(STORAGE_KEY)) || 0; } catch { /* stockage indisponible */ }
  if (decideChunkReload({ lastReloadAt, now: now() }) !== 'reload') return false;
  try { storage?.setItem(STORAGE_KEY, String(now())); } catch { /* idem */ }
  // Rechargement dur : purger l'ancien service worker/cache, sinon la
  // même ancienne page revient et le module reste bloqué.
  if (env.hardReload) env.hardReload(win); else hardReload(win);
  return true;
}

// Vite émet vite:preloadError quand un fichier préchargé (JS/CSS d'un
// module lazy) échoue : même récupération, sans laisser l'erreur
// démonter l'écran si le rechargement part.
export function installChunkRecovery(env = {}) {
  const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win || typeof win.addEventListener !== 'function') return null;
  const handler = (event) => {
    const error = event?.payload || new Error('vite:preloadError');
    if (recoverFromChunkError(error, env)) event.preventDefault?.();
  };
  win.addEventListener('vite:preloadError', handler);
  return handler;
}

// Enveloppe un import dynamique : échec de fichier périmé = rechargement
// automatique unique et promesse en attente (l'écran garde « Chargement »
// au lieu de devenir blanc) ; toute autre erreur remonte normalement.
export function loadWithChunkRecovery(loader, env = {}) {
  return loader().catch((error) => {
    if (recoverFromChunkError(error, env)) return new Promise(() => {});
    throw error;
  });
}
