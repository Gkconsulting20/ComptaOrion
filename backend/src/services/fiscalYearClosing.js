// Fonctions pures de calcul de clôture (testées sans base) + clôture
// transactionnelle réutilisable (route POST /cloture-exercice ET seed de
// démonstration — une seule implémentation, pas de duplication).
import { and, desc, eq, like, lte, sql } from 'drizzle-orm';
import {
  comptesComptables,
  cloturesExercices,
  ecritures,
  journaux,
  lignesEcritures,
  entreprises,
} from '../schema.js';
import { generateNumeroEcriture, getMappedAutomaticAccount } from './comptabiliteService.js';
import { logAudit } from '../utils/auditLogger.js';

function dateOnly(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const match = String(value || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] || null;
}

function shiftDateByYears(value, years) {
  const normalized = dateOnly(value);
  if (!normalized) throw new Error('Les dates de l’exercice fiscal sont invalides.');
  const [year, month, day] = normalized.split('-').map(Number);
  const targetYear = year + years;
  const lastDay = new Date(Date.UTC(targetYear, month, 0)).getUTCDate();
  return `${targetYear}-${String(month).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

function addDays(value, days) {
  const normalized = dateOnly(value);
  if (!normalized) throw new Error('La date de fin de l’exercice est invalide.');
  const date = new Date(`${normalized}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function getFiscalPeriodForYear(fiscalStart, fiscalEnd, fiscalYear) {
  const start = dateOnly(fiscalStart);
  const end = dateOnly(fiscalEnd);
  const year = Number(fiscalYear);
  if (!start || !end || start >= end || !Number.isInteger(year) || year < 1900 || year > 9999) {
    throw new Error('L’exercice fiscal demandé ou ses dates sont invalides.');
  }

  const yearOffset = year - Number(start.slice(0, 4));
  const dateDebut = shiftDateByYears(start, yearOffset);
  const dateFin = shiftDateByYears(end, yearOffset);
  if (dateDebut >= dateFin) throw new Error('Les dates calculées de l’exercice fiscal sont invalides.');

  return {
    fiscalYear: year,
    dateDebut,
    dateFin,
    dateOuvertureSuivante: addDays(dateFin, 1),
    exerciceSuivant: year + 1
  };
}

function toCents(value) {
  const amount = Number(value || 0);
  if (!Number.isFinite(amount)) throw new Error('Un montant comptable est invalide.');
  return Math.round(amount * 100);
}

function fromCents(value) {
  return Number((value / 100).toFixed(2));
}

function accountClass(account) {
  return String(account.numero || '').charAt(0);
}

// Nature du compte définie par l'utilisateur (type charge/produit ou
// actif/passif/capitaux) : elle prime sur le premier chiffre du code,
// afin qu'un plan personnalisé (codes libres) se clôture correctement.
// Sans type exploitable, repli exact sur la classe SYSCOHADA historique
// (6/7 résultat, 1-5 bilan, 8 ignoré).
function accountNature(account) {
  const type = String(account.type || '').trim().toLowerCase();
  if (['charge', 'charges', 'expense', 'expenses'].includes(type)) return 'charge';
  if (['produit', 'produits', 'income', 'revenue', 'revenues'].includes(type)) return 'produit';
  if (['actif', 'passif', 'capitaux'].includes(type)) {
    // Classe 8 SYSCOHADA (soldes intermédiaires, type capitaux) :
    // comportement historique conservé, ces comptes ne sont pas repris.
    if (accountClass(account) === '8') return null;
    return 'bilan';
  }
  const classe = accountClass(account);
  if (classe === '6') return 'charge';
  if (classe === '7') return 'produit';
  if (['1', '2', '3', '4', '5'].includes(classe)) return 'bilan';
  return null;
}

export function calculateFiscalClosing(rows, period, resultAccount) {
  const profitAndLossAccounts = new Map();
  const balanceAccounts = new Map();

  for (const row of rows) {
    const movementDate = dateOnly(row.dateEcriture ?? row.date);
    if (!movementDate || movementDate > period.dateFin) continue;

    const account = {
      id: row.compteComptableId ?? row.accountId,
      numero: String(row.numero ?? row.accountNumber ?? ''),
      nom: row.nom ?? row.accountName ?? '',
      type: row.type ?? row.accountType ?? null,
      categorie: row.categorie ?? null,
    };
    const nature = accountNature(account);
    const signedCents = toCents(row.debit) - toCents(row.credit);

    if (nature === 'bilan'
      && movementDate >= (period.balanceStartDate || '0000-01-01')) {
      const existing = balanceAccounts.get(account.id) || { account, soldeCents: 0 };
      existing.soldeCents += signedCents;
      balanceAccounts.set(account.id, existing);
    } else if (['charge', 'produit'].includes(nature)
      && movementDate >= period.dateDebut
      && movementDate <= period.dateFin) {
      const existing = profitAndLossAccounts.get(account.id) || { account, soldeCents: 0 };
      existing.soldeCents += signedCents;
      profitAndLossAccounts.set(account.id, existing);
    }
  }

  const comptesCharges = [];
  const comptesProduits = [];
  let totalChargesCents = 0;
  let totalProduitsCents = 0;
  const lignesCloture = [];

  for (const { account, soldeCents } of profitAndLossAccounts.values()) {
    if (!soldeCents) continue;
    if (accountNature(account) === 'charge') {
      totalChargesCents += soldeCents;
      comptesCharges.push({ ...account, solde: fromCents(Math.abs(soldeCents)) });
    } else {
      totalProduitsCents -= soldeCents;
      comptesProduits.push({ ...account, solde: fromCents(Math.abs(soldeCents)) });
    }

    lignesCloture.push({
      compteComptableId: account.id,
      debitCents: soldeCents < 0 ? Math.abs(soldeCents) : 0,
      creditCents: soldeCents > 0 ? soldeCents : 0,
      libelle: `Solde compte ${account.numero} - ${account.nom}`
    });
  }

  const resultatNetCents = totalProduitsCents - totalChargesCents;
  // Compte de résultat défini par l'entreprise (rôles optionnels
  // result_profit / result_loss) ou défaut SYSCOHADA 120 / 129.
  const compteResultatNumero = resultAccount?.numero
    ? String(resultAccount.numero)
    : (resultatNetCents < 0 ? '129' : '120');
  let compteResultatOuverture = null;
  if (resultatNetCents !== 0) {
    if (resultAccount?.id) {
      lignesCloture.push({
        compteComptableId: resultAccount.id,
        debitCents: resultatNetCents < 0 ? Math.abs(resultatNetCents) : 0,
        creditCents: resultatNetCents > 0 ? resultatNetCents : 0,
        libelle: `Résultat de l’exercice ${period.fiscalYear}`
      });
      compteResultatOuverture = {
        account: resultAccount,
        soldeCents: -resultatNetCents
      };
    }
  }

  const soldesOuverture = new Map();
  for (const [accountId, balance] of balanceAccounts) {
    if (balance.soldeCents !== 0) soldesOuverture.set(accountId, balance);
  }
  if (compteResultatOuverture) {
    const existing = soldesOuverture.get(compteResultatOuverture.account.id)
      || { account: compteResultatOuverture.account, soldeCents: 0 };
    existing.soldeCents += compteResultatOuverture.soldeCents;
    if (existing.soldeCents) soldesOuverture.set(compteResultatOuverture.account.id, existing);
    else soldesOuverture.delete(compteResultatOuverture.account.id);
  }

  let totalDebitClotureCents = 0;
  let totalCreditClotureCents = 0;
  for (const line of lignesCloture) {
    totalDebitClotureCents += line.debitCents;
    totalCreditClotureCents += line.creditCents;
  }

  const lignesOuverture = [];
  let totalDebitOuvertureCents = 0;
  let totalCreditOuvertureCents = 0;
  for (const { account, soldeCents } of soldesOuverture.values()) {
    if (soldeCents > 0) totalDebitOuvertureCents += soldeCents;
    else totalCreditOuvertureCents += Math.abs(soldeCents);
    lignesOuverture.push({
      compteComptableId: account.id,
      debitCents: Math.max(soldeCents, 0),
      creditCents: Math.max(-soldeCents, 0),
      libelle: `Report à nouveau ${account.numero}`
    });
  }

  return {
    resultatNet: fromCents(resultatNetCents),
    resultatNetCents,
    typeResultat: resultatNetCents < 0 ? 'perte' : resultatNetCents > 0 ? 'benefice' : 'equilibre',
    compteResultatNumero,
    comptesResultat: {
      charges: comptesCharges.sort((a, b) => a.numero.localeCompare(b.numero)),
      produits: comptesProduits.sort((a, b) => a.numero.localeCompare(b.numero)),
      totalCharges: fromCents(totalChargesCents),
      totalProduits: fromCents(totalProduitsCents)
    },
    comptesBilan: [...balanceAccounts.values()]
      .filter(({ soldeCents }) => soldeCents !== 0)
      .sort((a, b) => a.account.numero.localeCompare(b.account.numero))
      .map(({ account, soldeCents }) => ({ ...account, solde: fromCents(soldeCents) })),
    lignesCloture,
    lignesOuverture,
    totalDebitClotureCents,
    totalCreditClotureCents,
    totalDebitOuvertureCents,
    totalCreditOuvertureCents
  };
}

// ---------------------------------------------------------------------------
// Clôture transactionnelle (extraite de routes/fiscal-year-closing.js,
// POST /, le 3 déc. 2026 — même code pour la route et pour le seed démo).
// Doit tourner DANS une transaction (executor = tx) : la route ouvre la
// sienne, le seed réutilise la transaction du seed. Ne jamais appeler hors
// transaction : generateNumeroEcriture l'exige.
// ---------------------------------------------------------------------------

function fiscalPeriodFor(entreprise, fiscalYear) {
  const start = entreprise.debutAnneeFiscale || `${fiscalYear}-01-01`;
  const end = entreprise.finAnneeFiscale || `${fiscalYear}-12-31`;
  return getFiscalPeriodForYear(start, end, fiscalYear);
}

function closingReferences(period, revision = 1) {
  const suffix = revision > 1 ? `-R${revision}` : '';
  return {
    close: `CLOTURE-${period.fiscalYear}${suffix}`,
    opening: `OUVERTURE-${period.exerciceSuivant}${suffix}`,
  };
}

async function lockFiscalPeriodWrites(executor, entrepriseId, dateDebut, dateFin) {
  const firstYear = Number(dateOnly(dateDebut).slice(0, 4));
  const lastYear = Number(dateOnly(dateFin).slice(0, 4));
  for (let year = firstYear; year <= lastYear; year += 1) {
    const key = `comptaorion:fiscal-write:${entrepriseId}:${year}`;
    await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
}

async function latestOpeningDate(executor, entrepriseId, dateDebut) {
  const [opening] = await executor.select({
    dateEcriture: ecritures.dateEcriture,
  }).from(ecritures)
    .innerJoin(journaux, eq(ecritures.journalId, journaux.id))
    .where(and(
      eq(ecritures.entrepriseId, entrepriseId),
      eq(journaux.entrepriseId, entrepriseId),
      eq(journaux.code, 'AN'),
      like(ecritures.numeroPiece, 'OUVERTURE-%'),
      lte(ecritures.dateEcriture, dateDebut),
    ))
    .orderBy(desc(ecritures.dateEcriture), desc(ecritures.id))
    .limit(1);
  return opening?.dateEcriture || null;
}

async function findLatestClosure(executor, entrepriseId, fiscalYear) {
  const [closure] = await executor.select().from(cloturesExercices).where(and(
    eq(cloturesExercices.entrepriseId, entrepriseId),
    eq(cloturesExercices.exercice, fiscalYear),
  )).orderBy(desc(cloturesExercices.revision)).limit(1);
  return closure || null;
}

async function findEarlierReopenedExercise(executor, entrepriseId, fiscalYear) {
  const result = await executor.execute(sql`
    SELECT c.exercice FROM clotures_exercices c
    WHERE c.entreprise_id = ${entrepriseId}
      AND c.exercice < ${fiscalYear}
      AND c.statut = 'reouvert'
      AND NOT EXISTS (
        SELECT 1 FROM clotures_exercices newer
        WHERE newer.entreprise_id = c.entreprise_id AND newer.exercice = c.exercice
          AND newer.revision > c.revision
      )
    ORDER BY c.exercice LIMIT 1
  `);
  return result.rows?.[0]?.exercice || null;
}

async function loadLedgerRows(executor, entrepriseId, dateFin, excludedEntryId = null) {
  const rows = await executor.select({
    dateEcriture: ecritures.dateEcriture,
    ecritureId: ecritures.id,
    compteComptableId: lignesEcritures.compteComptableId,
    numero: comptesComptables.numero,
    nom: comptesComptables.nom,
    type: comptesComptables.type,
    categorie: comptesComptables.categorie,
    debit: lignesEcritures.debit,
    credit: lignesEcritures.credit,
  })
    .from(lignesEcritures)
    .innerJoin(ecritures, eq(lignesEcritures.ecritureId, ecritures.id))
    .innerJoin(comptesComptables, eq(lignesEcritures.compteComptableId, comptesComptables.id))
    .where(and(
      eq(ecritures.entrepriseId, entrepriseId),
      eq(comptesComptables.entrepriseId, entrepriseId),
      lte(ecritures.dateEcriture, dateFin),
    ));
  return excludedEntryId
    ? rows.filter((row) => Number(row.ecritureId) !== Number(excludedEntryId))
    : rows;
}

async function findOrCreateResultAccount(executor, entrepriseId, numero) {
  let [account] = await executor.select().from(comptesComptables).where(and(
    eq(comptesComptables.entrepriseId, entrepriseId),
    eq(comptesComptables.numero, numero),
  )).limit(1);
  if (account) return account;

  [account] = await executor.insert(comptesComptables).values({
    entrepriseId,
    numero,
    nom: numero === '120' ? 'Résultat de l’exercice (bénéfice)' : 'Résultat de l’exercice (perte)',
    type: 'detail',
    categorie: 'Capitaux propres',
    actif: true,
  }).returning();
  return account;
}

function assertBalanced(lines, debitKey, creditKey, label) {
  const totals = lines.reduce((sum, line) => ({
    debit: sum.debit + line[debitKey],
    credit: sum.credit + line[creditKey],
  }), { debit: 0, credit: 0 });
  if (totals.debit !== totals.credit) {
    throw Object.assign(new Error(
      `${label} déséquilibrée : débit ${totals.debit} centimes, crédit ${totals.credit} centimes. Vérifiez les soldes avant de clôturer.`,
    ), { statusCode: 409 });
  }
  return totals;
}

function toEntryLines(entrepriseId, ecritureId, lines) {
  return lines.map((line) => ({
    entrepriseId,
    ecritureId,
    compteComptableId: line.compteComptableId,
    debit: (line.debitCents / 100).toFixed(2),
    credit: (line.creditCents / 100).toFixed(2),
    libelle: line.libelle,
  }));
}

async function createClosingEntry(executor, {
  entrepriseId,
  journal,
  date,
  libelle,
  numeroPiece,
  userId,
  lines,
}) {
  const numeroEcriture = await generateNumeroEcriture(
    entrepriseId,
    journal,
    new Date(`${date}T00:00:00.000Z`),
    executor,
  );
  const [entry] = await executor.insert(ecritures).values({
    entrepriseId,
    journalId: journal.id,
    numeroEcriture,
    dateEcriture: new Date(`${date}T00:00:00.000Z`),
    libelle,
    numeroPiece,
    valide: true,
    userId: userId || null,
  }).returning();

  if (lines.length) {
    await executor.insert(lignesEcritures).values(toEntryLines(entrepriseId, entry.id, lines));
  }
  return { entry, lineCount: lines.length };
}

/**
 * Clôture l'exercice `fiscalYear` d'une entreprise : écriture de clôture
 * (OD, au 31/12) + bilan d'ouverture (AN, au 01/01 suivant) + ligne
 * `clotures_exercices` (statut `ferme`). Les erreurs portent `statusCode`
 * quand la route doit le répercuter (déjà fermé 409, période non terminée
 * 400, écriture déséquilibrée 409). `audit` : { ipAddress, userAgent,
 * required } — si absent, aucune piste d'audit n'est écrite (cas du seed :
 * l'audit y est écrit avec required: false pour ne jamais faire échouer
 * la création de la démo).
 */
export async function closeFiscalYear(executor, {
  entrepriseId,
  fiscalYear,
  userId = null,
  audit = null,
} = {}) {
  const eid = Number(entrepriseId);
  const year = Number(fiscalYear);
  if (!Number.isSafeInteger(eid) || eid <= 0) {
    throw Object.assign(new Error('Identifiant d’entreprise invalide.'), { statusCode: 400 });
  }
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    throw Object.assign(new Error('Indiquez une année de début d’exercice valide.'), { statusCode: 400 });
  }

  const closureLockKey = `comptaorion:cloture:${eid}:${year}`;
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${closureLockKey}, 0))`);

  const [entreprise] = await executor.select({
    debutAnneeFiscale: entreprises.debutAnneeFiscale,
    finAnneeFiscale: entreprises.finAnneeFiscale,
  }).from(entreprises).where(eq(entreprises.id, eid)).limit(1);
  if (!entreprise) throw Object.assign(new Error('Entreprise non trouvée.'), { statusCode: 404 });

  const basePeriod = fiscalPeriodFor(entreprise, year);
  await lockFiscalPeriodWrites(executor, eid, basePeriod.dateDebut, basePeriod.dateOuvertureSuivante);
  const period = {
    ...basePeriod,
    balanceStartDate: await latestOpeningDate(executor, eid, basePeriod.dateDebut),
  };
  const latestClosure = await findLatestClosure(executor, eid, year);
  if (latestClosure?.statut === 'ferme') {
    throw Object.assign(new Error(
      `L’exercice ${year} est déjà fermé. Aucune nouvelle écriture n’a été créée.`,
    ), { statusCode: 409 });
  }
  const earlierReopened = await findEarlierReopenedExercise(executor, eid, year);
  if (earlierReopened) {
    throw Object.assign(new Error(
      `Reclôturez d’abord l’exercice ${earlierReopened}, qui a été réouvert, pour rétablir ses soldes d’ouverture.`,
    ), { statusCode: 409 });
  }
  const revision = Number(latestClosure?.revision || 0) + 1;
  const refs = closingReferences(period, revision);

  const today = new Date().toISOString().slice(0, 10);
  if (period.dateFin > today) {
    throw Object.assign(new Error(
      `La période se termine le ${period.dateFin}; elle ne peut pas encore être clôturée.`,
    ), { statusCode: 400 });
  }

  const excludedOpeningReversal = latestClosure?.statut === 'reouvert'
    ? latestClosure.ecritureContrepassationOuvertureId
    : null;
  const rows = await loadLedgerRows(executor, eid, period.dateFin, excludedOpeningReversal);
  const firstPass = calculateFiscalClosing(rows, period);
  const resultAccount = firstPass.resultatNet === 0
    ? null
    : (await getMappedAutomaticAccount(
        eid,
        firstPass.resultatNet < 0 ? 'result_loss' : 'result_profit',
        executor,
      )) || await findOrCreateResultAccount(executor, eid, firstPass.compteResultatNumero);
  const summary = calculateFiscalClosing(rows, period, resultAccount);
  assertBalanced(summary.lignesCloture, 'debitCents', 'creditCents', 'Écriture de clôture');
  assertBalanced(summary.lignesOuverture, 'debitCents', 'creditCents', 'Bilan d’ouverture');

  const [journalOD] = await executor.select().from(journaux).where(and(
    eq(journaux.entrepriseId, eid),
    eq(journaux.code, 'OD'),
  )).limit(1);
  const [journalAN] = await executor.select().from(journaux).where(and(
    eq(journaux.entrepriseId, eid),
    eq(journaux.code, 'AN'),
  )).limit(1);
  if (!journalOD || !journalAN) {
    throw Object.assign(new Error('Les journaux OD et AN doivent être configurés avant la clôture.'), { statusCode: 400 });
  }

  const closeEntry = await createClosingEntry(executor, {
    entrepriseId: eid,
    journal: journalOD,
    date: period.dateFin,
    libelle: `Clôture des comptes de résultat exercice ${year}`,
    numeroPiece: refs.close,
    userId,
    lines: summary.lignesCloture,
  });
  const openingEntry = await createClosingEntry(executor, {
    entrepriseId: eid,
    journal: journalAN,
    date: period.dateOuvertureSuivante,
    libelle: `Bilan d’ouverture exercice ${period.exerciceSuivant}`,
    numeroPiece: refs.opening,
    userId,
    lines: summary.lignesOuverture,
  });

  const [closureRecord] = await executor.insert(cloturesExercices).values({
    entrepriseId: eid,
    exercice: year,
    revision,
    dateDebut: period.dateDebut,
    dateFin: period.dateFin,
    dateOuvertureSuivante: period.dateOuvertureSuivante,
    statut: 'ferme',
    ecritureClotureId: closeEntry.entry.id,
    ecritureOuvertureId: openingEntry.entry.id,
    fermePar: Number.isSafeInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null,
    fermeLe: new Date(),
    updatedAt: new Date(),
  }).returning();

  if (audit) {
    await logAudit({
      entrepriseId: eid,
      userId: Number.isSafeInteger(Number(userId)) && Number(userId) > 0 ? Number(userId) : null,
      action: 'CLOTURE_EXERCICE',
      table: 'clotures_exercices',
      recordId: closureRecord.id,
      nouvelleValeur: {
        cloture: closureRecord,
        annee: year,
        dateDebut: period.dateDebut,
        dateFin: period.dateFin,
        resultatNet: summary.resultatNet,
        typeResultat: summary.typeResultat,
        compteResultat: summary.compteResultatNumero,
        ecritureCloture: closeEntry.entry.numeroEcriture,
        ecritureOuverture: openingEntry.entry.numeroEcriture,
      },
      description: `Clôture de l’exercice ${year} et ouverture de ${period.exerciceSuivant}`,
      ipAddress: audit.ipAddress || null,
      userAgent: audit.userAgent || null,
      executor,
      required: audit.required === true,
    });
  }

  return {
    success: true,
    message: `Exercice ${year} clôturé et exercice ${period.exerciceSuivant} ouvert.`,
    details: {
      revision,
      dateDebut: period.dateDebut,
      dateFin: period.dateFin,
      dateOuvertureSuivante: period.dateOuvertureSuivante,
      resultatNet: summary.resultatNet,
      typeResultat: summary.typeResultat,
      compteResultat: summary.compteResultatNumero,
      ecritureCloture: {
        numero: closeEntry.entry.numeroEcriture,
        lignes: closeEntry.lineCount,
      },
      ecritureOuverture: {
        numero: openingEntry.entry.numeroEcriture,
        lignes: openingEntry.lineCount,
        totalDebit: summary.totalDebitOuvertureCents / 100,
        totalCredit: summary.totalCreditOuvertureCents / 100,
      },
    },
  };
}
