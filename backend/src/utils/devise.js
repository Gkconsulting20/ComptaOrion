// Libellé de devise affiché (décision de Cap, corrigée le 18 déc. 2026) :
// un seul libellé partout dans l'interface et les documents — « XOF »
// pour le franc CFA BCEAO (Togo). Le code interne est XOF ; les anciens
// enregistrements portant « FCFA » sont affichés XOF sans être convertis.
// Les montants ne changent pas.
export function libelleDevise(code) {
  const normalized = String(code || 'XOF').trim().toUpperCase();
  return normalized === 'FCFA' ? 'XOF' : normalized;
}
