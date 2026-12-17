// Relances clients automatiques (lot 6, Cap 16 déc. 2026).
//
// Parcours : chaque jour (cron Cloudflare 03:00 UTC, après la purge) et à
// la demande depuis l'onglet Clients > Relances, les factures échues non
// réglées (statut envoyee/retard, solde restant > 0) sont relancées par
// courriel selon le retard : niveau 1 à J+3, 2 à J+7, 3 à J+14, 4 à
// J+30. Une relance n'est envoyée que si son niveau dépasse la dernière
// relance ENVOYÉE pour cette facture (anti-doublon) ; un échec d'envoi
// laisse le niveau libre pour un réessai au passage suivant. Chaque
// tentative est journalisée dans relances_clients (envoye / echec /
// ignore + raison). Clients inactifs, relances désactivées par client ou
// courriel manquant/invalide : ignorés avec raison, sans envoi. Les
// entreprises démo sont exclues (et emailService refuse de toute façon
// tout courriel depuis une démo).
//
// Inclusion forfaits : socle commun Base + Premium, comme la facturation
// et les fiches clients dont la relance est le prolongement direct.

import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db.js';
import { clients, entreprises, factures, relancesClients } from '../schema.js';
import emailService from './emailService.js';

export const NIVEAUX_RELANCE = [
  { niveau: 1, joursRetardMinimum: 3 },
  { niveau: 2, joursRetardMinimum: 7 },
  { niveau: 3, joursRetardMinimum: 14 },
  { niveau: 4, joursRetardMinimum: 30 },
];

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Date du jour (UTC ; le Togo est à UTC+0, le cron tourne à 03:00 UTC). */
export function dateDuJour(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

function toDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/** Jours de retard entiers entre l'échéance et le jour de référence. */
export function joursDeRetard(dateEcheance, jourReference = dateDuJour()) {
  const echeance = toDateOnly(dateEcheance);
  const reference = toDateOnly(jourReference);
  if (!echeance || !reference) return null;
  const diff = Date.parse(`${reference}T00:00:00Z`) - Date.parse(`${echeance}T00:00:00Z`);
  return Math.round(diff / 86400000);
}

/** Niveau de relance atteint pour un retard donné (0 = pas encore). */
export function niveauPourRetard(joursRetard) {
  let niveau = 0;
  for (const palier of NIVEAUX_RELANCE) {
    if (joursRetard >= palier.joursRetardMinimum) niveau = palier.niveau;
  }
  return niveau;
}

/**
 * Décision pure pour une facture échue candidate.
 * Retourne { action: 'envoyer' | 'ignorer' | 'aucune', niveau,
 * joursRetard, raison } — 'aucune' ne journalise rien (pas encore le
 * palier, ou niveau déjà envoyé : anti-doublon), 'ignorer' journalise
 * une ligne ignore + raison (une seule par facture/niveau/raison).
 */
export function evaluerRelance({ facture, client, dernierNiveauEnvoye = 0, jourReference = dateDuJour() }) {
  const retard = joursDeRetard(facture?.dateEcheance, jourReference);
  if (retard === null || retard < 1) {
    return { action: 'aucune', niveau: 0, joursRetard: retard ?? 0, raison: 'Facture non échue.' };
  }
  const niveau = niveauPourRetard(retard);
  if (niveau === 0) {
    return { action: 'aucune', niveau, joursRetard: retard, raison: 'Premier palier de relance non atteint (J+3).' };
  }
  if (niveau <= Number(dernierNiveauEnvoye || 0)) {
    return { action: 'aucune', niveau, joursRetard: retard, raison: 'Niveau déjà relancé pour cette facture.' };
  }
  if (!client || client.actif === false) {
    return { action: 'ignorer', niveau, joursRetard: retard, raison: 'Client inactif.' };
  }
  if (client.relancesActives === false) {
    return { action: 'ignorer', niveau, joursRetard: retard, raison: 'Relances désactivées pour ce client.' };
  }
  const email = String(client.email || '').trim();
  if (!email) {
    return { action: 'ignorer', niveau, joursRetard: retard, raison: 'Courriel du client manquant.' };
  }
  if (!EMAIL_REGEX.test(email)) {
    return { action: 'ignorer', niveau, joursRetard: retard, raison: 'Courriel du client invalide.' };
  }
  return { action: 'envoyer', niveau, joursRetard: retard, raison: null };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function formaterMontantFCFA(montant) {
  const valeur = Number(montant || 0);
  return `${new Intl.NumberFormat('fr-FR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(valeur)} FCFA`;
}

const TONS = {
  1: {
    objet: 'Rappel amical',
    intro: 'Sauf erreur de notre part, le règlement de la facture ci-dessous ne nous est pas encore parvenu. Il s’agit peut-être d’un simple oubli.',
    conclusion: 'Nous vous remercions de bien vouloir procéder au règlement, ou de nous signaler tout paiement déjà effectué.',
  },
  2: {
    objet: 'Relance',
    intro: 'Malgré notre précédent rappel, le solde de la facture ci-dessous reste impayé à ce jour.',
    conclusion: 'Nous vous prions de régulariser cette situation dans les meilleurs délais, ou de nous contacter en cas de difficulté.',
  },
  3: {
    objet: 'Relance — solde toujours impayé',
    intro: 'Nous revenons vers vous au sujet du solde toujours impayé de la facture ci-dessous, malgré nos relances précédentes.',
    conclusion: 'Nous vous demandons de procéder au règlement sans tarder, ou de nous contacter immédiatement pour convenir d’une solution.',
  },
  4: {
    objet: 'Dernière relance avant mesures de recouvrement',
    intro: 'Malgré plusieurs relances restées sans effet, le solde de la facture ci-dessous demeure impayé.',
    conclusion: 'Sans règlement ou contact de votre part dans les plus brefs délais, nous nous réservons le droit d’engager les mesures de recouvrement appropriées.',
  },
};

/** Courriel de relance : entreprise, facture, solde restant FCFA, échéance. */
export function construireCourrielRelance({ entreprise, client, facture, niveau, joursRetard }) {
  const ton = TONS[niveau] || TONS[1];
  const numero = facture.numeroFacture || `n° ${facture.id}`;
  const montant = formaterMontantFCFA(facture.soldeRestant);
  const echeance = toDateOnly(facture.dateEcheance);
  const echeanceFr = echeance
    ? new Date(`${echeance}T00:00:00Z`).toLocaleDateString('fr-FR', { timeZone: 'UTC' })
    : 'non précisée';
  const subject = `${ton.objet} — Facture ${numero} (${entreprise.nom}) : solde restant ${montant}`;
  const html = `
<!DOCTYPE html>
<html lang="fr">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f4f4f4;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f4f4;padding:20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:8px;overflow:hidden;">
        <tr><td style="background-color:#3157a4;padding:30px;text-align:center;">
          <h1 style="color:#ffffff;margin:0;font-size:26px;">${escapeHtml(entreprise.nom)}</h1>
        </td></tr>
        <tr><td style="padding:40px 30px;">
          <h2 style="color:#333333;margin-top:0;">Bonjour ${escapeHtml(client.nom)},</h2>
          <p style="color:#666666;font-size:16px;line-height:1.6;">${ton.intro}</p>
          <table width="100%" cellpadding="15" cellspacing="0" style="margin:30px 0;background-color:#f8f9fa;border-radius:6px;">
            <tr>
              <td style="border-bottom:1px solid #dee2e6;"><strong style="color:#333333;">Numéro de facture :</strong></td>
              <td style="text-align:right;border-bottom:1px solid #dee2e6;">${escapeHtml(numero)}</td>
            </tr>
            <tr>
              <td style="border-bottom:1px solid #dee2e6;"><strong style="color:#333333;">Date d'échéance :</strong></td>
              <td style="text-align:right;border-bottom:1px solid #dee2e6;">${echeanceFr} (retard de ${joursRetard} jour${joursRetard > 1 ? 's' : ''})</td>
            </tr>
            <tr>
              <td><strong style="color:#333333;">Solde restant à régler :</strong></td>
              <td style="text-align:right;"><strong style="color:#3157a4;font-size:18px;">${montant}</strong></td>
            </tr>
          </table>
          <p style="color:#666666;font-size:16px;line-height:1.6;">${ton.conclusion}</p>
          <p style="color:#666666;font-size:16px;line-height:1.6;margin-bottom:0;">
            Cordialement,<br><strong>${escapeHtml(entreprise.nom)}</strong>
            ${entreprise.telephone ? `<br>Tél : ${escapeHtml(entreprise.telephone)}` : ''}
            ${entreprise.email ? `<br>${escapeHtml(entreprise.email)}` : ''}
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>
  `.trim();
  return { subject, html };
}

/**
 * Traitement des candidats d'une entreprise, avec envoi et journal
 * injectables (tests). candidats : [{ facture, client,
 * dernierNiveauEnvoye, ignoresExistants: Set("niveau|raison") }].
 * journaliser(ligne) doit retourner la ligne créée ; pour un envoi, la
 * ligne « en_cours » (verrou anti-doublon) est créée AVANT l'envoi puis
 * finalisée via finaliser(id, { statut, raison }).
 */
export async function traiterCandidatsRelance(candidats, {
  entreprise,
  jourReference = dateDuJour(),
  declencheur = 'automatique',
  userId = null,
  envoyer = async ({ client, facture, niveau, joursRetard }) => {
    const { subject, html } = construireCourrielRelance({ entreprise, client, facture, niveau, joursRetard });
    return emailService.sendEmail({
      to: String(client.email).trim(),
      subject,
      html,
      entrepriseId: entreprise.id,
      factureId: facture.id,
      userId,
      typeEmail: 'relance',
    });
  },
  journaliser,
  finaliser,
}) {
  const bilan = { examinees: candidats.length, envoyees: 0, echecs: 0, ignorees: 0, sansAction: 0, details: [] };
  for (const candidat of candidats) {
    const { facture, client } = candidat;
    const decision = evaluerRelance({
      facture,
      client,
      dernierNiveauEnvoye: candidat.dernierNiveauEnvoye,
      jourReference,
    });
    const base = {
      entrepriseId: entreprise.id,
      factureId: facture.id,
      clientId: client?.id ?? facture.clientId,
      niveau: decision.niveau,
      joursRetard: decision.joursRetard,
      destinataire: client?.email ? String(client.email).trim() : null,
      montantRestant: facture.soldeRestant,
      dateEcheance: toDateOnly(facture.dateEcheance),
      declencheur,
      userId,
    };
    if (decision.action === 'aucune') {
      bilan.sansAction += 1;
      continue;
    }
    if (decision.action === 'ignorer') {
      const cle = `${decision.niveau}|${decision.raison}`;
      if (candidat.ignoresExistants?.has(cle)) {
        bilan.sansAction += 1;
        continue;
      }
      await journaliser({ ...base, statut: 'ignore', raison: decision.raison });
      bilan.ignorees += 1;
      bilan.details.push({ factureId: facture.id, numeroFacture: facture.numeroFacture, niveau: decision.niveau, statut: 'ignore', raison: decision.raison });
      continue;
    }
    // Verrou : ligne en_cours avant l'envoi (index unique partiel).
    let verrou;
    try {
      verrou = await journaliser({ ...base, statut: 'en_cours', raison: null });
    } catch (error) {
      if (error?.code === '23505' || /unique|duplicate/i.test(String(error?.message || ''))) {
        bilan.sansAction += 1;
        continue;
      }
      throw error;
    }
    let resultat;
    try {
      resultat = await envoyer({ client, facture, niveau: decision.niveau, joursRetard: decision.joursRetard });
    } catch (error) {
      resultat = { success: false, error: String(error?.message || error) };
    }
    if (resultat?.success) {
      await finaliser(verrou.id, { statut: 'envoye', raison: null });
      bilan.envoyees += 1;
      bilan.details.push({ factureId: facture.id, numeroFacture: facture.numeroFacture, niveau: decision.niveau, statut: 'envoye', destinataire: base.destinataire });
    } else {
      const raison = resultat?.error || resultat?.message || 'Échec d’envoi du courriel.';
      await finaliser(verrou.id, { statut: 'echec', raison });
      bilan.echecs += 1;
      bilan.details.push({ factureId: facture.id, numeroFacture: facture.numeroFacture, niveau: decision.niveau, statut: 'echec', raison });
    }
  }
  return bilan;
}

/** Factures échues d'une entreprise + état de relance de chacune. */
export async function listerFacturesEchues(entrepriseId, jourReference = dateDuJour()) {
  const rows = await db.select({
    factureId: factures.id,
    numeroFacture: factures.numeroFacture,
    statut: factures.statut,
    dateFacture: factures.dateFacture,
    dateEcheance: factures.dateEcheance,
    totalTTC: factures.totalTTC,
    montantPaye: factures.montantPaye,
    soldeRestant: factures.soldeRestant,
    clientId: clients.id,
    clientNom: clients.nom,
    clientEmail: clients.email,
    clientActif: clients.actif,
    relancesActives: clients.relancesActives,
  }).from(factures)
    .innerJoin(clients, and(
      eq(factures.clientId, clients.id),
      eq(clients.entrepriseId, factures.entrepriseId),
    ))
    .where(and(
      eq(factures.entrepriseId, Number(entrepriseId)),
      inArray(factures.statut, ['envoyee', 'retard']),
      sql`${factures.soldeRestant} > 0`,
      sql`${factures.dateEcheance} IS NOT NULL AND ${factures.dateEcheance} < ${jourReference}::date`,
    ))
    .orderBy(factures.dateEcheance);

  if (!rows.length) return [];

  const journal = await db.select({
    factureId: relancesClients.factureId,
    niveau: relancesClients.niveau,
    statut: relancesClients.statut,
    raison: relancesClients.raison,
    createdAt: relancesClients.createdAt,
  }).from(relancesClients)
    .where(and(
      eq(relancesClients.entrepriseId, Number(entrepriseId)),
      inArray(relancesClients.factureId, rows.map((row) => row.factureId)),
    ))
    .orderBy(desc(relancesClients.createdAt));

  const parFacture = new Map();
  for (const ligne of journal) {
    const entree = parFacture.get(ligne.factureId) || { dernierNiveauEnvoye: 0, derniereRelance: null, ignoresExistants: new Set() };
    if (ligne.statut === 'envoye') {
      entree.dernierNiveauEnvoye = Math.max(entree.dernierNiveauEnvoye, ligne.niveau);
    }
    if (ligne.statut === 'ignore') entree.ignoresExistants.add(`${ligne.niveau}|${ligne.raison}`);
    if (!entree.derniereRelance && ligne.statut !== 'en_cours') {
      entree.derniereRelance = { niveau: ligne.niveau, statut: ligne.statut, raison: ligne.raison, date: ligne.createdAt };
    }
    parFacture.set(ligne.factureId, entree);
  }

  return rows.map((row) => {
    const retard = joursDeRetard(row.dateEcheance, jourReference);
    const etat = parFacture.get(row.factureId) || { dernierNiveauEnvoye: 0, derniereRelance: null, ignoresExistants: new Set() };
    const decision = evaluerRelance({
      facture: row,
      client: { actif: row.clientActif, relancesActives: row.relancesActives, email: row.clientEmail },
      dernierNiveauEnvoye: etat.dernierNiveauEnvoye,
      jourReference,
    });
    return {
      ...row,
      joursRetard: retard,
      niveau: niveauPourRetard(retard ?? 0),
      dernierNiveauEnvoye: etat.dernierNiveauEnvoye,
      derniereRelance: etat.derniereRelance,
      actionPrevue: decision.action,
      raison: decision.raison,
      ignoresExistants: etat.ignoresExistants,
    };
  });
}

async function journaliserLigne(ligne) {
  const [created] = await db.insert(relancesClients).values(ligne).returning();
  return created;
}

async function finaliserLigne(id, { statut, raison }) {
  await db.update(relancesClients)
    .set({ statut, raison, updatedAt: new Date() })
    .where(eq(relancesClients.id, id));
}

/** Exécute les relances d'UNE entreprise (démo exclue). */
export async function executerRelancesEntreprise(entrepriseId, {
  jourReference = dateDuJour(),
  declencheur = 'automatique',
  userId = null,
} = {}) {
  const [entreprise] = await db.select({
    id: entreprises.id,
    nom: entreprises.nom,
    email: entreprises.email,
    telephone: entreprises.telephone,
    actif: entreprises.actif,
    isDemo: entreprises.isDemo,
  }).from(entreprises).where(eq(entreprises.id, Number(entrepriseId))).limit(1);
  if (!entreprise) throw Object.assign(new Error('Entreprise non trouvée.'), { status: 404 });
  if (entreprise.isDemo) {
    return { entrepriseId: entreprise.id, demo: true, examinees: 0, envoyees: 0, echecs: 0, ignorees: 0, sansAction: 0, details: [] };
  }

  // Verrous « en_cours » abandonnés (exécution interrompue) : libérés
  // après 1 heure pour permettre un réessai au lieu de bloquer le niveau.
  await db.update(relancesClients)
    .set({ statut: 'echec', raison: 'Envoi interrompu (verrou expiré), niveau libéré pour réessai.', updatedAt: new Date() })
    .where(and(
      eq(relancesClients.entrepriseId, entreprise.id),
      eq(relancesClients.statut, 'en_cours'),
      sql`${relancesClients.createdAt} < now() - interval '1 hour'`,
    ));

  const echues = await listerFacturesEchues(entreprise.id, jourReference);
  const candidats = echues.map((row) => ({
    facture: {
      id: row.factureId,
      numeroFacture: row.numeroFacture,
      dateEcheance: row.dateEcheance,
      soldeRestant: row.soldeRestant,
      clientId: row.clientId,
    },
    client: {
      id: row.clientId,
      nom: row.clientNom,
      email: row.clientEmail,
      actif: row.clientActif,
      relancesActives: row.relancesActives,
    },
    dernierNiveauEnvoye: row.dernierNiveauEnvoye,
    ignoresExistants: row.ignoresExistants,
  }));

  const bilan = await traiterCandidatsRelance(candidats, {
    entreprise,
    jourReference,
    declencheur,
    userId,
    journaliser: journaliserLigne,
    finaliser: finaliserLigne,
  });
  return { entrepriseId: entreprise.id, demo: false, ...bilan };
}

/**
 * Exécution quotidienne (cron) : toutes les entreprises actives, démos
 * exclues. L'échec d'une entreprise ne bloque jamais les autres.
 */
export async function executerRelancesQuotidiennes({ jourReference = dateDuJour() } = {}) {
  const liste = await db.select({ id: entreprises.id })
    .from(entreprises)
    .where(and(eq(entreprises.isDemo, false), sql`COALESCE(${entreprises.actif}, true) = true`));
  const resume = {
    entreprises: liste.length,
    entreprisesEnEchec: 0,
    examinees: 0,
    envoyees: 0,
    echecs: 0,
    ignorees: 0,
    sansAction: 0,
    erreurs: [],
  };
  for (const { id } of liste) {
    try {
      const bilan = await executerRelancesEntreprise(id, { jourReference, declencheur: 'automatique' });
      resume.examinees += bilan.examinees;
      resume.envoyees += bilan.envoyees;
      resume.echecs += bilan.echecs;
      resume.ignorees += bilan.ignorees;
      resume.sansAction += bilan.sansAction;
    } catch (error) {
      resume.entreprisesEnEchec += 1;
      resume.erreurs.push({ entrepriseId: id, erreur: String(error?.message || error) });
      console.error(`Relances automatiques : échec entreprise ${id}:`, error);
    }
  }
  return resume;
}
