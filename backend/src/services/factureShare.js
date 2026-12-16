// Liens de partage de factures (28 nov. 2026).
//
// Contexte : le webhook Make ne transporte que { to, subject, message } —
// aucune pièce jointe. Une facture envoyée par e-mail part donc sans PDF.
// La correction : l'e-mail contient un lien de téléchargement sécurisé
// (jeton aléatoire 256 bits, hash SHA-256 stocké, périmètre d'une seule
// facture, validité 30 jours) qui ouvre la facture en page imprimable ; le
// client l'enregistre en PDF depuis son navigateur. Aucune authentification
// n'est demandée au client : le jeton EST l'autorisation, il ne donne accès
// qu'à cette facture-là, et il expire.
//
// Sécurité : le jeton en clair n'est jamais persisté ni journalisé ; la
// résolution compare des hash ; un jeton inconnu et un jeton expiré
// renvoient la même réponse (404 générique, sans oracle).
import crypto from 'node:crypto';
import { db } from '../db.js';
import { and, eq } from 'drizzle-orm';
import { clients, entreprises, factureItems, factures, liensFactures } from '../schema.js';
import { libelleDevise } from '../utils/devise.js';

/** Validité d'un lien de partage de facture, en jours. */
export const SHARE_LINK_DAYS = 30;

/** Empreinte SHA-256 hex d'un jeton — seule elle est persistée. */
export function hashShareToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

/** Échappement HTML : toutes les données (entreprise, client, lignes) viennent d'utilisateurs. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatMontant(value, devise = 'XOF') {
  const montant = Number(value || 0);
  return `${montant.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${libelleDevise(devise)}`;
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString('fr-FR') : '—';
}

/**
 * Crée un lien de partage pour une facture. Retourne le jeton en clair
 * (à mettre dans l'e-mail, jamais à persister) et sa date d'expiration.
 */
export async function createFactureShareLink(executor = db, { factureId, entrepriseId, now = new Date() } = {}) {
  const id = Number(factureId);
  const eid = Number(entrepriseId);
  if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(eid) || eid <= 0) {
    throw new Error('Facture ou entreprise invalide.');
  }
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(now.getTime() + SHARE_LINK_DAYS * 24 * 60 * 60 * 1000);
  const [record] = await executor.insert(liensFactures).values({
    tokenHash: hashShareToken(token),
    factureId: id,
    entrepriseId: eid,
    expiresAt,
    createdAt: now,
  }).returning();
  return { token, expiresAt, linkId: record.id };
}

/** Supprime un lien (nettoyage quand l'e-mail n'a pas pu partir). */
export async function deleteFactureShareLink(executor = db, linkId) {
  const id = Number(linkId);
  if (!Number.isSafeInteger(id) || id <= 0) return;
  await executor.delete(liensFactures).where(eq(liensFactures.id, id));
}

/**
 * Résout un jeton : { ok, expired, facture, items, client, entreprise }.
 * `ok` est faux pour un jeton inconnu comme expiré (pas d'oracle).
 * Le compteur de consultations est incrémenté au mieux (jamais bloquant).
 */
export async function resolveFactureShareLink(executor = db, token, { now = new Date() } = {}) {
  const notFound = { ok: false, expired: false, facture: null, items: [], client: null, entreprise: null };
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) return notFound;
  const [link] = await executor.select().from(liensFactures)
    .where(eq(liensFactures.tokenHash, hashShareToken(token)))
    .limit(1);
  if (!link) return notFound;
  if (new Date(link.expiresAt).getTime() <= now.getTime()) return { ...notFound, expired: true };
  const [facture] = await executor.select().from(factures)
    .where(and(eq(factures.id, link.factureId), eq(factures.entrepriseId, link.entrepriseId)))
    .limit(1);
  if (!facture) return notFound;
  const [client] = await executor.select().from(clients)
    .where(eq(clients.id, facture.clientId))
    .limit(1);
  const [entreprise] = await executor.select().from(entreprises)
    .where(eq(entreprises.id, link.entrepriseId))
    .limit(1);
  const items = await executor.select().from(factureItems)
    .where(eq(factureItems.factureId, facture.id))
    .orderBy(factureItems.id);
  try {
    await executor.update(liensFactures)
      .set({ telechargements: (Number(link.telechargements) || 0) + 1 })
      .where(eq(liensFactures.id, link.id));
  } catch {
    // Compteur informatif uniquement : un échec ne bloque pas l'affichage.
  }
  return { ok: true, expired: false, facture, items, client: client || null, entreprise: entreprise || null, expiresAt: link.expiresAt };
}

/** Page imprimable d'une facture partagée (même données que dans l'application). */
export function renderFactureHtml({ facture, items = [], client = {}, entreprise = {} }) {
  const devise = String(entreprise.devise || 'XOF').toUpperCase() === 'FCFA' ? 'XOF' : String(entreprise.devise || 'XOF').toUpperCase();
  const lignes = items.map((item) => `
        <tr>
          <td>${escapeHtml(item.description)}</td>
          <td style="text-align:right;">${Number(item.quantite || 0).toLocaleString('fr-FR', { maximumFractionDigits: 3 })}</td>
          <td style="text-align:right;">${formatMontant(item.prixUnitaire, devise)}</td>
          <td style="text-align:right;">${formatMontant(item.totalLigne, devise)}</td>
        </tr>`).join('');
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Facture ${escapeHtml(facture.numeroFacture || '')} — ${escapeHtml(entreprise.nom || '')}</title>
<style>
  body { font-family: Arial, sans-serif; color: #222; margin: 0; padding: 24px; background: #f4f4f4; }
  .page { max-width: 760px; margin: 0 auto; background: #fff; padding: 32px; border-radius: 8px; }
  h1 { margin: 0 0 4px; font-size: 26px; }
  h2 { font-size: 16px; margin: 24px 0 8px; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { padding: 9px 8px; border-bottom: 1px solid #dee2e6; font-size: 14px; }
  th { background: #f8f9fa; text-align: left; }
  .totaux { margin-left: auto; width: 280px; }
  .totaux td { border-bottom: none; }
  .actions { text-align: center; margin: 24px 0 0; }
  .actions button { background: #3157a4; color: #fff; border: none; border-radius: 5px; padding: 12px 24px; font-size: 16px; cursor: pointer; }
  .note { color: #666; font-size: 13px; text-align: center; margin-top: 16px; }
  @media print { body { background: #fff; padding: 0; } .page { border-radius: 0; padding: 0; } .actions, .note { display: none; } }
</style>
</head>
<body>
<div class="page">
  ${entreprise.factureAfficherLogo !== false && entreprise.logoUrl
    ? `<img src="${escapeHtml(entreprise.logoUrl)}" alt="Logo" style="max-height:70px;max-width:220px;object-fit:contain;margin-bottom:10px">` : ''}
  <h1>${escapeHtml(entreprise.raisonSociale || entreprise.nom || '')}</h1>
  <p>${escapeHtml(entreprise.adresse || '')}${entreprise.telephone ? ` · Tél : ${escapeHtml(entreprise.telephone)}` : ''}${entreprise.email ? ` · ${escapeHtml(entreprise.email)}` : ''}</p>
  <h2>Facture ${escapeHtml(facture.numeroFacture || '')}</h2>
  <p>Client : <strong>${escapeHtml(client.nom || '—')}</strong>${client.adresse ? `<br>${escapeHtml(client.adresse)}` : ''}${client.telephone ? `<br>Tél : ${escapeHtml(client.telephone)}` : ''}${client.email ? `<br>${escapeHtml(client.email)}` : ''}</p>
  <p>Date d'émission : ${formatDate(facture.dateFacture)}${facture.dateEcheance ? ` · Date d'échéance : ${formatDate(facture.dateEcheance)}` : ''} · Statut : ${escapeHtml(facture.statut || '')}</p>
  <table>
    <thead><tr><th>Description</th><th style="text-align:right;">Qté</th><th style="text-align:right;">Prix unit.</th><th style="text-align:right;">Montant HT</th></tr></thead>
    <tbody>${lignes || '<tr><td colspan="4">Aucune ligne.</td></tr>'}</tbody>
  </table>
  <table class="totaux">
    <tr><td>Total HT</td><td style="text-align:right;">${formatMontant(facture.totalHT, devise)}</td></tr>
    <tr><td>TVA</td><td style="text-align:right;">${formatMontant(facture.totalTVA, devise)}</td></tr>
    <tr><td><strong>Total TTC</strong></td><td style="text-align:right;"><strong>${formatMontant(facture.totalTTC, devise)}</strong></td></tr>
    <tr><td>Montant payé</td><td style="text-align:right;">${formatMontant(facture.montantPaye, devise)}</td></tr>
    <tr><td>Reste à payer</td><td style="text-align:right;">${formatMontant(Number(facture.totalTTC || 0) - Number(facture.montantPaye || 0), devise)}</td></tr>
  </table>
  ${facture.notes ? `<p>${escapeHtml(facture.notes)}</p>` : ''}
  <div class="actions"><button type="button" onclick="window.print()">Télécharger / imprimer en PDF</button></div>
  <p class="note">Lien sécurisé ComptaOrion — valable 30 jours. Pour enregistrer en PDF, choisissez « Enregistrer au format PDF » dans la fenêtre d'impression.</p>
</div>
</body>
</html>`;
}
