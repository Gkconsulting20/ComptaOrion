// Relances clients automatiques (lot 6, 16 déc. 2026) : niveaux selon le
// retard (J+3/J+7/J+14/J+30), anti-doublon par niveau, désactivation par
// client, courriel manquant/invalide, journal de chaque tentative,
// échec d'envoi libérant le niveau pour réessai. Tests purs : envoi et
// journal injectés, aucune base ni courriel réel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';

const {
  NIVEAUX_RELANCE,
  joursDeRetard,
  niveauPourRetard,
  evaluerRelance,
  construireCourrielRelance,
  traiterCandidatsRelance,
} = await import('../src/services/relancesClients.js');

const JOUR = '2026-12-16';
const entreprise = { id: 99, nom: 'Entreprise Test', email: 'contact@test.example', telephone: '90000000' };
const clientOk = { id: 7, nom: 'Client Test', email: 'client@test.example', actif: true, relancesActives: true };
const facture = (dateEcheance, extra = {}) => ({
  id: 42,
  numeroFacture: 'FACT-2026-0042',
  dateEcheance,
  soldeRestant: '150000.00',
  clientId: 7,
  ...extra,
});

test('niveaux de relance selon le retard : J+3, J+7, J+14, J+30', () => {
  assert.deepEqual(NIVEAUX_RELANCE.map((p) => [p.niveau, p.joursRetardMinimum]), [[1, 3], [2, 7], [3, 14], [4, 30]]);
  assert.equal(joursDeRetard('2026-12-13', JOUR), 3);
  assert.equal(niveauPourRetard(0), 0);
  assert.equal(niveauPourRetard(2), 0);
  assert.equal(niveauPourRetard(3), 1);
  assert.equal(niveauPourRetard(6), 1);
  assert.equal(niveauPourRetard(7), 2);
  assert.equal(niveauPourRetard(13), 2);
  assert.equal(niveauPourRetard(14), 3);
  assert.equal(niveauPourRetard(29), 3);
  assert.equal(niveauPourRetard(30), 4);
  assert.equal(niveauPourRetard(120), 4);
});

test('évaluation : pas encore échue ou palier non atteint = aucune action', () => {
  assert.equal(evaluerRelance({ facture: facture('2026-12-20'), client: clientOk, jourReference: JOUR }).action, 'aucune');
  assert.equal(evaluerRelance({ facture: facture('2026-12-15'), client: clientOk, jourReference: JOUR }).action, 'aucune');
  const decision = evaluerRelance({ facture: facture('2026-12-09'), client: clientOk, jourReference: JOUR });
  assert.equal(decision.action, 'envoyer');
  assert.equal(decision.niveau, 2);
  assert.equal(decision.joursRetard, 7);
});

test('anti-doublon : niveau déjà envoyé = aucune, niveau supérieur = envoi', () => {
  const deja = evaluerRelance({ facture: facture('2026-12-09'), client: clientOk, dernierNiveauEnvoye: 2, jourReference: JOUR });
  assert.equal(deja.action, 'aucune');
  const superieur = evaluerRelance({ facture: facture('2026-12-02'), client: clientOk, dernierNiveauEnvoye: 2, jourReference: JOUR });
  assert.equal(superieur.action, 'envoyer');
  assert.equal(superieur.niveau, 3);
  // Facture très ancienne jamais relancée : un seul envoi, au niveau 4.
  const ancienne = evaluerRelance({ facture: facture('2026-10-01'), client: clientOk, dernierNiveauEnvoye: 0, jourReference: JOUR });
  assert.equal(ancienne.action, 'envoyer');
  assert.equal(ancienne.niveau, 4);
});

test('désactivation par client, client inactif, courriel manquant/invalide = ignoré avec raison', () => {
  const desactive = evaluerRelance({ facture: facture('2026-12-09'), client: { ...clientOk, relancesActives: false }, jourReference: JOUR });
  assert.equal(desactive.action, 'ignorer');
  assert.match(desactive.raison, /désactivées/);
  const inactif = evaluerRelance({ facture: facture('2026-12-09'), client: { ...clientOk, actif: false }, jourReference: JOUR });
  assert.equal(inactif.action, 'ignorer');
  assert.match(inactif.raison, /inactif/);
  const sansEmail = evaluerRelance({ facture: facture('2026-12-09'), client: { ...clientOk, email: null }, jourReference: JOUR });
  assert.equal(sansEmail.action, 'ignorer');
  assert.match(sansEmail.raison, /manquant/);
  const emailInvalide = evaluerRelance({ facture: facture('2026-12-09'), client: { ...clientOk, email: 'pas-un-courriel' }, jourReference: JOUR });
  assert.equal(emailInvalide.action, 'ignorer');
  assert.match(emailInvalide.raison, /invalide/);
});

test('courriel de relance : entreprise, facture, solde FCFA, échéance, ton par niveau', () => {
  const niveau1 = construireCourrielRelance({ entreprise, client: clientOk, facture: facture('2026-12-13'), niveau: 1, joursRetard: 3 });
  assert.match(niveau1.subject, /Rappel amical/);
  assert.match(niveau1.subject, /FACT-2026-0042/);
  assert.match(niveau1.html, /Entreprise Test/);
  assert.match(niveau1.html, /150[\s\u202f]000 FCFA/);
  assert.match(niveau1.html, /13\/12\/2026/);
  assert.doesNotMatch(niveau1.html, /XOF/);
  const niveau4 = construireCourrielRelance({ entreprise, client: clientOk, facture: facture('2026-11-16'), niveau: 4, joursRetard: 30 });
  assert.match(niveau4.subject, /Dernière relance/);
  assert.match(niveau4.html, /recouvrement/);
});

function journalFactice() {
  const lignes = [];
  let prochainId = 1;
  return {
    lignes,
    journaliser: async (ligne) => {
      // Reproduit l'index unique partiel (facture, niveau) en_cours/envoye.
      if (['en_cours', 'envoye'].includes(ligne.statut)
        && lignes.some((l) => l.factureId === ligne.factureId && l.niveau === ligne.niveau && ['en_cours', 'envoye'].includes(l.statut))) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
      }
      const created = { id: prochainId++, ...ligne };
      lignes.push(created);
      return created;
    },
    finaliser: async (id, { statut, raison }) => {
      const ligne = lignes.find((l) => l.id === id);
      ligne.statut = statut;
      ligne.raison = raison;
    },
  };
}

test('traitement complet : envoi journalisé, ignorés journalisés, anti-doublon au second passage', async () => {
  const journal = journalFactice();
  const envois = [];
  const envoyer = async ({ facture: f, niveau }) => { envois.push([f.id, niveau]); return { success: true }; };
  const candidats = [
    { facture: facture('2026-12-09'), client: clientOk, dernierNiveauEnvoye: 0, ignoresExistants: new Set() },
    { facture: facture('2026-12-09', { id: 43 }), client: { ...clientOk, id: 8, relancesActives: false }, dernierNiveauEnvoye: 0, ignoresExistants: new Set() },
    { facture: facture('2026-12-09', { id: 44 }), client: { ...clientOk, id: 9, email: null }, dernierNiveauEnvoye: 0, ignoresExistants: new Set() },
  ];
  const bilan = await traiterCandidatsRelance(candidats, {
    entreprise, jourReference: JOUR, declencheur: 'manuel', userId: 5,
    envoyer, journaliser: journal.journaliser, finaliser: journal.finaliser,
  });
  assert.equal(bilan.envoyees, 1);
  assert.equal(bilan.ignorees, 2);
  assert.equal(bilan.echecs, 0);
  assert.deepEqual(envois, [[42, 2]]);
  assert.equal(journal.lignes.length, 3);
  assert.equal(journal.lignes[0].statut, 'envoye');
  assert.equal(journal.lignes[0].destinataire, 'client@test.example');
  assert.equal(journal.lignes[0].declencheur, 'manuel');
  assert.match(journal.lignes[1].raison, /désactivées/);
  assert.match(journal.lignes[2].raison, /manquant/);

  // Second passage : niveau 2 déjà envoyé (dernierNiveauEnvoye relu du
  // journal) et ignorés déjà journalisés -> aucun envoi, aucun doublon.
  const candidats2 = [
    { facture: facture('2026-12-09'), client: clientOk, dernierNiveauEnvoye: 2, ignoresExistants: new Set() },
    { facture: facture('2026-12-09', { id: 43 }), client: { ...clientOk, id: 8, relancesActives: false }, dernierNiveauEnvoye: 0, ignoresExistants: new Set(['2|Relances désactivées pour ce client.']) },
  ];
  const bilan2 = await traiterCandidatsRelance(candidats2, {
    entreprise, jourReference: JOUR, envoyer, journaliser: journal.journaliser, finaliser: journal.finaliser,
  });
  assert.equal(bilan2.envoyees, 0);
  assert.equal(bilan2.ignorees, 0);
  assert.equal(bilan2.sansAction, 2);
  assert.equal(envois.length, 1);
  assert.equal(journal.lignes.length, 3);
});

test('échec d’envoi journalisé et niveau libéré pour réessai', async () => {
  const journal = journalFactice();
  let tentatives = 0;
  const envoyer = async () => {
    tentatives += 1;
    return tentatives === 1 ? { success: false, error: 'Webhook Make : HTTP 500' } : { success: true };
  };
  const candidat = () => [{ facture: facture('2026-12-13'), client: clientOk, dernierNiveauEnvoye: 0, ignoresExistants: new Set() }];
  const bilan1 = await traiterCandidatsRelance(candidat(), {
    entreprise, jourReference: JOUR, envoyer, journaliser: journal.journaliser, finaliser: journal.finaliser,
  });
  assert.equal(bilan1.echecs, 1);
  assert.equal(journal.lignes[0].statut, 'echec');
  assert.match(journal.lignes[0].raison, /HTTP 500/);
  const bilan2 = await traiterCandidatsRelance(candidat(), {
    entreprise, jourReference: JOUR, envoyer, journaliser: journal.journaliser, finaliser: journal.finaliser,
  });
  assert.equal(bilan2.envoyees, 1);
  assert.equal(journal.lignes[1].statut, 'envoye');
});

test('verrou anti-doublon : envoi simultané du même niveau refusé sans second courriel', async () => {
  const journal = journalFactice();
  // Une exécution concurrente a déjà posé le verrou en_cours.
  await journal.journaliser({ entrepriseId: 99, factureId: 42, clientId: 7, niveau: 1, statut: 'en_cours' });
  let envois = 0;
  const bilan = await traiterCandidatsRelance(
    [{ facture: facture('2026-12-13'), client: clientOk, dernierNiveauEnvoye: 0, ignoresExistants: new Set() }],
    {
      entreprise, jourReference: JOUR,
      envoyer: async () => { envois += 1; return { success: true }; },
      journaliser: journal.journaliser, finaliser: journal.finaliser,
    },
  );
  assert.equal(envois, 0);
  assert.equal(bilan.sansAction, 1);
});

test('câblage : cron quotidien, routes, démo exclue, migration additive', () => {
  const worker = readFileSync(new URL('../../cloudflare/worker.js', import.meta.url), 'utf8');
  assert.match(worker, /executerRelancesQuotidiennes/);
  const service = readFileSync(new URL('../src/services/relancesClients.js', import.meta.url), 'utf8');
  assert.match(service, /isDemo, false/);
  assert.match(service, /typeEmail: 'relance'/);
  const routes = readFileSync(new URL('../src/routes/clients.js', import.meta.url), 'utf8');
  assert.match(routes, /router\.get\('\/relances'/);
  assert.match(routes, /router\.post\('\/relances\/executer'/);
  assert.match(routes, /router\.put\('\/relances\/clients\/:clientId'/);
  const migration = readFileSync(new URL('../migrations/20261216_relances_clients_automatiques.sql', import.meta.url), 'utf8');
  assert.match(migration, /ADD COLUMN IF NOT EXISTS "relances_actives" boolean NOT NULL DEFAULT true/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS "relances_clients"/);
  assert.doesNotMatch(migration, /DROP TABLE|DELETE FROM/);
});
