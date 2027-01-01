// Bilan après clôture d'exercice.
//
// Problème : les routes /bilan et /rapports/bilan calculaient les soldes en
// cumulant TOUTES les écritures valides depuis le début jusqu'à dateFin.
// Après une clôture, les écritures d'avant-clôture ET l'écriture d'ouverture
// à nouveaux (journal AN) qui les reprend étaient donc comptées deux fois
// (ex. 57 : 100 000 − 25 000 + 75 000 = 150 000 au lieu de 75 000).
//
// Correction en deux parties :
//   1. Base à nouveaux : les soldes repartent de la DERNIÈRE ouverture à
//      nouveaux ACTIVE (clotures_exercices.statut = 'ferme'). Les soldes
//      sont alors les lignes de cette écriture d'ouverture + les lignes des
//      écritures datées APRÈS elle. Sans ouverture active (jamais clôturé,
//      ou exercice réouvert), le comportement est inchangé : toutes les
//      lignes valides jusqu'à dateFin.
//   2. Signe de la classe 1 : la contribution d'un compte de capitaux
//      propres au passif total est −solde (crédit − débit). Un compte 129
//      débiteur (perte reportée) DIMINUE donc le passif, au lieu de
//      l'augmenter comme le faisait Math.abs(solde).
//
// Présentation signée (16 déc. 2026) : voir classerSoldesBilan —
// chaque ligne affichée porte sa contribution signée au total de sa
// section (perte reportée et dépréciations en négatif, soldes
// créditeurs de tiers en dettes, trésorerie créditrice en
// trésorerie passif), pour que les lignes s'additionnent aux totaux
// actif/passif affichés.
//
// Le résultat net (classes 6/7 sur [dateDebut, dateFin]) n'est pas modifié :
// l'écriture de clôture solde les comptes 6/7, donc leurs lignes
// d'avant-clôture s'annulent avec celles de la clôture dans la somme.

import { and, desc, eq, lte } from 'drizzle-orm';
import { cloturesExercices, ecritures } from '../schema.js';

/**
 * Dernière ouverture à nouveaux ACTIVE pour l'entreprise.
 * Source de vérité : la table clotures_exercices — la ligne la plus récente
 * avec statut = 'ferme', dont l'écriture d'ouverture est datée au plus tard
 * à dateFin (si dateFin est fourni ; sinon la plus récente).
 * Une ouverture réouverte (statut = 'reouvert') ne sert pas de base : ses
 * lignes sont annulées par la contrepassation de réouverture.
 * Retourne { ecritureOuvertureId, dateEcriture } ou null.
 */
export async function findLatestActiveOpening(executor, entrepriseId, dateFin) {
  if (!Number.isSafeInteger(entrepriseId) || entrepriseId <= 0) return null;
  const conditions = [
    eq(cloturesExercices.entrepriseId, entrepriseId),
    eq(cloturesExercices.statut, 'ferme'),
    eq(ecritures.entrepriseId, entrepriseId),
  ];
  if (dateFin) {
    conditions.push(lte(ecritures.dateEcriture, new Date(dateFin)));
  }
  const [row] = await executor
    .select({
      ecritureOuvertureId: cloturesExercices.ecritureOuvertureId,
      dateEcriture: ecritures.dateEcriture,
    })
    .from(cloturesExercices)
    .innerJoin(ecritures, eq(ecritures.id, cloturesExercices.ecritureOuvertureId))
    .where(and(...conditions))
    .orderBy(desc(cloturesExercices.dateOuvertureSuivante), desc(cloturesExercices.revision))
    .limit(1);
  if (!row || !row.ecritureOuvertureId || !row.dateEcriture) return null;
  return { ecritureOuvertureId: row.ecritureOuvertureId, dateEcriture: row.dateEcriture };
}

/** Normalise une date (chaîne 'YYYY-MM-DD' ou Date) en 'YYYY-MM-DD'. */
export function toDateOnly(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value || '').slice(0, 10);
}

function toTime(value) {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * Filtre les lignes comptables prises en compte pour le bilan.
 * Sans ouverture active : toutes les lignes (comportement historique).
 * Avec une ouverture : uniquement les lignes de l'écriture d'ouverture
 * elle-même (identifiée par son id) et celles des écritures datées
 * STRICTEMENT après la date d'ouverture. Les écritures d'avant-clôture —
 * y compris l'écriture de clôture — sont exclues : leurs soldes sont déjà
 * repris dans l'écriture d'ouverture.
 * Ligne attendue : { ecritureId, dateEcriture, compteId, debit, credit }.
 */
export function filterLignesBilan(lignes, opening) {
  if (!opening) return lignes;
  const dateOuverture = toTime(opening.dateEcriture);
  if (dateOuverture === null) return lignes;
  return lignes.filter((ligne) => {
    if (Number(ligne.ecritureId) === Number(opening.ecritureOuvertureId)) return true;
    const dateLigne = toTime(ligne.dateEcriture);
    return dateLigne !== null && dateLigne > dateOuverture;
  });
}

/** Soldes signés (débit − crédit) par compte. */
export function soldesParCompte(lignes) {
  const soldes = {};
  for (const ligne of lignes) {
    const compteId = ligne.compteId ?? ligne.compteComptableId;
    if (soldes[compteId] === undefined) soldes[compteId] = 0;
    soldes[compteId] += parseFloat(ligne.debit || 0) - parseFloat(ligne.credit || 0);
  }
  return soldes;
}

/**
 * Contribution d'un compte de classe 1 (ressources durables) au passif
 * total. Le passif total est (crédit − débit) : un solde créditeur
 * (ex. 101) l'augmente, un solde débiteur (ex. 129, perte reportée)
 * le diminue. Depuis le 16 déc. 2026, le montant AFFICHÉ de la ligne
 * est cette contribution signée : une perte reportée s'affiche en
 * négatif dans les capitaux propres, au lieu d'un positif qui ne
 * s'additionnait pas au total.
 */
export function contributionCapitauxPropres(solde) {
  return -solde;
}

/** Arrondi monétaire à 2 décimales (évite 4 016 395,4099999997). */
export function arrondirMontant(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Classification SYSCOHADA des soldes du bilan, partagée par
 * GET /rapports/bilan (affichage) et calculerBilan (GET /bilan).
 *
 * Présentation (16 déc. 2026) — chaque ligne porte :
 *   - soldeSigne : le solde comptable débit − crédit (négatif =
 *     solde créditeur, ex. 422 personnel ou 571 caisse créditrice) ;
 *   - solde : la contribution SIGNÉE de la ligne au total de sa
 *     section, telle qu'elle doit s'afficher. La somme des `solde`
 *     d'une section est son sous-total, et la somme des sections est
 *     le total actif / passif : les lignes affichées s'additionnent
 *     toujours aux totaux.
 * Règles de classement :
 *   - classe 1 (ressources durables) : solde = −soldeSigne ; un
 *     compte débiteur (129 perte reportée, 109 capital non appelé)
 *     s'affiche en négatif et diminue le passif ;
 *   - classe 2 : immobilisations au solde signé ; 28x/29x
 *     (amortissements, dépréciations) en déduction, affichés en
 *     négatif dans leur section ;
 *   - classe 3 : stocks au solde signé ; 39x (dépréciation des
 *     stocks) affiché en négatif dans l'actif circulant au lieu
 *     d'être déduit en silence du total ;
 *   - classe 4 : débiteur = créance à l'actif circulant, créditeur
 *     (ex. 422 personnel) = dette au passif, présentée en positif
 *     dans la colonne passif avec son soldeSigne négatif ; 49x
 *     (dépréciation des tiers) en négatif dans l'actif circulant ;
 *   - classe 5 : débiteur = trésorerie actif, créditeur (découvert
 *     bancaire, caisse créditrice 571) = TRÉSORERIE PASSIF, section
 *     distincte des dettes, présentée en positif au passif ;
 *   - classes 6/7 : portées par le résultat de l'exercice ;
 *   - tout autre code (plan personnalisé, classe 8/9 ou code non
 *     numérique — aucun code n'est bloqué) : classé selon le signe,
 *     débiteur à l'actif circulant, créditeur en dettes, pour
 *     qu'aucun solde ne disparaisse du bilan ni ne déséquilibre
 *     les totaux.
 * comptes : [{ id, numero, nom }] ; soldes : objet id → solde signé
 * débit − crédit ; resultatNet : résultat de la période (signé).
 */
export function classerSoldesBilan({ comptes, soldes, resultatNet = 0 }) {
  const actif = {
    immobilise: [],
    amortissements: [],
    circulant: [],
    tresorerie: [],
    total: 0,
    totalBrut: 0,
    totalAmortissements: 0,
  };
  const passif = {
    capitaux: [],
    dettes: [],
    tresoreriePassif: [],
    resultatExercice: arrondirMontant(resultatNet),
    total: 0,
  };

  const ajouter = (section, compte, soldeSigne, contribution) => {
    section.push({
      id: compte.id,
      numero: compte.numero,
      nom: compte.nom,
      solde: arrondirMontant(contribution),
      soldeSigne: arrondirMontant(soldeSigne),
      sens: soldeSigne < 0 ? 'créditeur' : 'débiteur',
    });
  };

  for (const compte of comptes) {
    const numero = String(compte.numero ?? '');
    const classe = numero.charAt(0);
    if (classe === '6' || classe === '7') continue;
    const soldeSigne = Number(soldes[compte.id] || 0);
    if (Math.abs(soldeSigne) < 0.005) continue;

    if (classe === '1') {
      ajouter(passif.capitaux, compte, soldeSigne, contributionCapitauxPropres(soldeSigne));
    } else if (classe === '2' && (numero.startsWith('28') || numero.startsWith('29'))) {
      ajouter(actif.amortissements, compte, soldeSigne, soldeSigne);
    } else if (classe === '2') {
      ajouter(actif.immobilise, compte, soldeSigne, soldeSigne);
    } else if (classe === '3' || (classe === '4' && numero.startsWith('49'))) {
      // Stocks, dépréciations de stocks (39x) et de tiers (49x) :
      // contribution signée dans l'actif circulant.
      ajouter(actif.circulant, compte, soldeSigne, soldeSigne);
    } else if (classe === '5' && soldeSigne < 0) {
      ajouter(passif.tresoreriePassif, compte, soldeSigne, -soldeSigne);
    } else if (classe === '5') {
      ajouter(actif.tresorerie, compte, soldeSigne, soldeSigne);
    } else if (soldeSigne > 0) {
      // Classe 4 débitrice (créances) et codes personnalisés débiteurs.
      ajouter(actif.circulant, compte, soldeSigne, soldeSigne);
    } else {
      // Classe 4 créditrice (ex. 422) et codes personnalisés créditeurs.
      ajouter(passif.dettes, compte, soldeSigne, -soldeSigne);
    }
  }

  // Résultat de l'exercice dans les capitaux propres, signé :
  // bénéfice en positif (120), perte en négatif (129).
  if (Math.abs(resultatNet) > 0.005) {
    const isPerte = resultatNet < 0;
    passif.capitaux.push({
      id: 'resultat',
      numero: isPerte ? '129' : '120',
      nom: isPerte ? "Résultat de l'exercice (Perte)" : "Résultat de l'exercice (Bénéfice)",
      solde: arrondirMontant(resultatNet),
      soldeSigne: arrondirMontant(-resultatNet),
      sens: isPerte ? 'débiteur' : 'créditeur',
      isResultat: true,
      isPerte,
    });
  }

  const trier = (section) => section.sort((a, b) => String(a.numero).localeCompare(String(b.numero)));
  [actif.immobilise, actif.amortissements, actif.circulant, actif.tresorerie,
    passif.capitaux, passif.dettes, passif.tresoreriePassif].forEach(trier);

  const somme = (section) => arrondirMontant(section.reduce((total, item) => total + item.solde, 0));
  actif.totalBrut = somme(actif.immobilise);
  actif.totalAmortissements = arrondirMontant(-somme(actif.amortissements));
  actif.total = arrondirMontant(
    somme(actif.immobilise) + somme(actif.amortissements)
    + somme(actif.circulant) + somme(actif.tresorerie),
  );
  passif.total = arrondirMontant(
    somme(passif.capitaux) + somme(passif.dettes) + somme(passif.tresoreriePassif),
  );

  return { actif, passif };
}

/**
 * Calcul complet du bilan (GET /bilan) à partir de lignes brutes,
 * sans accès base : utile pour les tests.
 * comptes : [{ id, numero, nom }] ; lignes : { ecritureId, dateEcriture,
 * compteId, debit, credit } ; opening : { ecritureOuvertureId, dateEcriture }
 * ou null ; dateDebut / dateFin : bornes de la période du résultat net.
 * Même classification signée que GET /rapports/bilan
 * (classerSoldesBilan), présentée avec les noms historiques
 * (immobilisations, stocksCreances, capitauxPropres, montant).
 */
export function calculerBilan({ comptes, lignes, opening, dateDebut, dateFin }) {
  const lignesPrises = filterLignesBilan(lignes, opening);
  const soldesMap = soldesParCompte(lignesPrises);

  // Résultat porté au bilan (classe 6 / 7) : MÊME base que les soldes
  // du bilan (lignesPrises : ouverture active + lignes postérieures, ou
  // tout jusqu'à dateFin sans clôture), JAMAIS limité à dateDebut.
  // Avant le 1er janv. 2027, le résultat ne couvrait que [dateDebut,
  // dateFin] alors que les soldes étaient cumulés : un bilan demandé
  // sur 2027 pour un exercice 2026 non clôturé sortait déséquilibré
  // (démo : actif 4 016 395,41, passif 5 039 845,41). Le compte de
  // résultat, lui, reste sur la période demandée. Après une clôture,
  // les lignes 6/7 d'avant-clôture sont exclues par lignesPrises et le
  // résultat reporté vit dans l'ouverture (120/129) : pas de double
  // comptage. dateDebut est conservé dans la signature pour les
  // appelants, sans effet sur l'équilibre du bilan.
  void dateDebut;
  let totalCharges = 0;
  let totalProduits = 0;
  const comptesById = new Map(comptes.map((c) => [c.id, c]));
  for (const ligne of lignesPrises) {
    if (dateFin && toTime(ligne.dateEcriture) > toTime(dateFin)) continue;
    const compte = comptesById.get(ligne.compteId);
    if (!compte) continue;
    const debit = parseFloat(ligne.debit || 0);
    const credit = parseFloat(ligne.credit || 0);
    if (compte.numero.startsWith('6')) totalCharges += debit - credit;
    else if (compte.numero.startsWith('7')) totalProduits += credit - debit;
  }
  const resultatNet = arrondirMontant(totalProduits - totalCharges);

  const { actif, passif } = classerSoldesBilan({ comptes, soldes: soldesMap, resultatNet });
  const presenter = (section) => section.map((item) => ({
    compte: item.numero,
    nom: item.nom,
    montant: item.solde,
    soldeSigne: item.soldeSigne,
    sens: item.sens,
  }));

  return {
    actif: {
      immobilisations: presenter(actif.immobilise),
      amortissements: presenter(actif.amortissements),
      stocksCreances: presenter(actif.circulant),
      tresorerie: presenter(actif.tresorerie),
      total: actif.total,
    },
    passif: {
      capitauxPropres: presenter(passif.capitaux),
      dettes: presenter(passif.dettes),
      tresoreriePassif: presenter(passif.tresoreriePassif),
      total: passif.total,
    },
    resultatNet,
    totalCharges: arrondirMontant(totalCharges),
    totalProduits: arrondirMontant(totalProduits),
    equilibre: Math.abs(actif.total - passif.total) < 0.01,
  };
}
