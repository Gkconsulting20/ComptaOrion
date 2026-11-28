// Régression (28 nov. 2026) : toute table tenant (colonne entreprise_id)
// doit être couverte par l'ordre de suppression, sinon
// assertDeleteCoverage() bloque TOUTE suppression d'entreprise (quit/reset
// démo, purge). La table liens_factures, ajoutée pour les liens de partage,
// avait été oubliée — les quits de démo échouaient silencieusement (200
// avec journalisation de l'erreur seulement). Ce test pur (sans base)
// échoue dès qu'une table tenant n'est plus couverte.
import test from 'node:test';
import assert from 'node:assert/strict';

// db.js exige DATABASE_URL à l'import : une valeur factice suffit, les
// tests purs (aucune connexion n'est ouverte sans requête).
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';

const { assertDeleteCoverage } = await import('../src/services/trialLifecycle.js');
const { MULTI_TENANT_TABLES } = await import('../src/utils/rlsPolicies.js');

test('suppression : toutes les tables tenant sont couvertes par DELETE_STEPS', () => {
  assert.doesNotThrow(() => assertDeleteCoverage());
  assert.ok(MULTI_TENANT_TABLES.includes('liens_factures'), 'liens_factures est une table tenant');
  assert.ok(MULTI_TENANT_TABLES.includes('entreprises') === false, 'entreprises elle-même n’est pas tenant');
});
