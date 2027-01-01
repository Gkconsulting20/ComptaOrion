// Comptes de trésorerie depuis la balance d'ouverture (Cap, 1er janv. 2027).
// Balance de l'exercice : 521 Banque 7 000 000, 571 Caisse 200 000,
// 5212 Mobile Money 300 000 → trois comptes créés, rattachés, soldes
// repris, sans doublon si déjà existants.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  typeTresorerieCompte,
  comptesTresorerieACreer,
} from '../src/services/tresorerieOuverture.js';

const lignes = [
  { compteComptableId: 10, numero: '521', nom: 'Banques', debit: 7000000, credit: 0 },
  { compteComptableId: 11, numero: '571', nom: 'Caisse', debit: 200000, credit: 0 },
  { compteComptableId: 12, numero: '5212', nom: 'Mobile Money', debit: 300000, credit: 0 },
  { compteComptableId: 13, numero: '101', nom: 'Capital social', debit: 0, credit: 7500000 },
  { compteComptableId: 14, numero: '411', nom: 'Clients', debit: 590000, credit: 0 },
  { compteComptableId: 15, numero: '581', nom: 'Virements internes', debit: 50000, credit: 0 },
  { compteComptableId: 16, numero: '591', nom: 'Dépréciations', debit: 0, credit: 10000 },
];

test('classification banque / caisse / mobile money, exclusions 58 et 59', () => {
  assert.equal(typeTresorerieCompte('521', 'Banques'), 'banque');
  assert.equal(typeTresorerieCompte('571', 'Caisse'), 'caisse');
  assert.equal(typeTresorerieCompte('5212', 'Mobile Money'), 'mobile money');
  assert.equal(typeTresorerieCompte('5212', ''), 'mobile money');
  assert.equal(typeTresorerieCompte('581', 'Virements internes'), null);
  assert.equal(typeTresorerieCompte('591', 'Dépréciations'), null);
  assert.equal(typeTresorerieCompte('411', 'Clients'), null);
  assert.equal(typeTresorerieCompte('101', 'Capital'), null);
});

test('balance d’ouverture : trois comptes créés avec leurs soldes', () => {
  const aCreer = comptesTresorerieACreer(lignes, []);
  assert.equal(aCreer.length, 3);
  const parType = Object.fromEntries(aCreer.map((c) => [c.type, c]));
  assert.equal(parType.banque.soldeInitial, 7000000);
  assert.equal(parType.banque.compteComptableId, 10);
  assert.equal(parType.caisse.soldeInitial, 200000);
  assert.equal(parType['mobile money'].soldeInitial, 300000);
});

test('sans doublon : un compte déjà rattaché n’est pas recréé', () => {
  const aCreer = comptesTresorerieACreer(lignes, [{ compteComptableId: 10 }]);
  assert.equal(aCreer.length, 2);
  assert.ok(aCreer.every((c) => c.compteComptableId !== 10));
  assert.equal(comptesTresorerieACreer(lignes, [
    { compteComptableId: 10 }, { compteComptableId: 11 }, { compteComptableId: 12 },
  ]).length, 0);
});

test('solde créditeur (découvert) repris en négatif, lignes agrégées', () => {
  const aCreer = comptesTresorerieACreer([
    { compteComptableId: 10, numero: '521', nom: 'Banques', debit: 100000, credit: 0 },
    { compteComptableId: 10, numero: '521', nom: 'Banques', debit: 0, credit: 150000 },
  ], []);
  assert.equal(aCreer.length, 1);
  assert.equal(aCreer[0].soldeInitial, -50000);
});
