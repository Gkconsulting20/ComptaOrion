// Vérification forcée des mises à jour PWA (27 déc. 2026, renforcée le
// 1er janv. 2027 après l'écran blanc de Cap dans l'application installée).
//
// - Enregistrement avec updateViaCache: 'none' : le navigateur ne sert
//   jamais /sw.js depuis son cache HTTP lors d'un contrôle de mise à jour.
// - sw.js est versionné à chaque build (voir vite.config.js) : chaque
//   déploiement est une vraie mise à jour détectée par l'application
//   installée, activée immédiatement (skipWaiting/clients.claim), ancien
//   cache purgé.
// - registration.update() dès l'enregistrement, au retour au premier plan
//   (visibilitychange/focus) et périodiquement pour les sessions longues.
// - Contrôle de version de la page elle-même : /version.json (jamais en
//   cache) est comparé à l'identifiant du build en mémoire, au retour au
//   premier plan et périodiquement. Version serveur différente = la page
//   est périmée : rechargement automatique, ou bandeau visible
//   « Nouvelle version disponible — Recharger » si une saisie est en
//   cours. Jamais de report silencieux (avant le 1er janv. 2027,
//   l'événement de report n'était écouté par personne).
// - Quand un nouveau service worker prend le contrôle (controllerchange),
//   la page se recharge une seule fois — sauf première installation
//   (aucun contrôleur précédent), sauf boucle (rechargement déjà fait il
//   y a moins de 15 s), et sauf saisie en cours : bandeau visible et
//   revérification toutes les 15 s jusqu'à ce que les champs modifiés
//   disparaissent ou reviennent à leur valeur initiale. Le bouton du
//   bandeau recharge immédiatement, au choix de l'utilisateur. Aucune
//   saisie n'est perdue sans son clic.

import { hardReload } from './chunkRecovery.js';

export const RELOAD_GUARD_MS = 15000;
export const RECHECK_MS = 15000;
export const UPDATE_INTERVAL_MS = 60 * 60 * 1000;
export const VERSION_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const STORAGE_KEY = 'comptaorion-sw-last-reload';
const VERSION_RELOADED_KEY = 'comptaorion-version-reloaded';

// Identifiant du build injecté par Vite (define __APP_BUILD_ID__).
export const APP_BUILD_ID =
  typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : null;

export function decideReload({ hadController, dirty, lastReloadAt, now }) {
  if (!hadController) return 'skip-first-install';
  if (lastReloadAt && now - lastReloadAt < RELOAD_GUARD_MS) return 'skip-loop-guard';
  if (dirty) return 'defer-dirty';
  return 'reload';
}

// La page en mémoire est-elle périmée par rapport au serveur ?
export function isStaleVersion(pageBuildId, serverVersion) {
  if (!pageBuildId || !serverVersion) return false;
  if (pageBuildId === '__BUILD_ID__') return false; // développement local
  return pageBuildId !== serverVersion;
}

const NON_FIELD_INPUT_TYPES = new Set(['hidden', 'button', 'submit', 'reset', 'image']);

export function isFormField(element) {
  if (!element || typeof element !== 'object') return false;
  if (element.isContentEditable) return true;
  const tag = element.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_FIELD_INPUT_TYPES.has((element.type || 'text').toLowerCase());
  return false;
}

function fieldValue(element) {
  if (element.tagName === 'INPUT' && (element.type === 'checkbox' || element.type === 'radio')) {
    return element.checked ? '1' : '0';
  }
  if (element.isContentEditable) return element.textContent || '';
  return element.value ?? '';
}

// Bandeau visible de mise à jour, hors React : il survit même si
// l'application est en erreur, et le report n'est jamais silencieux.
export function showUpdateBanner(doc, onReload) {
  if (!doc || typeof doc.createElement !== 'function' || !doc.body) return null;
  const existing = typeof doc.getElementById === 'function'
    ? doc.getElementById('comptaorion-update-banner')
    : null;
  if (existing) return existing;
  const banner = doc.createElement('div');
  banner.id = 'comptaorion-update-banner';
  banner.setAttribute?.('role', 'alert');
  banner.style.cssText = [
    'position:fixed', 'left:16px', 'right:16px', 'bottom:16px', 'z-index:2147483647',
    'display:flex', 'gap:12px', 'align-items:center', 'justify-content:space-between',
    'background:#16222e', 'color:#ffffff', 'padding:14px 18px', 'border-radius:10px',
    'box-shadow:0 8px 30px rgba(0,0,0,.35)', 'font-family:sans-serif', 'font-size:15px',
  ].join(';');
  const text = doc.createElement('span');
  text.textContent = 'Nouvelle version disponible. Rechargez pour en profiter ; terminez d’abord votre saisie si elle est en cours.';
  const button = doc.createElement('button');
  button.type = 'button';
  button.textContent = 'Recharger';
  button.style.cssText = [
    'background:#1d4ed8', 'color:#ffffff', 'border:none', 'border-radius:6px',
    'padding:10px 18px', 'cursor:pointer', 'font-weight:bold', 'white-space:nowrap',
  ].join(';');
  button.addEventListener?.('click', onReload);
  banner.appendChild(text);
  banner.appendChild(button);
  doc.body.appendChild(banner);
  return banner;
}

export function registerPwaUpdates(env = {}) {
  const nav = env.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
  const doc = env.document ?? (typeof document !== 'undefined' ? document : undefined);
  if (!win || !doc) return null;
  const hasServiceWorker = Boolean(nav && 'serviceWorker' in nav);

  const storage = env.storage ?? (() => {
    try { return win.sessionStorage; } catch { return null; }
  })();
  const now = env.now ?? (() => Date.now());
  const setTimer = env.setTimeout ?? ((fn, ms) => win.setTimeout(fn, ms));
  const setIntervalFn = env.setInterval ?? ((fn, ms) => win.setInterval(fn, ms));
  const pageBuildId = env.buildId ?? APP_BUILD_ID;
  const fetchFn = env.fetch ?? (typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

  // Contrôleur présent AVANT l'enregistrement : distingue une mise à jour
  // (recharger) d'une première installation (ne pas recharger).
  const hadController = hasServiceWorker ? Boolean(nav.serviceWorker.controller) : false;

  // Suivi de la saisie en cours : valeur initiale relevée au premier focus,
  // champ « sale » tant que sa valeur diffère et qu'il est encore affiché.
  const initialValues = new WeakMap();
  const dirtyFields = new Set();
  const rememberInitial = (element) => {
    if (isFormField(element) && !initialValues.has(element)) {
      initialValues.set(element, fieldValue(element));
    }
  };
  const trackChange = (element) => {
    if (!isFormField(element)) return;
    if (!initialValues.has(element)) {
      // Modification sans focus préalable relevé (ex. liste déroulante de
      // correspondance d'import, remplissage auto) : par précaution,
      // considérer le champ comme en cours de saisie — mais le bandeau
      // visible prévient l'utilisateur, qui peut recharger d'un clic.
      dirtyFields.add(element);
      return;
    }
    if (fieldValue(element) !== initialValues.get(element)) dirtyFields.add(element);
    else dirtyFields.delete(element);
  };
  const isDirty = () => {
    for (const element of [...dirtyFields]) {
      // Champ démonté (modale fermée après envoi) : plus rien à perdre.
      if (element.isConnected === false) dirtyFields.delete(element);
    }
    return dirtyFields.size > 0;
  };
  doc.addEventListener('focusin', (event) => rememberInitial(event.target), true);
  doc.addEventListener('input', (event) => trackChange(event.target), true);
  doc.addEventListener('change', (event) => trackChange(event.target), true);

  let reloadDone = false;
  let recheckTimer = null;
  let updatePending = false;

  const doReload = () => {
    if (reloadDone) return;
    reloadDone = true;
    try { storage?.setItem(STORAGE_KEY, String(now())); } catch { /* stockage indisponible */ }
    // Rechargement dur : un simple reload peut ramener l'ancienne page
    // gardée par l'ancien service worker (application installée).
    if (env.hardReload) env.hardReload(win); else hardReload(win);
  };

  const notifyPending = () => {
    if (typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
      win.dispatchEvent(new win.CustomEvent('comptaorion:update-pending'));
    }
    // Bandeau visible : le report n'est jamais silencieux.
    showUpdateBanner(doc, doReload);
  };

  // Demande de rechargement pour mise à jour. `force` = page périmée
  // prouvée par /version.json : on recharge même sans contrôleur
  // précédent, la garde anti-boucle et la saisie restent respectées.
  const requestReload = ({ force = false } = {}) => {
    if (reloadDone) return;
    let lastReloadAt = 0;
    try { lastReloadAt = Number(storage?.getItem(STORAGE_KEY)) || 0; } catch { /* idem */ }
    const decision = decideReload({
      hadController: hadController || force,
      dirty: isDirty(),
      lastReloadAt,
      now: now(),
    });
    if (decision === 'reload') {
      doReload();
    } else if (decision === 'defer-dirty') {
      updatePending = true;
      notifyPending();
      if (recheckTimer === null) {
        recheckTimer = setTimer(() => {
          recheckTimer = null;
          if (updatePending) requestReload({ force });
        }, RECHECK_MS);
      }
    } else if (decision === 'skip-loop-guard') {
      // Rechargement très récent : on ne boucle pas, mais on prévient.
      updatePending = true;
      notifyPending();
    }
  };
  const tryReload = () => requestReload();

  // Contrôle de version de la page : /version.json n'est jamais en cache
  // (en-têtes no-store + service worker réseau uniquement).
  const checkVersion = async () => {
    if (!fetchFn || !pageBuildId || reloadDone) return false;
    try {
      const response = await fetchFn(`/version.json?t=${now()}`, { cache: 'no-store' });
      if (!response || !response.ok) return false;
      const data = await response.json();
      const serverVersion = data?.version;
      if (!isStaleVersion(pageBuildId, serverVersion)) return false;
      // Anti-boucle : déjà rechargé pour cette version exacte et toujours
      // périmé (déploiement en cours) : bandeau, pas de boucle.
      let alreadyReloadedFor = null;
      try { alreadyReloadedFor = storage?.getItem(VERSION_RELOADED_KEY); } catch { /* idem */ }
      if (alreadyReloadedFor === serverVersion) {
        updatePending = true;
        notifyPending();
        return true;
      }
      try { storage?.setItem(VERSION_RELOADED_KEY, serverVersion); } catch { /* idem */ }
      requestReload({ force: true });
      return true;
    } catch {
      return false; // hors ligne : le repli cache reste en place
    }
  };

  if (hasServiceWorker) {
    nav.serviceWorker.addEventListener('controllerchange', tryReload);
  }

  const start = () => {
    const onForeground = () => {
      if (doc.visibilityState === 'visible') checkVersion();
    };
    doc.addEventListener('visibilitychange', onForeground);
    win.addEventListener('focus', () => checkVersion());
    setIntervalFn(() => checkVersion(), VERSION_CHECK_INTERVAL_MS);
    checkVersion();

    if (!hasServiceWorker) return;
    nav.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .then((registration) => {
        const checkForUpdate = () => { registration.update().catch(() => {}); };
        checkForUpdate();
        doc.addEventListener('visibilitychange', () => {
          if (doc.visibilityState === 'visible') checkForUpdate();
        });
        win.addEventListener('focus', checkForUpdate);
        setIntervalFn(checkForUpdate, UPDATE_INTERVAL_MS);
        return registration;
      })
      .catch((error) => {
        console.error("Échec de l'enregistrement du service worker :", error);
      });
  };

  if (doc.readyState === 'complete') start();
  else win.addEventListener('load', start, { once: true });

  return { isDirty, tryReload, checkVersion };
}
