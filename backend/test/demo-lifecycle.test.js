// Mode démo + cycle de vie essai → blocage → suppression (ComptaOrion).
// Étude : ~/workspace/demo-mode-design-2026-11-27.md (§4.8, §6.3).
//
// - Les tests unitaires (matrice d'éligibilité, paramètres, constantes)
//   s'exécutent toujours, sans base.
// - Les tests base de données sont gardés par DEMO_DB_TEST=1 + DATABASE_URL
//   et tournent dans un schéma jetable (aucune donnée existante touchée).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, and, sql } from 'drizzle-orm';
import * as databaseSchema from '../src/schema.js';
import {
  isEligibleForTrialPurge,
  getPlatformParams,
  trialEndDate,
  listTrialCandidates,
  listDemoCandidates,
  listPurgeCandidates,
  purgeExpiredTrials,
  deleteEnterpriseData,
  DEFAULT_TRIAL_DELETION_DELAY_DAYS,
  DEFAULT_DEMO_RETENTION_DAYS,
} from '../src/services/trialLifecycle.js';
import { DEMO_SUBSCRIPTION_NOTE } from '../src/services/demoGuard.js';
import { TRIAL_SUBSCRIPTION_NOTE, TRIAL_DURATION_DAYS } from '../src/services/trialSubscription.js';
import { createDemoEnterprise, seedDemoEnterprise } from '../src/services/demoSeed.js';
import { getFixedDemo, resetFixedDemo } from '../src/services/fixedDemo.js';
import { getPlanCapabilities } from '../src/services/planEntitlements.js';
import { runtimeContext } from '../src/runtime-context.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-27T12:00:00.000Z');

function trialCandidate(overrides = {}) {
  return {
    id: 42,
    isDemo: false,
    remarques: TRIAL_SUBSCRIPTION_NOTE,
    planPrix: 0,
    statut: 'actif',
    hasConfirmedSale: false,
    dateFinEssai: new Date(NOW.getTime() - 31 * DAY), // essai fini il y a 31 j
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Unitaires — matrice d'éligibilité §6.3
// ---------------------------------------------------------------------------

test('éligibilité suppression essai : essai expiré +31 j → éligible', () => {
  const verdict = isEligibleForTrialPurge(trialCandidate(), { delayDays: 30, now: NOW });
  assert.equal(verdict.eligible, true);
  assert.equal(verdict.reason, 'eligible');
});

test('éligibilité suppression essai : essai expiré +29 j → non éligible', () => {
  const verdict = isEligibleForTrialPurge(
    trialCandidate({ dateFinEssai: new Date(NOW.getTime() - 29 * DAY) }),
    { delayDays: 30, now: NOW },
  );
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'delai-non-atteint');
});

test('éligibilité suppression essai : essai en cours → non éligible', () => {
  const verdict = isEligibleForTrialPurge(
    trialCandidate({ dateFinEssai: new Date(NOW.getTime() + 5 * DAY) }),
    { delayDays: 30, now: NOW },
  );
  assert.equal(verdict.eligible, false);
});

test('éligibilité suppression essai : plan payant → non éligible', () => {
  // Cas R3 : la remarque d'essai est restée, mais le plan est devenu payant.
  const verdict = isEligibleForTrialPurge(
    trialCandidate({ planPrix: 29900 }),
    { delayDays: 30, now: NOW },
  );
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'plan-payant');
});

test('éligibilité suppression essai : vente confirmée → non éligible', () => {
  const verdict = isEligibleForTrialPurge(
    trialCandidate({ hasConfirmedSale: true }),
    { delayDays: 30, now: NOW },
  );
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'vente-confirmee');
});

test('éligibilité suppression essai : entreprise 1 (ORIONEXA) → jamais', () => {
  const verdict = isEligibleForTrialPurge(trialCandidate({ id: 1 }), { delayDays: 30, now: NOW });
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'entreprise-1-protegee');
});

test('éligibilité suppression essai : démo → non éligible (purge démo séparée)', () => {
  const verdict = isEligibleForTrialPurge(trialCandidate({ isDemo: true }), { delayDays: 30, now: NOW });
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'demo');
});

test('éligibilité suppression essai : abonnement suspendu → non éligible', () => {
  const verdict = isEligibleForTrialPurge(trialCandidate({ statut: 'suspendu' }), { delayDays: 30, now: NOW });
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'statut-suspendu');
});

test('éligibilité suppression essai : remarque autre que l’essai → non éligible', () => {
  const verdict = isEligibleForTrialPurge(
    trialCandidate({ remarques: 'Démonstration — sans expiration d’essai' }),
    { delayDays: 30, now: NOW },
  );
  assert.equal(verdict.eligible, false);
  assert.equal(verdict.reason, 'pas-un-essai');
});

test('fin d’essai = création + 30 jours', () => {
  assert.equal(TRIAL_DURATION_DAYS, 30);
  const createdAt = new Date('2026-10-28T09:00:00.000Z');
  assert.equal(trialEndDate(createdAt).toISOString(), '2026-11-27T09:00:00.000Z');
});

test('la remarque démo diffère de la remarque d’essai (contournement §4.4)', () => {
  assert.notEqual(DEMO_SUBSCRIPTION_NOTE, TRIAL_SUBSCRIPTION_NOTE);
  assert.match(DEMO_SUBSCRIPTION_NOTE, /Démonstration/);
});

test('getPlatformParams : table d’abord, variable d’environnement ensuite, défaut en dernier', async () => {
  const stub = (rows) => ({
    select: () => ({ from: async () => rows }),
  });
  const fromTable = await getPlatformParams(stub([
    { cle: 'trial_deletion_delay_days', valeur: '45' },
    { cle: 'demo_retention_days', valeur: '3' },
    { cle: 'trial_purge_enabled', valeur: 'true' },
  ]));
  assert.deepEqual(fromTable, {
    trialDeletionDelayDays: 45,
    demoRetentionDays: 3,
    trialPurgeEnabled: true,
  });

  const invalid = await getPlatformParams(stub([
    { cle: 'trial_deletion_delay_days', valeur: 'n’importe quoi' },
  ]));
  assert.equal(invalid.trialDeletionDelayDays, DEFAULT_TRIAL_DELETION_DELAY_DAYS);
  assert.equal(invalid.demoRetentionDays, DEFAULT_DEMO_RETENTION_DAYS);
  assert.equal(invalid.trialPurgeEnabled, false);

  const failing = { select: () => { throw new Error('table absente'); } };
  const defaults = await getPlatformParams(failing);
  assert.equal(defaults.trialDeletionDelayDays, DEFAULT_TRIAL_DELETION_DELAY_DAYS);
  assert.equal(defaults.trialPurgeEnabled, false);
});

// ---------------------------------------------------------------------------
// Base de données — schéma jetable
// ---------------------------------------------------------------------------

const DB_ENABLED = process.env.DEMO_DB_TEST === '1' && Boolean(process.env.DATABASE_URL);

test('création de 2 démos consécutives, seed cohérent, purge dry-run', {
  skip: !DB_ENABLED,
  // Latence Neon (réveil à froid + ~800 allers-retours pour 2 seeds) : large.
  timeout: 600000,
}, async () => {
  const schema = `demo_test_${randomUUID().replaceAll('-', '')}`;
  const adminConnectionString = process.env.DATABASE_URL;
  const admin = new pg.Pool({ connectionString: adminConnectionString });
  let schemaPool;
  try {
    const ddl = execFileSync(process.execPath, [
      'backend/node_modules/drizzle-kit/bin.cjs', 'export',
      '--dialect=postgresql', '--schema=./backend/src/schema.js',
    ], { encoding: 'utf8' }).replaceAll('"public".', `"${schema}".`);
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(ddl);
    } finally { client.release(); }

    const schemaUrl = new URL(adminConnectionString);
    // Le pooler Neon refuse le paramètre de démarrage `options` (search_path) :
    // le pool du schéma jetable utilise la connexion directe.
    schemaUrl.hostname = schemaUrl.hostname.replace('-pooler', '');
    schemaUrl.searchParams.set('options', `-c search_path=${schema}`);
    schemaPool = new pg.Pool({ connectionString: schemaUrl.toString() });
    const schemaDb = drizzle({ client: schemaPool, schema: databaseSchema });

    await runtimeContext.run({ db: schemaDb, pool: schemaPool }, async () => {
      // Plan d'essai prix 0 (celui de la production) + paramètres de purge.
      const [plan] = await schemaDb.insert(databaseSchema.plansAbonnement).values({
        nom: 'Essai Gratuit', prix: '0.00', devise: 'XOF', periode: 'mensuel',
        limiteUtilisateurs: 1, limiteEntreprises: 1, stockageGb: 1,
        descriptionFeatures: 'Essai gratuit 30 jours', actif: true,
      }).returning();
      assert.ok(plan.id, 'plan essai créé');
      await schemaDb.insert(databaseSchema.parametresPlateforme).values([
        { cle: 'trial_deletion_delay_days', valeur: '30' },
        { cle: 'demo_retention_days', valeur: '7' },
        { cle: 'trial_purge_enabled', valeur: 'false' },
      ]);
      // Entreprise gardienne id 1 : en production, l'id 1 est ORIONEXA et les
      // démos portent des ids supérieurs ; sans elle, la 1re démo du schéma
      // jetable porterait l'id 1 et serait exclue par le garde « id <> 1 ».
      await schemaDb.insert(databaseSchema.entreprises).values({
        nom: 'Gardien id 1 (test)', email: 'gardien@test.invalid',
        pays: 'Togo', devise: 'XOF', tauxTva: '18.00', systemeComptable: 'SYSCOHADA',
      });

      // --- 2 démos consécutives -------------------------------------------
      const demo1 = await createDemoEnterprise({});
      const demo2 = await createDemoEnterprise({});
      assert.notEqual(demo1.entreprise.id, demo2.entreprise.id, 'deux entreprises distinctes');
      assert.equal(demo1.entreprise.isDemo, true);
      assert.equal(demo2.entreprise.isDemo, true);
      assert.notEqual(demo1.user.email, demo2.user.email, 'e-mails démo distincts');
      assert.notEqual(demo1.user.username, demo2.user.username, 'usernames démo distincts');

      // --- Garde d'essai : la démo n'est jamais un essai -------------------
      const [abonnement] = await schemaDb.select().from(databaseSchema.abonnements)
        .where(eq(databaseSchema.abonnements.entrepriseId, demo1.entreprise.id));
      assert.equal(abonnement.remarques, DEMO_SUBSCRIPTION_NOTE);
      assert.notEqual(abonnement.remarques, TRIAL_SUBSCRIPTION_NOTE);
      assert.equal(abonnement.statut, 'actif');
      assert.ok(new Date(abonnement.dateExpiration).getTime() > Date.now() + 9 * 365 * DAY,
        'expiration démo ≈ +10 ans');
      // getTrialAccess() retourne null quand la remarque ≠ TRIAL_SUBSCRIPTION_NOTE
      // (c'est le prédicat exact de routes/auth-security.js, l.25-54).
      const trialAccess = abonnement.remarques === TRIAL_SUBSCRIPTION_NOTE ? 'essai' : null;
      assert.equal(trialAccess, null);

      const capabilities = await getPlanCapabilities(schemaDb, demo1.entreprise.id);
      assert.equal(capabilities.isTrial, true, 'plan démo reconnu comme essai (prix 0)');
      assert.equal(capabilities.automaticCosting, true, 'CMUP automatique en démo');
      assert.equal(capabilities.ocr, true, 'lecture OCR en démo (fonctions Premium incluses)');
      assert.equal(capabilities.associationAccounting, true, 'comptabilité associative en démo (fonctions Premium incluses)');

      // --- Seed cohérent ----------------------------------------------------
      const comptes = await schemaDb.select().from(databaseSchema.comptesComptables)
        .where(eq(databaseSchema.comptesComptables.entrepriseId, demo1.entreprise.id));
      assert.equal(comptes.length, 266, 'plan SYSCOHADA complet (266 comptes)');
      const comptesAuto = await schemaDb.select().from(databaseSchema.comptesAutomatiques)
        .where(eq(databaseSchema.comptesAutomatiques.entrepriseId, demo1.entreprise.id));
      // 21 rôles sur 23 : 673 (escomptes accordés) et 773 (escomptes obtenus)
      // n'existent pas dans le plan SYSCOHADA et sont ignorés (voir seed).
      assert.equal(comptesAuto.length, 21, '21 comptes automatiques configurés (2 rôles d’escompte absents du plan)');
      const rolesConfigures = new Set(comptesAuto.map((c) => c.roleKey));
      assert.equal(rolesConfigures.has('cash_discount_granted'), false);
      assert.equal(rolesConfigures.has('cash_discount_received'), false);
      assert.equal(rolesConfigures.has('stock'), true);
      assert.equal(rolesConfigures.has('supplier'), true);
      assert.equal(rolesConfigures.has('customer'), true);

      // --- Exercice 2025 complet (dates fixes, clôturé) ----------------------
      const seed = demo1.seed;
      assert.equal(seed.exercice, 2025, 'exercice 2025');
      assert.equal(seed.facturesClient, 24, '24 factures client (12 marchandises + 12 prestations)');
      assert.equal(seed.facturesFournisseur, 20, '20 factures fournisseur (12 marchandises + 8 services)');
      assert.equal(seed.devis, 5, '5 devis');
      assert.equal(seed.avoirs, 2, '2 avoirs sur retour');
      assert.equal(seed.bonsLivraison, 3, '3 bons de livraison');
      assert.equal(seed.declarationsTva, 12, '12 déclarations TVA mensuelles');
      assert.equal(seed.rapprochements, 2, '2 rapprochements bancaires semestriels');
      assert.equal(seed.inventaires, 4, '4 inventaires tournants trimestriels');
      assert.equal(seed.receptionsAutoCreees, 2, '2 réceptions auto-créées à la validation (avril, octobre)');

      // Ventes : A (marchandises) HT 4 920 000 + B (prestations) HT 1 400 000.
      assert.equal(Number(seed.ventes.totalHT), 6320000, 'ventes HT 2025');
      assert.equal(Number(seed.ventes.totalTVA), 1137600, 'TVA collectée brute 2025');
      assert.equal(Number(seed.ventes.totalTTC), 7457600, 'ventes TTC 2025');
      // Achats : marchandises HT 4 493 300 + services HT 440 000.
      assert.equal(Number(seed.achats.totalHT), 4933300, 'achats HT 2025');
      assert.equal(Number(seed.achats.totalTVA), 887994, 'TVA déductible brute 2025');
      assert.equal(Number(seed.achats.totalTTC), 5821294, 'achats TTC 2025');
      // TVA à décaisser par mois (collectée − déductible, avoirs déduits) :
      // janv. 34 344, févr. 10 710, mars 30 276, avr. 21 852, mai 17 460,
      // juin 11 088, juil. 29 502, août 5 562, sept. 29 682, oct. 14 436,
      // nov. 18 108, déc. 14 886 → total 237 906.
      assert.deepEqual(
        seed.tvaParMois.map((d) => d.aDecaisser),
        [34344, 10710, 30276, 21852, 17460, 11088, 29502, 5562, 29682, 14436, 18108, 14886],
        'TVA mensuelle à décaisser',
      );
      assert.equal(seed.tvaPayee, 237906, 'TVA totale payée 2025');

      // Trésorerie finale (ouverture banque 1 500 000, caisse 500 000) —
      // jamais négative en cours d'année (vérifié mois par mois).
      const soldeBanque = seed.tresorerie.find((t) => t.nom.includes('Banque'));
      const soldeCaisse = seed.tresorerie.find((t) => t.nom.includes('Caisse'));
      assert.equal(Number(soldeBanque.solde), 687742, 'solde banque final');
      assert.equal(Number(soldeCaisse.solde), 484872, 'solde caisse final');
      assert.ok(Number(soldeBanque.solde) > 0 && Number(soldeCaisse.solde) > 0, 'trésorerie positive');

      // Stocks finaux : Riz 76 (42 principal / 34 secondaire),
      // Huile 74 (48 / 26), Ciment 115 (70 / 45 — avoir d'octobre +3 inclus).
      const stockByNom = Object.fromEntries(seed.stocks.map((s) => [s.nom, s]));
      assert.equal(Number(stockByNom['Riz 50 kg'].quantiteTotale), 76, 'stock Riz final');
      assert.equal(Number(stockByNom['Riz 50 kg'].principal), 42, 'Riz entrepôt principal');
      assert.equal(Number(stockByNom['Riz 50 kg'].secondaire), 34, 'Riz entrepôt secondaire');
      assert.equal(Number(stockByNom['Huile 5 L'].quantiteTotale), 74, 'stock Huile final');
      assert.equal(Number(stockByNom['Huile 5 L'].principal), 48, 'Huile entrepôt principal');
      assert.equal(Number(stockByNom['Huile 5 L'].secondaire), 26, 'Huile entrepôt secondaire');
      assert.equal(Number(stockByNom['Ciment 50 kg'].quantiteTotale), 115, 'stock Ciment final');
      assert.equal(Number(stockByNom['Ciment 50 kg'].principal), 70, 'Ciment entrepôt principal');
      assert.equal(Number(stockByNom['Ciment 50 kg'].secondaire), 45, 'Ciment entrepôt secondaire');

      // Mouvements de stock (lot du 4 déc. 2026) : chaque mouvement porte
      // son entrepot_id, les 2 entrepôts apparaissent.
      assert.equal(seed.mouvementsSansEntrepot, 0, 'aucun mouvement sans entrepôt');
      const mouvementsByType = Object.fromEntries(seed.mouvements.map((m) => [m.type, m]));
      assert.equal(Number(mouvementsByType.entree.nombre), 44, '44 entrées (6 ouverture + 36 réceptions + 2 retours)');
      assert.equal(Number(mouvementsByType.sortie.nombre), 36, '36 sorties (12 ventes × 3 lignes produits)');
      assert.equal(Number(mouvementsByType.ajustement.nombre), 2, '2 ajustements (inventaires juin/sept.)');
      assert.equal(Number(mouvementsByType.entree.entrepots), 2, 'entrées dans les 2 entrepôts');
      assert.equal(Number(mouvementsByType.sortie.entrepots), 2, 'sorties des 2 entrepôts');
      // Aucun ajustement ne porte une fausse référence INV-<timestamp>.
      const ajustements = await schemaDb.execute(sql`
        SELECT reference FROM mouvements_stock
        WHERE entreprise_id = ${demo1.entreprise.id} AND type = 'ajustement'
      `);
      for (const row of ajustements.rows) {
        assert.match(row.reference, /^INV-2025-\d{6}$/, 'ajustement → vrai inventaire tournant');
      }
      // Chaque entrée d'achat référence un bon de réception BR-…, jamais
      // une facture fournisseur.
      const entreesAchat = await schemaDb.execute(sql`
        SELECT reference FROM mouvements_stock
        WHERE entreprise_id = ${demo1.entreprise.id} AND type = 'entree'
          AND reference NOT IN ('Stock initial (démo)')
          AND reference NOT LIKE 'AVC-%'
      `);
      for (const row of entreesAchat.rows) {
        assert.match(row.reference, /^BR-2025-\d{6}$/, 'entrée d’achat → bon de réception');
      }

      // Chèques : 1 encaissé (juin, CHQ-2025-001), 1 en attente (oct., CHQ-2025-002).
      const chequesByStatut = Object.fromEntries(seed.cheques.map((c) => [c.statut, c]));
      assert.equal(Number(chequesByStatut.encaisse.nombre), 1, '1 chèque encaissé');
      assert.equal(Number(chequesByStatut.en_attente.nombre), 1, '1 chèque en attente');
      const chequeEncaisse = await schemaDb.select().from(databaseSchema.paiements)
        .where(and(
          eq(databaseSchema.paiements.entrepriseId, demo1.entreprise.id),
          eq(databaseSchema.paiements.modePaiement, 'cheque'),
          eq(databaseSchema.paiements.statutCheque, 'encaisse'),
        ));
      assert.equal(chequeEncaisse.length, 1, 'un seul chèque encaissé en base');
      assert.ok(chequeEncaisse[0].dateEncaissementCheque, 'date d’encaissement renseignée');
      assert.equal(chequeEncaisse[0].reference, 'CHQ-2025-001');

      // Clôture 2025 + bilan d'ouverture 2026 équilibré.
      assert.equal(seed.cloture.exercice, 2025, 'clôture exercice 2025');
      assert.equal(seed.cloture.typeResultat, 'benefice', 'exercice 2025 bénéficiaire');
      assert.equal(seed.cloture.resultatNet, 84295.41, 'résultat net 2025 : 84 295,41');
      assert.ok(seed.cloture.ecritureCloture, 'écriture de clôture créée');
      assert.ok(seed.cloture.ecritureOuverture, 'écriture d’ouverture 2026 créée');
      const [clotureRow] = await schemaDb.select().from(databaseSchema.cloturesExercices)
        .where(eq(databaseSchema.cloturesExercices.entrepriseId, demo1.entreprise.id));
      assert.equal(clotureRow.exercice, 2025, 'ligne clotures_exercices 2025');
      assert.equal(clotureRow.statut, 'ferme', 'exercice fermé');
      // Bilan 2026 : actif = passif = 4 016 395,41 (inchangé : la paie
      // de janv. 2026 validée non payée crée des dettes 421/431/4471
      // compensées par la charge 641/645 au résultat).
      // Paie janv. 2026 (démo refaite, 12 déc. 2026) : 4 bulletins,
      // brut 856 854, net 727 766, CNSS+AMU 269 910, IRPP 6 971,
      // coût employeur 1 049 647 ; charge nette 641+645 = 1 019 647
      // (brut − avantages 30 000 + charges patronales 192 793).
      assert.equal(seed.paie.employes, 4, 'paie démo : 4 employés');
      assert.equal(seed.paie.statut, 'validee', 'paie démo janv. 2026 validée non payée');
      assert.equal(seed.paie.totaux.nombreBulletins, 4, 'paie démo : 4 bulletins');
      assert.equal(seed.paie.totaux.brut, 856854, 'paie démo : brut');
      assert.equal(seed.paie.totaux.netAPayer, 727766, 'paie démo : net à payer');
      assert.equal(seed.paie.totaux.aReverserCnssAmu, 269910, 'paie démo : CNSS+AMU');
      assert.equal(seed.paie.totaux.aReverserIrpp, 6971, 'paie démo : IRPP');
      assert.equal(seed.paie.totaux.coutEmployeur, 1049647, 'paie démo : coût employeur');
      assert.equal(seed.bilan2026.actif, 4016395.41, 'bilan 2026 actif');
      assert.equal(seed.bilan2026.passif, 4016395.41, 'bilan 2026 passif');
      assert.equal(seed.bilan2026.equilibre, true, 'bilan 2026 équilibré');
      assert.equal(seed.bilan2026.resultatNet, -1019647, 'résultat 2026 = charge de paie de janvier');

      // Soldes clients : jamais négatifs ; impayés de fin d'année visibles.
      const clientsSoldes = await schemaDb.select().from(databaseSchema.clients)
        .where(eq(databaseSchema.clients.entrepriseId, demo1.entreprise.id));
      for (const client of clientsSoldes) {
        assert.ok(Number(client.soldeDu) >= 0, `solde client ${client.nom} jamais négatif`);
      }
      const agriSud = clientsSoldes.find((c) => c.nom.includes('Agri-Sud'));
      assert.equal(Number(agriSud.soldeDu), 259600, 'Agri-Sud : solde de la facture A de sept. (50 %)');
      const plateaux = clientsSoldes.find((c) => c.nom.includes('Plateaux'));
      // Facture B de déc. impayée (177 000) − avoirs sur ses factures A :
      // juin Riz 2 sacs (59 000 TTC) et oct. Ciment 3 sacs (17 700 TTC).
      assert.equal(Number(plateaux.soldeDu), 100300, 'Plateaux : B déc. 177 000 − avoirs 59 000 − 17 700');
      const fournisseursSoldes = await schemaDb.select().from(databaseSchema.fournisseurs)
        .where(eq(databaseSchema.fournisseurs.entrepriseId, demo1.entreprise.id));
      const agroParts = fournisseursSoldes.find((f) => f.raisonSociale.includes('AgroParts'));
      assert.equal(Number(agroParts.soldeDu), 468814, 'AgroParts : facture de déc. impayée');

      const facturesDemo = await schemaDb.select().from(databaseSchema.factures)
        .where(eq(databaseSchema.factures.entrepriseId, demo1.entreprise.id));
      assert.equal(facturesDemo.length, 24, '24 factures client en base');
      const facturesAchatDemo = await schemaDb.select().from(databaseSchema.facturesAchat)
        .where(eq(databaseSchema.facturesAchat.entrepriseId, demo1.entreprise.id));
      assert.equal(facturesAchatDemo.length, 20, '20 factures fournisseur en base');
      const produitsDemo = await schemaDb.select().from(databaseSchema.produits)
        .where(eq(databaseSchema.produits.entrepriseId, demo1.entreprise.id));
      const riz = produitsDemo.find((p) => p.nom === 'Riz 50 kg');
      assert.equal(Number(riz.quantite), 76, 'stock Riz final : 40 +168 −132 +2 −2 = 76');
      const huile = produitsDemo.find((p) => p.nom === 'Huile 5 L');
      assert.equal(Number(huile.quantite), 74, 'stock Huile final : 60 +132 −120 +2 = 74');
      const ciment = produitsDemo.find((p) => p.nom === 'Ciment 50 kg');
      assert.equal(Number(ciment.quantite), 115, 'stock Ciment final : 100 +120 −108 +3 = 115');

      const banques = await schemaDb.select().from(databaseSchema.comptesBancaires)
        .where(eq(databaseSchema.comptesBancaires.entrepriseId, demo1.entreprise.id));
      const banque = banques.find((b) => b.type === 'banque');
      const caisse = banques.find((b) => b.type === 'caisse');
      assert.equal(Number(banque.soldeActuel), 687742, 'solde banque : 687 742');
      assert.equal(Number(caisse.soldeActuel), 484872, 'solde caisse : 484 872');

      // Bilan des écritures : toute écriture est équilibrée par construction.
      const balance = await schemaDb.execute(sql`
        SELECT COALESCE(SUM(le.debit), 0)::float AS debits,
               COALESCE(SUM(le.credit), 0)::float AS credits
        FROM lignes_ecriture le
        JOIN ecritures e ON le.ecriture_id = e.id
        WHERE e.entreprise_id = ${demo1.entreprise.id}
      `);
      const { debits, credits } = balance.rows[0];
      assert.ok(Math.abs(debits - credits) < 0.01, `écritures équilibrées : débits ${debits}, crédits ${credits}`);

      // TVA : 12 déclarations, toutes payées, total 237 906.
      const declarations = await schemaDb.select().from(databaseSchema.declarationsFiscales)
        .where(eq(databaseSchema.declarationsFiscales.entrepriseId, demo1.entreprise.id));
      assert.equal(declarations.length, 12, '12 déclarations TVA');
      assert.ok(declarations.every((d) => d.statut === 'payée'), 'toutes les déclarations sont payées');
      assert.equal(
        declarations.reduce((sum, d) => sum + Number(d.montant), 0),
        237906,
        'TVA totale déclarée et payée : 237 906',
      );

      // --- Purge dry-run : rien ne disparaît --------------------------------
      const summary = await purgeExpiredTrials({ executor: schemaDb, dryRun: true });
      assert.equal(summary.dryRun, true, 'dry-run forcé par trial_purge_enabled=false');
      assert.equal(summary.trials.deleted, 0);
      assert.equal(summary.demos.deleted, 0);
      const stillThere = await schemaDb.select({ id: databaseSchema.entreprises.id })
        .from(databaseSchema.entreprises)
        .where(eq(databaseSchema.entreprises.isDemo, true));
      assert.equal(stillThere.length, 2, 'les 2 démos survivent au dry-run');

      // --- Candidats : la démo n'est jamais candidate à la purge essai -------
      const candidates = await listTrialCandidates(schemaDb);
      assert.equal(candidates.filter((c) => c.isDemo).length, 2, '2 démos listées');
      const { trials } = await listPurgeCandidates(schemaDb);
      assert.equal(trials.filter((c) => c.eligible).length, 0, 'aucune démo éligible à la purge essai');

      // --- Suppression réelle d'une démo (procédure ordonnée) ---------------
      const deleted = await deleteEnterpriseData(demo1.entreprise.id, {
        motif: 'demo_expiree', supprimePar: 'test:demo-lifecycle',
      });
      assert.equal(deleted.deleted, true);
      const gone = await schemaDb.select().from(databaseSchema.entreprises)
        .where(eq(databaseSchema.entreprises.id, demo1.entreprise.id));
      assert.equal(gone.length, 0, 'entreprise démo supprimée');
      const journal = await schemaDb.select().from(databaseSchema.suppressionsEntreprises)
        .where(eq(databaseSchema.suppressionsEntreprises.entrepriseId, demo1.entreprise.id));
      assert.equal(journal.length, 1, 'suppression journalisée');
      assert.equal(journal[0].motif, 'demo_expiree');
      const facturesRestantes = await schemaDb.select().from(databaseSchema.factures)
        .where(eq(databaseSchema.factures.entrepriseId, demo1.entreprise.id));
      assert.equal(facturesRestantes.length, 0, 'aucune donnée orpheline');

      // La 2e démo survit (suppression ciblée, pas de suppression en masse).
      const demo2StillThere = await schemaDb.select().from(databaseSchema.entreprises)
        .where(eq(databaseSchema.entreprises.id, demo2.entreprise.id));
      assert.equal(demo2StillThere.length, 1);
    });
  } finally {
    if (schemaPool) await schemaPool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('seedDemoEnterprise échoue proprement sur une entreprise sans plan SYSCOHADA', {
  skip: !DB_ENABLED,
  timeout: 120000,
}, async () => {
  // Le seed exige les comptes automatiques : sans plan comptable, il doit
  // échouer (et la transaction annule tout) plutôt que de créer une démo
  // à moitié remplie.
  const schema = `demo_test_${randomUUID().replaceAll('-', '')}`;
  const adminConnectionString = process.env.DATABASE_URL;
  const admin = new pg.Pool({ connectionString: adminConnectionString });
  let schemaPool;
  try {
    const ddl = execFileSync(process.execPath, [
      'backend/node_modules/drizzle-kit/bin.cjs', 'export',
      '--dialect=postgresql', '--schema=./backend/src/schema.js',
    ], { encoding: 'utf8' }).replaceAll('"public".', `"${schema}".`);
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(ddl);
    } finally { client.release(); }

    const schemaUrl = new URL(adminConnectionString);
    // Le pooler Neon refuse le paramètre de démarrage `options` (search_path) :
    // le pool du schéma jetable utilise la connexion directe.
    schemaUrl.hostname = schemaUrl.hostname.replace('-pooler', '');
    schemaUrl.searchParams.set('options', `-c search_path=${schema}`);
    schemaPool = new pg.Pool({ connectionString: schemaUrl.toString() });
    const schemaDb = drizzle({ client: schemaPool, schema: databaseSchema });

    await runtimeContext.run({ db: schemaDb, pool: schemaPool }, async () => {
      const [entreprise] = await schemaDb.insert(databaseSchema.entreprises).values({
        nom: 'Entreprise sans plan (test)', email: 'test-sans-plan@demo.invalid',
        pays: 'Togo', devise: 'XOF', tauxTva: '18.00', systemeComptable: 'SYSCOHADA',
        isDemo: true,
      }).returning();
      await assert.rejects(
        () => seedDemoEnterprise(entreprise.id, 1),
        /Compte SYSCOHADA .* introuvable/,
        'le seed refuse une entreprise sans plan SYSCOHADA',
      );
      const comptes = await schemaDb.select().from(databaseSchema.comptesAutomatiques)
        .where(eq(databaseSchema.comptesAutomatiques.entrepriseId, entreprise.id));
      assert.equal(comptes.length, 0, 'transaction annulée : aucun compte automatique');
    });
  } finally {
    if (schemaPool) await schemaPool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});

test('démo fixe : ouverture toujours identique, reset restaure le seed complet, exclusion de la purge', {
  skip: !DB_ENABLED,
  timeout: 600000,
}, async () => {
  const schema = `demo_test_${randomUUID().replaceAll('-', '')}`;
  const adminConnectionString = process.env.DATABASE_URL;
  const admin = new pg.Pool({ connectionString: adminConnectionString });
  let schemaPool;
  try {
    const ddl = execFileSync(process.execPath, [
      'backend/node_modules/drizzle-kit/bin.cjs', 'export',
      '--dialect=postgresql', '--schema=./backend/src/schema.js',
    ], { encoding: 'utf8' }).replaceAll('"public".', `"${schema}".`);
    const client = await admin.connect();
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      await client.query(ddl);
    } finally { client.release(); }

    const schemaUrl = new URL(adminConnectionString);
    schemaUrl.hostname = schemaUrl.hostname.replace('-pooler', '');
    schemaUrl.searchParams.set('options', `-c search_path=${schema}`);
    schemaPool = new pg.Pool({ connectionString: schemaUrl.toString() });
    const schemaDb = drizzle({ client: schemaPool, schema: databaseSchema });

    await runtimeContext.run({ db: schemaDb, pool: schemaPool }, async () => {
      await schemaDb.insert(databaseSchema.plansAbonnement).values({
        nom: 'Essai Gratuit', prix: '0.00', devise: 'XOF', periode: 'mensuel',
        limiteUtilisateurs: 1, limiteEntreprises: 1, stockageGb: 1,
        descriptionFeatures: 'Essai gratuit 30 jours', actif: true,
      });
      await schemaDb.insert(databaseSchema.parametresPlateforme).values([
        { cle: 'trial_deletion_delay_days', valeur: '30' },
        { cle: 'demo_retention_days', valeur: '7' },
        { cle: 'trial_purge_enabled', valeur: 'false' },
      ]);
      await schemaDb.insert(databaseSchema.entreprises).values({
        nom: 'Gardien id 1 (test)', email: 'gardien@test.invalid',
        pays: 'Togo', devise: 'XOF', tauxTva: '18.00', systemeComptable: 'SYSCOHADA',
      });

      // La démo créée ici joue le rôle de la démo fixe (ids via env,
      // lus paresseusement par getFixedDemoEntrepriseId/UserId).
      const demo = await createDemoEnterprise({
        ipAddress: '203.0.113.10', userAgent: 'test-demo-fixe',
      });
      const fixedId = demo.entreprise.id;
      const fixedUserId = demo.user.id;
      process.env.FIXED_DEMO_ENTREPRISE_ID = String(fixedId);
      process.env.FIXED_DEMO_USER_ID = String(fixedUserId);
      try {
        assert.equal(demo.seed.facturesClient, 24, 'seed : 24 factures de vente');
        assert.equal(demo.seed.facturesFournisseur, 20, 'seed : 20 factures d’achat');
        assert.equal(
          demo.seed.mouvements.reduce((s, r) => s + r.nombre, 0), 82,
          'seed : 82 mouvements de stock',
        );
        assert.equal(demo.seed.completude.categoriesStock, 2, 'seed : 2 catégories de stock');
        assert.equal(demo.seed.completude.produitPrix, 3, 'seed : 3 lignes de table de prix');
        assert.equal(demo.seed.completude.alertes, 1, 'seed : 1 alerte de stock (Riz, secondaire)');
        assert.equal(demo.seed.completude.ecrituresRecurrentes, 2, 'seed : 2 écritures récurrentes');
        assert.equal(demo.seed.completude.projets, 1, 'seed : 1 projet associatif');
        assert.equal(demo.seed.completude.clesApi, 1, 'seed : 1 clé API');
        assert.equal(demo.seed.completude.webhooks, 1, 'seed : 1 webhook');
        assert.equal(demo.seed.completude.tauxChange, 2, 'seed : 2 taux de change');
        assert.equal(demo.seed.completude.utilisateurs, 2, 'seed : 2 utilisateurs');
        assert.ok(demo.seed.completude.auditLogs >= 7, 'seed : au moins 7 lignes d’audit');
        assert.ok(demo.seed.cloture.ecritureCloture, 'seed : exercice 2025 fermé');

        // Ouverture : deux appels successifs donnent la MÊME démo.
        const ouverture1 = await getFixedDemo();
        const ouverture2 = await getFixedDemo();
        assert.equal(ouverture1.entreprise.id, fixedId);
        assert.equal(ouverture2.entreprise.id, fixedId);
        assert.equal(ouverture1.user.id, fixedUserId);
        assert.equal(ouverture2.user.id, fixedUserId);

        // Abonnement et fiche SaaS avant reset (doivent survivre).
        const [abonnementAvant] = await schemaDb.select().from(databaseSchema.abonnements)
          .where(eq(databaseSchema.abonnements.entrepriseId, fixedId));
        assert.ok(abonnementAvant, 'abonnement démo présent avant reset');

        // Modification volontaire : un client ajouté + une facture supprimée.
        await schemaDb.insert(databaseSchema.clients).values({
          entrepriseId: fixedId, nom: 'Client visiteur (test)', telephone: '+228 90 00 00 00',
        });
        await schemaDb.execute(sql`
          DELETE FROM factures WHERE entreprise_id = ${fixedId}
          AND id = (SELECT id FROM factures WHERE entreprise_id = ${fixedId} ORDER BY id LIMIT 1)
        `);

        // Reset : restaure EXACTEMENT le seed (mêmes identifiants).
        const reset1 = await resetFixedDemo();
        assert.equal(reset1.entreprise.id, fixedId, 'reset : même entreprise');
        assert.equal(reset1.user.id, fixedUserId, 'reset : même utilisateur');
        assert.equal(reset1.seed.facturesClient, 24, 'reset : 24 ventes restaurées');
        assert.equal(reset1.seed.facturesFournisseur, 20, 'reset : 20 achats restaurés');
        assert.equal(
          reset1.seed.mouvements.reduce((s, r) => s + r.nombre, 0), 82,
          'reset : 82 mouvements restaurés',
        );
        assert.equal(reset1.seed.completude.alertes, 1, 'reset : 1 alerte restaurée');
        const [abonnementApres] = await schemaDb.select().from(databaseSchema.abonnements)
          .where(eq(databaseSchema.abonnements.entrepriseId, fixedId));
        assert.equal(abonnementApres.id, abonnementAvant.id, 'reset : abonnement conservé');
        const clientsVisiteur = await schemaDb.select().from(databaseSchema.clients)
          .where(and(
            eq(databaseSchema.clients.entrepriseId, fixedId),
            eq(databaseSchema.clients.nom, 'Client visiteur (test)'),
          ));
        assert.equal(clientsVisiteur.length, 0, 'reset : le client ajouté par le visiteur a disparu');

        // Reset idempotent : un second reset donne les mêmes totaux.
        const reset2 = await resetFixedDemo();
        assert.equal(reset2.seed.facturesClient, 24);
        assert.equal(
          reset2.seed.mouvements.reduce((s, r) => s + r.nombre, 0), 82,
        );

        // Exclusion de la purge : la démo fixe VIEILLE n'est pas candidate,
        // une autre vieille démo l'est.
        const autreDemo = await createDemoEnterprise({
          ipAddress: '203.0.113.11', userAgent: 'test-demo-fixe-autre',
        });
        await schemaDb.execute(sql`
          UPDATE entreprises SET created_at = now() - make_interval(days => 10)
          WHERE id IN (${fixedId}, ${autreDemo.entreprise.id})
        `);
        const candidats = await listDemoCandidates(schemaDb, 7);
        assert.equal(
          candidats.filter((c) => c.id === fixedId).length, 0,
          'démo fixe vieille : exclue de la purge',
        );
        assert.equal(
          candidats.filter((c) => c.id === autreDemo.entreprise.id).length, 1,
          'autre vieille démo : candidate à la purge',
        );
      } finally {
        delete process.env.FIXED_DEMO_ENTREPRISE_ID;
        delete process.env.FIXED_DEMO_USER_ID;
      }
    });
  } finally {
    if (schemaPool) await schemaPool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
