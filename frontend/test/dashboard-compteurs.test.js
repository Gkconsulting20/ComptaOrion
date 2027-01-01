import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('dashboard : vrais compteurs produits/clients/fournisseurs/factures de l’entreprise', async () => {
  const route = await read('../../backend/src/routes/dashboard.js');
  assert.match(route, /compteurs: \{/);
  assert.match(route, /produits: allProducts\.length/);
  assert.match(route, /from\(clients\)\.where\(eq\(clients\.entrepriseId, eId\)\)/);
  assert.match(route, /from\(fournisseurs\)\.where\(eq\(fournisseurs\.entrepriseId, eId\)\)/);
  assert.match(route, /factures: salesHistory\.length \+ purchasesHistory\.length/);
  // Les produits lus sont ceux de l’entreprise, stock initial inclus.
  assert.match(route, /from\(produits\)\.where\(eq\(produits\.entrepriseId, eId\)\)/);
});

test('dashboard : « Stock faible » ne se confond plus avec le total de produits', async () => {
  const dashboard = await read('../src/Dashboard.jsx');
  assert.match(dashboard, /produit\(s\) au catalogue/);
  assert.match(dashboard, /compteurs\?\.produits/);
  assert.match(dashboard, /facture\(s\) au total/);
});

test('stock initial : les fiches produits sont créées dans la bonne entreprise', async () => {
  const importer = await read('../../backend/src/routes/import.js');
  assert.match(importer, /batch\.typeEntite === 'stock_initial'/);
  assert.match(importer, /tx\.insert\(produits\)\.values\(\{\s+entrepriseId: req\.entrepriseId/);
});
