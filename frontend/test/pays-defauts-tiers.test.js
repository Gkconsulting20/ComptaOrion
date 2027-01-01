// Pays par défaut des formulaires tiers (Cap, 1er janv. 2027) : le
// formulaire Nouveau Client affichait Dakar/Sénégal/+221 pour Négoce Plus
// SARL (Togo, Lomé). Pays/ville = entreprise, liste déroulante, indicatif
// du pays choisi.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { defautsTiers, exempleTelephone, indicatifTelephone, optionsPays } from '../src/utils/pays.js';

test('defautsTiers : pays et ville de l’entreprise, Togo à défaut', () => {
  assert.deepEqual(defautsTiers({ pays: 'Togo', ville: 'Lomé' }),
    { pays: 'Togo', ville: 'Lomé', exempleTelephone: '+228 XX XX XX XX' });
  assert.equal(defautsTiers({ pays: 'Bénin', ville: 'Cotonou' }).pays, 'Bénin');
  assert.equal(defautsTiers(null).pays, 'Togo');
  assert.equal(defautsTiers({}).ville, '');
  assert.equal(defautsTiers({ pays: '  ', ville: '  ' }).pays, 'Togo');
});

test('indicatif selon le pays choisi', () => {
  assert.equal(indicatifTelephone('Togo'), '+228');
  assert.equal(indicatifTelephone('Sénégal'), '+221');
  assert.equal(exempleTelephone('Bénin'), '+229 XX XX XX XX');
  assert.equal(exempleTelephone('Pays inconnu'), '+228 XX XX XX XX');
});

test('optionsPays : 17 OHADA + autres, pays libre conservé', () => {
  const options = optionsPays('Togo');
  assert.ok(options.length >= 32);
  assert.ok(options.some((o) => o.value === 'Togo'));
  assert.ok(options.some((o) => o.value === 'Sénégal'));
  assert.ok(optionsPays('Mon Pays').some((o) => o.value === 'Mon Pays'));
});

test('clients/fournisseurs : plus aucun défaut Dakar/Sénégal/Côte d’Ivoire, pays en liste déroulante', () => {
  const clients = readFileSync(new URL('../src/modules/ClientsModule.jsx', import.meta.url), 'utf8');
  const fournisseurs = readFileSync(new URL('../src/modules/GestionFournisseurs.jsx', import.meta.url), 'utf8');
  for (const source of [clients, fournisseurs]) {
    assert.ok(!source.includes('Dakar'));
    assert.ok(!source.includes("pays: 'Sénégal'"));
    assert.ok(!source.includes("pays: 'Côte"));
    assert.ok(!source.includes('+221'));
    assert.ok(!source.includes('+225'));
    assert.ok(source.includes('optionsPays('));
    assert.ok(source.includes('defautsTiers('));
  }
  assert.ok(clients.includes('type="select"'));
  assert.ok(fournisseurs.includes('type="select"'));
});
