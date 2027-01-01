import express from 'express';
import { db } from '../db.js';
import {
  factures,
  paiements,
  facturesAchat,
  paiementsFournisseurs,
  fournisseurs,
  clients,
  stockParEntrepot,
  produits,
  mouvementsStock,
  factureItems,
  entreprises,
  ecritures,
  lignesEcritures,
  comptesComptables,
  valorisationsStock,
} from '../schema.js';
import { eq, and, gt, gte, lte, desc, sql, inArray, like, or, not } from 'drizzle-orm';
import {
  VALID_SALES_STATUSES,
  VALID_PURCHASE_STATUSES,
  calculateWeightedPaymentDelay,
  calculateCashConversionCycle,
  calculateCurrentInventoryValue,
  calculateGrossMargin,
  calculateWorkingCapitalDays,
  buildMonthlySalesSeries,
  countInclusiveDays,
  dateOnly,
  outstandingBalanceAt,
  sumMoney,
} from '../services/dashboardMetrics.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import { getMappedAutomaticAccountIds } from '../services/comptabiliteService.js';
import { findLatestActiveOpening, toDateOnly } from '../services/bilanService.js';
import { chargerPrevisionTresorerie } from '../services/tresoreriePrevisionnelle.js';

// Lectures du grand livre : préfixes SYSCOHADA par défaut OU comptes
// définis par l'entreprise en plan personnalisé (rôles automatiques).
// En SYSCOHADA, aucun mapping : les conditions sont inchangées.
async function mappedIdsForRoles(entrepriseId, roles, mapped = null) {
  // `mapped` pré-chargé une fois par requête (vitesse, 16 déc. 2026) :
  // chaque helper relisait le système comptable + les mappings, soit
  // jusqu’à 6 requêtes identiques pour un seul tableau de bord.
  const resolved = mapped ?? await getMappedAutomaticAccountIds(entrepriseId, db);
  return roles.map((role) => resolved[role]).filter((id) => Number.isSafeInteger(id) && id > 0);
}

// Mappings des comptes automatiques, lus une seule fois. En SYSCOHADA
// (cas général, connu dès le middleware d’accès), aucun mapping : zéro
// requête. En PERSONNALISE, une lecture des mappings.
async function loadMappedAccounts(req, entrepriseId) {
  const systeme = req?.entrepriseMeta?.systemeComptable;
  if (systeme && systeme !== 'PERSONNALISE') return {};
  return getMappedAutomaticAccountIds(entrepriseId, db);
}
function prefixOrMappedIds(prefixes, ids) {
  const conditions = prefixes.map((prefix) => like(comptesComptables.numero, `${prefix}%`));
  if (ids.length) conditions.push(inArray(comptesComptables.id, ids));
  return or(...conditions);
}

const router = express.Router();
const SALES_STATUS_VALUES = [...VALID_SALES_STATUSES];
const PURCHASE_STATUS_VALUES = [...VALID_PURCHASE_STATUSES];

// Fonction utilitaire pour obtenir dates de l'année fiscale par défaut (année civile)
function getDefaultFiscalYearDates() {
  const now = new Date();
  const debut = new Date(now.getFullYear(), 0, 1); // 1er janvier
  const fin = new Date(now.getFullYear(), 11, 31); // 31 décembre
  return { debut, fin };
}

// Fonction pour obtenir l'année fiscale de l'entreprise
async function getFiscalYearDatesForEntreprise(entrepriseId) {
  try {
    const entreprise = await db.query.entreprises.findFirst({
      where: eq(entreprises.id, entrepriseId)
    });
    
    if (entreprise && entreprise.debutAnneeFiscale && entreprise.finAnneeFiscale) {
      return {
        debut: new Date(entreprise.debutAnneeFiscale),
        fin: new Date(entreprise.finAnneeFiscale)
      };
    }
  } catch (error) {
    console.error('Erreur récupération année fiscale:', error.message);
  }
  
  // Fallback: année civile courante
  return getDefaultFiscalYearDates();
}

async function getDashboardPeriod(req, entrepriseId) {
  // Année fiscale déjà lue par le middleware d’accès : pas de requête en plus.
  const meta = req?.entrepriseMeta;
  const defaults = meta?.debutAnneeFiscale && meta?.finAnneeFiscale
    ? { debut: new Date(meta.debutAnneeFiscale), fin: new Date(meta.finAnneeFiscale) }
    : await getFiscalYearDatesForEntreprise(entrepriseId);
  const start = dateOnly(req.query.dateDebut || req.query.startDate || defaults.debut);
  const end = dateOnly(req.query.dateFin || req.query.endDate || defaults.fin);
  if (!start || !end || start > end) {
    throw Object.assign(new Error('La période sélectionnée est invalide.'), { status: 400 });
  }

  // La période demandée est utilisée telle quelle : plafonner à aujourd'hui
  // excluait les écritures datées après le jour courant dans le mois en cours
  // (ex. vente du 25, transport du 28 novembre) et faussait les KPI du mois.
  const effectiveEnd = end;
  return {
    start,
    end,
    effectiveEnd,
    days: countInclusiveDays(start, effectiveEnd),
  };
}

async function getCostOfSalesForInvoices(entrepriseId, salesInvoices, mapped = null) {
  if (!salesInvoices.length) return { cmv: 0, complete: true };
  const cmvAccountIds = await mappedIdsForRoles(entrepriseId, ['cost_of_goods_sold'], mapped);

  const invoiceIds = salesInvoices.map((invoice) => invoice.id);
  const pieces = salesInvoices
    .filter((invoice) => invoice.numeroFacture)
    .map((invoice) => `${invoice.numeroFacture}-CMV`);

  const [items, costRows] = await Promise.all([
    db.select({
      factureId: factureItems.factureId,
      produitId: factureItems.produitId,
    }).from(factureItems).where(and(
      eq(factureItems.entrepriseId, entrepriseId),
      inArray(factureItems.factureId, invoiceIds),
    )),
    pieces.length
      ? db.select({
        numeroPiece: ecritures.numeroPiece,
        montant: sql`COALESCE(SUM(${lignesEcritures.debit} - ${lignesEcritures.credit}), 0)`,
      })
        .from(ecritures)
        .innerJoin(lignesEcritures, eq(lignesEcritures.ecritureId, ecritures.id))
        .innerJoin(comptesComptables, eq(comptesComptables.id, lignesEcritures.compteComptableId))
        .where(and(
          eq(ecritures.entrepriseId, entrepriseId),
          inArray(ecritures.numeroPiece, pieces),
          prefixOrMappedIds(['603'], cmvAccountIds),
        ))
        .groupBy(ecritures.numeroPiece)
      : Promise.resolve([]),
  ]);

  const itemsByInvoice = new Map();
  for (const item of items) {
    const rows = itemsByInvoice.get(Number(item.factureId)) || [];
    rows.push(item);
    itemsByInvoice.set(Number(item.factureId), rows);
  }
  const costByPiece = new Map(costRows.map((row) => [row.numeroPiece, Number(row.montant || 0)]));

  let complete = true;
  let cmv = 0;
  for (const invoice of salesInvoices) {
    const invoiceItems = itemsByInvoice.get(Number(invoice.id)) || [];
    const piece = invoice.numeroFacture ? `${invoice.numeroFacture}-CMV` : null;
    const hasRecordedCost = piece ? costByPiece.has(piece) : false;
    const hasStockItems = invoiceItems.some((item) => item.produitId != null);
    if ((invoiceItems.length === 0 && Number(invoice.totalHT || 0) > 0 && !hasRecordedCost) ||
        (hasStockItems && !hasRecordedCost)) {
      complete = false;
    }
    if (hasRecordedCost) cmv += costByPiece.get(piece);
  }

  return { cmv: complete ? Math.round(cmv * 100) / 100 : null, complete };
}

async function getAccountedExpensesByAccount(entrepriseId, period) {
  const rows = await db.select({
    numeroCompte: comptesComptables.numero,
    nomCompte: comptesComptables.nom,
    montant: sql`COALESCE(SUM(${lignesEcritures.debit} - ${lignesEcritures.credit}), 0)`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(
      eq(ecritures.entrepriseId, Number(entrepriseId)),
      eq(ecritures.valide, true),
      gte(ecritures.dateEcriture, period.start),
      lte(ecritures.dateEcriture, period.effectiveEnd),
      or(like(comptesComptables.numero, '6%'), inArray(comptesComptables.type, ['charge', 'charges'])),
      // Écriture technique de clôture (CLOTURE-AAAA) : elle solde les comptes
      // de charges au 31/12 — ce n'est pas une charge de l'exercice, sinon
      // les dépenses d'un exercice clôturé tombent à 0.
      not(like(ecritures.numeroPiece, 'CLOTURE-%')),
    ))
    .groupBy(comptesComptables.numero, comptesComptables.nom)
    .orderBy(desc(sql`SUM(${lignesEcritures.debit} - ${lignesEcritures.credit})`));

  return rows.map((row) => ({ ...row, montant: Number(row.montant || 0) }));
}

async function getAccountedExpenseDetails(entrepriseId, period, numeroCompte = null) {
  const conditions = [
    eq(ecritures.entrepriseId, Number(entrepriseId)),
    eq(ecritures.valide, true),
    eq(lignesEcritures.entrepriseId, Number(entrepriseId)),
    eq(comptesComptables.entrepriseId, Number(entrepriseId)),
    gte(ecritures.dateEcriture, period.start),
    lte(ecritures.dateEcriture, period.effectiveEnd),
    or(like(comptesComptables.numero, '6%'), inArray(comptesComptables.type, ['charge', 'charges'])),
    // Même exclusion que les charges agrégées : l'écriture de clôture ne
    // doit pas apparaître dans le détail des dépenses.
    not(like(ecritures.numeroPiece, 'CLOTURE-%')),
  ];
  if (numeroCompte) conditions.push(eq(comptesComptables.numero, String(numeroCompte)));

  const rows = await db.select({
    id: lignesEcritures.id,
    ecritureId: ecritures.id,
    date: ecritures.dateEcriture,
    reference: ecritures.numeroPiece,
    description: lignesEcritures.libelle,
    numeroCompte: comptesComptables.numero,
    nomCompte: comptesComptables.nom,
    montant: sql`${lignesEcritures.debit} - ${lignesEcritures.credit}`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(...conditions))
    .orderBy(desc(ecritures.dateEcriture), desc(ecritures.id));

  return rows.map((row) => ({
    ...row,
    categorie: `${row.numeroCompte} — ${row.nomCompte}`,
    montant: Number(row.montant || 0),
  }));
}

// ---- Lecture du grand livre pour le tableau de bord ----
// Un commerçant qui saisit ses ventes au comptant par écritures manuelles
// (sans facture) voyait un tableau de bord à 0 : les ventes étaient lues
// dans la table factures, la trésorerie dans transactionsTresorerie (vide
// sans compte bancaire lié) et le stock dans les produits. Le grand livre
// est la source unique : les factures y passent aussi leurs écritures
// (411 / 701 / 443), donc pas de double comptage.
async function getLedgerSales(entrepriseId, period, mapped = null) {
  mapped = mapped ?? await getMappedAutomaticAccountIds(entrepriseId, db);
  const salesIds = [mapped.sales].filter(Boolean);
  const vatIds = [mapped.vat_collected].filter(Boolean);
  const rows = await db.select({
    compteId: comptesComptables.id,
    numeroCompte: comptesComptables.numero,
    montant: sql`COALESCE(SUM(${lignesEcritures.credit} - ${lignesEcritures.debit}), 0)`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(
      eq(ecritures.entrepriseId, Number(entrepriseId)),
      eq(ecritures.valide, true),
      gte(ecritures.dateEcriture, period.start),
      lte(ecritures.dateEcriture, period.effectiveEnd),
      prefixOrMappedIds(['70', '443'], [...salesIds, ...vatIds]),
      // L'écriture de clôture solde les comptes 70x : elle fausserait les
      // ventes lues dans le grand livre quand il n'y a pas de factures.
      not(like(ecritures.numeroPiece, 'CLOTURE-%')),
      // L'écriture d'ouverture reporte le solde de TVA (443) au 1er janvier :
      // elle fausserait les ventes TTC lues dans le grand livre.
      not(like(ecritures.numeroPiece, 'OUVERTURE-%')),
    ))
    .groupBy(comptesComptables.id, comptesComptables.numero);
  let ventesHT = 0;
  let tvaCollectee = 0;
  for (const row of rows) {
    const montant = Number(row.montant || 0);
    if (salesIds.includes(Number(row.compteId))) ventesHT += montant;
    else if (vatIds.includes(Number(row.compteId))) tvaCollectee += montant;
    else if (String(row.numeroCompte).startsWith('70')) ventesHT += montant;
    else if (String(row.numeroCompte).startsWith('443')) tvaCollectee += montant;
  }
  return { ventesHT, tvaCollectee, ventesTTC: ventesHT + tvaCollectee };
}

async function getLedgerCostOfSales(entrepriseId, period, mapped = null) {
  const cmvIds = await mappedIdsForRoles(entrepriseId, ['merchandise_purchases', 'cost_of_goods_sold'], mapped);
  // CMV d'après le grand livre : achats de marchandises (601) + variations (603).
  // Utilisé seulement quand aucune facture n'est comptabilisée sur la période
  // (les factures ont leur propre calcul de CMV par pièce).
  const rows = await db.select({
    montant: sql`COALESCE(SUM(${lignesEcritures.debit} - ${lignesEcritures.credit}), 0)`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(
      eq(ecritures.entrepriseId, Number(entrepriseId)),
      eq(ecritures.valide, true),
      gte(ecritures.dateEcriture, period.start),
      lte(ecritures.dateEcriture, period.effectiveEnd),
      prefixOrMappedIds(['601', '603'], cmvIds),
      // L'écriture de clôture solde le compte 603 : elle fausserait le CMV
      // lu dans le grand livre quand il n'y a pas de factures.
      not(like(ecritures.numeroPiece, 'CLOTURE-%')),
      // Par symétrie avec les ventes : l'écriture d'ouverture ne doit pas
      // entrer dans un flux de l'exercice.
      not(like(ecritures.numeroPiece, 'OUVERTURE-%')),
    ));
  return Number(rows[0]?.montant || 0);
}

async function getLedgerCashflow(entrepriseId, period, mapped = null) {
  const treasuryIds = await mappedIdsForRoles(entrepriseId, ['bank', 'cash', 'checks_to_deposit'], mapped);
  // Variation nette des comptes de trésorerie (51, 52, 57) sur la période.
  const rows = await db.select({
    montant: sql`COALESCE(SUM(${lignesEcritures.debit} - ${lignesEcritures.credit}), 0)`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(
      eq(ecritures.entrepriseId, Number(entrepriseId)),
      eq(ecritures.valide, true),
      gte(ecritures.dateEcriture, period.start),
      lte(ecritures.dateEcriture, period.effectiveEnd),
      prefixOrMappedIds(['51', '52', '57'], treasuryIds),
      // Écriture technique d'ouverture (OUVERTURE-AAAA) : elle reporte les
      // soldes de trésorerie au 1er janvier — ce n'est pas un flux de
      // l'exercice, sinon le cash-flow de l'année suivante reprend le report.
      not(like(ecritures.numeroPiece, 'OUVERTURE-%')),
    ));
  return Number(rows[0]?.montant || 0);
}

async function getLedgerStockValue(entrepriseId, period, mapped = null) {
  const stockIds = await mappedIdsForRoles(entrepriseId, ['stock'], mapped);
  // Solde du compte 31 (stocks) à la fin de la période — un solde cumulé,
  // pas un flux. Après une clôture, repartir de la dernière ouverture à
  // nouveaux active (comme le bilan) : sinon le report à nouveau double
  // le solde de l'exercice précédent.
  const opening = await findLatestActiveOpening(db, Number(entrepriseId), period.effectiveEnd);
  const openingCondition = opening
    ? or(
      eq(ecritures.id, opening.ecritureOuvertureId),
      gt(ecritures.dateEcriture, toDateOnly(opening.dateEcriture)),
    )
    : undefined;
  const rows = await db.select({
    montant: sql`COALESCE(SUM(${lignesEcritures.debit} - ${lignesEcritures.credit}), 0)`,
    lignes: sql`COUNT(*)`,
  }).from(ecritures)
    .innerJoin(lignesEcritures, and(
      eq(lignesEcritures.ecritureId, ecritures.id),
      eq(lignesEcritures.entrepriseId, ecritures.entrepriseId),
    ))
    .innerJoin(comptesComptables, and(
      eq(comptesComptables.id, lignesEcritures.compteComptableId),
      eq(comptesComptables.entrepriseId, lignesEcritures.entrepriseId),
    ))
    .where(and(
      eq(ecritures.entrepriseId, Number(entrepriseId)),
      eq(ecritures.valide, true),
      lte(ecritures.dateEcriture, period.effectiveEnd),
      prefixOrMappedIds(['31'], stockIds),
      openingCondition,
    ));
  return { value: Number(rows[0]?.montant || 0), hasLines: Number(rows[0]?.lignes || 0) > 0 };
}

// Dashboard global - tous les KPIs. Fonction partagée par /global et
// /overview (vitesse, 16 déc. 2026) : l’écran tableau de bord faisait
// 3 appels API parallèles, chacun repayant connexion Neon + contrôle
// d’accès + période, et /depenses-categories relisait les mêmes charges
// que /global. /overview sert les trois blocs en un seul appel.
// `shared.expenseAccountsPromise` permet de partager la lecture des
// charges entre les KPI et la répartition par catégorie.
async function computeDashboardGlobal(req, eId, period, shared = {}) {
    const [salesHistory, purchasesHistory, clientPaymentHistory, supplierPaymentHistory, allProducts, valuationLayers, mapped, clientsCount, fournisseursCount] = await Promise.all([
      db.select({
        id: factures.id,
        numeroFacture: factures.numeroFacture,
        statut: factures.statut,
        dateFacture: factures.dateFacture,
        totalHT: factures.totalHT,
        totalTTC: factures.totalTTC,
        soldeRestant: factures.soldeRestant,
      }).from(factures).where(and(
        eq(factures.entrepriseId, eId),
        lte(factures.dateFacture, period.effectiveEnd),
        inArray(factures.statut, SALES_STATUS_VALUES),
      )),
      db.select({
        id: facturesAchat.id,
        statut: facturesAchat.statut,
        dateFacture: facturesAchat.dateFacture,
        totalHT: facturesAchat.totalHT,
        totalTTC: facturesAchat.totalTTC,
        fournisseurId: facturesAchat.fournisseurId,
      }).from(facturesAchat).where(and(
        eq(facturesAchat.entrepriseId, eId),
        lte(facturesAchat.dateFacture, period.effectiveEnd),
        inArray(facturesAchat.statut, PURCHASE_STATUS_VALUES),
      )),
      db.select({
        factureId: paiements.factureId,
        montant: paiements.montant,
        datePaiement: paiements.datePaiement,
      }).from(paiements).where(and(
        eq(paiements.entrepriseId, eId),
        lte(paiements.datePaiement, period.effectiveEnd),
      )),
      db.select({
        factureId: paiementsFournisseurs.factureId,
        montant: paiementsFournisseurs.montant,
        datePaiement: paiementsFournisseurs.datePaiement,
      }).from(paiementsFournisseurs).where(and(
        eq(paiementsFournisseurs.entrepriseId, eId),
        lte(paiementsFournisseurs.datePaiement, period.effectiveEnd),
      )),
      // Colonnes utiles seulement (stock faible + valorisation).
      db.select({
        id: produits.id,
        reference: produits.reference,
        nom: produits.nom,
        quantite: produits.quantite,
        stockMinimum: produits.stockMinimum,
        coutMoyen: produits.coutMoyen,
        valorisationMethod: produits.valorisationMethod,
      }).from(produits).where(eq(produits.entrepriseId, eId)),
      db.select({
        produitId: valorisationsStock.produitId,
        quantite: valorisationsStock.quantite,
        coutTotal: valorisationsStock.coutTotal,
      }).from(valorisationsStock).where(eq(valorisationsStock.entrepriseId, eId)),
      loadMappedAccounts(req, eId),
      // Compteurs du tableau de bord (1er janv. 2027) : vrais nombres de
      // l'entreprise, pour ne pas confondre « 0 produit en stock faible »
      // avec « 0 produit au catalogue ».
      db.select({ nombre: sql`COUNT(*)` }).from(clients).where(eq(clients.entrepriseId, eId)),
      db.select({ nombre: sql`COUNT(*)` }).from(fournisseurs).where(eq(fournisseurs.entrepriseId, eId)),
    ]);
    const inPeriod = (date) => {
      const normalized = dateOnly(date);
      return normalized && normalized >= period.start && normalized <= period.effectiveEnd;
    };
    const ventesData = salesHistory.filter((invoice) => inPeriod(invoice.dateFacture));
    // Jour avant le début de période (stock d’ouverture pour le DIO).
    const jourAvantDebut = (() => {
      const debut = new Date(`${period.start}T00:00:00.000Z`);
      debut.setUTCDate(debut.getUTCDate() - 1);
      return debut.toISOString().slice(0, 10);
    })();
    // Deuxième vague EN PARALLÈLE (avant : 7 lectures séquentielles).
    // Ventes : le grand livre fait foi. Quand aucune facture n'est comptabilisée
    // sur la période (ventes saisies par écritures manuelles), les ventes sont
    // lues dans le journal des ventes (comptes 70x + TVA 443) ; sinon on garde
    // le calcul par factures pour rester cohérent avec le CMV par facture.
    const [expenseAccounts, salesCost, ledgerCashflow, planCapabilities, ledgerStock, stockOuverture] = await Promise.all([
      shared.expenseAccountsPromise ?? getAccountedExpensesByAccount(eId, period),
      (async () => {
        if (ventesData.length > 0) {
          return {
            ventesMois: sumMoney(ventesData, 'totalTTC'),
            ventesHT: sumMoney(ventesData, 'totalHT'),
            costOfSales: await getCostOfSalesForInvoices(eId, ventesData, mapped),
          };
        }
        const [ledgerSales, ledgerCmv] = await Promise.all([
          getLedgerSales(eId, period, mapped),
          getLedgerCostOfSales(eId, period, mapped),
        ]);
        return {
          ventesMois: Math.round(ledgerSales.ventesTTC * 100) / 100,
          ventesHT: Math.round(ledgerSales.ventesHT * 100) / 100,
          costOfSales: { cmv: Math.round(ledgerCmv * 100) / 100, complete: true },
        };
      })(),
      // Trésorerie : variation nette des comptes 51/52/57 d'après le grand livre
      // (remplace la lecture de transactionsTresorerie, vide sans compte bancaire lié
      // et jamais synchronisée pour le journal de caisse).
      getLedgerCashflow(eId, period, mapped),
      getPlanCapabilities(db, eId, { cache: false }),
      // Stock : solde du compte 31 d'après le grand livre (clôture de période
      // et veille d’ouverture pour le DIO).
      getLedgerStockValue(eId, period, mapped),
      getLedgerStockValue(eId, { effectiveEnd: jourAvantDebut }, mapped),
    ]);
    const { ventesMois, ventesHT, costOfSales } = salesCost;
    const depensesMois = expenseAccounts.reduce((sum, account) => sum + account.montant, 0);

    // Factures en retard (statut = 'retard') - dans la période sélectionnée
    const facturesRetard = ventesData.filter((invoice) => invoice.statut === 'retard');
    const facturesRetardTotal = facturesRetard.length;
    const montantRetard = facturesRetard.reduce((sum, invoice) => sum + Math.max(0, Number(invoice.soldeRestant || 0)), 0);

    // Stock faible (quantité < seuil minimum)
    const produitsFaibles = allProducts.filter((product) =>
      Number(product.quantite || 0) < Number(product.stockMinimum || 0)
    );

    const grossMargin = calculateGrossMargin(ventesHT, costOfSales.cmv, costOfSales.complete);
    const cashflow = Math.round(ledgerCashflow * 100) / 100;
    const dso = calculateWeightedPaymentDelay(salesHistory, clientPaymentHistory);
    const dpo = calculateWeightedPaymentDelay(purchasesHistory, supplierPaymentHistory);
    const inventoryValue = calculateCurrentInventoryValue(allProducts, valuationLayers, {
      manualCosting: !planCapabilities.automaticCosting,
    });
    // Stock : solde du compte 31 d'après le grand livre quand il existe,
    // sinon valorisation des produits (comportement historique).
    const valeurStock = ledgerStock.hasLines
      ? Math.round(ledgerStock.value * 100) / 100
      : inventoryValue.value;
    const valeurStockDisponible = ledgerStock.hasLines ? true : inventoryValue.complete;

    // DIO : stock moyen de la période (solde du compte 31 à l'ouverture et
    // à la clôture, d'après le grand livre) rapporté au CMV.
    // Sans CMV établi sur la période, le DIO reste indisponible (null).
    const dio = calculateWorkingCapitalDays(
      stockOuverture.value,
      ledgerStock.value,
      costOfSales.complete ? costOfSales.cmv : null,
      period.days,
    );
    const ccc = calculateCashConversionCycle(dso, dio, dpo);

    return { expenseAccounts, kpis: {
      ventesMois: ventesMois.toFixed(2),
      depensesMois: depensesMois.toFixed(2),
      facturesEnRetard: {
        nombre: facturesRetardTotal,
        montant: montantRetard.toFixed(2)
      },
      stockFaible: {
        nombre: produitsFaibles.length,
        produits: produitsFaibles.slice(0, 5)
      },
      compteurs: {
        produits: allProducts.length,
        clients: Number(clientsCount[0]?.nombre || 0),
        fournisseurs: Number(fournisseursCount[0]?.nombre || 0),
        factures: salesHistory.length + purchasesHistory.length,
      },
      margeBrute: grossMargin.marginPercent,
      cmv: grossMargin.cmv,
      cmvDisponible: costOfSales.complete,
      ventesHT: Math.round(ventesHT * 100) / 100,
      cashflow: cashflow.toFixed(2),
      cashflowDefinition: 'Variation nette des comptes de trésorerie (51, 52, 57) sur la période, d’après le grand livre',
      dateRange: { debut: period.start, fin: period.end },
      dso,
      dpo,
      dio,
      ccc,
      valeurStock,
      valeurStockDisponible,
      dioIndisponibleRaison: dio == null ? 'Stock moyen ou CMV non disponible sur la période.' : null,
    } };
}

async function computeMonthlySales(eId, period) {
  const monthKey = sql`to_char(${factures.dateFacture}::timestamp, 'YYYY-MM')`;
  const monthlyTotals = await db.select({
    month: monthKey,
    total: sql`COALESCE(SUM(${factures.totalTTC}), 0)`,
  }).from(factures).where(and(
    eq(factures.entrepriseId, eId),
    gte(factures.dateFacture, period.start),
    lte(factures.dateFacture, period.effectiveEnd),
    inArray(factures.statut, SALES_STATUS_VALUES),
  )).groupBy(monthKey);
  return buildMonthlySalesSeries(period.start, period.effectiveEnd, monthlyTotals);
}

function expenseCategoriesPayload(accounts) {
  return accounts.map((account) => ({
    categorie: `${account.numeroCompte} — ${account.nomCompte}`,
    numeroCompte: account.numeroCompte,
    montant: account.montant.toFixed(2),
  }));
}

router.get('/global', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) {
      return res.status(401).json({ error: 'Authentification requise' });
    }
    const period = await getDashboardPeriod(req, eId);
    const { kpis } = await computeDashboardGlobal(req, eId, period);
    res.json(kpis);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Écran tableau de bord en UN appel : KPI + ventes mensuelles +
// dépenses par catégorie, période et charges lues une seule fois.
router.get('/overview', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) {
      return res.status(401).json({ error: 'Authentification requise' });
    }
    const period = await getDashboardPeriod(req, eId);
    const expenseAccountsPromise = getAccountedExpensesByAccount(eId, period);
    // Trésorerie prévisionnelle 30 jours (lot 7) dans le MÊME appel,
    // en parallèle : aucun aller-retour de plus pour l'écran.
    const [{ kpis, expenseAccounts }, ventesMensuelles, tresoreriePrevisionnelle] = await Promise.all([
      computeDashboardGlobal(req, eId, period, { expenseAccountsPromise }),
      computeMonthlySales(eId, period),
      chargerPrevisionTresorerie(db, eId),
    ]);
    res.json({
      kpis,
      ventesMensuelles,
      depensesCategories: expenseCategoriesPayload(expenseAccounts),
      tresoreriePrevisionnelle,
    });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Ventes par mois (dans la période sélectionnée)
router.get('/ventes-mensuelles', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    res.json(await computeMonthlySales(eId, period));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Répartition dépenses par catégorie (dans la période sélectionnée)
router.get('/depenses-categories', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    const accounts = await getAccountedExpensesByAccount(eId, period);
    res.json(expenseCategoriesPayload(accounts));
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// KPIs avancés
router.get('/kpis', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });

    // Délai paiement client (jours entre facture et paiement)
    const factulesClients = await db.query.factures.findMany({
      where: eq(factures.entrepriseId, eId)
    });
    const paiementsClients = await db.query.paiements.findMany({
      where: eq(paiements.entrepriseId, eId)
    });

    const delaiPaiementClient = calculateWeightedPaymentDelay(factulesClients, paiementsClients);

    // Délai paiement fournisseur
    const facturesFournisseurs = await db.query.facturesAchat.findMany({
      where: eq(facturesAchat.entrepriseId, eId)
    });
    const paiementsFournisseurs_data = await db.query.paiementsFournisseurs.findMany({
      where: eq(paiementsFournisseurs.entrepriseId, eId)
    });

    const delaiPaiementFournisseur = calculateWeightedPaymentDelay(facturesFournisseurs, paiementsFournisseurs_data);

    res.json({
      delaiPaiementClient,
      delaiPaiementFournisseur,
      nombreFacturesEnCours: factulesClients.filter(f => f.statut !== 'payee').length,
      nombreFacturesRetard: factulesClients.filter(f => f.statut === 'retard').length
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// =====================
// DRILL-DOWN ENDPOINTS
// =====================

// Détail ventes de la période
router.get('/detail/ventes', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId || isNaN(eId)) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    const ventesData = await db.query.factures.findMany({
      where: and(
        eq(factures.entrepriseId, eId),
        gte(factures.dateFacture, period.start),
        lte(factures.dateFacture, period.effectiveEnd),
        inArray(factures.statut, SALES_STATUS_VALUES),
      ),
      with: { client: true },
      orderBy: [desc(factures.dateFacture)]
    });
    
    const result = ventesData.map(f => ({
      id: f.id,
      numero: f.numeroFacture,
      dateFacture: f.dateFacture,
      clientNom: f.client?.nom || f.client?.raisonSociale || 'Client inconnu',
      montantTTC: Number(f.totalTTC || 0),
      statut: f.statut
    }));
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Détail dépenses de la période
router.get('/detail/depenses', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId || isNaN(eId)) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    res.json(await getAccountedExpenseDetails(eId, period));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Détail factures en retard (dans la période sélectionnée)
router.get('/detail/factures-retard', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId || isNaN(eId)) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    const now = new Date();
    
    const facturesRetard = await db.query.factures.findMany({
      where: and(
        eq(factures.entrepriseId, eId),
        eq(factures.statut, 'retard'),
        gte(factures.dateFacture, period.start),
        lte(factures.dateFacture, period.effectiveEnd),
      ),
      with: { client: true },
      orderBy: [desc(factures.dateEcheance)]
    });
    
    const result = facturesRetard.map(f => {
      const echeance = new Date(f.dateEcheance);
      const joursRetard = Math.max(0, Math.floor((now - echeance) / (1000 * 60 * 60 * 24)));
      return {
        id: f.id,
        numero: f.numeroFacture,
        dateFacture: f.dateFacture,
        clientNom: f.client?.nom || f.client?.raisonSociale || 'Client inconnu',
        dateEcheance: f.dateEcheance,
        joursRetard,
        soldeRestant: parseFloat(f.soldeRestant || f.totalTTC || 0)
      };
    });
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Détail stock faible
// NOTE TECHNIQUE: Le stock faible est un état instantané (quantité actuelle vs seuil minimum).
// Contrairement aux ventes/dépenses qui sont des flux historiques, le stock représente
// toujours l'état ACTUEL de l'inventaire. Le filtrage par période n'a pas de sens sémantique
// pour cette donnée - on veut toujours voir quels produits sont actuellement en rupture,
// peu importe la période fiscale sélectionnée. Les paramètres dateDebut/dateFin sont
// acceptés pour la cohérence API mais ne sont pas appliqués.
router.get('/detail/stock-faible', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId || isNaN(eId)) return res.status(400).json({ error: 'entrepriseId requis' });
    
    // Paramètres acceptés pour cohérence API (non utilisés - stock = état actuel)
    const { dateDebut, dateFin } = req.query;
    
    const allProduits = await db.query.produits.findMany({
      where: eq(produits.entrepriseId, eId)
    });
    
    const produitsFaibles = allProduits
      .filter(p => parseFloat(p.quantite || 0) < parseFloat(p.stockMinimum || 0))
      .map(p => ({
        id: p.id,
        reference: p.reference || p.code,
        nom: p.nom || p.designation,
        quantite: parseFloat(p.quantite || 0),
        seuilMin: parseFloat(p.stockMinimum || 0),
        entrepot: p.entrepot || 'Principal'
      }));
    
    res.json(produitsFaibles);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Détail cashflow de la période
router.get('/detail/cashflow', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId || isNaN(eId)) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    
    // Récupérer paiements clients (entrées)
    const paiementsClients = await db.query.paiements.findMany({
      where: and(
        eq(paiements.entrepriseId, eId),
        gte(paiements.datePaiement, period.start),
        lte(paiements.datePaiement, period.effectiveEnd)
      ),
      orderBy: [desc(paiements.datePaiement)]
    });
    
    // Récupérer paiements fournisseurs (sorties)
    const paiementsFourn = await db.query.paiementsFournisseurs.findMany({
      where: and(
        eq(paiementsFournisseurs.entrepriseId, eId),
        gte(paiementsFournisseurs.datePaiement, period.start),
        lte(paiementsFournisseurs.datePaiement, period.effectiveEnd)
      ),
      orderBy: [desc(paiementsFournisseurs.datePaiement)]
    });
    
    // Combiner et trier par date
    const mouvements = [
      ...paiementsClients.map(p => ({
        id: p.id,
        date: p.datePaiement,
        type: 'Encaissement client',
        description: `Paiement ${p.reference || '#' + p.id}`,
        entree: parseFloat(p.montant || 0),
        sortie: 0
      })),
      ...paiementsFourn.map(p => ({
        id: 'f' + p.id,
        date: p.datePaiement,
        type: 'Paiement fournisseur',
        description: `Règlement ${p.reference || '#' + p.id}`,
        entree: 0,
        sortie: parseFloat(p.montant || 0)
      }))
    ].sort((a, b) => new Date(a.date) - new Date(b.date));
    
    // Calculer solde cumulé
    let solde = 0;
    const result = mouvements.map(m => {
      solde += m.entree - m.sortie;
      return { ...m, solde };
    });
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Drill-down: Marge brute détaillée
router.get('/detail/marge', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    const ventesData = await db.query.factures.findMany({
      where: and(
        eq(factures.entrepriseId, eId),
        gte(factures.dateFacture, period.start),
        lte(factures.dateFacture, period.effectiveEnd),
        inArray(factures.statut, SALES_STATUS_VALUES),
      ),
    });
    const salesHT = sumMoney(ventesData, 'totalHT');
    const costOfSales = await getCostOfSalesForInvoices(eId, ventesData);
    const grossMargin = calculateGrossMargin(salesHT, costOfSales.cmv, costOfSales.complete);
    const marginAmount = grossMargin.cmv == null ? null : Math.round((salesHT - grossMargin.cmv) * 100) / 100;

    res.json([
      { type: 'Chiffre d’affaires HT', description: `Factures comptabilisées sur la période (${ventesData.length})`, montant: salesHT, impact: '+' },
      {
        type: 'CMV',
        description: costOfSales.complete ? 'Coût enregistré au moment des ventes' : 'Coût manquant pour au moins une vente de produits',
        montant: grossMargin.cmv == null ? null : -grossMargin.cmv,
        impact: '-',
      },
      {
        type: 'Marge brute',
        description: grossMargin.marginPercent == null ? 'Non calculable avec les données de coût disponibles' : `Taux de marge : ${grossMargin.marginPercent}%`,
        montant: marginAmount,
        impact: '=',
      },
    ]);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Drill-down: Ventes d'un mois spécifique (dans la période sélectionnée)
router.get('/detail/ventes-mois', async (req, res) => {
  try {
    const { mois, dateDebut, dateFin } = req.query;
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    
    // Parser le mois (format: "janv. 24")
    const moisMap = {
      'janv.': 0, 'févr.': 1, 'mars': 2, 'avr.': 3, 'mai': 4, 'juin': 5,
      'juil.': 6, 'août': 7, 'sept.': 8, 'oct.': 9, 'nov.': 10, 'déc.': 11
    };
    
    let targetYear, targetMonth;
    if (mois) {
      const parts = mois.split(' ');
      const moisNom = parts[0];
      const annee = parts[1] ? parseInt('20' + parts[1]) : new Date().getFullYear();
      targetMonth = moisMap[moisNom] !== undefined ? moisMap[moisNom] : new Date().getMonth();
      targetYear = annee;
    } else {
      const now = new Date();
      targetMonth = now.getMonth();
      targetYear = now.getFullYear();
    }
    
    const monthStart = new Date(Date.UTC(targetYear, targetMonth, 1)).toISOString().slice(0, 10);
    const monthEnd = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).toISOString().slice(0, 10);
    const debut = monthStart < period.start ? period.start : monthStart;
    const fin = monthEnd > period.effectiveEnd ? period.effectiveEnd : monthEnd;
    
    const ventesData = await db.query.factures.findMany({
      where: and(
        eq(factures.entrepriseId, eId),
        gte(factures.dateFacture, debut),
        lte(factures.dateFacture, fin),
        inArray(factures.statut, SALES_STATUS_VALUES),
      ),
      orderBy: [desc(factures.dateFacture)]
    });
    
    // Récupérer les noms des clients
    const { clients } = await import('../schema.js');
    const clientsData = await db.query.clients.findMany({
      where: eq(clients.entrepriseId, eId)
    });
    const clientMap = {};
    clientsData.forEach(c => clientMap[c.id] = c.nom);
    
    const result = ventesData.map(f => ({
      id: f.id,
      numero: f.numeroFacture,
      dateFacture: f.dateFacture,
      clientNom: clientMap[f.clientId] || 'Client inconnu',
      montantTTC: parseFloat(f.totalTTC || 0),
      statut: f.statut
    }));
    
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Drill-down: Dépenses par catégorie
router.get('/detail/depenses-categorie', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    if (!eId) return res.status(400).json({ error: 'entrepriseId requis' });
    const period = await getDashboardPeriod(req, eId);
    const numeroCompte = String(req.query.compte || '').trim();
    res.json(await getAccountedExpenseDetails(eId, period, numeroCompte || null));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
