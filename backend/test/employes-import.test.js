// Import Employés / Paie (Cap, 1er janv. 2027).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EMPLOYES_IMPORT_COLUMNS, validerLigneEmploye } from '../src/services/employesImport.js';

test('35 colonnes du dossier complet, dans l’ordre du guide', () => {
  assert.equal(EMPLOYES_IMPORT_COLUMNS.length, 35);
  assert.equal(EMPLOYES_IMPORT_COLUMNS[0], 'matricule');
  assert.equal(EMPLOYES_IMPORT_COLUMNS[16], 'salaireBase');
  assert.equal(EMPLOYES_IMPORT_COLUMNS[34], 'employeurNumeroCnss');
});

test('dossier complet : état civil, congés, cumuls, employeur', () => {
  const { erreurs, employe, reprise } = validerLigneEmploye({
    matricule: 'E001', nom: 'TEST', prenom: 'Abla', numeroCnss: 'CNSS-1',
    dateNaissance: '12/04/1990', lieuNaissance: 'Lomé', nationalite: 'Togolaise',
    categorie: 'Cadre', dateEmbauche: '01/03/2021', salaireBase: '200000',
    indemnitesAutres: '5000', avantageVehicule: '30000', modePaiement: 'mobile money',
    congesSoldeJours: '12,5', dateArreteReprise: '31/12/2026',
    cumulsAnneeMois: '11', cumulsAnneeBrut: '2640000',
    cumulsAnneeNetImposable: '2200000', cumulsAnneeIrpp: '165000',
    cumulsAnneeNet: '2310000', employeurNumeroCnss: 'EMP-1',
  });
  assert.deepEqual(erreurs, []);
  assert.equal(employe.numeroCNPS, 'CNSS-1');
  assert.equal(employe.dateNaissance, '1990-04-12');
  assert.equal(employe.modePaiement, 'mobile_money');
  assert.equal(employe.repriseCumuls.months, 11);
  assert.equal(employe.repriseCumuls.irppWithheld, 165000);
  assert.equal(employe.repriseDate, '2026-12-31');
  assert.equal(reprise.congesSoldeJours, 12.5);
  assert.equal(reprise.employeurNumeroCnss, 'EMP-1');
});

test('reprise sans date d’arrêté ou sans embauche : erreur par ligne', () => {
  const a = validerLigneEmploye({ matricule: 'E1', nom: 'T', salaireBase: 1, cumulsAnneeBrut: '100' });
  assert.ok(a.erreurs.some((e) => e.champ === 'dateArreteReprise'));
  const b = validerLigneEmploye({ matricule: 'E1', nom: 'T', salaireBase: 1, congesSoldeJours: '5', dateArreteReprise: '31/12/2026' });
  assert.ok(b.erreurs.some((e) => e.champ === 'dateEmbauche'));
});

test('ligne complète de l’exercice : normalisée pour la paie', () => {
  const { erreurs, employe } = validerLigneEmploye({
    matricule: 'E001', nom: 'TEST', prenom: 'Abla', poste: 'Comptable',
    dateEmbauche: '01/03/2021', typeContrat: 'CDI', salaireBase: '200 000',
    indemniteTransport: '20000', avantageLogement: '20000',
    salaireMinimumCategorie: '160000', personnesACharge: '2',
    email: 'abla@example.com',
  });
  assert.deepEqual(erreurs, []);
  assert.equal(employe.dateEmbauche, '2021-03-01');
  assert.equal(employe.salaireBase, '200000.00');
  assert.equal(employe.indemnitesRegulieresTransport, '20000.00');
  assert.equal(employe.avantagesNatureLogement, '20000.00');
  assert.equal(employe.salaireMinimumCategorie, '160000.00');
  assert.equal(employe.personnesACharge, 2);
});

test('erreurs par ligne : requis, contrat, date, montants, email', () => {
  const { erreurs } = validerLigneEmploye({
    matricule: '', nom: '', salaireBase: '-5', typeContrat: 'XYZ',
    dateEmbauche: '32/13/2021', personnesACharge: '99', email: 'pas-un-email',
  });
  const champs = erreurs.map((e) => e.champ);
  for (const champ of ['matricule', 'nom', 'salaireBase', 'typeContrat', 'dateEmbauche', 'personnesACharge', 'email']) {
    assert.ok(champs.includes(champ), champ);
  }
});

test('défauts : CDI, indemnités à zéro, prénom vide accepté', () => {
  const { erreurs, employe } = validerLigneEmploye({
    matricule: 'E002', nom: 'TEST', salaireBase: 80000,
  });
  assert.deepEqual(erreurs, []);
  assert.equal(employe.typeContrat, 'CDI');
  assert.equal(employe.indemnitesRegulieresTransport, '0.00');
  assert.equal(employe.prenom, '');
});
