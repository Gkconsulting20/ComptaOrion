// Comptes de trésorerie créés depuis la balance d'ouverture
// (Cap, 1er janv. 2027 : « est-ce que la banque se crée automatiquement
// lorsqu'on importe le bilan » — non, et il l'a confirmé à l'écran).
//
// Règle : une ligne de balance d'ouverture sur un compte de trésorerie
// (521 Banque, 571 Caisse, 5212 Mobile Money…) crée le compte de
// trésorerie correspondant, rattaché au compte comptable, avec le
// solde d'ouverture comme solde initial. Sans doublon : un compte de
// trésorerie déjà rattaché au même compte comptable n'est ni recréé
// ni écrasé.
//
// Rattrapage : les entreprises dont la balance est déjà importée sans
// comptes de trésorerie (cas de Cap) sont rattrapées au premier accès
// à Trésorerie (GET /tresorerie/comptes) : les comptes de classe 5
// porteurs d'un solde comptable et sans compte de trésorerie lié sont
// créés avec ce solde comme solde initial. Aucun réimport, aucun
// recommencement. Un compte supprimé volontairement alors que son
// solde comptable est nul n'est pas recréé (solde nul = rien à créer).

import { eq, sql } from 'drizzle-orm';
import { comptesBancaires, comptesComptables } from '../schema.js';

const normaliser = (v) => String(v || '')
  .toLocaleLowerCase('fr')
  .normalize('NFD')
  .replace(/[̀-ͯ]/g, '');

/**
 * Type de trésorerie d'un compte comptable, ou null si ce n'est pas un
 * compte de trésorerie utilisable (58 virements internes, 59
 * dépréciations, autres classes). Aucun code bloqué : le nom peut
 * qualifier un compte de classe 5 personnalisé.
 */
export function typeTresorerieCompte(numero, nom) {
  const code = String(numero || '').trim();
  const libelle = normaliser(nom);
  if (!code.startsWith('5')) return null;
  if (code.startsWith('58') || code.startsWith('59')) return null;
  if (libelle.includes('mobile') || code === '5212' || code.startsWith('5212')) return 'mobile money';
  if (code.startsWith('57') || libelle.includes('caisse')) return 'caisse';
  if (code.startsWith('52') || code.startsWith('53') || libelle.includes('banque')) return 'banque';
  return null;
}

export function nomCompteTresorerie(numero, nom, type) {
  const libelle = String(nom || '').trim();
  if (libelle) return libelle;
  if (type === 'caisse') return 'Caisse';
  if (type === 'mobile money') return 'Mobile Money';
  return `Banque ${numero || ''}`.trim();
}

/**
 * Lignes d'ouverture → comptes de trésorerie à créer (fonction pure).
 * lignes : [{ compteComptableId, numero, nom, debit, credit }]
 * existants : [{ compteComptableId }] déjà rattachés.
 * Retourne [{ compteComptableId, nomCompte, type, soldeInitial }].
 */
export function comptesTresorerieACreer(lignes, existants = []) {
  const dejaLies = new Set(
    (existants || []).map((c) => Number(c.compteComptableId)).filter(Number.isSafeInteger),
  );
  const parCompte = new Map();
  for (const ligne of lignes || []) {
    const compteComptableId = Number(ligne.compteComptableId);
    if (!Number.isSafeInteger(compteComptableId)) continue;
    const type = typeTresorerieCompte(ligne.numero, ligne.nom);
    if (!type) continue;
    const solde = Number(ligne.debit || 0) - Number(ligne.credit || 0);
    const actuel = parCompte.get(compteComptableId) || {
      compteComptableId,
      nomCompte: nomCompteTresorerie(ligne.numero, ligne.nom, type),
      type,
      soldeInitial: 0,
    };
    actuel.soldeInitial = Math.round((actuel.soldeInitial + solde) * 100) / 100;
    parCompte.set(compteComptableId, actuel);
  }
  return [...parCompte.values()].filter((c) => !dejaLies.has(c.compteComptableId));
}

/**
 * Crée en base les comptes de trésorerie manquants pour les lignes
 * données (import balance d'ouverture, dans la transaction d'import).
 */
export async function creerComptesTresorerieOuverture(executor, entrepriseId, lignes) {
  const existants = await executor.select({ compteComptableId: comptesBancaires.compteComptableId })
    .from(comptesBancaires)
    .where(eq(comptesBancaires.entrepriseId, entrepriseId));
  const aCreer = comptesTresorerieACreer(lignes, existants);
  const crees = [];
  for (const compte of aCreer) {
    const [created] = await executor.insert(comptesBancaires).values({
      entrepriseId,
      nomCompte: compte.nomCompte,
      type: compte.type,
      compteComptableId: compte.compteComptableId,
      soldeInitial: compte.soldeInitial.toFixed(2),
      soldeActuel: compte.soldeInitial.toFixed(2),
      actif: true,
    }).returning();
    crees.push(created);
  }
  return crees;
}

/**
 * Rattrapage des entreprises existantes : comptes de classe 5 avec un
 * solde comptable non nul et aucun compte de trésorerie lié → création
 * avec le solde comptable actuel comme solde initial. Appelé au
 * premier accès à Trésorerie ; idempotent (deuxième appel : rien).
 * Ne touche jamais un compte de trésorerie existant.
 */
export async function rattraperComptesTresorerie(executor, entrepriseId) {
  const comptes = await executor.select().from(comptesComptables)
    .where(eq(comptesComptables.entrepriseId, entrepriseId));
  const tresorerie = comptes.filter((c) => typeTresorerieCompte(c.numero, c.nom));
  if (!tresorerie.length) return [];
  const existants = await executor.select({ compteComptableId: comptesBancaires.compteComptableId })
    .from(comptesBancaires)
    .where(eq(comptesBancaires.entrepriseId, entrepriseId));
  const dejaLies = new Set(
    existants.map((c) => Number(c.compteComptableId)).filter(Number.isSafeInteger),
  );
  const manquants = tresorerie.filter((c) => !dejaLies.has(c.id));
  if (!manquants.length) return [];

  const soldes = await executor.execute(sql`
    SELECT le.compte_comptable_id,
           COALESCE(SUM(COALESCE(le.debit, 0) - COALESCE(le.credit, 0)), 0) AS solde
    FROM lignes_ecriture le
    JOIN ecritures e ON le.ecriture_id = e.id
    WHERE e.entreprise_id = ${entrepriseId}
      AND e.valide = true
      AND le.entreprise_id = ${entrepriseId}
    GROUP BY le.compte_comptable_id
  `);
  const soldeParCompte = new Map(
    (soldes.rows || soldes || []).map((r) => [Number(r.compte_comptable_id), Number(r.solde || 0)]),
  );
  const lignes = manquants
    .map((c) => ({
      compteComptableId: c.id,
      numero: c.numero,
      nom: c.nom,
      debit: Math.max(0, soldeParCompte.get(c.id) || 0),
      credit: Math.max(0, -(soldeParCompte.get(c.id) || 0)),
    }))
    // Solde nul : rien à rattraper, et un compte supprimé
    // volontairement à solde nul n'est pas recréé.
    .filter((l) => Math.abs(l.debit - l.credit) >= 0.005);
  if (!lignes.length) return [];
  return creerComptesTresorerieOuverture(executor, entrepriseId, lignes);
}
