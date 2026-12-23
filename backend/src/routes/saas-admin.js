import express from 'express';
import { db } from '../db.js';
import { saasCommerciaux, saasClients, saasVentes, plansAbonnement, abonnements, facturesAbonnement, entreprises, suppressionsEntreprises } from '../schema.js';
import { eq, and, sql, desc } from 'drizzle-orm';
import {
  listPurgeCandidates,
  purgeExpiredTrials,
} from '../services/trialLifecycle.js';
import { runtimeContext } from '../runtime-context.js';
import bcrypt from 'bcryptjs';
import {
  addMonths,
  formatDateISO,
  subscriptionSaleTerms,
} from '../services/subscriptionPricing.js';
import {
  COMMISSION_RATE,
  COMMISSION_RATE_PERCENT,
  STATUT_COMMISSION,
  canTransitionCommission,
  commissionTransitionError,
  ensureCodeCourt,
  ensureCommercialSchema,
  generateCodeCourt,
} from '../services/commercialPortal.js';

const router = express.Router();

// ===========================================
// DASHBOARD SAAS ADMIN
// ===========================================

router.get('/dashboard', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const stats = await db.execute(sql`
      -- Les entreprises de démonstration (is_demo) sont exclues de tous les
      -- agrégats : elles ne sont ni des clients ni du chiffre d'affaires.
      WITH
        client_counts AS (
          SELECT
            COUNT(*) as total_clients,
            COUNT(CASE WHEN sc.statut = 'actif' THEN 1 END) as clients_actifs,
            COUNT(CASE WHEN sc.statut = 'trial' THEN 1 END) as clients_trial
          FROM saas_clients sc
          JOIN entreprises e ON e.id = sc.entreprise_id
          WHERE e.is_demo IS DISTINCT FROM true
        ),
        commercial_counts AS (
          SELECT COUNT(*) as total_commerciaux
          FROM saas_commerciaux
          WHERE actif = true
        ),
        abonnement_stats AS (
          SELECT
            COUNT(*) as total_abonnements,
            -- MRR = somme des prix mensuels des abonnements actifs EN FACTURATION.
            -- Une entreprise en période gratuite (avant date_debut_facturation)
            -- ne contribue pas au MRR ; un abonnement sans mois payé
            -- (durée ≤ mois gratuits) ne contribue jamais. Les lignes anciennes
            -- (date_debut_facturation et duree_en_mois NULL) contribuent normalement.
            COALESCE(SUM(CASE WHEN a.statut = 'actif'
              AND (a.date_debut_facturation IS NULL OR a.date_debut_facturation <= CURRENT_DATE)
              AND (a.duree_en_mois IS NULL OR a.duree_en_mois > COALESCE(a.mois_gratuits, 0))
              THEN a.montant_mensuel ELSE 0 END), 0) as mrr_total
          FROM abonnements a
          JOIN entreprises e ON e.id = a.entreprise_id
          WHERE e.is_demo IS DISTINCT FROM true
        ),
        vente_stats AS (
          -- Commissions séparées par état (18 déc. 2026) : « à venir » tant
          -- que le client n'a pas payé réellement (facturation au 3e mois),
          -- « due » au paiement confirmé, « payée » après versement.
          SELECT
            COALESCE(SUM(v.montant_vente), 0) as ca_total,
            COALESCE(SUM(CASE WHEN v.statut_commission IN ('due', 'payee') THEN v.montant_vente ELSE 0 END), 0) as ca_encaisse,
            COALESCE(SUM(CASE WHEN v.statut_commission = 'a_venir' THEN v.commission ELSE 0 END), 0) as commissions_a_venir,
            COALESCE(SUM(CASE WHEN v.statut_commission = 'due' THEN v.commission ELSE 0 END), 0) as commissions_dues,
            COALESCE(SUM(CASE WHEN v.statut_commission = 'payee' THEN v.commission ELSE 0 END), 0) as commissions_payees,
            COALESCE(SUM(CASE WHEN v.statut_commission IN ('due', 'payee') THEN v.commission ELSE 0 END), 0) as commissions_total
          FROM saas_ventes v
          JOIN saas_clients sc ON sc.id = v.client_id
          JOIN entreprises e ON e.id = sc.entreprise_id
          WHERE v.statut = 'confirmée'
            AND e.is_demo IS DISTINCT FROM true
        )
      SELECT
        cc.total_clients,
        cc.clients_actifs,
        cc.clients_trial,
        com.total_commerciaux,
        ab.total_abonnements,
        ab.mrr_total,
        v.ca_total,
        v.ca_encaisse,
        v.commissions_a_venir,
        v.commissions_dues,
        v.commissions_payees,
        v.commissions_total
      FROM client_counts cc
      CROSS JOIN commercial_counts com
      CROSS JOIN abonnement_stats ab
      CROSS JOIN vente_stats v
    `);

    const derniersClients = await db.select({
      id: saasClients.id,
      entrepriseNom: entreprises.nom,
      statut: saasClients.statut,
      dateInscription: saasClients.dateInscription,
      isDemo: entreprises.isDemo,
      commercial: sql`${saasCommerciaux.nom} || ' ' || ${saasCommerciaux.prenom}`,
    })
    .from(saasClients)
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .leftJoin(saasCommerciaux, eq(saasClients.commercialId, saasCommerciaux.id))
    .where(sql`${entreprises.isDemo} IS DISTINCT FROM true`)
    .orderBy(desc(saasClients.dateInscription))
    .limit(10);

    res.json({
      stats: stats[0] || {},
      derniersClients
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// GESTION DES COMMERCIAUX
// ===========================================

function publicCommercialAdmin(commercial) {
  if (!commercial) return commercial;
  const { passwordHash, ...rest } = commercial;
  return { ...rest, commission: COMMISSION_RATE_PERCENT };
}

router.get('/commerciaux', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const commerciaux = await db.select().from(saasCommerciaux).orderBy(desc(saasCommerciaux.createdAt));
    const withCodes = [];
    for (const commercial of commerciaux) {
      const codeCourt = await ensureCodeCourt(db, commercial);
      withCodes.push(publicCommercialAdmin({ ...commercial, codeCourt }));
    }
    res.json(withCodes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/commerciaux', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    // Taux de commission figé à 10 % : toute valeur envoyée est ignorée.
    const { nom, prenom, email, telephone, region, objectifMensuel, password } = req.body;

    if (!password) {
      return res.status(400).json({ error: 'Le mot de passe est obligatoire pour créer un commercial' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    let commercial = null;
    for (let attempt = 0; attempt < 10 && !commercial; attempt += 1) {
      try {
        [commercial] = await db.insert(saasCommerciaux).values({
          nom,
          prenom,
          email: email ? email.toLowerCase() : null,
          telephone,
          passwordHash,
          region,
          codeCourt: generateCodeCourt(),
          commission: COMMISSION_RATE_PERCENT,
          objectifMensuel,
          actif: true
        }).returning();
      } catch (error) {
        // Collision de code court : régénérer. Toute autre erreur remonte.
        if (error?.code !== '23505' || !String(error?.constraint || error?.message || '').includes('code_court')) {
          throw error;
        }
      }
    }
    if (!commercial) {
      return res.status(500).json({ error: 'Impossible de générer un code commercial unique.' });
    }

    res.json(publicCommercialAdmin(commercial));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/commerciaux/:id', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const { id } = req.params;
    // Liste blanche : le taux de commission (figé à 10 %) et le code court
    // ne sont modifiables par personne via l'API.
    const { nom, prenom, email, telephone, region, objectifMensuel, actif, password } = req.body;
    const updates = {};
    if (nom !== undefined) updates.nom = nom;
    if (prenom !== undefined) updates.prenom = prenom;
    if (email !== undefined) updates.email = email ? email.toLowerCase() : email;
    if (telephone !== undefined) updates.telephone = telephone;
    if (region !== undefined) updates.region = region;
    if (objectifMensuel !== undefined) updates.objectifMensuel = objectifMensuel;
    if (actif !== undefined) updates.actif = Boolean(actif);
    updates.commission = COMMISSION_RATE_PERCENT;
    if (password) {
      updates.passwordHash = await bcrypt.hash(password, 10);
    }

    const [commercial] = await db.update(saasCommerciaux)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(saasCommerciaux.id, parseInt(id)))
      .returning();

    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }
    const codeCourt = await ensureCodeCourt(db, commercial);
    res.json(publicCommercialAdmin({ ...commercial, codeCourt }));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Désactivation immédiate : connexion au portail et rattachement de
// nouveaux clients coupés dès cet appel (contrôle en base à chaque requête
// du portail et à chaque inscription). Les commissions déjà acquises
// restent dues.
router.post('/commerciaux/:id/desactiver', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const [commercial] = await db.update(saasCommerciaux)
      .set({ actif: false, updatedAt: new Date() })
      .where(eq(saasCommerciaux.id, parseInt(req.params.id)))
      .returning();
    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }
    res.json({ success: true, message: 'Commercial désactivé : connexion et rattachement coupés immédiatement.', commercial: publicCommercialAdmin(commercial) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/commerciaux/:id/reactiver', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const [commercial] = await db.update(saasCommerciaux)
      .set({ actif: true, updatedAt: new Date() })
      .where(eq(saasCommerciaux.id, parseInt(req.params.id)))
      .returning();
    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }
    res.json({ success: true, message: 'Commercial réactivé.', commercial: publicCommercialAdmin(commercial) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/commerciaux/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await db.delete(saasCommerciaux).where(eq(saasCommerciaux.id, parseInt(id)));
    res.json({ message: 'Commercial supprimé' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// GESTION DES CLIENTS SAAS
// ===========================================


// Entreprises sélectionnables pour créer un abonnement : toutes les
// entreprises réelles (démos exclues), avec l'état client SaaS/commercial
// pour que l'admin comprenne un refus avant de soumettre.
router.get('/entreprises', async (req, res) => {
  try {
    const rows = await db.select({
      id: entreprises.id,
      nom: entreprises.nom,
      email: entreprises.email,
      actif: entreprises.actif,
      clientSaasId: saasClients.id,
      commercialId: saasClients.commercialId,
      statutClient: saasClients.statut,
    })
      .from(entreprises)
      .leftJoin(saasClients, eq(saasClients.entrepriseId, entreprises.id))
      .where(sql`${entreprises.isDemo} IS DISTINCT FROM true`)
      .orderBy(entreprises.nom);
    res.json(rows.map((row) => ({
      ...row,
      eligibleAbonnement: Boolean(row.clientSaasId && row.commercialId),
      motifIneligible: !row.clientSaasId
        ? 'pas encore client SaaS'
        : (!row.commercialId ? 'aucun commercial assigné' : null),
    })));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/clients', async (req, res) => {
  try {
    const clients = await db.select({
      id: saasClients.id,
      entrepriseId: saasClients.entrepriseId,
      entrepriseNom: entreprises.nom,
      entrepriseEmail: entreprises.email,
      isDemo: entreprises.isDemo,
      statut: saasClients.statut,
      dateInscription: saasClients.dateInscription,
      dateDerniereConnexion: saasClients.dateDerniereConnexion,
      source: saasClients.source,
      commercial: sql`${saasCommerciaux.nom} || ' ' || ${saasCommerciaux.prenom}`,
      commercialId: saasClients.commercialId,
      notes: saasClients.notes,
      abonnement: {
        planNom: plansAbonnement.nom,
        montant: abonnements.montantMensuel,
        statut: abonnements.statut
      }
    })
    .from(saasClients)
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .leftJoin(saasCommerciaux, eq(saasClients.commercialId, saasCommerciaux.id))
    .leftJoin(abonnements, eq(saasClients.entrepriseId, abonnements.entrepriseId))
    .leftJoin(plansAbonnement, eq(abonnements.planId, plansAbonnement.id))
    // Les démonstrations sont exclues de la liste clients (voir GET /demos).
    .where(sql`${entreprises.isDemo} IS DISTINCT FROM true`)
    .orderBy(desc(saasClients.dateInscription));

    res.json(clients);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/clients', async (req, res) => {
  try {
    const { entrepriseId, commercialId, statut, source, notes } = req.body;

    const [client] = await db.insert(saasClients).values({
      entrepriseId: parseInt(entrepriseId),
      commercialId: commercialId ? parseInt(commercialId) : null,
      statut: statut || 'trial',
      source,
      notes
    }).returning();

    res.json(client);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/clients/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const [client] = await db.update(saasClients)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(saasClients.id, parseInt(id)))
      .returning();

    res.json(client);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/clients/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await db.delete(saasClients).where(eq(saasClients.id, parseInt(id)));
    res.json({ message: 'Client SaaS supprimé' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// DÉMOS ET CYCLE DE VIE (27 nov. 2026)
// ===========================================
// Les démonstrations sont des entreprises jetables : elles n'apparaissent
// ni dans le dashboard ni dans la liste clients, mais dans l'onglet « Démos »
// (lecture seule). La purge (essais expirés + démos) est en dry-run tant que
// trial_purge_enabled = false en base.

router.get('/demos', async (req, res) => {
  try {
    const demos = await db.select({
      id: entreprises.id,
      nom: entreprises.nom,
      email: entreprises.email,
      ville: entreprises.ville,
      dateInscription: entreprises.createdAt,
      isDemo: entreprises.isDemo,
      saasClientId: saasClients.id,
    })
    .from(entreprises)
    .leftJoin(saasClients, eq(saasClients.entrepriseId, entreprises.id))
    .where(eq(entreprises.isDemo, true))
    .orderBy(desc(entreprises.createdAt));
    res.json(demos);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/suppressions', async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize || '50', 10) || 50));
    const rows = await db.select().from(suppressionsEntreprises)
      .orderBy(desc(suppressionsEntreprises.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);
    const [{ total }] = await db.select({ total: sql`COUNT(*)::int` })
      .from(suppressionsEntreprises);
    res.json({ page, pageSize, total: Number(total), suppressions: rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/purge-essais-expires', async (req, res) => {
  try {
    const candidates = await listPurgeCandidates(db);
    res.json(candidates);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/purge-essais-expires', async (req, res) => {
  try {
    const { dryRun, ids } = req.body || {};
    const summary = await purgeExpiredTrials({
      executor: db,
      dryRun: dryRun === undefined ? undefined : Boolean(dryRun),
      ids: Array.isArray(ids) ? ids : undefined,
      deletedBy: `admin:${req.user?.id ?? 'inconnu'}`,
      uploads: runtimeContext.getStore()?.uploads || null,
    });
    res.json(summary);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// GESTION DES PLANS TARIFAIRES
// ===========================================

router.get('/plans', async (req, res) => {
  try {
    const plans = await db.select().from(plansAbonnement).orderBy(plansAbonnement.prix);
    res.json(plans);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/plans', async (req, res) => {
  try {
    const data = req.body;
    const rawUserLimit = data.limiteUtilisateurs;
    const limiteUtilisateurs = rawUserLimit === undefined || rawUserLimit === null || rawUserLimit === ''
      ? 3
      : Number(rawUserLimit);
    if (!Number.isSafeInteger(limiteUtilisateurs) || limiteUtilisateurs < 1) {
      return res.status(400).json({ error: 'La limite utilisateurs doit être un entier supérieur à zéro.' });
    }

    const [plan] = await db.insert(plansAbonnement).values({
      ...data,
      limiteUtilisateurs,
      actif: true
    }).returning();

    res.json(plan);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/plans/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const [plan] = await db.update(plansAbonnement)
      .set(updates)
      .where(eq(plansAbonnement.id, parseInt(id)))
      .returning();

    res.json(plan);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// GESTION DES ABONNEMENTS
// ===========================================

router.get('/abonnements', async (req, res) => {
  try {
    const abonnementsList = await db.select({
      id: abonnements.id,
      entreprise: entreprises.nom,
      plan: plansAbonnement.nom,
      statut: abonnements.statut,
      dateDebut: abonnements.dateDebut,
      dateExpiration: abonnements.dateExpiration,
      montantMensuel: abonnements.montantMensuel,
      moisGratuits: abonnements.moisGratuits,
      dateDebutFacturation: abonnements.dateDebutFacturation,
      dureeEnMois: abonnements.dureeEnMois
    })
    .from(abonnements)
    .leftJoin(entreprises, eq(abonnements.entrepriseId, entreprises.id))
    .leftJoin(plansAbonnement, eq(abonnements.planId, plansAbonnement.id))
    .orderBy(desc(abonnements.createdAt));

    res.json(abonnementsList);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/abonnements', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const { entrepriseId, planId, dateDebut, dureeEnMois } = req.body;

    // Vérifier que l'entreprise existe et a un client SaaS associé
    const [clientSaas] = await db.select()
      .from(saasClients)
      .where(eq(saasClients.entrepriseId, parseInt(entrepriseId)))
      .limit(1);

    if (!clientSaas) {
      return res.status(400).json({ 
        error: 'Cette entreprise n\'est pas enregistrée comme client SaaS. Veuillez d\'abord créer un client SaaS pour cette entreprise.' 
      });
    }

    if (!clientSaas.commercialId) {
      return res.status(400).json({ 
        error: 'Ce client SaaS n\'a pas de commercial assigné. L\'automatisation des ventes requiert un commercial assigné.' 
      });
    }

    // Récupérer le plan pour obtenir le prix
    const [plan] = await db.select()
      .from(plansAbonnement)
      .where(eq(plansAbonnement.id, parseInt(planId)))
      .limit(1);

    if (!plan) {
      return res.status(404).json({ error: 'Plan non trouvé' });
    }

    // Calculer la date d'expiration
    const debut = new Date(dateDebut);
    const duree = dureeEnMois || 1;
    const expiration = addMonths(debut, duree);

    // Offre : 2 mois gratuits sur chaque nouvel abonnement payant. Les mois
    // gratuits font partie de la durée : le client paie prix × (durée − 2)
    // et la facturation commence 2 mois après le début. Durée ≤ 2 mois :
    // le client ne paie rien sur toute la durée (montant 0, vente à 0).
    // La commission n'est due qu'à partir du début de facturation.
    // Taux de commission figé à 10 %, quel que soit l'ancien taux stocké.
    const tauxCommission = COMMISSION_RATE;
    const {
      freeMonths,
      paidMonths,
      billingStartDate,
      montantVente,
      commission,
    } = subscriptionSaleTerms({
      prixMensuel: plan.prix,
      dureeEnMois: duree,
      tauxCommission,
      dateDebut: debut,
    });

    // Créer l'abonnement payant. Une entreprise en essai a déjà une ligne
    // d'abonnement (entreprise_id unique) : la conversion essai → payant
    // met cette ligne à jour au lieu d'en insérer une seconde (avant le
    // 18 déc. 2026, la création échouait en violation d'unicité pour tout
    // prospect en essai). Un abonnement déjà payant n'est pas écrasé.
    const [existing] = await db.select()
      .from(abonnements)
      .where(eq(abonnements.entrepriseId, parseInt(entrepriseId)))
      .limit(1);
    if (existing && Number(existing.montantMensuel) > 0) {
      return res.status(409).json({
        error: 'Un abonnement payant existe déjà pour cette entreprise. Modifiez-le au lieu d’en créer un second.',
      });
    }
    const abonnementValues = {
      entrepriseId: parseInt(entrepriseId),
      planId: parseInt(planId),
      statut: 'actif',
      dateDebut: debut,
      dateExpiration: expiration,
      prochainRenouvellement: expiration,
      montantMensuel: plan.prix,
      moisGratuits: freeMonths,
      dateDebutFacturation: billingStartDate,
      dureeEnMois: duree,
      remarques: null,
      updatedAt: new Date(),
    };
    const [abonnement] = existing
      ? await db.update(abonnements)
        .set(abonnementValues)
        .where(eq(abonnements.id, existing.id))
        .returning()
      : await db.insert(abonnements).values(abonnementValues).returning();

    // ✨ CRÉER AUTOMATIQUEMENT UNE VENTE
    // Commission « à venir » seulement : elle n'est acquise que lorsque le
    // client paie réellement (facturation au 3e mois, après les mois
    // gratuits), sur confirmation de paiement par l'admin. Elle n'est donc
    // plus comptée dès la création de l'abonnement.
    const freeLabel = paidMonths === 0
      ? ` (entièrement gratuit — ${freeMonths} mois offerts)`
      : ` (${freeMonths} mois gratuits, facturation dès le ${formatDateISO(billingStartDate)})`;
    await db.insert(saasVentes).values({
      commercialId: clientSaas.commercialId,
      clientId: clientSaas.id,
      abonnementId: abonnement.id,
      montantVente: montantVente,
      commission: commission,
      statut: 'confirmée',
      statutCommission: STATUT_COMMISSION.A_VENIR,
      dateEcheanceCommission: billingStartDate,
      notes: `Vente automatique - Abonnement ${plan.nom} (${duree} mois${freeLabel})`
    });

    // Mettre à jour le statut du client SaaS
    await db.update(saasClients)
      .set({ statut: 'actif', updatedAt: new Date() })
      .where(eq(saasClients.id, clientSaas.id));

    res.json({
      success: true,
      message: `Abonnement créé avec succès (${freeMonths} mois gratuits, facturation dès le ${formatDateISO(billingStartDate)}). Vente enregistrée automatiquement.`,
      abonnement
    });
  } catch (error) {
    console.error('Erreur création abonnement:', error);
    res.status(500).json({ error: error.message });
  }
});

router.put('/abonnements/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const updates = req.body;

    const [abonnement] = await db.update(abonnements)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(abonnements.id, parseInt(id)))
      .returning();

    res.json(abonnement);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// GESTION DES VENTES
// ===========================================

router.get('/ventes', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const ventes = await db.select({
      id: saasVentes.id,
      commercialId: saasVentes.commercialId,
      commercial: sql`${saasCommerciaux.nom} || ' ' || ${saasCommerciaux.prenom}`,
      client: entreprises.nom,
      montantVente: saasVentes.montantVente,
      commission: saasVentes.commission,
      statutCommission: saasVentes.statutCommission,
      dateEcheanceCommission: saasVentes.dateEcheanceCommission,
      datePaiementClient: saasVentes.datePaiementClient,
      dateCommissionPayee: saasVentes.dateCommissionPayee,
      dateVente: saasVentes.dateVente,
      statut: saasVentes.statut,
      source: saasVentes.source
    })
    .from(saasVentes)
    .leftJoin(saasCommerciaux, eq(saasVentes.commercialId, saasCommerciaux.id))
    .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .orderBy(desc(saasVentes.dateVente));

    res.json(ventes);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/ventes', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const { commercialId, clientId, abonnementId, montantVente, notes } = req.body;

    // Commission toujours au taux figé de 10 % et « à venir » : acquise
    // seulement après confirmation du paiement réel du client.
    const [vente] = await db.insert(saasVentes).values({
      commercialId: commercialId ? parseInt(commercialId) : null,
      clientId: parseInt(clientId),
      abonnementId: abonnementId ? parseInt(abonnementId) : null,
      montantVente,
      commission: commercialId ? Number(montantVente || 0) * COMMISSION_RATE : 0,
      statut: 'confirmée',
      statutCommission: commercialId ? STATUT_COMMISSION.A_VENIR : STATUT_COMMISSION.SANS_OBJET,
      notes
    }).returning();

    res.json(vente);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Confirmer le paiement réel du client : la commission passe de
// « à venir » à « acquise/due ».
router.post('/ventes/:id/confirmer-paiement', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const [vente] = await db.select().from(saasVentes)
      .where(eq(saasVentes.id, parseInt(req.params.id))).limit(1);
    if (!vente) {
      return res.status(404).json({ error: 'Vente non trouvée' });
    }
    const from = vente.statutCommission || STATUT_COMMISSION.A_VENIR;
    if (!canTransitionCommission(from, STATUT_COMMISSION.DUE)) {
      return res.status(409).json({ error: commissionTransitionError(from, STATUT_COMMISSION.DUE) });
    }
    const datePaiement = req.body?.datePaiementClient
      ? new Date(req.body.datePaiementClient)
      : new Date();
    if (Number.isNaN(datePaiement.getTime())) {
      return res.status(400).json({ error: 'Date de paiement invalide.' });
    }
    const [updated] = await db.update(saasVentes)
      .set({ statutCommission: STATUT_COMMISSION.DUE, datePaiementClient: datePaiement })
      .where(eq(saasVentes.id, vente.id))
      .returning();
    res.json({ success: true, message: 'Paiement du client confirmé : commission acquise/due.', vente: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Marquer la commission payée au commercial : refusé côté serveur tant que
// le paiement réel du client n'a pas été confirmé.
router.post('/ventes/:id/marquer-commission-payee', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const [vente] = await db.select().from(saasVentes)
      .where(eq(saasVentes.id, parseInt(req.params.id))).limit(1);
    if (!vente) {
      return res.status(404).json({ error: 'Vente non trouvée' });
    }
    const from = vente.statutCommission || STATUT_COMMISSION.A_VENIR;
    if (!canTransitionCommission(from, STATUT_COMMISSION.PAYEE)) {
      return res.status(409).json({ error: commissionTransitionError(from, STATUT_COMMISSION.PAYEE) });
    }
    const [updated] = await db.update(saasVentes)
      .set({ statutCommission: STATUT_COMMISSION.PAYEE, dateCommissionPayee: new Date() })
      .where(eq(saasVentes.id, vente.id))
      .returning();
    res.json({ success: true, message: 'Commission marquée payée.', vente: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ===========================================
// RAPPORTS & STATISTIQUES
// ===========================================

router.get('/rapports/commerciaux', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    // Sous-requêtes séparées : l'ancien JOIN clients × ventes multipliait
    // les sommes. Commissions séparées par état, taux figé à 10 %.
    const rapports = await db.execute(sql`
      SELECT
        c.id,
        c.nom || ' ' || c.prenom as nom_complet,
        c.region,
        c.code_court,
        c.actif,
        ${COMMISSION_RATE_PERCENT} as commission,
        c.objectif_mensuel,
        (SELECT COUNT(*) FROM saas_clients sc WHERE sc.commercial_id = c.id) as nb_clients,
        (SELECT COUNT(*) FROM saas_clients sc WHERE sc.commercial_id = c.id AND sc.statut = 'actif') as nb_clients_actifs,
        COALESCE((SELECT SUM(sv.montant_vente) FROM saas_ventes sv WHERE sv.commercial_id = c.id AND sv.statut = 'confirmée'), 0) as ca_total,
        COALESCE((SELECT SUM(sv.commission) FROM saas_ventes sv WHERE sv.commercial_id = c.id AND sv.statut = 'confirmée' AND sv.statut_commission = 'a_venir'), 0) as commissions_a_venir,
        COALESCE((SELECT SUM(sv.commission) FROM saas_ventes sv WHERE sv.commercial_id = c.id AND sv.statut = 'confirmée' AND sv.statut_commission = 'due'), 0) as commissions_dues,
        COALESCE((SELECT SUM(sv.commission) FROM saas_ventes sv WHERE sv.commercial_id = c.id AND sv.statut = 'confirmée' AND sv.statut_commission = 'payee'), 0) as commissions_payees,
        COALESCE((SELECT SUM(sv.commission) FROM saas_ventes sv WHERE sv.commercial_id = c.id AND sv.statut = 'confirmée' AND sv.statut_commission IN ('due', 'payee')), 0) as commissions_totales
      FROM saas_commerciaux c
      ORDER BY ca_total DESC
    `);

    res.json(rapports.rows || rapports);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
