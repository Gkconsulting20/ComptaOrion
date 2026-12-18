import express from 'express';
import { db } from '../db.js';
import { clients, comptesComptables, entreprises, factures, paiements, produitPrix, produits, notesCredit, relancesClients } from '../schema.js';
import { eq, and, desc, sql, gte, lte, between, gt, isNull, or, inArray } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import emailService from '../services/emailService.js';
import {
  calculateSellingPriceFromMarkup,
  synchronizeActiveProductPrices,
} from '../services/stockValuation.js';
import { isValidPaymentDelay, isValidCashDiscountTerms, isValidPreferredPaymentMethods } from '../services/paymentTerms.js';
import { buildThirdPartyStatement } from '../services/thirdPartyLedger.js';
import { formatClientNumberFromId } from '../services/clientIdentity.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import { getMappedAutomaticAccount } from '../services/comptabiliteService.js';
import {
  NIVEAUX_RELANCE,
  dateDuJour,
  executerRelancesEntreprise,
  listerFacturesEchues,
} from '../services/relancesClients.js';

const router = express.Router();

// Compte collectif d'un client, défini par l'entreprise (règle de Cap,
// 11 déc. 2026 : aucun code bloqué). Résolution, dans l'ordre :
// 1. compte explicite choisi par l'utilisateur (id ou numéro d'un compte
//    actif de son plan, quel que soit son code) ;
// 2. valeurs historiques '4111' / '4112' : en plan personnalisé, le compte
//    associé au rôle « Clients » / « Clients - services » ; en SYSCOHADA,
//    le compte 4111 / 4112 du plan.
async function findClientCollectiveAccount(entrepriseId, numero, compteComptableId) {
  const explicitId = Number(compteComptableId);
  if (Number.isSafeInteger(explicitId) && explicitId > 0) {
    const [account] = await db.select({
      id: comptesComptables.id,
      numero: comptesComptables.numero,
    }).from(comptesComptables).where(and(
      eq(comptesComptables.entrepriseId, Number(entrepriseId)),
      eq(comptesComptables.id, explicitId),
      eq(comptesComptables.actif, true),
    )).limit(1);
    return account || null;
  }
  const accountNumber = String(numero ?? '').trim();
  if (!accountNumber) return null;
  if (accountNumber === '4111' || accountNumber === '4112') {
    const mapped = await getMappedAutomaticAccount(
      entrepriseId,
      accountNumber === '4112' ? 'customer_services' : 'customer',
      db,
    );
    if (mapped) return { id: mapped.id, numero: mapped.numero };
  }
  const [account] = await db.select({
    id: comptesComptables.id,
    numero: comptesComptables.numero,
  }).from(comptesComptables).where(and(
    eq(comptesComptables.entrepriseId, Number(entrepriseId)),
    eq(comptesComptables.numero, accountNumber),
    eq(comptesComptables.actif, true),
  )).limit(1);
  return account || null;
}

const DEFAULT_CLIENT_COLLECTIVE_ACCOUNTS = [
  { numero: '4111', nom: 'Clients - Ventes de biens' },
  { numero: '4112', nom: 'Clients - Ventes de services' },
];

async function ensureDefaultClientCollectiveAccounts(entrepriseId, req) {
  const [enterprise] = await db.select({
    systemeComptable: entreprises.systemeComptable,
  }).from(entreprises).where(eq(entreprises.id, Number(entrepriseId))).limit(1);

  if (!enterprise) {
    throw Object.assign(new Error('Entreprise non trouvée.'), { status: 404 });
  }

  // SYSCOHADA est le plan par défaut. Les plans personnalisés gardent leurs propres comptes.
  if (enterprise.systemeComptable !== 'SYSCOHADA') {
    return { created: [], accounts: [], systemeComptable: enterprise.systemeComptable };
  }

  return db.transaction(async (tx) => {
    const created = [];
    for (const account of DEFAULT_CLIENT_COLLECTIVE_ACCOUNTS) {
      const lockKey = `comptaorion:account-number:${Number(entrepriseId)}:${account.numero}`;
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);

      const [existing] = await tx.select({ id: comptesComptables.id })
        .from(comptesComptables)
        .where(and(
          eq(comptesComptables.entrepriseId, Number(entrepriseId)),
          eq(comptesComptables.numero, account.numero),
        ))
        .limit(1);
      if (existing) continue;

      const [newAccount] = await tx.insert(comptesComptables).values({
        entrepriseId: Number(entrepriseId),
        numero: account.numero,
        nom: account.nom,
        type: 'actif',
        categorie: 'bilan',
        actif: true,
      }).returning();
      created.push(newAccount);
    }

    if (created.length) {
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'comptes_comptables',
        recordId: Number(entrepriseId),
        nouvelleValeur: created,
        description: `Comptes collectifs clients SYSCOHADA initialisés: ${created.map(({ numero }) => numero).join(', ')}`,
        executor: tx,
        required: true,
      });
    }

    const accounts = await tx.select({
      id: comptesComptables.id,
      numero: comptesComptables.numero,
      nom: comptesComptables.nom,
      actif: comptesComptables.actif,
    }).from(comptesComptables).where(and(
      eq(comptesComptables.entrepriseId, Number(entrepriseId)),
      inArray(comptesComptables.numero, DEFAULT_CLIENT_COLLECTIVE_ACCOUNTS.map(({ numero }) => numero)),
    ));

    return { created, accounts, systemeComptable: enterprise.systemeComptable };
  });
}

router.post('/ensure-collective-accounts', async (req, res) => {
  try {
    const result = await ensureDefaultClientCollectiveAccounts(req.entrepriseId, req);
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Erreur initialisation des comptes collectifs clients:', error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

async function findClientByIdentifier(identifier, entrepriseId) {
  const value = String(identifier ?? '').trim();
  if (!value) return [];
  const identifiers = [
    eq(clients.numeroClient, value),
    eq(clients.codeAuxiliaire, value),
  ];
  const byAuxiliaryNumber = await db
    .select()
    .from(clients)
    .where(and(eq(clients.entrepriseId, entrepriseId), or(...identifiers)))
    .limit(1);
  if (byAuxiliaryNumber.length) return byAuxiliaryNumber;
  const formattedId = /^CLI(\d+)(?:-\d+)?$/.exec(value)?.[1];
  const internalId = /^\d+$/.test(value) ? Number(value) : Number(formattedId);
  if (!Number.isSafeInteger(internalId) || internalId < 1) return [];
  return db
    .select()
    .from(clients)
    .where(and(eq(clients.entrepriseId, entrepriseId), eq(clients.id, internalId)))
    .limit(1);
}

/**
 * GET /api/clients
 * Récupère la liste de tous les clients de l'entreprise (avec pagination)
 */
router.get('/', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const offset = (page - 1) * limit;

    const clientsList = await db
      .select()
      .from(clients)
      .where(eq(clients.entrepriseId, req.entrepriseId))
      .orderBy(desc(clients.createdAt))
      .limit(Math.min(limit, 100)) // Max absolu de 100
      .offset(offset);

    const [{ count }] = await db
      .select({ count: sql`COUNT(*)::int` })
      .from(clients)
      .where(eq(clients.entrepriseId, req.entrepriseId));

    res.json({
      success: true,
      count: clientsList.length,
      total: count,
      page,
      totalPages: Math.ceil(count / limit),
      data: clientsList,
    });
  } catch (error) {
    console.error('Erreur GET /api/clients:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération des clients',
      error: error.message,
    });
  }
});

/**
 * GET /api/clients/comptes-a-recevoir
 * Génère un rapport détaillé des comptes à recevoir avec échéances
 * IMPORTANT: Doit être avant /:id pour ne pas être capturé par la route dynamique
 */
router.get('/comptes-a-recevoir', async (req, res) => {
  try {
    const { periode } = req.query; // '7j', '30j', '90j', 'tout'
    
    // Récupérer toutes les factures avec solde restant > 0 (impayées ou partiellement payées)
    // Note: L'enum invoice_status contient: 'brouillon', 'envoyee', 'payee', 'annulee', 'retard'
    // Les factures partiellement payées ont toujours statut 'envoyee' ou 'retard' avec soldeRestant > 0
    const facturesImpayees = await db
      .select({
        factureId: factures.id,
        numeroFacture: factures.numeroFacture,
        clientId: factures.clientId,
        clientNom: clients.nom,
        clientEmail: clients.email,
        dateFacture: factures.dateFacture,
        dateEcheance: factures.dateEcheance,
        totalTTC: factures.totalTTC,
        montantPaye: factures.montantPaye,
        soldeRestant: factures.soldeRestant,
        statut: factures.statut
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} IN ('envoyee', 'retard')`,
        sql`${factures.soldeRestant} > 0`
      ))
      .orderBy(factures.dateEcheance);

    // Calculer totaux par période d'ancienneté
    const now = new Date();
    const totaux = {
      total: 0,
      enRetard: 0,
      de0a30jours: 0,
      de31a60jours: 0,
      de61a90jours: 0,
      plus90jours: 0
    };

    const facturesParPeriode = {
      enRetard: [],
      de0a30jours: [],
      de31a60jours: [],
      de61a90jours: [],
      plus90jours: []
    };

    facturesImpayees.forEach(facture => {
      const solde = parseFloat(facture.soldeRestant || 0);
      totaux.total += solde;
      
      const echeance = new Date(facture.dateEcheance);
      const joursAvantEcheance = Math.ceil((echeance - now) / (1000 * 60 * 60 * 24));

      const factureFormatee = {
        ...facture,
        soldeRestant: solde,
        totalTTC: parseFloat(facture.totalTTC || 0),
        montantPaye: parseFloat(facture.montantPaye || 0),
        joursAvantEcheance
      };

      // Catégorisation par ancienneté d'échéance
      if (joursAvantEcheance < 0) {
        // En retard (échéance dépassée)
        totaux.enRetard += solde;
        facturesParPeriode.enRetard.push(factureFormatee);
      } else if (joursAvantEcheance >= 0 && joursAvantEcheance <= 30) {
        // Échéance dans les 0-30 prochains jours
        totaux.de0a30jours += solde;
        facturesParPeriode.de0a30jours.push(factureFormatee);
      } else if (joursAvantEcheance >= 31 && joursAvantEcheance <= 60) {
        // Échéance dans les 31-60 prochains jours
        totaux.de31a60jours += solde;
        facturesParPeriode.de31a60jours.push(factureFormatee);
      } else if (joursAvantEcheance >= 61 && joursAvantEcheance <= 90) {
        // Échéance dans les 61-90 prochains jours
        totaux.de61a90jours += solde;
        facturesParPeriode.de61a90jours.push(factureFormatee);
      } else {
        // Échéance dans plus de 90 jours
        totaux.plus90jours += solde;
        facturesParPeriode.plus90jours.push(factureFormatee);
      }
    });

    res.json({
      success: true,
      data: {
        totaux,
        facturesParPeriode,
        resume: {
          nombreFacturesImpayees: facturesImpayees.length,
          montantTotal: totaux.total,
          tauxRecouvrement: 0 // TODO: Calculer basé sur historique
        }
      }
    });

  } catch (error) {
    console.error('Erreur GET /api/clients/comptes-a-recevoir:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la génération du rapport de comptes à recevoir',
      error: error.message
    });
  }
});

/**
 * GET /api/clients/rapports
 * Génère des rapports analytiques sur les clients
 * IMPORTANT: Doit être avant /:id pour ne pas être capturé par la route dynamique
 */
router.get('/rapports', async (req, res) => {
  try {
    // 1. Top 10 clients par chiffre d'affaires
    const topClients = await db
      .select({
        clientId: factures.clientId,
        clientNom: clients.nom,
        totalCA: sql`SUM(${factures.totalTTC})::numeric`,
        nombreFactures: sql`COUNT(${factures.id})::int`
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} != 'annulee'`
      ))
      .groupBy(factures.clientId, clients.nom)
      .orderBy(sql`SUM(${factures.totalTTC}) DESC`)
      .limit(10);

    // 2. Clients avec retards de paiement
    const clientsRetard = await db
      .select({
        clientId: factures.clientId,
        clientNom: clients.nom,
        clientEmail: clients.email,
        nombreFacturesRetard: sql`COUNT(${factures.id})::int`,
        montantRetard: sql`SUM(${factures.totalTTC})::numeric`
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        eq(factures.statut, 'retard')
      ))
      .groupBy(factures.clientId, clients.nom, clients.email)
      .orderBy(sql`SUM(${factures.totalTTC}) DESC`);

    // 3. Chiffre d'affaires total
    const [caTotal] = await db
      .select({
        total: sql`COALESCE(SUM(${factures.totalTTC}), 0)::numeric`
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} NOT IN ('annulee', 'brouillon')`
      ));

    // 4. Analyse des échéances (factures à venir par période)
    const now = new Date();
    const dans7jours = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const dans30jours = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const [echeances7j] = await db
      .select({
        count: sql`COUNT(*)::int`,
        montant: sql`COALESCE(SUM(${factures.totalTTC}), 0)::numeric`
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        eq(factures.statut, 'envoyee'),
        sql`${factures.dateEcheance} BETWEEN ${now.toISOString()} AND ${dans7jours.toISOString()}`
      ));

    const [echeances30j] = await db
      .select({
        count: sql`COUNT(*)::int`,
        montant: sql`COALESCE(SUM(${factures.totalTTC}), 0)::numeric`
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        eq(factures.statut, 'envoyee'),
        sql`${factures.dateEcheance} BETWEEN ${now.toISOString()} AND ${dans30jours.toISOString()}`
      ));

    // 5. Distribution des paiements par client (pour graphiques)
    const distributionPaiements = await db
      .select({
        clientId: paiements.clientId,
        clientNom: clients.nom,
        totalPaye: sql`SUM(${paiements.montant})::numeric`,
        nombrePaiements: sql`COUNT(${paiements.id})::int`
      })
      .from(paiements)
      .leftJoin(clients, eq(paiements.clientId, clients.id))
      .where(eq(paiements.entrepriseId, req.entrepriseId))
      .groupBy(paiements.clientId, clients.nom)
      .orderBy(sql`SUM(${paiements.montant}) DESC`)
      .limit(10);

    res.json({
      success: true,
      data: {
        topClients: topClients.map(c => ({
          clientId: c.clientId,
          nom: c.clientNom || 'Client inconnu',
          chiffreAffaires: parseFloat(c.totalCA || 0),
          nombreFactures: c.nombreFactures
        })),
        clientsRetard: clientsRetard.map(c => ({
          clientId: c.clientId,
          nom: c.clientNom || 'Client inconnu',
          email: c.clientEmail,
          nombreFactures: c.nombreFacturesRetard,
          montantRetard: parseFloat(c.montantRetard || 0)
        })),
        chiffreAffaireTotal: parseFloat(caTotal.total || 0),
        echeances: {
          prochains7jours: {
            count: echeances7j.count,
            montant: parseFloat(echeances7j.montant || 0)
          },
          prochains30jours: {
            count: echeances30j.count,
            montant: parseFloat(echeances30j.montant || 0)
          }
        },
        distributionPaiements: distributionPaiements.map(d => ({
          clientId: d.clientId,
          nom: d.clientNom || 'Client inconnu',
          totalPaye: parseFloat(d.totalPaye || 0),
          nombrePaiements: d.nombrePaiements
        }))
      }
    });

  } catch (error) {
    console.error('Erreur GET /api/clients/rapports:', error);
    res.json({
      success: false,
      message: 'Erreur lors de la génération des rapports clients',
      error: error.message
    });
  }
});

/**
 * GET /api/clients/rapport-periode
 * Génère un rapport client pour une période donnée
 */
router.get('/rapport-periode', async (req, res) => {
  try {
    const { dateDebut, dateFin } = req.query;

    if (!dateDebut || !dateFin) {
      return res.status(400).json({
        success: false,
        message: 'Les dates de début et fin sont requises'
      });
    }

    // Valider le format des dates
    const dateDebutObj = new Date(dateDebut);
    const dateFinObj = new Date(dateFin);
    
    if (isNaN(dateDebutObj.getTime()) || isNaN(dateFinObj.getTime())) {
      return res.status(400).json({
        success: false,
        message: 'Format de date invalide. Utilisez le format YYYY-MM-DD'
      });
    }

    if (dateDebutObj > dateFinObj) {
      return res.status(400).json({
        success: false,
        message: 'La date de début doit être antérieure à la date de fin'
      });
    }

    // 1. Chiffre d'affaires de la période
    const [caData] = await db
      .select({
        chiffreAffaires: sql`COALESCE(SUM(${factures.totalTTC}), 0)::numeric`,
        nombreFactures: sql`COUNT(${factures.id})::int`
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} NOT IN ('annulee', 'brouillon')`,
        sql`${factures.dateFacture} BETWEEN ${dateDebut} AND ${dateFin}`
      ));

    // 2. Paiements reçus durant la période
    const [paiementsData] = await db
      .select({
        paiementsRecus: sql`COALESCE(SUM(${paiements.montant}), 0)::numeric`,
        nombrePaiements: sql`COUNT(${paiements.id})::int`
      })
      .from(paiements)
      .where(and(
        eq(paiements.entrepriseId, req.entrepriseId),
        sql`${paiements.datePaiement} BETWEEN ${dateDebut} AND ${dateFin}`
      ));

    // 3. Soldes impayés (factures de la période non encore payées)
    const [soldesData] = await db
      .select({
        soldesImpayes: sql`COALESCE(SUM(COALESCE(${factures.soldeRestant}, 0)), 0)::numeric`
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} IN ('envoyee', 'retard')`,
        sql`${factures.dateFacture} BETWEEN ${dateDebut} AND ${dateFin}`,
        sql`COALESCE(${factures.soldeRestant}, 0) > 0`
      ));

    // 4. Top clients de la période
    const topClients = await db
      .select({
        clientId: factures.clientId,
        clientNom: clients.nom,
        chiffreAffaires: sql`SUM(${factures.totalTTC})::numeric`,
        nombreFactures: sql`COUNT(${factures.id})::int`
      })
      .from(factures)
      .leftJoin(clients, eq(factures.clientId, clients.id))
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        sql`${factures.statut} NOT IN ('annulee', 'brouillon')`,
        sql`${factures.dateFacture} BETWEEN ${dateDebut} AND ${dateFin}`
      ))
      .groupBy(factures.clientId, clients.nom)
      .orderBy(sql`SUM(${factures.totalTTC}) DESC`)
      .limit(10);

    res.json({
      success: true,
      data: {
        chiffreAffaires: parseFloat(caData.chiffreAffaires || 0),
        nombreFactures: caData.nombreFactures || 0,
        paiementsRecus: parseFloat(paiementsData.paiementsRecus || 0),
        nombrePaiements: paiementsData.nombrePaiements || 0,
        soldesImpayes: parseFloat(soldesData.soldesImpayes || 0),
        topClients: topClients.map(c => ({
          clientId: c.clientId,
          nom: c.clientNom || 'Client inconnu',
          chiffreAffaires: parseFloat(c.chiffreAffaires || 0),
          nombreFactures: c.nombreFactures
        })),
        periode: {
          dateDebut,
          dateFin
        }
      }
    });

  } catch (error) {
    console.error('Erreur GET /api/clients/rapport-periode:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la génération du rapport par période',
      error: error.message
    });
  }
});

// ==========================================
// TABLE DE PRIX PRODUITS (Marge Brute)
// ==========================================

/**
 * GET /api/clients/prix-produits
 * Liste tous les prix produits avec calcul de marge
 */
router.get('/prix-produits', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (!automaticCosting) {
      return res.status(403).json({
        success: false,
        error: 'La bibliothèque de prix calculée est réservée au forfait Premium. Saisissez le coût de revient et le prix de vente dans la fiche produit.',
      });
    }
    const { categorieClient, canalVente, actifOnly } = req.query;
    
    let conditions = [eq(produitPrix.entrepriseId, req.entrepriseId)];
    
    if (categorieClient) {
      conditions.push(eq(produitPrix.categorieClient, categorieClient));
    }
    if (canalVente) {
      conditions.push(eq(produitPrix.canalVente, canalVente));
    }
    if (actifOnly === 'true') {
      conditions.push(eq(produitPrix.actif, true));
      conditions.push(or(
        isNull(produitPrix.dateExpiration),
        gte(produitPrix.dateExpiration, sql`CURRENT_DATE`)
      ));
    }
    
    const prixList = await db
      .select({
        id: produitPrix.id,
        produitId: produitPrix.produitId,
        produitNom: produits.nom,
        produitReference: produits.reference,
        coutCMV: produits.coutMoyen,
        coutStandard: produits.prixAchat,
        coutAchat: produitPrix.coutAchat,
        margeBruteCible: produitPrix.margeBruteCible,
        prixVenteCalcule: produitPrix.prixVenteCalcule,
        prixVenteManuel: produitPrix.prixVenteManuel,
        categorieClient: produitPrix.categorieClient,
        canalVente: produitPrix.canalVente,
        dateEffet: produitPrix.dateEffet,
        dateExpiration: produitPrix.dateExpiration,
        devise: produitPrix.devise,
        actif: produitPrix.actif,
        createdAt: produitPrix.createdAt
      })
      .from(produitPrix)
      .leftJoin(produits, and(
        eq(produitPrix.produitId, produits.id),
        eq(produitPrix.entrepriseId, produits.entrepriseId)
      ))
      .where(and(...conditions))
      .orderBy(desc(produitPrix.createdAt));
    
    res.json({
      success: true,
      count: prixList.length,
      data: prixList
    });
  } catch (error) {
    console.error('Erreur GET /api/clients/prix-produits:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/clients/prix-produits/calculer
 * Calculer le prix de vente sans enregistrer (preview)
 */
router.post('/prix-produits/calculer', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (!automaticCosting) {
      return res.status(403).json({
        success: false,
        error: 'Le calcul automatique du coût de revient et du prix est réservé au forfait Premium.',
      });
    }
    const { produitId, margeBruteCible } = req.body;
    
    if (!produitId || margeBruteCible === undefined) {
      return res.status(400).json({ 
        success: false, 
        error: 'produitId et margeBruteCible sont requis'
      });
    }
    
    const marge = Number(margeBruteCible);
    if (!Number.isFinite(marge) || marge < 0 || marge > 1000) {
      return res.status(400).json({ 
        success: false, 
        error: 'La majoration du CMV doit être comprise entre 0% et 1000%.'
      });
    }
    const [product] = await db.select().from(produits).where(and(
      eq(produits.id, parseInt(produitId, 10)),
      eq(produits.entrepriseId, req.entrepriseId)
    )).limit(1);
    if (!product) return res.status(404).json({ success: false, error: 'Produit non trouvé dans cette entreprise.' });
    const cout = Number(product.coutMoyen);
    if (!Number.isFinite(cout) || cout <= 0) {
      return res.status(409).json({
        success: false,
        error: 'Le prix de vente sera calculable après la première réception fournisseur, quand le système aura établi le coût de revient réel.'
      });
    }

    const prixVenteCalcule = calculateSellingPriceFromMarkup(cout, marge);
    const beneficeBrut = prixVenteCalcule - cout;
    
    res.json({
      success: true,
      data: {
        produitId: product.id,
        coutAchat: cout,
        coutStandard: Number(product.prixAchat || 0),
        margeBruteCible: marge,
        prixVenteCalcule: Math.round(prixVenteCalcule * 100) / 100,
        beneficeBrut: Math.round(beneficeBrut * 100) / 100,
        formule: `${cout} × (1 + ${marge}/100) = ${prixVenteCalcule.toFixed(2)}`
      }
    });
  } catch (error) {
    console.error('Erreur calcul prix:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/clients/prix-produits
 * Créer un nouveau prix produit avec calcul automatique
 */
router.post('/prix-produits', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (!automaticCosting) {
      return res.status(403).json({
        success: false,
        error: 'La bibliothèque de prix calculée est réservée au forfait Premium. Saisissez les prix manuellement dans la fiche produit.',
      });
    }
    const { 
      produitId, 
      coutAchat, 
      margeBruteCible, 
      prixVenteManuel,
      categorieClient = 'standard',
      canalVente = 'tous',
      dateEffet,
      dateExpiration,
      devise = 'XOF'
    } = req.body;
    
    if (!produitId || margeBruteCible === undefined) {
      return res.status(400).json({ 
        success: false, 
        error: 'produitId et margeBruteCible sont requis'
      });
    }
    
    const marge = Number(margeBruteCible);
    if (!Number.isFinite(marge) || marge < 0 || marge > 1000) {
      return res.status(400).json({ 
        success: false, 
        error: 'La majoration du CMV doit être comprise entre 0% et 1000%.'
      });
    }
    const [product] = await db.select().from(produits).where(and(
      eq(produits.id, parseInt(produitId, 10)),
      eq(produits.entrepriseId, req.entrepriseId)
    )).limit(1);
    if (!product) return res.status(404).json({ success: false, error: 'Produit non trouvé dans cette entreprise.' });

    const cout = Number(product.coutMoyen);
    if (!Number.isFinite(cout) || cout <= 0) {
      return res.status(409).json({
        success: false,
        error: 'Impossible de calculer un prix de vente avant la première réception fournisseur. Le coût standard sert de référence d’achat, pas de CMV.'
      });
    }
    const prixVenteCalcule = calculateSellingPriceFromMarkup(cout, marge);
    const manualPrice = prixVenteManuel === undefined || prixVenteManuel === null || prixVenteManuel === ''
      ? null
      : Number(prixVenteManuel);
    if (manualPrice !== null && (!Number.isFinite(manualPrice) || manualPrice < 0)) {
      return res.status(400).json({ success: false, error: 'Le prix manuel doit être positif ou nul.' });
    }

    const effet = dateEffet || new Date().toISOString().split('T')[0];
    const expiration = dateExpiration || null;
    const [newPrix] = await db.transaction(async (tx) => {
      const [created] = await tx.insert(produitPrix).values({
        entrepriseId: req.entrepriseId,
        produitId: parseInt(produitId, 10),
        coutAchat: cout.toFixed(2),
        margeBruteCible: marge.toFixed(2),
        prixVenteCalcule: prixVenteCalcule.toFixed(2),
        prixVenteManuel: manualPrice === null ? null : manualPrice.toFixed(2),
        categorieClient,
        canalVente,
        dateEffet: effet,
        dateExpiration: expiration,
        devise,
        actif: true
      }).returning();

      await synchronizeActiveProductPrices(tx, req.entrepriseId, product.id, cout);

      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'produit_prix',
        recordId: created.id,
        nouvelleValeur: created,
        description: `Prix calculé pour le produit ${product.nom}`,
        executor: tx,
        required: true,
      });
      return [created];
    });
    
    res.status(201).json({
      success: true,
      data: newPrix,
      message: `Prix calculé: ${Number(prixVenteCalcule).toLocaleString('fr-FR', { maximumFractionDigits: devise === 'XOF' ? 0 : 2 })} ${devise === 'XOF' || devise === 'FCFA' ? 'XOF' : devise} (majoration ${marge}% du CMV)`
    });
  } catch (error) {
    console.error('Erreur POST /api/clients/prix-produits:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * PUT /api/clients/prix-produits/:id
 * Mettre à jour un prix produit
 */
router.put('/prix-produits/:id', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (!automaticCosting) {
      return res.status(403).json({
        success: false,
        error: 'La bibliothèque de prix calculée est réservée au forfait Premium. Saisissez les prix manuellement dans la fiche produit.',
      });
    }
    const { id } = req.params;
    const {
      margeBruteCible,
      prixVenteManuel,
      categorieClient,
      canalVente,
      dateEffet,
      dateExpiration,
      actif
    } = req.body;

    const result = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(produitPrix).where(and(
        eq(produitPrix.id, parseInt(id, 10)),
        eq(produitPrix.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!existing) return { status: 404 };

      const [product] = await tx.select().from(produits).where(and(
        eq(produits.id, existing.produitId),
        eq(produits.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!product) return { status: 404 };

      const margin = margeBruteCible === undefined
        ? Number(existing.margeBruteCible)
        : Number(margeBruteCible);
      if (!Number.isFinite(margin) || margin < 0 || margin > 1000) {
        return { status: 400, error: 'La majoration du CMV doit être comprise entre 0% et 1000%.' };
      }

      const manualPrice = prixVenteManuel === undefined
        ? existing.prixVenteManuel
        : (prixVenteManuel === null || prixVenteManuel === '' ? null : Number(prixVenteManuel));
      if (manualPrice !== null && (!Number.isFinite(Number(manualPrice)) || Number(manualPrice) < 0)) {
        return { status: 400, error: 'Le prix manuel doit être positif ou nul.' };
      }

      const cmv = Number(product.coutMoyen);
      if (!Number.isFinite(cmv) || cmv <= 0) {
        return {
          status: 409,
          error: 'Impossible de recalculer le prix de vente : aucune réception fournisseur n’a encore établi le coût de revient réel.'
        };
      }
      const calculatedPrice = calculateSellingPriceFromMarkup(cmv, margin);
      const updates = {
        coutAchat: cmv.toFixed(2),
        margeBruteCible: margin.toFixed(2),
        prixVenteCalcule: calculatedPrice.toFixed(2),
        prixVenteManuel: manualPrice === null ? null : Number(manualPrice).toFixed(2),
        updatedAt: new Date(),
      };
      if (categorieClient !== undefined) updates.categorieClient = categorieClient;
      if (canalVente !== undefined) updates.canalVente = canalVente;
      if (dateEffet !== undefined) updates.dateEffet = dateEffet;
      if (dateExpiration !== undefined) updates.dateExpiration = dateExpiration || null;
      if (actif !== undefined) updates.actif = actif;

      const [updated] = await tx.update(produitPrix).set(updates).where(and(
        eq(produitPrix.id, existing.id),
        eq(produitPrix.entrepriseId, req.entrepriseId)
      )).returning();
      await synchronizeActiveProductPrices(tx, req.entrepriseId, product.id, cmv);
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'produit_prix',
        recordId: updated.id,
        ancienneValeur: existing,
        nouvelleValeur: updated,
        description: `Prix de vente recalculé pour le produit ${product.nom}`,
        executor: tx,
        required: true,
      });
      return { status: 200, updated };
    });

    if (result.status !== 200) {
      return res.status(result.status).json({ success: false, error: result.error || 'Prix ou produit non trouvé.' });
    }
    res.json({ success: true, data: result.updated });
  } catch (error) {
    console.error('Erreur PUT /api/clients/prix-produits:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * DELETE /api/clients/prix-produits/:id
 * Supprimer un prix produit
 */
router.delete('/prix-produits/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const [deleted] = await db
      .delete(produitPrix)
      .where(and(eq(produitPrix.id, parseInt(id)), eq(produitPrix.entrepriseId, req.entrepriseId)))
      .returning();
    
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Prix non trouvé' });
    }
    
    res.json({ success: true, message: 'Prix supprimé' });
  } catch (error) {
    console.error('Erreur DELETE /api/clients/prix-produits:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/clients/relances
 * Relances clients automatiques (lot 6, 16 déc. 2026) : factures échues
 * avec niveau de relance, journal des relances, paliers. Inclus Base et
 * Premium (socle facturation/clients).
 */
router.get('/relances', async (req, res) => {
  try {
    const jourReference = dateDuJour();
    const [echues, journal] = await Promise.all([
      listerFacturesEchues(req.entrepriseId, jourReference),
      db.select({
        id: relancesClients.id,
        factureId: relancesClients.factureId,
        numeroFacture: factures.numeroFacture,
        clientId: relancesClients.clientId,
        clientNom: clients.nom,
        niveau: relancesClients.niveau,
        joursRetard: relancesClients.joursRetard,
        destinataire: relancesClients.destinataire,
        statut: relancesClients.statut,
        raison: relancesClients.raison,
        montantRestant: relancesClients.montantRestant,
        dateEcheance: relancesClients.dateEcheance,
        declencheur: relancesClients.declencheur,
        createdAt: relancesClients.createdAt,
      }).from(relancesClients)
        .leftJoin(factures, and(
          eq(relancesClients.factureId, factures.id),
          eq(factures.entrepriseId, relancesClients.entrepriseId),
        ))
        .leftJoin(clients, and(
          eq(relancesClients.clientId, clients.id),
          eq(clients.entrepriseId, relancesClients.entrepriseId),
        ))
        .where(eq(relancesClients.entrepriseId, req.entrepriseId))
        .orderBy(desc(relancesClients.createdAt))
        .limit(100),
    ]);
    res.json({
      success: true,
      data: {
        jourReference,
        niveaux: NIVEAUX_RELANCE,
        facturesEchues: echues.map(({ ignoresExistants, ...row }) => row),
        journal,
      },
    });
  } catch (error) {
    console.error('Erreur GET /api/clients/relances:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la récupération des relances', error: error.message });
  }
});

/**
 * POST /api/clients/relances/executer
 * Déclenchement manuel des relances pour l'entreprise connectée (même
 * moteur que le cron quotidien ; anti-doublon par niveau). La démo en
 * lecture seule est bloquée par demoReadOnlyGuard (403) avant d'arriver ici.
 */
router.post('/relances/executer', async (req, res) => {
  try {
    const bilan = await executerRelancesEntreprise(req.entrepriseId, {
      declencheur: 'manuel',
      userId: req.userId ?? null,
    });
    res.json({ success: true, data: bilan });
  } catch (error) {
    console.error('Erreur POST /api/clients/relances/executer:', error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

/**
 * PUT /api/clients/relances/clients/:clientId
 * Active/désactive les relances automatiques pour un client.
 */
router.put('/relances/clients/:clientId', async (req, res) => {
  try {
    const clientId = parseInt(req.params.clientId, 10);
    const { relancesActives } = req.body || {};
    if (!Number.isSafeInteger(clientId) || typeof relancesActives !== 'boolean') {
      return res.status(400).json({ success: false, message: 'relancesActives (booléen) est requis.' });
    }
    const [existing] = await db.select().from(clients).where(and(
      eq(clients.id, clientId),
      eq(clients.entrepriseId, req.entrepriseId),
    )).limit(1);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Client non trouvé ou accès non autorisé' });
    }
    const [updated] = await db.update(clients)
      .set({ relancesActives, updatedAt: new Date() })
      .where(and(eq(clients.id, clientId), eq(clients.entrepriseId, req.entrepriseId)))
      .returning();
    await logAudit({
      ...extractAuditInfo(req),
      action: 'UPDATE',
      table: 'clients',
      recordId: clientId,
      ancienneValeur: { relancesActives: existing.relancesActives },
      nouvelleValeur: { relancesActives },
      description: `Relances automatiques ${relancesActives ? 'activées' : 'désactivées'} pour le client ${existing.nom}`,
    });
    res.json({ success: true, data: updated });
  } catch (error) {
    console.error('Erreur PUT /api/clients/relances/clients/:clientId:', error);
    res.status(500).json({ success: false, message: 'Erreur lors de la mise à jour des relances du client', error: error.message });
  }
});

/**
 * GET /api/clients/:id
 * Récupère un client spécifique
 */
router.get('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const client = await db
      .select()
      .from(clients)
      .where(and(
        eq(clients.id, parseInt(id)),
        eq(clients.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!client || client.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Client non trouvé',
      });
    }

    res.json({
      success: true,
      data: client[0],
    });
  } catch (error) {
    console.error('Erreur GET /api/clients/:id:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération du client',
      error: error.message,
    });
  }
});

/**
 * POST /api/clients
 * Crée un nouveau client
 */
router.post('/', async (req, res) => {
  try {
    const {
      nom,
      type,
      email,
      telephone,
      adresse,
      ville,
      pays,
      categorieClient,
      limiteCredit,
      delaiPaiement,
      escomptePourcentage,
      delaiEscompte,
      remise,
      soldeDu,
      actif,
      relancesActives,
      echeancesPersonnalisees,
      modesPaiementPreferes,
      compteClientNumero = '4111',
      compteComptableId,
    } = req.body;

    // Validation des champs obligatoires
    if (!nom || nom.trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Le nom du client est obligatoire',
      });
    }

    // Validation du type
    if (type && !['particulier', 'entreprise', 'administration'].includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Le type doit être "particulier", "entreprise" ou "administration"',
      });
    }

    // Validation de l'email
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        message: 'Format d\'email invalide',
      });
    }

    // Validation des montants
    if (limiteCredit && (isNaN(limiteCredit) || limiteCredit < 0)) {
      return res.status(400).json({
        success: false,
        message: 'La limite de crédit doit être un nombre positif',
      });
    }

    if (remise && (isNaN(remise) || remise < 0 || remise > 100)) {
      return res.status(400).json({
        success: false,
        message: 'La remise doit être un pourcentage entre 0 et 100',
      });
    }

    if (delaiPaiement !== undefined && !isValidPaymentDelay(delaiPaiement)) {
      return res.status(400).json({
        success: false,
        message: 'Choisissez un délai de paiement de 0, 15, 30 ou 60 jours',
      });
    }
    if (!isValidCashDiscountTerms(escomptePourcentage ?? 0, delaiEscompte ?? 0, delaiPaiement ?? 30)) {
      return res.status(400).json({
        success: false,
        message: 'L’escompte doit avoir un taux de 0 à 100 % et un délai inférieur à l’échéance nette.',
      });
    }

    // Validation des champs JSONB
    if (echeancesPersonnalisees && !Array.isArray(echeancesPersonnalisees)) {
      return res.status(400).json({
        success: false,
        message: 'Les échéances doivent être un tableau',
      });
    }

    if (echeancesPersonnalisees) {
      for (const ech of echeancesPersonnalisees) {
        if (!ech.jours || !ech.pourcentage || isNaN(ech.jours) || isNaN(ech.pourcentage)) {
          return res.status(400).json({
            success: false,
            message: 'Chaque échéance doit avoir jours et pourcentage valides',
          });
        }
        if (ech.pourcentage < 0 || ech.pourcentage > 100) {
          return res.status(400).json({
            success: false,
            message: 'Le pourcentage d\'échéance doit être entre 0 et 100',
          });
        }
      }
    }

    if (modesPaiementPreferes !== undefined &&
        modesPaiementPreferes !== null &&
        !isValidPreferredPaymentMethods(modesPaiementPreferes)) {
      return res.status(400).json({
        success: false,
        message: 'Un ou plusieurs modes de paiement préférés sont invalides',
      });
    }

    const collectiveAccount = await findClientCollectiveAccount(req.entrepriseId, compteClientNumero, compteComptableId);
    if (!collectiveAccount) {
      return res.status(400).json({
        success: false,
        message: 'Choisissez un compte collectif actif de votre plan comptable (par défaut 4111 pour les ventes de biens ou 4112 pour les prestations de services).',
      });
    }

    const auditInfo = extractAuditInfo(req);
    const [newClient] = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(clients)
        .values({
          entrepriseId: req.entrepriseId,
          numeroClient: null,
          nom: nom.trim(),
          type: type || 'particulier',
          email: email || null,
          telephone: telephone || null,
          adresse: adresse || null,
          ville: ville || null,
          pays: pays || null,
          categorieClient: categorieClient || 'standard',
          limiteCredit: limiteCredit || '0',
          delaiPaiement: delaiPaiement ?? 30,
          escomptePourcentage: String(escomptePourcentage ?? 0),
          delaiEscompte: Number(delaiEscompte ?? 0),
          remise: remise || '0',
          soldeDu: soldeDu || '0',
          actif: actif !== undefined ? actif : true,
          relancesActives: typeof relancesActives === 'boolean' ? relancesActives : true,
          compteComptableId: collectiveAccount.id,
          echeancesPersonnalisees: echeancesPersonnalisees || null,
          modesPaiementPreferes: modesPaiementPreferes || null,
        })
        .returning();

      const codeAuxiliaire = formatClientNumberFromId(created.id);
      let numeroClient = codeAuxiliaire;
      let suffix = 0;
      while (suffix <= 100) {
        const [existingNumber] = await tx
          .select({ id: clients.id })
          .from(clients)
          .where(eq(clients.numeroClient, numeroClient))
          .limit(1);
        if (!existingNumber) break;
        suffix += 1;
        if (suffix > 100) {
          throw new Error('Impossible de générer un numéro client unique.');
        }
        numeroClient = `${codeAuxiliaire}-${suffix}`;
      }

      const [savedClient] = await tx
        .update(clients)
        .set({ codeAuxiliaire, numeroClient })
        .where(and(
          eq(clients.id, created.id),
          eq(clients.entrepriseId, req.entrepriseId)
        ))
        .returning();

      await logAudit({
        ...auditInfo,
        action: 'CREATE',
        table: 'clients',
        recordId: savedClient.id,
        nouvelleValeur: savedClient,
        description: `Client créé: ${nom}`,
        executor: tx,
        required: true,
      });
      return [savedClient];
    });

    res.status(201).json({
      success: true,
      message: 'Client créé avec succès',
      data: newClient,
    });
  } catch (error) {
    console.error('Erreur POST /api/clients:', error);
    
    // Gestion des erreurs de contraintes
    if (error.code === '23505') { // Unique violation
      return res.status(400).json({
        success: false,
        message: 'Ce numéro de client existe déjà',
      });
    }

    res.status(500).json({
      success: false,
      message: 'Erreur lors de la création du client',
      error: error.message,
    });
  }
});

/**
 * PUT /api/clients/:id
 * Met à jour un client existant
 */
router.put('/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      nom,
      type,
      email,
      telephone,
      adresse,
      ville,
      pays,
      categorieClient,
      limiteCredit,
      delaiPaiement,
      escomptePourcentage,
      delaiEscompte,
      remise,
      soldeDu,
      actif,
      relancesActives,
      echeancesPersonnalisees,
      modesPaiementPreferes,
      compteClientNumero,
      compteComptableId,
    } = req.body;

    // Vérifier que le client existe et appartient à l'entreprise
    const existingClient = await db
      .select()
      .from(clients)
      .where(and(
        eq(clients.id, parseInt(id)),
        eq(clients.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!existingClient || existingClient.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Client non trouvé ou accès non autorisé',
      });
    }

    // Validation du type
    if (type && !['particulier', 'entreprise', 'administration'].includes(type)) {
      return res.status(400).json({
        success: false,
        message: 'Le type doit être "particulier", "entreprise" ou "administration"',
      });
    }

    // Validation de l'email
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        success: false,
        message: 'Format d\'email invalide',
      });
    }

    // Validation des montants
    if (limiteCredit !== undefined && (isNaN(limiteCredit) || limiteCredit < 0)) {
      return res.status(400).json({
        success: false,
        message: 'La limite de crédit doit être un nombre positif',
      });
    }

    if (remise !== undefined && (isNaN(remise) || remise < 0 || remise > 100)) {
      return res.status(400).json({
        success: false,
        message: 'La remise doit être un pourcentage entre 0 et 100',
      });
    }

    if (delaiPaiement !== undefined && !isValidPaymentDelay(delaiPaiement)) {
      return res.status(400).json({
        success: false,
        message: 'Choisissez un délai de paiement de 0, 15, 30 ou 60 jours',
      });
    }
    const nextDiscountRate = escomptePourcentage ?? existingClient[0].escomptePourcentage ?? 0;
    const nextDiscountDays = delaiEscompte ?? existingClient[0].delaiEscompte ?? 0;
    const nextNetDays = delaiPaiement ?? existingClient[0].delaiPaiement ?? 30;
    if (!isValidCashDiscountTerms(nextDiscountRate, nextDiscountDays, nextNetDays)) {
      return res.status(400).json({
        success: false,
        message: 'L’escompte doit avoir un taux de 0 à 100 % et un délai inférieur à l’échéance nette.',
      });
    }

    if (soldeDu !== undefined && isNaN(soldeDu)) {
      return res.status(400).json({
        success: false,
        message: 'Le solde dû doit être un nombre valide',
      });
    }

    // Validation des champs JSONB
    if (echeancesPersonnalisees !== undefined) {
      if (!Array.isArray(echeancesPersonnalisees)) {
        return res.status(400).json({
          success: false,
          message: 'Les échéances doivent être un tableau',
        });
      }
      for (const ech of echeancesPersonnalisees) {
        if (!ech.jours || !ech.pourcentage || isNaN(ech.jours) || isNaN(ech.pourcentage)) {
          return res.status(400).json({
            success: false,
            message: 'Chaque échéance doit avoir jours et pourcentage valides',
          });
        }
        if (ech.pourcentage < 0 || ech.pourcentage > 100) {
          return res.status(400).json({
            success: false,
            message: 'Le pourcentage d\'échéance doit être entre 0 et 100',
          });
        }
      }
    }

    if (modesPaiementPreferes !== undefined &&
        modesPaiementPreferes !== null &&
        !isValidPreferredPaymentMethods(modesPaiementPreferes)) {
      return res.status(400).json({
        success: false,
        message: 'Un ou plusieurs modes de paiement préférés sont invalides',
      });
    }

    const collectiveAccount = (compteClientNumero === undefined && compteComptableId === undefined)
      ? null
      : await findClientCollectiveAccount(req.entrepriseId, compteClientNumero, compteComptableId);
    if ((compteClientNumero !== undefined || compteComptableId !== undefined) && !collectiveAccount) {
      return res.status(400).json({
        success: false,
        message: 'Choisissez un compte collectif actif de votre plan comptable (par défaut 4111 pour les ventes de biens ou 4112 pour les prestations de services).',
      });
    }
    if (collectiveAccount) {
      // Changement réel de collectif uniquement (une fiche ancienne sans
      // affectation qui reçoit le compte par défaut n'est pas un changement).
      if (existingClient[0].compteComptableId
        && Number(existingClient[0].compteComptableId) !== Number(collectiveAccount.id)) {
        const [openInvoice] = await db.select({ id: factures.id }).from(factures).where(and(
          eq(factures.entrepriseId, Number(req.entrepriseId)),
          eq(factures.clientId, Number(id)),
          gt(factures.soldeRestant, '0'),
        )).limit(1);
        const [openNote] = await db.select({ id: notesCredit.id }).from(notesCredit).where(and(
          eq(notesCredit.entrepriseId, Number(req.entrepriseId)),
          eq(notesCredit.clientId, Number(id)),
          gt(notesCredit.soldeRestant, '0'),
          eq(notesCredit.statut, 'validee'),
        )).limit(1);
        if (Number(existingClient[0].soldeDu || 0) > 0 || openInvoice || openNote) {
          return res.status(409).json({
            success: false,
            message: 'Le compte collectif ne peut pas changer tant que le client a un solde ou une facture à régler. Réglez d’abord les opérations en cours.',
          });
        }
      }
    }

    // Construire l'objet de mise à jour (seulement les champs fournis)
    const updateData = {
      updatedAt: new Date(),
    };

    if (nom !== undefined) updateData.nom = nom.trim();
    if (type !== undefined) updateData.type = type;
    if (email !== undefined) updateData.email = email;
    if (telephone !== undefined) updateData.telephone = telephone;
    if (adresse !== undefined) updateData.adresse = adresse;
    if (ville !== undefined) updateData.ville = ville;
    if (pays !== undefined) updateData.pays = pays;
    if (categorieClient !== undefined) updateData.categorieClient = categorieClient;
    if (limiteCredit !== undefined) updateData.limiteCredit = limiteCredit;
    if (delaiPaiement !== undefined) updateData.delaiPaiement = delaiPaiement;
    if (escomptePourcentage !== undefined) updateData.escomptePourcentage = String(escomptePourcentage);
    if (delaiEscompte !== undefined) updateData.delaiEscompte = Number(delaiEscompte);
    if (remise !== undefined) updateData.remise = remise;
    if (soldeDu !== undefined) updateData.soldeDu = soldeDu;
    if (actif !== undefined) updateData.actif = actif;
    if (typeof relancesActives === 'boolean') updateData.relancesActives = relancesActives;
    if (echeancesPersonnalisees !== undefined) updateData.echeancesPersonnalisees = echeancesPersonnalisees;
    if (modesPaiementPreferes !== undefined) updateData.modesPaiementPreferes = modesPaiementPreferes;
    if (collectiveAccount) updateData.compteComptableId = collectiveAccount.id;

    // Mettre à jour le client
    const updatedClient = await db
      .update(clients)
      .set(updateData)
      .where(and(
        eq(clients.id, parseInt(id)),
        eq(clients.entrepriseId, req.entrepriseId)
      ))
      .returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'UPDATE',
      table: 'clients',
      recordId: parseInt(id),
      ancienneValeur: existingClient[0],
      nouvelleValeur: updatedClient[0],
      description: `Client modifié: ${updatedClient[0].nom}`
    });

    res.json({
      success: true,
      message: 'Client mis à jour avec succès',
      data: updatedClient[0],
    });
  } catch (error) {
    console.error('Erreur PUT /api/clients/:id:', error);
    
    // Gestion des erreurs de contraintes
    if (error.code === '23505') {
      return res.status(400).json({
        success: false,
        message: 'Ce numéro de client existe déjà',
      });
    }

    res.status(500).json({
      success: false,
      message: 'Erreur lors de la mise à jour du client',
      error: error.message,
    });
  }
});

/**
 * DELETE /api/clients/:id
 * Supprime un client
 */
router.delete('/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // Vérifier que le client existe et appartient à l'entreprise
    const existingClient = await db
      .select()
      .from(clients)
      .where(and(
        eq(clients.id, parseInt(id)),
        eq(clients.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (!existingClient || existingClient.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Client non trouvé ou accès non autorisé',
      });
    }

    // Audit log avant suppression
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'DELETE',
      table: 'clients',
      recordId: parseInt(id),
      ancienneValeur: existingClient[0],
      description: `Client supprimé: ${existingClient[0].nom}`
    });

    // Supprimer le client
    await db
      .delete(clients)
      .where(and(
        eq(clients.id, parseInt(id)),
        eq(clients.entrepriseId, req.entrepriseId)
      ));

    res.json({
      success: true,
      message: 'Client supprimé avec succès',
    });
  } catch (error) {
    console.error('Erreur DELETE /api/clients/:id:', error);
    
    // Gestion des erreurs de contraintes (ex: client utilisé dans factures)
    if (error.code === '23503') {
      return res.status(400).json({
        success: false,
        message: 'Impossible de supprimer ce client car il est utilisé dans d\'autres enregistrements (factures, commandes, etc.)',
      });
    }

    res.status(500).json({
      success: false,
      message: 'Erreur lors de la suppression du client',
      error: error.message,
    });
  }
});

/**
 * POST /api/clients/etat-compte
 * Génère un état de compte client sur une période donnée
 */
router.post('/etat-compte', async (req, res) => {
  try {
    const { clientId, dateDebut, dateFin } = req.body;

    if (!clientId || !dateDebut || !dateFin) {
      return res.status(400).json({
        success: false,
        message: 'clientId, dateDebut et dateFin sont requis'
      });
    }

    const client = await findClientByIdentifier(clientId, req.entrepriseId);

    if (!client || client.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Client non trouvé'
      });
    }

    const allFactures = await db
      .select()
      .from(factures)
      .where(and(
        eq(factures.clientId, client[0].id),
        eq(factures.entrepriseId, req.entrepriseId)
      ));

    const paiementsList = await db
      .select()
      .from(paiements)
      .where(and(
        eq(paiements.clientId, client[0].id),
        eq(paiements.entrepriseId, req.entrepriseId),
      ))
      .orderBy(paiements.datePaiement);
    const creditNotes = await db.select().from(notesCredit).where(and(
      eq(notesCredit.entrepriseId, req.entrepriseId),
      eq(notesCredit.clientId, client[0].id),
      eq(notesCredit.type, 'client')
    ));

    const statement = buildThirdPartyStatement({
      side: 'client',
      invoices: allFactures,
      payments: paiementsList,
      creditNotes,
      dateDebut,
      dateFin,
      openingBalance: 0,
    });

    res.json({
      success: true,
      data: {
        client: {
          ...client[0],
          numeroClient: client[0].numeroClient || client[0].codeAuxiliaire || formatClientNumberFromId(client[0].id),
        },
        ...statement,
        periode: { dateDebut, dateFin }
      }
    });

  } catch (error) {
    console.error('Erreur POST /api/clients/etat-compte:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de la génération de l\'état de compte',
      error: error.message
    });
  }
});

/**
 * POST /api/clients/etat-compte/email
 * Envoie un état de compte client par email
 */
router.post('/etat-compte/email', async (req, res) => {
  try {
    const { clientId, dateDebut, dateFin } = req.body;

    if (!clientId || !dateDebut || !dateFin) {
      return res.status(400).json({
        success: false,
        message: 'clientId, dateDebut et dateFin sont requis'
      });
    }

    const client = await findClientByIdentifier(clientId, req.entrepriseId);

    if (!client || client.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Client non trouvé'
      });
    }

    if (!client[0].email) {
      return res.status(400).json({
        success: false,
        message: 'Ce client n\'a pas d\'adresse email configurée'
      });
    }

    const allFactures = await db
      .select()
      .from(factures)
      .where(and(
        eq(factures.clientId, client[0].id),
        eq(factures.entrepriseId, req.entrepriseId)
      ));

    const paiementsList = await db
      .select()
      .from(paiements)
      .where(and(
        eq(paiements.clientId, client[0].id),
        eq(paiements.entrepriseId, req.entrepriseId),
      ))
      .orderBy(paiements.datePaiement);
    const creditNotes = await db.select().from(notesCredit).where(and(
      eq(notesCredit.entrepriseId, req.entrepriseId),
      eq(notesCredit.clientId, client[0].id),
      eq(notesCredit.type, 'client')
    ));

    const statement = buildThirdPartyStatement({
      side: 'client',
      invoices: allFactures,
      payments: paiementsList,
      creditNotes,
      dateDebut,
      dateFin,
      openingBalance: 0,
    });
    const { factures: facturesList, paiements: paiementsClient, totalFacture, totalPaye, solde, soldeOuverture, soldeCloture } = statement;

    const dateDebutFr = new Date(dateDebut).toLocaleDateString('fr-FR');
    const dateFinFr = new Date(dateFin).toLocaleDateString('fr-FR');

    let facturesHtml = '';
    if (facturesList.length > 0) {
      facturesHtml = `
        <h3>📋 Factures</h3>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 30px;">
          <thead>
            <tr style="background-color: #f8f9fa; border-bottom: 2px solid #dee2e6;">
              <th style="padding: 12px; text-align: left;">N° Facture</th>
              <th style="padding: 12px; text-align: left;">Date</th>
              <th style="padding: 12px; text-align: right;">Montant TTC</th>
              <th style="padding: 12px; text-align: center;">Statut</th>
            </tr>
          </thead>
          <tbody>
            ${facturesList.map(f => `
              <tr style="border-bottom: 1px solid #dee2e6;">
                <td style="padding: 12px;">${f.numeroFacture}</td>
                <td style="padding: 12px;">${new Date(f.dateFacture).toLocaleDateString('fr-FR')}</td>
                <td style="padding: 12px; text-align: right; font-weight: bold;">${Number(f.totalTTC || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF</td>
                <td style="padding: 12px; text-align: center;">
                  <span style="padding: 4px 12px; border-radius: 12px; font-size: 12px; background-color: ${f.statut === 'payee' ? '#d4edda' : '#fff3cd'}; color: ${f.statut === 'payee' ? '#155724' : '#856404'};">
                    ${f.statut === 'payee' ? '✅ Payée' : '⏳ En attente'}
                  </span>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    }

    let paiementsHtml = '';
    if (paiementsClient.length > 0) {
      paiementsHtml = `
        <h3>💳 Paiements</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr style="background-color: #f8f9fa; border-bottom: 2px solid #dee2e6;">
              <th style="padding: 12px; text-align: left;">Date</th>
              <th style="padding: 12px; text-align: left;">Référence</th>
              <th style="padding: 12px; text-align: left;">Mode</th>
              <th style="padding: 12px; text-align: right;">Montant</th>
            </tr>
          </thead>
          <tbody>
            ${paiementsClient.map(p => `
              <tr style="border-bottom: 1px solid #dee2e6;">
                <td style="padding: 12px;">${new Date(p.datePaiement).toLocaleDateString('fr-FR')}</td>
                <td style="padding: 12px;">${p.reference || '-'}</td>
                <td style="padding: 12px;">${p.modePaiement || '-'}</td>
                <td style="padding: 12px; text-align: right; font-weight: bold; color: #27ae60;">${Number(p.montant || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      `;
    }

    const montantFr = value => Number(value || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const mouvementsHtml = `
      <h3>Grand livre auxiliaire client</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 30px;">
        <thead><tr style="background-color: #f8f9fa;">
          <th style="padding: 10px; text-align: left;">Date</th>
          <th style="padding: 10px; text-align: left;">Opération</th>
          <th style="padding: 10px; text-align: left;">Référence</th>
          <th style="padding: 10px; text-align: right;">Débit</th>
          <th style="padding: 10px; text-align: right;">Crédit</th>
          <th style="padding: 10px; text-align: right;">Solde</th>
        </tr></thead>
        <tbody>${statement.mouvements.map(row => `
          <tr>
            <td style="padding: 10px;">${row.date}</td>
            <td style="padding: 10px;">${row.libelle || row.type}</td>
            <td style="padding: 10px;">${row.reference || '-'}</td>
            <td style="padding: 10px; text-align: right;">${montantFr(row.debit)} XOF</td>
            <td style="padding: 10px; text-align: right;">${montantFr(row.credit)} XOF</td>
            <td style="padding: 10px; text-align: right; font-weight: bold;">${montantFr(row.solde)} XOF</td>
          </tr>`).join('')}</tbody>
      </table>`;

    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px;">
        <div style="text-align: center; margin-bottom: 30px; border-bottom: 2px solid #3498db; padding-bottom: 20px;">
          <h1 style="color: #3498db; margin: 0 0 10px 0;">ÉTAT DE COMPTE CLIENT</h1>
          <p style="margin: 5px 0; font-size: 16px;"><strong>${client[0].nom}</strong></p>
          <p style="margin: 5px 0; color: #666;">N° Client : ${client[0].numeroClient || client[0].codeAuxiliaire || formatClientNumberFromId(client[0].id)}</p>
          <p style="margin: 5px 0; color: #666;">Période: ${dateDebutFr} au ${dateFinFr}</p>
        </div>

        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-bottom: 30px;">
          <div style="padding: 15px; background-color: #e8f4f8; border-radius: 8px; text-align: center;">
            <p style="margin: 0 0 5px 0; color: #666; font-size: 14px;">Total Facturé</p>
            <p style="margin: 0; font-size: 24px; font-weight: bold; color: #3498db;">${totalFacture.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF</p>
          </div>
          <div style="padding: 15px; background-color: #e8f8f0; border-radius: 8px; text-align: center;">
            <p style="margin: 0 0 5px 0; color: #666; font-size: 14px;">Total Payé</p>
            <p style="margin: 0; font-size: 24px; font-weight: bold; color: #27ae60;">${totalPaye.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF</p>
          </div>
          <div style="padding: 15px; background-color: #fff3e0; border-radius: 8px; text-align: center;">
            <p style="margin: 0 0 5px 0; color: #666; font-size: 14px;">Solde de clôture (ouverture ${montantFr(soldeOuverture)} XOF)</p>
            <p style="margin: 0; font-size: 24px; font-weight: bold; color: ${solde > 0 ? '#e74c3c' : '#27ae60'};">${solde.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF</p>
          </div>
        </div>

        ${mouvementsHtml}

        <div style="margin-top: 40px; padding-top: 20px; border-top: 1px solid #e0e0e0; text-align: center; color: #999; font-size: 12px;">
          <p>Cet état de compte a été généré automatiquement par ComptaOrion</p>
        </div>
      </div>
    `;

    await emailService.sendEmail({
      to: client[0].email,
      subject: `État de Compte - ${client[0].nom} (${client[0].numeroClient || client[0].codeAuxiliaire || formatClientNumberFromId(client[0].id)}) - ${dateDebutFr} au ${dateFinFr}`,
      html: emailHtml,
      entrepriseId: req.entrepriseId,
      typeEmail: 'etat_compte'
    });

    res.json({
      success: true,
      message: `État de compte envoyé à ${client[0].email} avec succès`
    });

  } catch (error) {
    console.error('Erreur POST /api/clients/etat-compte/email:', error);
    res.status(500).json({
      success: false,
      message: 'Erreur lors de l\'envoi de l\'état de compte',
      error: error.message
    });
  }
});

/**
 * GET /api/clients/export/csv
 * Export CSV de tous les clients
 */
router.get('/export/csv', async (req, res) => {
  try {
    const clientsList = await db
      .select()
      .from(clients)
      .where(eq(clients.entrepriseId, req.entrepriseId))
      .orderBy(desc(clients.createdAt));

    const csv = [
      'Nom;Email;Telephone;Adresse;Ville;Pays;NIF;Date Creation',
      ...clientsList.map(c => 
        `${c.nom || ''};${c.email || ''};${c.telephone || ''};${c.adresse || ''};${c.ville || ''};${c.pays || ''};${c.nif || ''};${c.createdAt ? new Date(c.createdAt).toLocaleDateString('fr-FR') : ''}`
      )
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename=clients.csv');
    res.send('\uFEFF' + csv);
  } catch (error) {
    console.error('Erreur export clients:', error);
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// DRILL-DOWN ENDPOINTS
// ==========================================

/**
 * GET /api/clients/detail/chiffre-affaires
 * Détail des factures pour le chiffre d'affaires
 */
router.get('/detail/chiffre-affaires', async (req, res) => {
  try {
    const { dateDebut, dateFin } = req.query;
    const eId = req.entrepriseId;
    
    let whereConditions = [eq(factures.entrepriseId, eId)];
    if (dateDebut) whereConditions.push(gte(factures.dateFacture, new Date(dateDebut)));
    if (dateFin) whereConditions.push(lte(factures.dateFacture, new Date(dateFin)));
    
    const facturesData = await db
      .select({
        id: factures.id,
        numero: factures.numero,
        date: factures.dateFacture,
        montant: factures.totalTTC,
        statut: factures.statut,
        clientId: factures.clientId
      })
      .from(factures)
      .where(and(...whereConditions))
      .orderBy(desc(factures.dateFacture));
    
    // Récupérer les noms des clients
    const clientIds = [...new Set(facturesData.map(f => f.clientId))];
    const clientsData = clientIds.length > 0 ? await db
      .select({ id: clients.id, nom: clients.nom })
      .from(clients)
      .where(eq(clients.entrepriseId, eId)) : [];
    
    const clientMap = {};
    clientsData.forEach(c => clientMap[c.id] = c.nom);
    
    const result = facturesData.map(f => ({
      ...f,
      client: clientMap[f.clientId] || 'Client inconnu'
    }));
    
    res.json(result);
  } catch (error) {
    console.error('Erreur drill-down CA:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/clients/detail/factures
 * Détail des factures émises
 */
router.get('/detail/factures', async (req, res) => {
  try {
    const { dateDebut, dateFin } = req.query;
    const eId = req.entrepriseId;
    
    let whereConditions = [eq(factures.entrepriseId, eId)];
    if (dateDebut) whereConditions.push(gte(factures.dateFacture, new Date(dateDebut)));
    if (dateFin) whereConditions.push(lte(factures.dateFacture, new Date(dateFin)));
    
    const facturesData = await db
      .select({
        id: factures.id,
        numero: factures.numero,
        date: factures.dateFacture,
        montant: factures.totalTTC,
        statut: factures.statut,
        clientId: factures.clientId
      })
      .from(factures)
      .where(and(...whereConditions))
      .orderBy(desc(factures.dateFacture));
    
    const clientIds = [...new Set(facturesData.map(f => f.clientId))];
    const clientsData = clientIds.length > 0 ? await db
      .select({ id: clients.id, nom: clients.nom })
      .from(clients)
      .where(eq(clients.entrepriseId, eId)) : [];
    
    const clientMap = {};
    clientsData.forEach(c => clientMap[c.id] = c.nom);
    
    res.json(facturesData.map(f => ({ ...f, client: clientMap[f.clientId] || 'Client inconnu' })));
  } catch (error) {
    console.error('Erreur drill-down factures:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/clients/detail/paiements
 * Détail des paiements reçus
 */
router.get('/detail/paiements', async (req, res) => {
  try {
    const { dateDebut, dateFin } = req.query;
    const eId = req.entrepriseId;
    
    let whereConditions = [eq(paiements.entrepriseId, eId)];
    if (dateDebut) whereConditions.push(gte(paiements.datePaiement, new Date(dateDebut)));
    if (dateFin) whereConditions.push(lte(paiements.datePaiement, new Date(dateFin)));
    
    const paiementsData = await db
      .select({
        id: paiements.id,
        date: paiements.datePaiement,
        montant: paiements.montant,
        modePaiement: paiements.modePaiement,
        reference: paiements.reference,
        factureId: paiements.factureId
      })
      .from(paiements)
      .where(and(...whereConditions))
      .orderBy(desc(paiements.datePaiement));
    
    // Récupérer les factures pour avoir les clients
    const factureIds = [...new Set(paiementsData.map(p => p.factureId))];
    const facturesData = factureIds.length > 0 ? await db
      .select({ id: factures.id, clientId: factures.clientId })
      .from(factures)
      .where(eq(factures.entrepriseId, eId)) : [];
    
    const clientIds = [...new Set(facturesData.map(f => f.clientId))];
    const clientsData = clientIds.length > 0 ? await db
      .select({ id: clients.id, nom: clients.nom })
      .from(clients)
      .where(eq(clients.entrepriseId, eId)) : [];
    
    const factureMap = {};
    facturesData.forEach(f => factureMap[f.id] = f.clientId);
    const clientMap = {};
    clientsData.forEach(c => clientMap[c.id] = c.nom);
    
    res.json(paiementsData.map(p => ({
      ...p,
      client: clientMap[factureMap[p.factureId]] || 'Client inconnu'
    })));
  } catch (error) {
    console.error('Erreur drill-down paiements:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/clients/detail/impayes
 * Détail des soldes impayés
 */
router.get('/detail/impayes', async (req, res) => {
  try {
    const eId = req.entrepriseId;
    
    const facturesData = await db
      .select({
        id: factures.id,
        numero: factures.numero,
        date: factures.dateFacture,
        echeance: factures.dateEcheance,
        solde: factures.soldeRestant,
        clientId: factures.clientId,
        statut: factures.statut
      })
      .from(factures)
      .where(and(
        eq(factures.entrepriseId, eId),
        gt(factures.soldeRestant, 0)
      ))
      .orderBy(desc(factures.dateEcheance));
    
    const clientIds = [...new Set(facturesData.map(f => f.clientId))];
    const clientsData = clientIds.length > 0 ? await db
      .select({ id: clients.id, nom: clients.nom })
      .from(clients)
      .where(eq(clients.entrepriseId, eId)) : [];
    
    const clientMap = {};
    clientsData.forEach(c => clientMap[c.id] = c.nom);
    
    res.json(facturesData.map(f => ({
      ...f,
      client: clientMap[f.clientId] || 'Client inconnu'
    })));
  } catch (error) {
    console.error('Erreur drill-down impayés:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
