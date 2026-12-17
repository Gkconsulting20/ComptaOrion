import express from 'express';
import { db } from '../db.js';
import { produits, categoriesStock, entrepots, stockParEntrepot, mouvementsStock, alertesStock, inventairesTournants, lignInventairesTournants, bonsReception, lignesReception, fournisseurs, ecritures, lignesEcritures, comptesComptables, journaux, users } from '../schema.js';
import { eq, and, desc, inArray, sql } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import { generateNumeroEcriture, getCompteByNumero } from '../services/comptabiliteService.js';
import {
  allocateLogisticsByWeight,
  consumeStockValuation,
  convertQuantityToBase,
  convertUnitPriceToBase,
  createStockValuationLayer,
  ensureOpeningValuationLayer,
  isValidValorisationMethod,
  normalizeValorisationMethod,
} from '../services/stockValuation.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import { markClosedFiscalPeriodConflict } from '../services/fiscalPeriodErrors.js';
import { referenceAjustement } from '../services/stockMovement.js';
import { calculerEcartComptage, creerEcritureODajustementInventaire, normaliserCauseEcart } from '../services/stockAdjustmentAccounting.js';

const router = express.Router();

// CRUD Catégories
router.get('/categories', async (req, res) => {
  try {
    const categories = await db.query.categoriesStock.findMany({
      where: eq(categoriesStock.entrepriseId, req.entrepriseId)
    });
    res.json(categories);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/categories', async (req, res) => {
  try {
    const { nom, description, codeCategorie, compteVentesId, compteAchatsId, compteStockId } = req.body;
    
    // Valider que les comptes comptables appartiennent à la même entreprise
    const comptesIds = [compteVentesId, compteAchatsId, compteStockId].filter(Boolean).map(id => parseInt(id));
    if (comptesIds.length > 0) {
      const comptesValides = await db.query.comptesComptables.findMany({
        where: and(
          eq(comptesComptables.entrepriseId, req.entrepriseId),
          sql`${comptesComptables.id} IN (${sql.join(comptesIds.map(id => sql`${id}`), sql`, `)})`
        )
      });
      if (comptesValides.length !== comptesIds.length) {
        return res.status(400).json({ error: 'Comptes comptables invalides ou appartenant à une autre entreprise' });
      }
    }
    
    const result = await db.insert(categoriesStock).values({
      entrepriseId: req.entrepriseId,
      nom,
      description,
      codeCategorie,
      compteVentesId: compteVentesId ? parseInt(compteVentesId) : null,
      compteAchatsId: compteAchatsId ? parseInt(compteAchatsId) : null,
      compteStockId: compteStockId ? parseInt(compteStockId) : null
    }).returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'CREATE',
      table: 'categories_stock',
      recordId: result[0].id,
      nouvelleValeur: result[0],
      description: `Catégorie stock créée: ${nom}`
    });

    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/categories/:id', async (req, res) => {
  try {
    const { nom, description, codeCategorie, compteVentesId, compteAchatsId, compteStockId } = req.body;
    
    // Valider que les comptes comptables appartiennent à la même entreprise
    const comptesIds = [compteVentesId, compteAchatsId, compteStockId].filter(Boolean).map(id => parseInt(id));
    if (comptesIds.length > 0) {
      const comptesValides = await db.query.comptesComptables.findMany({
        where: and(
          eq(comptesComptables.entrepriseId, req.entrepriseId),
          sql`${comptesComptables.id} IN (${sql.join(comptesIds.map(id => sql`${id}`), sql`, `)})`
        )
      });
      if (comptesValides.length !== comptesIds.length) {
        return res.status(400).json({ error: 'Comptes comptables invalides ou appartenant à une autre entreprise' });
      }
    }
    
    const result = await db.update(categoriesStock)
      .set({ 
        nom, 
        description, 
        codeCategorie,
        compteVentesId: compteVentesId ? parseInt(compteVentesId) : null,
        compteAchatsId: compteAchatsId ? parseInt(compteAchatsId) : null,
        compteStockId: compteStockId ? parseInt(compteStockId) : null
      })
      .where(and(
        eq(categoriesStock.id, parseInt(req.params.id)),
        eq(categoriesStock.entrepriseId, req.entrepriseId)
      ))
      .returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'UPDATE',
      table: 'categories_stock',
      recordId: parseInt(req.params.id),
      nouvelleValeur: result[0],
      description: `Catégorie stock modifiée: ${nom}`
    });

    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/categories/:id', async (req, res) => {
  try {
    // Audit log avant suppression
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'DELETE',
      table: 'categories_stock',
      recordId: parseInt(req.params.id),
      description: `Catégorie stock supprimée ID: ${req.params.id}`
    });

    await db.delete(categoriesStock)
      .where(and(
        eq(categoriesStock.id, parseInt(req.params.id)),
        eq(categoriesStock.entrepriseId, req.entrepriseId)
      ));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// CRUD Produits
router.get('/produits', async (req, res) => {
  try {
    const { entrepriseId } = req.query;
    const produitsList = await db.query.produits.findMany({
      where: eq(produits.entrepriseId, parseInt(entrepriseId))
    });
    res.json(produitsList);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/produits', async (req, res) => {
  try {
    const { reference, nom, categoriId, prixAchat, prixVente, coutMoyen, valorisationMethod } = req.body;
    const { automaticCosting } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (valorisationMethod !== undefined && !isValidValorisationMethod(valorisationMethod)) {
      return res.status(400).json({ error: 'La méthode de valorisation doit être CMP (coût moyen pondéré) ou FIFO.' });
    }
    if (automaticCosting && Number(prixVente || 0) > 0) {
      return res.status(409).json({
        error: 'Le prix de vente sera calculé après une réception fournisseur, à partir du coût réel du système.',
      });
    }
    if (automaticCosting && Number(coutMoyen || 0) > 0) {
      return res.status(403).json({ error: 'Le coût de revient est calculé automatiquement avec le forfait Premium.' });
    }
    const result = await db.insert(produits).values({
      entrepriseId: req.entrepriseId,
      reference,
      nom,
      categoriId: categoriId ? parseInt(categoriId) : null,
      prixAchat: parseFloat(prixAchat) || 0,
      coutMoyen: automaticCosting ? '0' : String(Number(coutMoyen) || 0),
      prixVente: automaticCosting ? '0' : String(Number(prixVente) || 0),
      // CMP par défaut : le coût des ventes est valorisé au coût moyen
      // pondéré (exercice 2026). FIFO uniquement sur choix explicite.
      valorisationMethod: normalizeValorisationMethod(valorisationMethod)
    }).returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'CREATE',
      table: 'produits',
      recordId: result[0].id,
      nouvelleValeur: result[0],
      description: `Produit créé: ${nom} (${reference})`
    });

    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// CRUD Entrepôts
router.get('/entrepots', async (req, res) => {
  try {
    const entrepotsList = await db.query.entrepots.findMany({
      where: eq(entrepots.entrepriseId, req.entrepriseId)
    });
    res.json(entrepotsList);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/entrepots', async (req, res) => {
  try {
    const { nom, adresse, responsable } = req.body;
    const normalizedName = String(nom || '').trim();
    if (!normalizedName) {
      return res.status(400).json({ error: 'Le nom de l’entrepôt est obligatoire.' });
    }
    const result = await db.insert(entrepots).values({
      entrepriseId: req.entrepriseId,
      nom: normalizedName,
      adresse: adresse ? String(adresse).trim() : null,
      responsable: responsable ? String(responsable).trim() : null
    }).returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'CREATE',
      table: 'entrepots',
      recordId: result[0].id,
      nouvelleValeur: result[0],
      description: `Entrepôt créé: ${normalizedName}`
    });

    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/entrepots/:id', async (req, res) => {
  try {
    const { nom, adresse, responsable } = req.body;
    const result = await db.update(entrepots)
      .set({ nom, adresse, responsable, updatedAt: new Date() })
      .where(and(
        eq(entrepots.id, parseInt(req.params.id)),
        eq(entrepots.entrepriseId, req.entrepriseId)
      ))
      .returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'UPDATE',
      table: 'entrepots',
      recordId: parseInt(req.params.id),
      nouvelleValeur: result[0],
      description: `Entrepôt modifié: ${nom}`
    });

    res.json(result[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/entrepots/:id', async (req, res) => {
  try {
    // Audit log avant suppression
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'DELETE',
      table: 'entrepots',
      recordId: parseInt(req.params.id),
      description: `Entrepôt supprimé ID: ${req.params.id}`
    });

    await db.delete(entrepots)
      .where(and(
        eq(entrepots.id, parseInt(req.params.id)),
        eq(entrepots.entrepriseId, req.entrepriseId)
      ));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Mouvements de stock
router.get('/mouvements', async (req, res) => {
  try {
    const mouvementsList = await db.select().from(mouvementsStock)
      .where(eq(mouvementsStock.entrepriseId, req.entrepriseId))
      .orderBy(mouvementsStock.createdAt);
    res.json(mouvementsList);
  } catch (error) {
    // Table mouvements_stock pas encore créée - retourner vide temporairement
    console.log('Erreur mouvements_stock:', error.message);
    res.json([]);
  }
});

router.post('/mouvements', async (req, res) => {
  try {
    let { entrepriseId, produitId, entrepotId, type, quantite, prixUnitaire, reference } = req.body;

    if (!entrepotId) {
      return res.status(400).json({
        success: false,
        error: 'Un entrepôt est obligatoire pour tout mouvement de stock'
      });
    }

    const entId = parseInt(entrepriseId) || req.entrepriseId;
    const prodId = parseInt(produitId);
    const prix = prixUnitaire ? parseFloat(prixUnitaire) : null;

    const [productSnapshot] = await db.select().from(produits).where(and(
      eq(produits.id, prodId),
      eq(produits.entrepriseId, entId)
    )).limit(1);
    if (!productSnapshot) {
      return res.status(404).json({ success: false, error: 'Produit non trouvé pour cette entreprise' });
    }
    if (type === 'entree' && Number(productSnapshot.coutMoyen || 0) <= 0) {
      return res.status(409).json({
        success: false,
        error: 'La première entrée doit passer par un bon de réception fournisseur pour calculer le coût réel.',
      });
    }

    // Ajustement d'inventaire (décision de Cap, 13 déc. 2026) : l'écart est
    // SIGNÉ (compté − système). Un comptage supérieur au système augmente
    // le stock ; inférieur, il le diminue. L'ancien code appliquait -qte à
    // tout ajustement : un écart positif diminuait le stock à tort.
    // Sans quantité comptée, `quantite` signée ou la cause « écart positif »
    // donne le sens ; à défaut, comportement historique (diminution).
    let ecartSigne = null;
    let causeEcart = null;
    if (type === 'ajustement') {
      const comptee = req.body.quantiteComptee;
      if (comptee !== undefined && comptee !== null && comptee !== '' && Number.isFinite(Number(comptee))) {
        if (Number(comptee) < 0) {
          return res.status(400).json({ success: false, error: 'La quantité comptée ne peut pas être négative.' });
        }
        ecartSigne = calculerEcartComptage(productSnapshot.quantite, comptee);
      } else if (Number.isFinite(Number(req.body.ecart)) && req.body.ecart !== undefined && req.body.ecart !== null && req.body.ecart !== '') {
        ecartSigne = Number(req.body.ecart);
      } else {
        const qteBrute = parseFloat(quantite);
        ecartSigne = String(req.body.cause || '').toLowerCase() === 'ecart_positif'
          ? Math.abs(qteBrute)
          : qteBrute;
        if (ecartSigne > 0 && String(req.body.cause || '').toLowerCase() !== 'ecart_positif' && req.body.sens !== 'positif') {
          // Ancien appel sans comptage ni sens : quantité = diminution.
          ecartSigne = -Math.abs(qteBrute);
        }
      }
      if (!Number.isFinite(ecartSigne) || ecartSigne === 0) {
        return res.status(400).json({ success: false, error: 'Aucun écart d’inventaire : la quantité comptée est égale au stock système, rien à ajuster ni à comptabiliser.' });
      }
      if (ecartSigne < 0 && Math.abs(ecartSigne) > Number(productSnapshot.quantite || 0)) {
        return res.status(400).json({ success: false, error: 'L’écart négatif dépasse le stock système : vérifiez la quantité comptée.' });
      }
      causeEcart = normaliserCauseEcart(req.body.cause, ecartSigne);
    }
    // Règle de Cap (13 déc. 2026) : le stock ne peut jamais être négatif.
    // Toute quantité d'entrée/sortie/transfert doit être strictement
    // positive, et une sortie ne peut pas dépasser le stock disponible.
    if (!['entree', 'sortie', 'transfert', 'ajustement'].includes(type)) {
      return res.status(400).json({ success: false, error: 'Type de mouvement invalide : entree, sortie, transfert ou ajustement.' });
    }
    if (type !== 'ajustement' && (!Number.isFinite(parseFloat(quantite)) || parseFloat(quantite) <= 0)) {
      return res.status(400).json({ success: false, error: 'La quantité du mouvement doit être strictement positive : une quantité négative ou nulle est refusée.' });
    }
    if (type === 'sortie' && parseFloat(quantite) > Number(productSnapshot.quantite || 0)) {
      return res.status(409).json({ success: false, error: `Stock insuffisant pour ${productSnapshot.nom} : ${productSnapshot.quantite || 0} disponible(s), sortie de ${quantite} refusée. Le stock ne peut pas devenir négatif.` });
    }
    const qte = type === 'ajustement' ? Math.abs(ecartSigne) : parseFloat(quantite);
    // Valorisation de l'écart au coût moyen pondéré du produit (repli sur
    // le prix saisi si le produit n'a pas encore de coût moyen).
    const coutUnitaireEcart = Number(productSnapshot.coutMoyen || 0) > 0
      ? Number(productSnapshot.coutMoyen)
      : (prix || 0);

    const resultat = await db.transaction(async (tx) => {
      if (type === 'entree' || (type === 'ajustement' && ecartSigne > 0)) {
        await ensureOpeningValuationLayer(tx, {
          entrepriseId: entId,
          produitId: prodId,
          productSnapshot,
        });
      }

      if (type === 'ajustement') {
        reference = await referenceAjustement(tx, {
          entrepriseId: entId,
          entrepotId: parseInt(entrepotId),
          produitId: prodId,
          quantiteSysteme: productSnapshot.quantite,
          quantiteComptee: req.body.quantiteComptee,
          userId: req.user?.id || null,
          reference,
        });
      }

      const prixMouvement = type === 'ajustement'
        ? (coutUnitaireEcart || null)
        : type === 'entree'
          ? ((prix ?? Number(productSnapshot.coutMoyen || 0)) || null)
          : prix;

      const [createdMovement] = await tx.insert(mouvementsStock).values({
        entrepriseId: entId,
        produitId: prodId,
        entrepotId: parseInt(entrepotId),
        type,
        quantite: qte,
        prixUnitaire: prixMouvement,
        reference,
        notes: type === 'ajustement'
          ? `Ajustement d’inventaire — ${causeEcart.label} — écart ${ecartSigne > 0 ? '+' : ''}${ecartSigne}${req.body.notes ? ` — ${req.body.notes}` : ''}`
          : (req.body.notes || null),
        userId: req.user?.id || null,
      }).returning();

      if (type === 'entree' || (type === 'ajustement' && ecartSigne > 0)) {
        await createStockValuationLayer(tx, {
          entrepriseId: entId,
          produitId: prodId,
          mouvementId: createdMovement.id,
          quantity: qte,
          unitCost: type === 'ajustement' ? coutUnitaireEcart : (prix ?? Number(productSnapshot.coutMoyen || 0)),
          productSnapshot,
          ensureOpening: false,
        });
      } else if (type !== 'transfert') {
        const costing = await consumeStockValuation(tx, {
          entrepriseId: entId,
          produitId: prodId,
          quantity: qte,
        });
        if (type !== 'ajustement' && prix == null && costing?.coutConsomme > 0 && qte > 0) {
          await tx.update(mouvementsStock).set({
            prixUnitaire: (costing.coutConsomme / qte).toFixed(4),
          }).where(eq(mouvementsStock.id, createdMovement.id));
        }
      }

      if (type !== 'transfert') {
        const [currentStock] = await tx.select().from(stockParEntrepot).where(and(
          eq(stockParEntrepot.entrepriseId, entId),
          eq(stockParEntrepot.produitId, prodId),
          eq(stockParEntrepot.entrepotId, parseInt(entrepotId))
        )).for('update').limit(1);
        const quantityChange = type === 'ajustement' ? ecartSigne : (type === 'entree' ? qte : -qte);

        if (currentStock) {
          await tx.update(stockParEntrepot).set({
            quantitePresente: Math.max(0, Number(currentStock.quantitePresente || 0) + quantityChange),
            quantiteDisponible: Math.max(0, Number(currentStock.quantiteDisponible || 0) + quantityChange),
            updatedAt: new Date()
          }).where(and(
            eq(stockParEntrepot.id, currentStock.id),
            eq(stockParEntrepot.entrepriseId, entId)
          ));
        } else {
          await tx.insert(stockParEntrepot).values({
            entrepriseId: entId,
            produitId: prodId,
            entrepotId: parseInt(entrepotId),
            quantitePresente: Math.max(0, quantityChange),
            quantiteDisponible: Math.max(0, quantityChange)
          });
        }

        await tx.update(produits).set({
          quantite: sql`GREATEST(0, COALESCE(${produits.quantite}, 0) + ${quantityChange})`,
          updatedAt: new Date(),
        }).where(and(
          eq(produits.id, prodId),
          eq(produits.entrepriseId, entId)
        ));
      }

      // Écriture OD de l'écart, dans la même transaction : le comptable
      // choisit le compte selon la cause (bris, vol, perte…), aucun code
      // bloqué. Écart négatif : débit compte choisi / crédit stock ;
      // écart positif : débit stock / crédit compte choisi.
      let ecritureOD = null;
      if (type === 'ajustement') {
        ecritureOD = await creerEcritureODajustementInventaire(tx, {
          entrepriseId: entId,
          produit: productSnapshot,
          ecart: ecartSigne,
          coutUnitaire: coutUnitaireEcart,
          cause: causeEcart.key,
          compteContrepartieId: req.body.compteContrepartieId || null,
          compteContrepartieNumero: req.body.compteContrepartieNumero || null,
          reference,
          userId: req.user?.id || null,
        });
      }

      return { movement: createdMovement, ecritureOD };
    });

    if (type !== 'transfert') {
      await checkStockAlerts(entId, prodId, parseInt(entrepotId));
    }

    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'CREATE',
      table: 'mouvements_stock',
      recordId: resultat.movement.id,
      nouvelleValeur: resultat.movement,
      description: type === 'ajustement'
        ? `Ajustement inventaire ${causeEcart.label}: écart ${ecartSigne} (ref: ${reference || 'N/A'}${resultat.ecritureOD ? `, OD ${resultat.ecritureOD.numeroEcriture}` : ', sans OD (coût nul)'})`
        : `Mouvement stock ${type}: ${quantite} unités (ref: ${reference || 'N/A'})`
    });

    res.json({
      ...resultat.movement,
      ...(type === 'ajustement' ? {
        ecart: ecartSigne,
        cause: causeEcart.key,
        causeLabel: causeEcart.label,
        ecritureOD: resultat.ecritureOD,
      } : {}),
    });
  } catch (error) {
    markClosedFiscalPeriodConflict(error);
    res.status(error.status || error.statusCode || 500).json({ success: false, error: error.message });
  }
});

// Suivi temps réel
router.get('/suivi/:produitId', async (req, res) => {
  try {
    const { produitId } = req.params;
    const { entrepriseId } = req.query;
    
    const stock = await db.query.stockParEntrepot.findMany({
      where: and(
        eq(stockParEntrepot.produitId, parseInt(produitId)),
        eq(stockParEntrepot.entrepriseId, parseInt(entrepriseId))
      )
    });
    
    res.json(stock);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Alertes
router.get('/alertes', async (req, res) => {
  try {
    const { entrepriseId } = req.query;
    const alerts = await db.query.alertesStock.findMany({
      where: and(
        eq(alertesStock.entrepriseId, parseInt(entrepriseId)),
        eq(alertesStock.statut, 'active')
      )
    });
    res.json(alerts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Fonction pour vérifier les alertes
async function checkStockAlerts(entrepriseId, produitId, entrepotId) {
  try {
    const stock = await db.query.stockParEntrepot.findFirst({
      where: and(
        eq(stockParEntrepot.produitId, produitId),
        eq(stockParEntrepot.entrepotId, entrepotId)
      )
    });

    const produit = await db.query.produits.findFirst({
      where: eq(produits.id, produitId)
    });

    if (stock && produit && stock.quantiteDisponible < produit.stockMinimum) {
      await db.insert(alertesStock).values({
        entrepriseId,
        produitId,
        entrepotId,
        type: 'seuil_min',
        quantiteActuelle: stock.quantiteDisponible,
        seuil: produit.stockMinimum,
        statut: 'active'
      });
    }
  } catch (error) {
    console.error('Erreur vérification alertes:', error);
  }
}

// ==========================================
// BONS DE RÉCEPTION
// ==========================================

// Liste des bons de réception
router.get('/receptions', async (req, res) => {
  try {
    const result = await db.execute(sql`
      SELECT br.*, 
             f.raison_sociale as fournisseur_nom,
             e.nom as entrepot_nom,
             (SELECT COUNT(*) FROM lignes_reception WHERE bon_reception_id = br.id) as nb_lignes
      FROM bons_reception br
      LEFT JOIN fournisseurs f ON br.fournisseur_id = f.id
      LEFT JOIN entrepots e ON br.entrepot_id = e.id
      WHERE br.entreprise_id = ${req.entrepriseId}
      ORDER BY br.date_reception DESC, br.id DESC
    `);
    res.json(result.rows || result);
  } catch (error) {
    console.error('Lecture réceptions :', error.cause?.message || error.message);
    res.status(500).json({ error: error.message });
  }
});

// Détail d'un bon de réception
router.get('/receptions/:id', async (req, res) => {
  try {
    const bonResult = await db.execute(sql`
      SELECT br.*, 
             f.raison_sociale as fournisseur_nom,
             e.nom as entrepot_nom
      FROM bons_reception br
      LEFT JOIN fournisseurs f ON br.fournisseur_id = f.id
      LEFT JOIN entrepots e ON br.entrepot_id = e.id
      WHERE br.id = ${parseInt(req.params.id)} AND br.entreprise_id = ${req.entrepriseId}
    `);
    
    if (!bonResult.rows?.length) {
      return res.status(404).json({ error: 'Bon de réception non trouvé' });
    }

    const lignesResult = await db.execute(sql`
      SELECT lr.*, p.nom as produit_nom, p.reference as produit_reference
      FROM lignes_reception lr
      LEFT JOIN produits p ON lr.produit_id = p.id
      WHERE lr.bon_reception_id = ${parseInt(req.params.id)}
    `);

    res.json({
      ...bonResult.rows[0],
      lignes: lignesResult.rows || []
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Générer un numéro de bon de réception
async function generateReceptionNumber(entrepriseId) {
  const result = await db.execute(sql`
    SELECT COUNT(*) + 1 as next_num FROM bons_reception WHERE entreprise_id = ${entrepriseId}
  `);
  const nextNum = result.rows?.[0]?.next_num || 1;
  return `BR-${new Date().getFullYear()}-${String(nextNum).padStart(5, '0')}`;
}

// Créer un bon de réception (brouillon)
router.post('/receptions', async (req, res) => {
  try {
    const { fournisseurId, dateReception, entrepotId, notes, lignes } = req.body;

    if (!fournisseurId || !dateReception || !lignes?.length) {
      return res.status(400).json({ error: 'Fournisseur, date et au moins une ligne requis' });
    }

    if (!entrepotId) {
      return res.status(400).json({ error: 'Un entrepôt est obligatoire pour réceptionner du stock. Créez-en un dans Paramètres → Entrepôts.' });
    }

    const productIds = [...new Set(lignes.map((line) => Number(line.produitId)).filter(Number.isSafeInteger))];
    const productRows = productIds.length
      ? await db.select({
        id: produits.id,
        uniteMesure: produits.uniteMesure,
      }).from(produits).where(and(
        eq(produits.entrepriseId, req.entrepriseId),
        inArray(produits.id, productIds)
      ))
      : [];
    if (productRows.length !== productIds.length ||
        lignes.some((line) => !Number.isSafeInteger(Number(line.produitId)))) {
      return res.status(400).json({ error: 'Un ou plusieurs produits sont invalides ou n’appartiennent pas à cette entreprise.' });
    }
    const productsById = new Map(productRows.map((product) => [product.id, product]));
    const lignesNormalisees = [];
    for (const ligne of lignes) {
      const product = productsById.get(Number(ligne.produitId));
      const quantityInput = Number(ligne.quantiteRecue);
      const unitPriceInput = Number(ligne.prixUnitaireEstime);
      const inputUnit = String(ligne.uniteSaisie || product.uniteMesure || 'pièce');
      if (!Number.isFinite(quantityInput) || quantityInput <= 0 ||
          !Number.isFinite(unitPriceInput) || unitPriceInput < 0) {
        return res.status(400).json({ error: 'Quantité reçue invalide : elle doit être strictement positive (quantité négative ou nulle refusée, le stock ne peut pas devenir négatif), et le prix estimé ne peut pas être négatif.' });
      }
      try {
        lignesNormalisees.push({
          ...ligne,
          quantiteSaisie: quantityInput,
          uniteSaisie: inputUnit,
          prixUnitaireSaisi: unitPriceInput,
          quantiteRecue: convertQuantityToBase(quantityInput, inputUnit, product.uniteMesure || 'pièce'),
          prixUnitaireEstime: convertUnitPriceToBase(unitPriceInput, inputUnit, product.uniteMesure || 'pièce'),
        });
      } catch (error) {
        return res.status(400).json({ error: error.message, produitId: product.id });
      }
    }

    const numero = await generateReceptionNumber(req.entrepriseId);
    
    // Calculer total HT
    const totalHT = lignesNormalisees.reduce((sum, l) => sum + (l.quantiteRecue * l.prixUnitaireEstime), 0);

    // Créer l'en-tête
    const bonResult = await db.execute(sql`
      INSERT INTO bons_reception (entreprise_id, numero, fournisseur_id, date_reception, entrepot_id, notes, total_ht, user_id, statut)
      VALUES (${req.entrepriseId}, ${numero}, ${fournisseurId}, ${dateReception}, ${entrepotId || null}, ${notes || null}, ${totalHT}, ${req.userId}, 'brouillon')
      RETURNING *
    `);
    
    const bonId = bonResult.rows[0].id;

    // Créer les lignes
    for (const ligne of lignesNormalisees) {
      await db.execute(sql`
        INSERT INTO lignes_reception (entreprise_id, bon_reception_id, produit_id, quantite_commandee, quantite_recue, quantite_saisie, unite_saisie, prix_unitaire_estime, prix_unitaire_saisi)
        VALUES (${req.entrepriseId}, ${bonId}, ${ligne.produitId}, ${ligne.quantiteCommandee || 0}, ${ligne.quantiteRecue}, ${ligne.quantiteSaisie}, ${ligne.uniteSaisie}, ${ligne.prixUnitaireEstime}, ${ligne.prixUnitaireSaisi})
      `);
    }

    // Audit
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'CREATE',
      table: 'bons_reception',
      recordId: bonId,
      nouvelleValeur: { numero, fournisseurId, dateReception, totalHT },
      description: `Bon de réception créé: ${numero}`
    });

    res.json({ id: bonId, numero, message: 'Bon de réception créé' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Valider un bon de réception (génère écriture comptable + mouvement stock)
router.post('/receptions/:id/valider', async (req, res) => {
  try {
    const bonId = parseInt(req.params.id);

    // Récupérer le bon et ses lignes
    const bonResult = await db.execute(sql`
      SELECT * FROM bons_reception WHERE id = ${bonId} AND entreprise_id = ${req.entrepriseId}
    `);
    
    if (!bonResult.rows?.length) {
      return res.status(404).json({ error: 'Bon de réception non trouvé' });
    }

    const bon = bonResult.rows[0];
    
    if (bon.statut !== 'brouillon') {
      return res.status(400).json({ error: 'Ce bon ne peut plus être validé' });
    }

    const lignesResult = await db.execute(sql`
      SELECT lr.*, p.nom as produit_nom, p.prix_achat,
             p.poids_par_unite as product_poids_par_unite,
             p.unite_poids as product_unite_poids,
             p.unite_mesure as product_unite_mesure,
             p.quantite as product_quantite, p.cout_moyen as product_cout_moyen,
             p.valorisation_method as product_valorisation_method
      FROM lignes_reception lr
      LEFT JOIN produits p ON lr.produit_id = p.id
      WHERE lr.bon_reception_id = ${bonId}
    `);
    
    const lignes = lignesResult.rows || [];
    
    if (!lignes.length) {
      return res.status(400).json({ error: 'Aucune ligne dans ce bon de réception' });
    }

    let coutsLogistiquesEstimes = [];
    if (bon.commande_achat_id) {
      const coutsResult = await db.execute(sql`
        SELECT * FROM couts_logistiques_commande
        WHERE entreprise_id = ${req.entrepriseId}
          AND commande_achat_id = ${bon.commande_achat_id}
      `);
      coutsLogistiquesEstimes = coutsResult.rows || [];
    }
    const totalLogistiqueEstimee = coutsLogistiquesEstimes.reduce(
      (sum, cout) => sum + Math.max(0, Number(cout.montant) || 0),
      0
    );
    const repartitionLogistiqueEstimee = allocateLogisticsByWeight(
      lignes,
      totalLogistiqueEstimee
    );
    const allocationsLogistiquesEstimees = repartitionLogistiqueEstimee.allocations;
    const produitsSansPoids = repartitionLogistiqueEstimee.missingWeightIndexes
      .map((index) => lignes[index]?.produit_nom || `ligne ${index + 1}`);
    if (totalLogistiqueEstimee > 0 && produitsSansPoids.length > 0) {
      return res.status(400).json({
        error: 'La réception ne peut pas être validée : renseignez le poids par unité de stock des articles avant de répartir les frais logistiques.',
        produitsSansPoids,
      });
    }

    // 1. Créer les mouvements de stock pour chaque ligne
    for (const [lineIndex, ligne] of lignes.entries()) {
      const quantity = Number(ligne.quantite_recue);
      const estimatedUnitCost = Number(ligne.prix_unitaire_estime || 0);
      const allocatedLogistics = allocationsLogistiquesEstimees[lineIndex] || 0;
      const productSnapshot = {
        id: ligne.produit_id,
        quantite: ligne.product_quantite,
        coutMoyen: ligne.product_cout_moyen,
        prixAchat: ligne.prix_achat,
        valorisationMethod: ligne.product_valorisation_method,
      };

      await db.transaction(async (tx) => {
        await ensureOpeningValuationLayer(tx, {
          entrepriseId: req.entrepriseId,
          produitId: Number(ligne.produit_id),
          productSnapshot,
        });

        const mvtResult = await tx.execute(sql`
          INSERT INTO mouvements_stock (entreprise_id, produit_id, type, quantite, prix_unitaire, reference, entrepot_id, notes, user_id)
          VALUES (${req.entrepriseId}, ${ligne.produit_id}, 'entree', ${ligne.quantite_recue}, ${ligne.prix_unitaire_estime}, ${bon.numero}, ${bon.entrepot_id || null}, ${'Réception: ' + bon.numero}, ${req.userId})
          RETURNING id
        `);
        const movementId = mvtResult.rows[0].id;

        await tx.execute(sql`
          UPDATE lignes_reception
          SET mouvement_stock_id = ${movementId}
          WHERE id = ${ligne.id} AND entreprise_id = ${req.entrepriseId}
        `);

        if (bon.entrepot_id) {
          const warehouseStockKey = `${req.entrepriseId}:${ligne.produit_id}:${bon.entrepot_id}`;
          await tx.execute(sql`
            SELECT pg_advisory_xact_lock(hashtextextended(${warehouseStockKey}, 0))
          `);
          const [warehouseStock] = await tx.select().from(stockParEntrepot).where(and(
            eq(stockParEntrepot.entrepriseId, req.entrepriseId),
            eq(stockParEntrepot.produitId, ligne.produit_id),
            eq(stockParEntrepot.entrepotId, bon.entrepot_id)
          )).for('update').limit(1);
          if (warehouseStock) {
            await tx.update(stockParEntrepot).set({
              quantitePresente: sql`${stockParEntrepot.quantitePresente} + ${ligne.quantite_recue}`,
              quantiteDisponible: sql`${stockParEntrepot.quantiteDisponible} + ${ligne.quantite_recue}`,
              updatedAt: new Date(),
            }).where(and(
              eq(stockParEntrepot.id, warehouseStock.id),
              eq(stockParEntrepot.entrepriseId, req.entrepriseId)
            ));
          } else {
            await tx.insert(stockParEntrepot).values({
              entrepriseId: req.entrepriseId,
              produitId: ligne.produit_id,
              entrepotId: bon.entrepot_id,
              quantitePresente: ligne.quantite_recue,
              quantiteDisponible: ligne.quantite_recue,
            });
          }
        }

        await tx.execute(sql`
          UPDATE produits
          SET quantite = COALESCE(quantite, 0) + ${quantity},
              updated_at = NOW()
          WHERE id = ${ligne.produit_id}
            AND entreprise_id = ${req.entrepriseId}
        `);

        const estimatedTotalCost = quantity * estimatedUnitCost + allocatedLogistics;
        await createStockValuationLayer(tx, {
          entrepriseId: req.entrepriseId,
          produitId: Number(ligne.produit_id),
          mouvementId: Number(movementId),
          quantity,
          totalCost: estimatedTotalCost,
          unitCost: quantity > 0 ? estimatedTotalCost / quantity : estimatedUnitCost,
          productSnapshot,
          ensureOpening: false,
        });
      });
    }

    // 2. Créer l'écriture comptable (Stock au Débit / Stock non facturé au Crédit)
    // Trouver le journal des achats
    const journalResult = await db.execute(sql`
      SELECT id, code, type FROM journaux WHERE entreprise_id = ${req.entrepriseId} AND type = 'achats' LIMIT 1
    `);
    
    let journal = journalResult.rows?.[0];
    let journalId = journal?.id;
    
    // Créer un journal achats si n'existe pas
    if (!journalId) {
      const newJournal = await db.execute(sql`
        INSERT INTO journaux (entreprise_id, code, nom, type)
        VALUES (${req.entrepriseId}, 'AC', 'Journal des Achats', 'achats')
        RETURNING id, code, type
      `);
      journal = newJournal.rows[0];
      journalId = journal.id;
    }

    // Comptes définis par l'entreprise : rôles « stock » et
    // « factures fournisseurs non parvenues » en plan personnalisé,
    // défauts SYSCOHADA 31 / 408 sinon (audit 11 déc. 2026 : ce chemin
    // contournait auparavant les correspondances avec LIKE '31%'/'408%').
    let compteStockId = (await getCompteByNumero(req.entrepriseId, '31', db, 'stock'))?.id;
    let comptePontId = (await getCompteByNumero(req.entrepriseId, '408', db, 'supplier_pending'))?.id;

    // Créer les comptes par défaut s'ils n'existent pas (plan SYSCOHADA
    // uniquement : en plan personnalisé, l'absence de correspondance lève
    // une erreur explicite ci-dessus au lieu d'imposer un code)
    if (!compteStockId) {
      const newCompte = await db.execute(sql`
        INSERT INTO comptes_comptables (entreprise_id, numero, intitule, classe, type) 
        VALUES (${req.entrepriseId}, '311', 'Stock de marchandises', '3', 'actif') RETURNING id
      `);
      compteStockId = newCompte.rows[0].id;
    }
    
    if (!comptePontId) {
      const newCompte = await db.execute(sql`
        INSERT INTO comptes_comptables (entreprise_id, numero, intitule, classe, type) 
        VALUES (${req.entrepriseId}, '408', 'Fournisseurs - Factures non parvenues', '4', 'passif') RETURNING id
      `);
      comptePontId = newCompte.rows[0].id;
    }

    const numeroPiece = `RECEPTION-${bon.numero || bonId}`;
    const montantReceptionEstime = Number(bon.total_ht || 0) + totalLogistiqueEstimee;
    const ecritureId = await db.transaction(async (tx) => {
      const numeroEcriture = await generateNumeroEcriture(
        req.entrepriseId,
        journal,
        bon.date_reception,
        tx
      );
      const ecritureResult = await tx.execute(sql`
        INSERT INTO ecritures
          (entreprise_id, journal_id, numero_ecriture, numero_piece, date_ecriture, libelle, valide)
        VALUES
          (${req.entrepriseId}, ${journalId}, ${numeroEcriture}, ${numeroPiece}, ${bon.date_reception},
           ${'Réception marchandises ' + bon.numero}, TRUE)
        RETURNING id
      `);
      const createdId = ecritureResult.rows[0].id;

      await tx.execute(sql`
        INSERT INTO lignes_ecriture (entreprise_id, ecriture_id, compte_comptable_id, libelle, debit, credit)
        VALUES (${req.entrepriseId}, ${createdId}, ${compteStockId}, ${'Entrée stock ' + bon.numero},
          ${montantReceptionEstime}, 0)
      `);
      await tx.execute(sql`
        INSERT INTO lignes_ecriture (entreprise_id, ecriture_id, compte_comptable_id, libelle, debit, credit)
        VALUES (${req.entrepriseId}, ${createdId}, ${comptePontId}, ${'Stock non facturé ' + bon.numero},
          0, ${montantReceptionEstime})
      `);
      return createdId;
    });

    // 4. Créer les enregistrements stock_pending pour chaque ligne
    for (const ligne of lignes) {
      const valeurEstimee = parseFloat(ligne.quantite_recue) * parseFloat(ligne.prix_unitaire_estime || 0);
      await db.execute(sql`
        INSERT INTO stock_pending (entreprise_id, bon_reception_id, ligne_reception_id, produit_id, fournisseur_id, quantite_pending, prix_estime, valeur_estimee, date_reception, entrepot_id, statut)
        VALUES (${req.entrepriseId}, ${bonId}, ${ligne.id}, ${ligne.produit_id}, ${bon.fournisseur_id}, ${ligne.quantite_recue}, ${ligne.prix_unitaire_estime || 0}, ${valeurEstimee}, ${bon.date_reception}, ${bon.entrepot_id}, 'pending')
      `);
    }

    // 5. Créer les enregistrements logistique_pending si commande d'achat associée
    if (bon.commande_achat_id) {
      for (const cout of coutsLogistiquesEstimes) {
        await db.execute(sql`
          INSERT INTO logistique_pending (entreprise_id, bon_reception_id, commande_achat_id, fournisseur_id, type, description, montant_estime, date_reception, statut)
          VALUES (${req.entrepriseId}, ${bonId}, ${bon.commande_achat_id}, ${bon.fournisseur_id}, ${cout.type}, ${cout.description}, ${cout.montant}, ${bon.date_reception}, 'pending')
        `);
      }
    }

    // 6. Mettre à jour le bon de réception
    await db.execute(sql`
      UPDATE bons_reception 
      SET statut = 'validee', ecriture_stock_id = ${ecritureId}, updated_at = NOW()
      WHERE id = ${bonId}
    `);

    // Audit
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'UPDATE',
      table: 'bons_reception',
      recordId: bonId,
      nouvelleValeur: { statut: 'validee', ecritureId },
      description: `Bon de réception validé: ${bon.numero}`
    });

    res.json({ 
      message: 'Bon de réception validé avec succès',
      ecritureId,
      details: {
        stockMouvements: lignes.length,
        ecritureComptable: numeroPiece,
        totalHT: bon.total_ht,
        poidsTotalKg: repartitionLogistiqueEstimee.totalWeightKg,
        fraisLogistiquesAlloues: allocationsLogistiquesEstimees.reduce((sum, amount) => sum + amount, 0),
      }
    });
  } catch (error) {
    console.error('Erreur validation réception:', error);
    markClosedFiscalPeriodConflict(error);
    res.status(error.status || error.statusCode || 500).json({ error: error.message });
  }
});

// Supprimer un bon de réception (uniquement brouillon)
router.delete('/receptions/:id', async (req, res) => {
  try {
    const bonId = parseInt(req.params.id);
    
    const bonResult = await db.execute(sql`
      SELECT * FROM bons_reception WHERE id = ${bonId} AND entreprise_id = ${req.entrepriseId}
    `);
    
    if (!bonResult.rows?.length) {
      return res.status(404).json({ error: 'Bon de réception non trouvé' });
    }
    
    if (bonResult.rows[0].statut !== 'brouillon') {
      return res.status(400).json({ error: 'Seuls les bons en préparation peuvent être supprimés' });
    }

    // Supprimer les lignes puis le bon
    await db.execute(sql`DELETE FROM lignes_reception WHERE bon_reception_id = ${bonId}`);
    await db.execute(sql`DELETE FROM bons_reception WHERE id = ${bonId}`);

    res.json({ message: 'Bon de réception supprimé' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Réceptions en attente de facturation
router.get('/receptions/en-attente-facturation', async (req, res) => {
  try {
    const result = await db.execute(sql`
      SELECT br.*, f.raison_sociale as fournisseur_nom
      FROM bons_reception br
      LEFT JOIN fournisseurs f ON br.fournisseur_id = f.id
      WHERE br.entreprise_id = ${req.entrepriseId} 
        AND br.statut = 'validee' 
        AND br.facture_achat_id IS NULL
      ORDER BY br.date_reception ASC
    `);
    res.json(result.rows || []);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// RAPPORTS D'INVENTAIRE
// ==========================================

// Rapport état des stocks
router.get('/rapports/etat-stocks', async (req, res) => {
  try {
    // Quantité totale = stock du produit (source de vérité des ventes) ;
    // valeur = couches de valorisation restantes quand elles existent
    // (exacte en FIFO, sans multiplier un coût moyen arrondi : 15 x
    // 1 266,67 = 19 000,05 au lieu de 19 000), repli quantité x coût
    // moyen. Le disponible par entrepôt est plafonné au stock réel pour
    // ne jamais afficher plus que ce qui existe.
    const result = await db.execute(sql`
      SELECT
        p.id, p.reference, p.nom, p.unite_mesure, p.prix_achat, p.cout_moyen, p.prix_vente,
        COALESCE(p.quantite, 0) as quantite_totale,
        LEAST(
          COALESCE(NULLIF(spe_totals.disponible, 0), p.quantite, 0),
          COALESCE(p.quantite, 0)
        ) as quantite_disponible,
        COALESCE(spe_totals.reservee, 0) as quantite_reservee,
        COALESCE(
          vs_totals.valeur,
          COALESCE(p.quantite, 0) * COALESCE(p.cout_moyen, 0)
        ) as valeur_stock,
        c.nom as categorie_nom
      FROM produits p
      LEFT JOIN (
        SELECT entreprise_id, produit_id,
          SUM(quantite_disponible) as disponible,
          SUM(quantite_reservee) as reservee
        FROM stock_par_entrepot
        GROUP BY entreprise_id, produit_id
      ) spe_totals
        ON spe_totals.entreprise_id = p.entreprise_id
       AND spe_totals.produit_id = p.id
      LEFT JOIN (
        SELECT entreprise_id, produit_id, SUM(cout_total) as valeur
        FROM valorisations_stock
        WHERE quantite > 0
        GROUP BY entreprise_id, produit_id
      ) vs_totals
        ON vs_totals.entreprise_id = p.entreprise_id
       AND vs_totals.produit_id = p.id
      LEFT JOIN categories_stock c ON p.categorie_id = c.id AND c.entreprise_id = p.entreprise_id
      WHERE p.entreprise_id = ${req.entrepriseId} AND p.actif = true
      ORDER BY p.nom
    `);
    
    const produits = result.rows || [];
    const totalValeur = produits.reduce((sum, p) => sum + parseFloat(p.valeur_stock || 0), 0);
    
    res.json({ produits, totalValeur });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Rapport valorisation des stocks
router.get('/rapports/valorisation', async (req, res) => {
  try {
    const { methode = 'CMP' } = req.query;
    
    const result = await db.execute(sql`
      SELECT 
        p.id, p.reference, p.nom, p.valorisation_method,
        COALESCE(NULLIF(vs_totals.quantite, 0), p.quantite, 0) as quantite,
        COALESCE(vs_totals.valeur / NULLIF(vs_totals.quantite, 0), p.cout_moyen, 0) as cout_unitaire,
        COALESCE(
          vs_totals.valeur,
          COALESCE(p.quantite, 0) * COALESCE(p.cout_moyen, 0)
        ) as valeur_totale
      FROM produits p
      LEFT JOIN (
        SELECT entreprise_id, produit_id,
          SUM(quantite) as quantite,
          SUM(cout_total) as valeur
        FROM valorisations_stock
        WHERE quantite > 0
        GROUP BY entreprise_id, produit_id
      ) vs_totals
        ON vs_totals.entreprise_id = p.entreprise_id
       AND vs_totals.produit_id = p.id
      WHERE p.entreprise_id = ${req.entrepriseId}
        AND p.actif = true
        AND COALESCE(NULLIF(vs_totals.quantite, 0), p.quantite, 0) > 0
      ORDER BY p.nom
    `);
    
    const produits = result.rows || [];
    const totalValorisation = produits.reduce((sum, p) => sum + parseFloat(p.valeur_totale || 0), 0);
    
    res.json({ produits, totalValorisation, methode });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Helper: Sanitize date (remove query string artifacts)
function sanitizeDate(dateStr) {
  if (!dateStr) return null;
  const cleaned = dateStr.split('?')[0].trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return null;
  return cleaned;
}

// Helper: Sanitize integer ID
function sanitizeInt(val) {
  if (!val) return null;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? null : parsed;
}

// Liste des inventaires tournants (onglet Inventaires) avec leurs lignes
// (quantité système / quantité comptée / écart) et leur entrepôt.
router.get('/inventaires', async (req, res) => {
  try {
    const inventaires = await db.select({
      id: inventairesTournants.id,
      numero: inventairesTournants.numero,
      dateDebut: inventairesTournants.dateDebut,
      dateFin: inventairesTournants.dateFin,
      statut: inventairesTournants.statut,
      entrepotNom: entrepots.nom,
      userNom: users.nom,
      userPrenom: users.prenom,
    }).from(inventairesTournants)
      .leftJoin(entrepots, eq(inventairesTournants.entrepotId, entrepots.id))
      .leftJoin(users, eq(inventairesTournants.userId, users.id))
      .where(eq(inventairesTournants.entrepriseId, req.entrepriseId))
      .orderBy(desc(inventairesTournants.dateDebut), desc(inventairesTournants.id));
    if (!inventaires.length) return res.json([]);
    // Coût unitaire de l'écart : celui du mouvement d'ajustement lié
    // (référence = numéro d'inventaire), repli sur le coût moyen actuel
    // du produit. Valeur de l'écart = écart signé x coût unitaire.
    const lignes = await db.select({
      inventaireId: lignInventairesTournants.inventaireId,
      produitNom: produits.nom,
      produitReference: produits.reference,
      quantiteSysteme: lignInventairesTournants.quantiteSysteme,
      quantiteComptee: lignInventairesTournants.quantiteComptee,
      ecart: lignInventairesTournants.ecart,
      coutUnitaire: sql`COALESCE(${mouvementsStock.prixUnitaire}, ${produits.coutMoyen})`,
    }).from(lignInventairesTournants)
      .leftJoin(produits, eq(lignInventairesTournants.produitId, produits.id))
      .leftJoin(inventairesTournants, eq(lignInventairesTournants.inventaireId, inventairesTournants.id))
      .leftJoin(mouvementsStock, and(
        eq(mouvementsStock.entrepriseId, req.entrepriseId),
        eq(mouvementsStock.produitId, lignInventairesTournants.produitId),
        eq(mouvementsStock.type, 'ajustement'),
        eq(mouvementsStock.reference, inventairesTournants.numero),
      ))
      .where(inArray(lignInventairesTournants.inventaireId, inventaires.map((inv) => inv.id)))
      .orderBy(lignInventairesTournants.id);
    const lignesParInventaire = new Map();
    for (const ligne of lignes) {
      const liste = lignesParInventaire.get(ligne.inventaireId) || [];
      liste.push({
        ...ligne,
        valeurEcart: Math.round(Number(ligne.ecart || 0) * Number(ligne.coutUnitaire || 0) * 100) / 100,
      });
      lignesParInventaire.set(ligne.inventaireId, liste);
    }
    res.json(inventaires.map((inv) => ({ ...inv, lignes: lignesParInventaire.get(inv.id) || [] })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Rapport mouvements de stock
router.get('/rapports/mouvements', async (req, res) => {
  try {
    const dateDebut = sanitizeDate(req.query.dateDebut);
    const dateFin = sanitizeDate(req.query.dateFin);
    const produitId = sanitizeInt(req.query.produitId);
    const type = req.query.type ? req.query.type.split('?')[0].trim() : null;
    const entrepotId = sanitizeInt(req.query.entrepotId);
    const entrepriseId = sanitizeInt(req.entrepriseId);
    
    // Construire la requête avec sql template literals (sécurisé)
    // Lot du 4 déc. 2026 : jointure entrepôt + id utilisateur (le journal
    // et l'historique produit affichent qui a fait chaque mouvement).
    let query = sql`
      SELECT ms.*, p.nom as produit_nom, p.reference as produit_reference,
             u.nom as user_nom, u.prenom as user_prenom,
             e.nom as entrepot_nom
      FROM mouvements_stock ms
      LEFT JOIN produits p ON ms.produit_id = p.id
      LEFT JOIN users u ON ms.user_id = u.id
      LEFT JOIN entrepots e ON ms.entrepot_id = e.id
      WHERE ms.entreprise_id = ${entrepriseId}
    `;
    
    if (dateDebut) {
      query = sql`${query} AND ms.created_at >= ${dateDebut}`;
    }
    if (dateFin) {
      query = sql`${query} AND ms.created_at <= ${dateFin}::date + interval '1 day'`;
    }
    if (produitId) {
      query = sql`${query} AND ms.produit_id = ${produitId}`;
    }
    if (type) {
      query = sql`${query} AND ms.type = ${type}`;
    }
    if (entrepotId) {
      query = sql`${query} AND ms.entrepot_id = ${entrepotId}`;
    }
    
    query = sql`${query} ORDER BY ms.created_at DESC LIMIT 500`;
    
    const result = await db.execute(query);
    
    res.json(result.rows || []);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ==========================================
// RAPPORTS STOCK NON FACTURÉ & COÛTS LOGISTIQUES
// ==========================================

// Rapport stock non facturé (pending)
router.get('/rapports/stock-non-facture', async (req, res) => {
  try {
    const fournisseurId = sanitizeInt(req.query.fournisseurId);
    const produitId = sanitizeInt(req.query.produitId);
    const dateDebut = sanitizeDate(req.query.dateDebut);
    const dateFin = sanitizeDate(req.query.dateFin);
    const entrepriseId = sanitizeInt(req.entrepriseId);
    
    // Construire la requête avec sql template literals (sécurisé)
    let query = sql`
      SELECT 
        sp.*,
        p.reference as produit_reference, p.nom as produit_nom,
        f.raison_sociale as fournisseur_nom,
        br.numero as reception_numero,
        br.commande_achat_id,
        ca.numero_commande as commande_numero,
        e.nom as entrepot_nom
      FROM stock_pending sp
      LEFT JOIN produits p ON sp.produit_id = p.id
      LEFT JOIN fournisseurs f ON sp.fournisseur_id = f.id
      LEFT JOIN bons_reception br ON sp.bon_reception_id = br.id
      LEFT JOIN commandes_achat ca ON br.commande_achat_id = ca.id
      LEFT JOIN entrepots e ON sp.entrepot_id = e.id
      WHERE sp.entreprise_id = ${entrepriseId} AND sp.statut = 'pending'
    `;
    
    if (fournisseurId) {
      query = sql`${query} AND sp.fournisseur_id = ${fournisseurId}`;
    }
    if (produitId) {
      query = sql`${query} AND sp.produit_id = ${produitId}`;
    }
    if (dateDebut) {
      query = sql`${query} AND sp.date_reception >= ${dateDebut}`;
    }
    if (dateFin) {
      query = sql`${query} AND sp.date_reception <= ${dateFin}`;
    }
    
    query = sql`${query} ORDER BY sp.date_reception DESC`;
    
    const result = await db.execute(query);
    
    const items = result.rows || [];
    const totalQuantite = items.reduce((sum, i) => sum + parseFloat(i.quantite_pending || 0), 0);
    const totalValeur = items.reduce((sum, i) => sum + parseFloat(i.valeur_estimee || 0), 0);
    
    // Résumé par fournisseur
    const parFournisseur = {};
    for (const item of items) {
      const key = item.fournisseur_id;
      if (!parFournisseur[key]) {
        parFournisseur[key] = { fournisseurId: key, nom: item.fournisseur_nom, quantite: 0, valeur: 0, lignes: 0 };
      }
      parFournisseur[key].quantite += parseFloat(item.quantite_pending || 0);
      parFournisseur[key].valeur += parseFloat(item.valeur_estimee || 0);
      parFournisseur[key].lignes++;
    }
    
    res.json({ 
      items, 
      totaux: { quantite: totalQuantite, valeur: totalValeur, lignes: items.length },
      parFournisseur: Object.values(parFournisseur)
    });
  } catch (error) {
    console.error('Erreur rapport stock non facturé:', error);
    res.status(500).json({ error: error.message });
  }
});

// Rapport coûts logistiques non facturés (pending)
router.get('/rapports/logistique-non-facturee', async (req, res) => {
  try {
    const fournisseurId = sanitizeInt(req.query.fournisseurId);
    const type = req.query.type ? req.query.type.split('?')[0].trim() : null;
    const dateDebut = sanitizeDate(req.query.dateDebut);
    const dateFin = sanitizeDate(req.query.dateFin);
    const entrepriseId = sanitizeInt(req.entrepriseId);
    
    // Construire la requête avec sql template literals (sécurisé)
    let query = sql`
      SELECT 
        lp.*,
        f.raison_sociale as fournisseur_nom,
        br.numero as reception_numero,
        ca.numero_commande as commande_numero
      FROM logistique_pending lp
      LEFT JOIN fournisseurs f ON lp.fournisseur_id = f.id
      LEFT JOIN bons_reception br ON lp.bon_reception_id = br.id
      LEFT JOIN commandes_achat ca ON lp.commande_achat_id = ca.id
      WHERE lp.entreprise_id = ${entrepriseId} AND lp.statut = 'pending'
    `;
    
    if (fournisseurId) {
      query = sql`${query} AND lp.fournisseur_id = ${fournisseurId}`;
    }
    if (type) {
      query = sql`${query} AND lp.type = ${type}`;
    }
    if (dateDebut) {
      query = sql`${query} AND lp.date_reception >= ${dateDebut}`;
    }
    if (dateFin) {
      query = sql`${query} AND lp.date_reception <= ${dateFin}`;
    }
    
    query = sql`${query} ORDER BY lp.date_reception DESC`;
    
    const result = await db.execute(query);
    
    const items = result.rows || [];
    const totalMontant = items.reduce((sum, i) => sum + parseFloat(i.montant_estime || 0), 0);
    
    // Résumé par type
    const parType = {};
    for (const item of items) {
      const key = item.type;
      if (!parType[key]) {
        parType[key] = { type: key, montant: 0, lignes: 0 };
      }
      parType[key].montant += parseFloat(item.montant_estime || 0);
      parType[key].lignes++;
    }
    
    // Résumé par fournisseur
    const parFournisseur = {};
    for (const item of items) {
      const key = item.fournisseur_id;
      if (!parFournisseur[key]) {
        parFournisseur[key] = { fournisseurId: key, nom: item.fournisseur_nom, montant: 0, lignes: 0 };
      }
      parFournisseur[key].montant += parseFloat(item.montant_estime || 0);
      parFournisseur[key].lignes++;
    }
    
    res.json({ 
      items, 
      totaux: { montant: totalMontant, lignes: items.length },
      parType: Object.values(parType),
      parFournisseur: Object.values(parFournisseur)
    });
  } catch (error) {
    console.error('Erreur rapport logistique non facturée:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
