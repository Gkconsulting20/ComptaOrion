// Devise unique affichée en FCFA (16 déc. 2026, décision de Cap) :
// la paie affichait FCFA, les autres modules XOF. Un seul libellé
// partout dans l'interface et les documents — FCFA — sans changer les
// montants ni le code interne XOF (base, taux de change).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { libelleDevise } from '../src/utils/devise.js';

test('libelleDevise : XOF affiché FCFA, autres codes inchangés', () => {
  assert.equal(libelleDevise('XOF'), 'FCFA');
  assert.equal(libelleDevise('xof'), 'FCFA');
  assert.equal(libelleDevise(null), 'FCFA');
  assert.equal(libelleDevise('EUR'), 'EUR');
  assert.equal(libelleDevise('XAF'), 'XAF');
});

function fichiersSource(dir) {
  return readdirSync(dir).flatMap((nom) => {
    const chemin = join(dir, nom);
    if (statSync(chemin).isDirectory()) return fichiersSource(chemin);
    return /\.(js|jsx)$/.test(nom) ? [chemin] : [];
  });
}

test('aucun montant affiché en XOF dans le code source', () => {
  const racine = new URL('../../', import.meta.url).pathname;
  const fautifs = [];
  for (const dir of ['backend/src', 'frontend/src']) {
    for (const fichier of fichiersSource(join(racine, dir))) {
      const contenu = readFileSync(fichier, 'utf8');
      // Affichages interdits : « 1 000 XOF », « (XOF) ». Le code
      // interne 'XOF' (comparaisons, valeurs) reste autorisé, de même
      // que les commentaires qui l'expliquent.
      for (const ligne of contenu.split('\n')) {
        const code = ligne.replace(/\/\/.*$/, '');
        if (/ XOF|\(XOF\)/.test(code)) fautifs.push(`${fichier}: ${ligne.trim()}`);
      }
    }
  }
  assert.deepEqual(fautifs, []);
});
