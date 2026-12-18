export function formatMontant(value) {
  const num = parseFloat(value) || 0;
  return num.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Libellé de devise affiché (décision de Cap, corrigée le 18 déc. 2026) :
// « XOF » partout pour le franc CFA BCEAO ; les anciens enregistrements
// « FCFA » sont affichés XOF, montants inchangés.
export function libelleDevise(code) {
  const normalized = String(code || 'XOF').trim().toUpperCase();
  return normalized === 'FCFA' ? 'XOF' : normalized;
}

export function formatMontantXOF(value) {
  return `${formatMontant(value)} XOF`;
}

export function formatDate(dateString) {
  if (!dateString) return '-';
  return new Date(dateString).toLocaleDateString('fr-FR');
}

export function formatDateTime(dateString) {
  if (!dateString) return '-';
  const date = new Date(dateString);
  return `${date.toLocaleDateString('fr-FR')} ${date.toLocaleTimeString('fr-FR')}`;
}
