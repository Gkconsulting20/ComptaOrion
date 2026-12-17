// Vitesse (Cap, 16 déc. 2026) : verrous anti-régression sur les
// optimisations sans dépense. Mesures avant (démo 41, depuis le bac à
// sable) : tableau de bord 3 appels ~3,3 s, liste des écritures
// 8,5–13,6 s (N+1), forfaits publics ~1,35 s à chaque visite.
// Le pool Neon reste PAR REQUÊTE : jamais de réutilisation cross-request
// (erreur 1101 du 12 déc. 2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDemoReadOnlyGuard } from '../src/middleware/demo-readonly.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('pool créé par requête, jamais partagé entre requêtes', () => {
  const worker = read('../../cloudflare/worker.js');
  assert.match(worker, /createRequestDatabase\(connectionString\)/);
  assert.match(worker, /database\.pool\.end\(\)/);
  const db = read('../src/db.js');
  assert.match(db, /export function createRequestDatabase/);
  assert.doesNotMatch(db, /let sharedPool|globalPool|cachedPool/);
});

test('écritures : totaux agrégés en une requête, pas de N+1', () => {
  const routes = read('../src/routes/comptabilite.js');
  const handler = routes.slice(routes.indexOf("router.get('/ecritures'"));
  const section = handler.slice(0, handler.indexOf("router.get('/controles-integrite'"));
  assert.match(section, /leftJoin\(lignesEcritures/);
  assert.match(section, /groupBy\(ecritures\.id/);
  assert.doesNotMatch(section, /entries\.map\(async/);
});

test('tableau de bord : un endpoint overview, frontend en un appel', () => {
  const routes = read('../src/routes/dashboard.js');
  assert.match(routes, /router\.get\('\/overview'/);
  assert.match(routes, /computeDashboardGlobal/);
  // Les anciens endpoints restent pour compatibilité.
  assert.match(routes, /router\.get\('\/global'/);
  assert.match(routes, /router\.get\('\/ventes-mensuelles'/);
  assert.match(routes, /router\.get\('\/depenses-categories'/);
  const dashboard = read('../../frontend/src/Dashboard.jsx');
  assert.match(dashboard, /\/dashboard\/overview/);
  assert.doesNotMatch(dashboard, /\/dashboard\/global/);
});

test('forfaits publics : cache bord 60 s, API authentifiée jamais cachée', () => {
  const plans = read('../src/routes/public-inscription.js');
  assert.match(plans, /Cache-Control.*s-maxage=60/);
  const worker = read('../../cloudflare/worker.js');
  assert.match(worker, /url\.pathname === '\/api\/public\/plans'/);
  assert.match(worker, /caches\.default/);
});

test('garde démo : is_demo lu par le middleware d’accès, sans requête en plus', async () => {
  let queried = false;
  const guard = createDemoReadOnlyGuard(async () => { queried = true; return false; });
  const res = { statusCode: null, status(c) { this.statusCode = c; return this; }, json() { return this; } };
  let nextCalled = false;
  await guard(
    { method: 'POST', originalUrl: '/api/factures', path: '/api/factures', entrepriseId: 41, entrepriseMeta: { isDemo: true } },
    res,
    () => { nextCalled = true; },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
  assert.equal(queried, false);
});

test('middleware d’accès : métadonnées entreprise dans la même requête', () => {
  const tenant = read('../src/middleware/tenant-access.js');
  assert.match(tenant, /leftJoin\(entreprises/);
  assert.match(tenant, /req\.entrepriseMeta/);
});
