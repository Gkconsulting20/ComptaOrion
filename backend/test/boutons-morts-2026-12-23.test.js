import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const comptabilite = read('../src/routes/comptabilite.js');
const saasAdmin = read('../src/routes/saas-admin.js');
const fournisseurs = read('../../frontend/src/modules/GestionFournisseurs.jsx');
const clients = read('../../frontend/src/modules/ClientsModule.jsx');
const app = read('../../frontend/src/App.jsx');
const saasModule = read('../../frontend/src/modules/SaaSAdminModule.jsx');

test('aucun bouton paiement/taxe/code ne pointe vers du vide ou du faux', () => {
  assert.doesNotMatch(fournisseurs, /paiements-fournisseurs/);
  assert.match(fournisseurs, /\/achats\/factures\/\$\{form\.factureId\}\/paiement/);
  assert.doesNotMatch(fournisseurs + clients, /Configuration enregistrée \(démo\)/);
  assert.match(fournisseurs, /api\.put\('\/parametres\/entreprise', \{ tauxTva: taux \}\)/);
  assert.match(clients, /api\.put\('\/parametres\/entreprise', \{ tauxTva: taux \}\)/);
  assert.match(fournisseurs, /api\.post\('\/comptabilite\/comptes', payload\)/);
  assert.match(clients, /api\.post\('\/comptabilite\/comptes', payload\)/);
});

test('modifier un journal a une route PUT cloisonnée', () => {
  assert.match(comptabilite, /router\.put\('\/journaux\/:id'/);
  assert.match(comptabilite, /eq\(journaux\.entrepriseId, entrepriseId\)/);
});

test('routes rapport journaux et mouvements compte uniques', () => {
  assert.equal((comptabilite.match(/router\.get\('\/rapport-journaux'/g) || []).length, 1);
  assert.equal((comptabilite.match(/router\.get\('\/compte-mouvements\/:numeroCompte'/g) || []).length, 1);
});

test('Admin SaaS charge les entreprises par sa propre API', () => {
  assert.match(saasAdmin, /router\.get\('\/entreprises'/);
  assert.match(saasModule, /api\.get\('\/saas-admin\/entreprises'\)/);
  assert.doesNotMatch(saasModule, /api\.get\('\/entreprises'\)/);
});

test('guide et forfaits sont des pages publiques', () => {
  assert.match(app, /urlPath === '\/guide' \|\| urlPath === '\/forfaits'/);
  assert.match(app, /publicPage === 'guide'/);
  assert.match(app, /publicPage === 'forfaits'/);
  assert.match(app, /<CommercialOffers \/>/);
});
