// Démo figée en lecture seule (Cap, 11 déc. 2026) : un visiteur de la
// démo peut tout consulter mais ne modifie aucune donnée partagée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDemoReadOnlyGuard } from '../src/middleware/demo-readonly.js';

function mockRes() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

async function run(guard, req) {
  const res = mockRes();
  let nextCalled = false;
  await guard(req, res, () => { nextCalled = true; });
  return { res, nextCalled };
}

const demoGuard = createDemoReadOnlyGuard(async (id) => id === 41);
const req = (method, url, entrepriseId = 41) => ({
  method, originalUrl: url, path: url.split('?')[0], entrepriseId, user: { entrepriseId },
});

test('démo : les lectures passent', async () => {
  for (const method of ['GET', 'HEAD', 'OPTIONS']) {
    const { nextCalled, res } = await run(demoGuard, req(method, '/api/factures'));
    assert.equal(nextCalled, true, method);
    assert.equal(res.statusCode, null);
  }
});

test('démo : les écritures sont refusées en 403', async () => {
  const writes = [
    ['POST', '/api/factures'],
    ['POST', '/api/stock/mouvements'],
    ['PUT', '/api/parametres/entreprise'],
    ['PATCH', '/api/clients/1'],
    ['DELETE', '/api/produits/1'],
    ['POST', '/api/clients/etat-compte/email'],
    ['POST', '/api/factures/1/send-email'],
  ];
  for (const [method, url] of writes) {
    const { nextCalled, res } = await run(demoGuard, req(method, url));
    assert.equal(nextCalled, false, `${method} ${url}`);
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.match(res.body.error, /lecture seule/);
  }
});

test('démo : les POST de calcul/état en lecture passent', async () => {
  const reads = [
    '/api/clients/etat-compte',
    '/api/fournisseurs/etat-compte',
    '/api/clients/prix-produits/calculer',
    '/api/devises/convertir',
    '/api/ia/chat',
  ];
  for (const url of reads) {
    const { nextCalled } = await run(demoGuard, req('POST', url));
    assert.equal(nextCalled, true, url);
  }
});

test('entreprise normale : les écritures passent', async () => {
  const { nextCalled, res } = await run(demoGuard, req('POST', '/api/factures', 7));
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
});
