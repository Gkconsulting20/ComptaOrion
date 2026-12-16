// pays.js — liste canonique des pays (Cap, 16 déc. 2026).
// Les 17 pays OHADA/SYSCOHADA sont toujours sélectionnables (inscription
// et Paramètres), le Togo est le pays par défaut, et aucun autre pays
// n'est bloqué : les autres pays déjà proposés restent dans la liste et
// un pays libre (texte) est accepté tel quel côté inscription/paramètres.
// Les noms sont identiques partout : « Congo » et « RD Congo »
// (les anciens libellés Congo-Brazzaville / Congo-Kinshasa sont
// normalisés vers ces noms à l'enregistrement).

export const PAYS_DEFAUT = 'Togo';

export const PAYS_OHADA = [
  { nom: 'Bénin', code: 'BJ', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Burkina Faso', code: 'BF', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Cameroun', code: 'CM', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: 'Centrafrique', code: 'CF', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: 'Comores', code: 'KM', region: 'Afrique de l’Est', devise: 'KMF', systeme: 'SYSCOHADA' },
  { nom: 'Congo', code: 'CG', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: "Côte d'Ivoire", code: 'CI', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Gabon', code: 'GA', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: 'Guinée', code: 'GN', region: "Afrique de l'Ouest", devise: 'GNF', systeme: 'SYSCOHADA' },
  { nom: 'Guinée-Bissau', code: 'GW', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Guinée équatoriale', code: 'GQ', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: 'Mali', code: 'ML', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Niger', code: 'NE', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'RD Congo', code: 'CD', region: 'Afrique Centrale', devise: 'CDF', systeme: 'SYSCOHADA' },
  { nom: 'Sénégal', code: 'SN', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
  { nom: 'Tchad', code: 'TD', region: 'Afrique Centrale', devise: 'XAF', systeme: 'SYSCOHADA' },
  { nom: 'Togo', code: 'TG', region: "Afrique de l'Ouest", devise: 'XOF', systeme: 'SYSCOHADA' },
];

// Autres pays déjà proposés avant le 16 déc. 2026 : conservés pour ne
// bloquer aucune entreprise hors zone OHADA.
export const AUTRES_PAYS = [
  { nom: 'Maroc', code: 'MA', region: 'Afrique du Nord', devise: 'MAD', systeme: 'PCG' },
  { nom: 'Tunisie', code: 'TN', region: 'Afrique du Nord', devise: 'TND', systeme: 'PCG' },
  { nom: 'Algérie', code: 'DZ', region: 'Afrique du Nord', devise: 'DZD', systeme: 'PCG' },
  { nom: 'Égypte', code: 'EG', region: 'Afrique du Nord', devise: 'EGP', systeme: 'IFRS' },
  { nom: 'Afrique du Sud', code: 'ZA', region: 'Afrique australe', devise: 'ZAR', systeme: 'IFRS' },
  { nom: 'Nigeria', code: 'NG', region: "Afrique de l'Ouest", devise: 'NGN', systeme: 'IFRS' },
  { nom: 'Ghana', code: 'GH', region: "Afrique de l'Ouest", devise: 'GHS', systeme: 'IFRS' },
  { nom: 'Kenya', code: 'KE', region: "Afrique de l'Est", devise: 'KES', systeme: 'IFRS' },
  { nom: 'France', code: 'FR', region: 'Europe', devise: 'EUR', systeme: 'PCG' },
  { nom: 'Belgique', code: 'BE', region: 'Europe', devise: 'EUR', systeme: 'PCG' },
  { nom: 'Suisse', code: 'CH', region: 'Europe', devise: 'CHF', systeme: 'IFRS' },
  { nom: 'Royaume-Uni', code: 'GB', region: 'Europe', devise: 'GBP', systeme: 'IFRS' },
  { nom: 'États-Unis', code: 'US', region: 'Amérique du Nord', devise: 'USD', systeme: 'IFRS' },
  { nom: 'Canada', code: 'CA', region: 'Amérique du Nord', devise: 'CAD', systeme: 'IFRS' },
  { nom: 'Brésil', code: 'BR', region: 'Amérique du Sud', devise: 'BRL', systeme: 'IFRS' },
];

export const PAYS_SUPPORTES = [...PAYS_OHADA, ...AUTRES_PAYS];

const ALIAS_PAYS = {
  'congo-brazzaville': 'Congo',
  'congo brazzaville': 'Congo',
  'république du congo': 'Congo',
  'congo-kinshasa': 'RD Congo',
  'congo kinshasa': 'RD Congo',
  'rdc': 'RD Congo',
  'république démocratique du congo': 'RD Congo',
  'centrafrique (rca)': 'Centrafrique',
  'rca': 'Centrafrique',
  'république centrafricaine': 'Centrafrique',
};

/**
 * Normalise un pays saisi : vide/absent → Togo (défaut), ancien libellé
 * → nom canonique, casse/accents d'un pays connu → nom canonique,
 * sinon le texte libre est conservé tel quel (jamais bloqué), borné à
 * la longueur de la colonne (100).
 */
export function normaliserPays(pays) {
  if (typeof pays !== 'string' || !pays.trim()) return PAYS_DEFAUT;
  const texte = pays.trim().slice(0, 100);
  const cle = texte.toLowerCase();
  if (ALIAS_PAYS[cle]) return ALIAS_PAYS[cle];
  const connu = PAYS_SUPPORTES.find((p) => p.nom.toLowerCase() === cle);
  return connu ? connu.nom : texte;
}
