import { Router } from 'express';
import multer from 'multer';
import { db } from '../db.js';
import { transactionsTresorerie, comptesBancaires, factures, facturesAchat, comptesComptables, rapprochementsBancaires, importsRelevesBancaires, lignesReleveBancaire } from '../schema.js';
import { eq, and, like, inArray, or, ne, notInArray, between, sql, desc } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import { synchroniserTransactionDepuisEcriture } from '../services/treasuryJournalSync.js';
import {
  parseReleveBancaireCsv,
  propositionsPourLigne,
  calculerSoldeRapproche,
  montantSigneTransaction,
  FENETRE_JOURS_PROPOSITION,
} from '../services/rapprochementBancaire.js';

const uploadReleve = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const router = Router();

// GET solde caisse + banque avec solde initial
router.get('/comptes', async (req, res) => {
  try {
    const comptes = await db.select().from(comptesBancaires)
      .where(eq(comptesBancaires.entrepriseId, req.entrepriseId));
    
    // Soldes agrégés en UNE requête (vitesse, 16 déc. 2026). Avant :
    // tous les mouvements de chaque compte relus ligne à ligne (N+1).
    const agregats = comptes.length ? await db.select({
      compteBancaireId: transactionsTresorerie.compteBancaireId,
      mouvementsCount: sql`COUNT(*)::int`,
      net: sql`COALESCE(SUM(CASE
        WHEN ${transactionsTresorerie.type} = 'encaissement' THEN ${transactionsTresorerie.montant}
        WHEN ${transactionsTresorerie.type} = 'decaissement' THEN -${transactionsTresorerie.montant}
        ELSE 0 END), 0)`,
    }).from(transactionsTresorerie)
      .where(and(
        inArray(transactionsTresorerie.compteBancaireId, comptes.map((c) => c.id)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
      ))
      .groupBy(transactionsTresorerie.compteBancaireId) : [];
    const parCompte = new Map(agregats.map((row) => [row.compteBancaireId, row]));
    const comptesAvecMouvements = comptes.map((compte) => {
      const agregat = parCompte.get(compte.id);
      return {
        ...compte,
        soldeInitial: parseFloat(compte.soldeInitial || 0),
        soldeActuel: parseFloat(compte.soldeInitial || 0) + parseFloat(agregat?.net || 0),
        mouvementsCount: Number(agregat?.mouvementsCount || 0),
      };
    });
    
    res.json(comptesAvecMouvements);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET mouvements trésorerie par catégorie
router.get('/mouvements', async (req, res) => {
  try {
    const mouvements = await db.select().from(transactionsTresorerie)
      .where(eq(transactionsTresorerie.entrepriseId, req.entrepriseId));
    res.json(mouvements);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET encaissements
router.get('/encaissements', async (req, res) => {
  try {
    const encaissements = await db.select().from(transactionsTresorerie)
      .where(and(
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        eq(transactionsTresorerie.type, 'encaissement')
      ));
    
    const total = encaissements.reduce((sum, e) => sum + parseFloat(e.montant || 0), 0);
    res.json({ encaissements, total });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET décaissements
router.get('/decaissements', async (req, res) => {
  try {
    const decaissements = await db.select().from(transactionsTresorerie)
      .where(and(
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        eq(transactionsTresorerie.type, 'decaissement')
      ));
    
    const total = decaissements.reduce((sum, d) => sum + parseFloat(d.montant || 0), 0);
    res.json({ decaissements, total });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET catégories de flux
router.get('/categories', async (req, res) => {
  try {
    const categories = [
      { id: 1, nom: 'Ventes', icon: '💰', color: '#28a745' },
      { id: 2, nom: 'Charges', icon: '💸', color: '#dc3545' },
      { id: 3, nom: 'Salaires', icon: '👨‍💼', color: '#007bff' },
      { id: 4, nom: 'Taxes', icon: '🏛️', color: '#ffc107' },
      { id: 5, nom: 'Investissements', icon: '🏗️', color: '#6f42c1' },
      { id: 6, nom: 'Financement', icon: '🏦', color: '#17a2b8' }
    ];
    res.json(categories);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET prévisions: flux futurs, échéances fournisseur, factures à venir
router.get('/previsions', async (req, res) => {
  try {
    const { periode } = req.query;
    
    const joursProj = parseInt(periode) || 30;
    const dateAujourdhui = new Date();
    dateAujourdhui.setHours(0, 0, 0, 0);
    const dateLimite = new Date(dateAujourdhui);
    dateLimite.setDate(dateLimite.getDate() + joursProj);
    
    const comptesData = await db.select().from(comptesBancaires)
      .where(and(
        eq(comptesBancaires.entrepriseId, req.entrepriseId),
        eq(comptesBancaires.actif, true)
      ));
    
    const mouvementsData = await db.select().from(transactionsTresorerie)
      .where(eq(transactionsTresorerie.entrepriseId, req.entrepriseId));
    
    let soldeActuel = 0;
    comptesData.forEach(compte => {
      const mouvements = mouvementsData.filter(m => m.compteBancaireId === compte.id);
      let soldeCompte = parseFloat(compte.soldeInitial || 0);
      mouvements.forEach(m => {
        if (m.type === 'encaissement') {
          soldeCompte += parseFloat(m.montant || 0);
        } else if (m.type === 'decaissement') {
          soldeCompte -= parseFloat(m.montant || 0);
        }
      });
      soldeActuel += soldeCompte;
    });
    
    const facturesClients = await db.select().from(factures)
      .where(and(
        eq(factures.entrepriseId, req.entrepriseId),
        notInArray(factures.statut, ['payee', 'annulee', 'brouillon'])
      ));
    
    const totalCreances = facturesClients.reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
    
    const facturesFournisseurs = await db.select().from(facturesAchat)
      .where(and(
        eq(facturesAchat.entrepriseId, req.entrepriseId),
        notInArray(facturesAchat.statut, ['payee', 'annulee', 'brouillon'])
      ));
    
    const totalDettes = facturesFournisseurs.reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
    
    const soldePrevu = soldeActuel + totalCreances - totalDettes;
    
    const projectionParSemaine = [];
    const nbSemaines = Math.ceil(joursProj / 7);
    
    for (let semaine = 1; semaine <= nbSemaines; semaine++) {
      const debutSemaine = new Date(dateAujourdhui);
      debutSemaine.setDate(debutSemaine.getDate() + (semaine - 1) * 7);
      const finSemaine = new Date(debutSemaine);
      finSemaine.setDate(finSemaine.getDate() + 6);
      
      const encaissementsSemaine = facturesClients
        .filter(f => {
          if (!f.dateEcheance) return false;
          const echeance = new Date(f.dateEcheance);
          return echeance >= debutSemaine && echeance <= finSemaine;
        })
        .reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
      
      const decaissementsSemaine = facturesFournisseurs
        .filter(f => {
          if (!f.dateEcheance) return false;
          const echeance = new Date(f.dateEcheance);
          return echeance >= debutSemaine && echeance <= finSemaine;
        })
        .reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
      
      const encaissementsCumules = facturesClients
        .filter(f => {
          if (!f.dateEcheance) return true;
          const echeance = new Date(f.dateEcheance);
          return echeance <= finSemaine;
        })
        .reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
      
      const decaissementsCumules = facturesFournisseurs
        .filter(f => {
          if (!f.dateEcheance) return true;
          const echeance = new Date(f.dateEcheance);
          return echeance <= finSemaine;
        })
        .reduce((sum, f) => sum + parseFloat(f.montantTTC || 0), 0);
      
      const soldeSemaine = soldeActuel + encaissementsCumules - decaissementsCumules;
      
      projectionParSemaine.push({
        semaine,
        periode: `Semaine ${semaine} (${debutSemaine.toLocaleDateString('fr-FR')} - ${finSemaine.toLocaleDateString('fr-FR')})`,
        encaissements: encaissementsSemaine,
        decaissements: decaissementsSemaine,
        soldePrevu: soldeSemaine
      });
    }
    
    res.json({
      soldeActuel,
      soldePrevu,
      periode: joursProj,
      creances: {
        total: totalCreances,
        count: facturesClients.length,
        factures: facturesClients.map(f => ({
          id: f.id,
          numero: f.numeroFacture,
          montant: parseFloat(f.montantTTC || 0),
          dateEcheance: f.dateEcheance,
          clientId: f.clientId
        }))
      },
      dettes: {
        total: totalDettes,
        count: facturesFournisseurs.length,
        factures: facturesFournisseurs.map(f => ({
          id: f.id,
          numero: f.numeroFacture,
          montant: parseFloat(f.montantTTC || 0),
          dateEcheance: f.dateEcheance,
          fournisseurId: f.fournisseurId
        }))
      },
      projection: projectionParSemaine,
      variation: soldePrevu - soldeActuel
    });
  } catch (err) {
    console.error('Erreur prévisions:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST créer un compte bancaire
router.post('/comptes/create', async (req, res) => {
  try {
    const { nomCompte, numeroCompte, banque, soldeInitial, type, compteComptableId } = req.body;

    if (compteComptableId) {
      const compteExists = await db.select().from(comptesComptables)
        .where(and(
          eq(comptesComptables.id, parseInt(compteComptableId)),
          eq(comptesComptables.entrepriseId, req.entrepriseId)
        ))
        .limit(1);
      
      if (compteExists.length === 0) {
        return res.status(400).json({ 
          error: 'Le compte comptable sélectionné n\'appartient pas à votre entreprise' 
        });
      }
    }

    const newCompte = await db.transaction(async (tx) => {
      const [created] = await tx.insert(comptesBancaires).values({
        entrepriseId: req.entrepriseId,
        nomCompte,
        numeroCompte,
        banque,
        soldeInitial: soldeInitial || '0',
        soldeActuel: soldeInitial || '0',
        type: type || 'banque',
        compteComptableId: compteComptableId ? parseInt(compteComptableId) : null,
        actif: true
      }).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'comptes_bancaires',
        recordId: created.id,
        nouvelleValeur: created,
        description: `Compte de trésorerie créé: ${created.nomCompte}`,
        executor: tx,
        required: true
      });
      return created;
    });

    res.status(201).json(newCompte);
  } catch (err) {
    console.error('Erreur création compte bancaire:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/transactions/synchroniser-ecriture/:ecritureId', async (req, res) => {
  try {
    const ecritureId = Number(req.params.ecritureId);
    if (!Number.isSafeInteger(ecritureId) || ecritureId <= 0) {
      return res.status(400).json({ error: 'Identifiant d’écriture invalide.' });
    }

    const result = await db.transaction((tx) => synchroniserTransactionDepuisEcriture({
      entrepriseId: req.entrepriseId,
      ecritureId,
      auditInfo: extractAuditInfo(req),
      executor: tx,
    }));

    if (result.skipped) return res.status(409).json({ error: result.skipped });
    return res.status(result.created ? 201 : 200).json({
      transaction: result.transaction,
      transactions: result.transactions || [],
      alreadySynchronized: Boolean(result.alreadySynchronized),
    });
  } catch (err) {
    console.error('Erreur de synchronisation trésorerie/comptabilité:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// PUT modifier un compte bancaire
router.put('/comptes/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { nomCompte, numeroCompte, banque, type, compteComptableId, actif } = req.body;

    if (compteComptableId) {
      const compteExists = await db.select().from(comptesComptables)
        .where(and(
          eq(comptesComptables.id, parseInt(compteComptableId)),
          eq(comptesComptables.entrepriseId, req.entrepriseId)
        ))
        .limit(1);
      
      if (compteExists.length === 0) {
        return res.status(400).json({ 
          error: 'Le compte comptable sélectionné n\'appartient pas à votre entreprise' 
        });
      }
    }

    const updated = await db.transaction(async (tx) => {
      const [previous] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, parseInt(id)),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!previous) return null;
      const [current] = await tx.update(comptesBancaires).set({
        nomCompte,
        numeroCompte,
        banque,
        type,
        compteComptableId: compteComptableId ? parseInt(compteComptableId) : null,
        actif,
        updatedAt: new Date()
      }).where(and(
        eq(comptesBancaires.id, parseInt(id)),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'comptes_bancaires',
        recordId: current.id,
        ancienneValeur: previous,
        nouvelleValeur: current,
        description: `Compte de trésorerie modifié: ${current.nomCompte}`,
        executor: tx,
        required: true
      });
      return current;
    });

    if (!updated) return res.status(404).json({ error: 'Compte bancaire introuvable ou non autorisé' });
    res.json(updated);
  } catch (err) {
    console.error('Erreur modification compte bancaire:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE supprimer un compte bancaire
router.delete('/comptes/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const result = await db.transaction(async (tx) => {
      const [account] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, parseInt(id)),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!account) return { status: 404, error: 'Compte bancaire introuvable ou non autorisé' };

      const [transaction] = await tx.select({ id: transactionsTresorerie.id }).from(transactionsTresorerie)
        .where(and(
          eq(transactionsTresorerie.compteBancaireId, parseInt(id)),
          eq(transactionsTresorerie.entrepriseId, req.entrepriseId)
        )).limit(1);
      if (transaction) {
        return { status: 400, error: 'Impossible de supprimer ce compte car il contient des transactions. Désactivez-le plutôt.' };
      }

      await logAudit({
        ...extractAuditInfo(req),
        action: 'DELETE',
        table: 'comptes_bancaires',
        recordId: account.id,
        ancienneValeur: account,
        description: `Compte de trésorerie supprimé: ${account.nomCompte}`,
        executor: tx,
        required: true
      });
      await tx.delete(comptesBancaires).where(and(
        eq(comptesBancaires.id, account.id),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      ));
      return { status: 200 };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    res.json({ message: 'Compte supprimé avec succès' });
  } catch (err) {
    console.error('Erreur suppression compte bancaire:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET comptes comptables classe 5 (trésorerie)
router.get('/comptes-comptables', async (req, res) => {
  try {
    // Aucun code bloqué : l'entreprise associe le compte de son plan
    // (classe 5 en SYSCOHADA par défaut, ou tout compte actif personnalisé).
    const comptes = await db.select().from(comptesComptables)
      .where(and(
        eq(comptesComptables.entrepriseId, req.entrepriseId),
        eq(comptesComptables.actif, true)
      ));
    
    res.json(comptes);
  } catch (err) {
    console.error('Erreur récupération comptes comptables:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// RAPPROCHEMENTS BANCAIRES
// ==========================================

// GET prévisualisation des opérations pour un rapprochement (avant création)
router.get('/rapprochements/preview', async (req, res) => {
  try {
    const { compteBancaireId, dateDebut, dateFin } = req.query;

    if (!compteBancaireId || !dateDebut || !dateFin) {
      return res.status(400).json({ error: 'compteBancaireId, dateDebut et dateFin sont requis' });
    }

    const compte = await db.select().from(comptesBancaires)
      .where(and(
        eq(comptesBancaires.id, parseInt(compteBancaireId)),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      ))
      .limit(1);

    if (compte.length === 0) {
      return res.status(404).json({ error: 'Compte bancaire non trouvé' });
    }

    const transactions = await db.select().from(transactionsTresorerie)
      .where(and(
        eq(transactionsTresorerie.compteBancaireId, parseInt(compteBancaireId)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        between(transactionsTresorerie.dateTransaction, dateDebut, dateFin)
      ))
      .orderBy(transactionsTresorerie.dateTransaction);

    let soldeComptable = parseFloat(compte[0].soldeInitial || 0);
    const toutesTransactions = await db.select().from(transactionsTresorerie)
      .where(and(
        eq(transactionsTresorerie.compteBancaireId, parseInt(compteBancaireId)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        sql`${transactionsTresorerie.dateTransaction} <= ${dateFin}`
      ));

    toutesTransactions.forEach(t => {
      if (t.type === 'encaissement') {
        soldeComptable += parseFloat(t.montant || 0);
      } else if (t.type === 'decaissement') {
        soldeComptable -= parseFloat(t.montant || 0);
      }
    });

    res.json({
      compte: compte[0],
      soldeComptable,
      transactionsCount: transactions.length,
      transactions: transactions.map(t => ({
        ...t,
        montant: parseFloat(t.montant || 0),
        type: t.type
      }))
    });
  } catch (err) {
    console.error('Erreur preview rapprochement:', err);
    res.status(500).json({ error: err.message });
  }
});

// GET tous les rapprochements bancaires
router.get('/rapprochements', async (req, res) => {
  try {
    const rapprochements = await db
      .select({
        id: rapprochementsBancaires.id,
        compteBancaireId: rapprochementsBancaires.compteBancaireId,
        nomCompte: comptesBancaires.nomCompte,
        banque: comptesBancaires.banque,
        dateRapprochement: rapprochementsBancaires.dateRapprochement,
        dateDebut: rapprochementsBancaires.dateDebut,
        dateFin: rapprochementsBancaires.dateFin,
        soldeReleve: rapprochementsBancaires.soldeReleve,
        soldeComptable: rapprochementsBancaires.soldeComptable,
        ecart: rapprochementsBancaires.ecart,
        statut: rapprochementsBancaires.statut,
        notes: rapprochementsBancaires.notes,
        createdAt: rapprochementsBancaires.createdAt,
      })
      .from(rapprochementsBancaires)
      .leftJoin(comptesBancaires, eq(rapprochementsBancaires.compteBancaireId, comptesBancaires.id))
      .where(eq(rapprochementsBancaires.entrepriseId, req.entrepriseId))
      .orderBy(rapprochementsBancaires.createdAt);

    res.json(rapprochements);
  } catch (err) {
    console.error('Erreur récupération rapprochements:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST créer un nouveau rapprochement bancaire
router.post('/rapprochements', async (req, res) => {
  try {
    const { compteBancaireId, dateDebut, dateFin, soldeReleve, notes } = req.body;

    const created = await db.transaction(async (tx) => {
      const [account] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, parseInt(compteBancaireId)),
        eq(comptesBancaires.entrepriseId, req.entrepriseId)
      )).limit(1);
      if (!account) return { status: 404, error: 'Compte bancaire non trouvé' };

      const transactions = await tx.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.compteBancaireId, parseInt(compteBancaireId)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        between(transactionsTresorerie.dateTransaction, dateDebut, dateFin)
      ));
      let soldeComptable = parseFloat(account.soldeInitial || 0);
      const toutesTransactions = await tx.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.compteBancaireId, parseInt(compteBancaireId)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        sql`${transactionsTresorerie.dateTransaction} <= ${dateFin}`
      ));
      toutesTransactions.forEach((transaction) => {
        soldeComptable += transaction.type === 'encaissement'
          ? parseFloat(transaction.montant || 0)
          : -parseFloat(transaction.montant || 0);
      });

      const ecart = parseFloat(soldeReleve) - soldeComptable;
      const [rapprochement] = await tx.insert(rapprochementsBancaires).values({
        entrepriseId: req.entrepriseId,
        compteBancaireId: parseInt(compteBancaireId),
        dateDebut,
        dateFin,
        soldeReleve: soldeReleve.toString(),
        soldeComptable: soldeComptable.toString(),
        ecart: ecart.toString(),
        statut: Math.abs(ecart) < 0.01 ? 'valide' : 'en_cours',
        notes,
        userId: req.user?.id || req.userId || null,
      }).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'rapprochements_bancaires',
        recordId: rapprochement.id,
        nouvelleValeur: rapprochement,
        description: `Rapprochement bancaire créé: compte ${account.nomCompte}`,
        executor: tx,
        required: true
      });
      return { rapprochement, transactionsCount: transactions.length };
    });

    if (created.status) return res.status(created.status).json({ error: created.error });
    res.status(201).json({ success: true, ...created });
  } catch (err) {
    console.error('Erreur création rapprochement:', err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// RAPPROCHEMENT ASSISTÉ : IMPORT CSV DU RELEVÉ (lot 5, 16 déc. 2026)
// Inclus Base et Premium. Propositions automatiques, validation manuelle
// ligne par ligne. Cloisonnement entreprise strict ; la démo lecture
// seule est refusée en écriture par la garde globale.
// ==========================================

async function resumeSoldeRapproche(executor, entrepriseId, compte, soldeReleve) {
  const pointees = await executor.select({
    id: transactionsTresorerie.id,
    type: transactionsTresorerie.type,
    montant: transactionsTresorerie.montant,
  }).from(transactionsTresorerie).where(and(
    eq(transactionsTresorerie.entrepriseId, entrepriseId),
    eq(transactionsTresorerie.compteBancaireId, compte.id),
    eq(transactionsTresorerie.rapproche, true),
  ));
  return {
    ...calculerSoldeRapproche({ soldeInitial: compte.soldeInitial, transactionsPointees: pointees, soldeReleve }),
    transactionsPointees: pointees.length,
  };
}

function decalerDate(dateIso, jours) {
  const date = new Date(`${String(dateIso).slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + jours);
  return date.toISOString().slice(0, 10);
}

// POST importer un relevé CSV (multipart « file » ou JSON { contenuCsv })
router.post('/rapprochements/imports', (req, res, next) => {
  uploadReleve.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: `Fichier de relevé illisible : ${err.message}` });
    return next();
  });
}, async (req, res) => {
  try {
    const compteBancaireId = parseInt(req.body?.compteBancaireId);
    if (!Number.isSafeInteger(compteBancaireId) || compteBancaireId <= 0) {
      return res.status(400).json({ error: 'Sélectionnez le compte bancaire du relevé.' });
    }
    const contenu = req.file?.buffer
      || (typeof req.body?.contenuCsv === 'string' && req.body.contenuCsv.trim()
        ? Buffer.from(req.body.contenuCsv, 'utf8') : null);
    if (!contenu) return res.status(400).json({ error: 'Joignez le fichier CSV du relevé bancaire.' });
    const soldeFinalBrut = req.body?.soldeFinalReleve;
    const soldeFinalReleve = soldeFinalBrut === undefined || soldeFinalBrut === null || soldeFinalBrut === ''
      ? null : Number(String(soldeFinalBrut).replace(/\s/g, '').replace(',', '.'));
    if (soldeFinalReleve !== null && !Number.isFinite(soldeFinalReleve)) {
      return res.status(400).json({ error: 'Solde final du relevé illisible.' });
    }
    const rapprochementId = req.body?.rapprochementId ? parseInt(req.body.rapprochementId) : null;

    let releve;
    try {
      releve = parseReleveBancaireCsv(contenu);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }

    const result = await db.transaction(async (tx) => {
      const [compte] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, compteBancaireId),
        eq(comptesBancaires.entrepriseId, req.entrepriseId),
      )).limit(1);
      if (!compte) return { status: 404, error: 'Compte bancaire non trouvé.' };
      if (rapprochementId) {
        const [rapprochement] = await tx.select({ id: rapprochementsBancaires.id })
          .from(rapprochementsBancaires).where(and(
            eq(rapprochementsBancaires.id, rapprochementId),
            eq(rapprochementsBancaires.entrepriseId, req.entrepriseId),
            eq(rapprochementsBancaires.compteBancaireId, compteBancaireId),
          )).limit(1);
        if (!rapprochement) return { status: 404, error: 'Rapprochement non trouvé pour ce compte.' };
      }
      const [importReleve] = await tx.insert(importsRelevesBancaires).values({
        entrepriseId: req.entrepriseId,
        compteBancaireId,
        rapprochementId,
        nomFichier: req.file?.originalname || req.body?.nomFichier || 'releve.csv',
        dateDebut: releve.dateDebut,
        dateFin: releve.dateFin,
        soldeFinalReleve: soldeFinalReleve === null ? null : soldeFinalReleve.toFixed(2),
        nombreLignes: releve.lignes.length,
        nombreErreurs: releve.erreurs.length,
        erreurs: releve.erreurs,
        statut: 'importe',
        userId: req.user?.id || req.userId || null,
      }).returning();
      const lignes = await tx.insert(lignesReleveBancaire).values(releve.lignes.map((ligne) => ({
        entrepriseId: req.entrepriseId,
        importId: importReleve.id,
        compteBancaireId,
        ligneSource: ligne.ligneSource,
        dateOperation: ligne.dateOperation,
        libelle: ligne.libelle,
        reference: ligne.reference,
        montantSigne: ligne.montantSigne.toFixed(2),
        statut: 'en_attente',
      }))).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'CREATE',
        table: 'imports_releves_bancaires',
        recordId: importReleve.id,
        nouvelleValeur: { ...importReleve, lignesImportees: lignes.length },
        description: `Relevé bancaire importé: ${importReleve.nomFichier} (${lignes.length} lignes, ${releve.erreurs.length} erreurs)`,
        executor: tx,
        required: true,
      });
      const resume = await resumeSoldeRapproche(tx, req.entrepriseId, compte, soldeFinalReleve);
      return { status: 201, importReleve, lignesImportees: lignes.length, erreurs: releve.erreurs, resume };
    });
    if (result.status !== 201) return res.status(result.status).json({ error: result.error });
    return res.status(201).json({
      success: true,
      import: result.importReleve,
      lignesImportees: result.lignesImportees,
      erreurs: result.erreurs,
      ...result.resume,
    });
  } catch (err) {
    console.error('Erreur import relevé bancaire:', err);
    return res.status(500).json({ error: err.message });
  }
});

// GET historique des imports de relevés
router.get('/rapprochements/imports', async (req, res) => {
  try {
    const conditions = [eq(importsRelevesBancaires.entrepriseId, req.entrepriseId)];
    if (req.query.compteBancaireId) {
      conditions.push(eq(importsRelevesBancaires.compteBancaireId, parseInt(req.query.compteBancaireId)));
    }
    const imports = await db.select({
      id: importsRelevesBancaires.id,
      compteBancaireId: importsRelevesBancaires.compteBancaireId,
      nomCompte: comptesBancaires.nomCompte,
      banque: comptesBancaires.banque,
      rapprochementId: importsRelevesBancaires.rapprochementId,
      nomFichier: importsRelevesBancaires.nomFichier,
      dateDebut: importsRelevesBancaires.dateDebut,
      dateFin: importsRelevesBancaires.dateFin,
      soldeFinalReleve: importsRelevesBancaires.soldeFinalReleve,
      nombreLignes: importsRelevesBancaires.nombreLignes,
      nombreErreurs: importsRelevesBancaires.nombreErreurs,
      statut: importsRelevesBancaires.statut,
      createdAt: importsRelevesBancaires.createdAt,
    }).from(importsRelevesBancaires)
      .leftJoin(comptesBancaires, eq(importsRelevesBancaires.compteBancaireId, comptesBancaires.id))
      .where(and(...conditions))
      .orderBy(desc(importsRelevesBancaires.createdAt), desc(importsRelevesBancaires.id));

    const compteurs = imports.length ? await db.select({
      importId: lignesReleveBancaire.importId,
      statut: lignesReleveBancaire.statut,
      nombre: sql`COUNT(*)::int`,
    }).from(lignesReleveBancaire).where(and(
      eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      inArray(lignesReleveBancaire.importId, imports.map((i) => i.id)),
    )).groupBy(lignesReleveBancaire.importId, lignesReleveBancaire.statut) : [];
    const parImport = new Map();
    for (const compteur of compteurs) {
      const entree = parImport.get(compteur.importId) || { enAttente: 0, validees: 0, ignorees: 0 };
      if (compteur.statut === 'validee') entree.validees = Number(compteur.nombre);
      else if (compteur.statut === 'ignoree') entree.ignorees = Number(compteur.nombre);
      else entree.enAttente = Number(compteur.nombre);
      parImport.set(compteur.importId, entree);
    }
    return res.json(imports.map((importReleve) => ({
      ...importReleve,
      ...(parImport.get(importReleve.id) || { enAttente: 0, validees: 0, ignorees: 0 }),
    })));
  } catch (err) {
    console.error('Erreur historique imports relevés:', err);
    return res.status(500).json({ error: err.message });
  }
});

// GET détail d'un import : lignes + propositions automatiques + solde rapproché
router.get('/rapprochements/imports/:id', async (req, res) => {
  try {
    const importId = parseInt(req.params.id);
    const [importReleve] = await db.select().from(importsRelevesBancaires).where(and(
      eq(importsRelevesBancaires.id, importId),
      eq(importsRelevesBancaires.entrepriseId, req.entrepriseId),
    )).limit(1);
    if (!importReleve) return res.status(404).json({ error: 'Import de relevé non trouvé.' });
    const [compte] = await db.select().from(comptesBancaires).where(and(
      eq(comptesBancaires.id, importReleve.compteBancaireId),
      eq(comptesBancaires.entrepriseId, req.entrepriseId),
    )).limit(1);

    const lignes = await db.select().from(lignesReleveBancaire).where(and(
      eq(lignesReleveBancaire.importId, importId),
      eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
    )).orderBy(lignesReleveBancaire.dateOperation, lignesReleveBancaire.id);

    // Candidates : transactions du compte non pointées, dans la fenêtre
    // de dates du relevé élargie de la fenêtre de proposition.
    const candidates = lignes.some((l) => l.statut === 'en_attente')
      ? await db.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        eq(transactionsTresorerie.compteBancaireId, importReleve.compteBancaireId),
        eq(transactionsTresorerie.rapproche, false),
        between(
          transactionsTresorerie.dateTransaction,
          decalerDate(importReleve.dateDebut, -FENETRE_JOURS_PROPOSITION),
          decalerDate(importReleve.dateFin, FENETRE_JOURS_PROPOSITION),
        ),
      ))
      : [];

    const resume = compte
      ? await resumeSoldeRapproche(db, req.entrepriseId, compte, importReleve.soldeFinalReleve)
      : { soldeRapproche: null, ecart: null, transactionsPointees: 0 };

    return res.json({
      import: importReleve,
      compte: compte ? { id: compte.id, nomCompte: compte.nomCompte, banque: compte.banque } : null,
      ...resume,
      lignes: lignes.map((ligne) => ({
        ...ligne,
        montantSigne: parseFloat(ligne.montantSigne),
        propositions: ligne.statut === 'en_attente'
          ? propositionsPourLigne(ligne, candidates).map(({ transaction, score, ecartJours }) => ({
            transactionId: transaction.id,
            dateTransaction: transaction.dateTransaction,
            description: transaction.description,
            tiersNom: transaction.tiersNom,
            numeroPiece: transaction.numeroPiece,
            type: transaction.type,
            montant: parseFloat(transaction.montant),
            montantSigne: montantSigneTransaction(transaction),
            score,
            ecartJours,
          }))
          : [],
      })),
    });
  } catch (err) {
    console.error('Erreur détail import relevé:', err);
    return res.status(500).json({ error: err.message });
  }
});

// PUT valider une ligne : pointage manuel de la transaction choisie
router.put('/rapprochements/imports/:id/lignes/:ligneId/valider', async (req, res) => {
  try {
    const importId = parseInt(req.params.id);
    const ligneId = parseInt(req.params.ligneId);
    const transactionId = parseInt(req.body?.transactionId);
    if (!Number.isSafeInteger(transactionId) || transactionId <= 0) {
      return res.status(400).json({ error: 'Choisissez la transaction à pointer pour cette ligne.' });
    }
    const result = await db.transaction(async (tx) => {
      const [importReleve] = await tx.select().from(importsRelevesBancaires).where(and(
        eq(importsRelevesBancaires.id, importId),
        eq(importsRelevesBancaires.entrepriseId, req.entrepriseId),
      )).limit(1);
      if (!importReleve) return { status: 404, error: 'Import de relevé non trouvé.' };
      const [ligne] = await tx.select().from(lignesReleveBancaire).where(and(
        eq(lignesReleveBancaire.id, ligneId),
        eq(lignesReleveBancaire.importId, importId),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      if (!ligne) return { status: 404, error: 'Ligne de relevé non trouvée.' };
      if (ligne.statut === 'validee') {
        return ligne.transactionId === transactionId
          ? { status: 200, ligne, dejaValidee: true }
          : { status: 409, error: 'Ligne déjà validée : dépointez-la avant de choisir une autre transaction.' };
      }
      if (ligne.statut === 'ignoree') {
        return { status: 409, error: 'Ligne ignorée : réactivez-la avant de la valider.' };
      }
      const [transaction] = await tx.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.id, transactionId),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        eq(transactionsTresorerie.compteBancaireId, importReleve.compteBancaireId),
      )).for('update').limit(1);
      if (!transaction) return { status: 404, error: 'Transaction non trouvée dans ce compte.' };
      if (transaction.rapproche) {
        return { status: 409, error: 'Cette transaction est déjà pointée sur une autre ligne.' };
      }
      if (Math.abs(montantSigneTransaction(transaction) - parseFloat(ligne.montantSigne)) > 0.005) {
        return { status: 400, error: 'Le montant de la transaction ne correspond pas à la ligne du relevé.' };
      }
      const [proposition] = propositionsPourLigne(ligne, [transaction], { fenetreJours: 3650 });
      const [transactionPointee] = await tx.update(transactionsTresorerie).set({
        rapproche: true,
        rapprochementId: importReleve.rapprochementId || null,
      }).where(and(
        eq(transactionsTresorerie.id, transaction.id),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
      )).returning();
      const [ligneValidee] = await tx.update(lignesReleveBancaire).set({
        statut: 'validee',
        transactionId: transaction.id,
        scoreProposition: proposition?.score ?? null,
        updatedAt: new Date(),
      }).where(and(
        eq(lignesReleveBancaire.id, ligne.id),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'lignes_releve_bancaire',
        recordId: ligneValidee.id,
        ancienneValeur: ligne,
        nouvelleValeur: ligneValidee,
        description: `Ligne de relevé validée (transaction ${transaction.id} pointée)`,
        executor: tx,
        required: true,
      });
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'transactions_tresorerie',
        recordId: transactionPointee.id,
        ancienneValeur: transaction,
        nouvelleValeur: transactionPointee,
        description: 'Transaction pointée depuis le relevé bancaire importé',
        executor: tx,
        required: true,
      });
      const [compte] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, importReleve.compteBancaireId),
        eq(comptesBancaires.entrepriseId, req.entrepriseId),
      )).limit(1);
      const resume = await resumeSoldeRapproche(tx, req.entrepriseId, compte, importReleve.soldeFinalReleve);
      return { status: 200, ligne: ligneValidee, resume };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    return res.json({ success: true, ligne: result.ligne, ...(result.resume || {}) });
  } catch (err) {
    console.error('Erreur validation ligne relevé:', err);
    return res.status(500).json({ error: err.message });
  }
});

// PUT dépointer une ligne validée (la transaction redevient libre)
router.put('/rapprochements/imports/:id/lignes/:ligneId/depointer', async (req, res) => {
  try {
    const importId = parseInt(req.params.id);
    const ligneId = parseInt(req.params.ligneId);
    const result = await db.transaction(async (tx) => {
      const [importReleve] = await tx.select().from(importsRelevesBancaires).where(and(
        eq(importsRelevesBancaires.id, importId),
        eq(importsRelevesBancaires.entrepriseId, req.entrepriseId),
      )).limit(1);
      if (!importReleve) return { status: 404, error: 'Import de relevé non trouvé.' };
      const [ligne] = await tx.select().from(lignesReleveBancaire).where(and(
        eq(lignesReleveBancaire.id, ligneId),
        eq(lignesReleveBancaire.importId, importId),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      if (!ligne) return { status: 404, error: 'Ligne de relevé non trouvée.' };
      if (ligne.statut !== 'validee' || !ligne.transactionId) {
        return { status: 409, error: 'Cette ligne n’est pas pointée.' };
      }
      const [transaction] = await tx.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.id, ligne.transactionId),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      let transactionLiberee = null;
      if (transaction) {
        [transactionLiberee] = await tx.update(transactionsTresorerie).set({
          rapproche: false,
          rapprochementId: null,
        }).where(and(
          eq(transactionsTresorerie.id, transaction.id),
          eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        )).returning();
      }
      const [ligneLiberee] = await tx.update(lignesReleveBancaire).set({
        statut: 'en_attente',
        transactionId: null,
        scoreProposition: null,
        updatedAt: new Date(),
      }).where(and(
        eq(lignesReleveBancaire.id, ligne.id),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'lignes_releve_bancaire',
        recordId: ligneLiberee.id,
        ancienneValeur: ligne,
        nouvelleValeur: ligneLiberee,
        description: 'Ligne de relevé dépointée',
        executor: tx,
        required: true,
      });
      if (transaction && transactionLiberee) {
        await logAudit({
          ...extractAuditInfo(req),
          action: 'UPDATE',
          table: 'transactions_tresorerie',
          recordId: transactionLiberee.id,
          ancienneValeur: transaction,
          nouvelleValeur: transactionLiberee,
          description: 'Transaction dépointée depuis le relevé bancaire importé',
          executor: tx,
          required: true,
        });
      }
      const [compte] = await tx.select().from(comptesBancaires).where(and(
        eq(comptesBancaires.id, importReleve.compteBancaireId),
        eq(comptesBancaires.entrepriseId, req.entrepriseId),
      )).limit(1);
      const resume = await resumeSoldeRapproche(tx, req.entrepriseId, compte, importReleve.soldeFinalReleve);
      return { status: 200, ligne: ligneLiberee, resume };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    return res.json({ success: true, ligne: result.ligne, ...result.resume });
  } catch (err) {
    console.error('Erreur dépointage ligne relevé:', err);
    return res.status(500).json({ error: err.message });
  }
});

// PUT ignorer / réactiver une ligne (sans pointage)
router.put('/rapprochements/imports/:id/lignes/:ligneId/ignorer', async (req, res) => {
  try {
    const importId = parseInt(req.params.id);
    const ligneId = parseInt(req.params.ligneId);
    const ignorer = req.body?.ignorer !== false;
    const result = await db.transaction(async (tx) => {
      const [ligne] = await tx.select().from(lignesReleveBancaire).where(and(
        eq(lignesReleveBancaire.id, ligneId),
        eq(lignesReleveBancaire.importId, importId),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).for('update').limit(1);
      if (!ligne) return { status: 404, error: 'Ligne de relevé non trouvée.' };
      if (ligne.statut === 'validee') {
        return { status: 409, error: 'Ligne validée : dépointez-la avant de l’ignorer.' };
      }
      const [ligneMaj] = await tx.update(lignesReleveBancaire).set({
        statut: ignorer ? 'ignoree' : 'en_attente',
        updatedAt: new Date(),
      }).where(and(
        eq(lignesReleveBancaire.id, ligne.id),
        eq(lignesReleveBancaire.entrepriseId, req.entrepriseId),
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'lignes_releve_bancaire',
        recordId: ligneMaj.id,
        ancienneValeur: ligne,
        nouvelleValeur: ligneMaj,
        description: ignorer ? 'Ligne de relevé ignorée' : 'Ligne de relevé réactivée',
        executor: tx,
        required: true,
      });
      return { status: 200, ligne: ligneMaj };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    return res.json({ success: true, ligne: result.ligne });
  } catch (err) {
    console.error('Erreur ignorer ligne relevé:', err);
    return res.status(500).json({ error: err.message });
  }
});

// GET un rapprochement avec ses transactions
router.get('/rapprochements/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const [rapprochement] = await db
      .select()
      .from(rapprochementsBancaires)
      .where(and(
        eq(rapprochementsBancaires.id, parseInt(id)),
        eq(rapprochementsBancaires.entrepriseId, req.entrepriseId)
      ));

    if (!rapprochement) {
      return res.status(404).json({ error: 'Rapprochement non trouvé' });
    }

    // Récupérer toutes les transactions de la période
    const transactions = await db.select().from(transactionsTresorerie)
      .where(and(
        eq(transactionsTresorerie.compteBancaireId, rapprochement.compteBancaireId),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        between(transactionsTresorerie.dateTransaction, rapprochement.dateDebut, rapprochement.dateFin)
      ))
      .orderBy(transactionsTresorerie.dateTransaction);

    res.json({
      rapprochement,
      transactions: transactions.map(t => ({
        ...t,
        montant: parseFloat(t.montant || 0),
        rapproche: t.rapproche || false,
      }))
    });
  } catch (err) {
    console.error('Erreur récupération rapprochement:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT marquer une transaction comme rapprochée
router.put('/rapprochements/:id/transactions/:transactionId', async (req, res) => {
  try {
    const { id, transactionId } = req.params;
    const { rapproche } = req.body;
    if (typeof rapproche !== 'boolean') return res.status(400).json({ error: 'Le statut de rapprochement doit être booléen.' });
    const result = await db.transaction(async (tx) => {
      const [reconciliation] = await tx.select().from(rapprochementsBancaires).where(and(
        eq(rapprochementsBancaires.id, parseInt(id)),
        eq(rapprochementsBancaires.entrepriseId, req.entrepriseId)
      )).limit(1);
      if (!reconciliation) return { status: 404, error: 'Rapprochement non trouvé.' };

      const [previous] = await tx.select().from(transactionsTresorerie).where(and(
        eq(transactionsTresorerie.id, parseInt(transactionId)),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId),
        eq(transactionsTresorerie.compteBancaireId, reconciliation.compteBancaireId)
      )).for('update').limit(1);
      if (!previous) return { status: 404, error: 'Transaction non trouvée dans ce compte.' };

      const [updated] = await tx.update(transactionsTresorerie).set({
        rapproche,
        rapprochementId: rapproche ? parseInt(id) : null
      }).where(and(
        eq(transactionsTresorerie.id, previous.id),
        eq(transactionsTresorerie.entrepriseId, req.entrepriseId)
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'transactions_tresorerie',
        recordId: updated.id,
        ancienneValeur: previous,
        nouvelleValeur: updated,
        description: `Transaction ${rapproche ? 'rapprochée' : 'déréconciliée'}`,
        executor: tx,
        required: true
      });
      return { status: 200 };
    });
    if (result.status !== 200) return res.status(result.status).json({ error: result.error });
    res.json({ success: true });
  } catch (err) {
    console.error('Erreur mise à jour transaction:', err);
    res.status(500).json({ error: err.message });
  }
});

// PUT valider un rapprochement
router.put('/rapprochements/:id/valider', async (req, res) => {
  try {
    const { id } = req.params;
    const updated = await db.transaction(async (tx) => {
      const [previous] = await tx.select().from(rapprochementsBancaires).where(and(
        eq(rapprochementsBancaires.id, parseInt(id)),
        eq(rapprochementsBancaires.entrepriseId, req.entrepriseId)
      )).for('update').limit(1);
      if (!previous) return null;
      const [current] = await tx.update(rapprochementsBancaires).set({
        statut: 'valide',
        updatedAt: new Date()
      }).where(and(
        eq(rapprochementsBancaires.id, previous.id),
        eq(rapprochementsBancaires.entrepriseId, req.entrepriseId)
      )).returning();
      await logAudit({
        ...extractAuditInfo(req),
        action: 'UPDATE',
        table: 'rapprochements_bancaires',
        recordId: current.id,
        ancienneValeur: previous,
        nouvelleValeur: current,
        description: `Rapprochement bancaire validé: ${current.id}`,
        executor: tx,
        required: true
      });
      return current;
    });
    if (!updated) return res.status(404).json({ error: 'Rapprochement non trouvé.' });
    res.json({ success: true });
  } catch (err) {
    console.error('Erreur validation rapprochement:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
