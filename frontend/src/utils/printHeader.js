// printHeader.js — en-tête entreprise commun des documents imprimables
// (Cap, 16 déc. 2026) : logo + nom de l'entreprise en tête des rapports
// comptables, factures/devis, bulletins et livre de paie et des exports
// imprimables des autres modules. Le logo vient de Paramètres
// (entreprises.logo_url, téléversé à l'inscription ou en Paramètres).
import api from '../api.js';

export const escapePrintHtml = (value) => String(value ?? '').replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
}[c]));

// Seules les URL d'image sûres sont imprimées (jamais javascript: etc.).
export function logoUrlSure(entreprise) {
  const url = entreprise?.logoUrl || entreprise?.logo || '';
  if (typeof url !== 'string') return '';
  return /^(\/uploads\/|\/[\w.-]+\.(png|jpe?g|gif)$|https:\/\/|data:image\/(png|jpeg|gif);base64,)/i.test(url)
    ? url : '';
}

/**
 * HTML de l'en-tête (fenêtres d'impression construites en chaîne).
 * afficherLogo=false respecte le réglage « Afficher le logo sur les
 * factures » (factureAfficherLogo) pour les factures/devis.
 */
export function entrepriseHeaderHtml(entreprise, { afficherLogo = true } = {}) {
  if (!entreprise) return '';
  const nom = entreprise.raisonSociale || entreprise.nom || '';
  const logo = afficherLogo ? logoUrlSure(entreprise) : '';
  const details = [
    entreprise.adresse,
    [entreprise.ville, entreprise.pays].filter(Boolean).join(', '),
    entreprise.telephone ? `Tél : ${entreprise.telephone}` : '',
    entreprise.email || '',
    entreprise.registreCommerce || entreprise.rccm
      ? `RCCM : ${entreprise.registreCommerce || entreprise.rccm}` : '',
    entreprise.numeroTva || entreprise.ifu
      ? `NIF : ${entreprise.numeroTva || entreprise.ifu}` : '',
  ].filter(Boolean).join(' · ');
  if (!nom && !logo) return '';
  return '<div style="display:flex;align-items:center;gap:14px;margin-bottom:14px">'
    + (logo ? `<img src="${escapePrintHtml(logo)}" alt="Logo" style="max-height:60px;max-width:180px;object-fit:contain">` : '')
    + `<div>${nom ? `<div style="font-size:17px;font-weight:bold">${escapePrintHtml(nom)}</div>` : ''}`
    + (details ? `<div style="font-size:11px;color:#555">${escapePrintHtml(details)}</div>` : '')
    + '</div></div>';
}

/** Récupère l'entreprise courante pour un en-tête d'impression (jamais bloquant). */
export async function fetchEntreprisePourImpression() {
  try {
    const reponse = await api.get('/parametres/entreprise');
    return reponse?.data || reponse || null;
  } catch {
    return null;
  }
}
