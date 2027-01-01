// pays.js — liste canonique des pays côté interface (Cap, 16 déc. 2026).
// Mêmes noms que backend/src/utils/pays.js : les 17 pays OHADA/SYSCOHADA
// toujours sélectionnables, Togo par défaut, autres pays conservés et
// pays libre possible à l'inscription (option « Autre pays… »).

export const PAYS_DEFAUT = 'Togo';

export const PAYS_OHADA = [
  'Bénin', 'Burkina Faso', 'Cameroun', 'Centrafrique', 'Comores', 'Congo',
  "Côte d'Ivoire", 'Gabon', 'Guinée', 'Guinée-Bissau', 'Guinée équatoriale',
  'Mali', 'Niger', 'RD Congo', 'Sénégal', 'Tchad', 'Togo',
];

export const AUTRES_PAYS = [
  'Afrique du Sud', 'Algérie', 'Belgique', 'Brésil', 'Canada', 'Égypte',
  'États-Unis', 'France', 'Ghana', 'Kenya', 'Maroc', 'Nigeria',
  'Royaume-Uni', 'Suisse', 'Tunisie',
];

// Indicatifs téléphoniques internationaux, pour l'exemple affiché dans les
// formulaires tiers (clients, fournisseurs) selon le pays de l'entreprise
// ou le pays choisi — jamais un indicatif étranger codé en dur (Cap,
// 1er janv. 2027 : le formulaire Nouveau Client affichait Dakar/Sénégal/+221
// pour une entreprise togolaise).
export const INDICATIFS_TELEPHONE = {
  'Bénin': '+229', 'Burkina Faso': '+226', 'Cameroun': '+237',
  'Centrafrique': '+236', 'Comores': '+269', 'Congo': '+242',
  "Côte d'Ivoire": '+225', 'Gabon': '+241', 'Guinée': '+224',
  'Guinée-Bissau': '+245', 'Guinée équatoriale': '+240', 'Mali': '+223',
  'Niger': '+227', 'RD Congo': '+243', 'Sénégal': '+221', 'Tchad': '+235',
  'Togo': '+228',
  'Afrique du Sud': '+27', 'Algérie': '+213', 'Belgique': '+32',
  'Brésil': '+55', 'Canada': '+1', 'Égypte': '+20', 'États-Unis': '+1',
  'France': '+33', 'Ghana': '+233', 'Kenya': '+254', 'Maroc': '+212',
  'Nigeria': '+234', 'Royaume-Uni': '+44', 'Suisse': '+41', 'Tunisie': '+216',
};

export function indicatifTelephone(pays) {
  return INDICATIFS_TELEPHONE[String(pays || '').trim()] || INDICATIFS_TELEPHONE[PAYS_DEFAUT];
}

export function exempleTelephone(pays) {
  return `${indicatifTelephone(pays)} XX XX XX XX`;
}

// Valeurs par défaut d'un nouveau tiers (client, fournisseur) : pays et
// ville de l'entreprise, Togo à défaut. Le pays reste modifiable dans la
// liste déroulante du formulaire.
export function defautsTiers(entreprise) {
  const pays = String(entreprise?.pays || '').trim() || PAYS_DEFAUT;
  const ville = String(entreprise?.ville || '').trim();
  return { pays, ville, exempleTelephone: exempleTelephone(pays) };
}

// Options de la liste déroulante Pays : 17 OHADA/SYSCOHADA puis autres
// pays, comme l'écran TVA. Un pays déjà enregistré hors liste (pays libre)
// reste proposé pour ne jamais perdre la valeur existante.
export function optionsPays(paysActuel) {
  const noms = [...PAYS_OHADA, ...AUTRES_PAYS];
  const actuel = String(paysActuel || '').trim();
  if (actuel && !noms.includes(actuel)) noms.push(actuel);
  return noms.map((nom) => ({ value: nom, label: nom }));
}
