import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decideReload, isFormField, registerPwaUpdates } from '../src/pwaUpdate.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('decideReload : première installation, boucle, saisie, cas nominal', () => {
  const base = { hadController: true, dirty: false, lastReloadAt: 0, now: 100000 };
  assert.equal(decideReload(base), 'reload');
  assert.equal(decideReload({ ...base, hadController: false }), 'skip-first-install');
  assert.equal(decideReload({ ...base, lastReloadAt: 95000 }), 'skip-loop-guard');
  assert.equal(decideReload({ ...base, lastReloadAt: 1000 }), 'reload');
  assert.equal(decideReload({ ...base, dirty: true }), 'defer-dirty');
});

test('isFormField reconnaît les champs de saisie, pas les boutons', () => {
  assert.equal(isFormField({ tagName: 'INPUT', type: 'text' }), true);
  assert.equal(isFormField({ tagName: 'INPUT', type: 'password' }), true);
  assert.equal(isFormField({ tagName: 'TEXTAREA' }), true);
  assert.equal(isFormField({ tagName: 'SELECT' }), true);
  assert.equal(isFormField({ tagName: 'INPUT', type: 'submit' }), false);
  assert.equal(isFormField({ tagName: 'BUTTON' }), false);
  assert.equal(isFormField(null), false);
});

function fakeEnv({ hadController = true } = {}) {
  const listeners = { doc: {}, win: {}, sw: {} };
  const calls = { register: [], update: 0, reload: 0, timers: [] };
  const registration = { update: async () => { calls.update += 1; } };
  const env = {
    navigator: {
      serviceWorker: {
        controller: hadController ? {} : null,
        register: async (url, options) => { calls.register.push([url, options]); return registration; },
        addEventListener: (type, fn) => { listeners.sw[type] = fn; },
      },
    },
    window: {
      location: { reload: () => { calls.reload += 1; } },
      addEventListener: (type, fn) => { listeners.win[type] = fn; },
      dispatchEvent: () => true,
      CustomEvent: class { constructor(type) { this.type = type; } },
    },
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      addEventListener: (type, fn) => { listeners.doc[type] = fn; },
    },
    storage: {
      data: {},
      getItem(key) { return this.data[key] ?? null; },
      setItem(key, value) { this.data[key] = value; },
    },
    now: () => 1000000,
    setTimeout: (fn, ms) => { calls.timers.push([fn, ms]); return calls.timers.length; },
    setInterval: () => 1,
  };
  return { env, listeners, calls };
}

test('enregistrement updateViaCache none + registration.update immédiat et au retour visible', async () => {
  const { env, listeners, calls } = fakeEnv();
  registerPwaUpdates(env);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.register, [['/sw.js', { scope: '/', updateViaCache: 'none' }]]);
  assert.equal(calls.update, 1);
  listeners.doc.visibilitychange();
  assert.equal(calls.update, 2);
  listeners.win.focus();
  assert.equal(calls.update, 3);
});

test('controllerchange recharge une seule fois, jamais à la première installation', async () => {
  const update = fakeEnv({ hadController: true });
  registerPwaUpdates(update.env);
  await new Promise((resolve) => setImmediate(resolve));
  update.listeners.sw.controllerchange();
  update.listeners.sw.controllerchange();
  assert.equal(update.calls.reload, 1);

  const firstInstall = fakeEnv({ hadController: false });
  registerPwaUpdates(firstInstall.env);
  await new Promise((resolve) => setImmediate(resolve));
  firstInstall.listeners.sw.controllerchange();
  assert.equal(firstInstall.calls.reload, 0);
});

test('saisie en cours : rechargement différé jusqu’au démontage du champ', async () => {
  const { env, listeners, calls } = fakeEnv();
  const handle = registerPwaUpdates(env);
  await new Promise((resolve) => setImmediate(resolve));
  const field = { tagName: 'INPUT', type: 'text', value: '', isConnected: true };
  listeners.doc.focusin({ target: field });
  field.value = 'Facture en cours';
  listeners.doc.input({ target: field });
  assert.equal(handle.isDirty(), true);

  listeners.sw.controllerchange();
  assert.equal(calls.reload, 0);
  assert.equal(calls.timers.length, 1);

  // Revérification tant que la saisie est là : toujours pas de rechargement.
  const [recheck] = calls.timers.shift();
  recheck();
  assert.equal(calls.reload, 0);

  // Champ démonté (envoi réussi / modale fermée) : rechargement autorisé.
  field.isConnected = false;
  const [recheck2] = calls.timers.shift();
  recheck2();
  assert.equal(calls.reload, 1);
});

test('service worker v3 : network-first code, API jamais en cache, anciens caches supprimés', async () => {
  const worker = await read('../public/sw.js');
  assert.match(worker, /comptaorion-v3-20270101/);
  assert.match(worker, /skipWaiting\(\)/);
  assert.match(worker, /clients\.claim\(\)/);
  assert.match(worker, /key !== CACHE_NAME/);
  assert.match(worker, /caches\.delete\(key\)/);
  // Network-first HTML/CSS/JS/manifest, avec contournement du cache HTTP.
  assert.match(worker, /request\.mode === 'navigate'/);
  assert.match(worker, /'document', 'script', 'style', 'manifest', 'worker'/);
  assert.match(worker, /cache: 'no-store'/);
  // API / uploads / Lite : réseau uniquement.
  assert.match(worker, /pathname\.startsWith\('\/api\/'\)/);
  assert.match(worker, /pathname\.startsWith\('\/uploads\/'\)/);
  assert.match(worker, /pathname\.startsWith\('\/lite\/'\)/);
  assert.doesNotMatch(worker, /registration\.unregister/);
});

test('manifest et en-têtes : scope racine, sw/manifest/HTML jamais en cache HTTP', async () => {
  const manifest = JSON.parse(await read('../public/manifest.webmanifest'));
  assert.equal(manifest.id, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.display, 'standalone');
  const headers = await read('../public/_headers');
  assert.match(headers, /\/sw\.js\n {2}Cache-Control: no-cache, no-store, must-revalidate/);
  assert.match(headers, /\/manifest\.webmanifest\n {2}Cache-Control: no-cache/);
  assert.match(headers, /\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/);
});
