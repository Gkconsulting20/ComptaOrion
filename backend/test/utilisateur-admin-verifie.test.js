// Utilisateur créé par l'admin bloqué à la connexion (16 déc. 2026).
//
// Constat de Cap : un utilisateur créé par l'administrateur de
// l'entreprise ne pouvait pas se connecter — la connexion exigeait la
// vérification du courriel par code, mais aucun code n'était envoyé à
// la création. Choix retenu (le plus sûr et le plus simple) :
// l'adresse d'un compte créé par l'admin est marquée vérifiée par
// l'admin (emailVerifiedAt posé à la création), qui transmet le mot
// de passe initial par un canal privé. La vérification par code
// reste exigée pour l'inscription publique. Même logique pour le
// comptable externe qui accepte son invitation depuis le lien envoyé
// à son adresse. Un changement d'adresse par l'admin repasse le
// compte en non vérifié (code renvoyable depuis la connexion), et
// l'enregistrement d'un compte ancien bloqué (adresse inchangée) le
// débloque.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';
const { isEmailVerificationRequired } = await import('../src/services/emailVerification.js');

const userManagement = readFileSync(new URL('../src/routes/user-management.js', import.meta.url), 'utf8');
const accountantInvitations = readFileSync(new URL('../src/routes/accountant-invitations.js', import.meta.url), 'utf8');

test('création par l’admin : emailVerifiedAt posé, connexion immédiate', () => {
  const insert = userManagement.slice(userManagement.indexOf('tx.insert(users)'));
  assert.match(insert, /emailVerifiedAt: new Date\(\)/);
  // Un tel compte n'est plus bloqué par la vérification courriel.
  assert.equal(
    isEmailVerificationRequired({ entrepriseId: 7, emailVerifiedAt: new Date() }),
    false,
  );
  // Sans la marque, il le resterait (le bug d'origine).
  assert.equal(
    isEmailVerificationRequired({ entrepriseId: 7, emailVerifiedAt: null }),
    true,
  );
});

test('changement d’adresse par l’admin : nouvelle vérification exigée', () => {
  assert.match(userManagement, /patch\.emailVerifiedAt = null/);
});

test('compte ancien bloqué : l’enregistrement par l’admin le débloque', () => {
  assert.match(
    userManagement,
    /if \(!current\.emailVerifiedAt && patch\.emailVerifiedAt === undefined\) \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*patch\.emailVerifiedAt = new Date\(\);/,
  );
});

test('comptable externe : l’acceptation de l’invitation vérifie l’adresse', () => {
  const occurrences = accountantInvitations.match(/emailVerifiedAt: new Date\(\)/g) || [];
  assert.equal(occurrences.length, 2); // création + réactivation
});
