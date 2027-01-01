import React from 'react';

// Motifs simples d'un avoir (Cap, 1er janv. 2027) : un avoir peut venir
// d'un retour, d'une erreur de prix ou de quantité, d'une remise ou d'une
// annulation — pas seulement d'un problème de qualité. Le motif est choisi
// en liste déroulante, avec une précision facultative, sans bloquer le
// parcours : une valeur par défaut est toujours présélectionnée.
export const AVOIR_MOTIFS = [
  'Retour marchandise',
  'Erreur de prix',
  'Erreur de quantité',
  'Remise',
  'Annulation',
  'Autre',
];

export function formatAvoirMotif(motif, precision) {
  const base = AVOIR_MOTIFS.includes(motif) ? motif : 'Autre';
  const detail = String(precision || '').trim();
  return detail ? `${base} — ${detail}` : base;
}

export function AvoirMotifField({ motif, precision, onMotifChange, onPrecisionChange, disabled = false }) {
  return (
    <div>
      <label style={{ display: 'block', margin: '16px 0 6px', fontWeight: 600 }}>Motif de l’avoir</label>
      <select
        value={AVOIR_MOTIFS.includes(motif) ? motif : 'Autre'}
        onChange={event => onMotifChange(event.target.value)}
        disabled={disabled}
        style={{ width: '100%', padding: '9px' }}
        aria-label="Motif de l’avoir"
      >
        {AVOIR_MOTIFS.map(option => (
          <option key={option} value={option}>{option}</option>
        ))}
      </select>
      <label style={{ display: 'block', margin: '12px 0 6px', fontWeight: 600 }}>Précision (facultative)</label>
      <textarea
        value={precision || ''}
        onChange={event => onPrecisionChange(event.target.value)}
        rows={2}
        disabled={disabled}
        style={{ width: '100%' }}
        aria-label="Précision du motif de l’avoir"
      />
    </div>
  );
}
