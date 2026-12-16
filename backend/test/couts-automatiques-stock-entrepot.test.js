// Rejeu coûts automatiques du 16 déc. 2026 (entreprise jetable en direct) :
// CMP 1 200, CMV CMP 6 000, CMV FIFO 5 000, OD bris 658 = 1 200 et
// tableau de bord exacts, mais l'état des stocks gardait la quantité
// d'avant vente (20 pour 15) car la vente ne décrémentait pas
// stock_par_entrepot. Ces assertions verrouillent la correction ; la
// preuve chiffrée reste le rejeu en direct après déploiement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('la vente et le retour avoir ajustent le stock par entrepôt', async () => {
  const factures = await read('../src/routes/factures.js');
  assert.match(factures, /ajusterStockEntrepot\(tx, \{[^}]*delta: -quantity/s);
  assert.match(factures, /ajusterStockEntrepot\(tx, \{[^}]*delta: line\.quantite/s);
});

test("l'ajustement produit ajuste l'entrepôt et porte un prix unitaire", async () => {
  const produits = await read('../src/routes/produits.js');
  assert.match(produits, /ajusterStockEntrepot\(tx, \{[^}]*delta: stockDelta/s);
  assert.match(produits, /prixUnitaire: Number\(product\.coutMoyen/);
  assert.match(produits, /costing\.coutConsomme \/ Math\.abs\(stockDelta\)/);
});

test('la réception enregistre son entrepôt sur le mouvement', async () => {
  const stock = await read('../src/routes/stock.js');
  assert.match(stock, /INSERT INTO mouvements_stock \([^)]*entrepot_id/);
  assert.match(stock, /\$\{bon\.entrepot_id \|\| null\}/);
});

test("l'état des stocks valorise depuis les couches, quantité du produit", async () => {
  const stock = await read('../src/routes/stock.js');
  const etat = stock.slice(stock.indexOf("router.get('/rapports/etat-stocks'"));
  assert.match(etat, /COALESCE\(p\.quantite, 0\) as quantite_totale/);
  assert.match(etat, /vs_totals\.valeur/);
  assert.doesNotMatch(etat, /SUM\(spe\.quantite_presente\)/);
});

test("les lignes d'inventaire portent coût unitaire et valeur de l'écart", async () => {
  const stock = await read('../src/routes/stock.js');
  assert.match(stock, /coutUnitaire: sql`COALESCE\(\$\{mouvementsStock\.prixUnitaire\}/);
  assert.match(stock, /valeurEcart: Math\.round\(Number\(ligne\.ecart/);
});
