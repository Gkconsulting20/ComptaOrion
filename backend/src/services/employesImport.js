// Import Employés / Paie (Cap, 1er janv. 2027 : « pour éviter de créer
// manuellement les employés il faudra prévoir aussi l'import du
// dossier de la paie »). Même parcours que les autres imports :
// mapping des colonnes, validation ligne par ligne, erreurs par ligne.
// Doublons par matricule signalés, jamais de création en double.

import { parseLocalizedNumber } from './dataImportParsers.js';

// Dossier complet (précision de Cap, 1er janv. 2027) : « toutes les
// informations, le solde des vacances, l'information complète sur
// l'employé, son employeur » — 35 colonnes couvrant tout ce que le
// module Paie stocke/utilise. Non stockés donc sans colonne morte :
// pièce d'identité en fichier, RIB, situation familiale au-delà des
// personnes à charge, cumuls de cotisations CNSS/AMU (non utilisés
// par le calcul). L'identité de l'employeur (nom, NIF, registre,
// adresse) vit dans Informations Entreprise ; seul son n° CNSS,
// stocké dans les paramètres paie, est repris ici.
export const EMPLOYES_IMPORT_COLUMNS = [
  'matricule', 'nom', 'prenom', 'numeroCnss', 'dateNaissance', 'lieuNaissance',
  'nationalite', 'telephone', 'email', 'adresse', 'poste', 'departement',
  'categorie', 'dateEmbauche', 'typeContrat', 'dateFinContrat', 'salaireBase',
  'indemniteTransport', 'indemniteLogement', 'indemnitesAutres',
  'avantageLogement', 'avantageVehicule', 'avantagesAutres',
  'salaireMinimumCategorie', 'personnesACharge', 'modePaiement',
  'congesPrisJours', 'congesSoldeJours', 'dateArreteReprise',
  'cumulsAnneeMois', 'cumulsAnneeBrut', 'cumulsAnneeNetImposable',
  'cumulsAnneeIrpp', 'cumulsAnneeNet', 'employeurNumeroCnss',
];
export const CONGES_REPRISE_MOTIF = 'REPRISE_IMPORT — congés déjà pris avant la reprise';

const CONTRATS = new Set(['CDI', 'CDD', 'STAGE', 'FREELANCE', 'CONSULTANT', 'APPRENTISSAGE']);

function texte(v) {
  const t = String(v ?? '').trim();
  return t || null;
}

function montant(row, champ, erreurs, { requis = false } = {}) {
  const brut = row[champ];
  if (brut === undefined || String(brut).trim() === '') {
    if (requis) erreurs.push({ champ, message: `Le champ "${champ}" est requis` });
    return null;
  }
  try {
    const valeur = parseLocalizedNumber(brut);
    if (valeur === null || valeur < 0) throw new Error('Montant invalide ou négatif');
    return Math.round(valeur * 100) / 100;
  } catch (error) {
    erreurs.push({ champ, message: error.message });
    return null;
  }
}

function dateIso(row, champ, erreurs) {
  const brut = texte(row[champ]);
  if (!brut) return null;
  let iso = null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(brut)) iso = brut;
  else {
    const m = brut.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (m) iso = `${m[3]}-${m[2]}-${m[1]}`;
  }
  if (!iso || Number.isNaN(Date.parse(iso))) {
    erreurs.push({ champ, message: 'Date invalide (JJ/MM/AAAA ou AAAA-MM-JJ attendu)' });
    return null;
  }
  return iso;
}

/**
 * Valide et normalise une ligne d'import employés.
 * Retourne { erreurs, employe } — employe prêt à insérer si erreurs vide.
 */
export function validerLigneEmploye(row = {}) {
  const erreurs = [];
  const matricule = texte(row.matricule);
  const nom = texte(row.nom);
  if (!matricule) erreurs.push({ champ: 'matricule', message: 'Le champ "matricule" est requis' });
  if (!nom) erreurs.push({ champ: 'nom', message: 'Le champ "nom" est requis' });

  const salaireBase = montant(row, 'salaireBase', erreurs, { requis: true });
  const indemniteTransport = montant(row, 'indemniteTransport', erreurs) ?? 0;
  const indemniteLogement = montant(row, 'indemniteLogement', erreurs) ?? 0;
  const avantageLogement = montant(row, 'avantageLogement', erreurs) ?? 0;
  const salaireMinimumCategorie = montant(row, 'salaireMinimumCategorie', erreurs);

  let personnesACharge = 0;
  if (row.personnesACharge !== undefined && String(row.personnesACharge).trim() !== '') {
    try {
      const n = parseLocalizedNumber(row.personnesACharge);
      if (!Number.isInteger(n) || n < 0 || n > 30) throw new Error('Nombre de personnes à charge invalide (entier de 0 à 30)');
      personnesACharge = n;
    } catch (error) {
      erreurs.push({ champ: 'personnesACharge', message: error.message });
    }
  }

  let typeContrat = texte(row.typeContrat)?.toUpperCase() || 'CDI';
  if (!CONTRATS.has(typeContrat)) {
    erreurs.push({ champ: 'typeContrat', message: `Type de contrat non reconnu : « ${row.typeContrat} » (CDI, CDD, Stage, Freelance, Consultant, Apprentissage)` });
    typeContrat = 'CDI';
  }

  const indemnitesAutres = montant(row, 'indemnitesAutres', erreurs) ?? 0;
  const avantageVehicule = montant(row, 'avantageVehicule', erreurs) ?? 0;
  const avantagesAutres = montant(row, 'avantagesAutres', erreurs) ?? 0;
  const dateNaissance = dateIso(row, 'dateNaissance', erreurs);
  const dateEmbauche = dateIso(row, 'dateEmbauche', erreurs);
  const dateFinContrat = dateIso(row, 'dateFinContrat', erreurs);
  const dateArreteReprise = dateIso(row, 'dateArreteReprise', erreurs);
  if (dateFinContrat && dateEmbauche && dateFinContrat < dateEmbauche) {
    erreurs.push({ champ: 'dateFinContrat', message: 'Date de fin de contrat antérieure à la date d’embauche' });
  }
  const modes = new Set(['virement', 'especes', 'mobile_money', 'cheque']);
  let modePaiement = texte(row.modePaiement)?.toLowerCase().replace(/[\s-]/g, '_') || 'virement';
  if (!modes.has(modePaiement)) {
    erreurs.push({ champ: 'modePaiement', message: `Mode de paiement non reconnu : « ${row.modePaiement} » (virement, especes, mobile_money, cheque)` });
    modePaiement = 'virement';
  }
  const congesPrisJours = montant(row, 'congesPrisJours', erreurs);
  const congesSoldeJours = montant(row, 'congesSoldeJours', erreurs);
  for (const [champ, v] of [['congesPrisJours', congesPrisJours], ['congesSoldeJours', congesSoldeJours]]) {
    if (v !== null && v > 365) erreurs.push({ champ, message: 'Nombre de jours de congés hors limites (0 à 365)' });
  }
  if ((congesPrisJours || congesSoldeJours) && !dateEmbauche) {
    erreurs.push({ champ: 'dateEmbauche', message: 'Date d’embauche indispensable pour reprendre le solde de congés (acquis calculé depuis l’embauche)' });
  }
  let cumulsAnneeMois = null;
  if (row.cumulsAnneeMois !== undefined && String(row.cumulsAnneeMois).trim() !== '') {
    const n = Number(String(row.cumulsAnneeMois).trim());
    if (!Number.isInteger(n) || n < 0 || n > 11) {
      erreurs.push({ champ: 'cumulsAnneeMois', message: 'Mois déjà payés cette année : entier de 0 à 11' });
    } else cumulsAnneeMois = n;
  }
  const cumuls = {
    months: cumulsAnneeMois || 0,
    brut: montant(row, 'cumulsAnneeBrut', erreurs) ?? 0,
    netBeforeAllowance: montant(row, 'cumulsAnneeNetImposable', erreurs) ?? 0,
    irppWithheld: montant(row, 'cumulsAnneeIrpp', erreurs) ?? 0,
    net: montant(row, 'cumulsAnneeNet', erreurs) ?? 0,
  };
  const hasCumuls = cumuls.months > 0 || cumuls.brut > 0 || cumuls.netBeforeAllowance > 0
    || cumuls.irppWithheld > 0 || cumuls.net > 0;
  if ((hasCumuls || congesPrisJours || congesSoldeJours) && !dateArreteReprise) {
    erreurs.push({ champ: 'dateArreteReprise', message: 'Date d’arrêté de reprise indispensable avec des cumuls ou un solde de congés repris' });
  }

  const email = texte(row.email);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    erreurs.push({ champ: 'email', message: 'Adresse e-mail invalide' });
  }

  return {
    erreurs,
    employe: {
      matricule,
      nom: nom || '',
      prenom: texte(row.prenom) || '',
      poste: texte(row.poste),
      departement: texte(row.departement),
      numeroCNPS: texte(row.numeroCnss),
      dateNaissance,
      lieuNaissance: texte(row.lieuNaissance),
      nationalite: texte(row.nationalite),
      categorie: texte(row.categorie),
      dateEmbauche,
      dateFinContrat,
      modePaiement,
      repriseCumuls: hasCumuls ? cumuls : null,
      repriseDate: dateArreteReprise,
      typeContrat,
      salaireBase: salaireBase === null ? null : salaireBase.toFixed(2),
      indemnitesRegulieresTransport: indemniteTransport.toFixed(2),
      indemnitesRegulieresLogement: indemniteLogement.toFixed(2),
      avantagesNatureLogement: avantageLogement.toFixed(2),
      indemnitesRegulieresAutres: indemnitesAutres.toFixed(2),
      avantagesNatureVehicule: avantageVehicule.toFixed(2),
      avantagesNatureAutres: avantagesAutres.toFixed(2),
      salaireMinimumCategorie: salaireMinimumCategorie === null ? null : salaireMinimumCategorie.toFixed(2),
      personnesACharge,
      telephone: texte(row.telephone),
      email,
      adresse: texte(row.adresse),
    },
    reprise: {
      congesPrisJours,
      congesSoldeJours,
      dateArreteReprise,
      employeurNumeroCnss: texte(row.employeurNumeroCnss),
    },
  };
}
