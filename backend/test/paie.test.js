// Module Paie togolaise (12 déc. 2026) : calculs vérifiés au franc sur
// des cas chiffrés à la main, gating Premium, accès par rôle, écriture
// de validation équilibrée, couverture suppression.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://test:test@127.0.0.1:1/test';

const {
  DEFAULT_PAIE_PARAMETERS, buildPayrollValidationLines, calculatePayslip,
  leaveBalance, sanitizePaieParameters, seniorityRate, seniorityYears,
  summarizePayslips,
} = await import('../src/services/paieService.js');
const { getPlanCapabilities } = await import('../src/services/planEntitlements.js');
const { assertDeleteCoverage, DELETE_STEPS } = await import('../src/services/trialLifecycle.js');
const { MULTI_TENANT_TABLES } = await import('../src/utils/rlsPolicies.js');
const { DEMO_READONLY_POST_PATHS } = await import('../src/middleware/demo-readonly.js');
const {
  moduleAllowsAction, moduleForApiPath, roleCanAccessModule, roleCanWriteModule,
} = await import('../../shared/access-policy.js');

test('paie : petit salaire proche du SMIG — CNSS/AMU/IRPP/net au franc', () => {
  // Brut 65 000 (base 60 000 + transport 5 000), 0 personne à charge.
  // CNSS salarié 4 % = 2 600 ; employeur 12,5+3+2 = 17,5 % = 11 375.
  // AMU 5 %/5 % = 3 250. IRPP : net avant abattement 59 150/mois,
  // annualisé 709 800, abattement 28 % = 198 744, imposable 511 056
  // → tranche 0 % → IRPP 0. Net = 65 000 − 2 600 − 3 250 = 59 150.
  const p = calculatePayslip({
    employee: { salaireBase: 60000, indemnitesRegulieresTransport: 5000, personnesACharge: 0 },
  });
  assert.equal(p.brut, 65000);
  assert.equal(p.baseCnss, 65000);
  assert.equal(p.cnss.employee, 2600);
  assert.equal(p.cnss.employer, 11375);
  assert.equal(p.amu.employee, 3250);
  assert.equal(p.amu.employer, 3250);
  assert.equal(p.irpp, 0);
  assert.equal(p.netAPayer, 59150);
  assert.equal(p.coutEmployeur, 79625);
});

test('paie : salaire moyen, avantage en nature, 3 personnes à charge', () => {
  // Brut 310 000 (250 000 + prime 20 000 + transport 15 000 + logement
  // espèces 5 000 + avantage logement 20 000).
  // CNSS salarié 12 400, employeur 54 250 ; AMU 15 500/15 500.
  // IRPP : 310 000 − 12 400 − 15 500 − 20 000 = 262 100/mois ;
  // annualisé 3 145 200 ; abattement 880 656 ; famille 360 000 ;
  // imposable 1 904 544 → 1 904 000 ; impôt (1 904 000−900 000)×3 %
  // = 30 120/an → 2 510/mois. Net = 310 000−20 000−12 400−15 500−2 510
  // = 259 590.
  const employee = {
    salaireBase: 250000, indemnitesRegulieresTransport: 15000,
    indemnitesRegulieresLogement: 5000, avantagesNatureLogement: 20000,
    personnesACharge: 3,
    rubriquesRecurrentes: [{ label: 'Prime', amount: 20000 }],
  };
  const p = calculatePayslip({ employee });
  assert.equal(p.brut, 310000);
  assert.equal(p.cnss.employee, 12400);
  assert.equal(p.cnss.employer, 54250);
  assert.equal(p.amu.employee, 15500);
  assert.equal(p.irppDetail.annualTax, 30120);
  assert.equal(p.irpp, 2510);
  assert.equal(p.netAPayer, 259590);
  assert.equal(p.coutEmployeur, 379750);

  // Méthode cumulative : février identique → même retenue.
  const feb = calculatePayslip({
    employee, month: 2,
    prior: { months: 1, netBeforeAllowance: 262100, irppWithheld: 2510 },
  });
  assert.equal(feb.irpp, 2510);
});

test('paie : haut salaire, tranche supérieure, charges de famille plafonnées', () => {
  // Brut 2 400 000 (2 000 000 + prime 300 000 + avantage véhicule
  // 100 000), 8 personnes déclarées → 6 retenues.
  // CNSS salarié 96 000, employeur 420 000 ; AMU 120 000/120 000.
  // IRPP : net avant abattement 2 084 000/mois ; annualisé 25 008 000 ;
  // abattement 28 % × 10 000 000 (plafond) = 2 800 000 ; famille
  // 720 000 ; imposable 21 488 000 ; impôt annuel 4 183 800
  // (63 000+300 000+450 000+600 000+750 000+1 500 000+520 800)
  // → 348 650/mois. Net = 1 735 350.
  const p = calculatePayslip({
    employee: {
      salaireBase: 2000000, avantagesNatureVehicule: 100000, personnesACharge: 8,
      rubriquesRecurrentes: [{ label: 'Prime', amount: 300000 }],
    },
  });
  assert.equal(p.brut, 2400000);
  assert.equal(p.cnss.employee, 96000);
  assert.equal(p.cnss.employer, 420000);
  assert.equal(p.amu.employee, 120000);
  assert.equal(p.irppDetail.persons, 6);
  assert.equal(p.irppDetail.allowance, 2800000);
  assert.equal(p.irppDetail.annualTax, 4183800);
  assert.equal(p.irpp, 348650);
  assert.equal(p.netAPayer, 1735350);
  assert.equal(p.coutEmployeur, 2940000);
});

test('paie : plancher SMIG, heures sup., avance et remboursement', () => {
  // Salaire 40 000 < SMIG : assiettes CNSS/AMU relevées à 52 500.
  const low = calculatePayslip({ employee: { salaireBase: 40000 } });
  assert.equal(low.baseCnss, 52500);
  assert.equal(low.baseAmu, 52500);
  assert.equal(low.cnss.employee, 2100);

  // 10 h sup. à +20 % sur base 173 330 (taux horaire 1 000) = 12 000 ;
  // avance 20 000 reprise sur le net (hors bases) ; remboursement de
  // frais 7 000 non cotisable/non imposable ajouté au net.
  const p = calculatePayslip({
    employee: { salaireBase: 173330 },
    adjustments: [
      { type: 'heures_sup', hours: 10, category: 'h41to48' },
      { type: 'avance', amount: 20000 },
      { type: 'remboursement', amount: 7000 },
    ],
  });
  assert.equal(p.brut, 185330);
  assert.equal(p.avances, 20000);
  assert.equal(p.remboursements, 7000);
  assert.equal(p.baseCnss, 185330);
});

test('paie : paramètres configurables, répartition AMU légale gardée', () => {
  const params = sanitizePaieParameters({
    cnss: { risk: 3 }, amu: { total: 10, employer: 6, employee: 4 },
    salaryTaxRate: 0, irpp: { method: 'simple' },
  });
  assert.equal(params.cnss.risk, 3);
  assert.equal(params.amu.employer, 6);
  assert.equal(params.irpp.method, 'simple');
  // Répartition illégale (employeur < 50 %) ramenée à 50/50 du total.
  const illegal = sanitizePaieParameters({ amu: { total: 10, employer: 4, employee: 6 } });
  assert.equal(illegal.amu.employer, 5);
  assert.equal(illegal.amu.employee, 5);
  assert.equal(DEFAULT_PAIE_PARAMETERS.smig, 52500);
});

test('paie : écriture de validation équilibrée (641/645 → 421/431/4471/422)', () => {
  const payslips = [
    calculatePayslip({ employee: { salaireBase: 60000, indemnitesRegulieresTransport: 5000 } }),
    calculatePayslip({
      employee: { salaireBase: 250000, avantagesNatureLogement: 20000, personnesACharge: 3 },
      adjustments: [{ type: 'avance', amount: 30000 }, { type: 'remboursement', amount: 10000 }],
    }),
  ];
  const totals = summarizePayslips(payslips);
  const lines = buildPayrollValidationLines(totals, {
    remuneration: 641, socialCharges: 645, payable: 421,
    socialOrganisms: 431, incomeTax: 4471, advanceRecovery: 422,
  }, 'Paie 01/2026');
  const debit = lines.reduce((s, l) => s + l.debit, 0);
  const credit = lines.reduce((s, l) => s + l.credit, 0);
  assert.equal(debit, credit);
  assert.ok(lines.some((l) => l.compteComptableId === 422 && l.credit === 30000));
  assert.ok(lines.some((l) => l.compteComptableId === 4471 && l.credit === totals.aReverserIrpp));
  assert.ok(lines.some((l) => l.compteComptableId === 431 && l.credit === totals.aReverserCnssAmu));
});

// Faux exécuteur Drizzle : getPlanCapabilities ne fait qu'un select joint.
function fakeExecutor(planName, price) {
  const chain = {
    from: () => chain, innerJoin: () => chain, where: () => chain,
    limit: async () => (planName ? [{ name: planName, price }] : []),
  };
  return { select: () => chain };
}

test('paie : gating Premium — Base refusé, Premium et essai acceptés', async () => {
  const base = await getPlanCapabilities(fakeExecutor('Base', '9900'), 7, { cache: false });
  assert.equal(base.payroll, false);
  const premium = await getPlanCapabilities(fakeExecutor('Premium', '29900'), 7, { cache: false });
  assert.equal(premium.payroll, true);
  const trial = await getPlanCapabilities(fakeExecutor('Essai gratuit', '0'), 7, { cache: false });
  assert.equal(trial.payroll, true);
  assert.equal(trial.isTrial, true);
  const none = await getPlanCapabilities(fakeExecutor(null, null), 7, { cache: false });
  assert.equal(none.payroll, false);
  // Entreprise plateforme ORIONEXA (id 1, admin Cap) : aucun abonnement
  // en base, accès complet quand même — régression du 12 déc. 2026
  // (« le module paie ne s'ouvre pas » chez Cap).
  const platform = await getPlanCapabilities(fakeExecutor(null, null), 1, { cache: false });
  assert.equal(platform.payroll, true);
  assert.equal(platform.automaticCosting, true);
  assert.equal(platform.associationAccounting, true);
});

test('paie : accès par rôle — admin/comptable écrivent, gestionnaire lit, autres rien', () => {
  assert.equal(moduleForApiPath('/api/paie/periodes/3/valider'), 'paie');
  assert.equal(roleCanWriteModule('admin', 'paie'), true);
  assert.equal(roleCanWriteModule('accountant', 'paie'), true);
  assert.equal(roleCanAccessModule('manager', 'paie'), true);
  assert.equal(roleCanWriteModule('manager', 'paie'), false);
  assert.equal(roleCanAccessModule('employee', 'paie'), false);
  assert.equal(roleCanAccessModule('viewer', 'paie'), false);
  assert.equal(moduleAllowsAction('manager', 'paie', 'create'), false);
});

test('paie : tables tenant couvertes par la suppression, calcul pur en démo', () => {
  assert.doesNotThrow(() => assertDeleteCoverage());
  for (const table of ['parametres_paie', 'periodes_paie', 'bulletins_paie', 'lignes_bulletin', 'paiements_paie']) {
    assert.ok(MULTI_TENANT_TABLES.includes(table), `${table} tenant`);
    assert.ok(DELETE_STEPS.some((step) => step.table === table), `${table} dans DELETE_STEPS`);
  }
  // Enfants avant employes/ecritures.
  const order = DELETE_STEPS.map((step) => step.table);
  assert.ok(order.indexOf('lignes_bulletin') < order.indexOf('bulletins_paie'));
  assert.ok(order.indexOf('bulletins_paie') < order.indexOf('periodes_paie'));
  assert.ok(order.indexOf('periodes_paie') < order.indexOf('employes'));
  assert.ok(order.indexOf('periodes_paie') < order.indexOf('ecritures'));
  assert.ok(DEMO_READONLY_POST_PATHS.has('/api/paie/calculer'));
});

test('paie : prime d’ancienneté CCIT art. 40 automatique et configurable', () => {
  assert.equal(seniorityYears('2022-01-03', '2026-01-31'), 4);
  assert.equal(seniorityRate(1), 0);
  assert.equal(seniorityRate(2), 2);
  assert.equal(seniorityRate(3), 2);
  assert.equal(seniorityRate(4), 3);
  assert.equal(seniorityRate(10), 9);
  assert.equal(seniorityRate(40), 35);
  // 4 ans, minimum catégorie 103 500 → prime 3 % = 3 105, cotisable.
  const p = calculatePayslip({
    employee: {
      salaireBase: 180000, salaireMinimumCategorie: 103500,
      indemnitesRegulieresTransport: 15000, dateEmbauche: '2022-01-03',
      personnesACharge: 1,
    },
    month: 1, year: 2026,
  });
  assert.equal(p.seniority.amount, 3105);
  assert.equal(p.brut, 198105);
  assert.ok(p.lines.some((l) => l.code === 'PRIME_ANCIENNETE'));
  // Désactivable par entreprise.
  const off = calculatePayslip({
    employee: { salaireBase: 180000, dateEmbauche: '2020-01-01' },
    month: 1, year: 2026, parameters: { seniority: { enabled: false } },
  });
  assert.equal(off.seniority.amount, 0);
});

test('paie : congés — solde 2,5 j/mois et allocation sur le bulletin', () => {
  const balance = leaveBalance({ dateEmbauche: '2024-02-03' }, 15, '2026-02-28');
  assert.deepEqual(balance, { months: 24, acquis: 60, pris: 15, solde: 45 });
  // 15 j de congé, référence 132 400 (base 120 000 + transport 10 000
  // + ancienneté 2 % de 120 000) : allocation 66 200, salaire remplacé
  // 60 000, brut 138 600, cotisations sur le total.
  const p = calculatePayslip({
    employee: {
      salaireBase: 120000, indemnitesRegulieresTransport: 10000,
      dateEmbauche: '2024-02-03',
    },
    month: 2, year: 2026, leave: { days: 15, acquis: 60, pris: 15, solde: 45 },
  });
  assert.equal(p.leave.allocation, 66200);
  assert.equal(p.brut, 138600);
  assert.equal(p.baseCnss, 138600);
  assert.ok(p.lines.some((l) => l.code === 'ALLOCATION_CONGE'));
});

test('paie : identité employé unique Dépenses/Paie, comptes 421/422 clarifiés', async () => {
  const { depenses, congesEmployes } = await import('../src/schema.js');
  const { getTableConfig } = await import('drizzle-orm/pg-core');
  const depCols = getTableConfig(depenses).columns.map((c) => c.name);
  assert.ok(depCols.includes('beneficiaire_employe_id'));
  assert.ok(MULTI_TENANT_TABLES.includes('conges_employes'));
  assert.ok(DELETE_STEPS.some((step) => step.table === 'conges_employes'));
  const { ACCOUNTING_ACCOUNT_ROLES } = await import('../src/services/accountingAccountMappings.js');
  const byKey = Object.fromEntries(ACCOUNTING_ACCOUNT_ROLES.map((r) => [r.key, r]));
  assert.equal(byKey.employee_advances.defaultNumber, '421');
  assert.match(byKey.employee_advances.label, /notes de frais/);
  assert.equal(byKey.personnel_advance_recovery.defaultNumber, '422');
  assert.equal(byKey.personnel_payable.defaultNumber, '421');
});

test('remboursement note de frais via paie : non cotisable, pas de double charge', () => {
  const p = calculatePayslip({
    employee: { salaireBase: 100000 },
    adjustments: [{ type: 'remboursement_depense', amount: 10000, depenseId: 7 }],
  });
  assert.equal(p.brut, 100000);
  assert.equal(p.baseCnss, 100000);
  assert.equal(p.remboursementsDepenses, 10000);
  assert.equal(p.netAPayer, 101000);
  const totals = summarizePayslips([p]);
  const lines = buildPayrollValidationLines(totals, {
    remuneration: 641, socialCharges: 645, payable: 421,
    socialOrganisms: 431, incomeTax: 4471, advanceRecovery: 422,
  }, 'Paie');
  const debit421 = lines.filter((l) => l.compteComptableId === 421)
    .reduce((s, l) => s + l.debit, 0);
  assert.equal(debit421, 10000);
  assert.equal(lines.filter((l) => l.compteComptableId === 641)
    .reduce((s, l) => s + l.debit, 0), 100000);
  assert.equal(lines.reduce((s, l) => s + l.debit, 0),
    lines.reduce((s, l) => s + l.credit, 0));
});

test('départ en cours de mois : prorata exact + indemnité congés', () => {
  const p = calculatePayslip({
    employee: { salaireBase: 310000, dateDepart: '2026-01-15' },
    month: 1, year: 2026, leave: { solde: 10 },
  });
  assert.equal(p.lines.find((l) => l.code === 'BASE').amount, 150000);
  assert.equal(p.depart.indemniteConges, 103333);
  assert.equal(p.brut, 253333);
});
