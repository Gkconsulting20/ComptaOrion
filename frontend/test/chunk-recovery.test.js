import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  isChunkLoadError,
  decideChunkReload,
  recoverFromChunkError,
  loadWithChunkRecovery,
  installChunkRecovery,
} from '../src/chunkRecovery.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('isChunkLoadError reconnaît les échecs de fichier de module périmé', () => {
  assert.equal(isChunkLoadError(new Error('Failed to fetch dynamically imported module: /assets/ClientsModule-abc.js')), true);
  assert.equal(isChunkLoadError(new Error('Importing a module script failed.')), true);
  assert.equal(isChunkLoadError(new Error('Loading chunk 42 failed.')), true);
  assert.equal(isChunkLoadError(new Error('Unable to preload CSS for /assets/x.css')), true);
  assert.equal(isChunkLoadError(new Error('Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of "text/html"')), true);
  assert.equal(isChunkLoadError(new Error('Cannot read properties of undefined')), false);
  assert.equal(isChunkLoadError(null), false);
});

function fakeEnv(now = 1000000) {
  const calls = { reload: 0, listeners: {} };
  const env = {
    window: {
      location: { reload: () => { calls.reload += 1; } },
      addEventListener: (type, fn) => { calls.listeners[type] = fn; },
    },
    storage: {
      data: {},
      getItem(key) { return this.data[key] ?? null; },
      setItem(key, value) { this.data[key] = value; },
    },
    now: () => now,
  };
  return { env, calls };
}

test('recoverFromChunkError recharge une seule fois, garde anti-boucle', () => {
  const { env, calls } = fakeEnv();
  const error = new Error('Failed to fetch dynamically imported module');
  assert.equal(recoverFromChunkError(error, env), true);
  assert.equal(calls.reload, 1);
  // Deuxième échec immédiat : pas de boucle de rechargement.
  assert.equal(recoverFromChunkError(error, env), false);
  assert.equal(calls.reload, 1);
  // Erreur ordinaire : jamais de rechargement.
  assert.equal(recoverFromChunkError(new Error('boom'), env), false);
  assert.equal(decideChunkReload({ lastReloadAt: 0, now: 1000000 }), 'reload');
  assert.equal(decideChunkReload({ lastReloadAt: 990000, now: 1000000 }), 'skip-loop-guard');
});

test('loadWithChunkRecovery : fichier périmé = attente + rechargement, pas de rejet blanc', async () => {
  const { env, calls } = fakeEnv();
  let settled = false;
  const promise = loadWithChunkRecovery(
    () => Promise.reject(new Error('Failed to fetch dynamically imported module')),
    env,
  );
  promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.reload, 1);
  assert.equal(settled, false);
  // Erreur ordinaire : rejet normal, barrière d'erreur affichera le message.
  await assert.rejects(
    loadWithChunkRecovery(() => Promise.reject(new Error('boom')), env),
    /boom/,
  );
});

test('vite:preloadError déclenche la même récupération', () => {
  const { env, calls } = fakeEnv();
  installChunkRecovery(env);
  let prevented = false;
  calls.listeners['vite:preloadError']({
    payload: new Error('Unable to preload CSS'),
    preventDefault: () => { prevented = true; },
  });
  assert.equal(calls.reload, 1);
  assert.equal(prevented, true);
});

test('App : barrière d’erreur autour des modules, aucun écran blanc', async () => {
  const app = await read('../src/App.jsx');
  assert.match(app, /class ModuleErrorBoundary extends React\.Component/);
  assert.match(app, /Ce module n’a pas pu s’afficher/);
  assert.match(app, /Recharger la page/);
  assert.match(app, /<ModuleErrorBoundary key=\{currentView\}>/);
  assert.match(app, /loadWithChunkRecovery\(loader\)/);
  const main = await read('../src/main.jsx');
  assert.match(main, /installChunkRecovery\(\)/);
  assert.match(main, /ComptaOrion n’a pas pu démarrer/);
});

test('service worker v3 : HTML jamais servi ni mis en cache pour un JS/CSS', async () => {
  const worker = await read('../public/sw.js');
  assert.match(worker, /__BUILD_ID__/);
  assert.match(worker, /'comptaorion-' \+ BUILD_ID/);
  assert.match(worker, /isHtmlServedForCode/);
  assert.match(worker, /status: 404/);
  assert.match(worker, /Cache-Control': 'no-store'/);
});

test('Worker Cloudflare : /assets absent = vraie 404, pas la page HTML immutable', async () => {
  const worker = await read('../../cloudflare/worker.js');
  assert.match(worker, /url\.pathname\.startsWith\('\/assets\/'\)/);
  assert.match(worker, /Fichier de module périmé ou absent/);
  const wrangler = await read('../../wrangler.jsonc');
  assert.match(wrangler, /"\/assets\/\*"/);
});
