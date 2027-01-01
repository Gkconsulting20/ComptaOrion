// Bilan hors période de l'exercice (Cap, 1er janv. 2027).
//
// Exercice 2026 non clôturé, bilan demandé sur la période 2027
// (période par défaut = année en cours) : avant correction, les soldes
// étaient cumulés jusqu'à dateFin mais le résultat ne couvrait que
// [dateDebut, dateFin] = 0, donc bilan déséquilibré (démo :
// actif 4 016 395,41, passif 5 039 845,41). Le résultat porté au
// bilan suit maintenant la même base que les soldes.
//
// Ouverture comparable à l'exercice de Cap, en miniature équilibrée :
//   balance d'ouverture : D 521 Banque 9 890 000 / C 101 Capital 9 890 000
//   vente 2026          : D 411 Client 590 000 / C 701 Ventes 500 000
//                                               / C 443 TVA 90 000
//   achat 2026          : D 601 Achats 400 000 / D 445 TVA 72 000
//                                               / C 401 Fournisseur 472 000
// Résultat 2026 = 500 000 − 400 000 = 100 000.
// Actif = 9 890 000 + 590 000 + 72 000 = 10 552 000.
// Passif = 9 890 000 + 100 000 + 90 000 + 472 000 = 10 552 000.

import test from 'node:test';
import assert from 'node:assert/strict';
import { calculerBilan } from '../src/services/bilanService.js';

const comptes = [
  { id: 1, numero: '101', nom: 'Capital social' },
  { id: 2, numero: '401', nom: 'Fournisseurs' },
  { id: 3, numero: '411', nom: 'Clients' },
  { id: 4, numero: '443', nom: 'TVA facturée' },
  { id: 5, numero: '445', nom: 'TVA récupérable' },
  { id: 6, numero: '521', nom: 'Banques' },
  { id: 7, numero: '601', nom: 'Achats de marchandises' },
  { id: 8, numero: '701', nom: 'Ventes de marchandises' },
];

const ligne = (ecritureId, dateEcriture, compteId, debit, credit) => ({
  ecritureId, dateEcriture, compteId, debit: String(debit), credit: String(credit),
});

const lignes = [
  ligne(1, '2026-01-01', 6, 9890000, 0), ligne(1,  '2026-01-01', 1, 0, 9890000),
  ligne(2, '2026-03-15', 3, 590000, 0), ligne(2, '2026-03-15', 8, 0, 500000),
  ligne(2, '2026-03-15', 4, 0, 90000),
  ligne(3, '2026-04-10', 7, 400000, 0), ligne(3, '2026-04-10', 5, 72000, 0),
  ligne(3, '2026-04-10', 2, 0, 472000),
];

test('bilan sur la période de l’exercice 2026 : équilibré', () => {
  const bilan = calculerBilan({
    comptes, lignes, opening: null, dateDebut: '2026-01-01', dateFin: '2026-12-31',
  });
  assert.equal(bilan.actif.total, 10552000);
  assert.equal(bilan.passif.total, 10552000);
  assert.equal(bilan.equilibre, true);
  assert.equal(bilan.resultatNet, 100000);
});

test('bilan demandé sur 2027, exercice 2026 non clôturé : équilibré aussi', () => {
  const bilan = calculerBilan({
    comptes, lignes, opening: null, dateDebut: '2027-01-01', dateFin: '2027-12-31',
  });
  assert.equal(bilan.actif.total, 10552000);
  assert.equal(bilan.passif.total, 10552000);
  assert.equal(bilan.equilibre, true);
  assert.equal(bilan.resultatNet, 100000);
});

test('bilan sans dates : équilibré', () => {
  const bilan = calculerBilan({ comptes, lignes, opening: null });
  assert.equal(bilan.equilibre, true);
  assert.equal(bilan.actif.total, bilan.passif.total);
});
