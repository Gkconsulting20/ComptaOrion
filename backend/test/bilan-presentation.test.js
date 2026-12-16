// Présentation du bilan (16 déc. 2026) — totaux et soldes négatifs.
//
// Constat de Cap : totaux actif/passif affichés à 0 et soldes négatifs
// (ex. 422 personnel, 571 caisse) classés en dettes positives, alors
// que les soldes comptables sont justes. Correction : chaque ligne
// porte sa contribution signée au total de sa section, les soldes
// créditeurs de tiers restent en dettes (positifs dans la colonne
// passif, soldeSigne négatif conservé), la trésorerie créditrice va
// en trésorerie passif, et aucun solde (y compris code personnalisé
// ou classe 2/3 négative) ne disparaît du bilan.
//
// Scénario équilibré :
//   e1 apport        : D 521 / C 101 = 500 000
//   e2 salaire dû    : D 661 / C 422 = 15 000   (422 créditeur)
//   e3 payé en caisse: D 661 / C 571 = 20 000   (571 créditrice)
// Résultat = −35 000. Actif = 500 000 (521).
// Passif = 500 000 (101) − 35 000 (129) + 15 000 (422 dettes)
//        + 20 000 (571 trésorerie passif) = 500 000. Équilibré.

import test from 'node:test';
import assert from 'node:assert/strict';
import { calculerBilan, classerSoldesBilan } from '../src/services/bilanService.js';

const comptes = [
  { id: 1, numero: '101', nom: 'Capital social' },
  { id: 2, numero: '422', nom: 'Personnel, rémunérations dues' },
  { id: 3, numero: '521', nom: 'Banques' },
  { id: 4, numero: '571', nom: 'Caisse' },
  { id: 5, numero: '661', nom: 'Rémunérations du personnel' },
];

function ligne(ecritureId, compteId, debit, credit) {
  return { ecritureId, dateEcriture: '2026-06-30', compteId, debit: String(debit), credit: String(credit) };
}

const lignes = [
  ligne(1, 3, 500000, 0), ligne(1, 1, 0, 500000),
  ligne(2, 5, 15000, 0), ligne(2, 2, 0, 15000),
  ligne(3, 5, 20000, 0), ligne(3, 4, 0, 20000),
];

test('422 créditeur en dettes, 571 créditrice en trésorerie passif, totaux équilibrés', () => {
  const bilan = calculerBilan({
    comptes, lignes, opening: null, dateDebut: '2026-01-01', dateFin: '2026-12-31',
  });
  assert.equal(bilan.actif.total, 500000);
  assert.equal(bilan.passif.total, 500000);
  assert.equal(bilan.equilibre, true);
  assert.equal(bilan.resultatNet, -35000);

  const dette422 = bilan.passif.dettes.find((item) => item.compte === '422');
  assert.ok(dette422, '422 doit être en dettes');
  assert.equal(dette422.montant, 15000); // positif dans la colonne passif
  assert.equal(dette422.soldeSigne, -15000); // solde comptable négatif conservé
  assert.equal(dette422.sens, 'créditeur');

  const caisse571 = bilan.passif.tresoreriePassif.find((item) => item.compte === '571');
  assert.ok(caisse571, '571 créditrice doit être en trésorerie passif');
  assert.equal(caisse571.montant, 20000);
  assert.equal(caisse571.soldeSigne, -20000);
  assert.equal(bilan.passif.dettes.find((item) => item.compte === '571'), undefined);
  assert.equal(bilan.actif.tresorerie.find((item) => item.compte === '571'), undefined);

  // Perte de l'exercice affichée en négatif dans les capitaux propres.
  const perte = bilan.passif.capitauxPropres.find((item) => item.compte === '129');
  assert.equal(perte.montant, -35000);
});

test('les lignes affichées s’additionnent aux totaux (jamais de total à 0 avec des lignes)', () => {
  const { actif, passif } = classerSoldesBilan({
    comptes,
    soldes: { 1: -500000, 2: -15000, 3: 500000, 4: -20000 },
    resultatNet: -35000,
  });
  const somme = (section) => section.reduce((total, item) => total + item.solde, 0);
  assert.equal(
    somme(actif.immobilise) + somme(actif.amortissements)
      + somme(actif.circulant) + somme(actif.tresorerie),
    actif.total,
  );
  assert.equal(
    somme(passif.capitaux) + somme(passif.dettes) + somme(passif.tresoreriePassif),
    passif.total,
  );
  assert.equal(actif.total, 500000);
  assert.equal(passif.total, 500000);
});

test('code personnalisé et classes 2/3 négatives : aucun solde perdu, bilan équilibré', () => {
  // Plan personnalisé : codes libres, aucun code bloqué. Soldes :
  // capital −100 000, immobilisation créditrice −10 000 (classe 2
  // négative, autrefois ignorée), stock créditeur −5 000 (classe 3
  // négative, autrefois ignorée), compte libre débiteur +115 000.
  const { actif, passif } = classerSoldesBilan({
    comptes: [
      { id: 1, numero: '101', nom: 'Capital' },
      { id: 2, numero: '21', nom: 'Matériel' },
      { id: 3, numero: '31', nom: 'Stock' },
      { id: 4, numero: 'CLIENTS-X', nom: 'Clients (code libre)' },
    ],
    soldes: { 1: -100000, 2: -10000, 3: -5000, 4: 115000 },
    resultatNet: 0,
  });
  assert.equal(actif.total, 100000);
  assert.equal(passif.total, 100000);
  assert.deepEqual(
    actif.immobilise.map((item) => [item.numero, item.solde]),
    [['21', -10000]],
  );
  assert.deepEqual(
    actif.circulant.map((item) => [item.numero, item.solde]),
    [['31', -5000], ['CLIENTS-X', 115000]],
  );
});

test('arrondi monétaire des lignes et des totaux', () => {
  const { actif, passif } = classerSoldesBilan({
    comptes: [
      { id: 1, numero: '101', nom: 'Capital' },
      { id: 2, numero: '571', nom: 'Caisse' },
    ],
    soldes: { 1: -4016395.4099999997, 2: 4016395.4099999997 },
    resultatNet: 0,
  });
  assert.equal(actif.total, 4016395.41);
  assert.equal(passif.total, 4016395.41);
});
