// Logo : téléversement + tableau de bord (Cap, 1er janv. 2027).
// Le logo valide de Cap était refusé : api.js JSON.stringify-ait le
// FormData ({} ) et l'écran posait un Content-Type multipart sans
// frontière. Le FormData doit partir tel quel, sans en-tête manuel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const api = readFileSync(new URL('../src/api.js', import.meta.url), 'utf8');
const parametres = readFileSync(new URL('../src/modules/ParametresModule.jsx', import.meta.url), 'utf8');
const dashboard = readFileSync(new URL('../src/Dashboard.jsx', import.meta.url), 'utf8');
const upload = readFileSync(new URL('../../backend/src/routes/upload.js', import.meta.url), 'utf8');

test('api : FormData envoyé tel quel, Content-Type manuel retiré', () => {
  assert.ok(api.includes('options.body instanceof FormData'));
  assert.ok(api.includes("delete config.headers['Content-Type']"));
});

test('paramètres : aucun en-tête multipart manuel sur le logo', () => {
  assert.ok(!parametres.includes("'Content-Type': 'multipart/form-data'"));
});

test('serveur : messages précis format / taille / échec serveur', () => {
  assert.ok(upload.includes('LIMIT_FILE_SIZE'));
  assert.ok(upload.includes('Logo trop volumineux'));
  assert.ok(upload.includes('Format refusé'));
  assert.ok(upload.includes('Échec serveur'));
  assert.ok(!upload.includes('Image invalide ou supérieure à 5 Mo'));
});

test('tableau de bord : nom seul, pas de logo sur l’interface (décision Cap)', () => {
  assert.ok(!dashboard.includes('logoEntreprise'));
  assert.ok(dashboard.includes('nomEntreprise'));
  assert.ok(dashboard.includes('Vue d’ensemble'));
});
