import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CAUSES_ECART_INVENTAIRE,
  calculerEcartComptage,
  compteDefautPourCause,
  montantEcartInventaire,
  normaliserCauseEcart,
} from '../src/services/stockAdjustmentAccounting.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('écart de comptage signé : un surplus augmente le stock, un manque le diminue', () => {
  assert.equal(calculerEcartComptage(20, 18), -2);
  assert.equal(calculerEcartComptage(20, 22), 2);
  assert.equal(calculerEcartComptage(20, 20), 0);
});

test('montant de l’écart valorisé au coût moyen pondéré', () => {
  assert.equal(montantEcartInventaire(-2, 5000), 10000);
  assert.equal(montantEcartInventaire(4, 5000), 20000);
  assert.equal(montantEcartInventaire(-2, 0), 0);
});

test('causes prédéfinies avec compte SYSCOHADA par défaut, modifiable', () => {
  assert.equal(compteDefautPourCause('bris', -2), '658');
  assert.equal(compteDefautPourCause('vol', -2), '658');
  assert.equal(compteDefautPourCause('perte', -2), '6031');
  assert.equal(compteDefautPourCause('ecart_positif', 2), '758');
  assert.equal(normaliserCauseEcart(null, -1).key, 'perte');
  assert.equal(normaliserCauseEcart(null, 1).key, 'ecart_positif');
  assert.ok(CAUSES_ECART_INVENTAIRE.length >= 5);
});

test('les comptes par défaut des causes existent dans le plan SYSCOHADA', async () => {
  const syscohada = await read('../src/services/syscohadaService.js');
  const numbers = new Set([...syscohada.matchAll(/numero: '([^']+)'/g)].map((m) => m[1]));
  for (const cause of CAUSES_ECART_INVENTAIRE) {
    assert.ok(numbers.has(cause.compteDefautNegatif), `${cause.key} → ${cause.compteDefautNegatif} absent`);
    assert.ok(numbers.has(cause.compteDefautPositif), `${cause.key} → ${cause.compteDefautPositif} absent`);
  }
});

test('ajustement : OD générée, signe corrigé, stock jamais négatif', async () => {
  const stock = await read('../src/routes/stock.js');
  assert.match(stock, /creerEcritureODajustementInventaire/);
  assert.match(stock, /quantityChange = type === 'ajustement' \? ecartSigne/);
  assert.doesNotMatch(stock, /quantityChange = type === 'entree' \? qte : -qte/);
  assert.match(stock, /quantité comptée ne peut pas être négative/);
  assert.match(stock, /Stock insuffisant/);
  const service = await read('../src/services/stockAdjustmentAccounting.js');
  assert.match(service, /upper\(\$\{journaux\.code\}\) = 'OD'/);
  assert.match(service, /getCompteByNumero\(entrepriseId, '31', tx, 'stock'\)/);
});
