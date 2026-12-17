// Rapprochement bancaire assisté (lot 5, Cap 16 déc. 2026).
// Fonctions pures : lecture tolérante d'un relevé CSV et propositions
// automatiques de pointage. Aucune écriture ici ; la validation reste
// manuelle, ligne par ligne, dans les routes trésorerie.
import { parseCSV, parseLocalizedNumber } from './dataImportParsers.js';

export const FENETRE_JOURS_PROPOSITION = 10;
export const MAX_LIGNES_RELEVE = 5000;

function normaliserEntete(valeur) {
  return String(valeur ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const ALIAS = {
  date: ['date', 'date operation', 'date d operation', 'date de l operation', 'date comptable', 'jour', 'date valeur'],
  libelle: ['libelle', 'description', 'intitule', 'operation', 'details', 'detail', 'motif', 'designation', 'nature', 'texte'],
  debit: ['debit', 'retrait', 'sortie', 'decaissement', 'montant debit'],
  credit: ['credit', 'versement', 'entree', 'encaissement', 'montant credit', 'depot'],
  montant: ['montant', 'montant signe', 'amount', 'valeur', 'montant operation'],
  reference: ['reference', 'ref', 'numero', 'numero piece', 'piece', 'cheque', 'numero cheque', 'id operation'],
};

function trouverColonne(headers, champ) {
  const normalises = headers.map(normaliserEntete);
  for (const alias of ALIAS[champ]) {
    const index = normalises.indexOf(alias);
    if (index >= 0) return headers[index];
  }
  // Repli : en-tête qui contient l'alias (ex. « Date opération bancaire »).
  for (const alias of ALIAS[champ]) {
    const index = normalises.findIndex((h) => h.includes(alias));
    if (index >= 0) return headers[index];
  }
  return null;
}

// Dates acceptées : JJ/MM/AAAA, JJ-MM-AAAA, JJ.MM.AAAA, JJ/MM/AA et
// ISO AAAA-MM-JJ (heure éventuelle ignorée). Retourne 'AAAA-MM-JJ' ou null.
export function parseDateReleve(valeur) {
  const texte = String(valeur ?? '').trim();
  if (!texte) return null;
  let annee; let mois; let jour;
  const iso = texte.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  const fr = texte.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (iso) {
    [, annee, mois, jour] = iso.map(Number);
  } else if (fr) {
    [, jour, mois, annee] = fr.map(Number);
    if (annee < 100) annee += 2000;
  } else {
    return null;
  }
  const date = new Date(Date.UTC(annee, mois - 1, jour));
  if (date.getUTCFullYear() !== annee || date.getUTCMonth() !== mois - 1 || date.getUTCDate() !== jour) {
    return null;
  }
  return `${annee}-${String(mois).padStart(2, '0')}-${String(jour).padStart(2, '0')}`;
}

// Montants français : espaces (y compris insécables), virgule décimale,
// suffixe FCFA/XOF, parenthèses ou signe moins final pour les négatifs.
export function parseMontantReleve(valeur) {
  let texte = String(valeur ?? '').trim();
  if (!texte) return null;
  texte = texte.replace(/\b(FCFA|XOF|F\s*CFA)\b/gi, '').trim();
  let negatif = false;
  if (/^\(.*\)$/.test(texte)) { negatif = true; texte = texte.slice(1, -1).trim(); }
  if (texte.endsWith('-')) { negatif = true; texte = texte.slice(0, -1).trim(); }
  const nombre = parseLocalizedNumber(texte);
  if (nombre === null) return null;
  return negatif ? -Math.abs(nombre) : nombre;
}

function ligneDepuisValeurs({ ligneSource, dateBrute, libelle, reference, debitBrut, creditBrut, montantBrut }) {
  const dateOperation = parseDateReleve(dateBrute);
  if (!dateOperation) throw new Error(`Date illisible : « ${String(dateBrute ?? '').trim()} »`);
  let montantSigne = null;
  const debit = debitBrut !== undefined && debitBrut !== null && String(debitBrut).trim() !== ''
    ? parseMontantReleve(debitBrut) : null;
  const credit = creditBrut !== undefined && creditBrut !== null && String(creditBrut).trim() !== ''
    ? parseMontantReleve(creditBrut) : null;
  if (debit !== null || credit !== null) {
    if (debit && credit) throw new Error('Débit et crédit renseignés sur la même ligne.');
    montantSigne = credit ? Math.abs(credit) : -Math.abs(debit || 0);
  } else if (montantBrut !== undefined && montantBrut !== null && String(montantBrut).trim() !== '') {
    montantSigne = parseMontantReleve(montantBrut);
  }
  if (montantSigne === null || montantSigne === 0) {
    throw new Error('Montant absent ou nul.');
  }
  return {
    ligneSource,
    dateOperation,
    libelle: String(libelle ?? '').trim() || null,
    reference: String(reference ?? '').trim() || null,
    montantSigne: Math.round(montantSigne * 100) / 100,
  };
}

// Lit un relevé CSV (séparateurs ; , tabulation | détectés par parseCSV).
// Les lignes invalides sont collectées dans `erreurs`, les valides gardées.
// Sans en-tête reconnu mais première cellule = date : colonnes positionnelles
// date, libellé, montant signé (3) ou date, libellé, débit, crédit (4+).
export function parseReleveBancaireCsv(buffer) {
  const { headers, rows } = parseCSV(buffer);
  if (headers.length === 0) {
    throw new Error('Le fichier de relevé est vide.');
  }
  const colonnes = {
    date: trouverColonne(headers, 'date'),
    libelle: trouverColonne(headers, 'libelle'),
    debit: trouverColonne(headers, 'debit'),
    credit: trouverColonne(headers, 'credit'),
    montant: trouverColonne(headers, 'montant'),
    reference: trouverColonne(headers, 'reference'),
  };
  const sansEntete = !colonnes.date && parseDateReleve(headers[0]) !== null;
  if (!sansEntete && !colonnes.date) {
    throw new Error('Colonne date introuvable dans le relevé (en-têtes attendus : Date, Libellé, Débit/Crédit ou Montant).');
  }
  if (!sansEntete && !colonnes.debit && !colonnes.credit && !colonnes.montant) {
    throw new Error('Colonnes Débit/Crédit ou Montant introuvables dans le relevé.');
  }

  const lignes = [];
  const erreurs = [];
  const traiter = (ligneSource, valeurs) => {
    try {
      lignes.push(ligneDepuisValeurs({ ligneSource, ...valeurs }));
    } catch (err) {
      erreurs.push({ ligne: ligneSource, erreur: err.message });
    }
  };

  if (sansEntete) {
    const toutes = [
      { ligne: 1, valeurs: headers },
      ...rows.map((row) => ({ ligne: row.ligne, valeurs: headers.map((h) => row.data[h]) })),
    ];
    for (const { ligne, valeurs } of toutes) {
      if (valeurs.length >= 4) {
        traiter(ligne, { dateBrute: valeurs[0], libelle: valeurs[1], debitBrut: valeurs[2], creditBrut: valeurs[3], reference: valeurs[4] });
      } else {
        traiter(ligne, { dateBrute: valeurs[0], libelle: valeurs[1], montantBrut: valeurs[2] });
      }
    }
  } else {
    for (const row of rows) {
      traiter(row.ligne, {
        dateBrute: row.data[colonnes.date],
        libelle: colonnes.libelle ? row.data[colonnes.libelle] : null,
        reference: colonnes.reference ? row.data[colonnes.reference] : null,
        debitBrut: colonnes.debit ? row.data[colonnes.debit] : undefined,
        creditBrut: colonnes.credit ? row.data[colonnes.credit] : undefined,
        montantBrut: colonnes.montant ? row.data[colonnes.montant] : undefined,
      });
    }
  }

  if (lignes.length > MAX_LIGNES_RELEVE) {
    throw new Error(`Relevé trop volumineux : ${lignes.length} lignes (maximum ${MAX_LIGNES_RELEVE}).`);
  }
  if (lignes.length === 0) {
    throw new Error('Aucune ligne valide dans le relevé. Vérifiez les colonnes Date, Libellé et Débit/Crédit ou Montant.');
  }
  const dates = lignes.map((l) => l.dateOperation).sort();
  return { lignes, erreurs, dateDebut: dates[0], dateFin: dates[dates.length - 1] };
}

const MOTS_VIDES = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'au', 'aux', 'et', 'en', 'par', 'pour', 'sur', 'virement', 'paiement', 'reglement', 'operation', 'bancaire', 'ref']);

function jetons(texte) {
  return new Set(normaliserEntete(texte).split(' ')
    .filter((mot) => mot.length >= 3 && !MOTS_VIDES.has(mot)));
}

// Similarité de libellé 0..1 (recouvrement de mots significatifs).
export function similariteLibelle(a, b) {
  const jetonsA = jetons(a);
  const jetonsB = jetons(b);
  if (jetonsA.size === 0 || jetonsB.size === 0) return 0;
  let communs = 0;
  for (const mot of jetonsA) if (jetonsB.has(mot)) communs++;
  return communs / Math.min(jetonsA.size, jetonsB.size);
}

export function montantSigneTransaction(transaction) {
  const montant = Math.abs(parseFloat(transaction.montant || 0));
  return transaction.type === 'encaissement' ? montant : -montant;
}

function ecartJours(dateA, dateB) {
  const a = Date.parse(`${String(dateA).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(dateB).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return Infinity;
  return Math.abs(Math.round((a - b) / 86400000));
}

// Propositions pour une ligne de relevé : montant signé strictement égal,
// date proche (fenêtre 10 jours), score 0..100 = montant 50 + date 30 +
// libellé 20. Les transactions déjà pointées sont exclues.
export function propositionsPourLigne(ligne, transactions, { fenetreJours = FENETRE_JOURS_PROPOSITION, limite = 5 } = {}) {
  const montantLigne = parseFloat(ligne.montantSigne);
  const propositions = [];
  for (const transaction of transactions) {
    if (transaction.rapproche) continue;
    if (Math.abs(montantSigneTransaction(transaction) - montantLigne) > 0.005) continue;
    const jours = ecartJours(ligne.dateOperation, transaction.dateTransaction);
    if (jours > fenetreJours) continue;
    const similarite = similariteLibelle(
      `${ligne.libelle || ''} ${ligne.reference || ''}`,
      `${transaction.description || ''} ${transaction.tiersNom || ''} ${transaction.numeroPiece || ''}`,
    );
    const score = Math.round(50 + 30 * (1 - jours / (fenetreJours + 1)) + 20 * similarite);
    propositions.push({ transaction, score, ecartJours: jours, similariteLibelle: Math.round(similarite * 100) / 100 });
  }
  return propositions.sort((a, b) => b.score - a.score || a.ecartJours - b.ecartJours).slice(0, limite);
}

// Solde rapproché d'un compte = solde initial + transactions pointées
// (signées). L'écart compare au solde du relevé quand il est connu.
export function calculerSoldeRapproche({ soldeInitial = 0, transactionsPointees = [], soldeReleve = null }) {
  const soldeRapproche = Math.round(
    (parseFloat(soldeInitial || 0) + transactionsPointees.reduce((somme, t) => somme + montantSigneTransaction(t), 0)) * 100,
  ) / 100;
  const ecart = soldeReleve === null || soldeReleve === undefined
    ? null
    : Math.round((parseFloat(soldeReleve) - soldeRapproche) * 100) / 100;
  return { soldeRapproche, ecart };
}
