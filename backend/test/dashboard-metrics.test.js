import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateCashConversionCycle,
  calculateCurrentInventoryValue,
  calculateGrossMargin,
  calculateNetCashflow,
  calculateWorkingCapitalDays,
  buildMonthlySalesSeries,
  countInclusiveDays,
  outstandingBalanceAt,
  sumMoney,
  VALID_SALES_STATUSES,
} from '../src/services/dashboardMetrics.js';

test('calcule les jours de période de façon inclusive', () => {
  assert.equal(countInclusiveDays('2026-01-01', '2026-01-31'), 31);
  assert.equal(countInclusiveDays('2026-02-01', '2026-01-31'), 0);
});

test('calcule le solde client restant à une date donnée', () => {
  const invoices = [
    { id: 1, dateFacture: '2026-01-01', statut: 'envoyee', totalTTC: '100.00' },
    { id: 2, dateFacture: '2026-02-01', statut: 'brouillon', totalTTC: '900.00' },
  ];
  const payments = [
    { factureId: 1, montant: '40.00', datePaiement: '2026-01-15' },
    { factureId: 1, montant: '60.00', datePaiement: '2026-02-15' },
  ];

  assert.equal(outstandingBalanceAt(invoices, payments, '2026-01-31', VALID_SALES_STATUSES), 60);
  assert.equal(outstandingBalanceAt(invoices, payments, '2026-02-28', VALID_SALES_STATUSES), 0);
});

test('calcule DSO/DPO à partir du solde moyen et du flux de période', () => {
  assert.equal(calculateWorkingCapitalDays(1000, 3000, 20000, 30), 3);
  assert.equal(calculateWorkingCapitalDays(0, 0, 0, 30), null);
  assert.equal(calculateWorkingCapitalDays(0, 1000, 20000, 0), null);
});

test('calcule le DIO de la démo 2025 (stock moyen / CMV) et le CCC qui en découle', () => {
  // Démo, exercice 2025 : stock GL de clôture 2 407 595,41 (stock initial
  // d'ouverture 1 490 000 daté du 1er janvier 2025 inclus), CMV
  // 3 623 650,86 sur 365 jours. Le stock d'ouverture du tableau de bord
  // est le solde de la veille du 1er janvier (0) → DIO 121 jours ;
  // CCC = 3 + 121 − 3 = 121.
  assert.equal(calculateWorkingCapitalDays(0, 2407595.41, 3623650.86, 365), 121);
  assert.equal(calculateWorkingCapitalDays(0, 2407595.41, null, 365), null);
  assert.equal(calculateCashConversionCycle(3, 121, 3), 121);
  assert.equal(calculateCashConversionCycle(3, null, 3), null);
});

test('la marge brute conserve les pertes et refuse un CMV incomplet', () => {
  assert.deepEqual(calculateGrossMargin(100, 130, true), { cmv: 130, marginPercent: -30 });
  assert.deepEqual(calculateGrossMargin(100, null, false), { cmv: null, marginPercent: null });
});

test('calcule le cash-flow à partir des encaissements et décaissements réels', () => {
  assert.equal(calculateNetCashflow([
    { type: 'encaissement', montant: '1250.50' },
    { type: 'decaissement', montant: '250.25' },
  ]), 1000.25);
});

test('valorise le stock au coût moyen ou par couches FIFO, sans reprendre prixAchat', () => {
  const cmp = calculateCurrentInventoryValue([
    { id: 1, quantite: '4', coutMoyen: '12.50', prixAchat: '99.00', valorisationMethod: 'CMP' },
  ], []);
  assert.deepEqual(cmp, { value: 50, complete: true });

  const fifo = calculateCurrentInventoryValue([
    { id: 2, quantite: '5', coutMoyen: '0', valorisationMethod: 'FIFO' },
  ], [
    { produitId: 2, quantite: '3', coutTotal: '30.00' },
    { produitId: 2, quantite: '2', coutTotal: '28.00' },
  ]);
  assert.deepEqual(fifo, { value: 58, complete: true });

  assert.deepEqual(calculateCurrentInventoryValue([
    { id: 3, quantite: '2', coutMoyen: '0', prixAchat: '15.00', valorisationMethod: 'CMP' },
  ], []), { value: null, complete: false });

  assert.deepEqual(calculateCurrentInventoryValue([
    { id: 4, quantite: '3', coutMoyen: '25.50', valorisationMethod: 'FIFO' },
  ], [], { manualCosting: true }), { value: 76.5, complete: true });
});

test('ne calcule pas le cycle de conversion si le DIO manque', () => {
  assert.equal(calculateCashConversionCycle(12, null, 7), null);
  assert.equal(calculateCashConversionCycle(12, 25, 7), 30);
});

test('additionne les montants en centimes', () => {
  assert.equal(sumMoney([{ value: '0.10' }, { value: '0.20' }], 'value'), 0.3);
});

test('construit les ventes mensuelles avec les agrégats, les mois vides et les centimes', () => {
  const series = buildMonthlySalesSeries('2026-01-15', '2026-03-10', [
    { month: '2026-01', total: '1250.50' },
    { month: '2026-03', total: '0.20' },
  ]);

  assert.equal(series.length, 3);
  assert.deepEqual(series.map(({ ventes }) => ventes), ['1250.50', '0.00', '0.20']);
  assert.ok(series.every(({ mois }) => mois.length > 0));
});

test('ne produit aucune série mensuelle pour une période invalide', () => {
  assert.deepEqual(buildMonthlySalesSeries('2026-04-01', '2026-03-31', []), []);
});
