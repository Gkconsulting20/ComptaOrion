// stockAdjustmentAccounting.js — Écriture OD d'ajustement d'inventaire
// (décision de Cap, 13 déc. 2026 : « il faut prévoir une OD parce que la
// cause de l'écart peut être un bris ou un vol, dans ce cas le bon compte
// doit être débité par le comptable »).
//
// Règles :
// - Un écart de comptage génère une écriture au journal OD, valorisée au
//   coût moyen pondéré du produit, pour que le stock physique et le compte
//   de stock (rôle configurable « stock », défaut SYSCOHADA 31) concordent.
// - Écart négatif (physique < système) : débit du compte choisi par le
//   comptable / crédit du compte de stock.
// - Écart positif : débit du compte de stock / crédit du compte choisi.
// - Aucun compte n'est bloqué ni imposé (règle de Cap : l'utilisateur
//   définit ses codes, SYSCOHADA par défaut, modifiable). Les causes
//   prédéfinies proposent un compte par défaut raisonnable, toujours
//   remplaçable par n'importe quel compte actif du plan de l'entreprise,
//   y compris un code personnalisé hors SYSCOHADA.

import { eq, and, sql } from 'drizzle-orm';
import { comptesComptables, ecritures, lignesEcritures, journaux } from '../schema.js';
import { generateNumeroEcriture, getCompteByNumero, getCompteByNumeroExact } from './comptabiliteService.js';

export const CAUSES_ECART_INVENTAIRE = [
  { key: 'bris', label: 'Bris / casse', compteDefautNegatif: '658', compteDefautPositif: '758' },
  { key: 'vol', label: 'Vol / disparition', compteDefautNegatif: '658', compteDefautPositif: '758' },
  { key: 'perte', label: 'Perte / détérioration', compteDefautNegatif: '6031', compteDefautPositif: '758' },
  { key: 'ecart_negatif', label: 'Écart négatif inexpliqué', compteDefautNegatif: '6031', compteDefautPositif: '758' },
  { key: 'ecart_positif', label: 'Écart positif (surplus)', compteDefautNegatif: '6031', compteDefautPositif: '758' },
  { key: 'autre', label: 'Autre cause', compteDefautNegatif: '6031', compteDefautPositif: '758' },
];

const CAUSE_BY_KEY = new Map(CAUSES_ECART_INVENTAIRE.map((cause) => [cause.key, cause]));

export function normaliserCauseEcart(cause, ecart) {
  const key = String(cause || '').trim().toLowerCase();
  if (CAUSE_BY_KEY.has(key)) return CAUSE_BY_KEY.get(key);
  // Cause libre saisie par le comptable : on la garde comme libellé.
  if (key) return { key: 'autre', label: String(cause).trim(), compteDefautNegatif: '6031', compteDefautPositif: '758' };
  return CAUSE_BY_KEY.get(Number(ecart) > 0 ? 'ecart_positif' : 'perte');
}

export function compteDefautPourCause(cause, ecart) {
  const resolved = normaliserCauseEcart(cause, ecart);
  return Number(ecart) > 0 ? resolved.compteDefautPositif : resolved.compteDefautNegatif;
}

// Écart signé d'un comptage : quantité comptée − quantité système.
// C'est le signe qui manquait : un comptage supérieur au système doit
// AUGMENTER le stock, pas le diminuer.
export function calculerEcartComptage(quantiteSysteme, quantiteComptee) {
  return Number(quantiteComptee) - Number(quantiteSysteme || 0);
}

export function montantEcartInventaire(ecart, coutUnitaire) {
  return Math.round(Math.abs(Number(ecart) || 0) * Math.max(0, Number(coutUnitaire) || 0) * 100) / 100;
}

function erreur(message, status = 422) {
  return Object.assign(new Error(message), { status });
}

async function resoudreCompteContrepartie(tx, { entrepriseId, cause, ecart, compteContrepartieId, compteContrepartieNumero }) {
  if (compteContrepartieId) {
    const [compte] = await tx.select().from(comptesComptables).where(and(
      eq(comptesComptables.id, parseInt(compteContrepartieId)),
      eq(comptesComptables.entrepriseId, entrepriseId),
      eq(comptesComptables.actif, true),
    )).limit(1);
    if (!compte) {
      throw erreur('Le compte de contrepartie choisi est introuvable ou inactif dans le plan comptable de l’entreprise.', 400);
    }
    return compte;
  }
  if (compteContrepartieNumero) {
    const numero = String(compteContrepartieNumero).trim();
    const compte = await getCompteByNumeroExact(entrepriseId, numero, tx);
    if (!compte) {
      throw erreur(`Le compte ${numero} n’existe pas dans le plan comptable. Créez-le d’abord dans Comptabilité → Plan comptable, puis refaites le comptage.`, 400);
    }
    return compte;
  }
  const numeroDefaut = compteDefautPourCause(cause, ecart);
  const compte = (await getCompteByNumeroExact(entrepriseId, numeroDefaut, tx))
    || (await getCompteByNumero(entrepriseId, numeroDefaut, tx));
  if (!compte) {
    throw erreur(`Aucun compte de contrepartie par défaut (${numeroDefaut}) dans le plan comptable : choisissez le compte à ${Number(ecart) > 0 ? 'créditer' : 'débiter'} pour cet écart.`);
  }
  return compte;
}

async function resoudreJournalOD(tx, entrepriseId) {
  const [journal] = await tx.select().from(journaux).where(and(
    eq(journaux.entrepriseId, entrepriseId),
    sql`upper(${journaux.code}) = 'OD'`,
  )).limit(1);
  if (journal) return journal;
  const [created] = await tx.insert(journaux).values({
    entrepriseId,
    code: 'OD',
    nom: 'Journal des Opérations Diverses',
    type: 'od',
  }).returning();
  return created;
}

// Crée l'écriture OD de l'écart dans la transaction de l'appelant.
// Retourne null si le montant est nul (produit sans coût : rien à
// comptabiliser, l'appelant le signale), sinon le détail de l'écriture.
export async function creerEcritureODajustementInventaire(tx, {
  entrepriseId,
  produit,
  ecart,
  coutUnitaire,
  cause,
  compteContrepartieId = null,
  compteContrepartieNumero = null,
  reference = null,
  userId = null,
  dateEcriture = null,
}) {
  const ecartSigne = Number(ecart);
  if (!Number.isFinite(ecartSigne) || ecartSigne === 0) return null;
  const montant = montantEcartInventaire(ecartSigne, coutUnitaire);
  if (montant <= 0) return null;

  const causeResolue = normaliserCauseEcart(cause, ecartSigne);
  const compteStock = await getCompteByNumero(entrepriseId, '31', tx, 'stock');
  if (!compteStock) {
    throw erreur('Aucun compte de stock configuré (rôle « stock », défaut SYSCOHADA 31) : configurez-le dans Comptabilité → Plan comptable → Comptes automatiques avant de comptabiliser l’écart.');
  }
  const compteContrepartie = await resoudreCompteContrepartie(tx, {
    entrepriseId,
    cause: causeResolue.key,
    ecart: ecartSigne,
    compteContrepartieId,
    compteContrepartieNumero,
  });
  if (compteContrepartie.id === compteStock.id) {
    throw erreur('Le compte de contrepartie ne peut pas être le compte de stock lui-même : choisissez le compte de charge ou de produit correspondant à la cause.', 400);
  }

  const journal = await resoudreJournalOD(tx, entrepriseId);
  const date = dateEcriture || new Date().toISOString().slice(0, 10);
  const numeroEcriture = await generateNumeroEcriture(entrepriseId, journal, date, tx);
  const libelle = `Ajustement d’inventaire — ${causeResolue.label} — ${produit.nom}${reference ? ` (${reference})` : ''}`;

  const [ecriture] = await tx.insert(ecritures).values({
    entrepriseId,
    journalId: journal.id,
    numeroEcriture,
    numeroPiece: reference || numeroEcriture,
    dateEcriture: date,
    libelle,
    valide: true,
    userId: userId || null,
  }).returning();

  // Écart négatif : débit contrepartie / crédit stock.
  // Écart positif : débit stock / crédit contrepartie.
  const lignes = ecartSigne < 0
    ? [
      { compte: compteContrepartie, debit: montant, credit: 0 },
      { compte: compteStock, debit: 0, credit: montant },
    ]
    : [
      { compte: compteStock, debit: montant, credit: 0 },
      { compte: compteContrepartie, debit: 0, credit: montant },
    ];
  for (const ligne of lignes) {
    await tx.insert(lignesEcritures).values({
      entrepriseId,
      ecritureId: ecriture.id,
      compteComptableId: ligne.compte.id,
      libelle,
      debit: ligne.debit.toFixed(2),
      credit: ligne.credit.toFixed(2),
    });
  }

  return {
    ecritureId: ecriture.id,
    numeroEcriture,
    journal: journal.code,
    dateEcriture: date,
    libelle,
    cause: causeResolue.key,
    causeLabel: causeResolue.label,
    ecart: ecartSigne,
    coutUnitaire: Number(coutUnitaire),
    montant,
    sens: ecartSigne < 0 ? 'negatif' : 'positif',
    compteStock: { id: compteStock.id, numero: compteStock.numero, nom: compteStock.nom },
    compteContrepartie: { id: compteContrepartie.id, numero: compteContrepartie.numero, nom: compteContrepartie.nom },
  };
}
