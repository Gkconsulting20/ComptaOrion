// Devise unique affichée en XOF (décision de Cap, corrigée le 18 déc.
// 2026 : le lot du 16 déc. avait mis « FCFA » partout, l'inverse de sa
// demande). Un seul libellé partout dans l'interface, les documents,
// le guide et les plans — XOF — sans changer les montants. Les anciens
// enregistrements portant « FCFA » sont affichés XOF ; « FCFA » ne doit
// subsister que dans les comparaisons de reconnaissance de ces anciens
// enregistrements et dans l'analyse des relevés bancaires importés.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { libelleDevise } from '../src/utils/devise.js';

test('libelleDevise : XOF affiché XOF, ancien FCFA affiché XOF, autres codes inchangés', () => {
  assert.equal(libelleDevise('XOF'), 'XOF');
  assert.equal(libelleDevise('xof'), 'XOF');
  assert.equal(libelleDevise('FCFA'), 'XOF');
  assert.equal(libelleDevise(null), 'XOF');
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

test('aucun montant affiché en FCFA dans le code source', () => {
  const racine = new URL('../../', import.meta.url).pathname;
  const fautifs = [];
  for (const dir of ['backend/src', 'frontend/src']) {
    for (const fichier of fichiersSource(join(racine, dir))) {
      const contenu = readFileSync(fichier, 'utf8');
      for (const ligne of contenu.split('\n')) {
        const code = ligne.replace(/\/\/.*$/, '');
        // Affichages interdits : « 1 000 FCFA », « (FCFA) », libellé
        // rendu 'FCFA'. Autorisés : la reconnaissance des anciens
        // enregistrements (=== 'FCFA', !== 'FCFA') et l'analyse des
        // relevés importés (regex FCFA|XOF).
        if (/ FCFA|\(FCFA\)/.test(code)) fautifs.push(`${fichier}: ${ligne.trim()}`);
        if (/'FCFA'/.test(code) && !/[!=]== 'FCFA'/.test(code) && !/FCFA\|XOF/.test(code)) {
          fautifs.push(`${fichier}: ${ligne.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(fautifs, []);
});

test('guide et manifest libellés en XOF, zéro FCFA', () => {
  const racine = new URL('../../', import.meta.url).pathname;
  const guide = readFileSync(join(racine, 'docs/Guide-demarrage-ComptaOrion.html'), 'utf8');
  const manifest = readFileSync(join(racine, 'frontend/public/manifest.webmanifest'), 'utf8');
  assert.doesNotMatch(guide, /FCFA/);
  assert.match(guide, /Tous les montants du logiciel et des documents sont libellés en XOF/);
  assert.doesNotMatch(manifest, /FCFA/);
});
