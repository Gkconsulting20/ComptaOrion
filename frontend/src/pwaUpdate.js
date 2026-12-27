// Vérification forcée des mises à jour PWA (27 déc. 2026).
//
// - Enregistrement avec updateViaCache: 'none' : le navigateur ne sert
//   jamais /sw.js depuis son cache HTTP lors d'un contrôle de mise à jour.
// - registration.update() dès l'enregistrement, au retour au premier plan
//   (visibilitychange/focus) et toutes les heures pour les sessions longues.
// - Quand un nouveau service worker prend le contrôle (controllerchange),
//   la page se recharge une seule fois pour servir la nouvelle version —
//   sauf première installation (aucun contrôleur précédent : rien à
//   recharger, on ne perturbe ni auth, ni démo, ni portail commercial),
//   sauf boucle (rechargement déjà fait il y a moins de 15 s), et sauf
//   saisie en cours : si l'utilisateur a modifié un champ de formulaire,
//   le rechargement est différé et revérifié toutes les 15 s jusqu'à ce
//   que les champs modifiés disparaissent (modale fermée, envoi réussi)
//   ou reviennent à leur valeur initiale. Aucune saisie n'est perdue ;
//   au pire, la nouvelle version s'appliquera au prochain rechargement
//   manuel, le HTML étant en network-first dans le service worker.

export const RELOAD_GUARD_MS = 15000;
export const RECHECK_MS = 15000;
export const UPDATE_INTERVAL_MS = 60 * 60 * 1000;
const STORAGE_KEY = 'comptaorion-sw-last-reload';

export function decideReload({ hadController, dirty, lastReloadAt, now }) {
  if (!hadController) return 'skip-first-install';
  if (lastReloadAt && now - lastReloadAt < RELOAD_GUARD_MS) return 'skip-loop-guard';
  if (dirty) return 'defer-dirty';
  return 'reload';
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

export function registerPwaUpdates(env = {}) {
  const nav = env.navigator ?? (typeof navigator !== 'undefined' ? navigator : undefined);
  const win = env.window ?? (typeof window !== 'undefined' ? window : undefined);
  const doc = env.document ?? (typeof document !== 'undefined' ? document : undefined);
  if (!nav || !win || !doc || !('serviceWorker' in nav)) return null;

  const storage = env.storage ?? (() => {
    try { return win.sessionStorage; } catch { return null; }
  })();
  const now = env.now ?? (() => Date.now());
  const setTimer = env.setTimeout ?? ((fn, ms) => win.setTimeout(fn, ms));
  const setIntervalFn = env.setInterval ?? ((fn, ms) => win.setInterval(fn, ms));

  // Contrôleur présent AVANT l'enregistrement : distingue une mise à jour
  // (recharger) d'une première installation (ne pas recharger).
  const hadController = Boolean(nav.serviceWorker.controller);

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
      // Modification sans focus préalable relevé (ex. remplissage auto) :
      // par précaution, considérer le champ comme en cours de saisie.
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
  const tryReload = () => {
    if (reloadDone) return;
    let lastReloadAt = 0;
    try { lastReloadAt = Number(storage?.getItem(STORAGE_KEY)) || 0; } catch { /* stockage indisponible */ }
    const decision = decideReload({ hadController, dirty: isDirty(), lastReloadAt, now: now() });
    if (decision === 'reload') {
      reloadDone = true;
      try { storage?.setItem(STORAGE_KEY, String(now())); } catch { /* idem */ }
      win.location.reload();
    } else if (decision === 'defer-dirty' && recheckTimer === null) {
      if (typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
        win.dispatchEvent(new win.CustomEvent('comptaorion:update-pending'));
      }
      recheckTimer = setTimer(() => {
        recheckTimer = null;
        tryReload();
      }, RECHECK_MS);
    }
  };
  nav.serviceWorker.addEventListener('controllerchange', tryReload);

  const start = () => {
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

  return { isDirty, tryReload };
}
