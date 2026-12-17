import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseReleveBancaireCsv,
  parseDateReleve,
  parseMontantReleve,
  propositionsPourLigne,
  similariteLibelle,
  calculerSoldeRapproche,
} from '../src/services/rapprochementBancaire.js';

test('relevé CSV point-virgule, dates JJ/MM/AAAA, débit/crédit français', () => {
  const csv = [
    'Date;Libellé;Débit;Crédit',
    '02/01/2026;Virement client ACME;;150 000,00',
    '03/01/2026;Loyer bureau;75 000,50;',
    'ligne cassée;Sans date;;100',
    '04/01/2026;Frais bancaires;1 250;',
  ].join('\n');
  const releve = parseReleveBancaireCsv(Buffer.from(csv, 'utf8'));
  assert.equal(releve.lignes.length, 3);
  assert.equal(releve.lignes[0].montantSigne, 150000);
  assert.equal(releve.lignes[0].dateOperation, '2026-01-02');
  assert.equal(releve.lignes[1].montantSigne, -75000.5);
  assert.equal(releve.lignes[2].montantSigne, -1250);
  assert.equal(releve.erreurs.length, 1);
  assert.equal(releve.erreurs[0].ligne, 4);
  assert.equal(releve.dateDebut, '2026-01-02');
  assert.equal(releve.dateFin, '2026-01-04');
});

test('relevé CSV virgule, dates ISO, montant signé, suffixe FCFA', () => {
  const csv = [
    'Date,Description,Montant',
    '2026-02-01,"Encaissement, chèque 123","250000 FCFA"',
    '2026-02-02,Achat fournitures,-42 500,75'.replace(',-42 500,75', ',"-42 500,75"'),
  ].join('\n');
  const releve = parseReleveBancaireCsv(Buffer.from(csv, 'utf8'));
  assert.equal(releve.lignes.length, 2);
  assert.equal(releve.lignes[0].montantSigne, 250000);
  assert.equal(releve.lignes[1].montantSigne, -42500.75);
});

test('relevé tabulation sans en-tête, colonnes positionnelles', () => {
  const csv = '05/03/2026\tSalaire employé\t-180000\n06/03/2026\tVente comptant\t60000';
  const releve = parseReleveBancaireCsv(Buffer.from(csv, 'utf8'));
  assert.equal(releve.lignes.length, 2);
  assert.equal(releve.lignes[0].montantSigne, -180000);
  assert.equal(releve.lignes[1].libelle, 'Vente comptant');
});

test('dates et montants tolérants, dates impossibles rejetées', () => {
  assert.equal(parseDateReleve('31/02/2026'), null);
  assert.equal(parseDateReleve('2026-12-16 10:30'), '2026-12-16');
  assert.equal(parseDateReleve('16.12.26'), '2026-12-16');
  assert.equal(parseMontantReleve('(12 500,00)'), -12500);
  assert.equal(parseMontantReleve('12 500-'), -12500);
  assert.equal(parseMontantReleve(''), null);
});

test('relevé sans colonne date ni montant : erreur explicite', () => {
  assert.throws(
    () => parseReleveBancaireCsv(Buffer.from('Nom;Ville\nACME;Lomé')),
    /Colonne date introuvable/,
  );
  assert.throws(
    () => parseReleveBancaireCsv(Buffer.from('Date;Libellé\n02/01/2026;Test')),
    /Débit\/Crédit ou Montant introuvables/,
  );
});

const TRANSACTIONS = [
  { id: 1, type: 'encaissement', montant: '150000.00', dateTransaction: '2026-01-02', description: 'Virement ACME facture 12', tiersNom: 'ACME', rapproche: false },
  { id: 2, type: 'encaissement', montant: '150000.00', dateTransaction: '2026-01-09', description: 'Autre encaissement', tiersNom: 'Autre', rapproche: false },
  { id: 3, type: 'decaissement', montant: '150000.00', dateTransaction: '2026-01-02', description: 'Sortie même montant', rapproche: false },
  { id: 4, type: 'encaissement', montant: '150000.00', dateTransaction: '2026-01-02', description: 'Virement ACME déjà pointé', rapproche: true },
  { id: 5, type: 'encaissement', montant: '150000.00', dateTransaction: '2026-02-15', description: 'Virement ACME lointain', rapproche: false },
];

test('propositions : montant signé égal, date proche, score, pointées exclues', () => {
  const ligne = { dateOperation: '2026-01-03', libelle: 'Virement client ACME', montantSigne: 150000 };
  const propositions = propositionsPourLigne(ligne, TRANSACTIONS);
  assert.deepEqual(propositions.map((p) => p.transaction.id), [1, 2]);
  assert.ok(propositions[0].score > propositions[1].score);
  assert.ok(propositions[0].score >= 80 && propositions[0].score <= 100);
  assert.equal(propositions[0].ecartJours, 1);
});

test('similarité de libellé insensible aux accents et mots vides', () => {
  assert.ok(similariteLibelle('Règlement fournisseur Énergie', 'reglement energie') > 0.4);
  assert.equal(similariteLibelle('Loyer bureau', 'Salaire employé'), 0);
});

test('solde rapproché et écart', () => {
  const { soldeRapproche, ecart } = calculerSoldeRapproche({
    soldeInitial: '10000',
    transactionsPointees: [
      { type: 'encaissement', montant: '150000' },
      { type: 'decaissement', montant: '75000.50' },
    ],
    soldeReleve: 85000,
  });
  assert.equal(soldeRapproche, 84999.5);
  assert.equal(ecart, 0.5);
  assert.equal(calculerSoldeRapproche({ soldeInitial: 0, transactionsPointees: [] }).ecart, null);
});

test('routes et schéma : import, validation, dépointage, cloisonnement', () => {
  const routes = readFileSync(new URL('../src/routes/tresorerie.js', import.meta.url), 'utf8');
  const schema = readFileSync(new URL('../src/schema.js', import.meta.url), 'utf8');
  const migration = readFileSync(
    new URL('../migrations/20261216_rapprochement_bancaire_assiste.sql', import.meta.url), 'utf8',
  );
  for (const route of [
    "router.post('/rapprochements/imports'",
    "router.get('/rapprochements/imports'",
    "router.get('/rapprochements/imports/:id'",
    "/lignes/:ligneId/valider",
    "/lignes/:ligneId/depointer",
    "/lignes/:ligneId/ignorer",
  ]) assert.ok(routes.includes(route), route);
  assert.ok(schema.includes("pgTable('imports_releves_bancaires'"));
  assert.ok(schema.includes("pgTable('lignes_releve_bancaire'"));
  assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS "imports_releves_bancaires"'));
  assert.ok(migration.includes('CREATE TABLE IF NOT EXISTS "lignes_releve_bancaire"'));
  // Les routes imports sont déclarées avant /rapprochements/:id (sinon
  // « imports » serait lu comme un identifiant de rapprochement).
  assert.ok(routes.indexOf("'/rapprochements/imports'") < routes.indexOf("'/rapprochements/:id'"));
  // Anti-typo (constaté en direct le 16 déc. 2026 : 500 sur valider).
  assert.ok(!routes.includes('lignesReleveBancaires'));
  assert.ok(!routes.includes('importsRelevesBancaire.'));
});
