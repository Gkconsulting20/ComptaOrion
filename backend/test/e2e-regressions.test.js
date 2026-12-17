import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ACCOUNTING_ACCOUNT_ROLES } from '../src/services/accountingAccountMappings.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('les comptes d’escompte par défaut existent dans le plan SYSCOHADA (665/765)', async () => {
  const syscohada = await read('../src/services/syscohadaService.js');
  const numbers = new Set([...syscohada.matchAll(/numero: '([^']+)'/g)].map((m) => m[1]));
  assert.equal(numbers.size, 266);
  for (const role of ACCOUNTING_ACCOUNT_ROLES) {
    assert.ok(numbers.has(role.defaultNumber), `${role.key} → ${role.defaultNumber} absent du plan`);
  }
  const byKey = Object.fromEntries(ACCOUNTING_ACCOUNT_ROLES.map((r) => [r.key, r.defaultNumber]));
  assert.equal(byKey.cash_discount_granted, '665');
  assert.equal(byKey.cash_discount_received, '765');
});

test('plus de facture conservée en attente : enregistrement = comptabilisation (17 déc. 2026)', async () => {
  const factures = await read('../src/routes/factures.js');
  const achats = await read('../src/routes/achats.js');
  // Création client directement envoyée + stock/CMV ; fournisseur
  // directement validée + écriture/stock/solde, même transaction.
  assert.match(factures, /statut: 'envoyee'/);
  assert.match(factures, /fulfillSalesInvoice\(tx/);
  assert.match(achats, /statut: 'validee'/);
  assert.match(achats, /validateSupplierInvoice\(tx/);
  assert.doesNotMatch(factures, /statut: 'brouillon'/);
  assert.doesNotMatch(achats, /'brouillon', \$\{effectiveDateFacture\}/);
  // Paiement toujours refusé sur annulée ; ancienne facture en attente
  // à finaliser d'abord.
  assert.match(factures, /factureData\.statut === 'annulee'/);
  assert.match(achats, /factureData\.statut === 'annulee'/);
});

test('le compte de résultat exclut l’écriture technique de clôture', async () => {
  const routes = await read('../src/routes/comptabilite.js');
  const resultat = routes.slice(routes.indexOf("router.get('/rapports/resultat'"), routes.indexOf("router.get('/rapports/drill-down'"));
  assert.match(resultat, /NOT LIKE 'CLOTURE-%'/);
  const compteResultat = routes.slice(routes.indexOf("router.get('/compte-resultat'"), routes.indexOf("router.get('/rapport-journaux'", routes.indexOf("router.get('/compte-resultat'")));
  assert.match(compteResultat, /NOT LIKE 'CLOTURE-%'/);
  assert.match(routes, /excludeClosure/);
});

test('l’export CSV des écritures utilise des jointures explicites et la session', async () => {
  const routes = await read('../src/routes/comptabilite.js');
  assert.doesNotMatch(routes, /with: \{ lignes: true \}/);
  assert.match(routes, /async function sendEcrituresCsv/);
  assert.match(routes, /JOIN comptes_comptables cc ON cc\.id = le\.compte_comptable_id/);
  assert.match(routes, /const eId = Number\(req\.entrepriseId\)/);
});

test('le stock du tableau de bord repart de l’ouverture à nouveaux active', async () => {
  const dashboard = await read('../src/routes/dashboard.js');
  assert.match(dashboard, /findLatestActiveOpening\(db, Number\(entrepriseId\), period\.effectiveEnd\)/);
  assert.match(dashboard, /eq\(ecritures\.id, opening\.ecritureOuvertureId\)/);
});

test('le stock initial de la démo est daté à l’ouverture de l’exercice 2025', async () => {
  const seed = await read('../src/services/demoSeed.js');
  assert.match(seed, /dateEcriture: '2025-01-01', executor: tx/);
});
