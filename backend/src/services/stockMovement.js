// stockMovement.js — Helpers partagés pour les mouvements de stock
// (lot du 4 déc. 2026, validé par Cap le 30 nov. : rapport d'inventaire /
// journal des mouvements + piste d'audit par item, phase 1).
//
// Règles :
// - Aucune écriture comptable ici, que de la résolution d'entrepôt et de
//   la numérotation des inventaires d'ajustement.
// - On ne fabrique jamais un numéro de document sans la ligne en base :
//   chaque référence pointe vers un document réel (bon de réception,
//   facture, avoir, inventaire tournant).
// - `executor` est `db` ou la transaction `tx` de l'appelant : les
//   créations restent atomiques avec le mouvement qui les justifie.

import { eq, and, desc, sql } from 'drizzle-orm';
import {
  entrepots,
  stockParEntrepot,
  inventairesTournants,
  lignInventairesTournants,
} from '../schema.js';

// Référence factice historique des ajustements manuels (frontend) :
// `INV-<timestamp>` ne correspond à aucun inventaire tournant.
export function isFakeInventaireReference(reference) {
  return typeof reference === 'string' && /^INV-\d{10,}$/.test(reference.trim());
}

// Entrepôt d'un mouvement système (vente, retour, avoir...) : celui où le
// produit a le plus de stock disponible, sinon le premier entrepôt de
// l'entreprise, sinon null (aucun entrepôt créé — la colonne reste
// nullable pour ne pas bloquer les entreprises sans entrepôt).
export async function resolveEntrepotId(executor, entrepriseId, produitId) {
  const [stock] = await executor
    .select({ entrepotId: stockParEntrepot.entrepotId })
    .from(stockParEntrepot)
    .where(and(
      eq(stockParEntrepot.entrepriseId, entrepriseId),
      eq(stockParEntrepot.produitId, produitId),
      sql`COALESCE(${stockParEntrepot.quantiteDisponible}, 0) > 0`,
    ))
    .orderBy(desc(stockParEntrepot.quantiteDisponible))
    .limit(1);
  if (stock) return stock.entrepotId;
  const [first] = await executor
    .select({ id: entrepots.id })
    .from(entrepots)
    .where(eq(entrepots.entrepriseId, entrepriseId))
    .orderBy(entrepots.id)
    .limit(1);
  return first ? first.id : null;
}

// Ajuste le stock par entrepôt du même delta que produits.quantite.
// Tout chemin qui bouge le stock total (vente, retour avoir, ajustement)
// doit aussi bouger l'entrepôt, sinon l'état des stocks (quantités par
// entrepôt) diverge du stock réel après la première vente (constat du
// rejeu coûts du 16 déc. 2026 : 20 affichés pour 15 en stock).
// Sans entrepôt résolu, rien à ajuster (entreprises sans entrepôt).
export async function ajusterStockEntrepot(executor, { entrepriseId, produitId, entrepotId, delta }) {
  const change = Number(delta || 0);
  if (!entrepotId || !Number.isFinite(change) || change === 0) return false;
  const [current] = await executor
    .select()
    .from(stockParEntrepot)
    .where(and(
      eq(stockParEntrepot.entrepriseId, entrepriseId),
      eq(stockParEntrepot.produitId, produitId),
      eq(stockParEntrepot.entrepotId, entrepotId),
    ))
    .for('update')
    .limit(1);
  if (current) {
    await executor.update(stockParEntrepot).set({
      quantitePresente: Math.max(0, Number(current.quantitePresente || 0) + change).toFixed(3),
      quantiteDisponible: Math.max(0, Number(current.quantiteDisponible || 0) + change).toFixed(3),
      updatedAt: new Date(),
    }).where(and(
      eq(stockParEntrepot.id, current.id),
      eq(stockParEntrepot.entrepriseId, entrepriseId),
    ));
  } else if (change > 0) {
    await executor.insert(stockParEntrepot).values({
      entrepriseId,
      produitId,
      entrepotId,
      quantitePresente: change.toFixed(3),
      quantiteDisponible: change.toFixed(3),
    });
  }
  return true;
}

// Crée un inventaire tournant réel pour un ajustement manuel et renvoie
// la ligne avec son numéro (INV-AAAA-000NNN, même format que les bons de
// réception BR-AAAA-000NNN : numéro dérivé de l'id, donc unique).
// La ligne de comptage est créée quand la quantité comptée est fournie.
export async function creerInventaireAjustement(executor, {
  entrepriseId,
  entrepotId,
  produitId,
  quantiteSysteme,
  quantiteComptee,
  userId,
}) {
  const today = new Date().toISOString().slice(0, 10);
  const [inventaire] = await executor.insert(inventairesTournants).values({
    entrepriseId,
    entrepotId,
    dateDebut: today,
    dateFin: today,
    statut: 'valide',
    userId: userId || null,
  }).returning();
  const numero = `INV-${new Date(today).getFullYear()}-${String(inventaire.id).padStart(6, '0')}`;
  await executor.update(inventairesTournants)
    .set({ numero })
    .where(eq(inventairesTournants.id, inventaire.id));
  if (
    produitId
    && quantiteComptee !== undefined && quantiteComptee !== null && quantiteComptee !== ''
    && Number.isFinite(Number(quantiteComptee))
  ) {
    const systeme = Number(quantiteSysteme || 0);
    const comptee = Number(quantiteComptee);
    await executor.insert(lignInventairesTournants).values({
      inventaireId: inventaire.id,
      produitId,
      quantiteSysteme: systeme.toString(),
      quantiteComptee: comptee.toString(),
      ecart: (comptee - systeme).toString(),
    });
  }
  return { ...inventaire, numero };
}

// Référence d'un mouvement d'ajustement : garde la référence fournie si
// elle désigne un vrai document, sinon crée l'inventaire tournant et
// renvoie son numéro. Sans entrepôt, aucun inventaire n'est possible :
// la référence reste null (mieux qu'un faux numéro).
export async function referenceAjustement(executor, options) {
  const { reference, entrepotId } = options;
  if (reference && !isFakeInventaireReference(reference)) return reference;
  if (!entrepotId) return null;
  const inventaire = await creerInventaireAjustement(executor, options);
  return inventaire.numero;
}
