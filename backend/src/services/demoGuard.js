import { db } from '../db.js';
import { entreprises } from '../schema.js';
import { eq } from 'drizzle-orm';

export const DEMO_BLOCKED_MESSAGE = 'Démonstration en lecture seule : les données sont figées. Créez votre compte pour saisir vos propres données.';
export const DEMO_SUBSCRIPTION_NOTE = 'Démonstration — sans expiration d’essai';

/**
 * Démo fixe (décision de Cap, 4 déc. 2026) : UNE seule entreprise démo
 * permanente, toujours la même, restaurée chaque nuit par le reset.
 * Entreprise 41 / utilisateur 43 : la démo du pool la plus vérifiée
 * (24 ventes, 20 achats, 82 mouvements, exercice 2025 fermé).
 * Surchageables par variables d'environnement (tests).
 * Lecture paresseuse (fonction) pour que les tests puissent surcharger
 * les valeurs après l'import du module.
 */
export function getFixedDemoEntrepriseId() {
  const raw = Number(process.env.FIXED_DEMO_ENTREPRISE_ID || 41);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 41;
}

export function getFixedDemoUserId() {
  const raw = Number(process.env.FIXED_DEMO_USER_ID || 43);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 43;
}

/** Une entreprise est la démo fixe si son id est celui de la démo fixe. */
export const isFixedDemo = (entrepriseId) =>
  Number(entrepriseId) === getFixedDemoEntrepriseId();

/** Une entreprise démo est-elle concernée ? Lecture directe, sans RLS. */
export async function isDemoEntreprise(entrepriseId, executor = db) {
  const id = Number(entrepriseId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const [row] = await executor.select({ isDemo: entreprises.isDemo })
    .from(entreprises)
    .where(eq(entreprises.id, id))
    .limit(1);
  return row?.isDemo === true;
}

/** Lève une erreur 403 si l'entreprise est une démo. */
export async function assertNotDemoEntreprise(entrepriseId, executor = db) {
  if (await isDemoEntreprise(entrepriseId, executor)) {
    throw Object.assign(new Error(DEMO_BLOCKED_MESSAGE), { status: 403 });
  }
}

/** Adresses factices : aucun e-mail ne doit jamais leur être envoyé (R8). */
export function isDemoEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  return value.endsWith('@demo.comptaorion.com') || value.endsWith('.demo.invalid');
}
