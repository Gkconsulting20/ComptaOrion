export function formatMontant(value) {
  const num = parseFloat(value) || 0;
  return num.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Libellé de devise affiché (16 déc. 2026) : « FCFA » partout pour le
// franc CFA BCEAO ; le code interne reste XOF, les montants inchangés.
export function libelleDevise(code) {
  const normalized = String(code || 'XOF').trim().toUpperCase();
  return normalized === 'XOF' ? 'FCFA' : normalized;
}

export function formatMontantFCFA(value) {
  return `${formatMontant(value)} FCFA`;
}

// Alias historique (code interne XOF, libellé affiché FCFA).
export const formatMontantXOF = formatMontantFCFA;

export function formatDate(dateString) {
  if (!dateString) return '-';
  return new Date(dateString).toLocaleDateString('fr-FR');
}

export function formatDateTime(dateString) {
  if (!dateString) return '-';
  const date = new Date(dateString);
  return `${date.toLocaleDateString('fr-FR')} ${date.toLocaleTimeString('fr-FR')}`;
}
