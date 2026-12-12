// Persistance du module Paie : génération des bulletins, validation
// comptable (journal SA), paiement des salaires et annulation par
// contrepassation. Utilisé par routes/paie.js et par le seed de la
// démo fixe (même code, mêmes écritures).
import { and, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import {
  bulletinsPaie, comptesBancaires, comptesComptables, employes, entreprises,
  ecritures, journaux, lignesBulletin, lignesEcritures, paiementsPaie,
  parametresPaie, periodesPaie,
} from '../schema.js';
import {
  buildPayrollValidationLines, calculatePayslip, reverseEntryLines,
  sanitizePaieParameters, summarizePayslips,
} from './paieService.js';
import {
  createEcritureComptable, getCompteByNumeroExact, getCompteTresorerie,
} from './comptabiliteService.js';

export const PAIE_ACCOUNT_ROLES = [
  { key: 'remuneration', roleKey: 'personnel_remuneration', numero: '641', label: 'Rémunérations du personnel (641)' },
  { key: 'socialCharges', roleKey: 'personnel_social_charges', numero: '645', label: 'Charges de sécurité sociale (645)' },
  { key: 'payable', roleKey: 'personnel_payable', numero: '421', label: 'Personnel — rémunérations dues (421)' },
  { key: 'socialOrganisms', roleKey: 'social_organisms', numero: '431', label: 'Organismes sociaux CNSS/AMU (431)' },
  { key: 'incomeTax', roleKey: 'salary_income_tax', numero: '4471', fallbackNumero: '447', label: 'Impôt sur salaires IRPP (4471)' },
  { key: 'advanceRecovery', roleKey: 'personnel_advance_recovery', numero: '422', label: 'Avances et acomptes au personnel (422)' },
];

export function lastDayOfMonth(annee, mois) {
  return new Date(Date.UTC(annee, mois, 0)).toISOString().slice(0, 10);
}

export function periodLabel(annee, mois) {
  return `Paie ${String(mois).padStart(2, '0')}/${annee}`;
}

export async function getPaieSettings(executor, entrepriseId) {
  const [row] = await executor.select().from(parametresPaie)
    .where(eq(parametresPaie.entrepriseId, Number(entrepriseId))).limit(1);
  return {
    parametres: sanitizePaieParameters(row?.parametres || {}),
    numeroCnss: row?.numeroCnss || null,
    configured: Boolean(row),
  };
}

export function employeeSnapshot(employee) {
  return {
    id: employee.id,
    matricule: employee.matricule || null,
    nom: employee.nom,
    prenom: employee.prenom,
    numeroCnss: employee.numeroCNPS || employee.numeroCnss || null,
    poste: employee.poste || null,
    categorie: employee.categorie || null,
    departement: employee.departement || null,
    typeContrat: employee.typeContrat || null,
    dateEmbauche: employee.dateEmbauche || null,
    personnesACharge: Number(employee.personnesACharge) || 0,
    modePaiement: employee.modePaiement || 'virement',
  };
}

/**
 * Cumuls de l'année avant la période (méthode IRPP cumulative) : une
 * seule requête pour tous les employés, regroupée en mémoire.
 */
export async function priorYearToDate(executor, entrepriseId, annee, mois) {
  const rows = await executor.select({
    employeId: bulletinsPaie.employeId,
    brut: bulletinsPaie.brut,
    netAPayer: bulletinsPaie.netAPayer,
    irpp: bulletinsPaie.irpp,
    detail: bulletinsPaie.detail,
  }).from(bulletinsPaie)
    .innerJoin(periodesPaie, eq(bulletinsPaie.periodeId, periodesPaie.id))
    .where(and(
      eq(bulletinsPaie.entrepriseId, Number(entrepriseId)),
      eq(periodesPaie.annee, annee),
      lt(periodesPaie.mois, mois),
      ne(periodesPaie.statut, 'annulee'),
      ne(bulletinsPaie.statut, 'annulee'),
    ));
  const byEmployee = new Map();
  for (const row of rows) {
    const current = byEmployee.get(row.employeId) || {
      months: 0, netBeforeAllowance: 0, irppWithheld: 0, brut: 0, net: 0,
    };
    current.months += 1;
    current.netBeforeAllowance += Number(row.detail?.irppDetail?.netBeforeAllowance) || 0;
    current.irppWithheld += Number(row.irpp) || 0;
    current.brut += Number(row.brut) || 0;
    current.net += Number(row.netAPayer) || 0;
    byEmployee.set(row.employeId, current);
  }
  return byEmployee;
}

export function computeBulletinDetail(employee, parametres, annee, mois, adjustments, prior) {
  const payslip = calculatePayslip({
    employee: {
      ...employee,
      salaireBase: Number(employee.salaireBase) || 0,
      personnesACharge: Number(employee.personnesACharge) || 0,
    },
    adjustments: adjustments || [],
    parameters: parametres,
    month: mois,
    prior: prior || null,
  });
  const { parameters, ...detail } = payslip;
  return {
    payslip,
    detail: {
      ...detail,
      employee: employeeSnapshot(employee),
      periode: { annee, mois },
      cumuls: {
        brut: (prior?.brut || 0) + payslip.brut,
        net: (prior?.net || 0) + payslip.netAPayer,
        irpp: (prior?.irppWithheld || 0) + payslip.irpp,
        congesAcquisJours: payslip.leave.accruedDaysYearToDate,
        allocationCongesEstimee: Math.round(((prior?.brut || 0) + payslip.brut) / 12),
      },
    },
  };
}

async function upsertBulletin(tx, entrepriseId, periode, employee, parametres, adjustments, prior) {
  const { payslip, detail } = computeBulletinDetail(
    employee, parametres, periode.annee, periode.mois, adjustments, prior,
  );
  const values = {
    entrepriseId: Number(entrepriseId),
    periodeId: periode.id,
    employeId: employee.id,
    statut: periode.statut === 'brouillon' ? 'brouillon' : periode.statut,
    brut: payslip.brut.toFixed(2),
    netAPayer: payslip.netAPayer.toFixed(2),
    coutEmployeur: payslip.coutEmployeur.toFixed(2),
    cnssSalarie: payslip.cnss.employee.toFixed(2),
    cnssEmployeur: payslip.cnss.employer.toFixed(2),
    amuSalarie: payslip.amu.employee.toFixed(2),
    amuEmployeur: payslip.amu.employer.toFixed(2),
    irpp: payslip.irpp.toFixed(2),
    detail,
    ajustements: adjustments || [],
    updatedAt: new Date(),
  };
  const [existing] = await tx.select({ id: bulletinsPaie.id }).from(bulletinsPaie)
    .where(and(eq(bulletinsPaie.periodeId, periode.id), eq(bulletinsPaie.employeId, employee.id)))
    .limit(1);
  let bulletin;
  if (existing) {
    [bulletin] = await tx.update(bulletinsPaie).set(values)
      .where(eq(bulletinsPaie.id, existing.id)).returning();
    await tx.delete(lignesBulletin).where(eq(lignesBulletin.bulletinId, bulletin.id));
  } else {
    [bulletin] = await tx.insert(bulletinsPaie).values(values).returning();
  }
  if (payslip.lines.length > 0) {
    await tx.insert(lignesBulletin).values(payslip.lines.map((line, index) => ({
      entrepriseId: Number(entrepriseId),
      bulletinId: bulletin.id,
      ordre: index,
      code: line.code,
      label: line.label,
      type: line.type,
      base: line.base === null || line.base === undefined ? null : Number(line.base).toFixed(2),
      taux: line.rate === null || line.rate === undefined ? null : Number(line.rate).toFixed(3),
      quantite: line.quantity === null || line.quantity === undefined ? null : Number(line.quantity).toFixed(3),
      montant: Number(line.amount).toFixed(2),
    })));
  }
  return { bulletin, payslip };
}

/**
 * (Re)génère les bulletins d'une période en brouillon pour les employés
 * actifs, en préservant les ajustements déjà saisis par employé.
 */
export async function generatePeriodBulletins(tx, entrepriseId, periode) {
  if (periode.statut !== 'brouillon') {
    throw Object.assign(new Error('Seule une période en brouillon peut être (re)générée.'), { status: 409 });
  }
  const { parametres } = await getPaieSettings(tx, entrepriseId);
  const employees = await tx.select().from(employes)
    .where(and(eq(employes.entrepriseId, Number(entrepriseId)), eq(employes.actif, true)))
    .orderBy(employes.nom, employes.prenom);
  const existing = await tx.select().from(bulletinsPaie)
    .where(and(eq(bulletinsPaie.periodeId, periode.id), eq(bulletinsPaie.entrepriseId, Number(entrepriseId))));
  const adjustmentsByEmployee = new Map(existing.map((b) => [b.employeId, b.ajustements || []]));
  const activeIds = new Set(employees.map((e) => e.id));
  const stale = existing.filter((b) => !activeIds.has(b.employeId));
  if (stale.length > 0) {
    await tx.delete(lignesBulletin).where(inArray(lignesBulletin.bulletinId, stale.map((b) => b.id)));
    await tx.delete(bulletinsPaie).where(inArray(bulletinsPaie.id, stale.map((b) => b.id)));
  }
  const priors = await priorYearToDate(tx, entrepriseId, periode.annee, periode.mois);
  const payslips = [];
  const bulletins = [];
  for (const employee of employees) {
    const { bulletin, payslip } = await upsertBulletin(
      tx, entrepriseId, periode, employee, parametres,
      adjustmentsByEmployee.get(employee.id) || [], priors.get(employee.id),
    );
    bulletins.push(bulletin);
    payslips.push(payslip);
  }
  const totaux = summarizePayslips(payslips);
  const [updated] = await tx.update(periodesPaie).set({
    parametresSnapshot: parametres, totaux, updatedAt: new Date(),
  }).where(eq(periodesPaie.id, periode.id)).returning();
  return { periode: updated, bulletins, totaux };
}

/** Recalcule un bulletin après modification de ses ajustements. */
export async function recalculateBulletin(tx, entrepriseId, periode, bulletin, adjustments) {
  const [employee] = await tx.select().from(employes)
    .where(and(eq(employes.id, bulletin.employeId), eq(employes.entrepriseId, Number(entrepriseId))))
    .limit(1);
  if (!employee) throw Object.assign(new Error('Employé introuvable.'), { status: 404 });
  const parametres = periode.parametresSnapshot
    ? sanitizePaieParameters(periode.parametresSnapshot)
    : (await getPaieSettings(tx, entrepriseId)).parametres;
  const priors = await priorYearToDate(tx, entrepriseId, periode.annee, periode.mois);
  const { bulletin: updated } = await upsertBulletin(
    tx, entrepriseId, periode, employee, parametres, adjustments, priors.get(employee.id),
  );
  const all = await tx.select({ detail: bulletinsPaie.detail }).from(bulletinsPaie)
    .where(eq(bulletinsPaie.periodeId, periode.id));
  const totaux = summarizePayslips(all.map((row) => row.detail));
  await tx.update(periodesPaie).set({ totaux, updatedAt: new Date() })
    .where(eq(periodesPaie.id, periode.id));
  return { bulletin: updated, totaux };
}

/**
 * Résout TOUS les comptes de l'écriture avant d'écrire (createEcriture
 * Comptable saute silencieusement une ligne dont le compte est
 * introuvable : on échoue ici, avant, avec la liste des manquants).
 * Compte mappé par l'entreprise (plan personnalisé) sinon numéro
 * SYSCOHADA exact ; 447 en repli si 4471 absent.
 */
export async function resolvePayrollAccounts(tx, entrepriseId, totals) {
  const accounts = {};
  const missing = [];
  for (const role of PAIE_ACCOUNT_ROLES) {
    if (role.key === 'advanceRecovery' && !(totals.avances > 0)) {
      accounts[role.key] = null;
      continue;
    }
    let account = await getCompteByNumeroExact(entrepriseId, role.numero, tx, role.roleKey);
    if (!account && role.fallbackNumero) {
      account = await getCompteByNumeroExact(entrepriseId, role.fallbackNumero, tx, role.roleKey);
    }
    if (!account || account.actif === false) missing.push(role.label);
    else accounts[role.key] = account.id;
  }
  if (missing.length > 0) {
    throw Object.assign(new Error(
      `Comptes de paie introuvables ou inactifs dans votre plan comptable : ${missing.join(' ; ')}. `
      + 'Créez-les ou associez-les dans Paramètres → Comptes automatiques.',
    ), { status: 422 });
  }
  return accounts;
}

async function lockPeriod(tx, entrepriseId, periodeId) {
  const [periode] = await tx.select().from(periodesPaie)
    .where(and(eq(periodesPaie.id, Number(periodeId)), eq(periodesPaie.entrepriseId, Number(entrepriseId))))
    .for('update').limit(1);
  if (!periode) throw Object.assign(new Error('Période de paie introuvable.'), { status: 404 });
  return periode;
}

async function periodTotals(tx, periode) {
  const rows = await tx.select({ detail: bulletinsPaie.detail }).from(bulletinsPaie)
    .where(eq(bulletinsPaie.periodeId, periode.id));
  return { bulletins: rows, totaux: summarizePayslips(rows.map((row) => row.detail)) };
}

/** Validation : verrouille la période et passe l'écriture SA équilibrée. */
export async function validatePeriod(tx, entrepriseId, periodeId, userId = null) {
  const periode = await lockPeriod(tx, entrepriseId, periodeId);
  if (periode.statut !== 'brouillon') {
    throw Object.assign(new Error('Seule une période en brouillon peut être validée.'), { status: 409 });
  }
  const { bulletins, totaux } = await periodTotals(tx, periode);
  if (bulletins.length === 0) {
    throw Object.assign(new Error('Aucun bulletin à valider : ajoutez des employés actifs puis générez la paie.'), { status: 422 });
  }
  const accounts = await resolvePayrollAccounts(tx, entrepriseId, totaux);
  const label = periodLabel(periode.annee, periode.mois);
  const entry = await createEcritureComptable({
    entrepriseId: Number(entrepriseId),
    journalCode: 'SA',
    journalNom: 'Journal des Salaires',
    journalType: 'od',
    dateEcriture: lastDayOfMonth(periode.annee, periode.mois),
    libelle: `${label} — validation`,
    numeroPiece: `PAIE-${periode.annee}-${String(periode.mois).padStart(2, '0')}`,
    lignes: buildPayrollValidationLines(totaux, accounts, label),
    executor: tx,
  });
  if (userId) {
    await tx.update(ecritures).set({ userId }).where(eq(ecritures.id, entry.id));
  }
  const [updated] = await tx.update(periodesPaie).set({
    statut: 'validee', ecritureId: entry.id, totaux,
    valideeLe: new Date(), updatedAt: new Date(),
  }).where(eq(periodesPaie.id, periode.id)).returning();
  await tx.update(bulletinsPaie).set({ statut: 'validee', updatedAt: new Date() })
    .where(eq(bulletinsPaie.periodeId, periode.id));
  return { periode: updated, ecriture: entry, totaux };
}

/** Paiement des salaires : écriture séparée 421 → banque/caisse. */
export async function payPeriod(tx, entrepriseId, periodeId, {
  datePaiement, modePaiement = 'virement', compteBancaireId = null, userId = null,
} = {}) {
  const periode = await lockPeriod(tx, entrepriseId, periodeId);
  if (periode.statut !== 'validee') {
    throw Object.assign(new Error('Seule une période validée (non payée) peut être payée.'), { status: 409 });
  }
  const bulletins = await tx.select().from(bulletinsPaie)
    .where(eq(bulletinsPaie.periodeId, periode.id));
  const { totaux } = await periodTotals(tx, periode);
  const accounts = await resolvePayrollAccounts(tx, entrepriseId, totaux);

  let tresorerieAccount = null;
  let bankAccount = null;
  if (compteBancaireId) {
    [bankAccount] = await tx.select().from(comptesBancaires)
      .where(and(
        eq(comptesBancaires.id, Number(compteBancaireId)),
        eq(comptesBancaires.entrepriseId, Number(entrepriseId)),
        eq(comptesBancaires.actif, true),
      )).limit(1);
    if (!bankAccount?.compteComptableId) {
      throw Object.assign(new Error('Le compte de trésorerie sélectionné est introuvable ou sans compte comptable associé.'), { status: 422 });
    }
    [tresorerieAccount] = await tx.select().from(comptesComptables)
      .where(and(
        eq(comptesComptables.id, bankAccount.compteComptableId),
        eq(comptesComptables.entrepriseId, Number(entrepriseId)),
      )).limit(1);
    if (!tresorerieAccount) {
      throw Object.assign(new Error('Compte comptable du compte de trésorerie introuvable.'), { status: 422 });
    }
  } else {
    tresorerieAccount = await getCompteTresorerie(
      entrepriseId, modePaiement === 'especes' ? 'especes' : 'banque', null, tx,
    );
    if (!tresorerieAccount) {
      throw Object.assign(new Error('Aucun compte de banque/caisse (521/571 ou compte mappé) dans votre plan comptable.'), { status: 422 });
    }
  }
  const isCash = modePaiement === 'especes' || bankAccount?.type === 'caisse';
  const label = periodLabel(periode.annee, periode.mois);
  const entry = await createEcritureComptable({
    entrepriseId: Number(entrepriseId),
    journalCode: isCash ? 'CA' : 'BQ',
    journalNom: isCash ? 'Journal de caisse' : 'Journal de banque',
    journalType: isCash ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `${label} — paiement des salaires`,
    numeroPiece: `PAIE-${periode.annee}-${String(periode.mois).padStart(2, '0')}-PAY`,
    lignes: [
      { compteComptableId: accounts.payable, debit: totaux.netAPayer, credit: 0, libelle: `${label} — net versé au personnel` },
      { compteComptableId: tresorerieAccount.id, debit: 0, credit: totaux.netAPayer, libelle: `${label} — règlement des salaires` },
    ],
    executor: tx,
  });
  if (userId) await tx.update(ecritures).set({ userId }).where(eq(ecritures.id, entry.id));
  if (bulletins.length > 0) {
    await tx.insert(paiementsPaie).values(bulletins.map((bulletin) => ({
      entrepriseId: Number(entrepriseId),
      periodeId: periode.id,
      bulletinId: bulletin.id,
      employeId: bulletin.employeId,
      montant: Number(bulletin.netAPayer).toFixed(2),
      modePaiement,
      datePaiement,
      compteBancaireId: bankAccount?.id || null,
      ecritureId: entry.id,
      statut: 'paye',
      userId,
    })));
  }
  if (bankAccount) {
    await tx.update(comptesBancaires).set({
      soldeActuel: sql`${comptesBancaires.soldeActuel} - ${totaux.netAPayer}`,
      updatedAt: new Date(),
    }).where(eq(comptesBancaires.id, bankAccount.id));
  }
  const [updated] = await tx.update(periodesPaie).set({
    statut: 'payee', ecriturePaiementId: entry.id, datePaiement,
    payeeLe: new Date(), updatedAt: new Date(),
  }).where(eq(periodesPaie.id, periode.id)).returning();
  await tx.update(bulletinsPaie).set({ statut: 'payee', updatedAt: new Date() })
    .where(eq(bulletinsPaie.periodeId, periode.id));
  return { periode: updated, ecriture: entry, totaux };
}

async function reverseEntry(tx, entrepriseId, ecritureId, { dateEcriture, libelle, numeroPiece, userId }) {
  const [original] = await tx.select({
    id: ecritures.id, journalId: ecritures.journalId,
  }).from(ecritures)
    .where(and(eq(ecritures.id, ecritureId), eq(ecritures.entrepriseId, Number(entrepriseId))))
    .limit(1);
  if (!original) return null;
  const [journal] = await tx.select().from(journaux)
    .where(eq(journaux.id, original.journalId)).limit(1);
  const lines = await tx.select().from(lignesEcritures)
    .where(and(
      eq(lignesEcritures.ecritureId, ecritureId),
      eq(lignesEcritures.entrepriseId, Number(entrepriseId)),
    ));
  const entry = await createEcritureComptable({
    entrepriseId: Number(entrepriseId),
    journalCode: journal?.code || 'OD',
    journalNom: journal?.nom || 'Opérations diverses',
    journalType: journal?.type || 'od',
    dateEcriture,
    libelle,
    numeroPiece,
    lignes: reverseEntryLines(lines),
    executor: tx,
  });
  if (userId) await tx.update(ecritures).set({ userId }).where(eq(ecritures.id, entry.id));
  return entry;
}

/**
 * Annulation : brouillon → simple statut ; validée/payée →
 * contrepassation des écritures (jamais de suppression d'écriture
 * validée). Le solde du compte bancaire est restauré si le paiement
 * avait été imputé à un compte de trésorerie configuré.
 */
export async function cancelPeriod(tx, entrepriseId, periodeId, {
  motif = null, dateAnnulation = new Date().toISOString().slice(0, 10), userId = null,
} = {}) {
  const periode = await lockPeriod(tx, entrepriseId, periodeId);
  if (periode.statut === 'annulee') {
    throw Object.assign(new Error('Cette période est déjà annulée.'), { status: 409 });
  }
  const label = periodLabel(periode.annee, periode.mois);
  let contrepassation = null;
  let contrepassationPaiement = null;
  if (periode.ecriturePaiementId) {
    contrepassationPaiement = await reverseEntry(tx, entrepriseId, periode.ecriturePaiementId, {
      dateEcriture: dateAnnulation,
      libelle: `${label} — contrepassation du paiement des salaires`,
      numeroPiece: `PAIE-${periode.annee}-${String(periode.mois).padStart(2, '0')}-PAY-ANNUL`,
      userId,
    });
    const paiements = await tx.select().from(paiementsPaie)
      .where(and(eq(paiementsPaie.periodeId, periode.id), eq(paiementsPaie.statut, 'paye')));
    const byAccount = new Map();
    for (const paiement of paiements) {
      if (paiement.compteBancaireId) {
        byAccount.set(paiement.compteBancaireId,
          (byAccount.get(paiement.compteBancaireId) || 0) + Number(paiement.montant));
      }
    }
    for (const [compteBancaireId, montant] of byAccount) {
      await tx.update(comptesBancaires).set({
        soldeActuel: sql`${comptesBancaires.soldeActuel} + ${montant}`,
        updatedAt: new Date(),
      }).where(eq(comptesBancaires.id, compteBancaireId));
    }
    await tx.update(paiementsPaie).set({ statut: 'annule' })
      .where(eq(paiementsPaie.periodeId, periode.id));
  }
  if (periode.ecritureId) {
    contrepassation = await reverseEntry(tx, entrepriseId, periode.ecritureId, {
      dateEcriture: dateAnnulation,
      libelle: `${label} — contrepassation de la validation`,
      numeroPiece: `PAIE-${periode.annee}-${String(periode.mois).padStart(2, '0')}-ANNUL`,
      userId,
    });
  }
  const [updated] = await tx.update(periodesPaie).set({
    statut: 'annulee',
    ecritureContrepassationId: contrepassation?.id || null,
    motifAnnulation: motif ? String(motif).slice(0, 500) : null,
    totaux: {
      ...(periode.totaux || {}),
      annulation: {
        date: dateAnnulation,
        ecritureContrepassationPaiementId: contrepassationPaiement?.id || null,
      },
    },
    annuleeLe: new Date(),
    updatedAt: new Date(),
  }).where(eq(periodesPaie.id, periode.id)).returning();
  await tx.update(bulletinsPaie).set({ statut: 'annulee', updatedAt: new Date() })
    .where(eq(bulletinsPaie.periodeId, periode.id));
  return { periode: updated, contrepassation, contrepassationPaiement };
}

/** En-tête employeur pour bulletins/états (une requête). */
export async function employerHeader(executor, entrepriseId) {
  const [entreprise] = await executor.select({
    id: entreprises.id, nom: entreprises.nom, raisonSociale: entreprises.raisonSociale,
    adresse: entreprises.adresse, ville: entreprises.ville, pays: entreprises.pays,
    telephone: entreprises.telephone, email: entreprises.email,
    numeroTva: entreprises.numeroTva, registreCommerce: entreprises.registreCommerce,
  }).from(entreprises).where(eq(entreprises.id, Number(entrepriseId))).limit(1);
  const settings = await getPaieSettings(executor, entrepriseId);
  return { ...entreprise, numeroCnss: settings.numeroCnss };
}
