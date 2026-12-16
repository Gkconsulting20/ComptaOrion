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
