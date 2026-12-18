// Seed de l'entreprise de démonstration publique — ComptaOrion.
// Étude : ~/workspace/demo-mode-design-2026-11-27.md (§4.2, §4.5).
//
// Exercice complet janvier–décembre 2025 à dates FIXES (décision de Cap,
// 3 déc. 2026 : l'année 2025 pour pouvoir clôturer), clôturé en fin de
// seed (écriture de clôture + bilan d'ouverture 2026). Cycle mensuel :
// commande → réception → facture fournisseur → paiement ; facture client
// → sortie de stock (CMUP) → encaissement ; déclaration TVA mensuelle
// payée par virement ; rapprochements bancaires en juin et décembre ;
// inventaires tournants trimestriels (dont 2 écarts réels).
//
// Règles :
// - dates fixes en 2025, jamais de dates relatives ;
// - montants XOF réalistes, noms fictifs togolais, adresses marquées « (démo) » ;
// - tous les numéros via documentNumbering.js / les helpers du projet ;
// - identifiants globalement uniques préfixés DEMO-<entrepriseId>-… ;
// - chaque document passe par les services métier (écritures automatiques),
//   jamais d'insert direct dans `factures`/`ecritures` sans l'écriture ;
// - chaque mouvement de stock porte son entrepot_id (lot du 4 déc. 2026) ;
// - les achats référencent toujours un bon de réception (BR-…) ;
// - les ajustements passent par de vrais inventaires tournants
//   (INV-2025-000NNN, même format que services/stockMovement.js) ;
// - TVA 18 % ; plan SYSCOHADA complet.
//
// L'exercice est équilibré par construction : chaque écriture est créée par
// createEcritureComptable, qui refuse une écriture déséquilibrée.
import { db } from '../db.js';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import crypto, { createHash } from 'node:crypto';
import { withTenantTransaction } from '../utils/rlsPolicies.js';
import {
  entreprises, users, saasClients, abonnements, plansAbonnement,
  clients, fournisseurs, produits, entrepots, stockParEntrepot, mouvementsStock,
  comptesComptables, comptesAutomatiques, comptesBancaires, transactionsTresorerie,
  rapprochementsBancaires, devis, devisItems, factures, factureItems, paiements,
  notesCredit, notesCreditItems, bonsLivraison, bonLivraisonItems,
  commandesAchat, commandesAchatItems, bonsReception, lignesReception,
  facturesAchat, factureAchatItems, paiementsFournisseurs,
  categoriesDepenses, depenses, approvalsDepenses, remboursementsEmployes,
  employes, declarationsFiscales, parametresFiscaux,
  inventairesTournants, lignInventairesTournants,
  ecritures, lignesEcritures,
  // Complétude de la démo (décision de Cap, 4 déc. 2026) : chaque module
  // du logiciel doit montrer des données.
  categoriesStock, produitPrix, ecrituresRecurrentes, journaux,
  projetsAssociatifs, budgetsProjetsAssociatifs, financementsProjetsAssociatifs,
  versementsFinancementsProjets, paiementsDepensesProjets,
  apiKeys, webhookSubscriptions, webhookDeliveries, backupConfigs,
  tauxChange, alertesStock, auditLogs,
  parametresPaie, periodesPaie, bulletinsPaie, congesEmployes,
} from '../schema.js';
import { initializeSyscohadaForEnterprise } from './syscohadaService.js';
import { ACCOUNTING_ACCOUNT_ROLES } from './accountingAccountMappings.js';
import {
  nextDevisNumber, nextCommandeAchatNumber, nextBonLivraisonNumber,
} from './documentNumbering.js';
import { getNextPurchaseInvoiceNumber } from './purchaseInvoiceNumber.js';
import {
  createEcritureComptable, createEcritureFactureVente, createEcriturePaiementClient,
  createEcritureFactureAchat, createEcriturePaiementFournisseur, createEcritureCoutVente,
  createEcritureOuvertureStock, createEcritureReception, createEcritureAvoirClient,
  createEcritureChargeNoteFrais, createEcritureDepense, createEcriturePaiementImpot,
  createEcritureEncaissementCheque,
} from './comptabiliteService.js';
import {
  ensureOpeningValuationLayer, createStockValuationLayer, consumeStockValuation,
  updateProductAverageCost,
} from './stockValuation.js';
import { generateCreditNoteNumber } from './creditNoteNumbering.js';
import { DEMO_SUBSCRIPTION_NOTE } from './demoGuard.js';
import { deleteEnterpriseData } from './trialLifecycle.js';
import { closeFiscalYear } from './fiscalYearClosing.js';
import { calculerBilan, findLatestActiveOpening } from './bilanService.js';
import {
  generatePeriodBulletins, recalculateBulletin, validatePeriod,
} from './paiePeriodService.js';

export const DEMO_COMPANY_NAME = 'Entreprise de démonstration';
export const DEMO_TVA_RATE = 18;
export const DEMO_FISCAL_YEAR = 2025;

// ---------------------------------------------------------------------------
// Utilitaires de dates / montants (exercice 2025 à dates fixes)
// ---------------------------------------------------------------------------

/** Date fixe de l'exercice : D(3, 5) = '2025-03-05'. */
function D(mois, jour) {
  return `2025-${String(mois).padStart(2, '0')}-${String(jour).padStart(2, '0')}`;
}

function lastDayOfMonth(mois) {
  return new Date(Date.UTC(2025, mois, 0)).toISOString().slice(0, 10);
}

function monthRange(mois) {
  return {
    debut: D(mois, 1),
    fin: lastDayOfMonth(mois),
    periode: `2025-${String(mois).padStart(2, '0')}`,
  };
}

function yearOf(dateStr) {
  return Number(String(dateStr).slice(0, 4));
}

function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const fmt2 = (value) => Number(value).toFixed(2);
const tvaOf = (ht) => Math.round(Number(ht) * DEMO_TVA_RATE) / 100;

// ---------------------------------------------------------------------------
// Plan de l'exercice 2025 (quantités et prix — le CMUP est exercé par des
// prix d'achat variables d'un mois à l'autre)
// ---------------------------------------------------------------------------

const PRIX_ACHAT_2025 = {
  riz: [17500, 18000, 18500, 17800, 19000, 18200, 18800, 19500, 18600, 19200, 18900, 19800],
  huile: [6200, 6500, 6800, 6400, 7000, 6600, 6900, 7100, 6700, 7000, 6800, 7100],
  ciment: [3600, 3700, 3800, 3900, 4000, 4100, 3700, 3800, 4100, 3900, 4000, 4200],
};
const QTE_ACHAT = { riz: 14, huile: 11, ciment: 10 };
const QTE_VENTE_RIZ = [12, 10, 12, 10, 12, 10, 12, 10, 12, 10, 12, 10];
const QTE_VENTE_HUILE = 10;
const QTE_VENTE_CIMENT = [10, 8, 10, 8, 10, 8, 10, 8, 10, 8, 10, 8];
const PRIX_VENTE = { riz: 25000, huile: 9000, ciment: 5000 };
// Modes de paiement par mois (1..12) — tous les modes sont couverts :
// espèces, virement, mobile_money, carte_bancaire, chèque (×2 : juin
// encaissé en juillet, octobre encore en attente à la clôture).
const MODE_CLIENT_A = ['virement', 'especes', 'mobile_money', 'carte_bancaire', 'virement', 'cheque', 'virement', 'especes', 'mobile_money', 'carte_bancaire', 'virement', 'especes'];
const MODE_CLIENT_B = ['especes', 'virement', 'mobile_money', 'virement', 'especes', 'virement', 'mobile_money', 'carte_bancaire', 'virement', 'cheque', 'especes', 'virement'];
const MODE_FOURNISSEUR = ['virement', 'especes', 'mobile_money', 'carte_bancaire', 'virement', 'mobile_money', 'mobile_money', 'especes', 'virement', 'carte_bancaire', 'mobile_money', 'virement'];

// ---------------------------------------------------------------------------
// Numérotation (mêmes règles que les routes — année du document, 2025)
// ---------------------------------------------------------------------------

async function nextFactureNumber(tx, entrepriseId, annee) {
  const [last] = await tx.select({ numeroFacture: factures.numeroFacture })
    .from(factures)
    .where(and(
      eq(factures.entrepriseId, entrepriseId),
      sql`EXTRACT(YEAR FROM ${factures.dateFacture}::date) = ${annee}`,
    ))
    .orderBy(desc(factures.id))
    .limit(1);
  let numero = 1;
  if (last?.numeroFacture) {
    const match = last.numeroFacture.match(/FACT-(\d{4})-(?:\d+-)?(\d+)$/);
    if (match) numero = parseInt(match[2], 10) + 1;
  }
  return `FACT-${annee}-${entrepriseId}-${String(numero).padStart(4, '0')}`;
}

async function nextDevis(tx, entrepriseId, annee) {
  const [last] = await tx.select({ numeroDevis: devis.numeroDevis })
    .from(devis)
    .where(eq(devis.entrepriseId, entrepriseId))
    .orderBy(desc(devis.id))
    .limit(1);
  return nextDevisNumber(entrepriseId, last?.numeroDevis, annee);
}

async function nextCommandeAchat(tx, entrepriseId, annee) {
  const [last] = await tx.select({ numeroCommande: commandesAchat.numeroCommande })
    .from(commandesAchat)
    .where(eq(commandesAchat.entrepriseId, entrepriseId))
    .orderBy(desc(commandesAchat.id))
    .limit(1);
  return nextCommandeAchatNumber(entrepriseId, last?.numeroCommande, annee);
}

async function nextFactureAchat(tx, entrepriseId, annee) {
  const rows = await tx.select({ numeroFacture: facturesAchat.numeroFacture })
    .from(facturesAchat)
    .where(eq(facturesAchat.entrepriseId, entrepriseId));
  return getNextPurchaseInvoiceNumber(annee, entrepriseId, rows.map((r) => r.numeroFacture));
}

async function nextBonLivraison(tx, entrepriseId) {
  const [last] = await tx.select({ numeroBL: bonsLivraison.numeroBL })
    .from(bonsLivraison)
    .where(eq(bonsLivraison.entrepriseId, entrepriseId))
    .orderBy(desc(bonsLivraison.id))
    .limit(1);
  return nextBonLivraisonNumber(entrepriseId, last?.numeroBL);
}

// ---------------------------------------------------------------------------
// Comptes / trésorerie
// ---------------------------------------------------------------------------

async function getCompteId(tx, entrepriseId, numero) {
  const [compte] = await tx.select({ id: comptesComptables.id })
    .from(comptesComptables)
    .where(and(
      eq(comptesComptables.entrepriseId, entrepriseId),
      eq(comptesComptables.numero, numero),
    ))
    .limit(1);
  if (!compte) throw new Error(`Compte SYSCOHADA ${numero} introuvable pour l'entreprise ${entrepriseId}.`);
  return compte.id;
}

// Chiffrement du secret webhook — MÊME dérivation de clé que
// routes/integrations.js (WEBHOOK_ENCRYPTION_KEY, sinon sha256(DATABASE_URL)) :
// le secret du seed reste déchiffrable par la route.
function encryptWebhookSecret(secret) {
  const key = process.env.WEBHOOK_ENCRYPTION_KEY
    ? createHash('sha256').update(process.env.WEBHOOK_ENCRYPTION_KEY).digest()
    : createHash('sha256').update(process.env.DATABASE_URL || 'comptaorion-demo').digest();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  return `${iv.toString('hex')}:${cipher.update(secret, 'utf8', 'hex') + cipher.final('hex')}`;
}

// Ligne d'historique d'audit écrite par le seed (le seed n'appelle jamais
// logAudit : ces lignes alimentent l'onglet « Historique Audit » et
// l'« Historique » des produits du lot du 4 déc.).
async function auditSeed(tx, entrepriseId, userId, { action, table, recordId, description, ancienneValeur = null, nouvelleValeur = null, createdAt = null }) {
  await tx.insert(auditLogs).values({
    entrepriseId, userId, action, tableName: table, recordId,
    ancienneValeur: ancienneValeur ? JSON.stringify(ancienneValeur) : null,
    nouvelleValeur: nouvelleValeur ? JSON.stringify(nouvelleValeur) : null,
    description, ipAddress: null, userAgent: 'demo-seed',
    ...(createdAt ? { createdAt: new Date(createdAt) } : {}),
  });
}

async function configureComptesAutomatiques(tx, entrepriseId) {
  // Tous les rôles de accountingAccountMappings.js ont un compte par
  // défaut dans le plan SYSCOHADA (escomptes : 665 accordés / 765 obtenus).
  // On configure les rôles couverts et on ignore les autres par sécurité
  // (le plan SYSCOHADA, lui, ne doit jamais être modifié).
  // Regroupement par lots (28 nov. 2026) : 1 SELECT + 1 INSERT au lieu
  // d'un SELECT + INSERT par rôle (~46 allers-retours Neon).
  const numeros = ACCOUNTING_ACCOUNT_ROLES.map((role) => role.defaultNumber);
  const comptes = await tx.select({ id: comptesComptables.id, numero: comptesComptables.numero })
    .from(comptesComptables)
    .where(and(
      eq(comptesComptables.entrepriseId, entrepriseId),
      inArray(comptesComptables.numero, numeros),
    ));
  const byNumero = new Map(comptes.map((compte) => [compte.numero, compte.id]));
  const configured = [];
  const values = [];
  for (const role of ACCOUNTING_ACCOUNT_ROLES) {
    const compteId = byNumero.get(role.defaultNumber);
    if (!compteId) {
      console.warn(`Compte automatique ${role.key} (${role.defaultNumber}) absent du plan SYSCOHADA — rôle ignoré pour la démo ${entrepriseId}.`);
      continue;
    }
    values.push({ entrepriseId, roleKey: role.key, compteComptableId: compteId });
    configured.push(role.key);
  }
  if (values.length > 0) {
    await tx.insert(comptesAutomatiques).values(values).onConflictDoNothing();
  }
  return configured;
}

async function addTresorerie(tx, entrepriseId, {
  compteBancaireId, type, montant, dateTransaction, categorie, description,
  tiersNom = null, numeroPiece = null, modePaiement = null, userId = null,
  rapprochementId = null,
}) {
  const [row] = await tx.insert(transactionsTresorerie).values({
    entrepriseId, compteBancaireId, type, montant: fmt2(montant),
    dateTransaction, categorie, description, tiersNom, numeroPiece, modePaiement,
    rapproche: Boolean(rapprochementId), rapprochementId, userId,
  }).returning();
  const delta = type === 'encaissement' ? Number(montant) : -Number(montant);
  await tx.update(comptesBancaires).set({
    soldeActuel: sql`${comptesBancaires.soldeActuel} + ${delta}`,
    updatedAt: new Date(),
  }).where(eq(comptesBancaires.id, compteBancaireId));
  return row;
}

/** Mouvement de stock par entrepôt (les deux tables restent cohérentes :
 *  produits.quantite (globale) et stock_par_entrepot (par entrepôt). */
async function updateStockEntrepot(tx, entrepriseId, produitId, entrepotId, delta) {
  await tx.update(stockParEntrepot).set({
    quantitePresente: sql`${stockParEntrepot.quantitePresente} + ${delta}`,
    quantiteDisponible: sql`${stockParEntrepot.quantiteDisponible} + ${delta}`,
    updatedAt: new Date(),
  }).where(and(
    eq(stockParEntrepot.entrepriseId, entrepriseId),
    eq(stockParEntrepot.produitId, produitId),
    eq(stockParEntrepot.entrepotId, entrepotId),
  ));
}

// ---------------------------------------------------------------------------
// Ventes
// ---------------------------------------------------------------------------

async function createInvoice(tx, entrepriseId, userId, {
  client, dateFacture, items, statut = 'envoyee', notes = null,
}) {
  const totalHT = items.reduce((sum, item) =>
    sum + Number(item.quantite) * Number(item.prixUnitaire) * (1 - Number(item.remise || 0) / 100), 0);
  const totalTVA = tvaOf(totalHT);
  const totalTTC = Math.round((totalHT + totalTVA) * 100) / 100;
  const numeroFacture = await nextFactureNumber(tx, entrepriseId, yearOf(dateFacture));
  const [facture] = await tx.insert(factures).values({
    entrepriseId, numeroFacture, clientId: client.id, statut,
    dateFacture, dateEcheance: addDays(dateFacture, client.delaiPaiement ?? 30),
    totalHT: fmt2(totalHT), totalTVA: fmt2(totalTVA), totalTTC: fmt2(totalTTC),
    montantPaye: '0', soldeRestant: fmt2(totalTTC), notes, userId,
  }).returning();
  await tx.insert(factureItems).values(items.map((item) => ({
    entrepriseId, factureId: facture.id, produitId: item.produitId || null,
    description: item.description, quantite: String(item.quantite),
    prixUnitaire: fmt2(item.prixUnitaire), remise: fmt2(item.remise || 0),
    totalLigne: fmt2(Number(item.quantite) * Number(item.prixUnitaire) * (1 - Number(item.remise || 0) / 100)),
  })));
  // Comme la route POST /api/factures : facture enregistrée = comptabilisée
  // immédiatement (17 déc. 2026), écriture de vente passée dès la création.
  // Le solde du client augmente du TTC.
  const ecriture = await createEcritureFactureVente({
    entrepriseId, clientId: client.id, numeroFacture, dateFacture,
    clientNom: client.nom, totalHT, totalTVA, totalTTC, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture de facture de vente impossible (comptes collectifs manquants).');
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} + ${totalTTC}`, updatedAt: new Date(),
  }).where(eq(clients.id, client.id));
  return { ...facture, totalHT, totalTVA, totalTTC };
}

/**
 * Finalisation à l'enregistrement : sortie de stock + CMUP (comme POST /factures).
 * La vente part de l'entrepôt indiqué : le mouvement porte son entrepot_id
 * (lot du 4 déc. 2026) et le stock par entrepôt est décrémenté.
 */
async function fulfillInvoice(tx, entrepriseId, userId, facture, entrepotId) {
  const items = await tx.select().from(factureItems)
    .where(and(eq(factureItems.factureId, facture.id), eq(factureItems.entrepriseId, entrepriseId)));
  let totalCMV = 0;
  for (const item of items.filter((i) => i.produitId).sort((a, b) => a.produitId - b.produitId)) {
    const quantity = Number(item.quantite);
    const [product] = await tx.select().from(produits)
      .where(and(eq(produits.id, item.produitId), eq(produits.entrepriseId, entrepriseId)))
      .for('update').limit(1);
    if (!product) throw new Error(`Produit ${item.produitId} introuvable.`);
    if (Number(product.quantite || 0) + 0.001 < quantity) {
      throw new Error(`Stock insuffisant pour ${product.nom} (démo).`);
    }
    const costing = await consumeStockValuation(tx, {
      entrepriseId, produitId: item.produitId, quantity,
    });
    if (costing.untrackedQuantity > 0.001) {
      throw new Error(`CMV non établissable pour ${product.nom} (démo).`);
    }
    totalCMV += costing.coutConsomme;
    await tx.update(factureItems).set({
      coutUnitaireCMV: quantity > 0 ? (costing.coutConsomme / quantity).toFixed(4) : '0.0000',
    }).where(eq(factureItems.id, item.id));
    await tx.insert(mouvementsStock).values({
      entrepriseId, produitId: item.produitId, type: 'sortie', quantite: quantity,
      // Prix unitaire = coût unitaire CMV consommé (couches de valorisation),
      // pas le prix de vente : le journal affiche le coût réel de la sortie.
      prixUnitaire: quantity > 0 ? (costing.coutConsomme / quantity).toFixed(4) : '0.0000',
      reference: `Facture ${facture.numeroFacture}`,
      notes: `Vente client - Facture ${facture.numeroFacture}`, userId, entrepotId,
    });
    await tx.update(produits).set({
      quantite: sql`${produits.quantite} - ${quantity}`, updatedAt: new Date(),
    }).where(and(eq(produits.id, item.produitId), eq(produits.entrepriseId, entrepriseId)));
    await updateStockEntrepot(tx, entrepriseId, item.produitId, entrepotId, -quantity);
  }
  await createEcritureCoutVente({
    entrepriseId, numeroFacture: facture.numeroFacture, dateFacture: facture.dateFacture,
    montantCMV: totalCMV, executor: tx,
  });
  const [updated] = await tx.update(factures).set({ statut: 'envoyee', updatedAt: new Date() })
    .where(eq(factures.id, facture.id)).returning();
  return { ...updated, totalCMV };
}

async function payInvoice(tx, entrepriseId, userId, facture, client, {
  montant, modePaiement, reference, datePaiement, compteBancaireId = null,
}) {
  const [paiement] = await tx.insert(paiements).values({
    entrepriseId, factureId: facture.id, clientId: client.id, montant: fmt2(montant),
    modePaiement, reference, datePaiement, userId,
    compteBancaireId: compteBancaireId || null,
  }).returning();
  const nouveauMontantPaye = Number(facture.montantPaye || 0) + Number(montant);
  const nouveauSolde = Number(facture.totalTTC) - nouveauMontantPaye;
  const nouveauStatut = nouveauSolde <= 0.01 ? 'payee' : 'envoyee';
  await tx.update(factures).set({
    montantPaye: fmt2(nouveauMontantPaye), soldeRestant: fmt2(Math.max(0, nouveauSolde)),
    statut: nouveauStatut, updatedAt: new Date(),
  }).where(eq(factures.id, facture.id));
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} - ${Number(montant)}`, updatedAt: new Date(),
  }).where(eq(clients.id, client.id));
  if (compteBancaireId) {
    await addTresorerie(tx, entrepriseId, {
      compteBancaireId, type: 'encaissement', montant, dateTransaction: datePaiement,
      categorie: 'Vente', description: `Paiement facture ${facture.numeroFacture}`,
      numeroPiece: reference || `PAI-${paiement.id}`, modePaiement, userId,
    });
  }
  const ecriture = await createEcriturePaiementClient({
    entrepriseId, clientId: client.id, reference: reference || `PAI-${paiement.id}`,
    datePaiement, clientNom: client.nom, montant,
    modePaiement: modePaiement === 'especes' ? 'especes' : 'banque',
    compteBancaireId: compteBancaireId || null, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture d’encaissement client impossible (démo).');
  return { ...facture, montantPaye: nouveauMontantPaye, soldeRestant: Math.max(0, nouveauSolde), statut: nouveauStatut };
}

/**
 * Paiement client par chèque (réplique de POST /factures, mode 'cheque') :
 * statutCheque 'en_attente', écriture D 5112 / C 411, AUCUN mouvement de
 * trésorerie à ce stade (l'argent n'est pas encore en banque).
 */
async function payInvoiceByCheque(tx, entrepriseId, userId, facture, client, {
  montant, reference, datePaiement,
}) {
  if (!String(reference || '').trim()) throw new Error('Un chèque exige une référence (démo).');
  const [paiement] = await tx.insert(paiements).values({
    entrepriseId, factureId: facture.id, clientId: client.id, montant: fmt2(montant),
    modePaiement: 'cheque', reference, datePaiement, userId,
    statutCheque: 'en_attente', compteBancaireId: null, dateEncaissementCheque: null,
  }).returning();
  const nouveauMontantPaye = Number(facture.montantPaye || 0) + Number(montant);
  const nouveauSolde = Number(facture.totalTTC) - nouveauMontantPaye;
  const nouveauStatut = nouveauSolde <= 0.01 ? 'payee' : 'envoyee';
  await tx.update(factures).set({
    montantPaye: fmt2(nouveauMontantPaye), soldeRestant: fmt2(Math.max(0, nouveauSolde)),
    statut: nouveauStatut, updatedAt: new Date(),
  }).where(eq(factures.id, facture.id));
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} - ${Number(montant)}`, updatedAt: new Date(),
  }).where(eq(clients.id, client.id));
  const ecriture = await createEcriturePaiementClient({
    entrepriseId, clientId: client.id, reference, datePaiement,
    clientNom: client.nom, montant, modePaiement: 'cheque',
    compteBancaireId: null, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture d’encaissement par chèque impossible (démo).');
  return {
    facture: { ...facture, montantPaye: nouveauMontantPaye, soldeRestant: Math.max(0, nouveauSolde), statut: nouveauStatut },
    paiement,
  };
}

/**
 * Encaissement d'un chèque (réplique de POST /paiements/:id/encaisser-cheque) :
 * écriture D 521 / C 5112, mouvement de trésorerie, statut 'encaisse' +
 * date d'encaissement sur le paiement.
 */
async function encaisserCheque(tx, entrepriseId, userId, paiement, {
  dateEncaissement, compteBancaireId,
}) {
  await createEcritureEncaissementCheque({
    entrepriseId, reference: paiement.reference || `CHEQUE-${paiement.id}`,
    dateEncaissement, montant: Number(paiement.montant),
    compteBancaireId, sourceId: paiement.id, executor: tx,
  });
  const [updated] = await tx.update(paiements).set({
    statutCheque: 'encaisse', compteBancaireId, dateEncaissementCheque: dateEncaissement,
  }).where(eq(paiements.id, paiement.id)).returning();
  await addTresorerie(tx, entrepriseId, {
    compteBancaireId, type: 'encaissement', montant: Number(paiement.montant),
    dateTransaction: dateEncaissement, categorie: 'Encaissement chèque client',
    description: `Encaissement du chèque ${paiement.reference || paiement.id}`,
    numeroPiece: paiement.reference || `CHEQUE-${paiement.id}`,
    modePaiement: 'cheque', userId,
  });
  return updated;
}

// ---------------------------------------------------------------------------
// Achats
// ---------------------------------------------------------------------------

async function createPurchaseInvoice(tx, entrepriseId, userId, {
  fournisseur, numeroFactureFournisseur = null, commandeId = null, dateFacture,
  items, notes = null,
}) {
  const totalHT = items.reduce((sum, item) =>
    sum + Number(item.quantite) * Number(item.prixUnitaire) * (1 - Number(item.remise || 0) / 100), 0);
  const totalTVA = tvaOf(totalHT);
  const totalTTC = Math.round((totalHT + totalTVA) * 100) / 100;
  const numeroFacture = await nextFactureAchat(tx, entrepriseId, yearOf(dateFacture));
  const [facture] = await tx.insert(facturesAchat).values({
    entrepriseId, numeroFacture, numeroFactureFournisseur, fournisseurId: fournisseur.id,
    commandeId, statut: 'validee', dateFacture,
    dateEcheance: addDays(dateFacture, fournisseur.delaiPaiement ?? 30),
    totalHT: fmt2(totalHT), totalTVA: fmt2(totalTVA), totalTTC: fmt2(totalTTC),
    montantPaye: '0', soldeRestant: fmt2(totalTTC), notes, userId,
  }).returning();
  await tx.insert(factureAchatItems).values(items.map((item) => ({
    entrepriseId, factureId: facture.id, produitId: item.produitId || null,
    description: item.description, quantite: String(item.quantite),
    quantiteSaisie: String(item.quantite), uniteSaisie: item.uniteMesure || 'pièce',
    prixUnitaire: fmt2(item.prixUnitaire), prixUnitaireSaisi: fmt2(item.prixUnitaire),
    remise: fmt2(item.remise || 0),
    totalLigne: fmt2(Number(item.quantite) * Number(item.prixUnitaire) * (1 - Number(item.remise || 0) / 100)),
  })));
  return { ...facture, totalHT, totalTVA, totalTTC };
}

/**
 * Réception de marchandises (réplique de POST /receptions) : le bon de
 * réception porte le numéro BR-AAAA-000NNN dérivé de son id, chaque
 * mouvement d'entrée référence ce BR et porte son entrepot_id (lot du
 * 4 déc. 2026), le stock entre une seule fois (produits + stock par
 * entrepôt + couches de valorisation) et l'écriture D 31 / C 408 est passée.
 */
async function createReception(tx, entrepriseId, userId, {
  fournisseur, commandeId = null, dateReception, entrepotId, items, notes = null,
}) {
  const totalHT = items.reduce((sum, item) => sum + Number(item.quantite) * Number(item.prixUnitaire), 0);
  const [bon] = await tx.insert(bonsReception).values({
    entrepriseId, numero: null, fournisseurId: fournisseur.id,
    dateReception, statut: 'validee', entrepotId, commandeAchatId: commandeId,
    totalHT: fmt2(totalHT), notes, userId,
  }).returning();
  const numero = `BR-${yearOf(dateReception)}-${String(bon.id).padStart(6, '0')}`;
  await tx.update(bonsReception).set({ numero }).where(eq(bonsReception.id, bon.id));
  for (const item of items) {
    const [ligne] = await tx.insert(lignesReception).values({
      entrepriseId, bonReceptionId: bon.id, produitId: item.produit.id,
      quantiteCommandee: String(item.quantite), quantiteRecue: String(item.quantite),
      prixUnitaireEstime: fmt2(item.prixUnitaire),
    }).returning();
    const [movement] = await tx.insert(mouvementsStock).values({
      entrepriseId, produitId: item.produit.id, type: 'entree', quantite: String(item.quantite),
      prixUnitaire: fmt2(item.prixUnitaire), reference: numero, entrepotId,
      notes: `Réception ${numero} — ${fournisseur.raisonSociale} (démo)`, userId,
    }).returning();
    await tx.update(lignesReception).set({ mouvementStockId: movement.id })
      .where(eq(lignesReception.id, ligne.id));
    const itemCost = Number(item.quantite) * Number(item.prixUnitaire);
    await createStockValuationLayer(tx, {
      entrepriseId, produitId: item.produit.id, mouvementId: movement.id,
      quantity: item.quantite, totalCost: itemCost, unitCost: Number(item.prixUnitaire),
      productSnapshot: item.produit, ensureOpening: false,
    });
    await tx.update(produits).set({
      quantite: sql`${produits.quantite} + ${item.quantite}`, updatedAt: new Date(),
    }).where(eq(produits.id, item.produit.id));
    await updateStockEntrepot(tx, entrepriseId, item.produit.id, entrepotId, Number(item.quantite));
  }
  const ecritureReception = await createEcritureReception({
    entrepriseId, receptionNumero: numero, dateReception,
    fournisseurNom: fournisseur.raisonSociale, totalHT, executor: tx,
  });
  await tx.update(bonsReception).set({ ecritureStockId: ecritureReception?.id || null })
    .where(eq(bonsReception.id, bon.id));
  return { ...bon, numero };
}

/**
 * Validation d'une facture fournisseur (réplique de PUT /achats/factures/:id/valider).
 * Le stock est déjà entré par la réception (jamais deux fois) : la facture
 * solde le 408 (montantPending = HT des marchandises réceptionnées).
 * Pour les achats de services (aucune marchandise), montantPending = 0.
 */
async function validatePurchaseInvoice(tx, entrepriseId, userId, facture, fournisseur, {
  montantStockDirect = 0, montantPending = 0,
} = {}) {
  const ecriture = await createEcritureFactureAchat({
    entrepriseId, numeroFacture: facture.numeroFacture, dateFacture: facture.dateFacture,
    fournisseurNom: fournisseur.raisonSociale, totalHT: facture.totalHT,
    totalTVA: facture.totalTVA, totalTTC: facture.totalTTC,
    montantStockDirect, montantPending, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture de facture fournisseur impossible (démo).');
  const [updated] = await tx.update(facturesAchat).set({
    statut: 'validee', ecritureComptableId: ecriture.id, updatedAt: new Date(),
  }).where(eq(facturesAchat.id, facture.id)).returning();
  await tx.update(fournisseurs).set({
    soldeDu: sql`${fournisseurs.soldeDu} + ${Number(facture.totalTTC)}`, updatedAt: new Date(),
  }).where(eq(fournisseurs.id, fournisseur.id));
  return updated;
}

async function paySupplier(tx, entrepriseId, userId, facture, fournisseur, {
  montant, modePaiement, reference, datePaiement, compteBancaireId = null,
}) {
  const [paiement] = await tx.insert(paiementsFournisseurs).values({
    entrepriseId, factureId: facture.id, fournisseurId: fournisseur.id,
    montant: fmt2(montant), modePaiement, reference, datePaiement, userId,
  }).returning();
  const nouveauMontantPaye = Number(facture.montantPaye || 0) + Number(montant);
  const nouveauSolde = Number(facture.totalTTC) - nouveauMontantPaye;
  const nouveauStatut = nouveauSolde <= 0.01 ? 'payee' : 'partiellement_payee';
  await tx.update(facturesAchat).set({
    montantPaye: fmt2(nouveauMontantPaye), soldeRestant: fmt2(Math.max(0, nouveauSolde)),
    statut: nouveauStatut, updatedAt: new Date(),
  }).where(eq(facturesAchat.id, facture.id));
  await tx.update(fournisseurs).set({
    soldeDu: sql`${fournisseurs.soldeDu} - ${Number(montant)}`, updatedAt: new Date(),
  }).where(eq(fournisseurs.id, fournisseur.id));
  if (compteBancaireId) {
    await addTresorerie(tx, entrepriseId, {
      compteBancaireId, type: 'decaissement', montant, dateTransaction: datePaiement,
      categorie: 'Achat', description: `Paiement facture ${facture.numeroFacture}`,
      tiersNom: fournisseur.raisonSociale, numeroPiece: reference || `PAI-FOU-${paiement.id}`,
      modePaiement, userId,
    });
  }
  const ecriture = await createEcriturePaiementFournisseur({
    entrepriseId, reference: reference || `PAI-FOU-${paiement.id}`, datePaiement,
    fournisseurNom: fournisseur.raisonSociale, montant,
    modePaiement: modePaiement === 'especes' ? 'especes' : 'virement',
    compteBancaireId: compteBancaireId || null, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture de paiement fournisseur impossible (démo).');
  return { ...facture, montantPaye: nouveauMontantPaye, soldeRestant: Math.max(0, nouveauSolde), statut: nouveauStatut };
}

/** Avoir client sur retour de marchandises (réplique de la route avoirs). */
async function createAvoirRetour(tx, entrepriseId, userId, facture, client, produit, {
  quantite, dateAvoir, entrepotId, motif,
}) {
  const items = await tx.select().from(factureItems)
    .where(and(eq(factureItems.factureId, facture.id), eq(factureItems.entrepriseId, entrepriseId)));
  const factureItem = items.find((i) => i.produitId === produit.id);
  if (!factureItem) throw new Error(`Ligne ${produit.nom} introuvable sur la facture ${facture.numeroFacture}.`);
  const avoirHT = Number(quantite) * Number(factureItem.prixUnitaire);
  const avoirTVA = Math.round((avoirHT / Number(facture.totalHT)) * Number(facture.totalTVA));
  const avoirTTC = avoirHT + avoirTVA;
  const coutStockAvoir = Number(quantite) * Number(factureItem.coutUnitaireCMV || produit.coutMoyen || 0);
  const numeroAvoir = await generateCreditNoteNumber(tx, {
    entrepriseId, type: 'client', dateAvoir,
  });
  const [noteCredit] = await tx.insert(notesCredit).values({
    entrepriseId, type: 'client', ...numeroAvoir, clientId: client.id,
    factureId: facture.id, dateAvoir, montantHT: fmt2(avoirHT),
    montantTVA: fmt2(avoirTVA), montantTTC: fmt2(avoirTTC), soldeRestant: fmt2(avoirTTC),
    motif, statut: 'validee', userId,
  }).returning();
  const [mouvementRetour] = await tx.insert(mouvementsStock).values({
    entrepriseId, produitId: produit.id, type: 'entree', quantite: String(quantite),
    prixUnitaire: (coutStockAvoir / Number(quantite)).toFixed(4), reference: noteCredit.numero,
    notes: `Retour client lié à la facture ${facture.numeroFacture}`, userId, entrepotId,
  }).returning();
  await createStockValuationLayer(tx, {
    entrepriseId, produitId: produit.id, mouvementId: mouvementRetour.id,
    quantity: quantite, totalCost: coutStockAvoir, unitCost: coutStockAvoir / Number(quantite),
    productSnapshot: produit,
  });
  await tx.update(produits).set({
    quantite: sql`${produits.quantite} + ${quantite}`, updatedAt: new Date(),
  }).where(eq(produits.id, produit.id));
  await updateStockEntrepot(tx, entrepriseId, produit.id, entrepotId, Number(quantite));
  await updateProductAverageCost(tx, entrepriseId, produit.id);
  await tx.insert(notesCreditItems).values({
    entrepriseId, noteCreditId: noteCredit.id, factureItemId: factureItem.id,
    produitId: produit.id, description: produit.nom, quantite: String(quantite),
    prixUnitaire: Number(factureItem.prixUnitaire).toFixed(4), totalHT: fmt2(avoirHT),
    montantTVA: fmt2(avoirTVA), coutStock: fmt2(coutStockAvoir), mouvementStockId: mouvementRetour.id,
  });
  await tx.update(factures).set({
    soldeRestant: fmt2(Math.max(0, Number(facture.soldeRestant || 0) - avoirTTC)),
    updatedAt: new Date(),
  }).where(eq(factures.id, facture.id));
  await tx.update(clients).set({
    soldeDu: sql`${clients.soldeDu} - ${avoirTTC}`, updatedAt: new Date(),
  }).where(eq(clients.id, client.id));
  await createEcritureAvoirClient({
    entrepriseId, clientId: client.id, numeroAvoir: noteCredit.numero,
    dateAvoir, clientNom: client.nom, totalHT: avoirHT,
    totalTVA: avoirTVA, totalTTC: avoirTTC, coutStock: coutStockAvoir,
    sourceId: noteCredit.id, executor: tx,
  });
  return noteCredit;
}

// ---------------------------------------------------------------------------
// Dépenses / notes de frais
// ---------------------------------------------------------------------------

async function createExpenseCategory(tx, entrepriseId, nom, numeroCompte) {
  const compteId = await getCompteId(tx, entrepriseId, numeroCompte);
  const [categorie] = await tx.insert(categoriesDepenses).values({
    entrepriseId, compteComptableId: compteId, nom,
    description: `Catégorie de démonstration — ${nom}`,
  }).returning();
  return categorie;
}

async function createExpense(tx, entrepriseId, userId, { categorie, montant, dateDepense, description }) {
  const [depense] = await tx.insert(depenses).values({
    entrepriseId, employeId: userId, categorieId: categorie.id, montant: fmt2(montant),
    dateDepense, description, statut: 'en_attente', montantApprouve: '0',
  }).returning();
  await tx.insert(approvalsDepenses).values({
    entrepriseId, depenseId: depense.id, etape: 'manager', statut: 'en_attente',
  });
  return depense;
}

/** Approbation manager puis comptable (réplique de POST /depenses/approve/…). */
async function approveExpense(tx, entrepriseId, userId, depense, categorie) {
  for (const etape of ['manager', 'comptable']) {
    const [pending] = await tx.select().from(approvalsDepenses)
      .where(and(
        eq(approvalsDepenses.depenseId, depense.id),
        eq(approvalsDepenses.entrepriseId, entrepriseId),
        eq(approvalsDepenses.etape, etape),
        eq(approvalsDepenses.statut, 'en_attente'),
      )).limit(1);
    if (!pending) throw new Error(`Étape d’approbation ${etape} introuvable (démo).`);
    await tx.update(approvalsDepenses).set({
      statut: 'approuvée', dateApprobation: new Date(), approbateurId: userId,
    }).where(eq(approvalsDepenses.id, pending.id));
    if (etape === 'manager') {
      await tx.insert(approvalsDepenses).values({
        entrepriseId, depenseId: depense.id, etape: 'comptable', statut: 'en_attente',
      });
    }
  }
  const montantApprouve = Number(depense.montant);
  const charge = await createEcritureChargeNoteFrais({
    entrepriseId, depenseId: depense.id, dateDepense: depense.dateDepense,
    description: depense.description, montant: montantApprouve,
    compteChargeId: categorie.compteComptableId, executor: tx,
  });
  const [updated] = await tx.update(depenses).set({
    statut: 'approuvée', montantApprouve: fmt2(montantApprouve), updatedAt: new Date(),
  }).where(eq(depenses.id, depense.id)).returning();
  return { ...updated, ecritureId: charge.ecriture.id };
}

async function reimburseExpense(tx, entrepriseId, userId, depense, {
  montant, dateRemboursement, methodePaiement, compteBancaireId = null,
}) {
  const [remboursement] = await tx.insert(remboursementsEmployes).values({
    entrepriseId, depenseId: depense.id, montantRembourse: fmt2(montant),
    dateRemboursement, methodePaiement, statut: 'complété',
  }).returning();
  await tx.update(depenses).set({
    montantRembourse: fmt2(montant), statut: 'remboursée', updatedAt: new Date(),
  }).where(eq(depenses.id, depense.id));
  const ecriture = await createEcritureDepense({
    entrepriseId, reference: `RMB-${remboursement.id}`, dateRemboursement,
    employeNom: 'Aya Kouassi', description: depense.description, montant: fmt2(montant),
    modePaiement: methodePaiement === 'especes' ? 'especes' : 'virement',
    compteBancaireId: compteBancaireId || null, executor: tx,
  });
  if (!ecriture) throw new Error('Écriture de remboursement impossible (démo).');
  if (compteBancaireId) {
    await addTresorerie(tx, entrepriseId, {
      compteBancaireId, type: 'decaissement', montant, dateTransaction: dateRemboursement,
      categorie: 'Dépense', description: `Remboursement ${depense.description}`,
      tiersNom: 'Aya Kouassi', numeroPiece: `RMB-${remboursement.id}`,
      modePaiement: methodePaiement, userId,
    });
  }
  return remboursement;
}

// ---------------------------------------------------------------------------
// TVA (mêmes filtres que calculerTva dans routes/impots.js)
// ---------------------------------------------------------------------------

async function calculerTvaSeed(tx, entrepriseId, dateDebut, dateFin) {
  const collectee = await tx.execute(sql`
    SELECT COALESCE(SUM(le.credit), 0) - COALESCE(SUM(le.debit), 0) AS montant
    FROM lignes_ecriture le
    JOIN ecritures e ON le.ecriture_id = e.id
    JOIN comptes_comptables cc ON le.compte_comptable_id = cc.id
    WHERE e.entreprise_id = ${entrepriseId} AND e.valide = true
      AND cc.numero LIKE '443%' AND cc.numero NOT LIKE '4434%'
      AND e.date_ecriture >= ${dateDebut} AND e.date_ecriture <= ${dateFin}
  `);
  const deductible = await tx.execute(sql`
    SELECT COALESCE(SUM(le.debit), 0) - COALESCE(SUM(le.credit), 0) AS montant
    FROM lignes_ecriture le
    JOIN ecritures e ON le.ecriture_id = e.id
    JOIN comptes_comptables cc ON le.compte_comptable_id = cc.id
    WHERE e.entreprise_id = ${entrepriseId} AND e.valide = true
      AND cc.numero LIKE '445%'
      AND e.date_ecriture >= ${dateDebut} AND e.date_ecriture <= ${dateFin}
  `);
  const tvaCollectee = Number(collectee.rows?.[0]?.montant || 0);
  const tvaDeductible = Number(deductible.rows?.[0]?.montant || 0);
  return { tvaCollectee, tvaDeductible, tvaADecaisser: tvaCollectee - tvaDeductible };
}

/**
 * Déclaration TVA du mois, déclarée et payée par virement le 10 du mois
 * suivant (28 décembre pour décembre, avant la clôture).
 */
async function createTvaDeclaration(tx, entrepriseId, userId, banque, mois) {
  const range = monthRange(mois);
  const tva = await calculerTvaSeed(tx, entrepriseId, range.debut, range.fin);
  const dateDeclaration = mois === 12 ? D(12, 28) : D(mois + 1, 10);
  const referencePaiement = `DEMO-PAIEMENT-TVA-2025-${String(mois).padStart(2, '0')}`;
  const [declaration] = await tx.insert(declarationsFiscales).values({
    entrepriseId, type: 'tva', periode: range.periode,
    montant: fmt2(tva.tvaADecaisser), statut: 'payée',
    numeroDeclaration: `DEMO-OTR-2025-${String(mois).padStart(2, '0')}-001`,
    dateDeclaration,
    dateSoumission: new Date(`${dateDeclaration}T09:00:00.000Z`),
    datePaiement: new Date(`${dateDeclaration}T09:30:00.000Z`),
    referencePaiement,
    notes: JSON.stringify({
      version: 1, pays: 'togo', dateDebut: range.debut, dateFin: range.fin,
      source: 'écritures comptables validées (démo)',
      tvaCollectee: tva.tvaCollectee, tvaDeductible: tva.tvaDeductible,
      tvaADecaisser: tva.tvaADecaisser,
    }),
  }).returning();
  if (tva.tvaADecaisser > 0) {
    await createEcriturePaiementImpot({
      entrepriseId, reference: referencePaiement, datePaiement: dateDeclaration,
      typeImpot: 'tva', montant: tva.tvaADecaisser, periode: range.periode,
      modePaiement: 'virement', compteBancaireId: banque.id, executor: tx,
    });
    await addTresorerie(tx, entrepriseId, {
      compteBancaireId: banque.id, type: 'decaissement', montant: tva.tvaADecaisser,
      dateTransaction: dateDeclaration, categorie: 'Impôt',
      description: `Paiement TVA ${range.periode} (démo)`, tiersNom: 'OTR Togo',
      numeroPiece: referencePaiement, modePaiement: 'virement', userId,
    });
  }
  return { declaration, ...tva };
}

// ---------------------------------------------------------------------------
// Rapprochement bancaire
// ---------------------------------------------------------------------------

async function createRapprochement(tx, entrepriseId, userId, banque, {
  dateDebut, dateFin, dateRapprochement, statut = 'valide', notes = null,
}) {
  const toutes = await tx.select().from(transactionsTresorerie).where(and(
    eq(transactionsTresorerie.entrepriseId, entrepriseId),
    eq(transactionsTresorerie.compteBancaireId, banque.id),
    sql`${transactionsTresorerie.dateTransaction} <= ${dateFin}`,
  ));
  let solde = Number(banque.soldeInitial || 0);
  for (const row of toutes) {
    solde += row.type === 'encaissement' ? Number(row.montant) : -Number(row.montant);
  }
  const [rapprochement] = await tx.insert(rapprochementsBancaires).values({
    entrepriseId, compteBancaireId: banque.id, dateRapprochement,
    dateDebut, dateFin, soldeReleve: fmt2(solde), soldeComptable: fmt2(solde),
    ecart: '0', statut, notes, userId,
  }).returning();
  const aMarquer = toutes.filter((row) =>
    row.dateTransaction >= dateDebut && row.dateTransaction <= dateFin);
  for (const row of aMarquer) {
    await tx.update(transactionsTresorerie).set({
      rapproche: true, rapprochementId: rapprochement.id,
    }).where(eq(transactionsTresorerie.id, row.id));
  }
  return rapprochement;
}

// ---------------------------------------------------------------------------
// Inventaire tournant (lot du 4 déc. 2026 : vrai inventaire INV-2025-000NNN,
// mouvements d'ajustement avec entrepot_id — jamais de fausse référence)
// ---------------------------------------------------------------------------

async function applyInventory(tx, entrepriseId, userId, {
  entrepotId, dateInventaire, counts, notes = null,
}) {
  const [inventaire] = await tx.insert(inventairesTournants).values({
    entrepriseId, entrepotId, dateDebut: dateInventaire, dateFin: dateInventaire,
    statut: 'valide', userId,
  }).returning();
  const numero = `INV-${yearOf(dateInventaire)}-${String(inventaire.id).padStart(6, '0')}`;
  await tx.update(inventairesTournants).set({ numero }).where(eq(inventairesTournants.id, inventaire.id));
  for (const count of counts) {
    const ecart = Number(count.quantiteComptee) - Number(count.quantiteSysteme);
    await tx.insert(lignInventairesTournants).values({
      inventaireId: inventaire.id, produitId: count.produit.id,
      quantiteSysteme: String(count.quantiteSysteme), quantiteComptee: String(count.quantiteComptee),
      ecart: String(ecart),
    });
    if (ecart === 0) continue;
    // Comme POST /produits/:id/ajuster-stock : mouvement d'ajustement
    // (quantité = |écart|), couche de valorisation créée ou consommée,
    // stock global + stock par entrepôt mis à jour.
    // Prix unitaire de l'ajustement : CMV consommé (écart négatif) ou coût
    // moyen du produit (écart positif) — le journal l'affiche au lieu de « — ».
    let prixAjustement = Number(count.produit.coutMoyen || 0) || null;
    if (ecart < 0) {
      const costingAjustement = await consumeStockValuation(tx, {
        entrepriseId, produitId: count.produit.id, quantity: Math.abs(ecart),
      });
      if (costingAjustement.coutConsomme > 0) {
        prixAjustement = costingAjustement.coutConsomme / Math.abs(ecart);
      }
    }
    const [movement] = await tx.insert(mouvementsStock).values({
      entrepriseId, produitId: count.produit.id, type: 'ajustement',
      quantite: String(Math.abs(ecart)), reference: numero, entrepotId,
      prixUnitaire: prixAjustement != null ? prixAjustement.toFixed(4) : null,
      notes: notes || `Ajustement inventaire ${numero} (démo)`, userId,
    }).returning();
    if (ecart > 0) {
      const unitCost = Number(count.produit.coutMoyen || 0);
      await createStockValuationLayer(tx, {
        entrepriseId, produitId: count.produit.id, mouvementId: movement.id,
        quantity: ecart, totalCost: ecart * unitCost, unitCost,
        productSnapshot: count.produit, ensureOpening: false,
      });
    }
    // Écart négatif : la consommation des couches est déjà faite ci-dessus.
    await tx.update(produits).set({
      quantite: sql`${produits.quantite} + ${ecart}`, updatedAt: new Date(),
    }).where(eq(produits.id, count.produit.id));
    await updateStockEntrepot(tx, entrepriseId, count.produit.id, entrepotId, ecart);
    // Audit : l'ajustement d'inventaire apparaît dans l'« Historique » du produit.
    await auditSeed(tx, entrepriseId, userId, {
      action: 'UPDATE', table: 'produits', recordId: count.produit.id,
      description: `Ajustement inventaire ${numero} (démo) : ${count.produit.nom} — écart ${ecart > 0 ? '+' : ''}${ecart}`,
      ancienneValeur: { quantiteSysteme: count.quantiteSysteme },
      nouvelleValeur: { quantiteComptee: count.quantiteComptee },
      createdAt: `${dateInventaire}T10:00:00Z`,
    });
  }
  return { ...inventaire, numero };
}

/** Stock par entrepôt d'un produit (quantité disponible) à un instant donné. */
async function stockEntrepotDe(tx, entrepriseId, produitId, entrepotId) {
  const [row] = await tx.select().from(stockParEntrepot).where(and(
    eq(stockParEntrepot.entrepriseId, entrepriseId),
    eq(stockParEntrepot.produitId, produitId),
    eq(stockParEntrepot.entrepotId, entrepotId),
  )).limit(1);
  return Number(row?.quantiteDisponible || 0);
}

// ---------------------------------------------------------------------------
// Seed principal
// ---------------------------------------------------------------------------

/**
 * Remplit une entreprise démo (déjà créée, plan SYSCOHADA initialisé) avec
 * l'exercice complet 2025, puis clôture l'exercice. Tout se passe dans une
 * seule transaction tenant : en cas d'échec, rien n'est persisté.
 */
// Corps du seed, réutilisable dans une transaction existante (reset de la
// démo fixe : wipe + reseed atomiques dans une seule transaction — si le
// reseed échoue, le wipe est annulé aussi).
export async function seedDemoEnterpriseTx(tx, eid, demoUserId) {
  const p = `DEMO-${eid}`;
    await configureComptesAutomatiques(tx, eid);

    // --- Trésorerie ---------------------------------------------------------
    const compteBanque = await getCompteId(tx, eid, '521');
    const compteCaisse = await getCompteId(tx, eid, '571');
    const [banque, caisse] = await tx.insert(comptesBancaires).values([
      {
        entrepriseId: eid, nomCompte: 'Banque principale — Démo', numeroCompte: 'TG-ECB-0001-DEMO',
        banque: 'Ecobank Togo (démo)', soldeInitial: '1500000.00', soldeActuel: '1500000.00',
        type: 'banque', compteComptableId: compteBanque,
      },
      {
        entrepriseId: eid, nomCompte: 'Caisse — Démo', numeroCompte: 'CAISSE-DEMO',
        banque: 'Caisse (démo)', soldeInitial: '500000.00', soldeActuel: '500000.00',
        type: 'caisse', compteComptableId: compteCaisse,
      },
    ]).returning();

    // --- Tiers ---------------------------------------------------------------
    const clientsSeed = await tx.insert(clients).values([
      {
        entrepriseId: eid, numeroClient: `${p}-CLI-001`, nom: 'Coopérative Agri-Sud — Kpalimé (démo)',
        type: 'entreprise', email: 'contact-agrisud@demo.invalid', telephone: '+228 90 11 22 33',
        adresse: 'Quartier Avédji, Kpalimé (démo)', ville: 'Kpalimé', pays: 'Togo', delaiPaiement: 30,
      },
      {
        entrepriseId: eid, numeroClient: `${p}-CLI-002`, nom: 'Ferme des Plateaux — Atakpamé (démo)',
        type: 'entreprise', email: 'contact-plateaux@demo.invalid', telephone: '+228 91 22 33 44',
        adresse: 'Route de Sokodé, Atakpamé (démo)', ville: 'Atakpamé', pays: 'Togo', delaiPaiement: 30,
      },
      {
        entrepriseId: eid, numeroClient: `${p}-CLI-003`, nom: 'Établissements Améyo — Lomé (démo)',
        type: 'entreprise', email: 'contact-ameyo@demo.invalid', telephone: '+228 92 33 44 55',
        adresse: 'Hédzranawoé, Lomé (démo)', ville: 'Lomé', pays: 'Togo', delaiPaiement: 7,
      },
      {
        entrepriseId: eid, numeroClient: `${p}-CLI-004`, nom: 'Quincaillerie Moderne — Sokodé (démo)',
        type: 'entreprise', email: 'contact-quincaillerie@demo.invalid', telephone: '+228 93 44 55 66',
        adresse: 'Centre-ville, Sokodé (démo)', ville: 'Sokodé', pays: 'Togo', delaiPaiement: 30,
      },
    ]).returning();
    const clientByNumero = new Map(clientsSeed.map((client) => [client.numeroClient, client]));
    const cliAgriSud = clientByNumero.get(`${p}-CLI-001`);
    const cliPlateaux = clientByNumero.get(`${p}-CLI-002`);
    const cliAmeyo = clientByNumero.get(`${p}-CLI-003`);
    const cliQuincaillerie = clientByNumero.get(`${p}-CLI-004`);
    const clientsRotation = [cliAgriSud, cliPlateaux, cliAmeyo, cliQuincaillerie];

    const fournisseursSeed = await tx.insert(fournisseurs).values([
      {
        entrepriseId: eid, numeroFournisseur: `${p}-FOU-001`, raisonSociale: 'AgroParts Import (démo)',
        contactPrincipal: 'M. Kossi Agbeko', email: 'contact-agroparts@demo.invalid',
        telephone: '+228 96 11 22 33', adresse: 'Zone portuaire, Lomé (démo)', delaiPaiement: 30,
      },
      {
        entrepriseId: eid, numeroFournisseur: `${p}-FOU-002`, raisonSociale: 'Transport Horizon (démo)',
        contactPrincipal: 'Mme Afi Lawson', email: 'contact-horizon@demo.invalid',
        telephone: '+228 97 22 33 44', adresse: 'Bè, Lomé (démo)', delaiPaiement: 15,
      },
      {
        entrepriseId: eid, numeroFournisseur: `${p}-FOU-003`, raisonSociale: 'Emballages du Golfe (démo)',
        contactPrincipal: 'M. Yao Mensah', email: 'contact-emballages@demo.invalid',
        telephone: '+228 98 33 44 55', adresse: 'Agoè, Lomé (démo)', delaiPaiement: 30,
      },
    ]).returning();
    const fournisseurByNumero = new Map(fournisseursSeed.map((fournisseur) => [fournisseur.numeroFournisseur, fournisseur]));
    const fouAgroParts = fournisseurByNumero.get(`${p}-FOU-001`);
    const fouTransport = fournisseurByNumero.get(`${p}-FOU-002`);
    const fouEmballages = fournisseurByNumero.get(`${p}-FOU-003`);

    // --- Entrepôts (les 2 apparaissent dans le journal des mouvements) -------
    const [entrepotPrincipal, entrepotSecondaire] = await tx.insert(entrepots).values([
      {
        entrepriseId: eid, nom: 'Entrepôt principal (démo)', adresse: 'Agoè, Lomé (démo)',
        responsable: 'Aya Kouassi', telephone: '+228 90 55 66 77',
      },
      {
        entrepriseId: eid, nom: 'Entrepôt secondaire (démo)', adresse: 'Kpalimé (démo)',
        responsable: 'Kossi Agbeko', telephone: '+228 90 66 77 88',
      },
    ]).returning();
    // Mois impairs → entrepôt principal, mois pairs → entrepôt secondaire.
    const entrepotDuMois = (mois) => (mois % 2 === 1 ? entrepotPrincipal : entrepotSecondaire);

    // --- Catégories de stock (complétude, 4 déc. 2026) -------------------------
    // Sans elles, l'onglet « Catégories » du module Stock était vide.
    const [catDenrees, catMateriaux] = await tx.insert(categoriesStock).values([
      { entrepriseId: eid, nom: 'Denrées alimentaires', description: 'Riz, huile et produits alimentaires (démo)', codeCategorie: 'DENREES' },
      { entrepriseId: eid, nom: 'Matériaux de construction', description: 'Ciment et matériaux (démo)', codeCategorie: 'MATERIAUX' },
    ]).returning();

    // --- Produits ------------------------------------------------------------
    // Marchandises avec stock (le CMUP est le circuit à démontrer).
    // Stock initial réparti entre les 2 entrepôts. Seuils d'alerte : seul le
    // Riz passe sous son seuil en fin d'exercice (voir alertes en fin de seed).
    const marchandises = [
      { reference: `${p}-PRD-RIZ`, nom: 'Riz 50 kg', cout: 18000, prix: 25000, stockPrincipal: 30, stockSecondaire: 10, unite: 'sac', categorie: catDenrees, stockMinimum: 40 },
      { reference: `${p}-PRD-HUILE`, nom: 'Huile 5 L', cout: 6500, prix: 9000, stockPrincipal: 40, stockSecondaire: 20, unite: 'bidon', categorie: catDenrees, stockMinimum: 25 },
      { reference: `${p}-PRD-CIMENT`, nom: 'Ciment 50 kg', cout: 3800, prix: 5000, stockPrincipal: 70, stockSecondaire: 30, unite: 'sac', categorie: catMateriaux, stockMinimum: 40 },
    ];
    const produitsSeed = await tx.insert(produits).values(marchandises.map((m) => ({
      entrepriseId: eid, reference: m.reference, nom: m.nom, uniteMesure: m.unite,
      quantite: String(m.stockPrincipal + m.stockSecondaire), prixAchat: fmt2(m.cout), prixVente: fmt2(m.prix),
      coutMoyen: fmt2(m.cout), valorisationMethod: 'CMP', fournisseurId: fouAgroParts.id,
      categoriId: m.categorie.id, stockMinimum: String(m.stockMinimum),
    }))).returning();
    const produitByReference = new Map(produitsSeed.map((produit) => [produit.reference, produit]));
    const riz = produitByReference.get(`${p}-PRD-RIZ`);
    const huile = produitByReference.get(`${p}-PRD-HUILE`);
    const ciment = produitByReference.get(`${p}-PRD-CIMENT`);
    const stockInitialLignes = [];
    for (const m of marchandises) {
      const produit = produitByReference.get(m.reference);
      for (const [entrepot, quantite] of [[entrepotPrincipal, m.stockPrincipal], [entrepotSecondaire, m.stockSecondaire]]) {
        stockInitialLignes.push({
          entrepriseId: eid, produitId: produit.id, entrepotId: entrepot.id,
          quantitePresente: String(quantite), quantiteReservee: '0', quantiteDisponible: String(quantite),
          emplacement: `A-${m.nom.slice(0, 3).toUpperCase()}`,
        });
      }
    }
    await tx.insert(stockParEntrepot).values(stockInitialLignes);
    const mouvementsOuverture = [];
    for (const m of marchandises) {
      const produit = produitByReference.get(m.reference);
      for (const [entrepot, quantite] of [[entrepotPrincipal, m.stockPrincipal], [entrepotSecondaire, m.stockSecondaire]]) {
        mouvementsOuverture.push({
          entrepriseId: eid, produitId: produit.id, type: 'entree', quantite: String(quantite),
          prixUnitaire: fmt2(m.cout), reference: 'Stock initial (démo)',
          notes: `Stock d’ouverture de la démonstration — ${entrepot.nom}`, userId: demoUserId,
          entrepotId: entrepot.id,
        });
      }
    }
    await tx.insert(mouvementsStock).values(mouvementsOuverture);
    for (const m of marchandises) {
      const produit = produitByReference.get(m.reference);
      await createEcritureOuvertureStock({
        entrepriseId: eid, produitId: produit.id, produitNom: produit.nom,
        reference: produit.reference,
        montant: (m.stockPrincipal + m.stockSecondaire) * m.cout,
        // Démo figée : le stock initial appartient à l'ouverture de
        // l'exercice 2025, pas au jour du reseed nocturne.
        dateEcriture: '2025-01-01', executor: tx,
      });
      await ensureOpeningValuationLayer(tx, {
        entrepriseId: eid, produitId: produit.id, productSnapshot: produit, force: true,
      });
    }

    // --- Table de prix (complétude, 4 déc. 2026) ------------------------------
    // Sans elle, l'onglet « Table de Prix » du module Clients était vide.
    // Marge = (prix − coût) / coût, prix calculé = prix de vente affiché.
    await tx.insert(produitPrix).values(marchandises.map((m) => {
      const produit = produitByReference.get(m.reference);
      return {
        entrepriseId: eid, produitId: produit.id, coutAchat: fmt2(m.cout),
        margeBruteCible: (((m.prix - m.cout) / m.cout) * 100).toFixed(2),
        prixVenteCalcule: fmt2(m.prix), prixVenteManuel: null,
        categorieClient: 'standard', canalVente: 'tous',
        dateEffet: '2025-01-01', devise: 'XOF', actif: true,
      };
    }));

    // Audit : création des 3 produits (visible dans « Historique Audit »
    // et dans l'onglet « Historique » de chaque produit).
    for (const m of marchandises) {
      const produit = produitByReference.get(m.reference);
      await auditSeed(tx, eid, demoUserId, {
        action: 'CREATE', table: 'produits', recordId: produit.id,
        description: `Produit créé (démo) : ${produit.nom}`,
        nouvelleValeur: { nom: produit.nom, reference: produit.reference, prixVente: produit.prixVente },
        createdAt: '2025-01-05T08:00:00Z',
      });
    }

    // --- Employé + catégories de dépenses --------------------------------------
    // Employés de démonstration (paie refaite le 12 déc. 2026, demande
    // de Cap) : 4 profils variés pour le module Paie Premium.
    const employesSeed = await tx.insert(employes).values([
      {
        entrepriseId: eid, userId: demoUserId, matricule: `${p}-EMP-01`,
        nom: 'Kouassi', prenom: 'Aya', telephone: '+228 90 55 66 77',
        email: 'aya-kouassi@demo.invalid', poste: 'Assistante administrative',
        categorie: 'Employée', numeroCNPS: 'DEMO-CNSS-001',
        departement: 'Administration', typeContrat: 'CDI', dateEmbauche: '2022-01-03',
        salaireBase: '180000.00', salaireMinimumCategorie: '103500.00',
        indemnitesRegulieresTransport: '15000.00',
        personnesACharge: 1, modePaiement: 'virement', actif: true,
      },
      {
        entrepriseId: eid, matricule: `${p}-EMP-02`,
        nom: 'Mensah', prenom: 'Koffi', telephone: '+228 91 66 77 88',
        email: 'koffi-mensah@demo.invalid', poste: 'Comptable',
        categorie: 'Cadre', numeroCNPS: 'DEMO-CNSS-002',
        departement: 'Finance', typeContrat: 'CDI', dateEmbauche: '2024-03-04',
        salaireBase: '350000.00', salaireMinimumCategorie: '161500.00',
        indemnitesRegulieresTransport: '20000.00',
        indemnitesRegulieresLogement: '25000.00', avantagesNatureLogement: '30000.00',
        personnesACharge: 2, modePaiement: 'virement', actif: true,
      },
      {
        entrepriseId: eid, matricule: `${p}-EMP-03`,
        nom: 'Agbeko', prenom: 'Efua', telephone: '+228 92 77 88 99',
        email: 'efua-agbeko@demo.invalid', poste: 'Commerciale',
        categorie: 'Employée', numeroCNPS: 'DEMO-CNSS-003',
        departement: 'Ventes', typeContrat: 'CDI', dateEmbauche: '2025-02-03',
        salaireBase: '120000.00', indemnitesRegulieresTransport: '10000.00',
        personnesACharge: 0, modePaiement: 'mobile_money', actif: true,
        rubriquesRecurrentes: [{ label: 'Prime commerciale', amount: 20000, type: 'gain', cnss: true, amu: true, irpp: true }],
      },
      {
        entrepriseId: eid, matricule: `${p}-EMP-04`,
        nom: 'Lawson', prenom: 'Yao', telephone: '+228 93 88 99 00',
        email: 'yao-lawson@demo.invalid', poste: 'Magasinier',
        categorie: 'Ouvrier', numeroCNPS: 'DEMO-CNSS-004',
        departement: 'Logistique', typeContrat: 'CDD', dateEmbauche: '2025-06-02',
        salaireBase: '75000.00', indemnitesRegulieresTransport: '5000.00',
        personnesACharge: 3, modePaiement: 'especes', actif: true,
      },
    ]).returning();
    const [employe] = employesSeed;

    // Second utilisateur (complétude, 4 déc. 2026) : sans lui, l'onglet
    // « Utilisateurs » de Paramètres ne montrait que l'administrateur.
    // Mot de passe aléatoire, non communiqué : la démo s'ouvre avec le
    // compte administrateur ; ce compte sert à montrer la gestion des rôles.
    await tx.insert(users).values({
      entrepriseId: eid, nom: 'Mensah', prenom: 'Koffi',
      email: 'comptable@demo.invalid', username: 'comptable_demo',
      passwordHash: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
      role: 'accountant', actif: true,
    });
    const catLoyer = await createExpenseCategory(tx, eid, 'Loyer', '622');
    const catElectricite = await createExpenseCategory(tx, eid, 'Électricité', '605');
    const catConsommables = await createExpenseCategory(tx, eid, 'Consommables', '604');
    const catTransport = await createExpenseCategory(tx, eid, 'Transport', '625');

    const payer = async (facture, client, { montant, modePaiement, reference, datePaiement }) => {
      // Compte de trésorerie : espèces → caisse, autres (virement, mobile
      // money, carte) → banque. Le chèque passe par payInvoiceByCheque.
      const compteBancaireId = modePaiement === 'especes' ? caisse.id : banque.id;
      return payInvoice(tx, eid, demoUserId, facture, client, {
        montant, modePaiement, reference, datePaiement, compteBancaireId,
      });
    };
    const payerFournisseur = async (facture, fournisseur, { montant, modePaiement, reference, datePaiement }) => {
      const compteBancaireId = modePaiement === 'especes' ? caisse.id : banque.id;
      return paySupplier(tx, eid, demoUserId, facture, fournisseur, {
        montant, modePaiement, reference, datePaiement, compteBancaireId,
      });
    };

    // --- Suivi de l'exercice -----------------------------------------------------
    const facturesA = [];
    const facturesB = [];
    const facturesAchat = [];
    const devisList = [];
    const avoirs = [];
    const bonsLivraisonList = [];
    const declarations = [];
    const rapprochements = [];
    const inventaires = [];
    let receptionsAutoCreees = 0;
    let factA3 = null; // facture A de mars (paiement partiel, solde en avril)
    let clientA3 = null;
    let faMars = null; // facture fournisseur de mars (paiement partiel)
    let chequeJuin = null; // paiement chèque de juin, à encaisser en juillet

    for (let m = 1; m <= 12; m += 1) {
      const idx = m - 1;
      const entrepotMois = entrepotDuMois(m);

      // --- Loyer du mois (2), approuvé + remboursé par virement ------------------
      const depLoyer = await createExpense(tx, eid, demoUserId, {
        categorie: catLoyer, montant: 120000, dateDepense: D(m, 2), description: `Loyer boutique — ${monthRange(m).periode} (démo)`,
      });
      await approveExpense(tx, eid, demoUserId, depLoyer, catLoyer);
      await reimburseExpense(tx, eid, demoUserId, depLoyer, {
        montant: 120000, dateRemboursement: D(m, 5), methodePaiement: 'virement', compteBancaireId: banque.id,
      });

      // --- Commande d'achat mensuelle (3) -----------------------------------------
      const totalHTCommande = QTE_ACHAT.riz * PRIX_ACHAT_2025.riz[idx]
        + QTE_ACHAT.huile * PRIX_ACHAT_2025.huile[idx]
        + QTE_ACHAT.ciment * PRIX_ACHAT_2025.ciment[idx];
      const [cmd] = await tx.insert(commandesAchat).values({
        entrepriseId: eid, numeroCommande: await nextCommandeAchat(tx, eid, DEMO_FISCAL_YEAR),
        fournisseurId: fouAgroParts.id, statut: 'confirmee', dateCommande: D(m, 3),
        dateLivraisonPrevue: D(m, 5), totalHT: fmt2(totalHTCommande),
        totalTVA: fmt2(tvaOf(totalHTCommande)), totalTTC: fmt2(totalHTCommande + tvaOf(totalHTCommande)),
        notes: `Commande de démonstration — ${monthRange(m).periode}`, userId: demoUserId,
      }).returning();
      await tx.insert(commandesAchatItems).values([
        { entrepriseId: eid, commandeId: cmd.id, produitId: riz.id, description: 'Riz 50 kg', quantite: String(QTE_ACHAT.riz), prixUnitaire: fmt2(PRIX_ACHAT_2025.riz[idx]), totalLigne: fmt2(QTE_ACHAT.riz * PRIX_ACHAT_2025.riz[idx]) },
        { entrepriseId: eid, commandeId: cmd.id, produitId: huile.id, description: 'Huile 5 L', quantite: String(QTE_ACHAT.huile), prixUnitaire: fmt2(PRIX_ACHAT_2025.huile[idx]), totalLigne: fmt2(QTE_ACHAT.huile * PRIX_ACHAT_2025.huile[idx]) },
        { entrepriseId: eid, commandeId: cmd.id, produitId: ciment.id, description: 'Ciment 50 kg', quantite: String(QTE_ACHAT.ciment), prixUnitaire: fmt2(PRIX_ACHAT_2025.ciment[idx]), totalLigne: fmt2(QTE_ACHAT.ciment * PRIX_ACHAT_2025.ciment[idx]) },
      ]);
      const receptionItems = [
        { produit: riz, quantite: QTE_ACHAT.riz, prixUnitaire: PRIX_ACHAT_2025.riz[idx] },
        { produit: huile, quantite: QTE_ACHAT.huile, prixUnitaire: PRIX_ACHAT_2025.huile[idx] },
        { produit: ciment, quantite: QTE_ACHAT.ciment, prixUnitaire: PRIX_ACHAT_2025.ciment[idx] },
      ];

      // --- Réception (5) : avril et octobre sont validés sans réception
      // rapprochée — le bon de réception est créé à la validation (lot du
      // 4 déc. 2026), les 10 autres mois ont leur réception d'abord.
      const isAutoReception = m === 4 || m === 10;
      let reception = null;
      if (!isAutoReception) {
        reception = await createReception(tx, eid, demoUserId, {
          fournisseur: fouAgroParts, commandeId: cmd.id, dateReception: D(m, 5),
          entrepotId: entrepotMois.id, items: receptionItems,
          notes: `Réception de démonstration — ${monthRange(m).periode}`,
        });
        await tx.update(commandesAchat).set({ statut: 'livree', updatedAt: new Date() })
          .where(eq(commandesAchat.id, cmd.id));
      }

      // --- Facture fournisseur marchandises (5) + validation -----------------------
      let fa = await createPurchaseInvoice(tx, eid, demoUserId, {
        fournisseur: fouAgroParts, numeroFactureFournisseur: `API-2025-${String(1000 + m)}`,
        commandeId: cmd.id, dateFacture: D(m, 5),
        items: receptionItems.map((item) => ({
          produitId: item.produit.id, description: item.produit.nom,
          quantite: item.quantite, prixUnitaire: item.prixUnitaire, uniteMesure: item.produit.uniteMesure,
        })),
        notes: `Facture fournisseur de démonstration — ${monthRange(m).periode}`,
      });
      if (isAutoReception) {
        reception = await createReception(tx, eid, demoUserId, {
          fournisseur: fouAgroParts, commandeId: null, dateReception: D(m, 5),
          entrepotId: entrepotMois.id, items: receptionItems,
          notes: `Réception auto-créée à la validation de la facture ${fa.numeroFacture} (démo)`,
        });
        receptionsAutoCreees += 1;
      }
      fa = await validatePurchaseInvoice(tx, eid, demoUserId, fa, fouAgroParts, {
        montantPending: totalHTCommande,
      });
      facturesAchat.push(fa);

      // --- Paiement fournisseur : mars partiel (solde en avril), décembre impayé ---
      const modeFou = MODE_FOURNISSEUR[idx];
      if (m === 3) {
        fa = await payerFournisseur(fa, fouAgroParts, {
          montant: Math.round(Number(fa.totalTTC) / 2), modePaiement: modeFou,
          reference: 'PAI-FA-M3-DEMO', datePaiement: D(3, 7),
        });
        faMars = fa;
      } else if (m !== 12) {
        fa = await payerFournisseur(fa, fouAgroParts, {
          montant: Number(fa.totalTTC), modePaiement: modeFou,
          reference: `PAI-FA-M${m}-DEMO`, datePaiement: D(m, 7),
        });
      }

      // --- Factures de services : transport (2, 5, 8, 11), emballages (3, 6, 9, 12) ---
      const moisTransport = [2, 5, 8, 11];
      const moisEmballages = [3, 6, 9, 12];
      if (moisTransport.includes(m)) {
        let faService = await createPurchaseInvoice(tx, eid, demoUserId, {
          fournisseur: fouTransport, numeroFactureFournisseur: `TH-2025-${String(2000 + m)}`,
          dateFacture: D(m, 6),
          items: [{ description: 'Transport marchandises (démo)', quantite: 1, prixUnitaire: 60000 }],
          notes: 'Facture fournisseur de démonstration — service',
        });
        faService = await validatePurchaseInvoice(tx, eid, demoUserId, faService, fouTransport, {});
        facturesAchat.push(faService);
        await payerFournisseur(faService, fouTransport, {
          montant: Number(faService.totalTTC),
          modePaiement: ['virement', 'especes', 'mobile_money', 'carte_bancaire'][moisTransport.indexOf(m)],
          reference: `PAI-TH-M${m}-DEMO`, datePaiement: D(m, 8),
        });
      }
      if (moisEmballages.includes(m)) {
        let faService = await createPurchaseInvoice(tx, eid, demoUserId, {
          fournisseur: fouEmballages, numeroFactureFournisseur: `EG-2025-${String(3000 + m)}`,
          dateFacture: D(m, 6),
          items: [{ description: 'Emballages et fournitures (démo)', quantite: 1, prixUnitaire: 50000 }],
          notes: 'Facture fournisseur de démonstration — service',
        });
        faService = await validatePurchaseInvoice(tx, eid, demoUserId, faService, fouEmballages, {});
        facturesAchat.push(faService);
        await payerFournisseur(faService, fouEmballages, {
          montant: Number(faService.totalTTC),
          modePaiement: ['especes', 'virement', 'mobile_money', 'carte_bancaire'][moisEmballages.indexOf(m)],
          reference: `PAI-EG-M${m}-DEMO`, datePaiement: D(m, 8),
        });
      }

      // --- Soldes de mars payés en avril ----------------------------------------------
      if (m === 4) {
        factA3 = await payer(factA3, clientA3, {
          montant: Number(factA3.soldeRestant), modePaiement: 'virement',
          reference: 'VIR-A3-R2-DEMO', datePaiement: D(4, 8),
        });
        faMars = await payerFournisseur(faMars, fouAgroParts, {
          montant: Number(faMars.soldeRestant), modePaiement: 'virement',
          reference: 'VIR-FA-M3-R2-DEMO', datePaiement: D(4, 6),
        });
      }

      // --- Encaissement du chèque de juin (5 juillet) -----------------------------------
      if (m === 7 && chequeJuin) {
        await encaisserCheque(tx, eid, demoUserId, chequeJuin, {
          dateEncaissement: D(7, 5), compteBancaireId: banque.id,
        });
        chequeJuin = null;
      }

      // --- Électricité (8) + transport (18) : approuvés + remboursés en espèces ---------
      const depElectricite = await createExpense(tx, eid, demoUserId, {
        categorie: catElectricite, montant: 30000, dateDepense: D(m, 8), description: `Électricité — ${monthRange(m).periode} (démo)`,
      });
      await approveExpense(tx, eid, demoUserId, depElectricite, catElectricite);
      await reimburseExpense(tx, eid, demoUserId, depElectricite, {
        montant: 30000, dateRemboursement: D(m, 11), methodePaiement: 'especes', compteBancaireId: caisse.id,
      });
      const depTransport = await createExpense(tx, eid, demoUserId, {
        categorie: catTransport, montant: 20000, dateDepense: D(m, 18), description: `Transport et carburant — ${monthRange(m).periode} (démo)`,
      });
      await approveExpense(tx, eid, demoUserId, depTransport, catTransport);
      await reimburseExpense(tx, eid, demoUserId, depTransport, {
        montant: 20000, dateRemboursement: D(m, 21), methodePaiement: 'especes', compteBancaireId: caisse.id,
      });
      if ([3, 6, 9, 12].includes(m)) {
        const depConsommables = await createExpense(tx, eid, demoUserId, {
          categorie: catConsommables, montant: 25000, dateDepense: D(m, 20), description: `Consommables de bureau — ${monthRange(m).periode} (démo)`,
        });
        await approveExpense(tx, eid, demoUserId, depConsommables, catConsommables);
        await reimburseExpense(tx, eid, demoUserId, depConsommables, {
          montant: 25000, dateRemboursement: D(m, 23), methodePaiement: 'especes', compteBancaireId: caisse.id,
        });
      }

      // --- Devis trimestriels (10) ---------------------------------------------------
      const devisPlan = {
        1: { client: cliAmeyo, statut: 'brouillon', items: [
          { description: 'Tenue de comptabilité mensuelle', quantite: 1, prixUnitaire: 75000 },
          { description: 'Déclaration TVA mensuelle', quantite: 1, prixUnitaire: 25000 },
        ] },
        3: { client: cliPlateaux, statut: 'acceptee', items: [
          { description: 'Établissement des états financiers', quantite: 1, prixUnitaire: 150000 },
        ] },
        6: { client: cliPlateaux, statut: 'acceptee', items: [
          { description: 'Établissement des états financiers', quantite: 1, prixUnitaire: 150000 },
        ] },
        9: { client: cliQuincaillerie, statut: 'brouillon', items: [
          { description: 'Conseil fiscal', quantite: 2, prixUnitaire: 20000 },
          { description: 'Tenue de comptabilité mensuelle', quantite: 1, prixUnitaire: 75000 },
        ] },
        12: { client: cliAmeyo, statut: 'acceptee', items: [
          { description: 'Tenue de comptabilité mensuelle', quantite: 1, prixUnitaire: 75000 },
          { description: 'Déclaration TVA mensuelle', quantite: 1, prixUnitaire: 25000 },
        ] },
      }[m];
      let devisMois = null;
      if (devisPlan) {
        const totalHTDevis = devisPlan.items.reduce((sum, item) => sum + Number(item.quantite) * Number(item.prixUnitaire), 0);
        const totalTVADevis = tvaOf(totalHTDevis);
        const [devisCree] = await tx.insert(devis).values({
          entrepriseId: eid, numeroDevis: await nextDevis(tx, eid, DEMO_FISCAL_YEAR),
          clientId: devisPlan.client.id, statut: devisPlan.statut, dateDevis: D(m, 10),
          dateExpiration: addDays(D(m, 10), 30),
          totalHT: fmt2(totalHTDevis), totalTVA: fmt2(totalTVADevis),
          totalTTC: fmt2(totalHTDevis + totalTVADevis),
          notes: `Devis de démonstration — ${monthRange(m).periode}`, userId: demoUserId,
        }).returning();
        await tx.insert(devisItems).values(devisPlan.items.map((item) => ({
          entrepriseId: eid, devisId: devisCree.id, description: item.description,
          quantite: String(item.quantite), prixUnitaire: fmt2(item.prixUnitaire),
          totalLigne: fmt2(Number(item.quantite) * Number(item.prixUnitaire)),
        })));
        devisList.push(devisCree);
        devisMois = devisCree;
      }

      // --- Facture client A : marchandises (12) + sortie de stock + paiement (14) ----
      const clientA = clientsRotation[idx % clientsRotation.length];
      const itemsA = [
        { produitId: riz.id, description: 'Riz 50 kg', quantite: QTE_VENTE_RIZ[idx], prixUnitaire: PRIX_VENTE.riz },
        { produitId: huile.id, description: 'Huile 5 L', quantite: QTE_VENTE_HUILE, prixUnitaire: PRIX_VENTE.huile },
        { produitId: ciment.id, description: 'Ciment 50 kg', quantite: QTE_VENTE_CIMENT[idx], prixUnitaire: PRIX_VENTE.ciment },
      ];
      let faClient = await createInvoice(tx, eid, demoUserId, {
        client: clientA, dateFacture: D(m, 12), items: itemsA,
        notes: `Facture client de démonstration — ${monthRange(m).periode}`,
      });
      faClient = await fulfillInvoice(tx, eid, demoUserId, faClient, entrepotMois.id);
      facturesA.push(faClient);
      const modeA = MODE_CLIENT_A[idx];
      if (m === 3) {
        // Mars : 60 % à la facturation, le solde en avril.
        faClient = await payer(faClient, clientA, {
          montant: Math.round(Number(faClient.totalTTC) * 0.6), modePaiement: modeA,
          reference: 'PAI-A3-P1-DEMO', datePaiement: D(3, 14),
        });
        factA3 = faClient;
        clientA3 = clientA;
      } else if (m === 6) {
        // Juin : paiement par chèque CHQ-2025-001, encaissé le 5 juillet.
        const { facture, paiement } = await payInvoiceByCheque(tx, eid, demoUserId, faClient, clientA, {
          montant: Number(faClient.totalTTC), reference: 'CHQ-2025-001', datePaiement: D(6, 20),
        });
        faClient = facture;
        chequeJuin = paiement;
      } else if (m === 9) {
        // Septembre : 50 % à la facturation, le solde reste impayé à la clôture.
        faClient = await payer(faClient, clientA, {
          montant: Math.round(Number(faClient.totalTTC) / 2), modePaiement: modeA,
          reference: 'PAI-A9-P1-DEMO', datePaiement: D(9, 14),
        });
      } else {
        faClient = await payer(faClient, clientA, {
          montant: Number(faClient.totalTTC), modePaiement: modeA,
          reference: `PAI-A${m}-DEMO`, datePaiement: D(m, 14),
        });
      }

      // --- Bon de livraison (13) — mars, juin, septembre ------------------------------
      if ([3, 6, 9].includes(m)) {
        const [bl] = await tx.insert(bonsLivraison).values({
          entrepriseId: eid, numero: await nextBonLivraison(tx, eid),
          factureId: faClient.id, clientId: clientA.id, dateLivraison: D(m, 13),
          statut: 'livre', notes: `Bon de livraison de démonstration — ${monthRange(m).periode}`,
          userId: demoUserId,
        }).returning();
        await tx.insert(bonLivraisonItems).values(itemsA.map((item) => ({
          entrepriseId: eid, bonLivraisonId: bl.id, produitId: item.produitId,
          description: item.description, quantite: String(item.quantite),
        })));
        bonsLivraisonList.push(bl);
      }

      // --- Facture client B : prestations (15) + paiement (17) --------------------------
      const isTrimestre = [3, 6, 9, 12].includes(m);
      const itemsB = isTrimestre
        ? [{ description: 'Établissement des états financiers', quantite: 1, prixUnitaire: 150000 }]
        : [
          { description: 'Tenue de comptabilité mensuelle', quantite: 1, prixUnitaire: 75000 },
          { description: 'Déclaration TVA mensuelle', quantite: 1, prixUnitaire: 25000 },
        ];
      let fbClient = await createInvoice(tx, eid, demoUserId, {
        client: isTrimestre ? cliPlateaux : cliAmeyo, dateFacture: D(m, 15), items: itemsB,
        notes: isTrimestre && devisMois
          ? `Converti du devis ${devisMois.numeroDevis} (démo)`
          : `Facture client de démonstration — ${monthRange(m).periode}`,
      });
      fbClient = await fulfillInvoice(tx, eid, demoUserId, fbClient, entrepotMois.id);
      facturesB.push(fbClient);
      const modeB = MODE_CLIENT_B[idx];
      if (m === 10) {
        // Octobre : paiement par chèque CHQ-2025-002, jamais encaissé à la clôture.
        const { facture } = await payInvoiceByCheque(tx, eid, demoUserId, fbClient, isTrimestre ? cliPlateaux : cliAmeyo, {
          montant: Number(fbClient.totalTTC), reference: 'CHQ-2025-002', datePaiement: D(10, 20),
        });
        fbClient = facture;
      } else if (m === 12) {
        // Décembre : facture B impayée à la clôture.
      } else {
        fbClient = await payer(fbClient, isTrimestre ? cliPlateaux : cliAmeyo, {
          montant: Number(fbClient.totalTTC), modePaiement: modeB,
          reference: `PAI-B${m}-DEMO`, datePaiement: D(m, 17),
        });
      }

      // --- Avoirs sur retour (25) : juin (Riz 2 sacs) et octobre (Ciment 3 sacs) ---------
      if (m === 6) {
        const avoir = await createAvoirRetour(tx, eid, demoUserId, faClient, clientA, riz, {
          quantite: 2, dateAvoir: D(6, 25), entrepotId: entrepotMois.id,
          motif: 'Retour client — 2 sacs de riz endommagés (démo)',
        });
        avoirs.push(avoir);
      }
      if (m === 10) {
        const avoir = await createAvoirRetour(tx, eid, demoUserId, faClient, clientA, ciment, {
          quantite: 3, dateAvoir: D(10, 25), entrepotId: entrepotMois.id,
          motif: 'Retour client — 3 sacs de ciment non conformes (démo)',
        });
        avoirs.push(avoir);
      }

      // --- Inventaires tournants (20) : mars, juin, septembre, décembre --------------
      // Écarts voulus : juin → Riz −2 (entrepôt secondaire), septembre →
      // Huile +2 (entrepôt principal) ; mars et décembre sans écart.
      if ([3, 6, 9, 12].includes(m)) {
        const deltas = new Map([
          [riz.id, m === 6 ? -2 : 0],
          [huile.id, m === 9 ? 2 : 0],
          [ciment.id, 0],
        ]);
        const counts = [];
        for (const produit of [riz, huile, ciment]) {
          const quantiteSysteme = await stockEntrepotDe(tx, eid, produit.id, entrepotMois.id);
          counts.push({
            produit, quantiteSysteme,
            quantiteComptee: quantiteSysteme + deltas.get(produit.id),
          });
        }
        const inventaire = await applyInventory(tx, eid, demoUserId, {
          entrepotId: entrepotMois.id, dateInventaire: D(m, 20), counts,
          notes: `Inventaire tournant de démonstration — ${monthRange(m).periode}`,
        });
        inventaires.push(inventaire);
      }

      // --- Écritures OD : provision juin, régularisation décembre ---------------------
      if (m === 6) {
        await createEcritureComptable({
          entrepriseId: eid, journalCode: 'OD', dateEcriture: D(6, 28),
          libelle: 'Provision pour risques — démonstration',
          numeroPiece: 'OD-2025-06-PROV-DEMO',
          lignes: [
            { numeroCompte: '681', debit: 20000, credit: 0, libelle: 'Dotation provision risques' },
            { numeroCompte: '190', debit: 0, credit: 20000, libelle: 'Provision pour risques' },
          ],
          executor: tx,
        });
      }
      if (m === 12) {
        await createEcritureComptable({
          entrepriseId: eid, journalCode: 'OD', dateEcriture: D(12, 27),
          libelle: 'Régularisation de clôture — démonstration',
          numeroPiece: 'OD-2025-12-REGUL-DEMO',
          lignes: [
            { numeroCompte: '471', debit: 5000, credit: 0, libelle: 'Compte d’attente — régularisation' },
            { numeroCompte: '758', debit: 0, credit: 5000, libelle: 'Produits divers — régularisation' },
          ],
          executor: tx,
        });
      }

      // --- TVA du mois : déclaration payée par virement (10 du mois suivant, 28/12) --
      const declaration = await createTvaDeclaration(tx, eid, demoUserId, banque, m);
      declarations.push(declaration);

      // --- Rapprochements bancaires : 30 juin (janv.–juin) et 31 déc. (juil.–déc.) ------
      if (m === 6) {
        rapprochements.push(await createRapprochement(tx, eid, demoUserId, banque, {
          dateDebut: '2025-01-01', dateFin: '2025-06-30', dateRapprochement: '2025-06-30',
          notes: 'Rapprochement bancaire semestriel de démonstration',
        }));
      }
      if (m === 12) {
        rapprochements.push(await createRapprochement(tx, eid, demoUserId, banque, {
          dateDebut: '2025-07-01', dateFin: '2025-12-31', dateRapprochement: '2025-12-31',
          notes: 'Rapprochement bancaire semestriel de démonstration',
        }));
      }
    }

    // --- Associations (complétude, 4 déc. 2026) --------------------------------
    // Sans elle, le module Associations (projets, budgets, financements,
    // dépenses de projet) était entièrement vide. Effet net sur le résultat
    // 2025 : +515 000 (subvention 600 000 − dépense 85 000).
    const [projetDemo] = await tx.insert(projetsAssociatifs).values({
      entrepriseId: eid, code: 'PROJ-2025-001', nom: 'Programme d’appui aux coopératives agricoles — Kpalimé',
      description: 'Appui aux coopératives agricoles de Kpalimé : intrants, formation et logistique (démo).',
      dateDebut: '2025-03-01', dateFin: '2025-12-31', budgetTotal: fmt2(1000000),
      devise: 'XOF', statut: 'actif', userId: demoUserId,
    }).returning();
    await tx.insert(budgetsProjetsAssociatifs).values([
      { entrepriseId: eid, projetId: projetDemo.id, poste: 'Intrants agricoles', montantAlloue: fmt2(500000), compteComptableId: null },
      { entrepriseId: eid, projetId: projetDemo.id, poste: 'Formation des coopératives', montantAlloue: fmt2(300000), compteComptableId: null },
      { entrepriseId: eid, projetId: projetDemo.id, poste: 'Logistique et transport', montantAlloue: fmt2(200000), compteComptableId: null },
    ]);
    const [financementDemo] = await tx.insert(financementsProjetsAssociatifs).values({
      entrepriseId: eid, projetId: projetDemo.id, bailleur: 'ONG Partenaire (démo)',
      montantEngage: fmt2(1000000), referenceConvention: 'CONV-2025-001',
    }).returning();
    // Versement de la subvention : banque (521) / subventions (74).
    const ecritureVersement = await createEcritureComptable({
      entrepriseId: eid, journalCode: 'BQ', journalNom: 'Banque', journalType: 'banque',
      dateEcriture: '2025-03-10', libelle: 'Versement ONG Partenaire — PROJ-2025-001',
      numeroPiece: 'PROJ-2025-001-FIN-001', executor: tx,
      lignes: [
        { compteComptableId: await getCompteId(tx, eid, '521'), debit: '600000.00', credit: '0.00', libelle: 'Réception financement PROJ-2025-001' },
        { compteComptableId: await getCompteId(tx, eid, '74'), debit: '0.00', credit: '600000.00', libelle: 'Subvention reçue — PROJ-2025-001' },
      ],
    });
    await tx.update(ecritures).set({ userId: demoUserId }).where(eq(ecritures.id, ecritureVersement.id));
    await tx.insert(versementsFinancementsProjets).values({
      entrepriseId: eid, financementId: financementDemo.id, montant: fmt2(600000),
      dateVersement: '2025-03-10', ecritureId: ecritureVersement.id,
      compteTresorerieId: await getCompteId(tx, eid, '521'),
      compteProduitId: await getCompteId(tx, eid, '74'),
      userId: demoUserId,
    });
    // Dépense de projet : créée en attente via createExpense, SANS approbation
    // (l'approbation comptabilise déjà la charge : la passer doublerait la
    // dépense), puis payée comme la route POST /depenses/:id/paiement.
    const depProjet = await createExpense(tx, eid, demoUserId, {
      categorie: catTransport, montant: 85000, dateDepense: D(6, 15),
      description: 'Carburant et transport — projet Kpalimé (démo)',
    });
    await tx.update(depenses).set({ projetId: projetDemo.id }).where(eq(depenses.id, depProjet.id));
    const ecriturePaiementProjet = await createEcritureComptable({
      entrepriseId: eid, journalCode: 'BQ', journalNom: 'Banque', journalType: 'banque',
      dateEcriture: '2025-06-20', libelle: 'Paiement Carburant et transport — projet Kpalimé — PROJ-2025-001',
      numeroPiece: 'PROJ-2025-001-D1-PAY-001', executor: tx,
      lignes: [
        { compteComptableId: await getCompteId(tx, eid, '625'), debit: '85000.00', credit: '0.00', libelle: 'Carburant et transport — projet Kpalimé' },
        { compteComptableId: await getCompteId(tx, eid, '521'), debit: '0.00', credit: '85000.00', libelle: 'Paiement dépense projet — PROJ-2025-001' },
      ],
    });
    await tx.update(ecritures).set({ userId: demoUserId }).where(eq(ecritures.id, ecriturePaiementProjet.id));
    await tx.insert(paiementsDepensesProjets).values({
      entrepriseId: eid, depenseId: depProjet.id, montant: fmt2(85000), datePaiement: '2025-06-20',
      numeroPiece: 'PROJ-2025-001-D1-PAY-001',
      compteTresorerieId: await getCompteId(tx, eid, '521'),
      compteChargeId: await getCompteId(tx, eid, '625'),
      ecritureId: ecriturePaiementProjet.id, userId: demoUserId,
    });

    // --- Clôture de l'exercice 2025 --------------------------------------------------
    // Le garde-fou de date autorise 2025 (31/12/2025 ≤ aujourd'hui).
    const cloture = await closeFiscalYear(tx, {
      entrepriseId: eid, fiscalYear: DEMO_FISCAL_YEAR, userId: demoUserId,
      audit: { userId: demoUserId, ipAddress: null, userAgent: 'demo-seed' },
    });

    // --- Paie de janvier 2026 (démo refaite, Cap 12 déc. 2026) ---------------------
    // Bulletins validés comptablement (journal SA : 641/645 → 421/431/
    // 4471/422), non payés : les totaux 2025 restent intacts, le flux
    // complet (bulletins, livre de paie, états DRC/IRPP, écriture) est
    // visible en lecture seule. Ajustements montrés : heures
    // supplémentaires du dimanche (Efua) et reprise d'avance (Yao).
    await tx.insert(parametresPaie).values({
      entrepriseId: eid, parametres: {}, numeroCnss: 'DEMO-CNSS-EMPLOYEUR',
    }).onConflictDoNothing();
    // Congé déjà pris (déc. 2025) : solde visible, sans effet sur la
    // paie de janvier 2026 ni sur les totaux 2025.
    await tx.insert(congesEmployes).values({
      entrepriseId: eid, employeId: employesSeed[2].id,
      dateDebut: '2025-12-08', dateFin: '2025-12-17', jours: '10.00',
      motif: 'Congé annuel (démo)',
    });
    const [periodePaieDemo] = await tx.insert(periodesPaie).values({
      entrepriseId: eid, annee: 2026, mois: 1, statut: 'brouillon', userId: demoUserId,
    }).returning();
    await generatePeriodBulletins(tx, eid, periodePaieDemo);
    const bulletinsDemo = await tx.select().from(bulletinsPaie)
      .where(eq(bulletinsPaie.periodeId, periodePaieDemo.id));
    const bulletinOf = (matricule) => bulletinsDemo.find(
      (b) => b.detail?.employee?.matricule === matricule,
    );
    await recalculateBulletin(tx, eid, periodePaieDemo, bulletinOf(`${p}-EMP-03`), [
      { type: 'heures_sup', hours: 6, category: 'sundayHolidayDay', label: 'Heures supplémentaires dimanche' },
    ]);
    await recalculateBulletin(tx, eid, periodePaieDemo, bulletinOf(`${p}-EMP-04`), [
      { type: 'avance', amount: 15000, label: 'Reprise avance sur salaire' },
    ]);
    const paieDemo = await validatePeriod(tx, eid, periodePaieDemo.id, demoUserId);
    await auditSeed(tx, eid, demoUserId, {
      action: 'UPDATE', table: 'periodes_paie', recordId: periodePaieDemo.id,
      description: `Paie validée (démo) : 01/2026, écriture ${paieDemo.ecriture.numeroEcriture}`,
      nouvelleValeur: { statut: 'validee', totaux: paieDemo.totaux },
      createdAt: '2026-01-31T10:00:00Z',
    });

    // --- Bilan d'ouverture 2026 (post-clôture) ------------------------------------------
    const comptes = await tx.execute(sql`
      SELECT id, numero, nom, type AS "typeCompte"
      FROM comptes_comptables WHERE entreprise_id = ${eid}
    `);
    const lignes = await tx.execute(sql`
      SELECT e.date_ecriture AS "dateEcriture", e.id AS "ecritureId",
             le.compte_comptable_id AS "compteId", le.debit, le.credit
      FROM lignes_ecriture le JOIN ecritures e ON le.ecriture_id = e.id
      WHERE e.entreprise_id = ${eid} AND e.valide = true
    `);
    const opening = await findLatestActiveOpening(tx, eid, '2026-01-01');
    const bilan2026 = calculerBilan({
      comptes: comptes.rows, lignes: lignes.rows, opening,
      dateDebut: '2026-01-01', dateFin: '2026-12-31',
    });

    // --- Totaux de l'exercice -----------------------------------------------------------
    const totVentes = await tx.execute(sql`
      SELECT COALESCE(SUM(total_ht), 0) AS "totalHT", COALESCE(SUM(total_tva), 0) AS "totalTVA",
             COALESCE(SUM(total_ttc), 0) AS "totalTTC", COUNT(*)::int AS "nombre"
      FROM factures WHERE entreprise_id = ${eid}
    `);
    const totAchats = await tx.execute(sql`
      SELECT COALESCE(SUM(total_ht), 0) AS "totalHT", COALESCE(SUM(total_tva), 0) AS "totalTVA",
             COALESCE(SUM(total_ttc), 0) AS "totalTTC", COUNT(*)::int AS "nombre"
      FROM factures_achat WHERE entreprise_id = ${eid}
    `);
    const totTva = await tx.execute(sql`
      SELECT COALESCE(SUM(montant), 0) AS "payee" FROM declarations_fiscales
      WHERE entreprise_id = ${eid} AND type = 'tva'
    `);
    const totMouvements = await tx.execute(sql`
      SELECT type, COUNT(*)::int AS "nombre", COUNT(DISTINCT entrepot_id)::int AS "entrepots"
      FROM mouvements_stock WHERE entreprise_id = ${eid} GROUP BY type
    `);
    const mouvementsSansEntrepot = await tx.execute(sql`
      SELECT COUNT(*)::int AS "nombre" FROM mouvements_stock
      WHERE entreprise_id = ${eid} AND entrepot_id IS NULL
    `);
    const totCheques = await tx.execute(sql`
      SELECT statut_cheque AS "statut", COUNT(*)::int AS "nombre"
      FROM paiements WHERE entreprise_id = ${eid} AND mode_paiement = 'cheque'
      GROUP BY statut_cheque
    `);
    const soldesTresorerie = await tx.execute(sql`
      SELECT nom_compte AS "nom", solde_actuel AS "solde" FROM comptes_bancaires
      WHERE entreprise_id = ${eid} ORDER BY id
    `);
    const stocks = await tx.execute(sql`
      SELECT p.nom, p.quantite AS "quantiteTotale",
             COALESCE(SUM(CASE WHEN e.nom LIKE 'Entrepôt principal%' THEN s.quantite_disponible END), 0) AS "principal",
             COALESCE(SUM(CASE WHEN e.nom LIKE 'Entrepôt secondaire%' THEN s.quantite_disponible END), 0) AS "secondaire"
      FROM produits p
      LEFT JOIN stock_par_entrepot s ON s.produit_id = p.id AND s.entreprise_id = ${eid}
      LEFT JOIN entrepots e ON e.id = s.entrepot_id
      WHERE p.entreprise_id = ${eid} GROUP BY p.id, p.nom, p.quantite ORDER BY p.id
    `);

    await tx.insert(parametresFiscaux).values({
      entrepriseId: eid, pays: 'togo', administrationNom: 'OTR',
      regimeImposition: 'reel-simplifie', centreImpots: 'Lomé (démo)',
    });

    // --- Complétude (décision de Cap, 4 déc. 2026) ------------------------------
    // Modules sans données dans l'ancien seed : écritures récurrentes,
    // intégrations (clés API, webhooks, sauvegardes), taux de change,
    // alertes de stock, audit des factures/dépenses. Modèles uniquement
    // pour les récurrentes (aucune génération en 2025 : les totaux ne bougent pas).
    const [journalOD] = await tx.select().from(journaux)
      .where(and(eq(journaux.entrepriseId, eid), eq(journaux.code, 'OD'))).limit(1);
    await tx.insert(ecrituresRecurrentes).values([
      {
        entrepriseId: eid, nom: 'Abonnement internet et téléphone', journalId: journalOD.id,
        frequence: 'mensuel', jourDuMois: 5, dateDebut: '2025-01-05',
        prochaineDateGeneration: '2026-01-05', derniereDateGeneration: '2025-12-05',
        montantReference: '25000.00',
        lignesModele: JSON.stringify([
          { compteId: await getCompteId(tx, eid, '626'), montant: '25000.00', type: 'debit', description: 'Abonnement internet et téléphone' },
          { compteId: await getCompteId(tx, eid, '521'), montant: '25000.00', type: 'credit', description: 'Prélèvement banque' },
        ]),
        actif: true,
      },
      {
        entrepriseId: eid, nom: 'Assurance RC professionnelle', journalId: journalOD.id,
        frequence: 'trimestriel', jourDuMois: 10, moisDebut: 1, dateDebut: '2025-01-10',
        prochaineDateGeneration: '2026-01-10', derniereDateGeneration: '2025-10-10',
        montantReference: '45000.00',
        lignesModele: JSON.stringify([
          { compteId: await getCompteId(tx, eid, '616'), montant: '45000.00', type: 'debit', description: 'Assurance RC professionnelle' },
          { compteId: await getCompteId(tx, eid, '401'), montant: '45000.00', type: 'credit', description: 'Assureur — à payer' },
        ]),
        actif: true,
      },
    ]);

    // Clé API lecture seule (clé en clair jetée : seule l'empreinte est stockée).
    const apiKeyPrefix = `co_${crypto.randomBytes(4).toString('hex')}`;
    const apiKeyPlain = crypto.randomBytes(32).toString('hex');
    await tx.insert(apiKeys).values({
      entrepriseId: eid, nom: 'Clé démo — lecture seule',
      keyHash: createHash('sha256').update(apiKeyPlain).digest('hex'),
      keyPrefix: apiKeyPrefix, permissions: ['read'], createdBy: demoUserId, actif: true,
    });
    // Webhook vers un hôte inexistant : 1 livraison en échec (le module montre
    // un cas réel d'échec, sans jamais appeler un vrai service).
    const [webhookDemo] = await tx.insert(webhookSubscriptions).values({
      entrepriseId: eid, nom: 'Notifications factures (démo)',
      url: 'https://hooks.demo.invalid/comptaorion',
      evenements: ['facture.created', 'paiement.created'],
      secret: encryptWebhookSecret(crypto.randomBytes(32).toString('hex')),
      actif: true, failureCount: 1, lastDeliveryStatus: 'echec',
      lastDeliveryAt: new Date('2025-12-15T10:00:00Z'),
    }).returning();
    await tx.insert(webhookDeliveries).values({
      subscriptionId: webhookDemo.id, evenement: 'facture.created',
      payload: { evenement: 'facture.created', numeroFacture: 'FACT-2025-0012', totalTTC: 118000 },
      responseStatus: null, responseBody: 'Échec de livraison — hôte hooks.demo.invalid injoignable (démo)',
      durationMs: 12, tentative: 1, statut: 'echec', createdAt: new Date('2025-12-15T10:00:00Z'),
    });
    await tx.insert(backupConfigs).values({
      entrepriseId: eid, nom: 'Sauvegarde hebdomadaire (démo)', frequence: 'weekly',
      heureExecution: '02:00', destination: 'local',
      configDestination: { dossier: 'sauvegardes/demo' },
      format: 'json', actif: true,
    });

    // Taux de change (module Paramètres → Taux de Change).
    await tx.insert(tauxChange).values([
      { entrepriseId: eid, deviseSource: 'EUR', deviseCible: 'XOF', taux: '655.957', dateEffet: '2025-12-31', source: 'manuel' },
      { entrepriseId: eid, deviseSource: 'USD', deviseCible: 'XOF', taux: '602.50', dateEffet: '2025-12-31', source: 'manuel' },
    ]);

    // Alertes de stock : une alerte par (produit, entrepôt) sous le seuil.
    // Attendu : exactement 1 (Riz, entrepôt secondaire, 34 < 40).
    const stocksAlerte = await tx.execute(sql`
      SELECT s.produit_id AS "produitId", s.entrepot_id AS "entrepotId",
             s.quantite_disponible AS "quantiteDisponible", p.stock_minimum AS "stockMinimum"
      FROM stock_par_entrepot s JOIN produits p ON p.id = s.produit_id
      WHERE s.entreprise_id = ${eid}
    `);
    let nombreAlertes = 0;
    for (const row of stocksAlerte.rows) {
      if (row.stockMinimum != null && Number(row.quantiteDisponible) < Number(row.stockMinimum)) {
        await tx.insert(alertesStock).values({
          entrepriseId: eid, produitId: row.produitId, entrepotId: row.entrepotId,
          type: 'seuil_min', quantiteActuelle: String(row.quantiteDisponible), seuil: String(row.stockMinimum),
          statut: 'active',
        });
        nombreAlertes += 1;
      }
    }

    // Audit : création de la dernière facture de décembre et du loyer de décembre.
    // Gardes : si la ligne n'existe pas, on saute simplement la ligne d'audit
    // (le seed ne doit jamais échouer sur ces lignes décoratives).
    const [derniereFacture] = await tx.select().from(factures)
      .where(eq(factures.entrepriseId, eid)).orderBy(desc(factures.id)).limit(1);
    if (derniereFacture) {
      await auditSeed(tx, eid, demoUserId, {
        action: 'CREATE', table: 'factures', recordId: derniereFacture.id,
        description: `Facture créée (démo) : ${derniereFacture.numeroFacture}`,
        nouvelleValeur: { numeroFacture: derniereFacture.numeroFacture, totalTTC: derniereFacture.totalTTC },
        createdAt: '2025-12-20T09:00:00Z',
      });
    }
    const [loyerDecembre] = await tx.select().from(depenses)
      .where(and(eq(depenses.entrepriseId, eid), sql`description LIKE 'Loyer boutique%'`))
      .orderBy(desc(depenses.id)).limit(1);
    if (loyerDecembre) {
      await auditSeed(tx, eid, demoUserId, {
        action: 'CREATE', table: 'depenses', recordId: loyerDecembre.id,
        description: `Dépense créée (démo) : ${loyerDecembre.description}`,
        nouvelleValeur: { montant: loyerDecembre.montant, description: loyerDecembre.description },
        createdAt: '2025-12-02T09:00:00Z',
      });
    }
    const totAudit = await tx.execute(sql`SELECT COUNT(*)::int AS "nombre" FROM audit_logs WHERE entreprise_id = ${eid}`);
    const totUsers = await tx.execute(sql`SELECT COUNT(*)::int AS "nombre" FROM users WHERE entreprise_id = ${eid}`);

    return {
      entrepriseId: eid,
      exercice: DEMO_FISCAL_YEAR,
      facturesClient: facturesA.length + facturesB.length,
      facturesFournisseur: facturesAchat.length,
      devis: devisList.length,
      avoirs: avoirs.length,
      bonsLivraison: bonsLivraisonList.length,
      declarationsTva: declarations.length,
      rapprochements: rapprochements.length,
      inventaires: inventaires.length,
      receptionsAutoCreees,
      ventes: totVentes.rows?.[0],
      achats: totAchats.rows?.[0],
      tvaPayee: Number(totTva.rows?.[0]?.payee || 0),
      tvaParMois: declarations.map((d) => ({
        periode: d.declaration.periode, collectee: d.tvaCollectee,
        deductible: d.tvaDeductible, aDecaisser: d.tvaADecaisser,
      })),
      mouvements: totMouvements.rows,
      mouvementsSansEntrepot: Number(mouvementsSansEntrepot.rows?.[0]?.nombre || 0),
      cheques: totCheques.rows,
      tresorerie: soldesTresorerie.rows,
      stocks: stocks.rows,
      cloture: {
        exercice: DEMO_FISCAL_YEAR, resultatNet: cloture.details.resultatNet,
        typeResultat: cloture.details.typeResultat, compteResultat: cloture.details.compteResultat,
        ecritureCloture: cloture.details.ecritureCloture?.numero,
        ecritureOuverture: cloture.details.ecritureOuverture?.numero,
      },
      bilan2026: {
        actif: bilan2026.actif.total, passif: bilan2026.passif.total,
        equilibre: bilan2026.equilibre, resultatNet: bilan2026.resultatNet,
      },
      // Complétude (4 déc. 2026) : modules ajoutés au seed.
      // Paie de démonstration (janv. 2026 validée, non payée).
      paie: {
        employes: employesSeed.length,
        periode: '2026-01',
        statut: paieDemo.periode.statut,
        ecriture: paieDemo.ecriture.numeroEcriture,
        totaux: paieDemo.totaux,
      },
      completude: {
        categoriesStock: 2, produitPrix: 3, alertes: nombreAlertes,
        ecrituresRecurrentes: 2, projets: 1, budgetsProjet: 3, financementsProjet: 1,
        versementsProjet: 1, paiementsProjet: 1, clesApi: 1, webhooks: 1,
        livraisonsWebhook: 1, sauvegardes: 1, tauxChange: 2,
        auditLogs: Number(totAudit.rows?.[0]?.nombre || 0),
        utilisateurs: Number(totUsers.rows?.[0]?.nombre || 0),
      },
    };
}

export async function seedDemoEnterprise(entrepriseId, demoUserId) {
  const eid = Number(entrepriseId);
  return withTenantTransaction(eid, (tx) => seedDemoEnterpriseTx(tx, eid, demoUserId));
}

/**
 * Crée une entreprise démo : entreprise + utilisateur admin + client SaaS +
 * abonnement démo (plan d'essai prix 0, sans expiration d'essai) + plan
 * SYSCOHADA + comptes automatiques + seed métier. En cas d'échec, tout ce
 * qui a été créé est supprimé (nettoyage compensatoire, sans journal).
 *
 * Exercice 2025 (décision de Cap, 3 déc. 2026 : l'année 2025 pour pouvoir
 * clôturer — le garde-fou de date bloque la clôture de 2026 avant le
 * 31/12/2026).
 */
export async function createDemoEnterprise({ ipAddress = null, userAgent = null } = {}) {
  const h = crypto.randomBytes(6).toString('hex');
  const demoEmail = `demo-${h}@demo.comptaorion.com`;
  const now = new Date();
  const expiration = new Date(now);
  expiration.setFullYear(expiration.getFullYear() + 10);

  // Plan d'essai existant (prix 0) — jamais un plan payant. La fusion des
  // plans (en attente de validation par Cap) ne change rien ici.
  const [plan] = await db.select().from(plansAbonnement)
    .where(and(eq(plansAbonnement.actif, true), sql`${plansAbonnement.prix} = 0`))
    .orderBy(plansAbonnement.id)
    .limit(1);
  if (!plan) throw new Error('Le forfait gratuit de démonstration est indisponible.');

  const [entreprise] = await db.insert(entreprises).values({
    nom: DEMO_COMPANY_NAME,
    email: demoEmail,
    telephone: '+228 90 00 00 00',
    adresse: 'Agoè, Lomé (démo)',
    ville: 'Lomé',
    pays: 'Togo',
    devise: 'XOF',
    symboleDevise: 'XOF',
    tauxTva: '18.00',
    systemeComptable: 'SYSCOHADA',
    debutAnneeFiscale: `${DEMO_FISCAL_YEAR}-01-01`,
    finAnneeFiscale: `${DEMO_FISCAL_YEAR}-12-31`,
    actif: true,
    isDemo: true,
  }).returning();

  try {
    const { user } = await withTenantTransaction(entreprise.id, async () => {
      const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      const [createdUser] = await db.insert(users).values({
        nom: 'Démonstration',
        email: demoEmail,
        username: `demo_${h}`,
        passwordHash,
        entrepriseId: entreprise.id,
        role: 'admin',
        actif: true,
      }).returning();
      await db.insert(saasClients).values({
        entrepriseId: entreprise.id,
        statut: 'actif',
        source: 'demo',
        notes: 'Démonstration publique — entreprise jetable, purge automatique.',
      });
      // Abonnement démo (§4.4) : plan d'essai prix 0, statut actif, expiration
      // à +10 ans (sentinelle technique, la purge supprime bien avant), remarque
      // DIFFÉRENTE de TRIAL_SUBSCRIPTION_NOTE → getTrialAccess() retourne null,
      // aucun trialExpiresAt dans le JWT, isTrial=true donc CMUP automatique.
      // Aucune saasVentes, aucune commission.
      await db.insert(abonnements).values({
        entrepriseId: entreprise.id,
        planId: plan.id,
        statut: 'actif',
        dateDebut: now,
        dateExpiration: expiration,
        montantMensuel: '0.00',
        modeRenouvellement: 'manuel',
        moisGratuits: 0,
        remarques: DEMO_SUBSCRIPTION_NOTE,
        createdAt: now,
      });
      return { user: createdUser };
    });

    await withTenantTransaction(entreprise.id, () =>
      initializeSyscohadaForEnterprise(entreprise.id),
    );
    const seed = await seedDemoEnterprise(entreprise.id, user.id);
    return { entreprise, user, seed };
  } catch (error) {
    try {
      await deleteEnterpriseData(entreprise.id, {
        motif: 'demo_creation_echec', supprimePar: 'systeme:demo', journal: false,
      });
    } catch (cleanupError) {
      console.error('Nettoyage incomplet après échec de création démo:', cleanupError);
    }
    throw error;
  }
}
