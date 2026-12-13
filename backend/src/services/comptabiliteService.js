import { db } from '../db.js';
import {
  journaux,
  ecritures,
  lignesEcritures,
  comptesComptables,
  comptesBancaires,
  parametresComptables,
  comptesAutomatiques,
  entreprises,
  clients,
} from '../schema.js';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { formatJournalEntryNumber } from './sequentialNumbering.js';
import { markClosedFiscalPeriodConflict } from './fiscalPeriodErrors.js';
import { buildCashSettlementEntryLines } from './cashDiscountAccounting.js';
import { ACCOUNTING_ACCOUNT_ROLES, ACCOUNTING_ACCOUNT_ROLE_BY_KEY, isPriceVarianceAccount } from './accountingAccountMappings.js';

const JOURNAL_CODES = {
  ACHATS: 'AC',
  VENTES: 'VT',
  BANQUE: 'BQ',
  CAISSE: 'CA',
  OD: 'OD'
};

const VALID_JOURNAL_TYPES = new Set(['achats', 'ventes', 'banque', 'caisse', 'od']);

const COMPTES_SYSCOHADA = {
  STOCK_MARCHANDISES: '31',
  CAPITAL_SOCIAL: '101',
  FOURNISSEURS: '401',
  FOURNISSEURS_FACTURES_NON_PARVENUES: '408',
  CLIENTS: '4111',
  CHEQUES_A_ENCAISSER: '5112',
  ACHATS_RETOUR: '609',
  PERSONNEL_AVANCES: '421',
  ETAT_TVA_DUE: '4434',
  ETAT_IMPOTS: '44',
  BANQUE: '52',
  // Compte bancaire précis du plan SYSCOHADA par défaut : la résolution par
  // préfixe '52' retournait le compte générique 52 (inséré avant 521),
  // donc les remboursements créditaient le 52 au lieu du 521.
  BANQUE_LOCALE: '521',
  CAISSE: '57',
  // Même piège côté caisse : le préfixe '57' retournait le compte
  // générique 57 avant le 571.
  CAISSE_PRINCIPALE: '571',
  ACHATS_MARCHANDISES: '601',
  COUT_VENTES_MARCHANDISES: '603',
  ACHATS_SERVICES: '61',
  AUTRES_CHARGES_EXTERNES: '62',
  CHARGES_PERSONNEL: '64',
  // Impôts et taxes : 63 en SYSCOHADA (le 64 est les charges de personnel).
  // Aucune écriture automatique ne l'utilise pour l'instant : les impôts et
  // taxes sont saisis comme dépenses, avec le compte choisi par catégorie.
  IMPOTS_TAXES: '63',
  VENTES_MARCHANDISES: '701',
  TVA_DEDUCTIBLE: '445',
  TVA_COLLECTEE: '443',
  ESCOMPTE_ACCORDE: '665',
  ESCOMPTE_OBTENU: '765',
  ECARTS_PRIX: '603'
};

const DEFAULT_ROLE_BY_ACCOUNT_NUMBER = new Map();
const ACCOUNT_ROLE_LABEL_BY_KEY = new Map(
  ACCOUNTING_ACCOUNT_ROLES.map((role) => [role.key, role.label]),
);
for (const role of ACCOUNTING_ACCOUNT_ROLES) {
  if (!DEFAULT_ROLE_BY_ACCOUNT_NUMBER.has(role.defaultNumber)) {
    DEFAULT_ROLE_BY_ACCOUNT_NUMBER.set(role.defaultNumber, role.key);
  }
}

export async function getOrCreateJournal(entrepriseId, code, nom, type, executor = db) {
  let journal = await executor.select().from(journaux)
    .where(and(eq(journaux.entrepriseId, entrepriseId), eq(journaux.code, code)))
    .limit(1);
  
  if (journal.length === 0) {
    const [newJournal] = await executor.insert(journaux).values({
      entrepriseId,
      code,
      nom,
      type,
      actif: true
    }).returning();
    return newJournal;
  }

  const existingJournal = journal[0];
  const existingType = String(existingJournal.type || '').trim().toLowerCase();
  if (!VALID_JOURNAL_TYPES.has(existingType)) {
    const requestedType = String(type || '').trim().toLowerCase();
    const repairedType = VALID_JOURNAL_TYPES.has(requestedType) ? requestedType : 'od';
    const [repairedJournal] = await executor.update(journaux).set({
      type: repairedType,
      updatedAt: new Date(),
    }).where(and(
      eq(journaux.id, existingJournal.id),
      eq(journaux.entrepriseId, entrepriseId),
    )).returning();
    return repairedJournal;
  }
  return existingJournal;
}

async function getMappedAccount(entrepriseId, roleKey, executor) {
  if (!roleKey) return null;
  const [company] = await executor.select({
    systemeComptable: entreprises.systemeComptable,
  }).from(entreprises).where(eq(entreprises.id, Number(entrepriseId))).limit(1);
  if (company?.systemeComptable !== 'PERSONNALISE') return null;

  const [mapping] = await executor.select({
    compteComptableId: comptesAutomatiques.compteComptableId,
  }).from(comptesAutomatiques).where(and(
    eq(comptesAutomatiques.entrepriseId, Number(entrepriseId)),
    eq(comptesAutomatiques.roleKey, roleKey),
  )).limit(1);
  const roleLabel = ACCOUNT_ROLE_LABEL_BY_KEY.get(roleKey) || roleKey;
  if (!mapping) {
    // Rôle optionnel non associé : repli sur le numéro SYSCOHADA par
    // défaut (comportement historique exact), jamais de blocage.
    if (ACCOUNTING_ACCOUNT_ROLE_BY_KEY.get(roleKey)?.optional) return null;
    throw new Error(`Le compte automatique « ${roleLabel} » n’est pas associé au plan personnalisé.`);
  }

  const [account] = await executor.select().from(comptesComptables).where(and(
    eq(comptesComptables.id, mapping.compteComptableId),
    eq(comptesComptables.entrepriseId, Number(entrepriseId)),
    eq(comptesComptables.actif, true),
  )).limit(1);
  if (!account) {
    throw new Error(`Le compte associé à « ${roleLabel} » est absent ou inactif.`);
  }
  return account;
}

// Compte associé par l'entreprise à un rôle automatique (plan
// PERSONNALISE), ou null en SYSCOHADA / rôle optionnel non associé.
// Exporté pour les chemins hors service central (clôture, clients,
// associations) afin qu'aucun compte ne soit imposé par le code.
export async function getMappedAutomaticAccount(entrepriseId, roleKey, executor = db) {
  return getMappedAccount(entrepriseId, roleKey, executor);
}

// Correspondances rôle -> id de compte pour une entreprise en plan
// personnalisé (objet vide sinon) : permet aux lectures du grand livre
// (tableau de bord, TVA) de suivre les comptes définis par l'utilisateur
// en plus des préfixes SYSCOHADA par défaut.
export async function getMappedAutomaticAccountIds(entrepriseId, executor = db) {
  const [company] = await executor.select({
    systemeComptable: entreprises.systemeComptable,
  }).from(entreprises).where(eq(entreprises.id, Number(entrepriseId))).limit(1);
  if (company?.systemeComptable !== 'PERSONNALISE') return {};
  const mappings = await executor.select({
    roleKey: comptesAutomatiques.roleKey,
    compteComptableId: comptesAutomatiques.compteComptableId,
  }).from(comptesAutomatiques)
    .where(eq(comptesAutomatiques.entrepriseId, Number(entrepriseId)));
  return Object.fromEntries(mappings.map((m) => [m.roleKey, Number(m.compteComptableId)]));
}

export async function getCompteByNumero(entrepriseId, numero, executor = db, roleKey) {
  const mapped = await getMappedAccount(
    entrepriseId,
    roleKey || DEFAULT_ROLE_BY_ACCOUNT_NUMBER.get(String(numero)),
    executor,
  );
  if (mapped) return mapped;
  const comptes = await executor.select().from(comptesComptables)
    .where(and(
      eq(comptesComptables.entrepriseId, entrepriseId),
      sql`${comptesComptables.numero} LIKE ${numero + '%'}`
    ))
    .limit(1);
  return comptes[0] || null;
}

export async function getCompteByNumeroExact(entrepriseId, numero, executor = db, roleKey) {
  const mapped = await getMappedAccount(
    entrepriseId,
    roleKey || DEFAULT_ROLE_BY_ACCOUNT_NUMBER.get(String(numero)),
    executor,
  );
  if (mapped) return mapped;
  const [compte] = await executor.select().from(comptesComptables)
    .where(and(
      eq(comptesComptables.entrepriseId, entrepriseId),
      eq(comptesComptables.numero, numero)
    ))
    .limit(1);
  return compte || null;
}

async function ensureChequeAccount(entrepriseId, executor = db) {
  let account = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.CHEQUES_A_ENCAISSER, executor);
  if (account) return account;
  const lockKey = `comptaorion:system-account:${entrepriseId}:${COMPTES_SYSCOHADA.CHEQUES_A_ENCAISSER}`;
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  account = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.CHEQUES_A_ENCAISSER, executor);
  if (account) return account;
  const [created] = await executor.insert(comptesComptables).values({
    entrepriseId,
    numero: COMPTES_SYSCOHADA.CHEQUES_A_ENCAISSER,
    nom: 'Chèques à encaisser',
    type: 'actif',
    classe: '5',
    actif: true,
  }).returning();
  return created;
}

export async function getCompteById(compteId, executor = db) {
  const [compte] = await executor.select().from(comptesComptables)
    .where(eq(comptesComptables.id, compteId));
  return compte;
}

async function getCompteCollectifClient(entrepriseId, clientId, executor = db) {
  if (clientId != null) {
    const [client] = await executor.select({
      compteComptableId: clients.compteComptableId,
    }).from(clients).where(and(
      eq(clients.id, Number(clientId)),
      eq(clients.entrepriseId, Number(entrepriseId)),
    )).limit(1);

    if (client?.compteComptableId) {
      const [account] = await executor.select().from(comptesComptables).where(and(
        eq(comptesComptables.id, Number(client.compteComptableId)),
        eq(comptesComptables.entrepriseId, Number(entrepriseId)),
        eq(comptesComptables.actif, true),
      )).limit(1);
      if (String(account?.numero) === '4111') {
        return await getMappedAccount(entrepriseId, 'customer', executor) || account;
      }
      if (String(account?.numero) === '4112') {
        return await getMappedAccount(entrepriseId, 'customer_services', executor) || account;
      }
      // Compte collectif défini par l'utilisateur sur la fiche client :
      // il est respecté tel quel, quel que soit son code.
      if (account) return account;
    }
  }

  // Les anciennes fiches sans affectation restent rattachées au compte biens.
  return getCompteByNumeroExact(entrepriseId, COMPTES_SYSCOHADA.CLIENTS, executor);
}

export async function getCompteTresorerie(entrepriseId, modePaiement, compteBancaireId, executor = db) {
  // Sans compte bancaire configuré, on résout d'abord le compte précis du
  // plan (521 / 571, ou le compte mappé au rôle « bank » / « cash » pour un
  // plan personnalisé) : la résolution par préfixe ('52%' / '57%') sans
  // ORDER BY retournait le compte générique 52 / 57, qui ne doit jamais
  // porter d'écriture — le préfixe ne reste qu'un repli pour les plans
  // sans compte 521 / 571.
  if (modePaiement === 'especes') {
    return (await getCompteByNumeroExact(entrepriseId, COMPTES_SYSCOHADA.CAISSE_PRINCIPALE, executor, 'cash'))
      || getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.CAISSE, executor);
  }

  if (!compteBancaireId) {
    return (await getCompteByNumeroExact(entrepriseId, COMPTES_SYSCOHADA.BANQUE_LOCALE, executor, 'bank'))
      || getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.BANQUE, executor);
  }

  const [bankAccount] = await executor.select({
    compteComptableId: comptesBancaires.compteComptableId,
  }).from(comptesBancaires).where(and(
    eq(comptesBancaires.id, Number(compteBancaireId)),
    eq(comptesBancaires.entrepriseId, Number(entrepriseId)),
    eq(comptesBancaires.actif, true),
  )).limit(1);

  if (!bankAccount?.compteComptableId) {
    throw new Error('Le compte de trésorerie sélectionné ne possède pas de compte comptable associé.');
  }

  const [account] = await executor.select().from(comptesComptables).where(and(
    eq(comptesComptables.id, bankAccount.compteComptableId),
    eq(comptesComptables.entrepriseId, Number(entrepriseId)),
  )).limit(1);

  if (!account) {
    throw new Error('Le compte comptable du compte de trésorerie est introuvable pour cette entreprise.');
  }

  return account;
}

export async function generateNumeroEcriture(entrepriseId, journal, dateEcriture, executor) {
  if (!executor) {
    throw new Error('La numérotation des écritures doit être exécutée dans une transaction.');
  }

  const journalInfo = typeof journal === 'string'
    ? (await executor.select().from(journaux).where(and(
        eq(journaux.entrepriseId, entrepriseId),
        eq(journaux.code, journal)
      )).limit(1))[0]
    : journal;
  if (!journalInfo?.id || !journalInfo.code) {
    throw new Error('Journal introuvable pour attribuer un numéro d’écriture.');
  }

  const rawDate = dateEcriture instanceof Date
    ? dateEcriture.toISOString()
    : String(dateEcriture || '');
  const dateValue = rawDate.slice(0, 10);
  const year = Number(dateValue.slice(0, 4));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue) || !Number.isInteger(year)) {
    throw new Error('Une date d’écriture valide est requise pour la numérotation.');
  }

  // Always lock the fiscal calendar before the numbering scope, matching closure
  // transactions and avoiding an inverse lock order during concurrent posting.
  const fiscalLockKey = `comptaorion:fiscal-write:${entrepriseId}:${year}`;
  await executor.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${fiscalLockKey}, 0))
  `);
  // The lock is scoped to tenant + journal + fiscal year and lives until the
  // surrounding transaction commits or rolls back.
  const lockKey = `comptaorion:ecritures:${entrepriseId}:${journalInfo.id}:${year}`;
  await executor.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
  `);

  const sequenceResult = await executor.execute(sql`
    INSERT INTO ecriture_sequences
      (entreprise_id, journal_id, exercice, derniere_sequence, updated_at)
    SELECT
      ${entrepriseId},
      ${journalInfo.id},
      ${year},
      COALESCE(MAX((regexp_match(numero_ecriture, '-([0-9]+)$'))[1]::integer), 0) + 1,
      NOW()
    FROM ecritures
    WHERE entreprise_id = ${entrepriseId}
      AND journal_id = ${journalInfo.id}
      AND date_ecriture >= ${`${year}-01-01`}
      AND date_ecriture < ${`${year + 1}-01-01`}
      AND numero_ecriture ~ '-[0-9]+$'
    ON CONFLICT (entreprise_id, journal_id, exercice)
    DO UPDATE SET
      derniere_sequence = GREATEST(
        ecriture_sequences.derniere_sequence,
        EXCLUDED.derniere_sequence - 1
      ) + 1,
      updated_at = NOW()
    RETURNING derniere_sequence
  `);
  const nextSequence = Number(sequenceResult.rows?.[0]?.derniere_sequence);
  if (!Number.isSafeInteger(nextSequence) || nextSequence <= 0) {
    throw new Error('La séquence comptable n’a pas pu être réservée.');
  }
  return formatJournalEntryNumber(journalInfo.code, year, nextSequence, journalInfo.type);
}

export async function createEcritureComptable(params) {
  const requestedExecutor = params.executor;
  if (!requestedExecutor || requestedExecutor === db) {
    return db.transaction((tx) => createEcritureComptable({ ...params, executor: tx }));
  }

  const {
    entrepriseId,
    journalCode,
    journalNom,
    journalType,
    dateEcriture,
    libelle,
    numeroPiece,
    lignes,
    sourceType = null,
    sourceId = null,
    executor = requestedExecutor
  } = params;

  const journal = await getOrCreateJournal(entrepriseId, journalCode, journalNom, journalType, executor);
  const numeroEcriture = await generateNumeroEcriture(entrepriseId, journal, dateEcriture, executor);

  const totalDebit = lignes.reduce((sum, l) => sum + parseFloat(l.debit || 0), 0);
  const totalCredit = lignes.reduce((sum, l) => sum + parseFloat(l.credit || 0), 0);

  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    throw new Error(`Écriture non équilibrée: Débit=${totalDebit}, Crédit=${totalCredit}`);
  }

  const [ecriture] = await executor.insert(ecritures).values({
    entrepriseId,
    journalId: journal.id,
    numeroEcriture,
    dateEcriture,
    libelle,
    numeroPiece,
    valide: true,
    totalDebit: totalDebit.toFixed(2),
    totalCredit: totalCredit.toFixed(2)
  }).returning().catch((error) => {
    throw markClosedFiscalPeriodConflict(error);
  });

  for (const ligne of lignes) {
    let compteId = ligne.compteComptableId;
    
    if (!compteId && ligne.numeroCompte) {
      const compte = await getCompteByNumero(entrepriseId, ligne.numeroCompte, executor);
      if (!compte) {
        console.warn(`Compte ${ligne.numeroCompte} non trouvé pour entreprise ${entrepriseId}`);
        continue;
      }
      compteId = compte.id;
    }

    if (compteId) {
      await executor.insert(lignesEcritures).values({
        ecritureId: ecriture.id,
        compteComptableId: compteId,
        debit: (parseFloat(ligne.debit) || 0).toFixed(2),
        credit: (parseFloat(ligne.credit) || 0).toFixed(2),
        libelle: ligne.libelle || libelle,
        entrepriseId
      });
    }
  }

  return ecriture;
}

export async function createEcritureReception(params) {
  const {
    entrepriseId,
    receptionNumero,
    dateReception,
    fournisseurNom,
    totalHT,
    executor = db
  } = params;

  const compteStock = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.STOCK_MARCHANDISES, executor);
  const compte408 = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS_FACTURES_NON_PARVENUES, executor);

  if (!compteStock || !compte408) {
    console.warn('Comptes comptables (31x ou 408) non configurés pour entreprise', entrepriseId);
    return null;
  }

  const ecrituresLignes = [
    {
      compteComptableId: compteStock.id,
      debit: totalHT,
      credit: 0,
      libelle: `Stock réceptionné - ${receptionNumero}`
    },
    {
      compteComptableId: compte408.id,
      debit: 0,
      credit: totalHT,
      libelle: `Fournisseur facture non parvenue - ${fournisseurNom}`
    }
  ];

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateReception,
    libelle: `Réception ${receptionNumero} - ${fournisseurNom}`,
    numeroPiece: receptionNumero,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

export async function createEcritureFactureAchat(params) {
  const {
    entrepriseId,
    numeroFacture,
    dateFacture,
    fournisseurNom,
    totalHT,
    totalTVA = 0,
    totalTTC,
    montantPending = 0,
    ecartPrix = 0,
    montantValorisationStock = 0,
    montantStockDirect = 0,
    compteEcartId = null,
    valide = true,
    executor = db
  } = params;

  const compte401 = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS, executor);
  if (!compte401) {
    throw new Error('Le compte fournisseur collectif 401 est requis pour comptabiliser une facture fournisseur.');
  }
  const compte408 = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS_FACTURES_NON_PARVENUES, executor);
  const compteTVA = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_DEDUCTIBLE, executor);
  let compteEcarts = null;
  if (compteEcartId != null) {
    [compteEcarts] = await executor.select().from(comptesComptables).where(and(
      eq(comptesComptables.id, Number(compteEcartId)),
      eq(comptesComptables.entrepriseId, Number(entrepriseId)),
      eq(comptesComptables.actif, true),
    )).limit(1);
    if (!compteEcarts || !isPriceVarianceAccount(compteEcarts)) {
      throw new Error('Le compte choisi pour les écarts est absent, inactif ou n’appartient pas à cette entreprise.');
    }
  } else {
    compteEcarts = await getCompteByNumero(
      entrepriseId,
      COMPTES_SYSCOHADA.ECARTS_PRIX,
      executor,
      'price_variances',
    );
  }
  const compteAchatsServices = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ACHATS_SERVICES, executor);
  const compteStock = Number(montantValorisationStock) !== 0 || Number(montantStockDirect) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.STOCK_MARCHANDISES, executor)
    : null;

  const ecrituresLignes = [];

  if (Number(montantPending) > 0 && !compte408) {
    throw new Error('Le compte 408 des factures non parvenues est requis pour rapprocher la facture fournisseur.');
  }
  if (Number(totalTVA) > 0 && !compteTVA) {
    throw new Error('Le compte de TVA déductible est requis pour comptabiliser la TVA de la facture fournisseur.');
  }
  if (Number(montantPending) > 0 && Number(ecartPrix) !== 0 && !compteEcarts) {
    throw new Error('Un compte comptable est requis pour enregistrer l’écart de prix fournisseur.');
  }

  if (montantPending > 0 && compte408) {
    ecrituresLignes.push({
      compteComptableId: compte408.id,
      debit: montantPending,
      credit: 0,
      libelle: `Régularisation facture non parvenue - ${numeroFacture}`
    });
  }

  if (Number(montantPending) <= 0 && Number(montantValorisationStock) !== 0) {
    throw new Error('Une correction de stock ne peut être passée sans réception en attente correspondante.');
  }

  const directStockAmount = Number(montantStockDirect || 0);
  if (Number(montantPending) > 0 && directStockAmount > 0) {
    throw new Error('Un achat direct ne peut pas être comptabilisé en même temps qu’une réception en attente.');
  }
  if (directStockAmount < 0 || directStockAmount > Number(totalHT) + 0.01) {
    throw new Error('Le montant de stock direct est incohérent avec le total HT de la facture.');
  }
  if (Number(montantPending) <= 0 && directStockAmount > 0) {
    if (!compteStock) {
      throw new Error('Le compte de stock (classe 31) est requis pour comptabiliser l’achat direct.');
    }
    ecrituresLignes.push({
      compteComptableId: compteStock.id,
      debit: directStockAmount,
      credit: 0,
      libelle: `Entrée de stock - ${numeroFacture}`
    });
  }

  if (Number(montantPending) > 0 && Number(montantValorisationStock) !== 0) {
    if (!compteStock) {
      throw new Error('Le compte de stock (classe 31) est requis pour comptabiliser la correction de valorisation.');
    }
    const adjustment = Number(montantValorisationStock);
    ecrituresLignes.push({
      compteComptableId: compteStock.id,
      debit: adjustment > 0 ? adjustment : 0,
      credit: adjustment < 0 ? Math.abs(adjustment) : 0,
      libelle: `Correction du coût du stock restant - ${numeroFacture}`
    });
  }

  if (Number(montantPending) > 0 && ecartPrix !== 0 && compteEcarts) {
    if (ecartPrix > 0) {
      ecrituresLignes.push({
        compteComptableId: compteEcarts.id,
        debit: Math.abs(ecartPrix),
        credit: 0,
        libelle: `Écart de prix défavorable - ${numeroFacture}`
      });
    } else {
      ecrituresLignes.push({
        compteComptableId: compteEcarts.id,
        debit: 0,
        credit: Math.abs(ecartPrix),
        libelle: `Écart de prix favorable - ${numeroFacture}`
      });
    }
  }

  if (Number(montantPending) <= 0) {
    const expenseAmount = Math.max(0, Number(totalHT) - directStockAmount);
    if (expenseAmount > 0) {
      if (!compteAchatsServices) {
        throw new Error('Le compte de transport/frais fournisseur (61) est requis pour les achats non stockés.');
      }
      ecrituresLignes.push({
        compteComptableId: compteAchatsServices.id,
        debit: expenseAmount,
        credit: 0,
        libelle: `Achats non stockés - ${numeroFacture}`
      });
    }
  }

  if (totalTVA > 0 && compteTVA) {
    ecrituresLignes.push({
      compteComptableId: compteTVA.id,
      debit: totalTVA,
      credit: 0,
      libelle: `TVA déductible - ${numeroFacture}`
    });
  }

  ecrituresLignes.push({
    compteComptableId: compte401.id,
    debit: 0,
    credit: totalTTC,
    libelle: `Fournisseur ${fournisseurNom} - ${numeroFacture}`
  });

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables configurés pour créer écriture facture achat');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateFacture,
    libelle: `Facture ${numeroFacture} - ${fournisseurNom}`,
    numeroPiece: numeroFacture,
    lignes: ecrituresLignes,
    valide,
    executor
  });
}

export async function createEcritureFactureVente(params) {
  const {
    entrepriseId,
    clientId,
    numeroFacture,
    dateFacture,
    clientNom,
    totalHT,
    totalTVA = 0,
    totalTTC,
    executor = db
  } = params;

  const compte411 = await getCompteCollectifClient(entrepriseId, clientId, executor);
  const compteVentes = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.VENTES_MARCHANDISES, executor);
  const compteTVA = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_COLLECTEE, executor);

  if (!compte411 || !compteVentes || (Number(totalTVA) > 0 && !compteTVA)) {
    console.warn('Comptes collectifs requis manquants pour créer une écriture de facture client');
    return null;
  }

  const ecrituresLignes = [];

  ecrituresLignes.push({
    compteComptableId: compte411.id,
    debit: totalTTC,
    credit: 0,
    libelle: `Client ${clientNom} - ${numeroFacture}`
  });

  if (compteVentes) {
    ecrituresLignes.push({
      compteComptableId: compteVentes.id,
      debit: 0,
      credit: totalHT,
      libelle: `Vente marchandises - ${numeroFacture}`
    });
  }

  if (totalTVA > 0 && compteTVA) {
    ecrituresLignes.push({
      compteComptableId: compteTVA.id,
      debit: 0,
      credit: totalTVA,
      libelle: `TVA collectée - ${numeroFacture}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables configurés pour créer écriture facture vente');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateFacture,
    libelle: `Facture ${numeroFacture} - ${clientNom}`,
    numeroPiece: numeroFacture,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

/**
 * Lignes de la contrepassation d'une facture de vente annulée à l'état
 * brouillon (exercice 2026, erreur E2). La création de la facture passe
 * l'écriture D 411 / C 701 + C 443 ; l'annulation doit l'effacer
 * exactement : D 701 / D 443 / C 411, pour les mêmes montants. Après
 * annulation, 701 et 443 reviennent à leur valeur d'avant la facture
 * (résultat et TVA non pollués). Fonction pure (sans base), testée dans
 * test/annulation-facture.test.js. Ce n'est pas un avoir (compte 709) :
 * une facture brouillon annulée n'a jamais existé commercialement, on
 * l'extourne au lieu de constater un retour de marchandises.
 */
export function lignesAnnulationFactureVente({
  compteClientId, compteVentesId, compteTvaId,
  totalHT, totalTVA, totalTTC, numeroFacture, clientNom,
}) {
  const lignes = [];
  if (Number(totalHT) > 0) {
    lignes.push({
      compteComptableId: compteVentesId,
      debit: Number(totalHT),
      credit: 0,
      libelle: `Annulation vente - ${numeroFacture}`,
    });
  }
  if (Number(totalTVA) > 0 && compteTvaId) {
    lignes.push({
      compteComptableId: compteTvaId,
      debit: Number(totalTVA),
      credit: 0,
      libelle: `Annulation TVA collectée - ${numeroFacture}`,
    });
  }
  lignes.push({
    compteComptableId: compteClientId,
    debit: 0,
    credit: Number(totalTTC),
    libelle: `Annulation facture client ${clientNom || ''} - ${numeroFacture}`,
  });
  return lignes;
}

/**
 * Écriture de contrepassation d'une facture de vente annulée (brouillon).
 * Mêmes comptes que l'écriture d'origine (collectif client du client,
 * 701, 443), même date que la facture pour corriger la TVA dans la même
 * période. Retourne null si un compte requis est absent : l'appelant
 * doit alors refuser l'annulation plutôt que de laisser la vente en
 * comptabilité. Le stock n'est pas touché : une facture brouillon n'a
 * jamais déclenché de sortie de stock (elle part à 'envoyee').
 */
export async function createEcritureAnnulationFactureVente({
  entrepriseId, clientId, numeroFacture, dateFacture, clientNom,
  totalHT, totalTVA = 0, totalTTC, executor = db,
}) {
  const compte411 = await getCompteCollectifClient(entrepriseId, clientId, executor);
  const compteVentes = await getCompteByNumero(
    entrepriseId, COMPTES_SYSCOHADA.VENTES_MARCHANDISES, executor,
  );
  const compteTVA = Number(totalTVA) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_COLLECTEE, executor)
    : null;
  if (!compte411 || !compteVentes || (Number(totalTVA) > 0 && !compteTVA)) {
    console.warn('Comptes requis manquants pour contre-passer une facture annulée');
    return null;
  }

  const lignes = lignesAnnulationFactureVente({
    compteClientId: compte411.id,
    compteVentesId: compteVentes.id,
    compteTvaId: compteTVA?.id,
    totalHT,
    totalTVA,
    totalTTC,
    numeroFacture,
    clientNom,
  });
  if (lignes.length < 2) {
    console.warn('Pas assez de lignes pour contre-passer une facture annulée');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateFacture,
    libelle: `Annulation facture ${numeroFacture} - ${clientNom || ''}`,
    numeroPiece: `${numeroFacture}-ANNUL`,
    lignes,
    valide: true,
    executor,
  });
}

export async function createEcritureCoutVente({
  entrepriseId,
  numeroFacture,
  dateFacture,
  montantCMV,
  executor = db,
}) {
  const amount = Math.round((Number(montantCMV) || 0) * 100) / 100;
  if (amount <= 0) return null;

  const compteCMV = await getCompteByNumero(
    entrepriseId,
    COMPTES_SYSCOHADA.COUT_VENTES_MARCHANDISES,
    executor
  );
  const compteStock = await getCompteByNumero(
    entrepriseId,
    COMPTES_SYSCOHADA.STOCK_MARCHANDISES,
    executor
  );
  if (!compteCMV || !compteStock) {
    throw new Error('Configurez les comptes de CMV (603) et de stock (31) avant de valider la vente.');
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateFacture,
    libelle: `Coût des marchandises vendues - ${numeroFacture}`,
    numeroPiece: `${numeroFacture}-CMV`,
    lignes: [
      {
        compteComptableId: compteCMV.id,
        debit: amount,
        credit: 0,
        libelle: `Coût des marchandises vendues - ${numeroFacture}`,
      },
      {
        compteComptableId: compteStock.id,
        debit: 0,
        credit: amount,
        libelle: `Sortie du stock - ${numeroFacture}`,
      },
    ],
    valide: true,
    executor,
  });
}

/**
 * Écriture d'ouverture de stock à la création d'un produit.
 * Débit 31 (stock) / Crédit 101 (capital) pour quantité × coût unitaire.
 * La contrepartie 101 est un choix produit : le stock initial est traité
 * comme un apport en nature au capital. Si les comptes 31 ou 101 sont
 * absents du plan comptable, l'écriture est ignorée (avertissement) et la
 * création du produit n'échoue pas.
 */
export async function createEcritureOuvertureStock({
  entrepriseId,
  produitId,
  produitNom,
  reference,
  montant,
  dateEcriture = null,
  executor = db,
}) {
  const amount = Math.round((Number(montant) || 0) * 100) / 100;
  if (amount <= 0) return null;

  // Les comptes ne sont JAMAIS imposés par le logiciel : chaque entreprise
  // définit ses propres comptes dans le paramétrage (rôles « stock » et
  // « contrepartie du stock d'ouverture »). En SYSCOHADA (défaut), on
  // retombe sur les numéros 31 et 101 ; en plan personnalisé, on utilise
  // le compte associé à chaque rôle. Une correspondance manquante ne doit
  // pas bloquer la création du produit : on avertit et on ne passe pas
  // l'écriture.
  let compteStock;
  let compteCapital;
  try {
    compteStock = await getCompteByNumero(
      entrepriseId,
      COMPTES_SYSCOHADA.STOCK_MARCHANDISES,
      executor,
      'stock',
    );
    compteCapital = await getCompteByNumero(
      entrepriseId,
      COMPTES_SYSCOHADA.CAPITAL_SOCIAL,
      executor,
      'opening_stock_counterpart',
    );
  } catch (error) {
    console.warn('Écriture d’ouverture de stock ignorée :', error.message, 'entreprise', entrepriseId);
    return null;
  }
  if (!compteStock || !compteCapital) {
    console.warn('Comptes du stock d’ouverture non configurés pour entreprise', entrepriseId);
    return null;
  }

  const numeroPiece = `OUV-STOCK-${reference || `PROD-${produitId}`}`;
  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.OD,
    journalNom: 'Journal des Opérations Diverses',
    journalType: 'od',
    dateEcriture: dateEcriture || new Date().toISOString().slice(0, 10),
    libelle: `Stock d'ouverture - ${produitNom}`,
    numeroPiece,
    lignes: [
      {
        compteComptableId: compteStock.id,
        debit: amount,
        credit: 0,
        libelle: `Stock d'ouverture - ${produitNom}`,
      },
      {
        compteComptableId: compteCapital.id,
        debit: 0,
        credit: amount,
        libelle: `Apport en stock - ${produitNom}`,
      },
    ],
    valide: true,
    executor,
  });
}

export async function createEcriturePaiementFournisseur(params) {
  const {
    entrepriseId,
    reference,
    datePaiement,
    fournisseurNom,
    montant,
    escompteHT = 0,
    modePaiement,
    compteBancaireId,
    executor = db
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';
  
  const compte401 = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS, executor);
  if (!compte401) {
    throw new Error('Le compte fournisseur collectif 401 est requis pour comptabiliser un paiement fournisseur.');
  }
  const compteTresorerie = await getCompteTresorerie(entrepriseId, modePaiement, compteBancaireId, executor);
  const discountHT = Number(escompteHT || 0);
  const discountAccount = discountHT > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ESCOMPTE_OBTENU, executor)
    : null;
  if (discountHT > 0 && !discountAccount) {
    throw new Error('Configurez le compte d’escomptes obtenus (765 par défaut) avant d’appliquer un escompte fournisseur.');
  }

  const ecrituresLignes = buildCashSettlementEntryLines({
    side: 'supplier',
    thirdPartyAccountId: compte401.id,
    treasuryAccountId: compteTresorerie?.id,
    discountAccountId: discountAccount?.id,
    paymentAmount: montant,
    discountHT,
    thirdPartyName: fournisseurNom,
    reference,
  });
  if (ecrituresLignes.length < 2 || Math.abs(
    ecrituresLignes.reduce((sum, line) => sum + Number(line.debit || 0), 0) -
    ecrituresLignes.reduce((sum, line) => sum + Number(line.credit || 0), 0)
  ) > 0.01) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement fournisseur');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Paiement ${fournisseurNom} - ${reference}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

export async function createEcriturePaiementClient(params) {
  const {
    entrepriseId,
    clientId,
    reference,
    datePaiement,
    clientNom,
    montant,
    escompteHT = 0,
    modePaiement,
    compteBancaireId,
    executor = db
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  const compte411 = await getCompteCollectifClient(entrepriseId, clientId, executor);
  if (!compte411) {
    throw new Error('Le compte collectif client 4111 ou 4112 est requis pour comptabiliser un encaissement.');
  }
  const compteTresorerie = modePaiement === 'cheque'
    ? await ensureChequeAccount(entrepriseId, executor)
    : await getCompteTresorerie(entrepriseId, modePaiement, compteBancaireId, executor);
  const discountHT = Number(escompteHT || 0);
  const discountAccount = discountHT > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ESCOMPTE_ACCORDE, executor)
    : null;
  if (discountHT > 0 && !discountAccount) {
    throw new Error('Configurez le compte d’escomptes accordés (665 par défaut) avant d’appliquer un escompte client.');
  }

  const ecrituresLignes = buildCashSettlementEntryLines({
    side: 'client',
    thirdPartyAccountId: compte411?.id,
    treasuryAccountId: compteTresorerie?.id,
    discountAccountId: discountAccount?.id,
    paymentAmount: montant,
    discountHT,
    thirdPartyName: clientNom,
    reference,
  });
  if (ecrituresLignes.length < 2 || Math.abs(
    ecrituresLignes.reduce((sum, line) => sum + Number(line.debit || 0), 0) -
    ecrituresLignes.reduce((sum, line) => sum + Number(line.credit || 0), 0)
  ) > 0.01) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement client');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Encaissement ${clientNom} - ${reference}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

export async function createEcritureAvoirClient({
  entrepriseId, clientId, numeroAvoir, dateAvoir, clientNom,
  totalHT, totalTVA, totalTTC, coutStock = 0, sourceId, executor = db,
}) {
  const clientAccount = await getCompteCollectifClient(entrepriseId, clientId, executor);
  const salesReturns = await getCompteByNumero(entrepriseId, '709', executor);
  const vatCollected = Number(totalTVA) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_COLLECTEE, executor)
    : null;
  const stock = Number(coutStock) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.STOCK_MARCHANDISES, executor)
    : null;
  const costOfGoods = Number(coutStock) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.COUT_VENTES_MARCHANDISES, executor)
    : null;
  if (!clientAccount || !salesReturns || (Number(totalTVA) > 0 && !vatCollected) ||
      (Number(coutStock) > 0 && (!stock || !costOfGoods))) {
    throw new Error('Configurez le compte client 4111/4112 et les comptes 709, 443, 31 et 603 avant de créer un avoir client.');
  }

  const lines = [
    { compteComptableId: salesReturns.id, debit: totalHT, credit: 0, libelle: `Retour marchandises - ${numeroAvoir}` },
  ];
  if (Number(totalTVA) > 0) {
    lines.push({ compteComptableId: vatCollected.id, debit: totalTVA, credit: 0, libelle: `Annulation TVA collectée - ${numeroAvoir}` });
  }
  lines.push({ compteComptableId: clientAccount.id, debit: 0, credit: totalTTC, libelle: `Avoir client ${clientNom} - ${numeroAvoir}` });
  if (Number(coutStock) > 0) {
    lines.push(
      { compteComptableId: stock.id, debit: coutStock, credit: 0, libelle: `Réintégration du stock retourné - ${numeroAvoir}` },
      { compteComptableId: costOfGoods.id, debit: 0, credit: coutStock, libelle: `Annulation du CMV - ${numeroAvoir}` }
    );
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateAvoir,
    libelle: `Avoir client ${clientNom} - ${numeroAvoir}`,
    numeroPiece: numeroAvoir,
    sourceType: 'note_credit',
    sourceId,
    lignes: lines,
    valide: true,
    executor,
  });
}

export async function createEcritureNoteDebitClient({
  entrepriseId, clientId, numeroNote, dateNote, clientNom,
  totalHT, totalTVA, totalTTC, sourceId, executor = db,
}) {
  const clientAccount = await getCompteCollectifClient(entrepriseId, clientId, executor);
  const sales = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.VENTES_MARCHANDISES, executor);
  const vatCollected = Number(totalTVA) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_COLLECTEE, executor)
    : null;
  if (!clientAccount || !sales || (Number(totalTVA) > 0 && !vatCollected)) {
    throw new Error('Configurez le compte client 4111/4112 et les comptes 701 et 443 avant de créer une note de débit client.');
  }
  const lines = [
    { compteComptableId: clientAccount.id, debit: totalTTC, credit: 0, libelle: `Note de débit client ${clientNom} - ${numeroNote}` },
    { compteComptableId: sales.id, debit: 0, credit: totalHT, libelle: `Ajustement de vente - ${numeroNote}` },
  ];
  if (vatCollected) {
    lines.push({ compteComptableId: vatCollected.id, debit: 0, credit: totalTVA, libelle: `TVA sur note de débit - ${numeroNote}` });
  }
  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.VENTES,
    journalNom: 'Journal des Ventes',
    journalType: 'ventes',
    dateEcriture: dateNote,
    libelle: `Note de débit client ${clientNom} - ${numeroNote}`,
    numeroPiece: numeroNote,
    sourceType: 'note_debit_client',
    sourceId,
    lignes: lines,
    valide: true,
    executor,
  });
}

export async function createEcritureAvoirFournisseur({
  entrepriseId, numeroAvoir, dateAvoir, fournisseurNom, totalHT, totalTVA,
  totalTTC, coutStock, fraisTransportNonRecuperable = 0, sourceId, executor = db,
}) {
  const supplier = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS, executor);
  const stock = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.STOCK_MARCHANDISES, executor);
  const transport = Number(fraisTransportNonRecuperable) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ACHATS_SERVICES, executor)
    : null;
  const achatAdjustment = Number(fraisTransportNonRecuperable) < 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ACHATS_RETOUR, executor)
    : null;
  const vatDeductible = Number(totalTVA) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_DEDUCTIBLE, executor)
    : null;
  if (!supplier || !stock || (Number(totalTVA) > 0 && !vatDeductible) ||
      (Number(fraisTransportNonRecuperable) > 0 && !transport) ||
      (Number(fraisTransportNonRecuperable) < 0 && !achatAdjustment)) {
    throw new Error('Configurez les comptes 401, 31, 445, 61 et 609 avant de créer un avoir fournisseur.');
  }

  const lines = [
    { compteComptableId: supplier.id, debit: totalTTC, credit: 0, libelle: `Avoir fournisseur ${fournisseurNom} - ${numeroAvoir}` },
  ];
  if (Number(fraisTransportNonRecuperable) > 0) {
    lines.push({ compteComptableId: transport.id, debit: fraisTransportNonRecuperable, credit: 0, libelle: `Transport non récupérable - ${numeroAvoir}` });
  }
  lines.push({ compteComptableId: stock.id, debit: 0, credit: coutStock, libelle: `Sortie de stock retourné - ${numeroAvoir}` });
  if (Number(totalTVA) > 0) {
    lines.push({ compteComptableId: vatDeductible.id, debit: 0, credit: totalTVA, libelle: `Annulation TVA déductible - ${numeroAvoir}` });
  }
  if (Number(fraisTransportNonRecuperable) < 0) {
    lines.push({ compteComptableId: achatAdjustment.id, debit: 0, credit: Math.abs(fraisTransportNonRecuperable), libelle: `Écart de coût sur retour fournisseur - ${numeroAvoir}` });
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateAvoir,
    libelle: `Avoir fournisseur ${fournisseurNom} - ${numeroAvoir}`,
    numeroPiece: numeroAvoir,
    sourceType: 'note_credit',
    sourceId,
    lignes: lines,
    valide: true,
    executor,
  });
}

export async function createEcritureAvoirQualiteFournisseur({
  entrepriseId, numeroAvoir, dateAvoir, fournisseurNom, totalHT, totalTVA,
  totalTTC, reductionStock = 0, reductionCoutVendu = 0, sourceId, executor = db,
}) {
  const supplier = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.FOURNISSEURS, executor);
  const stock = Number(reductionStock) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.STOCK_MARCHANDISES, executor)
    : null;
  const purchaseAdjustment = Number(reductionCoutVendu) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.ACHATS_RETOUR, executor)
    : null;
  const vatDeductible = Number(totalTVA) > 0
    ? await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.TVA_DEDUCTIBLE, executor)
    : null;
  if (!supplier || (Number(reductionStock) > 0 && !stock) ||
      (Number(reductionCoutVendu) > 0 && !purchaseAdjustment) ||
      (Number(totalTVA) > 0 && !vatDeductible)) {
    throw new Error('Configurez les comptes 401, 31, 609 et 445 avant de créer un avoir qualité fournisseur.');
  }
  const lines = [
    { compteComptableId: supplier.id, debit: totalTTC, credit: 0, libelle: `Avoir qualité fournisseur ${fournisseurNom} - ${numeroAvoir}` },
  ];
  if (stock) lines.push({
    compteComptableId: stock.id,
    debit: 0,
    credit: reductionStock,
    libelle: `Réduction de la valeur du stock restant - ${numeroAvoir}`,
  });
  if (purchaseAdjustment) lines.push({
    compteComptableId: purchaseAdjustment.id,
    debit: 0,
    credit: reductionCoutVendu,
    libelle: `Réduction du coût des articles déjà consommés - ${numeroAvoir}`,
  });
  if (vatDeductible) lines.push({
    compteComptableId: vatDeductible.id,
    debit: 0,
    credit: totalTVA,
    libelle: `Réduction de TVA déductible - ${numeroAvoir}`,
  });
  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.ACHATS,
    journalNom: 'Journal des Achats',
    journalType: 'achats',
    dateEcriture: dateAvoir,
    libelle: `Avoir qualité fournisseur ${fournisseurNom} - ${numeroAvoir}`,
    numeroPiece: numeroAvoir,
    sourceType: 'note_credit',
    sourceId,
    lignes: lines,
    valide: true,
    executor,
  });
}

export async function createEcritureEncaissementCheque({
  entrepriseId, reference, dateEncaissement, montant, compteBancaireId, sourceId, executor = db,
}) {
  const bank = await getCompteTresorerie(entrepriseId, 'banque', compteBancaireId, executor);
  const checks = await ensureChequeAccount(entrepriseId, executor);
  if (!bank || !checks) {
    throw new Error('Configurez le compte bancaire et le compte 5112 des chèques à encaisser.');
  }
  return createEcritureComptable({
    entrepriseId,
    journalCode: JOURNAL_CODES.BANQUE,
    journalNom: 'Journal de Banque',
    journalType: 'banque',
    dateEcriture: dateEncaissement,
    libelle: `Encaissement du chèque ${reference}`,
    numeroPiece: reference,
    sourceType: 'paiement_cheque',
    sourceId,
    lignes: [
      { compteComptableId: bank.id, debit: montant, credit: 0, libelle: `Dépôt du chèque ${reference}` },
      { compteComptableId: checks.id, debit: 0, credit: montant, libelle: `Transfert du compte 5112 - ${reference}` },
    ],
    valide: true,
    executor,
  });
}

export async function createEcritureChargeNoteFrais({
  entrepriseId,
  depenseId,
  dateDepense,
  description,
  montant,
  compteChargeId,
  executor = db,
}) {
  // Garde : une charge de montant nul ou invalide ne doit jamais produire
  // d'écriture (cas vécu : D 625 0 / C 421 0, charge jamais comptabilisée).
  // Vérifié avant tout accès base, pour que l'appelant reçoive une erreur
  // explicite au lieu d'une écriture silencieusement à zéro.
  const amount = Number(montant);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw Object.assign(new Error('Le montant de la charge doit être strictement positif.'), { status: 400 });
  }

  const tenantId = Number(entrepriseId);
  const [chargeAccount] = await executor.select().from(comptesComptables).where(and(
    eq(comptesComptables.id, Number(compteChargeId)),
    eq(comptesComptables.entrepriseId, tenantId),
    eq(comptesComptables.actif, true),
  )).limit(1);
  // Les notes de frais d’un salarié sont une dette envers le personnel; les factures fournisseurs utilisent le compte collectif 401.
  const employeeAdvanceAccount = await getCompteByNumero(
    tenantId,
    COMPTES_SYSCOHADA.PERSONNEL_AVANCES,
    executor,
    'employee_advances',
  );

  // Aucun code bloqué : le compte de la catégorie est celui défini par
  // l'entreprise (SYSCOHADA classe 6 par défaut, ou tout compte actif de
  // son plan personnalisé).
  if (!chargeAccount) {
    throw Object.assign(new Error('La catégorie doit être liée à un compte actif de cette entreprise.'), { status: 400 });
  }
  if (!employeeAdvanceAccount?.actif) {
    throw Object.assign(new Error('Le compte d’avances au personnel (421) est requis pour comptabiliser cette dépense.'), { status: 400 });
  }

  const reference = `DEP-${Number(depenseId)}`;
  const [existing] = await executor.select().from(ecritures).where(and(
    eq(ecritures.entrepriseId, tenantId),
    eq(ecritures.numeroPiece, reference),
  )).limit(1);
  if (existing) {
    throw Object.assign(new Error('Une écriture existe déjà pour cette dépense; vérifiez son historique avant de poursuivre.'), { status: 409 });
  }

  const lignes = [
    {
      compteComptableId: chargeAccount.id,
      debit: amount,
      credit: 0,
      libelle: description,
    },
    {
      compteComptableId: employeeAdvanceAccount.id,
      debit: 0,
      credit: amount,
      libelle: 'Dette envers l’employé pour dépense approuvée',
    },
  ];
  const ecriture = await createEcritureComptable({
    entrepriseId: tenantId,
    journalCode: JOURNAL_CODES.OD,
    journalNom: 'Journal des opérations diverses',
    journalType: 'OD',
    dateEcriture: new Date(dateDepense),
    libelle: `Charge approuvée - ${description}`,
    numeroPiece: reference,
    lignes,
    valide: true,
    executor,
  });

  return { ecriture, lignes };
}

export async function createEcritureDepense(params) {
  const {
    entrepriseId,
    reference,
    dateRemboursement,
    employeNom,
    description,
    montant,
    modePaiement,
    categorieCompte,
    compteBancaireId,
    executor = db
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  // Pour le remboursement d'une dépense employé:
  // - On débite le compte Personnel - Avances (421) pour solder l'avance faite par l'employé
  // - On crédite la trésorerie (521 ou 571) pour le décaissement
  // Note: La charge a déjà été comptabilisée lors de l'approbation de la dépense
  const compteAvance = await getCompteByNumero(entrepriseId, COMPTES_SYSCOHADA.PERSONNEL_AVANCES, executor);
  // La trésorerie passe par getCompteTresorerie : compte bancaire configuré
  // de l'entreprise quand un compteBancaireId est fourni, sinon le compte
  // précis 521 (virement) / 571 (espèces) — jamais le compte générique
  // 52 / 57, qui faussait le bilan (52 créditeur visible en dettes).
  const compteTresorerie = await getCompteTresorerie(entrepriseId, modePaiement, compteBancaireId, executor);

  const ecrituresLignes = [];

  if (compteAvance) {
    ecrituresLignes.push({
      compteComptableId: compteAvance.id,
      debit: montant,
      credit: 0,
      libelle: `Remboursement avance ${employeNom}`
    });
  }

  if (compteTresorerie) {
    ecrituresLignes.push({
      compteComptableId: compteTresorerie.id,
      debit: 0,
      credit: montant,
      libelle: `Décaissement remboursement ${employeNom}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture dépense');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: dateRemboursement,
    libelle: `Remboursement dépense ${employeNom} - ${description}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

export async function createEcriturePaiementImpot(params) {
  const {
    entrepriseId,
    reference,
    datePaiement,
    typeImpot,
    montant,
    periode,
    modePaiement = 'virement',
    compteBancaireId,
    executor = db
  } = params;

  const journalCode = modePaiement === 'especes' ? JOURNAL_CODES.CAISSE : JOURNAL_CODES.BANQUE;
  const journalNom = modePaiement === 'especes' ? 'Journal de Caisse' : 'Journal de Banque';

  // Pour TVA: débiter le compte 4434 (TVA due à l'État) pour solder la dette fiscale
  // Pour autres impôts: débiter le compte 44 (État et collectivités)
  // Résolution EXACTE (compte mappé au rôle pour un plan PERSONNALISE,
  // sinon 4434 / 44 SYSCOHADA) : le LIKE '44%' sans ORDER BY dépendait
  // de l'ordre d'insertion du plan — le même piège que le 52 / 57.
  const compteImpot = typeImpot === 'tva'
    ? await getCompteByNumeroExact(entrepriseId, COMPTES_SYSCOHADA.ETAT_TVA_DUE, executor, 'vat_payable')
    : await getCompteByNumeroExact(entrepriseId, COMPTES_SYSCOHADA.ETAT_IMPOTS, executor, 'tax_payable');

  // La trésorerie passe par getCompteTresorerie, comme le remboursement
  // de dépense (anomalie B, f71de5c) : compte bancaire configuré quand un
  // compteBancaireId est fourni, sinon le compte précis 521 (virement) /
  // 571 (espèces) — jamais le compte générique 52 / 57, que le LIKE
  // '52%' sans ORDER BY retournait et qui faussait le bilan (52
  // créditeur visible en dettes). Le préfixe ne reste qu'un repli pour
  // les plans sans compte 521 / 571.
  const compteTresorerie = await getCompteTresorerie(entrepriseId, modePaiement, compteBancaireId, executor);

  const ecrituresLignes = [];

  if (compteImpot) {
    ecrituresLignes.push({
      compteComptableId: compteImpot.id,
      debit: montant,
      credit: 0,
      libelle: `Paiement ${typeImpot.toUpperCase()} ${periode}`
    });
  }

  if (compteTresorerie) {
    ecrituresLignes.push({
      compteComptableId: compteTresorerie.id,
      debit: 0,
      credit: montant,
      libelle: `Règlement impôt ${typeImpot.toUpperCase()}`
    });
  }

  if (ecrituresLignes.length < 2) {
    console.warn('Pas assez de comptes comptables pour créer écriture paiement impôt');
    return null;
  }

  return createEcritureComptable({
    entrepriseId,
    journalCode,
    journalNom,
    journalType: modePaiement === 'especes' ? 'caisse' : 'banque',
    dateEcriture: datePaiement,
    libelle: `Paiement ${typeImpot.toUpperCase()} - ${periode}`,
    numeroPiece: reference,
    lignes: ecrituresLignes,
    valide: true,
    executor
  });
}

export default {
  JOURNAL_CODES,
  COMPTES_SYSCOHADA,
  getOrCreateJournal,
  getCompteByNumero,
  createEcritureComptable,
  createEcritureReception,
  createEcritureFactureAchat,
  createEcritureFactureVente,
  createEcriturePaiementFournisseur,
  createEcriturePaiementClient,
  createEcritureDepense,
  createEcriturePaiementImpot
};
