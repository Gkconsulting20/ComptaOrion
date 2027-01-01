import express from 'express';
import { db } from '../db.js';
import { entreprises, comptesAutomatiques } from '../schema.js';
import { eq } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import { parseTauxTva } from '../utils/tauxTva.js';
import { PAYS_SUPPORTES, normaliserPays } from '../utils/pays.js';
import { REQUIRED_ACCOUNTING_ACCOUNT_ROLES } from '../services/accountingAccountMappings.js';

const router = express.Router();

// Liste des devises supportées avec symboles
const DEVISES = [
  // Afrique
  { code: 'XOF', nom: 'Franc CFA (BCEAO)', symbole: 'XOF', pays: ['Bénin', 'Burkina Faso', 'Côte d\'Ivoire', 'Mali', 'Niger', 'Sénégal', 'Togo', 'Guinée-Bissau'] },
  { code: 'XAF', nom: 'Franc CFA (BEAC)', symbole: 'XAF', pays: ['Cameroun', 'Centrafrique', 'Congo', 'Gabon', 'Guinée équatoriale', 'Tchad'] },
  { code: 'MAD', nom: 'Dirham marocain', symbole: 'DH', pays: ['Maroc'] },
  { code: 'TND', nom: 'Dinar tunisien', symbole: 'DT', pays: ['Tunisie'] },
  { code: 'DZD', nom: 'Dinar algérien', symbole: 'DA', pays: ['Algérie'] },
  { code: 'EGP', nom: 'Livre égyptienne', symbole: 'E£', pays: ['Égypte'] },
  { code: 'ZAR', nom: 'Rand sud-africain', symbole: 'R', pays: ['Afrique du Sud'] },
  { code: 'NGN', nom: 'Naira nigérian', symbole: '₦', pays: ['Nigeria'] },
  { code: 'GHS', nom: 'Cedi ghanéen', symbole: 'GH₵', pays: ['Ghana'] },
  { code: 'KES', nom: 'Shilling kenyan', symbole: 'KSh', pays: ['Kenya'] },
  { code: 'KMF', nom: 'Franc comorien', symbole: 'KMF', pays: ['Comores'] },
  { code: 'GNF', nom: 'Franc guinéen', symbole: 'GNF', pays: ['Guinée'] },
  { code: 'CDF', nom: 'Franc congolais', symbole: 'CDF', pays: ['RD Congo'] },
  
  // Europe
  { code: 'EUR', nom: 'Euro', symbole: '€', pays: ['France', 'Allemagne', 'Belgique', 'Espagne', 'Italie', 'etc.'] },
  { code: 'GBP', nom: 'Livre sterling', symbole: '£', pays: ['Royaume-Uni'] },
  { code: 'CHF', nom: 'Franc suisse', symbole: 'CHF', pays: ['Suisse'] },
  
  // Amérique
  { code: 'USD', nom: 'Dollar américain', symbole: '$', pays: ['États-Unis'] },
  { code: 'CAD', nom: 'Dollar canadien', symbole: 'CA$', pays: ['Canada'] },
  { code: 'BRL', nom: 'Real brésilien', symbole: 'R$', pays: ['Brésil'] },
  
  // Asie
  { code: 'CNY', nom: 'Yuan chinois', symbole: '¥', pays: ['Chine'] },
  { code: 'JPY', nom: 'Yen japonais', symbole: '¥', pays: ['Japon'] },
  { code: 'INR', nom: 'Roupie indienne', symbole: '₹', pays: ['Inde'] },
  
  // Autres
  { code: 'AUD', nom: 'Dollar australien', symbole: 'A$', pays: ['Australie'] },
  { code: 'NZD', nom: 'Dollar néo-zélandais', symbole: 'NZ$', pays: ['Nouvelle-Zélande'] },
];

// Systèmes comptables supportés
const SYSTEMES_COMPTABLES = [
  {
    code: 'SYSCOHADA',
    nom: 'SYSCOHADA',
    description: 'Système Comptable OHADA - Zone UEMOA/CEMAC',
    pays: ['Afrique de l\'Ouest et Centrale'],
    caracteristiques: [
      'Plan comptable à 9 classes',
      'Nomenclature standardisée OHADA',
      'États financiers SYSCOHADA',
      'Adapté aux PME africaines'
    ]
  },
  {
    code: 'IFRS',
    nom: 'IFRS',
    description: 'Normes Internationales d\'Information Financière',
    pays: ['International'],
    caracteristiques: [
      'Normes internationales',
      'Transparence financière maximale',
      'Adapté aux grandes entreprises',
      'Reconnu mondialement'
    ]
  },
  {
    code: 'PCG',
    nom: 'Plan Comptable Général',
    description: 'Plan Comptable Général (France)',
    pays: ['France'],
    caracteristiques: [
      'Plan comptable français',
      'Adapté au droit français',
      'Utilisé en France et DOM-TOM'
    ]
  },
  {
    code: 'PERSONNALISE',
    nom: 'Plan comptable personnalisé',
    description: 'Plan propre à l’entreprise, avec SYSCOHADA conservé comme choix par défaut',
    pays: ['Tous pays'],
    caracteristiques: [
      'Comptes et numéros créés par l’entreprise',
      'Correspondances obligatoires pour les écritures automatiques',
    ]
  }
];

// Taux de TVA par pays/région — taux normal indicatif, vérifié le
// 1er janvier 2027 contre des sources datées (administrations fiscales,
// PwC Worldwide Tax Summaries, Commission européenne). taux: null quand
// le pays n'a pas de taux standard unique : on affiche la note, jamais
// un chiffre inventé. Le taux de l'entreprise reste modifiable
// (0 %, 18 % ou personnalisé, défaut 18 %).
const TAUX_TVA = {
  // Pays OHADA / SYSCOHADA (17)
  'Bénin': { taux: 18, groupe: 'OHADA' },
  'Burkina Faso': { taux: 18, groupe: 'OHADA' },
  'Cameroun': { taux: 19.25, groupe: 'OHADA', note: '17,5 % de TVA + 10 % de centimes additionnels communaux sur le principal = 19,25 % facturés.' },
  'Centrafrique': { taux: 19, groupe: 'OHADA' },
  'Comores': { taux: 10, groupe: 'OHADA', note: 'Taxe sur la consommation de 10 %, pas une TVA déductible comme dans les autres pays OHADA.' },
  'Congo': { taux: 18.9, groupe: 'OHADA', note: '18 % de TVA + 5 % de centimes additionnels sur la TVA = 18,9 % au total.' },
  "Côte d'Ivoire": { taux: 18, groupe: 'OHADA' },
  'Gabon': { taux: 18, groupe: 'OHADA' },
  'Guinée': { taux: 18, groupe: 'OHADA' },
  'Guinée-Bissau': { taux: 19, groupe: 'OHADA', note: 'IVA au taux normal de 19 % depuis le 1er janvier 2025.' },
  'Guinée équatoriale': { taux: 15, groupe: 'OHADA' },
  'Mali': { taux: 18, groupe: 'OHADA' },
  'Niger': { taux: 19, groupe: 'OHADA' },
  'RD Congo': { taux: 16, groupe: 'OHADA' },
  'Sénégal': { taux: 18, groupe: 'OHADA' },
  'Tchad': { taux: 18, groupe: 'OHADA' },
  'Togo': { taux: 18, groupe: 'OHADA' },

  // Autres pays
  'Afrique du Sud': { taux: 15, groupe: 'Autres pays' },
  'Algérie': { taux: 19, groupe: 'Autres pays' },
  'Allemagne': { taux: 19, groupe: 'Autres pays' },
  'Belgique': { taux: 21, groupe: 'Autres pays' },
  'Brésil': { taux: null, groupe: 'Autres pays', note: "Pas de taux unique : réforme en transition (CBS fédérale + IBS des États et municipalités, anciens impôts remplacés progressivement jusqu'en 2033). Saisissez le taux applicable à votre opération en taux personnalisé." },
  'Canada': { taux: 5, groupe: 'Autres pays', note: 'TPS fédérale de 5 % seulement : la taxe provinciale ou harmonisée (TVH/TVQ/TVP) s’ajoute selon la province, total de 5 % à 15 %.' },
  'Égypte': { taux: 14, groupe: 'Autres pays' },
  'Espagne': { taux: 21, groupe: 'Autres pays' },
  'États-Unis': { taux: null, groupe: 'Autres pays', note: "Pas de TVA fédérale : taxe de vente par État et collectivité locale, taux variable. Saisissez le taux applicable en taux personnalisé." },
  'France': { taux: 20, groupe: 'Autres pays' },
  'Ghana': { taux: 20, groupe: 'Autres pays', note: 'Depuis le 1er janvier 2026 : TVA 15 % + NHIL 2,5 % + GETFund 2,5 % sur la même base = 20 % au total.' },
  'Italie': { taux: 22, groupe: 'Autres pays' },
  'Kenya': { taux: 16, groupe: 'Autres pays' },
  'Maroc': { taux: 20, groupe: 'Autres pays' },
  'Nigeria': { taux: 7.5, groupe: 'Autres pays' },
  'Royaume-Uni': { taux: 20, groupe: 'Autres pays' },
  'Suisse': { taux: 8.1, groupe: 'Autres pays' },
  'Tunisie': { taux: 19, groupe: 'Autres pays' },

  // Par défaut (autre pays non listé)
  'default': { taux: 18, groupe: 'Autres pays', note: 'Taux indicatif par défaut de ComptaOrion pour un pays non listé : vérifiez le taux en vigueur auprès de votre administration fiscale.' }
};

// GET /api/parametres/entreprise - Récupérer les paramètres de l'entreprise courante
router.get('/entreprise', async (req, res) => {
  try {
    const [entreprise] = await db
      .select()
      .from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId))
      .limit(1);

    if (!entreprise) {
      return res.status(404).json({ 
        success: false, 
        message: 'Entreprise non trouvée' 
      });
    }

    return res.json({ 
      success: true, 
      data: entreprise 
    });
  } catch (error) {
    console.error('Erreur lors de la récupération des paramètres:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Erreur lors de la récupération des paramètres',
      error: error.message 
    });
  }
});

// PUT /api/parametres/entreprise - Mettre à jour les paramètres de l'entreprise
router.put('/entreprise', async (req, res) => {
  try {
    const {
      nom,
      raisonSociale,
      numeroSiret,
      adresse,
      ville,
      pays,
      telephone,
      email,
      devise,
      symboleDevise,
      tauxTva,
      systemeComptable,
      debutAnneeFiscale,
      finAnneeFiscale,
      numeroTva,
      registreCommerce,
      codeNaf,
      formeJuridique,
      logoUrl,
      factureFooterText,
      factureMentionsLegales,
      factureCouleurPrincipale,
      factureAfficherLogo
    } = req.body;

    // Validation des données
    if (systemeComptable && !['SYSCOHADA', 'IFRS', 'PCG', 'PERSONNALISE'].includes(systemeComptable)) {
      return res.status(400).json({ 
        success: false, 
        message: 'Système comptable invalide. Valeurs acceptées : SYSCOHADA, IFRS, PCG, PERSONNALISE'
      });
    }

    if (systemeComptable === 'PERSONNALISE') {
      const mappings = await db.select({ roleKey: comptesAutomatiques.roleKey })
        .from(comptesAutomatiques)
        .where(eq(comptesAutomatiques.entrepriseId, Number(req.entrepriseId)));
      const configuredRoles = new Set(mappings.map((mapping) => mapping.roleKey));
      const missingRoles = REQUIRED_ACCOUNTING_ACCOUNT_ROLES
        .filter((role) => !configuredRoles.has(role.key))
        .map((role) => role.label);
      if (missingRoles.length) {
        return res.status(400).json({
          success: false,
          message: 'Associez d’abord les comptes automatiques de votre plan personnalisé.',
          missingRoles,
        });
      }
    }

    // Taux de TVA : même validation qu'à l'inscription (0–100).
    let tauxTvaValide;
    if (tauxTva !== undefined) {
      try {
        tauxTvaValide = parseTauxTva(tauxTva);
      } catch (tauxError) {
        return res.status(400).json({
          success: false,
          message: tauxError.message
        });
      }
    }

    // Validation de l'année fiscale
    if (debutAnneeFiscale && finAnneeFiscale) {
      const debut = new Date(debutAnneeFiscale);
      const fin = new Date(finAnneeFiscale);
      if (debut >= fin) {
        return res.status(400).json({ 
          success: false, 
          message: 'La date de début de l\'année fiscale doit être avant la date de fin' 
        });
      }
    }

    if (email && !email.includes('@')) {
      return res.status(400).json({ 
        success: false, 
        message: 'Email invalide' 
      });
    }

    // Vérifier que l'entreprise existe
    const [existingEntreprise] = await db
      .select()
      .from(entreprises)
      .where(eq(entreprises.id, req.entrepriseId))
      .limit(1);

    if (!existingEntreprise) {
      return res.status(404).json({ 
        success: false, 
        message: 'Entreprise non trouvée' 
      });
    }

    // Préparer les données à mettre à jour
    const updateData = {};
    
    if (nom !== undefined) updateData.nom = nom;
    if (raisonSociale !== undefined) updateData.raisonSociale = raisonSociale;
    if (numeroSiret !== undefined) updateData.numeroSiret = numeroSiret;
    if (adresse !== undefined) updateData.adresse = adresse;
    if (ville !== undefined) updateData.ville = ville;
    if (pays !== undefined) updateData.pays = normaliserPays(pays);
    if (telephone !== undefined) updateData.telephone = telephone;
    if (email !== undefined) updateData.email = email;
    if (devise !== undefined) updateData.devise = devise;
    if (symboleDevise !== undefined) updateData.symboleDevise = symboleDevise;
    if (tauxTva !== undefined) updateData.tauxTva = tauxTvaValide.toString();
    if (systemeComptable !== undefined) updateData.systemeComptable = systemeComptable;
    if (debutAnneeFiscale !== undefined) updateData.debutAnneeFiscale = debutAnneeFiscale;
    if (finAnneeFiscale !== undefined) updateData.finAnneeFiscale = finAnneeFiscale;
    if (numeroTva !== undefined) updateData.numeroTva = numeroTva;
    if (registreCommerce !== undefined) updateData.registreCommerce = registreCommerce;
    if (codeNaf !== undefined) updateData.codeNaf = codeNaf;
    if (formeJuridique !== undefined) updateData.formeJuridique = formeJuridique;
    if (logoUrl !== undefined) {
      const url = typeof logoUrl === 'string' ? logoUrl.trim() : logoUrl;
      if (url && !/^(\/uploads\/|\/[\w.-]+\.(png|jpe?g|gif)$|https:\/\/)/i.test(url)) {
        return res.status(400).json({
          success: false,
          message: 'Logo invalide : téléversez une image PNG, JPEG ou GIF depuis les paramètres.'
        });
      }
      updateData.logoUrl = url || null;
    }
    if (factureFooterText !== undefined) updateData.factureFooterText = factureFooterText;
    if (factureMentionsLegales !== undefined) updateData.factureMentionsLegales = factureMentionsLegales;
    if (factureCouleurPrincipale !== undefined) updateData.factureCouleurPrincipale = factureCouleurPrincipale;
    if (factureAfficherLogo !== undefined) updateData.factureAfficherLogo = factureAfficherLogo;

    updateData.updatedAt = new Date();

    // Mettre à jour
    const [updated] = await db
      .update(entreprises)
      .set(updateData)
      .where(eq(entreprises.id, req.entrepriseId))
      .returning();

    // Audit log
    const auditInfo = extractAuditInfo(req);
    await logAudit({
      ...auditInfo,
      action: 'UPDATE',
      table: 'entreprises',
      recordId: req.entrepriseId,
      ancienneValeur: existingEntreprise,
      nouvelleValeur: updated,
      description: `Paramètres entreprise modifiés: ${updated.nom || updated.raisonSociale}`
    });

    return res.json({ 
      success: true, 
      message: 'Paramètres mis à jour avec succès',
      data: updated 
    });
  } catch (error) {
    console.error('Erreur lors de la mise à jour des paramètres:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Erreur lors de la mise à jour des paramètres',
      error: error.message 
    });
  }
});

// GET /api/parametres/devises - Liste des devises supportées
router.get('/devises', (req, res) => {
  return res.json({ 
    success: true, 
    data: DEVISES 
  });
});

// GET /api/parametres/systemes-comptables - Liste des systèmes comptables
router.get('/systemes-comptables', (req, res) => {
  return res.json({ 
    success: true, 
    data: SYSTEMES_COMPTABLES 
  });
});

// GET /api/parametres/taux-tva - Taux de TVA par pays
router.get('/taux-tva', (req, res) => {
  const { pays } = req.query;
  
  if (pays) {
    const entree = TAUX_TVA[pays] || TAUX_TVA.default;
    return res.json({
      success: true,
      data: { pays, taux: entree.taux, note: entree.note || null, groupe: entree.groupe || null }
    });
  }
  
  return res.json({ 
    success: true, 
    data: TAUX_TVA 
  });
});

// GET /api/parametres/pays - Liste des pays supportés
// Liste canonique (utils/pays.js, 16 déc. 2026) : les 17 pays
// OHADA/SYSCOHADA — dont Comores, Guinée et RD Congo qui manquaient —
// plus les autres pays déjà proposés. Togo = pays par défaut.
router.get('/pays', (req, res) => {
  return res.json({
    success: true,
    data: PAYS_SUPPORTES
  });
});

// ==========================================
// AUDIT LOG
// ==========================================

router.get('/audit-logs', async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const { auditLogs } = await import('../schema.js');
    
    const logs = await db.query.auditLogs.findMany({
      where: eq(auditLogs.entrepriseId, req.entrepriseId),
      limit,
      offset,
      orderBy: (logs) => [desc(logs.createdAt)]
    });
    
    res.json(logs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/audit-logs/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { auditLogs } = await import('../schema.js');
    
    const log = await db.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.id, parseInt(id)),
        eq(auditLogs.entrepriseId, req.entrepriseId)
      )
    });
    if (!log) return res.status(404).json({ error: 'Trace d’audit introuvable' });
    res.json(log);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/audit-stats', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const { auditLogs } = await import('../schema.js');
    
    // Statistiques par action
    const stats = await db.query.auditLogs.findMany({
      where: and(
        eq(auditLogs.entrepriseId, req.entrepriseId),
        startDate ? gte(auditLogs.createdAt, new Date(startDate)) : undefined,
        endDate ? lte(auditLogs.createdAt, new Date(endDate)) : undefined
      )
    });
    
    const summary = {
      total: stats.length,
      byAction: {
        CREATE: stats.filter(s => s.action === 'CREATE').length,
        UPDATE: stats.filter(s => s.action === 'UPDATE').length,
        DELETE: stats.filter(s => s.action === 'DELETE').length,
        READ: stats.filter(s => s.action === 'READ').length
      },
      byTable: {}
    };
    
    stats.forEach(log => {
      summary.byTable[log.table] = (summary.byTable[log.table] || 0) + 1;
    });
    
    res.json(summary);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
