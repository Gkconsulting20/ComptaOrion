import express from 'express';
import { db } from '../db.js';
import { 
  facturesAchat, 
  factureAchatItems,
  paiementsFournisseurs,
  fournisseurs,
  commandesAchat,
  commandesAchatItems,
  transactionsTresorerie,
  comptesBancaires,
  mouvementsStock,
  produits,
  valorisationsStock,
  bonsReception,
  lignesReception,
  entrepots,
  notesCredit,
  notesCreditItems,
  comptesComptables,
  comptesAutomatiques,
  ecritures,
  lignesEcritures,
  stockPending,
  logistiquePending,
  entreprises,
} from '../schema.js';
import { eq, and, inArray, sql, desc, sum } from 'drizzle-orm';
import {
  createEcritureFactureAchat,
  createEcriturePaiementFournisseur,
  createEcritureAvoirFournisseur,
  createEcritureAvoirFournisseurSansRetour,
} from '../services/comptabiliteService.js';
import { addDaysToIsoDate, calculateCashDiscount } from '../services/paymentTerms.js';
import { getNextPurchaseInvoiceNumber } from '../services/purchaseInvoiceNumber.js';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import {
  allocateLogisticsByWeight,
  applySupplierInvoiceCostsToRemainingLayers,
  convertQuantityToBase,
  convertUnitPriceToBase,
  createStockValuationLayer,
  ensureOpeningValuationLayer,
  splitCostVariance,
  updateProductAverageCost,
} from '../services/stockValuation.js';
import { calculateCreditNoteVat, calculateReturnedLine } from '../services/creditNoteCalculations.js';
import { generateCreditNoteNumber } from '../services/creditNoteNumbering.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import { isPriceVarianceAccount } from '../services/accountingAccountMappings.js';
import { resolveEntrepotId } from '../services/stockMovement.js';

const router = express.Router();

router.get('/comptes-ecarts', async (req, res) => {
  try {
    const entrepriseId = Number(req.entrepriseId);
    if (!Number.isSafeInteger(entrepriseId) || entrepriseId <= 0) {
      return res.status(400).json({ success: false, message: 'Entreprise non identifiée.' });
    }
    const [allAccounts, [varianceMapping], [company]] = await Promise.all([
      db.select({
        id: comptesComptables.id,
        numero: comptesComptables.numero,
        nom: comptesComptables.nom,
        type: comptesComptables.type,
        categorie: comptesComptables.categorie,
        actif: comptesComptables.actif,
      }).from(comptesComptables).where(eq(comptesComptables.entrepriseId, entrepriseId)),
      db.select({ compteComptableId: comptesAutomatiques.compteComptableId })
        .from(comptesAutomatiques)
        .where(and(
          eq(comptesAutomatiques.entrepriseId, entrepriseId),
          eq(comptesAutomatiques.roleKey, 'price_variances'),
        ))
        .limit(1),
      db.select({ tauxTva: entreprises.tauxTva })
        .from(entreprises)
        .where(eq(entreprises.id, entrepriseId))
        .limit(1),
    ]);
    const accounts = allAccounts.filter((account) => account.actif === true && isPriceVarianceAccount(account));
    const inactiveEligibleCount = allAccounts.filter((account) => account.actif !== true && isPriceVarianceAccount(account)).length;
    const mappedId = varianceMapping?.compteComptableId;
    const defaultAccount = accounts.find((account) => String(account.id) === String(mappedId))
      || accounts.find((account) => String(account.numero) === '603');
    res.json({
      accounts,
      defaultAccountId: defaultAccount ? String(defaultAccount.id) : '',
      tauxTva: company?.tauxTva ?? null,
      totalAccountCount: allAccounts.length,
      inactiveEligibleCount,
    });
  } catch (error) {
    console.error('Erreur GET /achats/comptes-ecarts:', error);
    res.status(500).json({ success: false, message: 'Impossible de charger les comptes d’écart.' });
  }
});

// Génération automatique du numéro de facture achat
async function genererNumeroFactureAchat(entrepriseId) {
  const annee = new Date().getFullYear();
  // Séquence strictement par entreprise (cloisonnée : FACT-ACH-AAAA-{id}-NNNNNN).
  // Les numéros des autres entreprises sont ignorés — plus de déduplication globale.
  const companyInvoices = await db.select({ numeroFacture: facturesAchat.numeroFacture })
    .from(facturesAchat)
    .where(eq(facturesAchat.entrepriseId, entrepriseId));
  return getNextPurchaseInvoiceNumber(
    annee,
    entrepriseId,
    companyInvoices.map((invoice) => invoice.numeroFacture),
  );
}

// =========================================
// FACTURES FOURNISSEURS
// =========================================

// GET /api/achats/factures - Liste des factures fournisseurs
router.get('/factures', async (req, res) => {
  try {
    const { page = 1, limit = 50, statut, fournisseurId } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereConditions = [eq(facturesAchat.entrepriseId, req.entrepriseId)];

    if (statut) {
      whereConditions.push(eq(facturesAchat.statut, statut));
    }

    if (fournisseurId) {
      whereConditions.push(eq(facturesAchat.fournisseurId, parseInt(fournisseurId)));
    }

    const results = await db
      .select({
        facture: facturesAchat,
        fournisseur: fournisseurs,
      })
      .from(facturesAchat)
      .leftJoin(fournisseurs, and(eq(facturesAchat.fournisseurId, fournisseurs.id), eq(fournisseurs.entrepriseId, req.entrepriseId)))
      .where(and(...whereConditions))
      .orderBy(desc(facturesAchat.createdAt))
      .limit(parseInt(limit))
      .offset(offset);

    const [{ count }] = await db
      .select({ count: sql`count(*)::int` })
      .from(facturesAchat)
      .where(and(...whereConditions));

    const factureIds = results.map((row) => row.facture.id);
    const ecritureIds = results
      .map((row) => row.facture.ecritureComptableId)
      .filter((id) => Number.isSafeInteger(Number(id)) && Number(id) > 0);
    const [pendingRows, varianceRows] = await Promise.all([
      factureIds.length
        ? db.select({ factureAchatId: stockPending.factureAchatId })
          .from(stockPending)
          .where(and(
            eq(stockPending.entrepriseId, req.entrepriseId),
            inArray(stockPending.factureAchatId, factureIds),
          ))
        : [],
      ecritureIds.length
        ? db.select({
          ecritureId: lignesEcritures.ecritureId,
          compteId: comptesComptables.id,
          numero: comptesComptables.numero,
          nom: comptesComptables.nom,
        })
          .from(lignesEcritures)
          .innerJoin(comptesComptables, eq(lignesEcritures.compteComptableId, comptesComptables.id))
          .where(and(
            eq(lignesEcritures.entrepriseId, req.entrepriseId),
            inArray(lignesEcritures.ecritureId, ecritureIds),
            sql`${lignesEcritures.libelle} ILIKE 'Écart de prix %'`,
          ))
        : [],
    ]);
    const pendingInvoiceIds = new Set(pendingRows.map((row) => Number(row.factureAchatId)));
    const varianceByEntry = new Map(varianceRows.map((row) => [Number(row.ecritureId), row]));
    const formattedResults = results.map((row) => {
      const varianceAccount = varianceByEntry.get(Number(row.facture.ecritureComptableId));
      return {
        ...row.facture,
        fournisseur: row.fournisseur,
        hasStockPending: pendingInvoiceIds.has(Number(row.facture.id)),
        compteEcartId: varianceAccount?.compteId ?? null,
        compteEcart: varianceAccount
          ? { id: varianceAccount.compteId, numero: varianceAccount.numero, nom: varianceAccount.nom }
          : null,
      };
    });

    return res.json({
      success: true,
      data: formattedResults,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: count,
        pages: Math.ceil(count / parseInt(limit))
      }
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des factures:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération des factures',
      error: error.message
    });
  }
});

// GET /api/achats/factures/:id - Détails d'une facture fournisseur
router.get('/factures/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const [facture] = await db
      .select({
        facture: facturesAchat,
        fournisseur: fournisseurs,
      })
      .from(facturesAchat)
      .leftJoin(fournisseurs, and(eq(facturesAchat.fournisseurId, fournisseurs.id), eq(fournisseurs.entrepriseId, req.entrepriseId)))
      .where(
        and(
          eq(facturesAchat.id, parseInt(id)),
          eq(facturesAchat.entrepriseId, req.entrepriseId)
        )
      )
      .limit(1);

    if (!facture) {
      return res.status(404).json({
        success: false,
        message: 'Facture non trouvée'
      });
    }

    // Récupérer les lignes de facture
    const items = await db
      .select()
      .from(factureAchatItems)
      .where(eq(factureAchatItems.factureId, parseInt(id)));

    // Récupérer les paiements
    const paiements = await db
      .select()
      .from(paiementsFournisseurs)
      .where(eq(paiementsFournisseurs.factureId, parseInt(id)));

    return res.json({
      success: true,
      data: {
        ...facture.facture,
        fournisseur: facture.fournisseur,
        items,
        paiements
      }
    });
  } catch (error) {
    console.error('Erreur lors de la récupération de la facture:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération de la facture',
      error: error.message
    });
  }
});

router.put('/factures/:id/compte-ecart', async (req, res) => {
  const factureId = Number(req.params.id);
  const compteEcartId = Number(req.body?.compteEcartId);
  if (!Number.isSafeInteger(factureId) || factureId <= 0 ||
      !Number.isSafeInteger(compteEcartId) || compteEcartId <= 0) {
    return res.status(400).json({ success: false, message: 'Choisissez une facture et un compte d’écart valides.' });
  }

  try {
    const [account] = await db.select().from(comptesComptables).where(and(
      eq(comptesComptables.id, compteEcartId),
      eq(comptesComptables.entrepriseId, req.entrepriseId),
      eq(comptesComptables.actif, true),
    )).limit(1);
    if (!account || !isPriceVarianceAccount(account)) {
      return res.status(400).json({
        success: false,
        message: 'Le compte d’écart doit être un compte actif de charge ou de produit de cette entreprise.',
      });
    }

    const updated = await db.transaction(async (tx) => {
      const [invoice] = await tx.select().from(facturesAchat).where(and(
        eq(facturesAchat.id, factureId),
        eq(facturesAchat.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      if (!invoice) {
        const error = new Error('Facture fournisseur introuvable.');
        error.statusCode = 404;
        throw error;
      }
      if (invoice.statut !== 'brouillon' || !invoice.ecritureComptableId) {
        const error = new Error('Le compte d’écart ne peut être modifié que sur une ancienne facture déjà comptabilisée en attente de finalisation.');
        error.statusCode = 409;
        throw error;
      }

      const [entry] = await tx.select().from(ecritures).where(and(
        eq(ecritures.id, invoice.ecritureComptableId),
        eq(ecritures.entrepriseId, req.entrepriseId),
      )).limit(1);
      if (!entry || entry.valide) {
        const error = new Error('Cette écriture est déjà validée; son compte ne peut plus être modifié directement.');
        error.statusCode = 409;
        throw error;
      }

      const [varianceLine] = await tx.select().from(lignesEcritures).where(and(
        eq(lignesEcritures.ecritureId, entry.id),
        eq(lignesEcritures.entrepriseId, req.entrepriseId),
        sql`${lignesEcritures.libelle} ILIKE ${`Écart de prix% - ${invoice.numeroFacture}`}`,
      )).limit(1);
      if (!varianceLine) {
        const error = new Error('Aucune ligne d’écart de prix n’existe sur cette facture.');
        error.statusCode = 409;
        throw error;
      }

      const [previousAccount] = await tx.select().from(comptesComptables).where(and(
        eq(comptesComptables.id, varianceLine.compteComptableId),
        eq(comptesComptables.entrepriseId, req.entrepriseId),
      )).limit(1);
      const [updatedLine] = await tx.update(lignesEcritures).set({
        compteComptableId: account.id,
      }).where(and(
        eq(lignesEcritures.id, varianceLine.id),
        eq(lignesEcritures.entrepriseId, req.entrepriseId),
      )).returning();

      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'lignes_ecriture',
        recordId: varianceLine.id,
        ancienneValeur: {
          compteId: previousAccount?.id ?? varianceLine.compteComptableId,
          numero: previousAccount?.numero ?? null,
          nom: previousAccount?.nom ?? null,
        },
        nouvelleValeur: { compteId: account.id, numero: account.numero, nom: account.nom },
        description: `Changement du compte d’écart de la facture fournisseur ${invoice.numeroFacture}`,
        executor: tx,
        required: true,
      });
      return updatedLine;
    });

    return res.json({
      success: true,
      message: 'Le compte d’écart a été modifié.',
      data: { compteEcartId: updated.compteComptableId },
    });
  } catch (error) {
    console.error('Erreur modification du compte d’écart fournisseur:', error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode ? error.message : 'Le compte d’écart n’a pas pu être modifié.',
    });
  }
});

// POST /api/achats/factures - Créer une facture fournisseur
router.post('/factures', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    const {
      fournisseurId,
      commandeId, // Optionnel - si depuis une commande
      numeroFactureFournisseur, // Numéro de facture du fournisseur
      dateFacture,
      dateEcheance,
      items,
      totalHT: totalHTDeclare,
      totalTVA: totalTVADeclare,
      totalTTC: totalTTCDeclare,
      notes
    } = req.body;

    // Validation
    if (!fournisseurId) {
      return res.status(400).json({
        success: false,
        message: 'Le fournisseur est obligatoire'
      });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Au moins un article est obligatoire'
      });
    }

    const lignesNormalisees = [];
    for (const item of items) {
      const quantite = Number(item.quantite);
      const prixUnitaire = Number(item.prixUnitaire);
      const remise = Number(item.remise || 0);
      const description = String(item.description || '').trim();
      if (!description || !Number.isFinite(quantite) || quantite <= 0 ||
          !Number.isFinite(prixUnitaire) || prixUnitaire < 0 ||
          !Number.isFinite(remise) || remise < 0 || remise > 100) {
        return res.status(400).json({
          success: false,
          message: 'Chaque ligne doit avoir une description, une quantité positive, un prix valide et une remise entre 0 et 100 %.'
        });
      }

      const produitId = item.produitId ? Number(item.produitId) : null;
      let inputUnit = String(item.uniteSaisie || '').trim();
      let quantityInStockUnit = quantite;
      let priceInStockUnit = prixUnitaire;
      if (produitId !== null) {
        if (!Number.isSafeInteger(produitId) || produitId <= 0) {
          return res.status(400).json({ success: false, message: 'Produit invalide.' });
        }
        const [produit] = await db
          .select({ id: produits.id, uniteMesure: produits.uniteMesure })
          .from(produits)
          .where(and(eq(produits.id, produitId), eq(produits.entrepriseId, req.entrepriseId)))
          .limit(1);
        if (!produit) {
          return res.status(400).json({ success: false, message: 'Un produit de la facture n’appartient pas à cette entreprise.' });
        }
        inputUnit = inputUnit || produit.uniteMesure || 'pièce';
        try {
          quantityInStockUnit = convertQuantityToBase(quantite, inputUnit, produit.uniteMesure || 'pièce');
          priceInStockUnit = convertUnitPriceToBase(prixUnitaire, inputUnit, produit.uniteMesure || 'pièce');
        } catch (error) {
          return res.status(400).json({ success: false, message: error.message, produitId });
        }
      } else {
        inputUnit = inputUnit || 'unité';
      }
      lignesNormalisees.push({
        ...item,
        produitId,
        description,
        quantite: quantityInStockUnit,
        quantiteSaisie: quantite,
        uniteSaisie: inputUnit,
        prixUnitaire: priceInStockUnit,
        prixUnitaireSaisi: prixUnitaire,
        remise,
      });
    }

    // Vérifier que le fournisseur existe
    const [fournisseur] = await db
      .select()
      .from(fournisseurs)
      .where(
        and(
          eq(fournisseurs.id, parseInt(fournisseurId)),
          eq(fournisseurs.entrepriseId, req.entrepriseId)
        )
      )
      .limit(1);

    if (!fournisseur) {
      return res.status(404).json({
        success: false,
        message: 'Fournisseur non trouvé'
      });
    }

    const numeroExterne = String(numeroFactureFournisseur || '').trim();
    if (numeroExterne) {
      const [duplicate] = await db
        .select({ id: facturesAchat.id })
        .from(facturesAchat)
        .where(and(
          eq(facturesAchat.entrepriseId, req.entrepriseId),
          eq(facturesAchat.fournisseurId, Number(fournisseurId)),
          eq(facturesAchat.numeroFactureFournisseur, numeroExterne)
        ))
        .limit(1);
      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: 'Cette facture fournisseur est déjà enregistrée pour ce fournisseur.'
        });
      }
    }

    // Générer numéro de facture
    const numeroFacture = await genererNumeroFactureAchat(req.entrepriseId);

    // Calculer les totaux
    const totalHTCalcule = lignesNormalisees.reduce(
      (sum, item) => sum + item.quantite * item.prixUnitaire * (1 - item.remise / 100),
      0
    );
    const totalHT = totalHTDeclare === undefined ? totalHTCalcule : Number(totalHTDeclare);
    const totalTVA = totalTVADeclare === undefined ? 0 : Number(totalTVADeclare);
    const totalTTC = totalTTCDeclare === undefined ? totalHT + totalTVA : Number(totalTTCDeclare);
    if (!Number.isFinite(totalHT) || totalHT <= 0 ||
        !Number.isFinite(totalTVA) || totalTVA < 0 ||
        !Number.isFinite(totalTTC) || totalTTC <= 0 ||
        Math.abs(totalHT - totalHTCalcule) > 1 ||
        Math.abs(totalTTC - (totalHT + totalTVA)) > 1) {
      return res.status(400).json({
        success: false,
        message: 'Les montants HT, TVA et TTC doivent être positifs et cohérents. Vérifiez les lignes et les totaux de la facture.'
      });
    }

    const { newFacture, insertedItems } = await db.transaction(async (tx) => {
      const effectiveDateFacture = dateFacture || new Date().toISOString().slice(0, 10);
      const [created] = await tx.insert(facturesAchat).values({
        entrepriseId: req.entrepriseId,
        numeroFacture,
        numeroFactureFournisseur: numeroExterne || null,
        fournisseurId: parseInt(fournisseurId),
        commandeId: commandeId ? parseInt(commandeId) : null,
        statut: 'validee',
        dateFacture: effectiveDateFacture,
        dateEcheance: addDaysToIsoDate(effectiveDateFacture, fournisseur.delaiPaiement ?? 30),
        escomptePourcentage: String(fournisseur.escomptePourcentage || 0),
        dateLimiteEscompte: Number(fournisseur.escomptePourcentage || 0) > 0
          ? addDaysToIsoDate(effectiveDateFacture, fournisseur.delaiEscompte || 0)
          : null,
        totalHT: totalHT.toFixed(2),
        totalTVA: totalTVA.toFixed(2),
        totalTTC: totalTTC.toFixed(2),
        montantPaye: '0',
        soldeRestant: totalTTC.toFixed(2),
        notes: notes || null,
        userId: req.user.id,
      }).returning();
      const itemsToInsert = lignesNormalisees.map(item => {
        const totalLigne = item.quantite * item.prixUnitaire * (1 - item.remise / 100);
        return {
          entrepriseId: req.entrepriseId,
          factureId: created.id,
          produitId: item.produitId,
          description: item.description,
          quantite: item.quantite.toString(),
          quantiteSaisie: item.quantiteSaisie.toString(),
          uniteSaisie: item.uniteSaisie,
          prixUnitaire: item.prixUnitaire.toFixed(2),
          prixUnitaireSaisi: item.prixUnitaireSaisi.toFixed(2),
          remise: item.remise.toFixed(2),
          totalLigne: totalLigne.toFixed(2),
        };
      });
      const inserted = await tx.insert(factureAchatItems).values(itemsToInsert).returning();
      // Enregistrement = comptabilisation immédiate (17 déc. 2026) :
      // écriture, stock et solde fournisseur dans la même transaction.
      // Un échec annule tout, rien n'est conservé.
      const { automaticCosting } = await getPlanCapabilities(tx, req.entrepriseId, { cache: false });
      const validation = await validateSupplierInvoice(tx, {
        entrepriseId: req.entrepriseId,
        userId: req.user.id,
        factureId: created.id,
        automaticCosting,
        auditInfo: extractAuditInfo(req),
        justCreated: true,
      });
      if (validation.status !== 200) {
        throw Object.assign(new Error(validation.error || 'Enregistrement de la facture impossible.'), { status: validation.status || 409 });
      }
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'factures_achat',
        recordId: created.id,
        nouvelleValeur: { facture: validation.updated, items: inserted, accountingEntry: validation.accountingEntry },
        description: `Facture fournisseur créée: ${created.numeroFacture}`,
        executor: tx,
        required: true
      });
      return { newFacture: validation.updated, insertedItems: inserted };
    });

    return res.status(201).json({
      success: true,
      message: 'Facture créée avec succès',
      data: {
        ...newFacture,
        items: insertedItems
      }
    });
  } catch (error) {
    console.error('Erreur lors de la création de la facture:', error);
    return res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Erreur lors de la création de la facture',
      error: error.message
    });
  }
});

/**
 * Finalisation d'une facture fournisseur (décision de Cap, 17 déc.
 * 2026) : plus d'état intermédiaire conservé. À l'enregistrement, la
 * facture est immédiatement comptabilisée (écriture, stock, solde
 * fournisseur) dans la même transaction ; un échec annule tout.
 * Sert aussi à la reprise des anciennes factures restées en attente
 * via PUT /factures/:id/valider.
 */
export async function validateSupplierInvoice(tx, { entrepriseId, userId, factureId, automaticCosting, auditInfo, justCreated = false }) {
  const [facture] = await tx.select().from(facturesAchat).where(and(
    eq(facturesAchat.id, factureId),
    eq(facturesAchat.entrepriseId, entrepriseId)
  )).for('update').limit(1);
  if (!facture) return { status: 404, error: 'Facture non trouvée' };
  if (facture.statut !== 'brouillon' && !justCreated) {
    return { status: 400, error: 'Cette facture est déjà enregistrée.' };
  }

  const [fournisseur] = await tx.select().from(fournisseurs).where(and(
    eq(fournisseurs.id, facture.fournisseurId),
    eq(fournisseurs.entrepriseId, entrepriseId)
  )).for('update').limit(1);
  if (!fournisseur) return { status: 409, error: 'Fournisseur de la facture introuvable.' };

  const factureItems = await tx.select().from(factureAchatItems).where(and(
    eq(factureAchatItems.factureId, facture.id),
    eq(factureAchatItems.entrepriseId, entrepriseId)
  ));
  const linkedReceiptsResult = await tx.execute(sql`
    SELECT id
    FROM bons_reception
    WHERE entreprise_id = ${entrepriseId}
      AND facture_achat_id = ${facture.id}
    LIMIT 1
  `);
  const isReceiptMatchedInvoice = (linkedReceiptsResult.rows || []).length > 0;
  if (isReceiptMatchedInvoice && !facture.ecritureComptableId) {
    throw Object.assign(
      new Error('La facture rapprochée doit d’abord avoir son écriture comptable. Utilisez « Reprendre l’écriture ».'),
      { status: 409 },
    );
  }
  const stockItems = factureItems.filter((item) => Number(item.produitId) > 0);
  const logisticsItems = factureItems.filter((item) =>
    !item.produitId && /frais|transport|douane|manutention|assurance|logistique/i.test(item.description || '')
  );
  const directLogisticsTotal = logisticsItems.reduce(
    (sum, item) => sum + Math.max(0, Number(item.totalLigne) || 0),
    0
  );
  const weightProducts = stockItems.length
    ? await tx.select({
      id: produits.id,
      uniteMesure: produits.uniteMesure,
      poidsParUnite: produits.poidsParUnite,
      unitePoids: produits.unitePoids,
    }).from(produits).where(and(
      eq(produits.entrepriseId, entrepriseId),
      inArray(produits.id, stockItems.map((item) => item.produitId))
    ))
    : [];
  const weightsByProduct = new Map(weightProducts.map((product) => [product.id, product]));
  const directLogisticsAllocation = automaticCosting
    ? allocateLogisticsByWeight(
      stockItems.map((item) => ({
        ...item,
        uniteMesure: weightsByProduct.get(item.produitId)?.uniteMesure,
        poidsParUnite: weightsByProduct.get(item.produitId)?.poidsParUnite,
        unitePoids: weightsByProduct.get(item.produitId)?.unitePoids,
      })),
      directLogisticsTotal
    )
    : { allocations: stockItems.map(() => 0), unallocated: directLogisticsTotal, totalWeightKg: 0, missingWeightIndexes: [] };
  const logisticsByItemId = new Map(stockItems.map((item, index) => [
    item.id,
    directLogisticsAllocation.allocations[index] || 0,
  ]));
  const montantStockDirect = stockItems.reduce(
    (sum, item) => sum + Math.max(0, Number(item.totalLigne) || 0) + (logisticsByItemId.get(item.id) || 0),
    0
  );
  let [updated] = await tx.update(facturesAchat).set({
    statut: 'validee',
    updatedAt: new Date()
  }).where(and(
    eq(facturesAchat.id, facture.id),
    eq(facturesAchat.entrepriseId, entrepriseId)
  )).returning();
  await tx.update(fournisseurs).set({
    soldeDu: sql`${fournisseurs.soldeDu} + ${updated.totalTTC}`,
    updatedAt: new Date()
  }).where(and(
    eq(fournisseurs.id, fournisseur.id),
    eq(fournisseurs.entrepriseId, entrepriseId)
  ));

  // Lot du 4 déc. 2026 : une entrée de stock est toujours adossée à un
  // bon de réception. Quand la facture n'est rapprochée d'aucune
  // réception, on crée le bon ici (statut « facturee » : déjà facturé,
  // il n'apparaît donc pas dans le rapport du stock non facturé) pour
  // que le mouvement référence son numéro, pas celui de la facture
  // fournisseur. Sans entrepôt dans l'entreprise, le bon et le
  // mouvement restent sans entrepôt (colonne nullable).
  let receptionId = null;
  let receptionNumero = null;
  let receptionEntrepotId = null;
  if (!isReceiptMatchedInvoice) {
    const [firstEntrepot] = await tx.select({ id: entrepots.id }).from(entrepots)
      .where(eq(entrepots.entrepriseId, entrepriseId))
      .orderBy(entrepots.id)
      .limit(1);
    receptionEntrepotId = firstEntrepot ? firstEntrepot.id : null;
    const [reception] = await tx.insert(bonsReception).values({
      entrepriseId: entrepriseId,
      fournisseurId: fournisseur.id,
      dateReception: facture.dateFacture || new Date().toISOString().slice(0, 10),
      statut: 'facturee',
      entrepotId: receptionEntrepotId,
      factureAchatId: facture.id,
      totalHT: updated.totalHT,
      notes: `Réception créée à la validation de la facture ${updated.numeroFacture}`,
      userId: userId,
    }).returning();
    receptionId = reception.id;
    receptionNumero = `BR-${new Date(facture.dateFacture || Date.now()).getFullYear()}-${String(reception.id).padStart(6, '0')}`;
    await tx.update(bonsReception).set({ numero: receptionNumero }).where(eq(bonsReception.id, reception.id));
  }

  const movements = [];
  if (!isReceiptMatchedInvoice) {
    for (const item of factureItems) {
      if (!item.produitId) continue;
      const [product] = await tx.select().from(produits).where(and(
        eq(produits.id, item.produitId),
        eq(produits.entrepriseId, entrepriseId)
      )).for('update').limit(1);
      if (!product) throw Object.assign(new Error(`Produit ${item.produitId} introuvable ou non autorisé.`), { status: 409 });
      await ensureOpeningValuationLayer(tx, {
        entrepriseId: entrepriseId,
        produitId: product.id,
        productSnapshot: product,
      });
      const [movement] = await tx.insert(mouvementsStock).values({
        entrepriseId: entrepriseId,
        produitId: product.id,
        type: 'entree',
        quantite: item.quantite,
        prixUnitaire: item.prixUnitaire,
        reference: receptionNumero || `Facture ${updated.numeroFacture}`,
        entrepotId: receptionEntrepotId,
        notes: receptionNumero
          ? `Réception ${receptionNumero} — facture fournisseur ${updated.numeroFactureFournisseur || updated.numeroFacture}`
          : `Réception depuis facture fournisseur ${updated.numeroFactureFournisseur || updated.numeroFacture}`,
        userId: userId
      }).returning();
      movements.push(movement);
      if (receptionId) {
        await tx.insert(lignesReception).values({
          entrepriseId: entrepriseId,
          bonReceptionId: receptionId,
          produitId: product.id,
          quantiteCommandee: item.quantite,
          quantiteRecue: item.quantite,
          quantiteSaisie: item.quantite,
          uniteSaisie: product.uniteMesure || 'pièce',
          prixUnitaireEstime: item.prixUnitaire,
          prixUnitaireSaisi: item.prixUnitaire,
          mouvementStockId: movement.id,
        });
      }
      const itemCost = Math.max(0, Number(item.totalLigne) || Number(item.quantite) * Number(item.prixUnitaire));
      const landedCost = itemCost + (logisticsByItemId.get(item.id) || 0);
      if (automaticCosting) {
        await createStockValuationLayer(tx, {
          entrepriseId: entrepriseId,
          produitId: product.id,
          mouvementId: movement.id,
          quantity: item.quantite,
          totalCost: landedCost,
          unitCost: Number(item.quantite) > 0 ? landedCost / Number(item.quantite) : Number(item.prixUnitaire),
          productSnapshot: product,
          ensureOpening: false,
        });
      }
      await tx.update(factureAchatItems).set({
        ...(automaticCosting
          ? { coutUnitaireFinal: Number(item.quantite) > 0 ? (landedCost / Number(item.quantite)).toFixed(4) : '0.0000' }
          : {}),
        mouvementStockId: movement.id,
      }).where(and(
        eq(factureAchatItems.id, item.id),
        eq(factureAchatItems.entrepriseId, entrepriseId)
      ));
      await tx.update(produits).set({
        quantite: sql`${produits.quantite} + ${item.quantite}`,
        updatedAt: new Date()
      }).where(and(
        eq(produits.id, product.id),
        eq(produits.entrepriseId, entrepriseId)
      ));
    }
  }

  let accountingEntry = null;
  try {
    if (facture.ecritureComptableId) {
      const [existingEntry] = await tx.select().from(ecritures).where(and(
        eq(ecritures.id, facture.ecritureComptableId),
        eq(ecritures.entrepriseId, entrepriseId),
      )).for('update').limit(1);
      if (!existingEntry) {
        throw Object.assign(new Error('L’écriture comptable liée à cette facture est introuvable.'), { status: 409 });
      }
      const entryLines = await tx.select().from(lignesEcritures).where(and(
        eq(lignesEcritures.ecritureId, existingEntry.id),
        eq(lignesEcritures.entrepriseId, entrepriseId),
      ));
      const debitCentimes = entryLines.reduce((sum, line) => sum + Math.round(Number(line.debit || 0) * 100), 0);
      const creditCentimes = entryLines.reduce((sum, line) => sum + Math.round(Number(line.credit || 0) * 100), 0);
      if (entryLines.length < 2 || debitCentimes !== creditCentimes) {
        throw Object.assign(new Error('L’écriture comptable liée à cette facture est déséquilibrée et ne peut pas être validée.'), { status: 409 });
      }
      if (!existingEntry.valide) {
        const [validatedEntry] = await tx.update(ecritures).set({
          valide: true,
          updatedAt: new Date(),
        }).where(and(
          eq(ecritures.id, existingEntry.id),
          eq(ecritures.entrepriseId, entrepriseId),
        )).returning();
        await logAudit({
          ...auditInfo,
          action: 'UPDATE',
          table: 'ecritures',
          recordId: existingEntry.id,
          ancienneValeur: { ecriture: existingEntry, lignes: entryLines },
          nouvelleValeur: { ecriture: validatedEntry, lignes: entryLines, totalDebit: debitCentimes / 100, totalCredit: creditCentimes / 100 },
          description: `Écriture fournisseur validée avec la facture ${updated.numeroFacture}`,
          executor: tx,
          required: true,
        });
        accountingEntry = validatedEntry;
      } else {
        accountingEntry = existingEntry;
      }
    } else {
      accountingEntry = await createEcritureFactureAchat({
        entrepriseId: entrepriseId,
        numeroFacture: updated.numeroFacture,
        dateFacture: updated.dateFacture,
        fournisseurNom: fournisseur.raisonSociale || fournisseur.nom || 'Fournisseur',
        totalHT: updated.totalHT,
        totalTVA: updated.totalTVA,
        totalTTC: updated.totalTTC,
        montantStockDirect,
        valide: true,
        executor: tx
      });
      if (!accountingEntry) {
        throw Object.assign(new Error('Écriture comptable de la facture fournisseur impossible.'), { status: 409 });
      }
      [updated] = await tx.update(facturesAchat).set({
        ecritureComptableId: accountingEntry.id,
        updatedAt: new Date(),
      }).where(and(
        eq(facturesAchat.id, updated.id),
        eq(facturesAchat.entrepriseId, entrepriseId),
      )).returning();
    }
  } catch (accountingError) {
    console.error('Erreur création de l’écriture de facture fournisseur:', accountingError.message);
    throw accountingError;
  }
  if (!accountingEntry) throw Object.assign(new Error('Écriture comptable de la facture fournisseur impossible.'), { status: 409 });

  await logAudit({
    ...auditInfo,
    action: 'UPDATE',
    table: 'factures_achat',
    recordId: updated.id,
    ancienneValeur: facture,
    nouvelleValeur: { facture: updated, items: factureItems, mouvementsStock: movements, accountingEntry },
    description: `Facture fournisseur validée: ${updated.numeroFacture}`,
    executor: tx,
    required: true
  });
  return {
    status: 200,
    updated,
    accountingEntry,
    isReceiptMatchedInvoice,
    movementsCount: movements.length,
    montantStockDirect,
    fraisLogistiquesAlloues: directLogisticsAllocation.allocations.reduce((sum, amount) => sum + amount, 0),
    fraisLogistiquesNonAlloues: directLogisticsAllocation.unallocated,
    poidsTotalKg: directLogisticsAllocation.totalWeightKg,
  };
}

// PUT /api/achats/factures/:id/valider - Reprise d'une ancienne facture fournisseur
router.put('/factures/:id/valider', async (req, res) => {
  try {
    const { id } = req.params;
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    const result = await db.transaction(async (tx) => validateSupplierInvoice(tx, {
      entrepriseId: req.entrepriseId,
      userId: req.user.id,
      factureId: parseInt(id),
      automaticCosting,
      auditInfo: extractAuditInfo(req),
    }));
    if (result.status !== 200) {
      return res.status(result.status).json({ success: false, message: result.error });
    }
    const updated = result.updated;
    return res.json({
      success: true,
      message: result.isReceiptMatchedInvoice
        ? 'Facture enregistrée; les réceptions déjà enregistrées n’ont pas été ajoutées une seconde fois.'
        : result.movementsCount > 0
          ? 'Facture enregistrée avec succès et stock mis à jour'
          : 'Facture enregistrée et écriture comptable enregistrée.',
      data: { ...updated, ecritureComptableId: result.accountingEntry.id },
      coutRevient: {
        valeurStockCapitalisee: result.montantStockDirect,
        fraisLogistiquesAlloues: result.fraisLogistiquesAlloues,
        fraisLogistiquesNonAlloues: result.fraisLogistiquesNonAlloues,
        poidsTotalKg: result.poidsTotalKg,
        avertissements: result.fraisLogistiquesNonAlloues > 0
          ? ['Frais logistiques non répartis : renseignez le poids par unité de stock des produits concernés.']
          : [],
      }
    });
  } catch (error) {
    console.error('Erreur lors de l’enregistrement de la facture:', error);
    return res.status(error.status || 500).json({
      success: false,
      message: error.status ? error.message : 'Erreur lors de l’enregistrement de la facture',
      error: error.message
    });
  }
});

// =========================================
// PAIEMENTS FOURNISSEURS
// =========================================

// POST /api/achats/factures/:id/paiement - Enregistrer un paiement fournisseur
router.post('/factures/:id/paiement', async (req, res) => {
  try {
    const { id } = req.params;
    const {
      montant,
      modePaiement,
      reference,
      datePaiement,
      compteBancaireId,
      notes,
      appliquerEscompte = false,
    } = req.body;

    // Validation
    if (!montant || parseFloat(montant) <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Le montant est obligatoire et doit être supérieur à 0'
      });
    }

    const montantPaiement = Number(montant);
    const date = datePaiement || new Date().toISOString().split('T')[0];
    if (!Number.isFinite(montantPaiement) || montantPaiement <= 0 || Number.isNaN(new Date(date).getTime())) {
      return res.status(400).json({ success: false, message: 'Le montant et la date du paiement sont invalides.' });
    }

    const result = await db.transaction(async (tx) => {
      const [factureData] = await tx.select().from(facturesAchat).where(and(
        eq(facturesAchat.id, parseInt(id)),
        eq(facturesAchat.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!factureData) throw Object.assign(new Error('Facture non trouvée'), { status: 404 });
      if (factureData.statut === 'brouillon') {
        throw Object.assign(new Error('Validez la facture fournisseur avant d’enregistrer un paiement.'), { status: 400 });
      }
      if (factureData.statut === 'annulee') {
        throw Object.assign(new Error('Facture fournisseur annulée'), { status: 400 });
      }
      const soldeRestant = Number(factureData.soldeRestant);
      let discount = null;
      if (appliquerEscompte) {
        discount = calculateCashDiscount({
          totalHT: factureData.totalHT,
          totalTVA: factureData.totalTVA,
          totalTTC: factureData.totalTTC,
          rate: factureData.escomptePourcentage,
          discountDeadline: factureData.dateLimiteEscompte,
          paymentDate: date,
          hasPriorPayments: Number(factureData.montantPaye || 0) > 0 || Number(factureData.montantEscompte || 0) > 0,
        });
        if (!discount) {
          throw Object.assign(new Error('Cet escompte n’est pas applicable : il faut régler toute la facture avant sa date limite, sans paiement antérieur.'), { status: 400 });
        }
        if (Math.abs(montantPaiement - discount.montantNetTTC) > 0.01) {
          throw Object.assign(new Error(`Pour appliquer l’escompte, le paiement doit être de ${discount.montantNetTTC.toFixed(2)} XOF.`), { status: 400 });
        }
      }
      const discountTTC = discount?.montantTTC || 0;
      if (montantPaiement + discountTTC > soldeRestant + 0.005) {
        throw Object.assign(new Error(`Le montant du paiement (${montantPaiement}) dépasse le solde restant (${soldeRestant})`), { status: 400 });
      }

      const [fournisseurInfo] = await tx.select().from(fournisseurs).where(and(
        eq(fournisseurs.id, factureData.fournisseurId),
        eq(fournisseurs.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!fournisseurInfo) throw Object.assign(new Error('Fournisseur de la facture introuvable.'), { status: 409 });

      let bankAccount = null;
      if (compteBancaireId) {
        [bankAccount] = await tx.select().from(comptesBancaires).where(and(
          eq(comptesBancaires.id, parseInt(compteBancaireId)),
          eq(comptesBancaires.entrepriseId, req.entrepriseId)
        )).for('update').limit(1);
        if (!bankAccount) throw Object.assign(new Error('Compte bancaire introuvable ou non autorisé.'), { status: 400 });
      }

      const [paiement] = await tx.insert(paiementsFournisseurs).values({
        entrepriseId: req.entrepriseId,
        factureId: parseInt(id),
        fournisseurId: factureData.fournisseurId,
        montant: montantPaiement.toFixed(2),
        montantEscompteHT: (discount?.montantHT || 0).toFixed(2),
        montantEscompteTVA: (discount?.montantTVA || 0).toFixed(2),
        montantEscompteTTC: discountTTC.toFixed(2),
        modePaiement: modePaiement || null,
        reference: reference || null,
        datePaiement: date,
        notes: notes || null,
        userId: req.user.id,
      }).returning();

      const nouveauMontantPaye = Number(factureData.montantPaye) + montantPaiement;
      const nouveauMontantEscompte = Number(factureData.montantEscompte || 0) + discountTTC;
      const nouveauSolde = Math.max(0, Number(factureData.totalTTC) - nouveauMontantPaye - nouveauMontantEscompte);
      const [factureUpdated] = await tx.update(facturesAchat).set({
        montantPaye: nouveauMontantPaye.toFixed(2),
        montantEscompte: nouveauMontantEscompte.toFixed(2),
        soldeRestant: nouveauSolde.toFixed(2),
        statut: nouveauSolde <= 0.01 ? 'payee' : 'partiellement_payee',
        updatedAt: new Date()
      }).where(and(
        eq(facturesAchat.id, parseInt(id)),
        eq(facturesAchat.entrepriseId, req.entrepriseId)
      )).returning();

      await tx.update(fournisseurs).set({
        soldeDu: sql`${fournisseurs.soldeDu} - ${montantPaiement + discountTTC}`,
        updatedAt: new Date()
      }).where(and(
        eq(fournisseurs.id, factureData.fournisseurId),
        eq(fournisseurs.entrepriseId, req.entrepriseId)
      ));

      let cashTransaction = null;
      if (bankAccount) {
        [cashTransaction] = await tx.insert(transactionsTresorerie).values({
          entrepriseId: req.entrepriseId,
          compteBancaireId: bankAccount.id,
          type: 'decaissement',
          montant: montantPaiement.toFixed(2),
          dateTransaction: date,
          categorie: 'Achat',
          description: `Paiement facture ${factureData.numeroFacture}`,
          tiersNom: fournisseurInfo.raisonSociale || fournisseurInfo.nom || null,
          numeroPiece: reference || `PAI-F-${paiement.id}`,
          modePaiement: modePaiement || null,
          userId: req.user.id,
        }).returning();
        await tx.update(comptesBancaires).set({
          soldeActuel: sql`${comptesBancaires.soldeActuel} - ${montantPaiement}`,
          updatedAt: new Date()
        }).where(and(
          eq(comptesBancaires.id, bankAccount.id),
          eq(comptesBancaires.entrepriseId, req.entrepriseId)
        ));
      }

      let accountingEntry = null;
      try {
        accountingEntry = await createEcriturePaiementFournisseur({
          entrepriseId: req.entrepriseId,
          reference: reference || `PAI-F-${paiement.id}`,
          datePaiement: date,
          fournisseurNom: fournisseurInfo.raisonSociale || fournisseurInfo.nom || 'Fournisseur',
          montant: montantPaiement,
          escompteHT: discount?.montantHT || 0,
          modePaiement: modePaiement === 'especes' ? 'especes' : 'banque',
          compteBancaireId: bankAccount?.id || null,
          executor: tx
        });
      } catch (comptaError) {
        throw new Error(`Paiement annulé : l’écriture comptable n’a pas pu être créée. ${comptaError.message}`);
      }
      if (!accountingEntry) {
        throw new Error('Paiement annulé : aucune écriture comptable n’a été créée.');
      }

      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'paiements_fournisseurs',
        recordId: paiement.id,
        nouvelleValeur: { paiement, factureAvant: factureData, factureApres: factureUpdated, accountingEntry, cashTransaction },
        description: `Paiement fournisseur enregistré: ${montantPaiement.toFixed(2)} pour ${factureData.numeroFacture}`,
        executor: tx,
        required: true
      });
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'factures_achat',
        recordId: factureUpdated.id,
        ancienneValeur: factureData,
        nouvelleValeur: factureUpdated,
        description: `Solde mis à jour après paiement de ${factureData.numeroFacture}`,
        executor: tx,
        required: true
      });
      return { paiement, factureUpdated };
    });

    return res.json({
      success: true,
      message: 'Paiement enregistré avec succès',
      data: {
        paiement: result.paiement,
        facture: {
          montantPaye: result.factureUpdated.montantPaye,
          soldeRestant: result.factureUpdated.soldeRestant,
          statut: result.factureUpdated.statut
        }
      }
    });
  } catch (error) {
    console.error('Erreur lors de l\'enregistrement du paiement:', error);
    return res.status(error.status || 500).json({
      success: false,
      message: 'Erreur lors de l\'enregistrement du paiement',
      error: error.message
    });
  }
});

// GET /api/achats/echeances - Échéancier des factures fournisseurs
router.get('/echeances', async (req, res) => {
  try {
    const { debutPeriode, finPeriode } = req.query;

    let whereConditions = [
      eq(facturesAchat.entrepriseId, req.entrepriseId),
      sql`${facturesAchat.statut} != 'payee'`,
      sql`${facturesAchat.dateEcheance} IS NOT NULL`
    ];

    if (debutPeriode) {
      whereConditions.push(sql`${facturesAchat.dateEcheance} >= ${debutPeriode}`);
    }

    if (finPeriode) {
      whereConditions.push(sql`${facturesAchat.dateEcheance} <= ${finPeriode}`);
    }

    const results = await db
      .select({
        facture: facturesAchat,
        fournisseur: fournisseurs,
      })
      .from(facturesAchat)
      .leftJoin(fournisseurs, and(eq(facturesAchat.fournisseurId, fournisseurs.id), eq(fournisseurs.entrepriseId, req.entrepriseId)))
      .where(and(...whereConditions))
      .orderBy(facturesAchat.dateEcheance);

    const formattedResults = results.map(r => ({
      ...r.facture,
      fournisseur: r.fournisseur,
      retard: new Date(r.facture.dateEcheance) < new Date() ? true : false
    }));

    return res.json({
      success: true,
      data: formattedResults
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des échéances:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération des échéances',
      error: error.message
    });
  }
});

// =========================================
// COSTING - RAPPROCHEMENT RECEPTIONS/FACTURES
// =========================================

// GET /api/achats/receptions-en-attente - Réceptions en attente de facturation pour un fournisseur
router.get('/receptions-en-attente', async (req, res) => {
  try {
    const fournisseurId = req.query.fournisseurId ? parseInt(req.query.fournisseurId, 10) : null;
    const entrepriseId = parseInt(req.entrepriseId, 10);
    
    // Construire la requête avec sql template literals (sécurisé)
    let query = sql`
      SELECT br.*, f.raison_sociale as fournisseur_nom,
             (SELECT json_agg(lr.*) FROM lignes_reception lr WHERE lr.bon_reception_id = br.id) as lignes
      FROM bons_reception br
      LEFT JOIN fournisseurs f ON br.fournisseur_id = f.id
      WHERE br.entreprise_id = ${entrepriseId} AND br.statut = 'validee' AND br.facture_achat_id IS NULL
    `;
    
    if (fournisseurId && !isNaN(fournisseurId)) {
      query = sql`${query} AND br.fournisseur_id = ${fournisseurId}`;
    }
    
    query = sql`${query} ORDER BY br.date_reception ASC`;
    
    const result = await db.execute(query);
    
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    console.error('Erreur récupération réceptions en attente:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// GET /api/achats/logistique-pending/:receptionId - Coûts logistiques pending pour une réception
router.get('/logistique-pending/:receptionId', async (req, res) => {
  try {
    const receptionId = parseInt(req.params.receptionId);
    
    const result = await db.execute(sql`
      SELECT * FROM logistique_pending 
      WHERE entreprise_id = ${req.entrepriseId} 
        AND bon_reception_id = ${receptionId}
        AND statut = 'pending'
    `);
    
    res.json({ success: true, data: result.rows || [] });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// POST /api/achats/factures-avec-rapprochement - Créer facture avec rapprochement des réceptions
router.post('/factures-avec-rapprochement', async (req, res) => {
  try {
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    const {
      fournisseurId,
      numeroFactureFournisseur,
      dateFacture,
      receptionsIds, // Array des IDs de bons de réception à rapprocher
      lignes, // Lignes avec coûts réels: { produitId, quantite, prixUnitaireReel, description }
      coutsLogistiques, // Coûts logistiques réels: { type, montantReel, description }
      compteEcartId,
      tvaExoneree = false,
      notes
    } = req.body;

    // Validation
    if (!fournisseurId) {
      return res.status(400).json({ success: false, message: 'Le fournisseur est obligatoire' });
    }
    if (!receptionsIds || receptionsIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Au moins une réception à rapprocher est obligatoire' });
    }
    if (!Array.isArray(lignes) || lignes.length === 0) {
      return res.status(400).json({ success: false, message: 'Ajoutez au moins une ligne d’article à la facture.' });
    }
    const varianceAccountId = compteEcartId == null || compteEcartId === '' ? null : Number(compteEcartId);
    if (compteEcartId != null && compteEcartId !== ''
      && (!Number.isSafeInteger(varianceAccountId) || varianceAccountId <= 0)) {
      return res.status(400).json({ success: false, message: 'Choisissez un compte comptable pour les écarts de prix.' });
    }
    const ligneInvalide = lignes.some((ligne) => {
      const quantite = Number(ligne.quantite);
      const prix = Number(ligne.prixUnitaireReel);
      return !Number.isFinite(quantite) || quantite <= 0 || !Number.isFinite(prix) || prix < 0;
    });
    if (ligneInvalide) {
      return res.status(400).json({ success: false, message: 'Chaque ligne doit avoir une quantité positive et un prix valide.' });
    }
    const coutsInvalides = (coutsLogistiques || []).some((cout) => {
      const montant = Number(cout.montantReel);
      return !Number.isFinite(montant) || montant < 0;
    });
    if (coutsInvalides) {
      return res.status(400).json({ success: false, message: 'Chaque frais logistique doit être un montant positif ou nul.' });
    }

    // Vérifier que le fournisseur existe
    const fournisseurResult = await db.execute(sql`
      SELECT * FROM fournisseurs WHERE id = ${parseInt(fournisseurId)} AND entreprise_id = ${req.entrepriseId}
    `);
    if (!fournisseurResult.rows?.length) {
      return res.status(404).json({ success: false, message: 'Fournisseur non trouvé' });
    }
    const fournisseur = fournisseurResult.rows[0];
    if (varianceAccountId) {
      const [varianceAccount] = await db.select()
        .from(comptesComptables)
        .where(and(
          eq(comptesComptables.id, varianceAccountId),
          eq(comptesComptables.entrepriseId, req.entrepriseId),
          eq(comptesComptables.actif, true),
        ))
        .limit(1);
      if (!varianceAccount || !isPriceVarianceAccount(varianceAccount)) {
        return res.status(400).json({
          success: false,
          message: 'Le compte d’écart doit être un compte actif de charge ou de produit de cette entreprise.',
        });
      }
    }

    // Vérifier que les réceptions existent et appartiennent au fournisseur
    for (const recId of receptionsIds) {
      const recResult = await db.execute(sql`
        SELECT * FROM bons_reception 
        WHERE id = ${parseInt(recId)} 
          AND entreprise_id = ${req.entrepriseId}
          AND fournisseur_id = ${parseInt(fournisseurId)}
          AND statut = 'validee'
          AND facture_achat_id IS NULL
      `);
      if (!recResult.rows?.length) {
        return res.status(400).json({ success: false, message: `Réception ${recId} invalide ou déjà facturée` });
      }
    }

    const productIds = [...new Set(lignes
      .map((ligne) => parseInt(ligne.produitId, 10))
      .filter((id) => Number.isSafeInteger(id) && id > 0))];
    const weightProducts = productIds.length
      ? await db.select({
        id: produits.id,
        nom: produits.nom,
        uniteMesure: produits.uniteMesure,
        poidsParUnite: produits.poidsParUnite,
        unitePoids: produits.unitePoids,
      }).from(produits).where(and(
        eq(produits.entrepriseId, req.entrepriseId),
        inArray(produits.id, productIds)
      ))
      : [];
    if (weightProducts.length !== productIds.length ||
        lignes.some((ligne) => ligne.produitId && !Number.isSafeInteger(parseInt(ligne.produitId, 10)))) {
      return res.status(400).json({ success: false, message: 'Un ou plusieurs produits de la facture sont introuvables dans cette entreprise.' });
    }
    const weightsByProductId = new Map(weightProducts.map((product) => [product.id, product]));
    let totalArticlesHT = 0;
    const lignesProcessed = [];
    for (const ligne of lignes) {
      const quantityInput = Number(ligne.quantite);
      const unitPriceInput = Number(ligne.prixUnitaireReel);
      const productId = parseInt(ligne.produitId, 10);
      const product = Number.isSafeInteger(productId) ? weightsByProductId.get(productId) : null;
      const inputUnit = String(ligne.uniteSaisie || product?.uniteMesure || 'unité');
      let quantityInStockUnit = quantityInput;
      let priceInStockUnit = unitPriceInput;
      if (product) {
        try {
          quantityInStockUnit = convertQuantityToBase(quantityInput, inputUnit, product.uniteMesure || 'pièce');
          priceInStockUnit = convertUnitPriceToBase(unitPriceInput, inputUnit, product.uniteMesure || 'pièce');
        } catch (error) {
          return res.status(400).json({ success: false, message: error.message, produitId: productId });
        }
      }
      const total = quantityInput * unitPriceInput;
      totalArticlesHT += total;
      lignesProcessed.push({
        ...ligne,
        produitId: product ? productId : null,
        quantite: quantityInStockUnit,
        quantiteSaisie: quantityInput,
        uniteSaisie: inputUnit,
        prixUnitaireReel: priceInStockUnit,
        prixUnitaireSaisi: unitPriceInput,
        totalLigne: total,
      });
    }

    // Générer numéro de facture
    const numeroFacture = await genererNumeroFactureAchat(req.entrepriseId);

    // Calculer totaux coûts logistiques
    let totalLogistique = 0;
    const coutsProcessed = (coutsLogistiques || []).map(c => {
      const montant = parseFloat(c.montantReel);
      totalLogistique += montant;
      return { ...c, montant };
    });

    const totalHT = totalArticlesHT + totalLogistique;
    const [company] = await db.select({ tauxTva: entreprises.tauxTva })
      .from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId))
      .limit(1);
    const tauxTva = Number(company?.tauxTva ?? 18);
    if (!Number.isFinite(tauxTva) || tauxTva < 0 || tauxTva > 100) {
      return res.status(400).json({ success: false, message: 'Le taux de TVA configuré pour l’entreprise est invalide.' });
    }
    const totalTVA = tvaExoneree === true
      ? 0
      : Math.round((totalHT * tauxTva / 100) * 100) / 100;
    const totalTTC = Math.round((totalHT + totalTVA) * 100) / 100;
    if (!varianceAccountId) {
      const receiptIds = receptionsIds.map((id) => Number.parseInt(id, 10));
      const [pendingStock, pendingLogistics] = await Promise.all([
        db.select({ total: sum(stockPending.valeurEstimee) }).from(stockPending).where(and(
          eq(stockPending.entrepriseId, Number(req.entrepriseId)),
          inArray(stockPending.bonReceptionId, receiptIds),
          eq(stockPending.statut, 'pending'),
        )),
        db.select({ total: sum(logistiquePending.montantEstime) }).from(logistiquePending).where(and(
          eq(logistiquePending.entrepriseId, Number(req.entrepriseId)),
          inArray(logistiquePending.bonReceptionId, receiptIds),
          eq(logistiquePending.statut, 'pending'),
        )),
      ]);
      const estimatedHT = Number(pendingStock[0]?.total || 0) + Number(pendingLogistics[0]?.total || 0);
      const variance = Math.round((totalHT - estimatedHT) * 100) / 100;
      if (Math.abs(variance) >= 0.01) {
        return res.status(400).json({
          success: false,
          message: 'Un écart de prix existe. Choisissez un compte de charge ou de produit avant de créer la facture.',
        });
      }
    }
    const lignesArticles = lignesProcessed.filter((ligne) => Number.isSafeInteger(parseInt(ligne.produitId, 10)) && parseInt(ligne.produitId, 10) > 0);
    const lignesPourRepartition = lignesArticles.map((ligne) => ({
      ...ligne,
      poidsParUnite: weightsByProductId.get(parseInt(ligne.produitId, 10))?.poidsParUnite,
      unitePoids: weightsByProductId.get(parseInt(ligne.produitId, 10))?.unitePoids,
      uniteMesure: weightsByProductId.get(parseInt(ligne.produitId, 10))?.uniteMesure,
    }));
    const repartitionLogistique = automaticCosting
      ? allocateLogisticsByWeight(lignesPourRepartition, totalLogistique)
      : {
        allocations: lignesPourRepartition.map(() => 0),
        unallocated: totalLogistique,
        totalWeightKg: 0,
        missingWeightIndexes: [],
      };
    const produitsSansPoids = repartitionLogistique.missingWeightIndexes
      .map((index) => weightsByProductId.get(parseInt(lignesArticles[index]?.produitId, 10))?.nom)
      .filter(Boolean);
    const invoiceCostsByProduct = new Map();
    for (const [index, ligne] of lignesArticles.entries()) {
      const produitId = parseInt(ligne.produitId, 10);
      const current = invoiceCostsByProduct.get(produitId) || { quantity: 0, totalCost: 0 };
      current.quantity += Number(ligne.quantite);
      current.totalCost += Number(ligne.totalLigne) + Number(repartitionLogistique.allocations[index] || 0);
      invoiceCostsByProduct.set(produitId, current);
    }

    // Enregistrement atomique (17 déc. 2026) : facture, lignes, liens
    // réceptions, valorisation et écriture dans UNE transaction. Si la
    // comptabilisation échoue, rien n'est conservé et les réceptions
    // restent en attente de facturation.
    let newFacture;
    let coutRevient;
    let ecritureComptableId;
    const rapprochement = await db.transaction(async (tx) => {
      // Créer la facture
      const effectiveDateFacture = dateFacture || new Date().toISOString().split('T')[0];
      const dateEcheanceCalculee = addDaysToIsoDate(effectiveDateFacture, fournisseur.delai_paiement ?? 30);
      const factureResult = await tx.execute(sql`
        INSERT INTO factures_achat (entreprise_id, numero_facture, numero_facture_fournisseur, fournisseur_id, statut, date_facture, date_echeance, total_ht, total_tva, total_ttc, montant_paye, solde_restant, notes, user_id)
        VALUES (${req.entrepriseId}, ${numeroFacture}, ${numeroFactureFournisseur || null}, ${parseInt(fournisseurId)}, 'validee', ${effectiveDateFacture}, ${dateEcheanceCalculee}, ${totalHT.toFixed(2)}, ${totalTVA.toFixed(2)}, ${totalTTC.toFixed(2)}, '0', ${totalTTC.toFixed(2)}, ${notes || null}, ${req.user?.id || null})
        RETURNING *
      `);
      newFacture = factureResult.rows[0];

      // Créer les lignes de facture
      for (const ligne of lignesProcessed) {
        await tx.execute(sql`
          INSERT INTO facture_achat_items (
            entreprise_id, facture_id, produit_id, description, quantite,
            quantite_saisie, unite_saisie, prix_unitaire, prix_unitaire_saisi, total_ligne
          )
          VALUES (
            ${req.entrepriseId}, ${newFacture.id}, ${ligne.produitId ? parseInt(ligne.produitId) : null},
            ${ligne.description}, ${ligne.quantite}, ${ligne.quantiteSaisie}, ${ligne.uniteSaisie},
            ${ligne.prixUnitaireReel}, ${ligne.prixUnitaireSaisi}, ${ligne.totalLigne.toFixed(2)}
          )
        `);
      }

      // Créer les lignes de coûts logistiques dans la facture
      for (const cout of coutsProcessed) {
        await tx.execute(sql`
          INSERT INTO facture_achat_items (entreprise_id, facture_id, produit_id, description, quantite, prix_unitaire, total_ligne)
          VALUES (${req.entrepriseId}, ${newFacture.id}, ${null}, ${`Frais ${cout.type}: ${cout.description || ''}`}, ${1}, ${cout.montant.toFixed(2)}, ${cout.montant.toFixed(2)})
        `);
      }

      // Lier les réceptions à la facture et mettre à jour les stock_pending
      for (const recId of receptionsIds) {
        // Mettre à jour le bon de réception
        await tx.execute(sql`
          UPDATE bons_reception
          SET facture_achat_id = ${newFacture.id}, updated_at = NOW()
          WHERE id = ${parseInt(recId)} AND entreprise_id = ${req.entrepriseId}
        `);

        // Mettre à jour les stock_pending -> invoiced
        await tx.execute(sql`
          UPDATE stock_pending 
          SET statut = 'invoiced', facture_achat_id = ${newFacture.id}, date_facturation = NOW(), updated_at = NOW()
          WHERE entreprise_id = ${req.entrepriseId}
            AND bon_reception_id = ${parseInt(recId)}
            AND statut = 'pending'
        `);

        // Mettre à jour les logistique_pending -> invoiced
        await tx.execute(sql`
          UPDATE logistique_pending 
          SET statut = 'invoiced', facture_achat_id = ${newFacture.id}, date_facturation = NOW(), updated_at = NOW()
          WHERE entreprise_id = ${req.entrepriseId}
            AND bon_reception_id = ${parseInt(recId)}
            AND statut = 'pending'
        `);
      }

      // Mettre à jour les coûts réels dans stock_pending (prix réel vs estimé)
      for (const ligne of lignesProcessed) {
        if (ligne.produitId) {
          await tx.execute(sql`
            UPDATE stock_pending 
            SET prix_reel = ${ligne.prixUnitaireReel}, ecart_prix = ${ligne.prixUnitaireReel} - prix_estime
            WHERE entreprise_id = ${req.entrepriseId}
              AND facture_achat_id = ${newFacture.id}
              AND produit_id = ${parseInt(ligne.produitId)}
          `);
        }
      }

      // Mettre à jour les coûts réels dans logistique_pending
      for (const cout of coutsProcessed) {
        await tx.execute(sql`
          UPDATE logistique_pending 
          SET montant_reel = ${cout.montant.toFixed(2)}, ecart_montant = ${cout.montant} - montant_estime
          WHERE entreprise_id = ${req.entrepriseId}
            AND facture_achat_id = ${newFacture.id}
            AND type = ${cout.type}
        `);
      }

      // *** INTÉGRATION COMPTABLE AUTOMATIQUE ***
      // Calculer le montant pending (estimé à la réception) pour régulariser le compte 408
      const pendingResult = await tx.execute(sql`
        SELECT 
          COALESCE(SUM(sp.valeur_estimee), 0) as total_stock_pending,
          COALESCE(SUM(lp.montant_estime), 0) as total_logistique_pending
        FROM (
          SELECT COALESCE(SUM(valeur_estimee), 0) as valeur_estimee 
          FROM stock_pending WHERE facture_achat_id = ${newFacture.id}
        ) sp,
        (
          SELECT COALESCE(SUM(montant_estime), 0) as montant_estime 
          FROM logistique_pending WHERE facture_achat_id = ${newFacture.id}
        ) lp
      `);
    
      const totalPending = parseFloat(pendingResult.rows?.[0]?.total_stock_pending || 0) + parseFloat(pendingResult.rows?.[0]?.total_logistique_pending || 0);
      const ecartPrix = totalHT - totalPending;

      coutRevient = {
        ajustementStock: 0,
        produitsRevalorises: [],
        avertissements: [],
      };
          const pendingRowsResult = await tx.execute(sql`
            SELECT sp.produit_id, sp.quantite_pending, lr.mouvement_stock_id
            FROM stock_pending sp
            JOIN lignes_reception lr
              ON lr.id = sp.ligne_reception_id
             AND lr.entreprise_id = sp.entreprise_id
            WHERE sp.entreprise_id = ${req.entrepriseId}
              AND sp.facture_achat_id = ${newFacture.id}
            ORDER BY sp.id
          `);
          const valuation = await applySupplierInvoiceCostsToRemainingLayers(tx, {
            entrepriseId: req.entrepriseId,
            receiptRows: pendingRowsResult.rows || [],
            invoiceCostsByProduct,
          });
          const variance = splitCostVariance(ecartPrix, valuation.ajustementStock);
          const ecriture = await createEcritureFactureAchat({
            entrepriseId: req.entrepriseId,
            numeroFacture,
            dateFacture: dateFacture || new Date().toISOString().split('T')[0],
            fournisseurNom: fournisseur.raison_sociale || fournisseur.nom,
            totalHT,
            totalTVA,
            totalTTC,
            montantPending: totalPending,
            ecartPrix: variance.expenseVariance,
            montantValorisationStock: variance.inventoryAdjustment,
            compteEcartId: varianceAccountId,
            executor: tx,
          });

          if (!ecriture) {
            throw new Error('L’écriture comptable n’a pas pu être enregistrée; le rapprochement est annulé.');
          }
          if (ecriture) {
            const [updatedInvoice] = await tx.update(facturesAchat).set({
              ecritureComptableId: ecriture.id,
              statut: 'validee',
              updatedAt: new Date(),
            }).where(and(
              eq(facturesAchat.id, newFacture.id),
              eq(facturesAchat.entrepriseId, req.entrepriseId),
            )).returning();
            if (!updatedInvoice) {
              throw new Error('La facture rapprochée n’a pas pu être finalisée.');
            }
            const [updatedSupplier] = await tx.update(fournisseurs).set({
              soldeDu: sql`COALESCE(${fournisseurs.soldeDu}, 0) + ${Number(totalTTC).toFixed(2)}`,
              updatedAt: new Date(),
            }).where(and(
              eq(fournisseurs.id, parseInt(fournisseurId, 10)),
              eq(fournisseurs.entrepriseId, req.entrepriseId),
            )).returning({ id: fournisseurs.id });
            if (!updatedSupplier) {
              throw new Error('Le solde du fournisseur n’a pas pu être mis à jour.');
            }
            await logAudit({
              ...extractAuditInfo(req),
              action: 'UPDATE',
              table: 'factures_achat',
              recordId: updatedInvoice.id,
              ancienneValeur: { statut: 'validee', ecritureComptableId: null },
              nouvelleValeur: {
                statut: updatedInvoice.statut,
                ecritureComptableId: updatedInvoice.ecritureComptableId,
              },
              description: `Facture fournisseur comptabilisée au rapprochement: ${numeroFacture}`,
              executor: tx,
              required: true,
            });
          }
          for (const layer of valuation.couchesRevalorisees) {
            await logAudit({
              ...extractAuditInfo(req),
              action: 'UPDATE',
              table: 'valorisations_stock',
              recordId: layer.layerId,
              ancienneValeur: {
                produitId: layer.produitId,
                mouvementId: layer.mouvementId,
                quantiteRestante: layer.quantiteRestante,
                coutTotal: layer.ancienCoutTotal,
              },
              nouvelleValeur: {
                produitId: layer.produitId,
                mouvementId: layer.mouvementId,
                quantiteRestante: layer.quantiteRestante,
                coutTotal: layer.nouveauCoutTotal,
                factureFournisseurId: newFacture.id,
              },
              description: `Correction du coût unitaire du stock restant pour la facture ${numeroFacture}`,
              executor: tx,
              required: true,
            });
          }
          coutRevient = valuation;
          ecritureComptableId = ecriture.id;
      return { newFacture, coutRevient, ecritureComptableId };
    });
    newFacture = rapprochement.newFacture;
    coutRevient = rapprochement.coutRevient;
    ecritureComptableId = rapprochement.ecritureComptableId;

    res.status(201).json({
      success: true,
      message: 'Facture rapprochée et comptabilisée',
      data: {
        ...newFacture,
        statut: 'validee',
        ecritureComptableId,
        totalArticles: totalArticlesHT,
        totalLogistique,
        receptionsRapprochees: receptionsIds.length,
        coutRevient: {
          ...coutRevient,
          fraisLogistiquesAlloues: totalLogistique - repartitionLogistique.unallocated,
          fraisLogistiquesNonAlloues: repartitionLogistique.unallocated,
          poidsTotalKg: repartitionLogistique.totalWeightKg,
          avertissements: [
            ...coutRevient.avertissements,
            ...(repartitionLogistique.unallocated > 0
              ? [`${repartitionLogistique.unallocated.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF de frais restent non répartis : renseignez le poids par unité de stock${produitsSansPoids.length ? ` pour ${[...new Set(produitsSansPoids)].join(', ')}` : ''}.`]
              : []),
          ],
        }
      }
    });
  } catch (error) {
    console.error('Erreur création facture avec rapprochement:', error);
    const databaseError = error?.cause || error;
    if (databaseError?.code === '23505' && databaseError?.constraint === 'factures_achat_numero_facture_unique') {
      return res.status(409).json({
        success: false,
        message: 'Le numéro interne de facture existe déjà. Réessayez : la séquence suivante sera utilisée.',
      });
    }
    res.status(error.status || 500).json({
      success: false,
      message: error.message || 'La facture rapprochée n’a pas pu être enregistrée. Vérifiez les données et réessayez.',
    });
  }
});

router.post('/factures/:id/reprendre-comptabilisation', async (req, res) => {
  const factureId = Number(req.params.id);
  const compteEcartId = req.body?.compteEcartId == null || req.body.compteEcartId === ''
    ? null
    : Number(req.body.compteEcartId);
  if (!Number.isSafeInteger(factureId) || factureId <= 0 ||
      (compteEcartId !== null && (!Number.isSafeInteger(compteEcartId) || compteEcartId <= 0))) {
    return res.status(400).json({ success: false, message: 'La facture ou le compte d’écart indiqué est invalide.' });
  }

  try {
    if (compteEcartId) {
      const [account] = await db.select().from(comptesComptables).where(and(
        eq(comptesComptables.id, compteEcartId),
        eq(comptesComptables.entrepriseId, req.entrepriseId),
        eq(comptesComptables.actif, true),
      )).limit(1);
      if (!account || !isPriceVarianceAccount(account)) {
        return res.status(400).json({
          success: false,
          message: 'Le compte d’écart doit être un compte actif de charge ou de produit de cette entreprise.',
        });
      }
    }

    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    const result = await db.transaction(async (tx) => {
      const [invoice] = await tx.select().from(facturesAchat).where(and(
        eq(facturesAchat.id, factureId),
        eq(facturesAchat.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      if (!invoice) {
        const error = new Error('Facture fournisseur introuvable.');
        error.statusCode = 404;
        throw error;
      }
      if (invoice.statut !== 'brouillon' || invoice.ecritureComptableId) {
        const error = new Error('Cette facture n’est pas en attente de comptabilisation.');
        error.statusCode = 409;
        throw error;
      }

      const items = await tx.select().from(factureAchatItems).where(and(
        eq(factureAchatItems.factureId, invoice.id),
        eq(factureAchatItems.entrepriseId, req.entrepriseId),
      ));
      const productItems = items.filter((item) => item.produitId != null);
      const logisticsTotal = items
        .filter((item) => item.produitId == null)
        .reduce((total, item) => total + Number(item.totalLigne || 0), 0);
      const productIds = [...new Set(productItems.map((item) => Number(item.produitId)))];
      if (productIds.length === 0) {
        const error = new Error('Cette facture ne contient pas de réception de stock à reprendre.');
        error.statusCode = 409;
        throw error;
      }

      const weightProducts = await tx.select({
        id: produits.id,
        nom: produits.nom,
        uniteMesure: produits.uniteMesure,
        poidsParUnite: produits.poidsParUnite,
        unitePoids: produits.unitePoids,
      }).from(produits).where(and(
        eq(produits.entrepriseId, req.entrepriseId),
        inArray(produits.id, productIds),
      ));
      const productById = new Map(weightProducts.map((product) => [Number(product.id), product]));
      const allocationLines = productItems.map((item) => {
        const product = productById.get(Number(item.produitId));
        return {
          quantite: item.quantite,
          poidsParUnite: product?.poidsParUnite,
          unitePoids: product?.unitePoids,
          uniteMesure: product?.uniteMesure,
        };
      });
      const logisticsAllocation = automaticCosting
        ? allocateLogisticsByWeight(allocationLines, logisticsTotal)
        : { allocations: allocationLines.map(() => 0), unallocated: logisticsTotal, totalWeightKg: 0 };
      const invoiceCostsByProduct = new Map();
      for (const [index, item] of productItems.entries()) {
        const productId = Number(item.produitId);
        const current = invoiceCostsByProduct.get(productId) || { quantity: 0, totalCost: 0 };
        current.quantity += Number(item.quantite || 0);
        current.totalCost += Number(item.totalLigne || 0) + Number(logisticsAllocation.allocations[index] || 0);
        invoiceCostsByProduct.set(productId, current);
      }

      const pendingResult = await tx.execute(sql`
        SELECT
          COALESCE((SELECT SUM(valeur_estimee) FROM stock_pending
            WHERE entreprise_id = ${req.entrepriseId} AND facture_achat_id = ${invoice.id}), 0) AS total_stock_pending,
          COALESCE((SELECT SUM(montant_estime) FROM logistique_pending
            WHERE entreprise_id = ${req.entrepriseId} AND facture_achat_id = ${invoice.id}), 0) AS total_logistique_pending
      `);
      const totalPending = Number(pendingResult.rows?.[0]?.total_stock_pending || 0)
        + Number(pendingResult.rows?.[0]?.total_logistique_pending || 0);
      if (totalPending <= 0) {
        const error = new Error('Aucune réception en attente n’est liée à cette facture.');
        error.statusCode = 409;
        throw error;
      }

      const pendingRowsResult = await tx.execute(sql`
        SELECT sp.produit_id, sp.quantite_pending, lr.mouvement_stock_id
        FROM stock_pending sp
        JOIN lignes_reception lr
          ON lr.id = sp.ligne_reception_id
         AND lr.entreprise_id = sp.entreprise_id
        WHERE sp.entreprise_id = ${req.entrepriseId}
          AND sp.facture_achat_id = ${invoice.id}
        ORDER BY sp.id
      `);
      const valuation = await applySupplierInvoiceCostsToRemainingLayers(tx, {
        entrepriseId: req.entrepriseId,
        receiptRows: pendingRowsResult.rows || [],
        invoiceCostsByProduct,
      });
      const variance = splitCostVariance(
        Number(invoice.totalHT || 0) - totalPending,
        valuation.ajustementStock,
      );
      const supplierResult = await tx.execute(sql`
        SELECT raison_sociale AS nom
        FROM fournisseurs
        WHERE id = ${invoice.fournisseurId}
          AND entreprise_id = ${req.entrepriseId}
      `);
      const ecriture = await createEcritureFactureAchat({
        entrepriseId: req.entrepriseId,
        numeroFacture: invoice.numeroFacture,
        dateFacture: invoice.dateFacture,
        fournisseurNom: supplierResult.rows?.[0]?.nom || 'Fournisseur',
        totalHT: Number(invoice.totalHT || 0),
        totalTVA: Number(invoice.totalTVA || 0),
        totalTTC: Number(invoice.totalTTC || 0),
        montantPending: totalPending,
        ecartPrix: variance.expenseVariance,
        montantValorisationStock: variance.inventoryAdjustment,
        compteEcartId,
        executor: tx,
      });
      if (!ecriture) {
        throw new Error('L’écriture comptable n’a pas pu être créée. Vérifiez les comptes configurés.');
      }

      const [updatedInvoice] = await tx.update(facturesAchat).set({
        ecritureComptableId: ecriture.id,
        statut: 'validee',
        updatedAt: new Date(),
      }).where(and(
        eq(facturesAchat.id, invoice.id),
        eq(facturesAchat.entrepriseId, req.entrepriseId),
      )).returning();
      if (!updatedInvoice) {
        throw new Error('La facture fournisseur n’a pas pu être finalisée après la reprise.');
      }
      const [updatedSupplier] = await tx.update(fournisseurs).set({
        soldeDu: sql`COALESCE(${fournisseurs.soldeDu}, 0) + ${Number(invoice.totalTTC || 0).toFixed(2)}`,
        updatedAt: new Date(),
      }).where(and(
        eq(fournisseurs.id, invoice.fournisseurId),
        eq(fournisseurs.entrepriseId, req.entrepriseId),
      )).returning({ id: fournisseurs.id });
      if (!updatedSupplier) {
        throw new Error('Le solde du fournisseur n’a pas pu être mis à jour après la reprise.');
      }
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'factures_achat',
        recordId: invoice.id,
        ancienneValeur: {
          statut: invoice.statut,
          ecritureComptableId: invoice.ecritureComptableId,
        },
        nouvelleValeur: {
          statut: 'validee',
          ecritureComptableId: ecriture.id,
        },
        description: `Facture fournisseur comptabilisée après reprise: ${invoice.numeroFacture}`,
        executor: tx,
        required: true,
      });
      for (const layer of valuation.couchesRevalorisees) {
        await logAudit({
          ...extractAuditInfo(req),
          action: 'UPDATE',
          table: 'valorisations_stock',
          recordId: layer.layerId,
          ancienneValeur: {
            produitId: layer.produitId,
            mouvementId: layer.mouvementId,
            quantiteRestante: layer.quantiteRestante,
            coutTotal: layer.ancienCoutTotal,
          },
          nouvelleValeur: {
            produitId: layer.produitId,
            mouvementId: layer.mouvementId,
            quantiteRestante: layer.quantiteRestante,
            coutTotal: layer.nouveauCoutTotal,
            factureFournisseurId: invoice.id,
          },
          description: `Reprise de la correction du coût unitaire pour la facture ${invoice.numeroFacture}`,
          executor: tx,
          required: true,
        });
      }
      return { ecritureId: ecriture.id, valuation, logisticsAllocation };
    });

    return res.json({
      success: true,
      message: 'La facture est comptabilisée et sa correction de valorisation est reprise.',
      data: {
        ecritureComptableId: result.ecritureId,
        statut: 'validee',
        coutRevient: result.valuation,
        avertissements: result.logisticsAllocation.unallocated > 0
          ? ['Certains frais logistiques restent non répartis : vérifiez le poids par unité des produits.']
          : [],
      },
    });
  } catch (error) {
    console.error('Erreur reprise de la comptabilisation fournisseur:', {
      message: error.message,
      cause: error.cause?.message,
      code: error.code,
    });
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.statusCode
        ? error.message
        : 'La comptabilisation n’a pas pu être reprise. Vérifiez la configuration comptable ou contactez l’administrateur.',
    });
  }
});

// Helper: Sanitize date (remove query string artifacts)
function sanitizeDate(dateStr) {
  if (!dateStr) return null;
  const cleaned = dateStr.split('?')[0].trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return null;
  return cleaned;
}

// GET /api/achats/ecarts-costing - Rapport des écarts de costing
router.get('/ecarts-costing', async (req, res) => {
  try {
    const dateDebut = sanitizeDate(req.query.dateDebut);
    const dateFin = sanitizeDate(req.query.dateFin);
    const fournisseurId = req.query.fournisseurId ? parseInt(req.query.fournisseurId, 10) : null;
    const entrepriseId = parseInt(req.entrepriseId, 10);
    
    // Stock écarts - requête sécurisée avec sql template literals
    let stockQuery = sql`
      SELECT sp.*, p.nom as produit_nom, p.reference as produit_reference, f.raison_sociale as fournisseur_nom
      FROM stock_pending sp
      LEFT JOIN produits p ON sp.produit_id = p.id
      LEFT JOIN fournisseurs f ON sp.fournisseur_id = f.id
      WHERE sp.entreprise_id = ${entrepriseId} 
        AND sp.statut = 'invoiced' 
        AND sp.ecart_prix IS NOT NULL 
        AND sp.ecart_prix != 0
    `;
    
    if (fournisseurId && !isNaN(fournisseurId)) {
      stockQuery = sql`${stockQuery} AND sp.fournisseur_id = ${fournisseurId}`;
    }
    if (dateDebut) {
      stockQuery = sql`${stockQuery} AND sp.date_facturation >= ${dateDebut}`;
    }
    if (dateFin) {
      stockQuery = sql`${stockQuery} AND sp.date_facturation <= ${dateFin}`;
    }
    
    stockQuery = sql`${stockQuery} ORDER BY ABS(sp.ecart_prix) DESC`;

    const stockEcarts = await db.execute(stockQuery);

    // Logistique écarts - requête sécurisée avec sql template literals
    let logQuery = sql`
      SELECT lp.*, f.raison_sociale as fournisseur_nom
      FROM logistique_pending lp
      LEFT JOIN fournisseurs f ON lp.fournisseur_id = f.id
      WHERE lp.entreprise_id = ${entrepriseId} 
        AND lp.statut = 'invoiced' 
        AND lp.ecart_montant IS NOT NULL 
        AND lp.ecart_montant != 0
    `;
    
    if (fournisseurId && !isNaN(fournisseurId)) {
      logQuery = sql`${logQuery} AND lp.fournisseur_id = ${fournisseurId}`;
    }
    if (dateDebut) {
      logQuery = sql`${logQuery} AND lp.date_facturation >= ${dateDebut}`;
    }
    if (dateFin) {
      logQuery = sql`${logQuery} AND lp.date_facturation <= ${dateFin}`;
    }
    
    logQuery = sql`${logQuery} ORDER BY ABS(lp.ecart_montant) DESC`;

    const logEcarts = await db.execute(logQuery);

    const totalEcartStock = (stockEcarts.rows || []).reduce((sum, r) => sum + parseFloat(r.ecart_prix || 0), 0);
    const totalEcartLogistique = (logEcarts.rows || []).reduce((sum, r) => sum + parseFloat(r.ecart_montant || 0), 0);

    res.json({
      success: true,
      data: {
        ecartsStock: stockEcarts.rows || [],
        ecartsLogistique: logEcarts.rows || [],
        totaux: {
          ecartStock: totalEcartStock,
          ecartLogistique: totalEcartLogistique,
          ecartTotal: totalEcartStock + totalEcartLogistique
        }
      }
    });
  } catch (error) {
    console.error('Erreur rapport écarts costing:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Avoir fournisseur sans retour physique (erreur de prix/quantité, remise,
// annulation…) : l'ancienne route /avoir-qualite reste acceptée en alias.
router.post(['/factures/:id/avoir-sans-retour', '/factures/:id/avoir-qualite'], async (req, res) => {
  try {
    const factureId = Number(req.params.id);
    const requestedLines = Array.isArray(req.body.items) ? req.body.items : [];
    const motif = String(req.body.motif || 'Autre').trim() || 'Autre';
    const dateAvoir = String(req.body.dateAvoir || new Date().toISOString().slice(0, 10)).slice(0, 10);
    if (!Number.isSafeInteger(factureId) || factureId <= 0 || requestedLines.length === 0) {
      return res.status(400).json({ success: false, message: 'Facture et lignes d’avoir sont obligatoires.' });
    }
    const ids = requestedLines.map(line => Number(line.factureAchatItemId));
    if (ids.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length ||
        requestedLines.some(line => !Number.isFinite(Number(line.montantHT)) || Number(line.montantHT) <= 0)) {
      return res.status(400).json({ success: false, message: 'Chaque ligne doit avoir un identifiant et un montant HT positif; une ligne ne peut apparaître qu’une fois.' });
    }
    const result = await db.transaction(async tx => {
      const [invoice] = await tx.select().from(facturesAchat).where(and(
        eq(facturesAchat.id, factureId),
        eq(facturesAchat.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!invoice || String(invoice.statut).toLowerCase() === 'annulee') {
        throw Object.assign(new Error('Facture fournisseur validée introuvable.'), { status: 404 });
      }
      const invoiceLines = await tx.select().from(factureAchatItems).where(and(
        eq(factureAchatItems.factureId, invoice.id),
        eq(factureAchatItems.entrepriseId, req.entrepriseId),
        inArray(factureAchatItems.id, ids)
      )).for('update');
      const lineById = new Map(invoiceLines.map(line => [Number(line.id), line]));
      if (invoiceLines.length !== ids.length) {
        throw Object.assign(new Error('Une ligne ne fait pas partie de cette facture fournisseur.'), { status: 400 });
      }
      const priorResult = await tx.execute(sql`
        SELECT ni.facture_achat_item_id, COALESCE(SUM(ni.total_ht), 0)::numeric AS total_credite
        FROM notes_credit_items ni
        JOIN notes_credit n ON n.id = ni.note_credit_id AND n.entreprise_id = ni.entreprise_id
        WHERE ni.entreprise_id = ${req.entrepriseId}
          AND ni.facture_achat_item_id = ANY(${ids}::integer[])
          AND n.statut = 'validee'
        GROUP BY ni.facture_achat_item_id
      `);
      const priorByLine = new Map((priorResult.rows || []).map(row => [Number(row.facture_achat_item_id), Number(row.total_credite || 0)]));
      const computedLines = [];
      for (const request of requestedLines) {
        const original = lineById.get(Number(request.factureAchatItemId));
        const creditHT = Number(request.montantHT);
        const creditedBefore = priorByLine.get(Number(original.id)) || 0;
        if (creditedBefore + creditHT > Number(original.totalLigne || 0) + 0.01) {
          throw Object.assign(new Error(`L’ajustement dépasse le montant HT encore disponible sur « ${original.description} ».`), { status: 409 });
        }
        let product = null;
        let layer = null;
        if (original.produitId && original.mouvementStockId) {
          [product] = await tx.select().from(produits).where(and(
            eq(produits.id, original.produitId),
            eq(produits.entrepriseId, req.entrepriseId)
          )).for('update').limit(1);
          [layer] = await tx.select().from(valorisationsStock).where(and(
            eq(valorisationsStock.entrepriseId, req.entrepriseId),
            eq(valorisationsStock.produitId, original.produitId),
            eq(valorisationsStock.mouvementId, original.mouvementStockId)
          )).for('update').limit(1);
        }
        const reductionStock = Math.min(creditHT, Number(layer?.coutTotal || 0));
        computedLines.push({
          original,
          product,
          layer,
          creditHT,
          reductionStock: Number(reductionStock.toFixed(2)),
          reductionCoutVendu: Number((creditHT - reductionStock).toFixed(2)),
        });
      }
      const totalHT = Number(computedLines.reduce((sum, line) => sum + line.creditHT, 0).toFixed(2));
      const totalTVA = calculateCreditNoteVat(totalHT, invoice.totalHT, invoice.totalTVA);
      const totalTTC = Number((totalHT + totalTVA).toFixed(2));
      const totalStockReduction = Number(computedLines.reduce((sum, line) => sum + line.reductionStock, 0).toFixed(2));
      const totalCostReduction = Number(computedLines.reduce((sum, line) => sum + line.reductionCoutVendu, 0).toFixed(2));
      const [supplier] = await tx.select().from(fournisseurs).where(and(
        eq(fournisseurs.id, invoice.fournisseurId),
        eq(fournisseurs.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!supplier) throw Object.assign(new Error('Fournisseur introuvable.'), { status: 409 });
      const number = await generateCreditNoteNumber(tx, { entrepriseId: req.entrepriseId, type: 'fournisseur', dateAvoir });
      const [note] = await tx.insert(notesCredit).values({
        entrepriseId: req.entrepriseId,
        type: 'fournisseur',
        operation: 'avoir',
        nature: 'ajustement',
        ...number,
        fournisseurId: supplier.id,
        factureAchatId: invoice.id,
        dateAvoir,
        montantHT: totalHT.toFixed(2),
        montantTVA: totalTVA.toFixed(2),
        montantTTC: totalTTC.toFixed(2),
        soldeRestant: '0.00',
        motif,
        statut: 'validee',
        userId: req.user.id,
      }).returning();
      const noteLines = [];
      for (const line of computedLines) {
        if (line.layer && line.reductionStock > 0) {
          const nextCost = Number(Math.max(0, Number(line.layer.coutTotal) - line.reductionStock).toFixed(2));
          await tx.update(valorisationsStock).set({ coutTotal: nextCost.toFixed(2) })
            .where(and(eq(valorisationsStock.id, line.layer.id), eq(valorisationsStock.entrepriseId, req.entrepriseId)));
          await updateProductAverageCost(tx, req.entrepriseId, line.product.id);
          await logAudit({
            ...extractAuditInfo(req),
            action: 'UPDATE',
            table: 'valorisations_stock',
            recordId: line.layer.id,
            ancienneValeur: { coutTotal: line.layer.coutTotal },
            nouvelleValeur: { coutTotal: nextCost.toFixed(2), noteCreditId: note.id },
            description: `Coût du stock restant corrigé par avoir ${note.numero} (${motif})`,
            executor: tx,
            required: true,
          });
        }
        noteLines.push({
          entrepriseId: req.entrepriseId,
          noteCreditId: note.id,
          factureAchatItemId: line.original.id,
          produitId: line.original.produitId || null,
          description: line.original.description,
          quantite: '0.000',
          prixUnitaire: line.creditHT.toFixed(2),
          totalHT: line.creditHT.toFixed(2),
          montantTVA: '0.00',
          coutStock: line.reductionStock.toFixed(2),
        });
      }
      let allocatedTaxCents = 0;
      noteLines.forEach((line, index) => {
        const taxCents = index === noteLines.length - 1
          ? Math.round(totalTVA * 100) - allocatedTaxCents
          : Math.round(totalTVA * 100 * Number(line.totalHT) / totalHT);
        line.montantTVA = (taxCents / 100).toFixed(2);
        allocatedTaxCents += taxCents;
      });
      await tx.insert(notesCreditItems).values(noteLines);
      const nextInvoiceBalance = Math.max(0, Number(invoice.soldeRestant || 0) - totalTTC);
      const nextSupplierBalance = Number((Number(supplier.soldeDu || 0) - totalTTC).toFixed(2));
      await tx.update(facturesAchat).set({ soldeRestant: nextInvoiceBalance.toFixed(2), updatedAt: new Date() })
        .where(and(eq(facturesAchat.id, invoice.id), eq(facturesAchat.entrepriseId, req.entrepriseId)));
      await tx.update(fournisseurs).set({ soldeDu: nextSupplierBalance.toFixed(2), updatedAt: new Date() })
        .where(and(eq(fournisseurs.id, supplier.id), eq(fournisseurs.entrepriseId, req.entrepriseId)));
      const entry = await createEcritureAvoirFournisseurSansRetour({
        entrepriseId: req.entrepriseId,
        numeroAvoir: note.numero,
        dateAvoir,
        fournisseurNom: supplier.raisonSociale || 'Fournisseur',
        totalHT,
        totalTVA,
        totalTTC,
        reductionStock: totalStockReduction,
        reductionCoutVendu: totalCostReduction,
        sourceId: note.id,
        executor: tx,
      });
      if (!entry) throw new Error('L’écriture de l’avoir fournisseur n’a pas été créée.');
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'notes_credit',
        recordId: note.id,
        nouvelleValeur: { note, lignes: noteLines, ecritureId: entry.id },
        description: `Avoir fournisseur ${note.numero} enregistré sans retour physique (${motif})`,
        executor: tx,
        required: true,
      });
      return { note, lignes: noteLines, ecritureId: entry.id };
    });
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    console.error('Erreur avoir fournisseur sans retour:', error);
    return res.status(error.status || 500).json({ success: false, message: error.message || 'Erreur lors de la création de l’avoir.' });
  }
});

router.post('/factures/:id/avoir', async (req, res) => {
  try {
    const factureId = Number(req.params.id);
    const dateAvoir = String(req.body.dateAvoir || new Date().toISOString().slice(0, 10));
    const requestedLines = Array.isArray(req.body.items) ? req.body.items : [];
    if (!Number.isInteger(factureId) || requestedLines.length === 0) {
      return res.status(400).json({ success: false, message: 'Sélectionnez au moins un article à retourner au fournisseur.' });
    }

    const result = await db.transaction(async tx => {
      const [facture] = await tx.select().from(facturesAchat).where(and(
        eq(facturesAchat.id, factureId),
        eq(facturesAchat.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!facture) throw Object.assign(new Error('Facture fournisseur introuvable.'), { status: 404 });
      if (String(facture.statut).toLowerCase() === 'annulee') {
        throw Object.assign(new Error('Validez la facture fournisseur avant de créer un avoir.'), { status: 409 });
      }

      const invoiceLines = await tx.select().from(factureAchatItems).where(and(
        eq(factureAchatItems.factureId, factureId),
        eq(factureAchatItems.entrepriseId, req.entrepriseId)
      )).for('update');
      const lineById = new Map(invoiceLines.map(line => [Number(line.id), line]));
      const itemIds = requestedLines.map(line => Number(line.factureAchatItemId));
      if (itemIds.some(id => !Number.isInteger(id)) || new Set(itemIds).size !== itemIds.length) {
        throw Object.assign(new Error('Les lignes du retour sont invalides ou répétées.'), { status: 400 });
      }
      const priorReturns = await tx.select({
        factureAchatItemId: notesCreditItems.factureAchatItemId,
        quantite: notesCreditItems.quantite,
      }).from(notesCreditItems).where(and(
        eq(notesCreditItems.entrepriseId, req.entrepriseId),
        inArray(notesCreditItems.factureAchatItemId, itemIds)
      ));
      const returnedByItemId = new Map();
      for (const row of priorReturns) {
        const id = Number(row.factureAchatItemId);
        returnedByItemId.set(id, (returnedByItemId.get(id) || 0) + Number(row.quantite || 0));
      }

      const computedLines = [];
      for (const request of requestedLines) {
        const original = lineById.get(Number(request.factureAchatItemId));
        if (!original) throw Object.assign(new Error('Une ligne ne fait pas partie de cette facture fournisseur.'), { status: 400 });
        if (!original.produitId || !original.mouvementStockId) {
          throw Object.assign(new Error(`La ligne « ${original.description} » n’a pas de réception de stock traçable.`), { status: 409 });
        }
        const [layer] = await tx.select().from(valorisationsStock).where(and(
          eq(valorisationsStock.entrepriseId, req.entrepriseId),
          eq(valorisationsStock.produitId, original.produitId),
          eq(valorisationsStock.mouvementId, original.mouvementStockId)
        )).for('update').limit(1);
        const [product] = await tx.select().from(produits).where(and(
          eq(produits.id, original.produitId),
          eq(produits.entrepriseId, req.entrepriseId)
        )).for('update').limit(1);
        if (!layer || !product || Number(layer.quantite) <= 0) {
          throw Object.assign(new Error(`Le stock d’origine de « ${original.description} » n’est plus disponible pour un retour fournisseur.`), { status: 409 });
        }
        const calculated = calculateReturnedLine({
          quantityOriginal: original.quantite,
          quantityAlreadyReturned: returnedByItemId.get(Number(original.id)) || 0,
          quantityRequested: request.quantite,
          totalOriginalHT: original.totalLigne,
          historicalUnitCost: Number(layer.coutTotal) / Number(layer.quantite),
        });
        if (calculated.quantite > Number(layer.quantite) + 0.0001 || calculated.quantite > Number(product.quantite || 0) + 0.0001) {
          throw Object.assign(new Error(`Le stock restant de « ${original.description} » est insuffisant pour le retour demandé.`), { status: 409 });
        }
        computedLines.push({ original, product, layer, ...calculated });
      }
      const totalHT = Number(computedLines.reduce((sum, line) => sum + line.totalHT, 0).toFixed(2));
      if (totalHT <= 0) throw Object.assign(new Error('Le montant de l’avoir doit être positif.'), { status: 400 });
      const totalTVA = calculateCreditNoteVat(totalHT, facture.totalHT, facture.totalTVA);
      const totalTTC = Number((totalHT + totalTVA).toFixed(2));
      const totalStockCost = Number(computedLines.reduce((sum, line) => sum + Number(line.coutStock || 0), 0).toFixed(2));
      const [fournisseur] = await tx.select().from(fournisseurs).where(and(
        eq(fournisseurs.id, facture.fournisseurId),
        eq(fournisseurs.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!fournisseur) throw Object.assign(new Error('Fournisseur de la facture introuvable.'), { status: 409 });

      const number = await generateCreditNoteNumber(tx, { entrepriseId: req.entrepriseId, type: 'fournisseur', dateAvoir });
      const [note] = await tx.insert(notesCredit).values({
        entrepriseId: req.entrepriseId,
        type: 'fournisseur',
        ...number,
        fournisseurId: fournisseur.id,
        factureAchatId: facture.id,
        dateAvoir,
        montantHT: totalHT.toFixed(2),
        montantTVA: totalTVA.toFixed(2),
        montantTTC: totalTTC.toFixed(2),
        motif: req.body.motif || null,
        statut: 'validee',
        userId: req.user.id,
      }).returning();

      const noteLines = [];
      for (const line of computedLines) {
        const remainingQuantity = Number((Number(line.layer.quantite) - line.quantite).toFixed(3));
        const remainingCost = Number(Math.max(0, Number(line.layer.coutTotal) - Number(line.coutStock)).toFixed(2));
        await tx.update(valorisationsStock).set({
          quantite: remainingQuantity.toFixed(3),
          coutTotal: remainingCost.toFixed(2),
        }).where(and(
          eq(valorisationsStock.id, line.layer.id),
          eq(valorisationsStock.entrepriseId, req.entrepriseId)
        ));
        const [movement] = await tx.insert(mouvementsStock).values({
          entrepriseId: req.entrepriseId,
          produitId: line.product.id,
          type: 'sortie',
          quantite: line.quantite.toFixed(3),
          prixUnitaire: (Number(line.coutStock || 0) / line.quantite).toFixed(4),
          reference: note.numero,
          entrepotId: await resolveEntrepotId(tx, req.entrepriseId, line.product.id),
          notes: `Retour fournisseur lié à la facture ${facture.numeroFacture}`,
          userId: req.user.id,
        }).returning();
        const oldProductQuantity = Number(line.product.quantite || 0);
        const newProductQuantity = Number((oldProductQuantity - line.quantite).toFixed(3));
        await tx.update(produits).set({
          quantite: newProductQuantity.toFixed(3),
          updatedAt: new Date(),
        }).where(and(eq(produits.id, line.product.id), eq(produits.entrepriseId, req.entrepriseId)));
        await updateProductAverageCost(tx, req.entrepriseId, line.product.id);
        await logAudit({
          ...extractAuditInfo(req),
          action: 'UPDATE',
          table: 'produits',
          recordId: line.product.id,
          ancienneValeur: { quantite: line.product.quantite },
          nouvelleValeur: { quantite: newProductQuantity.toFixed(3), mouvementStockId: movement.id, avoirId: note.id },
          description: `Stock diminué par retour fournisseur ${note.numero}`,
          executor: tx,
          required: true,
        });
        noteLines.push({
          entrepriseId: req.entrepriseId,
          noteCreditId: note.id,
          factureAchatItemId: line.original.id,
          produitId: line.product.id,
          description: line.original.description,
          quantite: line.quantite.toFixed(3),
          prixUnitaire: (line.totalHT / line.quantite).toFixed(4),
          totalHT: line.totalHT.toFixed(2),
          montantTVA: '0.00',
          coutStock: Number(line.coutStock || 0).toFixed(2),
          mouvementStockId: movement.id,
        });
      }
      let taxAllocatedCents = 0;
      noteLines.forEach((line, index) => {
        const taxCents = index === noteLines.length - 1
          ? Math.round(totalTVA * 100) - taxAllocatedCents
          : Math.round(totalTVA * 100 * (Number(line.totalHT) / totalHT));
        line.montantTVA = (taxCents / 100).toFixed(2);
        taxAllocatedCents += taxCents;
      });
      await tx.insert(notesCreditItems).values(noteLines);

      const updatedInvoiceBalance = Math.max(0, Number(facture.soldeRestant || 0) - totalTTC);
      const updatedSupplierBalance = Number((Number(fournisseur.soldeDu || 0) - totalTTC).toFixed(2));
      await tx.update(facturesAchat).set({
        soldeRestant: updatedInvoiceBalance.toFixed(2),
        updatedAt: new Date(),
      }).where(and(eq(facturesAchat.id, facture.id), eq(facturesAchat.entrepriseId, req.entrepriseId)));
      await tx.update(fournisseurs).set({
        soldeDu: updatedSupplierBalance.toFixed(2),
        updatedAt: new Date(),
      }).where(and(eq(fournisseurs.id, fournisseur.id), eq(fournisseurs.entrepriseId, req.entrepriseId)));

      const entry = await createEcritureAvoirFournisseur({
        entrepriseId: req.entrepriseId,
        numeroAvoir: note.numero,
        dateAvoir,
        fournisseurNom: fournisseur.raisonSociale || 'Fournisseur',
        totalHT,
        totalTVA,
        totalTTC,
        coutStock: totalStockCost,
        fraisTransportNonRecuperable: Number((totalStockCost - totalHT).toFixed(2)),
        sourceId: note.id,
        executor: tx,
      });
      if (!entry) throw new Error('L’écriture comptable de l’avoir fournisseur n’a pas été créée.');
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'notes_credit',
        recordId: note.id,
        nouvelleValeur: { note, lignes: noteLines, ecritureId: entry?.id, coutStockSorti: totalStockCost },
        description: `Avoir fournisseur ${note.numero} créé pour la facture ${facture.numeroFacture}`,
        executor: tx,
        required: true,
      });
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'fournisseurs',
        recordId: fournisseur.id,
        ancienneValeur: { soldeDu: fournisseur.soldeDu },
        nouvelleValeur: { soldeDu: updatedSupplierBalance.toFixed(2), avoirId: note.id },
        description: `Solde fournisseur réduit par l’avoir ${note.numero}`,
        executor: tx,
        required: true,
      });
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'factures_achat',
        recordId: facture.id,
        ancienneValeur: { soldeRestant: facture.soldeRestant },
        nouvelleValeur: { soldeRestant: updatedInvoiceBalance.toFixed(2), avoirId: note.id },
        description: `Solde fournisseur réduit par l’avoir ${note.numero}`,
        executor: tx,
        required: true,
      });
      return { note, lignes: noteLines, ecritureId: entry?.id };
    });
    res.status(201).json({ success: true, message: 'Avoir fournisseur créé; stock, solde et comptabilité mis à jour.', data: result });
  } catch (error) {
    console.error('Erreur création avoir fournisseur:', error);
    res.status(error.status || 500).json({ success: false, message: error.message || 'Erreur lors de la création de l’avoir fournisseur.' });
  }
});

export default router;
