// Trésorerie prévisionnelle 30 jours (lot 7, 16 déc. 2026) : solde
// projeté jour par jour, échues au jour 1, solde restant partiel (jamais
// le TTC), alertes de tension (négatif, chute forte), sans échéance hors
// courbe, hors horizon signalé. Tests purs, aucune base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';

const {
  calculerPrevisionTresorerie,
  projectionParSemaine,
  HORIZON_PREVISION_JOURS,
} = await import('../src/services/tresoreriePrevisionnelle.js');

const JOUR = '2026-12-16';

test('jour par jour : 31 points de J à J+30, flux placés à leur échéance', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 100000,
    dateReference: JOUR,
    creances: [{ id: 1, numero: 'F1', soldeRestant: '50000.00', dateEcheance: '2026-12-21' }],
    dettes: [{ id: 2, numero: 'A1', soldeRestant: 20000, dateEcheance: '2026-12-18' }],
  });
  assert.equal(HORIZON_PREVISION_JOURS, 30);
  assert.equal(prevision.jours.length, 31);
  assert.equal(prevision.jours[0].date, '2026-12-16');
  assert.equal(prevision.jours[0].jour, 1);
  assert.equal(prevision.dateFinHorizon, '2027-01-15');
  assert.equal(prevision.jours[2].decaissements, 20000); // 18 déc.
  assert.equal(prevision.jours[2].soldeProjete, 80000);
  assert.equal(prevision.jours[5].encaissements, 50000); // 21 déc.
  assert.equal(prevision.jours[5].soldeProjete, 130000);
  assert.equal(prevision.soldeProjeteFinHorizon, 130000);
  assert.equal(prevision.variation, 30000);
  assert.deepEqual(prevision.minimum, { montant: 80000, date: '2026-12-18', decalage: 2 });
  assert.equal(prevision.alertes.length, 0);
});

test('échues placées au jour 1, à encaisser/payer immédiatement', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 10000,
    dateReference: JOUR,
    creances: [{ id: 1, soldeRestant: 30000, dateEcheance: '2026-11-30' }],
    dettes: [{ id: 2, soldeRestant: 5000, dateEcheance: '2026-12-01' }],
  });
  assert.equal(prevision.jours[0].encaissements, 30000);
  assert.equal(prevision.jours[0].decaissements, 5000);
  assert.equal(prevision.jours[0].soldeProjete, 35000);
  assert.equal(prevision.echues.totalCreances, 30000);
  assert.equal(prevision.echues.totalDettes, 5000);
  // Due aujourd'hui : jour 1 aussi, mais pas comptée comme échue.
  const aujourdHui = calculerPrevisionTresorerie({
    soldeActuel: 0,
    dateReference: JOUR,
    creances: [{ id: 3, soldeRestant: 7000, dateEcheance: JOUR }],
  });
  assert.equal(aujourdHui.jours[0].soldeProjete, 7000);
  assert.equal(aujourdHui.echues.totalCreances, 0);
});

test('solde restant partiel : seul le restant entre dans la courbe, pas le TTC', () => {
  // Facture de 118 000 TTC déjà payée à 100 000 : soldeRestant 18 000.
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 0,
    dateReference: JOUR,
    creances: [{ id: 1, soldeRestant: '18000.00', totalTTC: '118000.00', dateEcheance: '2026-12-20' }],
    dettes: [{ id: 2, soldeRestant: '0.00', dateEcheance: '2026-12-20' }],
  });
  assert.equal(prevision.creances.total, 18000);
  assert.equal(prevision.soldeProjeteFinHorizon, 18000);
  assert.equal(prevision.dettes.total, 0);
  assert.equal(prevision.dettes.count, 0);
});

test('alerte solde négatif : première date, montant et minimum', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 100000,
    dateReference: JOUR,
    dettes: [
      { id: 1, soldeRestant: 150000, dateEcheance: '2026-12-20' },
      { id: 2, soldeRestant: 10000, dateEcheance: '2026-12-25' },
    ],
    creances: [{ id: 3, soldeRestant: 200000, dateEcheance: '2027-01-10' }],
  });
  const alerte = prevision.alertes.find((a) => a.type === 'solde_negatif');
  assert.ok(alerte);
  assert.equal(alerte.date, '2026-12-20');
  assert.equal(alerte.montant, -50000);
  assert.equal(alerte.minimum, -60000);
  assert.equal(alerte.dateMinimum, '2026-12-25');
  assert.match(alerte.message, /FCFA/);
});

test('alerte chute forte sans négatif : minimum perd au moins la moitié du départ', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 100000,
    dateReference: JOUR,
    dettes: [{ id: 1, soldeRestant: 60000, dateEcheance: '2026-12-19' }],
  });
  assert.equal(prevision.alertes.length, 1);
  assert.equal(prevision.alertes[0].type, 'chute_forte');
  assert.equal(prevision.alertes[0].date, '2026-12-19');
  assert.equal(prevision.alertes[0].montant, 60000);
  assert.equal(prevision.alertes[0].pourcentage, 60);
  // Petite baisse : aucune alerte.
  const calme = calculerPrevisionTresorerie({
    soldeActuel: 100000,
    dateReference: JOUR,
    dettes: [{ id: 1, soldeRestant: 10000, dateEcheance: '2026-12-19' }],
  });
  assert.equal(calme.alertes.length, 0);
});

test('sans échéance : signalées séparément, jamais dans la courbe', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 50000,
    dateReference: JOUR,
    creances: [{ id: 1, numero: 'F-SE', soldeRestant: 40000, dateEcheance: null }],
    dettes: [{ id: 2, numero: 'A-SE', soldeRestant: 15000, dateEcheance: '' }],
  });
  assert.equal(prevision.soldeProjeteFinHorizon, 50000);
  assert.equal(prevision.jours.every((j) => j.encaissements === 0 && j.decaissements === 0), true);
  assert.equal(prevision.sansEcheance.totalCreances, 40000);
  assert.equal(prevision.sansEcheance.totalDettes, 15000);
  assert.equal(prevision.sansEcheance.creances[0].numero, 'F-SE');
  // Totaux ouverts complets, mais total horizon nul.
  assert.equal(prevision.creances.total, 40000);
  assert.equal(prevision.creances.totalHorizon, 0);
});

test('hors horizon : J+30 inclus, J+31 signalé hors courbe', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 0,
    dateReference: JOUR,
    creances: [
      { id: 1, soldeRestant: 10000, dateEcheance: '2027-01-15' },
      { id: 2, soldeRestant: 20000, dateEcheance: '2027-01-16' },
    ],
  });
  assert.equal(prevision.jours[30].encaissements, 10000);
  assert.equal(prevision.soldeProjeteFinHorizon, 10000);
  assert.equal(prevision.horsHorizon.totalCreances, 20000);
});

test('projection hebdomadaire dérivée du jour par jour (onglet Trésorerie)', () => {
  const prevision = calculerPrevisionTresorerie({
    soldeActuel: 100000,
    dateReference: JOUR,
    dettes: [{ id: 1, soldeRestant: 30000, dateEcheance: '2026-12-20' }],
  });
  const semaines = projectionParSemaine(prevision);
  assert.equal(semaines[0].decaissements, 30000);
  assert.equal(semaines[0].soldePrevu, 70000);
  assert.equal(semaines[semaines.length - 1].soldePrevu, prevision.soldeProjeteFinHorizon);
});

test('branchements : overview en un appel, prévisions trésorerie même service, guide et plans', () => {
  const dashboard = readFileSync(new URL('../src/routes/dashboard.js', import.meta.url), 'utf8');
  assert.match(dashboard, /chargerPrevisionTresorerie\(db, eId\)/);
  assert.match(dashboard, /tresoreriePrevisionnelle,/);
  const tresorerie = readFileSync(new URL('../src/routes/tresorerie.js', import.meta.url), 'utf8');
  assert.match(tresorerie, /chargerPrevisionTresorerie\(db, req\.entrepriseId/);
  assert.doesNotMatch(tresorerie, /f\.montantTTC/);
  const service = readFileSync(new URL('../src/services/tresoreriePrevisionnelle.js', import.meta.url), 'utf8');
  assert.match(service, /eq\(factures\.entrepriseId, eId\)/);
  assert.match(service, /eq\(facturesAchat\.entrepriseId, eId\)/);
  assert.match(service, /eq\(comptesBancaires\.actif, true\)/);
  const guide = readFileSync(new URL('../../docs/Guide-demarrage-ComptaOrion.html', import.meta.url), 'utf8');
  assert.match(guide, /Trésorerie prévisionnelle 30 jours/);
  const offres = readFileSync(new URL('../../frontend/src/pages/CommercialOffers.jsx', import.meta.url), 'utf8');
  assert.match(offres, /Trésorerie prévisionnelle 30 jours/);
  assert.match(offres, /9 900,00 FCFA/);
  assert.match(offres, /29 900,00 FCFA/);
});
