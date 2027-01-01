import express from 'express';
import { db } from '../db.js';
import { withTenantTransaction } from '../utils/rlsPolicies.js';
import { entreprises, users, plansAbonnement, abonnements, saasClients, saasVentes, saasCommerciaux, inscriptionsEnAttente } from '../schema.js';
import { and, eq, sql } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import fedapayModule from 'fedapay';
import crypto from 'crypto';
import emailService from '../services/emailService.js';
import {
  checkResendAllowed,
  correctUnverifiedEmail,
  createVerificationCode,
  findUserByEmail,
  getBlockedUntilForEmail,
  getResendState,
  markEmailVerifiedAndStartTrial,
  verifyEmailCode,
} from '../services/emailVerification.js';
import { initializeSyscohadaForEnterprise } from '../services/syscohadaService.js';
import { getTrialExpirationDate, TRIAL_SUBSCRIPTION_NOTE } from '../services/trialSubscription.js';
import { parseTauxTva } from '../utils/tauxTva.js';
import { normaliserPays } from '../utils/pays.js';
import { decoderLogoDataUrl } from '../utils/logoInscription.js';
import { putFile, deleteFile } from '../services/fileStorage.js';
import {
  COMMISSION_RATE,
  STATUT_COMMISSION,
  ensureCommercialSchema,
  isValidCodeCourtFormat,
  normalizeCodeCourt,
} from '../services/commercialPortal.js';

const FedaPay = fedapayModule.FedaPay;
const Transaction = fedapayModule.Transaction;
const Webhook = fedapayModule.Webhook;

const router = express.Router();

// Configuration FedaPay
const FEDAPAY_SECRET_KEY = process.env.FEDAPAY_SECRET_KEY;
const FEDAPAY_PUBLIC_KEY = process.env.FEDAPAY_PUBLIC_KEY;
const FEDAPAY_ENVIRONMENT = process.env.FEDAPAY_ENVIRONMENT || 'sandbox'; // sandbox ou live
// Secret du webhook (28 nov. 2026) : ce N'EST PAS la clé secrète API —
// c'est le secret propre à l'endpoint, « wh_sandbox… » / « wh_… », copié
// dans le tableau de bord FedaPay (Webhooks → endpoint → Copy key).
// L'ancien code vérifiait la signature avec la clé API et le schéma « v1 » :
// FedaPay signe en « t=…,s=… » avec le secret d'endpoint, donc AUCUN vrai
// webhook ne pouvait passer (403 systématique). Vérification désormais
// déléguée au SDK officiel (fedapay.Webhook.constructEvent).
const FEDAPAY_WEBHOOK_SECRET = process.env.FEDAPAY_WEBHOOK_SECRET;

if (FEDAPAY_SECRET_KEY) {
  FedaPay.setApiKey(FEDAPAY_SECRET_KEY);
  FedaPay.setEnvironment(FEDAPAY_ENVIRONMENT);
  console.log(`✅ FedaPay configuré en mode ${FEDAPAY_ENVIRONMENT}`);
}

// ===========================================
// FONCTION UTILITAIRE - CODE DE VÉRIFICATION E-MAIL
// ===========================================

// Crée un code à 6 chiffres pour l'utilisateur et l'envoie par e-mail
// (webhook Make). Le code n'est jamais journalisé en clair. Si l'envoi
// échoue (MAKE_WEBHOOK_URL absente, par exemple), l'inscription aboutit
// quand même : le code reste renvoyable quand le secret est remis.
// Retourne { envoye, erreur }.
async function envoyerCodeVerification({ user, email, nomEntreprise, entrepriseId, isFedapay = false }) {
  try {
    const { code } = await createVerificationCode(db, { userId: user.id, email });
    const result = await emailService.sendVerificationCodeEmail({
      to: email,
      code,
      nomEntreprise,
      entrepriseId,
      userId: user.id,
      isFedapay,
    });
    if (!result.success) {
      console.error('❌ Code de vérification non envoyé à', email, ':', result.error || result.message);
      return { envoye: false, erreur: result.error || result.message };
    }
    return { envoye: true, erreur: null };
  } catch (error) {
    console.error('❌ Erreur création/envoi du code de vérification :', error?.message);
    return { envoye: false, erreur: error?.message };
  }
}

// Message générique : ne révèle jamais si l'e-mail existe.
const CODE_INVALIDE_MESSAGE = 'Code invalide ou expiré.';

// ===========================================
// ROUTES PUBLIQUES (sans authentification)
// ===========================================

// GET /api/public/commercial/code/:code - Résoudre le code court dicible
// d'un commercial (saisi à l'inscription d'essai). Code invalide ou
// commercial désactivé : erreur claire, jamais d'ignorance silencieuse.
router.get('/commercial/code/:code', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const code = normalizeCodeCourt(req.params.code);
    if (!isValidCodeCourtFormat(code)) {
      return res.status(400).json({ error: 'Code commercial invalide. Vérifiez le code dicté par votre commercial (6 caractères).' });
    }
    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      region: saasCommerciaux.region,
      actif: saasCommerciaux.actif,
    })
    .from(saasCommerciaux)
    .where(eq(saasCommerciaux.codeCourt, code))
    .limit(1);

    if (!commercial || !commercial.actif) {
      return res.status(404).json({ error: 'Code commercial invalide ou commercial désactivé. Vérifiez le code ou inscrivez-vous sans code.' });
    }

    const { actif, ...publicInfo } = commercial;
    res.json(publicInfo);
  } catch (error) {
    console.error('Erreur résolution code commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/public/commercial/:id - Récupérer les infos d'un commercial (pour lien parrainage)
// Un commercial désactivé ne peut plus recevoir de rattachement : le lien
// répond une erreur claire au lieu d'être ignoré en silence.
router.get('/commercial/:id', async (req, res) => {
  try {
    const commercialId = parseInt(req.params.id);
    if (!commercialId || isNaN(commercialId)) {
      return res.status(400).json({ error: 'Lien de parrainage invalide.' });
    }

    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      region: saasCommerciaux.region,
      actif: saasCommerciaux.actif
    })
    .from(saasCommerciaux)
    .where(eq(saasCommerciaux.id, commercialId))
    .limit(1);

    if (!commercial || !commercial.actif) {
      return res.status(404).json({ error: 'Lien de parrainage invalide ou commercial désactivé. Vous pouvez vous inscrire sans parrainage.' });
    }

    const { actif, ...publicInfo } = commercial;
    res.json(publicInfo);
  } catch (error) {
    console.error('Erreur récupération commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET /api/public/plans - Récupérer les plans tarifaires publics
// Forfaits mensuels actifs : essai gratuit (30 jours, sans paiement) +
// plans payants Base et Premium. Les forfaits annuels ne sont pas vendus
// ici : les abonnements payants sont créés à la main par l'admin (décision
// Cap, 20 nov. 2026). L'inscription publique, elle, reste limitée à
// l'essai gratuit (vérification prix = 0 dans POST /inscription).
router.get('/plans', async (req, res) => {
  try {
    const plans = await db.select({
      id: plansAbonnement.id,
      nom: plansAbonnement.nom,
      prix: plansAbonnement.prix,
      devise: plansAbonnement.devise,
      periode: plansAbonnement.periode,
      descriptionFeatures: plansAbonnement.descriptionFeatures,
    })
    .from(plansAbonnement)
    .where(and(
      eq(plansAbonnement.actif, true),
      eq(plansAbonnement.periode, 'mensuel'),
    ))
    .orderBy(plansAbonnement.prix);

    // Descriptions publiques canoniques (alignées sur le guide et l'offre
    // commerciale) : les descriptions stockées en base peuvent être
    // périmées (ex. paie togolaise absente du Premium).
    const canonicalDescriptions = {
      9900: 'Socle ERP SYSCOHADA : ventes avec relances clients automatiques par courriel (J+3, J+7, J+14, J+30), achats, trésorerie prévisionnelle 30 jours au tableau de bord et rapprochement bancaire assisté, stock, comptabilité, module Dépenses, TVA et clôture d’exercice. Coût unitaire et prix de vente saisis manuellement. 3 utilisateurs inclus, support par courriel.',
      29900: 'Fonctions Base, plus lecture OCR des factures fournisseurs, calcul automatique du coût réel et du prix de vente, comptabilité associative, paie togolaise (CNSS, AMU, IRPP, ancienneté et congés automatiques, bulletins, livre de paie, export CSV des écritures pour les auditeurs) et détail des états financiers. 10 utilisateurs inclus, support prioritaire.',
    };
    // Lecture publique quasi statique : cache bord Cloudflare 60 s
    // (worker.js, Cache API) + cache navigateur court. Un changement de
    // forfait en base apparaît au plus tard 60 s après (vitesse, 16 déc. 2026).
    res.set('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=300');
    res.json(plans.map(plan => (Number(plan.prix) === 0 ? {
      ...plan,
      periode: '30 jours',
      descriptionFeatures: 'Essai gratuit de 30 jours avec les fonctions Premium, sans paiement. Les 30 jours commencent à la vérification de votre adresse e-mail.',
    } : {
      ...plan,
      descriptionFeatures: canonicalDescriptions[Number(plan.prix)] || plan.descriptionFeatures || 'Plan complet',
    })));
  } catch (error) {
    console.error('Erreur récupération plans:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/public/inscription - Inscription publique
router.post('/inscription', async (req, res) => {
  let entrepriseIdCreated = null;
  try {
    const {
      nomEntreprise,
      nomAdministrateur,
      email,
      telephone,
      pays,
      planId,
      motDePasse,
      confirmationMotDePasse,
      commercialId,
      codeCommercial,
      tauxTva,
      logoDataUrl,
      exerciceComptable,
    } = req.body;

    // Taux de TVA choisi à l'inscription (18 % par défaut, 0 % exonéré,
    // ou taux personnalisé 0–100) : validé avant stockage, jamais inventé.
    let tauxTvaEntreprise;
    try {
      tauxTvaEntreprise = parseTauxTva(tauxTva);
    } catch (tauxError) {
      return res.status(400).json({ error: tauxError.message });
    }

    const normalizedName = typeof nomEntreprise === 'string' ? nomEntreprise.trim() : '';
    const normalizedAdminName = typeof nomAdministrateur === 'string' ? nomAdministrateur.trim() : '';
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const parsedPlanId = Number(planId);
    if (
      normalizedName.length < 2 ||
      normalizedName.length > 255 ||
      normalizedAdminName.length < 2 ||
      normalizedAdminName.length > 120 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) ||
      !Number.isSafeInteger(parsedPlanId) ||
      typeof motDePasse !== 'string' ||
      motDePasse.length < 8 ||
      Buffer.byteLength(motDePasse, 'utf8') > 72
    ) {
      return res.status(400).json({
        error: 'Vérifiez le nom de l’entreprise, le courriel et un mot de passe de 8 à 72 octets.',
      });
    }
    if (confirmationMotDePasse !== motDePasse) {
      return res.status(400).json({ error: 'Les mots de passe ne correspondent pas.' });
    }

    const [plan] = await db.select()
      .from(plansAbonnement)
      .where(and(
        eq(plansAbonnement.id, parsedPlanId),
        eq(plansAbonnement.actif, true),
        sql`${plansAbonnement.prix} = 0`,
      ))
      .limit(1);

    if (!plan) {
      return res.status(404).json({ error: 'Le forfait gratuit de test est indisponible.' });
    }

    const [existingUser] = await db.select({ id: users.id })
      .from(users)
      .where(sql`LOWER(${users.email}) = ${normalizedEmail}`)
      .limit(1);
    if (existingUser) {
      return res.status(409).json({
        error: 'Cette adresse courriel possède déjà un compte. Connectez-vous plutôt.',
      });
    }

    // Rattachement commercial : lien de parrainage (commercialId) OU code
    // court dicible saisi par le prospect (codeCommercial). Un code ou un
    // lien invalide, ou un commercial désactivé, bloque l'inscription avec
    // un message clair — jamais d'ignorance silencieuse, et le rattachement
    // d'un commercial désactivé est coupé immédiatement.
    await ensureCommercialSchema(db);
    const codeSaisi = typeof codeCommercial === 'string' ? normalizeCodeCourt(codeCommercial) : '';
    let commercial = null;
    if (codeSaisi) {
      if (!isValidCodeCourtFormat(codeSaisi)) {
        return res.status(400).json({
          error: 'Code commercial invalide. Vérifiez le code dicté par votre commercial (6 caractères), ou laissez le champ vide.',
        });
      }
      const [parCode] = await db.select({
        id: saasCommerciaux.id, nom: saasCommerciaux.nom, prenom: saasCommerciaux.prenom, actif: saasCommerciaux.actif,
      })
        .from(saasCommerciaux)
        .where(eq(saasCommerciaux.codeCourt, codeSaisi))
        .limit(1);
      if (!parCode || !parCode.actif) {
        return res.status(400).json({
          error: 'Code commercial invalide ou commercial désactivé. Vérifiez le code, ou laissez le champ vide pour vous inscrire sans code.',
        });
      }
      commercial = parCode;
    }
    if (commercialId !== null && commercialId !== undefined && commercialId !== '') {
      const referralId = Number(commercialId);
      const [parLien] = Number.isSafeInteger(referralId) && referralId > 0
        ? await db.select({
          id: saasCommerciaux.id, nom: saasCommerciaux.nom, prenom: saasCommerciaux.prenom, actif: saasCommerciaux.actif,
        })
          .from(saasCommerciaux)
          .where(eq(saasCommerciaux.id, referralId))
          .limit(1)
        : [];
      if (!parLien || !parLien.actif) {
        return res.status(400).json({
          error: 'Lien de parrainage invalide ou commercial désactivé. Ouvrez la page d’inscription sans le lien pour vous inscrire.',
        });
      }
      if (commercial && commercial.id !== parLien.id) {
        return res.status(400).json({
          error: 'Le code commercial saisi ne correspond pas au lien de parrainage. Gardez une seule des deux indications.',
        });
      }
      commercial = parLien;
    }

    const now = new Date();
    const trialExpiration = getTrialExpirationDate(now);
    // Année fiscale : année civile en cours par défaut, mais l'entreprise
    // qui migre avec une balance d'ouverture au 1er janvier d'une année
    // passée choisit son exercice à l'inscription (1er janv. 2027).
    // Modifiable ensuite dans Paramètres → Modifier.
    let fiscalYear = now.getFullYear();
    if (exerciceComptable !== undefined && exerciceComptable !== null && exerciceComptable !== '') {
      const annee = Number(exerciceComptable);
      if (!Number.isInteger(annee) || annee < 2000 || annee > now.getFullYear() + 1) {
        return res.status(400).json({ error: 'Exercice comptable invalide : choisissez une année entre 2000 et ' + (now.getFullYear() + 1) + '.' });
      }
      fiscalYear = annee;
    }
    const debutAnneeFiscale = `${fiscalYear}-01-01`;
    const finAnneeFiscale = `${fiscalYear}-12-31`;
    const usernameStem = normalizedEmail.split('@')[0].replace(/[^a-z0-9]/g, '').slice(0, 24) || 'client';
    const username = `${usernameStem}_${crypto.randomBytes(5).toString('hex')}`;
    const passwordHash = await bcrypt.hash(motDePasse, 10);

    const [newEntreprise] = await db.insert(entreprises).values({
      nom: normalizedName,
      email: normalizedEmail,
      telephone: typeof telephone === 'string' ? telephone.trim() : null,
      pays: normaliserPays(pays),
      devise: 'XOF',
      tauxTva: tauxTvaEntreprise.toString(),
      systemeComptable: 'SYSCOHADA',
      debutAnneeFiscale,
      finAnneeFiscale,
      actif: true,
    }).returning();
    entrepriseIdCreated = newEntreprise.id;

    let newUser;
    let clientSaas;
    let abonnement;
    try {
      [newUser, clientSaas, abonnement] = await withTenantTransaction(newEntreprise.id, async () => {
        const [createdUser] = await db.insert(users).values({
          nom: normalizedAdminName,
          email: normalizedEmail,
          username,
          passwordHash,
          entrepriseId: newEntreprise.id,
          role: 'admin',
          actif: true,
        }).returning();

        const [createdClient] = await db.insert(saasClients).values({
          entrepriseId: newEntreprise.id,
          commercialId: commercial?.id || null,
          statut: 'actif',
          source: commercial ? 'commercial' : 'web',
          notes: `Essai gratuit de 30 jours${commercial ? ` - parrainage ${commercial.nom} ${commercial.prenom}` : ''}`,
        }).returning();

        const [createdSubscription] = await db.insert(abonnements).values({
          entrepriseId: newEntreprise.id,
          planId: plan.id,
          statut: 'actif',
          dateDebut: now,
          dateExpiration: trialExpiration,
          prochainRenouvellement: trialExpiration,
          montantMensuel: '0.00',
          modeRenouvellement: 'manuel',
          remarques: TRIAL_SUBSCRIPTION_NOTE,
          createdAt: now,
        }).returning();

        return [createdUser, createdClient, createdSubscription];
      });

      await withTenantTransaction(newEntreprise.id, () =>
        initializeSyscohadaForEnterprise(newEntreprise.id),
      );
    } catch (creationError) {
      try {
        await withTenantTransaction(newEntreprise.id, async () => {
          await db.delete(saasClients).where(eq(saasClients.entrepriseId, newEntreprise.id));
          await db.delete(abonnements).where(eq(abonnements.entrepriseId, newEntreprise.id));
          await db.delete(users).where(eq(users.entrepriseId, newEntreprise.id));
        });
        await db.delete(entreprises).where(eq(entreprises.id, newEntreprise.id));
      } catch (cleanupError) {
        console.error('Nettoyage incomplet après échec d’inscription:', cleanupError);
      }
      throw creationError;
    }

    // Logo optionnel fourni à l'inscription (16 déc. 2026) : validé
    // (PNG/JPEG réel, 2 Mo max) puis stocké comme un téléversement
    // Paramètres. JAMAIS bloquant : un logo invalide ou un stockage
    // indisponible laisse l'inscription réussir, logo modifiable
    // ensuite dans Paramètres.
    let logoEnregistre = false;
    const logo = decoderLogoDataUrl(logoDataUrl);
    if (logo) {
      const key = `logos/entreprise-${newEntreprise.id}-logo-${crypto.randomUUID()}.${logo.extension}`;
      try {
        await putFile(key, logo.buffer, logo.contentType);
        await db.update(entreprises)
          .set({ logoUrl: `/uploads/${key}`, factureAfficherLogo: true, updatedAt: new Date() })
          .where(eq(entreprises.id, newEntreprise.id));
        newEntreprise.logoUrl = `/uploads/${key}`;
        logoEnregistre = true;
      } catch (logoError) {
        console.error('Logo d’inscription non enregistré (inscription poursuivie):', logoError?.message);
        await deleteFile(`/uploads/${key}`).catch(() => {});
      }
    }

    // Vérification de l'e-mail (28 nov. 2026) : le compte est créé mais ne
    // peut pas se connecter tant que l'adresse n'est pas vérifiée. L'essai
    // de 30 jours ne démarre qu'à la vérification (les dates de
    // l'abonnement sont alors réinitialisées). L'envoi du code ne fait
    // jamais échouer l'inscription : sans MAKE_WEBHOOK_URL, le code est
    // créé en base et reste renvoyable quand le secret est remis.
    const codeEnvoi = await envoyerCodeVerification({
      user: newUser,
      email: normalizedEmail,
      nomEntreprise: normalizedName,
      entrepriseId: newEntreprise.id,
    });

    res.status(201).json({
      success: true,
      message: codeEnvoi.envoye
        ? 'Votre espace est créé. Un code de vérification à 6 chiffres vient d’être envoyé à ' + normalizedEmail + ' (valable 15 minutes). Saisissez-le pour activer votre compte : votre essai gratuit de 30 jours démarrera alors.'
        : 'Votre espace est créé, mais l’e-mail de vérification n’a pas pu être envoyé pour le moment. Demandez un nouveau code depuis la page de vérification.',
      emailVerificationRequired: true,
      logoEnregistre,
      emailSent: codeEnvoi.envoye,
      email: normalizedEmail,
      user: {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        nom: newUser.nom,
        role: newUser.role,
        entrepriseId: newUser.entrepriseId,
      },
      entreprise: newEntreprise,
      clientSaas,
      abonnement,
    });
  } catch (error) {
    console.error('Erreur inscription:', error);
    if (error?.code === '23505') {
      return res.status(409).json({
        error: 'Cette adresse courriel possède déjà un compte. Connectez-vous plutôt.',
      });
    }
    res.status(500).json({ error: error.message });
  }
});

// POST /api/public/verifier-email - Vérifier l'adresse e-mail avec le code
// à 6 chiffres reçu. Réponses génériques : ne révèle jamais si l'e-mail
// existe. En cas de succès, l'essai de 30 jours démarre à cet instant.
router.post('/verifier-email', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !code) {
      return res.status(400).json({ error: CODE_INVALIDE_MESSAGE });
    }

    const user = await findUserByEmail(db, email);
    if (!user) return res.status(400).json({ error: CODE_INVALIDE_MESSAGE });

    if (user.emailVerifiedAt) {
      return res.json({
        success: true,
        message: 'Votre adresse e-mail est déjà vérifiée. Vous pouvez vous connecter.',
      });
    }

    const result = await verifyEmailCode(db, { user, code });
    if (!result.ok) {
      if (result.reason === 'bloque') {
        return res.status(429).json({
          error: 'Trop de tentatives. Réessayez plus tard.',
          code: 'EMAIL_BLOQUE',
        });
      }
      return res.status(400).json({ error: CODE_INVALIDE_MESSAGE });
    }

    const { trialExpiresAt } = await markEmailVerifiedAndStartTrial(db, { user });
    return res.json({
      success: true,
      message: 'Adresse e-mail vérifiée. Votre essai gratuit de 30 jours démarre aujourd’hui.',
      trialExpiresAt: trialExpiresAt.toISOString().slice(0, 10),
    });
  } catch (error) {
    console.error('Erreur vérification e-mail:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST /api/public/renvoyer-code - Renvoyer un code de vérification.
// Corps : { email, nouvelEmail? } — nouvelEmail permet de corriger
// l'adresse avant le renvoi. Réponse générique (200) quand l'e-mail est
// inconnu ou déjà vérifié. Limites : 60 s minimum entre deux envois,
// 3 renvois max par heure et par e-mail, blocage 1 h après 3 codes
// invalidés d'affilée. Sans MAKE_WEBHOOK_URL : 503 explicite, le code
// reste renvoyable quand le secret est remis.
router.post('/renvoyer-code', async (req, res) => {
  try {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const nouvelEmail = typeof req.body?.nouvelEmail === 'string' ? req.body.nouvelEmail.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Adresse e-mail invalide.' });
    }
    const genericOk = () =>
      res.json({ success: true, message: 'Si cette adresse est associée à un compte non vérifié, un nouveau code a été envoyé.' });

    const user = await findUserByEmail(db, email);
    if (!user || user.emailVerifiedAt) return genericOk();

    let targetEmail = email;
    if (nouvelEmail && nouvelEmail !== email) {
      const correction = await correctUnverifiedEmail(db, { user, newEmail: nouvelEmail });
      if (!correction.ok) {
        return res.status(400).json({ error: 'Cette nouvelle adresse est invalide ou déjà utilisée.' });
      }
      targetEmail = correction.email;
    }

    const blockedUntil = await getBlockedUntilForEmail(db, targetEmail);
    if (blockedUntil) {
      return res.status(429).json({
        error: 'Trop de tentatives. Réessayez plus tard.',
        code: 'EMAIL_BLOQUE',
        retryAfterSeconds: Math.ceil((blockedUntil.getTime() - Date.now()) / 1000),
      });
    }

    const resendState = await getResendState(db, targetEmail);
    const allowed = checkResendAllowed({ ...resendState, now: new Date() });
    if (!allowed.allowed) {
      return res.status(429).json({
        error: allowed.reason === 'limite-horaire'
          ? 'Limite de renvois atteinte pour cette adresse. Réessayez plus tard.'
          : 'Veuillez patienter avant de demander un nouveau code.',
        code: 'RENVOI_TROP_TOT',
        retryAfterSeconds: allowed.retryAfterSeconds,
      });
    }

    const [entreprise] = await db.select({ nom: entreprises.nom })
      .from(entreprises).where(eq(entreprises.id, user.entrepriseId)).limit(1);
    const envoi = await envoyerCodeVerification({
      user: { ...user, email: targetEmail },
      email: targetEmail,
      nomEntreprise: entreprise?.nom || '',
      entrepriseId: user.entrepriseId,
    });
    if (!envoi.envoye) {
      return res.status(503).json({
        error: 'L’envoi d’e-mail est momentanément indisponible. Réessayez dans quelques minutes : un nouveau code vous sera alors envoyé.',
        code: 'EMAIL_ENVOI_IMPOSSIBLE',
        emailSent: false,
      });
    }
    return genericOk();
  } catch (error) {
    console.error('Erreur renvoi de code:', error);
    res.status(500).json({ error: error.message });
  }
});

// Vérification d'un événement webhook FedaPay (28 nov. 2026).
// Déléguée au SDK officiel : l'en-tête est « t=<timestamp>,s=<signature> »
// (schéma « s », tolérance 5 min) et le secret est celui de l'endpoint
// webhook (« wh_… »), pas la clé API. Lève une exception si la signature
// est invalide ou si le corps n'est pas du JSON. Retourne
// { transactionId, status } extraits de l'événement — la forme exacte du
// JSON FedaPay n'étant pas documentée au-delà de `name`, l'extraction est
// tolérante (champs de premier niveau ou imbriqués) ; la transaction est
// de toute façon re-vérifiée auprès de FedaPay par son id ensuite.
// Exportée pour les tests (backend/test/fedapay-webhook.test.js).
export function parseFedaPayEvent(rawBody, signatureHeader, secret) {
  if (!secret) throw new Error('Secret webhook FedaPay manquant.');
  if (!rawBody) throw new Error('Corps brut manquant.');
  const event = Webhook.constructEvent(rawBody, signatureHeader, secret);
  const transactionId = event?.transaction_id
    ?? event?.transaction?.id
    ?? event?.data?.transaction_id
    ?? event?.object?.id
    ?? null;
  let status = event?.status ?? event?.transaction?.status ?? null;
  if (event?.name === 'transaction.approved') status = 'approved';
  else if (event?.name === 'transaction.canceled') status = 'canceled';
  else if (event?.name === 'transaction.created') status = 'created';
  return { transactionId, status, eventName: event?.name ?? null };
}

// POST /api/public/webhook/fedapay - Webhook FedaPay
router.post('/webhook/fedapay', async (req, res) => {
  try {
    // SÉCURITÉ : vérifier que la requête vient bien de FedaPay (SDK
    // officiel : en-tête « t=…,s=… », secret d'endpoint « wh_… »).
    if (!FEDAPAY_SECRET_KEY || !FEDAPAY_WEBHOOK_SECRET) {
      console.error('FedaPay non configuré - webhook rejeté (clé API ou secret webhook manquant)');
      return res.status(500).json({ error: 'FedaPay non configuré' });
    }

    // Vérification stricte : req.rawBody DOIT être défini
    if (!req.rawBody) {
      console.error('❌ rawBody manquant - webhook rejeté (middleware non configuré correctement)');
      return res.status(500).json({ error: 'Configuration serveur invalide' });
    }

    let transactionId;
    let status;
    try {
      ({ transactionId, status } = parseFedaPayEvent(req.rawBody, req.headers['x-fedapay-signature'], FEDAPAY_WEBHOOK_SECRET));
    } catch (signatureError) {
      console.error('❌ Signature FedaPay invalide - webhook rejeté:', signatureError?.message);
      return res.status(403).json({ error: 'Signature invalide' });
    }

    console.log('Webhook FedaPay reçu:', { transaction_id: transactionId, status });

    if (!transactionId) {
      console.error('❌ Événement FedaPay sans transaction_id');
      return res.status(400).json({ error: 'Transaction introuvable dans l’événement' });
    }

    console.log('✅ Signature FedaPay vérifiée');

    // Récupérer la transaction depuis FedaPay pour double vérification
    let transaction;
    try {
      transaction = await FedaPay.Transaction.retrieve(transactionId);
    } catch (fedapayError) {
      console.error('Transaction FedaPay invalide:', fedapayError);
      return res.status(400).json({ error: 'Transaction invalide' });
    }

    // Vérifier que le statut correspond bien
    if (transaction.status !== status) {
      console.error('Statut webhook ne correspond pas à FedaPay');
      return res.status(400).json({ error: 'Statut incohérent' });
    }

    if (status === 'approved') {
      // Récupérer l'inscription en attente depuis la table
      const [inscriptionEnAttente] = await db.select()
        .from(inscriptionsEnAttente)
        .where(eq(inscriptionsEnAttente.transactionId, transactionId))
        .limit(1);

      if (!inscriptionEnAttente) {
        console.error('Inscription en attente non trouvée pour transaction:', transactionId);
        return res.status(400).json({ error: 'Inscription non trouvée' });
      }

      // Vérifier si c'est un doublon (déjà traité)
      if (inscriptionEnAttente.traitee) {
        console.log(`Transaction ${transactionId} déjà traitée - webhook ignoré (idempotence)`);
        return res.json({ success: true, message: 'Transaction déjà traitée' });
      }

      // Utiliser typeInscription de la table au lieu de deviner
      const typeInscription = inscriptionEnAttente.typeInscription;

      if (typeInscription === 'renouvellement') {
        // C'est un renouvellement
        console.log('Traitement renouvellement en cours');
        
        // Vérifier que l'entrepriseId est présent
        if (!inscriptionEnAttente.entrepriseIdPourRenouvellement) {
          console.error('Entreprise ID manquant pour renouvellement - webhook rejeté');
          return res.status(400).json({ error: 'Entreprise invalide' });
        }
        
        // Récupérer l'entreprise
        const entreprise = await db.select()
          .from(entreprises)
          .where(eq(entreprises.id, inscriptionEnAttente.entrepriseIdPourRenouvellement))
          .limit(1);
        
        if (entreprise.length === 0) {
          console.error('Entreprise non trouvée - webhook rejeté');
          return res.status(400).json({ error: 'Entreprise introuvable' });
        }

        const clientSaas = await db.select()
          .from(saasClients)
          .where(eq(saasClients.entrepriseId, entreprise[0].id))
          .limit(1);

        // Créer nouvel abonnement (renouvellement)
        const dateDebut = new Date();
        const dateExpiration = new Date(dateDebut);
        dateExpiration.setMonth(dateExpiration.getMonth() + inscriptionEnAttente.dureeEnMois);

        const [abonnement] = await db.insert(abonnements).values({
          entrepriseId: entreprise[0].id,
          planId: inscriptionEnAttente.planId,
          statut: 'actif',
          dateDebut,
          dateExpiration,
          prochainRenouvellement: dateExpiration,
          montantMensuel: inscriptionEnAttente.montantTotal / inscriptionEnAttente.dureeEnMois
        }).returning();

        // Créer la vente de renouvellement
        await ensureCommercialSchema(db);
        await db.insert(saasVentes).values({
          commercialId: null,
          clientId: clientSaas[0].id,
          abonnementId: abonnement.id,
          montantVente: inscriptionEnAttente.montantTotal.toString(),
          commission: 0,
          statut: 'confirmée',
          statutCommission: STATUT_COMMISSION.SANS_OBJET,
          source: 'web',
          notes: `Renouvellement web - FedaPay ${transactionId}`
        });
        
        // Marquer comme traitée
        await db.update(inscriptionsEnAttente)
          .set({ traitee: true })
          .where(eq(inscriptionsEnAttente.id, inscriptionEnAttente.id));

        console.log('✅ Renouvellement complété');
        return res.json({ success: true, message: 'Renouvellement complété avec succès' });
      }

      // Nouveau client - Créer l'entreprise
      console.log('Traitement nouveau client en cours');

      // Taux de TVA choisi à l'inscription payante (stocké dans
      // inscriptions_en_attente) ; absent ou invalide → 18 % par défaut.
      // Un taux invalide ne doit jamais faire échouer le webhook.
      let tauxTvaFedaPay = 18;
      try {
        tauxTvaFedaPay = parseTauxTva(inscriptionEnAttente.tauxTva);
      } catch (tauxError) {
        console.warn('Taux de TVA FedaPay invalide, 18 % appliqué:', tauxError.message);
      }

      // Année fiscale = année civile en cours (avant : défaut base 2025)
      const fiscalYearFedaPay = new Date().getFullYear();
      const [newEntreprise] = await db.insert(entreprises).values({
        nom: inscriptionEnAttente.nomEntreprise,
        email: inscriptionEnAttente.email,
        telephone: inscriptionEnAttente.telephone,
        pays: inscriptionEnAttente.pays || 'Togo',
        devise: 'XOF',
        tauxTva: tauxTvaFedaPay.toString(),
        systemeComptable: 'SYSCOHADA',
        debutAnneeFiscale: `${fiscalYearFedaPay}-01-01`,
        finAnneeFiscale: `${fiscalYearFedaPay}-12-31`
      }).returning();

      // Générer un mot de passe temporaire
      const motDePasseTemporaire = Math.random().toString(36).slice(-10);
      const hashedPassword = await bcrypt.hash(motDePasseTemporaire, 10);

      // Générer un username unique à partir de l'email
      const username = inscriptionEnAttente.email.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '') + '_' + Date.now().toString(36);

      // Créer l'utilisateur admin
      const [newUser] = await db.insert(users).values({
        nom: inscriptionEnAttente.nomEntreprise,
        email: inscriptionEnAttente.email,
        username: username,
        passwordHash: hashedPassword,
        entrepriseId: newEntreprise.id,
        role: 'admin',
        actif: true
      }).returning();

      // Récupérer le commercial si un lien parrainage a été utilisé.
      // Un commercial désactivé ne reçoit plus de rattachement.
      let commercialData = null;
      if (inscriptionEnAttente.commercialId) {
        const [commercial] = await db.select()
          .from(saasCommerciaux)
          .where(eq(saasCommerciaux.id, inscriptionEnAttente.commercialId))
          .limit(1);
        if (commercial && commercial.actif) {
          commercialData = commercial;
          console.log(`📣 Inscription via parrainage commercial: ${commercial.nom} ${commercial.prenom}`);
        }
      }

      // Créer le client SaaS
      const [clientSaas] = await db.insert(saasClients).values({
        entrepriseId: newEntreprise.id,
        commercialId: commercialData ? commercialData.id : null,
        statut: 'actif',
        source: commercialData ? 'commercial' : 'web',
        notes: commercialData 
          ? `Inscription via lien parrainage ${commercialData.nom} ${commercialData.prenom} - FedaPay ${transactionId}`
          : `Inscription web - Paiement FedaPay ${transactionId}`
      }).returning();

      // Créer l'abonnement
      const dateDebut = new Date();
      const dateExpiration = new Date(dateDebut);
      dateExpiration.setMonth(dateExpiration.getMonth() + inscriptionEnAttente.dureeEnMois);

      const [abonnement] = await withTenantTransaction(newEntreprise.id, () =>
        db.insert(abonnements).values({
          entrepriseId: newEntreprise.id,
          planId: inscriptionEnAttente.planId,
          statut: 'actif',
          dateDebut,
          dateExpiration,
          prochainRenouvellement: dateExpiration,
          montantMensuel: inscriptionEnAttente.montantTotal / inscriptionEnAttente.dureeEnMois
        }).returning(),
      );

      // Commission au taux figé de 10 %. Le paiement FedaPay est approuvé :
      // la commission est acquise (« due »), pas encore payée au commercial.
      const commissionAmount = commercialData
        ? parseFloat(inscriptionEnAttente.montantTotal) * COMMISSION_RATE
        : 0;

      // Créer la vente
      await ensureCommercialSchema(db);
      await db.insert(saasVentes).values({
        commercialId: commercialData ? commercialData.id : null,
        clientId: clientSaas.id,
        abonnementId: abonnement.id,
        montantVente: inscriptionEnAttente.montantTotal.toString(),
        commission: commissionAmount,
        statut: 'confirmée',
        statutCommission: commercialData ? STATUT_COMMISSION.DUE : STATUT_COMMISSION.SANS_OBJET,
        datePaiementClient: commercialData ? new Date() : null,
        source: commercialData ? 'commercial' : 'web',
        notes: commercialData
          ? `Vente via lien parrainage ${commercialData.nom} ${commercialData.prenom} - FedaPay ${transactionId}`
          : `Inscription web - FedaPay ${transactionId}`
      });
      
      // Marquer comme traitée
      await db.update(inscriptionsEnAttente)
        .set({ traitee: true })
        .where(eq(inscriptionsEnAttente.id, inscriptionEnAttente.id));

      console.log('✅ Inscription complétée');

      // Vérification e-mail (28 nov. 2026) : l'e-mail de bienvenue avec le
      // mot de passe en clair est remplacé par l'e-mail de code de
      // vérification. Le compte ne peut pas se connecter tant que l'adresse
      // n'est pas vérifiée ; le mot de passe temporaire se définit via
      // « Mot de passe oublié » (lien indiqué dans l'e-mail de code).
      try {
        const envoi = await envoyerCodeVerification({
          user: newUser,
          email: inscriptionEnAttente.email,
          nomEntreprise: inscriptionEnAttente.nomEntreprise,
          entrepriseId: newEntreprise.id,
          isFedapay: true,
        });
        if (envoi.envoye) {
          console.log('✅ E-mail de code de vérification envoyé avec succès');
        } else {
          console.error('❌ ERREUR : code de vérification non envoyé au client (ID', newEntreprise.id, ') — renvoi possible depuis la page de vérification.');
        }
      } catch (emailError) {
        console.error('❌ ERREUR CRITIQUE: Impossible d\'envoyer l\'email de code de vérification:', emailError.message);
        console.error(`⚠️ Le client (ID ${newEntreprise.id}) n'a PAS reçu son code !`);
      }

      res.json({ success: true, message: 'Inscription complétée avec succès' });
    } else {
      console.log(`⚠️ Paiement non approuvé: ${status}`);
      res.json({ success: false, message: 'Paiement non approuvé' });
    }

  } catch (error) {
    console.error('Erreur webhook FedaPay:', error);
    res.status(500).json({ error: error.message });
  }
});

export default router;
