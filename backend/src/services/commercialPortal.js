// Portail commercial ComptaOrion (18 déc. 2026).
//
// Règles métier :
// - Taux de commission FIGÉ à 10 %, non modifiable (ni par le commercial,
//   ni par l'admin via l'API) ; affiché dans le portail du commercial.
// - Commission acquise seulement au paiement réel du client :
//   « a_venir » (abonnement créé, pas encore payé — facturation au 3e mois
//   après les 2 mois gratuits) → « due » (paiement réel confirmé par
//   l'admin) → « payee » (commission versée au commercial). Marquer payée
//   avant paiement réel est refusé côté serveur.
// - Code court dicible au téléphone, propre à chaque commercial,
//   saisissable à l'inscription d'essai en plus du lien de parrainage.
//   Code invalide ou commercial désactivé = erreur claire, jamais
//   d'ignorance silencieuse.
// - Désactivation immédiate : connexion et rattachement coupés dès que
//   l'admin désactive le commercial (contrôle en base à chaque requête,
//   pas seulement à la connexion).
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

export const COMMISSION_RATE_PERCENT = 10;
export const COMMISSION_RATE = COMMISSION_RATE_PERCENT / 100;

export const STATUT_COMMISSION = {
  A_VENIR: 'a_venir',
  DUE: 'due',
  PAYEE: 'payee',
  SANS_OBJET: 'sans_objet',
};

export const STATUT_COMMISSION_LABELS = {
  a_venir: 'À venir (en attente du paiement du client)',
  due: 'Acquise / due (paiement du client confirmé)',
  payee: 'Payée',
  sans_objet: 'Sans commission',
};

/** Transitions autorisées de la commission. Tout le reste est refusé. */
export function canTransitionCommission(from, to) {
  if (from === STATUT_COMMISSION.A_VENIR && to === STATUT_COMMISSION.DUE) return true;
  if (from === STATUT_COMMISSION.DUE && to === STATUT_COMMISSION.PAYEE) return true;
  return false;
}

export function commissionTransitionError(from, to) {
  if (to === STATUT_COMMISSION.PAYEE && from === STATUT_COMMISSION.A_VENIR) {
    return 'Commission non payable : le client n’a pas encore payé réellement. Confirmez d’abord le paiement du client.';
  }
  if (from === STATUT_COMMISSION.PAYEE) {
    return 'Cette commission est déjà payée.';
  }
  if (to === STATUT_COMMISSION.DUE && from === STATUT_COMMISSION.DUE) {
    return 'Le paiement de ce client est déjà confirmé.';
  }
  return `Transition de commission refusée (${from} → ${to}).`;
}

// Alphabet sans caractères confusables au téléphone (pas de 0/O, 1/I/L).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_COURT_LENGTH = 6;

/** Génère un code court dicible, ex. « K7M2PX ». */
export function generateCodeCourt(bytes = randomBytes(CODE_COURT_LENGTH)) {
  let code = '';
  for (let i = 0; i < CODE_COURT_LENGTH; i += 1) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

/** Normalise un code saisi : majuscules, espaces et tirets retirés. */
export function normalizeCodeCourt(input) {
  if (typeof input !== 'string') return '';
  return input.toUpperCase().replace(/[\s-]+/g, '');
}

export function isValidCodeCourtFormat(input) {
  const code = normalizeCodeCourt(input);
  return code.length === CODE_COURT_LENGTH
    && [...code].every((char) => CODE_ALPHABET.includes(char));
}

/** Affichage groupé pour la dictée : « K7M-2PX ». */
export function formatCodeCourt(input) {
  const code = normalizeCodeCourt(input);
  return code.length === CODE_COURT_LENGTH ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Valide une période de rapport { debut, fin } au format YYYY-MM-DD.
 * Sans paramètres : mois en cours. Retourne { debut, fin } ou lève.
 */
export function parsePeriode(query = {}, today = new Date()) {
  const iso = (d) => d.toISOString().slice(0, 10);
  let { debut, fin } = query;
  if (!debut && !fin) {
    debut = iso(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
    fin = iso(today);
  } else if (!debut || !fin) {
    throw new Error('Période incomplète : indiquez une date de début et une date de fin.');
  }
  if (!DATE_RE.test(debut) || !DATE_RE.test(fin)
    || Number.isNaN(Date.parse(debut)) || Number.isNaN(Date.parse(fin))) {
    throw new Error('Dates de période invalides (format attendu : AAAA-MM-JJ).');
  }
  if (debut > fin) {
    throw new Error('La date de début doit être antérieure ou égale à la date de fin.');
  }
  return { debut, fin };
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[";\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvDate(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value).slice(0, 10) : date.toISOString().slice(0, 10);
}

function csvAmount(value) {
  const amount = Number(value || 0);
  return amount.toFixed(2).replace('.', ',');
}

/**
 * Rapport CSV du commercial sur une période : clients apportés, ventes et
 * commissions séparées par état (à venir / due / payée). Séparateur « ; »
 * et BOM UTF-8 pour Excel en français. Montants en XOF.
 */
export function buildRapportCsv({ commercial, periode, clients = [], ventes = [], totaux = {} }) {
  const lines = [];
  lines.push(['Rapport commercial ComptaOrion'].map(csvCell).join(';'));
  lines.push(['Commercial', `${commercial?.prenom || ''} ${commercial?.nom || ''}`.trim()].map(csvCell).join(';'));
  lines.push(['Code commercial', formatCodeCourt(commercial?.codeCourt || '')].map(csvCell).join(';'));
  lines.push(['Période', `${periode.debut} au ${periode.fin}`].map(csvCell).join(';'));
  lines.push(['Taux de commission', `${COMMISSION_RATE_PERCENT} % (fixe, acquise au paiement réel du client)`].map(csvCell).join(';'));
  lines.push('');
  lines.push(['Clients apportés sur la période'].map(csvCell).join(';'));
  lines.push(['Entreprise', 'Statut', 'Date d’inscription', 'Source'].map(csvCell).join(';'));
  for (const client of clients) {
    lines.push([
      client.entrepriseNom || '',
      client.statut || '',
      csvDate(client.dateInscription),
      client.source || '',
    ].map(csvCell).join(';'));
  }
  lines.push('');
  lines.push(['Ventes et commissions sur la période'].map(csvCell).join(';'));
  lines.push([
    'Client', 'Date de vente', 'Montant de la vente (XOF)', 'Commission (XOF)',
    'État de la commission', 'Début de facturation', 'Paiement du client confirmé le',
    'Commission payée le',
  ].map(csvCell).join(';'));
  for (const vente of ventes) {
    lines.push([
      vente.clientNom || '',
      csvDate(vente.dateVente),
      csvAmount(vente.montantVente),
      csvAmount(vente.commission),
      STATUT_COMMISSION_LABELS[vente.statutCommission] || vente.statutCommission || '',
      csvDate(vente.dateEcheanceCommission),
      csvDate(vente.datePaiementClient),
      csvDate(vente.dateCommissionPayee),
    ].map(csvCell).join(';'));
  }
  lines.push('');
  lines.push(['Totaux de la période'].map(csvCell).join(';'));
  lines.push(['Clients apportés', clients.length].map(csvCell).join(';'));
  lines.push(['Montant des ventes (XOF)', csvAmount(totaux.montantVentes)].map(csvCell).join(';'));
  lines.push(['Commissions à venir (XOF)', csvAmount(totaux.commissionsAVenir)].map(csvCell).join(';'));
  lines.push(['Commissions acquises / dues (XOF)', csvAmount(totaux.commissionsDues)].map(csvCell).join(';'));
  lines.push(['Commissions payées (XOF)', csvAmount(totaux.commissionsPayees)].map(csvCell).join(';'));
  return `﻿${lines.join('\r\n')}\r\n`;
}

export function totauxVentes(ventes = []) {
  const totaux = {
    montantVentes: 0,
    commissionsAVenir: 0,
    commissionsDues: 0,
    commissionsPayees: 0,
  };
  for (const vente of ventes) {
    totaux.montantVentes += Number(vente.montantVente || 0);
    const commission = Number(vente.commission || 0);
    if (vente.statutCommission === STATUT_COMMISSION.A_VENIR) totaux.commissionsAVenir += commission;
    else if (vente.statutCommission === STATUT_COMMISSION.DUE) totaux.commissionsDues += commission;
    else if (vente.statutCommission === STATUT_COMMISSION.PAYEE) totaux.commissionsPayees += commission;
  }
  return totaux;
}

// ---------------------------------------------------------------------------
// Migration additive idempotente (18 déc. 2026).
// Le Worker n'a pas d'accès direct à la base hors requête : les colonnes du
// portail commercial sont ajoutées à la première requête concernée, une seule
// fois par isolate, sans toucher aux données existantes. Le même SQL est
// archivé dans backend/migrations/20261218_portail_commercial.sql.
// ---------------------------------------------------------------------------
let ensurePromise = null;

export async function ensureCommercialSchema(db) {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      await db.execute(sql`ALTER TABLE saas_commerciaux ADD COLUMN IF NOT EXISTS code_court varchar(20)`);
      await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS saas_commerciaux_code_court_unique ON saas_commerciaux (code_court) WHERE code_court IS NOT NULL`);
      await db.execute(sql`ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS statut_commission varchar(30) DEFAULT 'a_venir'`);
      await db.execute(sql`ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS date_paiement_client timestamp`);
      await db.execute(sql`ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS date_commission_payee timestamp`);
      // Taux figé à 10 % : les anciennes lignes sont alignées.
      await db.execute(sql`UPDATE saas_commerciaux SET commission = ${COMMISSION_RATE_PERCENT} WHERE commission IS DISTINCT FROM ${COMMISSION_RATE_PERCENT}`);
      // Ventes anciennes sans état : « à venir », sauf les ventes FedaPay
      // dont le paiement a déjà été approuvé (commission acquise/due).
      await db.execute(sql`
        UPDATE saas_ventes
        SET statut_commission = CASE
              WHEN commercial_id IS NULL THEN 'sans_objet'
              WHEN notes ILIKE '%fedapay%' THEN 'due'
              ELSE 'a_venir'
            END,
            date_paiement_client = CASE
              WHEN commercial_id IS NOT NULL AND notes ILIKE '%fedapay%' THEN date_vente
              ELSE date_paiement_client
            END
        WHERE statut_commission IS NULL
      `);
    })().catch((error) => {
      ensurePromise = null; // réessayer à la prochaine requête
      throw error;
    });
  }
  return ensurePromise;
}

/**
 * Retourne le code court du commercial, en le générant et le stockant s'il
 * n'existe pas encore (commerciaux créés avant le 18 déc. 2026).
 */
export async function ensureCodeCourt(db, commercial) {
  if (commercial?.codeCourt) return commercial.codeCourt;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const code = generateCodeCourt();
    try {
      const result = await db.execute(sql`
        UPDATE saas_commerciaux SET code_court = ${code}
        WHERE id = ${commercial.id} AND code_court IS NULL
        RETURNING code_court
      `);
      const rows = result.rows || result;
      if (rows?.[0]?.code_court) return rows[0].code_court;
      // Une autre requête a déjà posé un code : le relire.
      const existing = await db.execute(sql`
        SELECT code_court FROM saas_commerciaux WHERE id = ${commercial.id}
      `);
      const existingRows = existing.rows || existing;
      if (existingRows?.[0]?.code_court) return existingRows[0].code_court;
    } catch (error) {
      if (error?.code !== '23505') throw error; // collision de code : régénérer
    }
  }
  throw new Error('Impossible de générer un code commercial unique.');
}
