// Libellé de devise affiché (16 déc. 2026, décision de Cap) : un seul
// libellé partout dans l'interface et les documents — « FCFA » pour le
// franc CFA BCEAO (Togo), comme la paie l'affichait déjà. Le code
// interne reste FCFA (base de données, taux de change, comparaisons) ;
// seuls les affichages passent par ce libellé. Les montants ne
// changent pas.
export function libelleDevise(code) {
  const normalized = String(code || 'XOF').trim().toUpperCase();
  return normalized === 'XOF' ? 'FCFA' : normalized;
}
