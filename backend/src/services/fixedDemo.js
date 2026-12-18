/**
 * Démo fixe ComptaOrion (décision de Cap, 4 déc. 2026).
 *
 * UNE seule entreprise démo permanente (entreprise 41, utilisateur 43),
 * ouverte à chaque clic sur « Essayer la démo » — sans création, sans
 * attribution tournante — et restaurée chaque nuit par le reset
 * (wipe + reseed sur place, mêmes identifiants).
 *
 * Le reset est ATOMIQUE : wipe + réinitialisation du plan comptable +
 * reseed dans UNE seule transaction withTenantTransaction. Si le reseed
 * échoue, le wipe est annulé aussi : la démo garde ses données (modifiées
 * par les visiteurs) au lieu d'être vide. Le script est ré-exécutable :
 * un reset raté peut être relancé sans danger.
 *
 * Conservés par le reset : l'entreprise elle-même, l'utilisateur démo
 * (et le comptable, recréé par le seed), l'abonnement et la fiche SaaS.
 * Les sessions sont supprimées : les visiteurs sont déconnectés au reset.
 */
import { eq, sql } from 'drizzle-orm';
import { db } from '../db.js';
import { entreprises, users } from '../schema.js';
import { withTenantTransaction } from '../utils/rlsPolicies.js';
import { DELETE_STEPS } from './trialLifecycle.js';
import { getFixedDemoEntrepriseId, getFixedDemoUserId } from './demoGuard.js';
import { initializeSyscohadaForEnterprise } from './syscohadaService.js';
import { seedDemoEnterpriseTx } from './demoSeed.js';

// Tables conservées par le reset : l'abonnement et la fiche SaaS de la démo
// (l'utilisateur démo, lui, est conservé via la clause spéciale ci-dessous).
const WIPE_SKIPPED_TABLES = new Set(['abonnements', 'saas_clients']);

/**
 * Wipe des données de la démo fixe dans la transaction courante.
 * Réutilise DELETE_STEPS (ordre enfant → parent) en sautant les tables
 * conservées ; les utilisateurs sont supprimés SAUF l'utilisateur démo
 * (le comptable du seed est recréé par le reseed).
 *
 * Ordre particulier : `clotures_exercices` est supprimé EN PREMIER.
 * La base porte des triggers de garde d'exercice fermé
 * (orion_guard_fiscal_period_entry/line) qui refusent toute écriture
 * ou suppression sur ecritures/lignes_ecriture tant que l'exercice 2025
 * est fermé ; supprimer la clôture d'abord « rouvre » l'exercice pour
 * la durée de la transaction, puis le reseed le referme à la fin.
 */
async function wipeFixedDemoData(tx, entrepriseId, userId) {
  const steps = [...DELETE_STEPS];
  const clotureIndex = steps.findIndex((step) => step.table === 'clotures_exercices');
  const [clotureStep] = clotureIndex >= 0 ? steps.splice(clotureIndex, 1) : [null];
  const orderedSteps = clotureStep ? [clotureStep, ...steps] : steps;
  for (const step of orderedSteps) {
    if (WIPE_SKIPPED_TABLES.has(step.table)) continue;
    const where = step.table === 'users'
      ? sql`entreprise_id = ${entrepriseId} AND id <> ${userId}`
      : step.where(entrepriseId);
    await tx.execute(sql`DELETE FROM ${sql.identifier(step.table)} WHERE ${where}`);
  }
}

async function assertFixedDemoExists(entrepriseId, userId) {
  const eid = Number(entrepriseId);
  const uid = Number(userId);
  if (!Number.isSafeInteger(eid) || eid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) {
    throw new Error('Identifiants de la démo fixe invalides.');
  }
  // Entreprise et utilisateur en parallèle : l’ouverture de la démo payait
  // deux allers-retours Neon séquentiels (vitesse, 16 déc. 2026).
  const [[entreprise], [user]] = await Promise.all([
    db.select().from(entreprises).where(eq(entreprises.id, eid)).limit(1),
    db.select().from(users).where(eq(users.id, uid)).limit(1),
  ]);
  if (!entreprise) throw new Error(`Démo fixe introuvable : entreprise ${eid} absente.`);
  if (!entreprise.isDemo) throw new Error(`L'entreprise ${eid} n'est pas une démo : action refusée.`);
  if (!user || user.entrepriseId !== eid) {
    throw new Error(`Utilisateur démo ${uid} introuvable pour l'entreprise ${eid}.`);
  }
  return { entreprise, user };
}

/**
 * Ouvre la démo fixe : retourne { entreprise, user } — toujours les mêmes.
 * Ne crée JAMAIS rien : si la démo fixe n'existe plus, c'est une erreur
 * (à réparer par le reset, pas par une création à la demande).
 */
// Logo d'exemple de la démo (Cap, 16 déc. 2026) : les visiteurs voient
// le logo sur les rapports, factures et bulletins de la démo. Fichier
// statique public, aucun téléversement visiteur (démo lecture seule).
export const DEMO_LOGO_URL = '/logo-comptaorion.png';

export async function getFixedDemo(
  entrepriseId = getFixedDemoEntrepriseId(),
  userId = getFixedDemoUserId(),
) {
  const demo = await assertFixedDemoExists(entrepriseId, userId);
  // Auto-réparation idempotente : si le logo d'exemple a disparu
  // (ancienne base, reset antérieur), le reposer à l'ouverture. Même
  // chose pour la devise : la démo affiche XOF partout (Cap, 18 déc.
  // 2026), jamais l'ancien libellé. Jamais bloquant pour l'ouverture.
  if (demo.entreprise.logoUrl !== DEMO_LOGO_URL || demo.entreprise.factureAfficherLogo === false
    || demo.entreprise.devise !== 'XOF' || demo.entreprise.symboleDevise !== 'XOF') {
    try {
      const [updated] = await db.update(entreprises)
        .set({ logoUrl: DEMO_LOGO_URL, factureAfficherLogo: true, devise: 'XOF', symboleDevise: 'XOF', updatedAt: new Date() })
        .where(eq(entreprises.id, demo.entreprise.id)).returning();
      if (updated) demo.entreprise = updated;
    } catch (error) {
      console.error('Logo démo non reposé (démo ouverte quand même):', error?.message);
    }
  }
  return demo;
}

/**
 * Remet la démo fixe EXACTEMENT comme le seed (wipe + reseed sur place,
 * mêmes identifiants d'entreprise et d'utilisateur), dans UNE seule
 * transaction. Retourne le résumé du seed (totaux de l'exercice).
 */
export async function resetFixedDemo(
  entrepriseId = getFixedDemoEntrepriseId(),
  userId = getFixedDemoUserId(),
) {
  const { entreprise, user } = await assertFixedDemoExists(entrepriseId, userId);
  const summary = await withTenantTransaction(entreprise.id, async (tx) => {
    // Logo d'exemple, pays par défaut et devise XOF reposés à chaque
    // reset nocturne : la démo régénérée affiche XOF partout.
    await tx.update(entreprises)
      .set({ logoUrl: DEMO_LOGO_URL, factureAfficherLogo: true, pays: 'Togo', devise: 'XOF', symboleDevise: 'XOF', updatedAt: new Date() })
      .where(eq(entreprises.id, entreprise.id));
    await wipeFixedDemoData(tx, entreprise.id, user.id);
    await initializeSyscohadaForEnterprise(entreprise.id);
    return seedDemoEnterpriseTx(tx, entreprise.id, user.id);
  });
  return { entreprise, user, seed: summary };
}
