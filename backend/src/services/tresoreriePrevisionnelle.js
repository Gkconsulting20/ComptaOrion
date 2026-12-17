// Trésorerie prévisionnelle 30 jours (lot 7, Cap 16 déc. 2026).
//
// Parcours : au tableau de bord, le solde projeté jour par jour sur
// 30 jours à partir du solde actuel de tous les comptes actifs
// (soldeInitial + encaissements − décaissements). Les encaissements
// attendus sont le soldeRestant (jamais le montant TTC : un paiement
// partiel ne doit pas être recompté) des factures clients envoyées/en
// retard, placés à leur date d'échéance ; les décaissements attendus
// sont le soldeRestant des factures fournisseurs validées/partiellement
// payées, à leur échéance. Une facture déjà échue est placée au jour 1
// (aujourd'hui : à encaisser/payer immédiatement). Une facture sans
// échéance n'est jamais inventée dans la courbe : elle est signalée
// séparément. Une échéance au-delà de J+30 est hors horizon, signalée
// aussi. Alertes de tension : solde projeté négatif (première date) et
// chute forte (le minimum perd au moins la moitié du solde de départ).
//
// Inclusion forfaits : socle commun Base + Premium, comme le tableau de
// bord et la trésorerie dont c'est la lecture prévisionnelle directe.
// Lecture seule : la démo peut la voir, rien n'est écrit.

import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import {
  comptesBancaires,
  factures,
  facturesAchat,
  transactionsTresorerie,
} from '../schema.js';

export const HORIZON_PREVISION_JOURS = 30;
// Chute forte : le minimum projeté perd au moins cette part du solde de départ.
export const SEUIL_CHUTE_FORTE = 0.5;

export const STATUTS_CREANCES_PREVISION = Object.freeze(['envoyee', 'retard']);
export const STATUTS_DETTES_PREVISION = Object.freeze(['validee', 'partiellement_payee']);

function arrondir(montant) {
  return Math.round((Number(montant) || 0) * 100) / 100;
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function decalerJours(dateIso, jours) {
  const date = new Date(`${dateIso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + jours);
  return date.toISOString().slice(0, 10);
}

function ecartJours(debutIso, finIso) {
  return Math.round(
    (Date.parse(`${finIso}T00:00:00Z`) - Date.parse(`${debutIso}T00:00:00Z`)) / 86400000,
  );
}

/**
 * Calcul pur, testable sans base.
 * Jour 1 = aujourd'hui (dateReference), dernier point = J+horizon.
 * creances/dettes : [{ id, numero, soldeRestant, dateEcheance }]
 */
export function calculerPrevisionTresorerie({
  soldeActuel = 0,
  creances = [],
  dettes = [],
  dateReference = new Date().toISOString().slice(0, 10),
  horizonJours = HORIZON_PREVISION_JOURS,
} = {}) {
  const reference = dateOnly(dateReference) || new Date().toISOString().slice(0, 10);
  const horizon = Math.min(90, Math.max(1, Math.trunc(Number(horizonJours)) || HORIZON_PREVISION_JOURS));
  const depart = arrondir(soldeActuel);

  const jours = Array.from({ length: horizon + 1 }, (_, decalage) => ({
    jour: decalage + 1,
    decalage,
    date: decalerJours(reference, decalage),
    encaissements: 0,
    decaissements: 0,
    fluxNet: 0,
    soldeProjete: depart,
  }));

  const sansEcheance = { creances: [], dettes: [], totalCreances: 0, totalDettes: 0 };
  const horsHorizon = { creances: [], dettes: [], totalCreances: 0, totalDettes: 0 };
  const echues = { creances: [], dettes: [], totalCreances: 0, totalDettes: 0 };

  const placer = (facturesListe, sens) => {
    let total = 0;
    let totalHorizon = 0;
    for (const facture of facturesListe) {
      const montant = arrondir(facture.soldeRestant);
      if (!(montant > 0)) continue;
      total = arrondir(total + montant);
      const entree = {
        id: facture.id ?? null,
        numero: facture.numero ?? facture.numeroFacture ?? null,
        montant,
        dateEcheance: dateOnly(facture.dateEcheance),
      };
      if (!entree.dateEcheance) {
        sansEcheance[sens].push(entree);
        sansEcheance[sens === 'creances' ? 'totalCreances' : 'totalDettes'] =
          arrondir(sansEcheance[sens === 'creances' ? 'totalCreances' : 'totalDettes'] + montant);
        continue;
      }
      const decalage = ecartJours(reference, entree.dateEcheance);
      if (decalage > horizon) {
        horsHorizon[sens].push(entree);
        horsHorizon[sens === 'creances' ? 'totalCreances' : 'totalDettes'] =
          arrondir(horsHorizon[sens === 'creances' ? 'totalCreances' : 'totalDettes'] + montant);
        continue;
      }
      // Échue (échéance passée) ou due aujourd'hui : jour 1, immédiatement.
      const index = Math.max(0, decalage);
      if (decalage < 0) {
        echues[sens].push(entree);
        echues[sens === 'creances' ? 'totalCreances' : 'totalDettes'] =
          arrondir(echues[sens === 'creances' ? 'totalCreances' : 'totalDettes'] + montant);
      }
      if (sens === 'creances') jours[index].encaissements = arrondir(jours[index].encaissements + montant);
      else jours[index].decaissements = arrondir(jours[index].decaissements + montant);
      totalHorizon = arrondir(totalHorizon + montant);
    }
    return { total, totalHorizon };
  };

  const totauxCreances = placer(creances, 'creances');
  const totauxDettes = placer(dettes, 'dettes');

  let solde = depart;
  let minimum = null;
  for (const jour of jours) {
    jour.fluxNet = arrondir(jour.encaissements - jour.decaissements);
    solde = arrondir(solde + jour.fluxNet);
    jour.soldeProjete = solde;
    if (!minimum || solde < minimum.montant) {
      minimum = { montant: solde, date: jour.date, decalage: jour.decalage };
    }
  }

  const alertes = [];
  const premierNegatif = jours.find((jour) => jour.soldeProjete < 0);
  if (premierNegatif) {
    alertes.push({
      type: 'solde_negatif',
      date: premierNegatif.date,
      decalage: premierNegatif.decalage,
      montant: premierNegatif.soldeProjete,
      minimum: minimum.montant,
      dateMinimum: minimum.date,
      message: `Solde projeté négatif dès le ${premierNegatif.date} (${premierNegatif.soldeProjete} FCFA), minimum ${minimum.montant} FCFA le ${minimum.date}.`,
    });
  }
  if (depart > 0 && minimum.montant <= depart * (1 - SEUIL_CHUTE_FORTE)) {
    const chute = arrondir(depart - minimum.montant);
    alertes.push({
      type: 'chute_forte',
      date: minimum.date,
      decalage: minimum.decalage,
      montant: chute,
      soldeMinimum: minimum.montant,
      pourcentage: Math.round((chute / depart) * 100),
      message: `Chute forte : le solde projeté perd ${chute} FCFA (${Math.round((chute / depart) * 100)} % du solde actuel) au ${minimum.date}, minimum ${minimum.montant} FCFA.`,
    });
  }

  const soldeFinHorizon = jours[jours.length - 1].soldeProjete;
  return {
    dateReference: reference,
    horizonJours: horizon,
    dateFinHorizon: jours[jours.length - 1].date,
    soldeActuel: depart,
    soldeProjeteFinHorizon: soldeFinHorizon,
    // Alias historique de l'onglet Trésorerie > Prévisions.
    soldePrevu: soldeFinHorizon,
    variation: arrondir(soldeFinHorizon - depart),
    minimum,
    alertes,
    jours,
    creances: {
      total: totauxCreances.total,
      totalHorizon: totauxCreances.totalHorizon,
      count: creances.filter((f) => Number(f.soldeRestant) > 0).length,
    },
    dettes: {
      total: totauxDettes.total,
      totalHorizon: totauxDettes.totalHorizon,
      count: dettes.filter((f) => Number(f.soldeRestant) > 0).length,
    },
    echues,
    sansEcheance,
    horsHorizon,
  };
}

/**
 * Lecture base : 4 requêtes agrégées/légères EN PARALLÈLE, cloisonnées
 * entrepriseId. Aucun N+1 : le solde actuel est un seul agrégat SQL
 * (comptes actifs), les factures ouvertes sont lues en colonnes utiles.
 */
export async function chargerPrevisionTresorerie(db, entrepriseId, {
  dateReference,
  horizonJours = HORIZON_PREVISION_JOURS,
} = {}) {
  const eId = Number(entrepriseId);
  const [soldeInitialRows, mouvementsRows, creances, dettes] = await Promise.all([
    db.select({
      total: sql`COALESCE(SUM(${comptesBancaires.soldeInitial}), 0)`,
    }).from(comptesBancaires).where(and(
      eq(comptesBancaires.entrepriseId, eId),
      eq(comptesBancaires.actif, true),
    )),
    db.select({
      net: sql`COALESCE(SUM(CASE WHEN ${transactionsTresorerie.type} = 'encaissement' THEN ${transactionsTresorerie.montant} WHEN ${transactionsTresorerie.type} = 'decaissement' THEN -${transactionsTresorerie.montant} ELSE 0 END), 0)`,
    }).from(transactionsTresorerie)
      .innerJoin(comptesBancaires, and(
        eq(comptesBancaires.id, transactionsTresorerie.compteBancaireId),
        eq(comptesBancaires.entrepriseId, transactionsTresorerie.entrepriseId),
      ))
      .where(and(
        eq(transactionsTresorerie.entrepriseId, eId),
        eq(comptesBancaires.actif, true),
      )),
    db.select({
      id: factures.id,
      numero: factures.numeroFacture,
      clientId: factures.clientId,
      soldeRestant: factures.soldeRestant,
      dateEcheance: factures.dateEcheance,
    }).from(factures).where(and(
      eq(factures.entrepriseId, eId),
      inArray(factures.statut, [...STATUTS_CREANCES_PREVISION]),
      gt(factures.soldeRestant, '0'),
    )),
    db.select({
      id: facturesAchat.id,
      numero: facturesAchat.numeroFacture,
      fournisseurId: facturesAchat.fournisseurId,
      soldeRestant: facturesAchat.soldeRestant,
      dateEcheance: facturesAchat.dateEcheance,
    }).from(facturesAchat).where(and(
      eq(facturesAchat.entrepriseId, eId),
      inArray(facturesAchat.statut, [...STATUTS_DETTES_PREVISION]),
      gt(facturesAchat.soldeRestant, '0'),
    )),
  ]);

  const prevision = calculerPrevisionTresorerie({
    soldeActuel: Number(soldeInitialRows[0]?.total || 0) + Number(mouvementsRows[0]?.net || 0),
    creances,
    dettes,
    dateReference,
    horizonJours,
  });
  // Listes détaillées pour l'onglet Trésorerie > Prévisions (compat).
  prevision.creances.factures = creances.map((f) => ({
    id: f.id,
    numero: f.numero,
    montant: arrondir(f.soldeRestant),
    dateEcheance: dateOnly(f.dateEcheance),
    clientId: f.clientId,
  }));
  prevision.dettes.factures = dettes.map((f) => ({
    id: f.id,
    numero: f.numero,
    montant: arrondir(f.soldeRestant),
    dateEcheance: dateOnly(f.dateEcheance),
    fournisseurId: f.fournisseurId,
  }));
  return prevision;
}

/** Projection hebdomadaire dérivée du jour par jour (compat onglet Trésorerie). */
export function projectionParSemaine(prevision) {
  const semaines = [];
  for (let debut = 0; debut < prevision.jours.length; debut += 7) {
    const tranche = prevision.jours.slice(debut, debut + 7);
    semaines.push({
      semaine: semaines.length + 1,
      periode: `Semaine ${semaines.length + 1} (${tranche[0].date} - ${tranche[tranche.length - 1].date})`,
      encaissements: arrondir(tranche.reduce((s, j) => s + j.encaissements, 0)),
      decaissements: arrondir(tranche.reduce((s, j) => s + j.decaissements, 0)),
      soldePrevu: tranche[tranche.length - 1].soldeProjete,
    });
  }
  return semaines;
}
