import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Taux de TVA par pays vérifiés le 1er janvier 2027 (test de Cap) :
// Ghana corrigé, pays sans taux unique en null avec note, 17 pays OHADA.
test('taux TVA par pays : valeurs vérifiées et pays OHADA complets', async () => {
  const routes = await readFile(new URL('../src/routes/parametres.js', import.meta.url), 'utf8');
  const frontend = await readFile(new URL('../../frontend/src/modules/ParametresModule.jsx', import.meta.url), 'utf8');

  // Togo et UEMOA
  assert.match(routes, /'Togo': \{ taux: 18/);
  assert.match(routes, /'Niger': \{ taux: 19/);
  assert.match(routes, /'Guinée-Bissau': \{ taux: 19/);
  // Centimes additionnels expliqués
  assert.match(routes, /'Cameroun': \{ taux: 19\.25[^}]*centimes additionnels/);
  assert.match(routes, /'Congo': \{ taux: 18\.9[^}]*centimes additionnels/);
  // OHADA manquants ajoutés
  for (const pays of ['Centrafrique', 'Comores', 'Guinée', 'Guinée équatoriale', 'RD Congo', 'Tchad']) {
    assert.match(routes, new RegExp(`'${pays}': \\{ taux:`), pays);
  }
  // Ghana : 15 + 2,5 + 2,5 = 20 depuis le 1er janvier 2026 (pas 12,5)
  assert.match(routes, /'Ghana': \{ taux: 20/);
  assert.doesNotMatch(routes, /'Ghana': 12\.5/);
  // Pas de taux unique : null + note, jamais un chiffre inventé
  assert.match(routes, /'États-Unis': \{ taux: null[^}]*Pas de TVA fédérale/);
  assert.match(routes, /'Brésil': \{ taux: null[^}]*Pas de taux unique/);
  assert.doesNotMatch(routes, /'Brésil': 17/);
  assert.doesNotMatch(routes, /'États-Unis': 0/);
  // Canada : TPS fédérale seulement, note provinciale
  assert.match(routes, /'Canada': \{ taux: 5[^}]*TPS fédérale/);

  // Écran : liste déroulante, pays de l'entreprise présélectionné,
  // plus de grille de cartes.
  assert.match(frontend, /id="pays-tva"/);
  assert.match(frontend, /paysEntreprise && data\.tauxTva/);
  assert.match(frontend, /Pas de taux unique/);
  assert.doesNotMatch(frontend, /Object\.entries\(data\.tauxTva\)\.map/);
});

test('logo visible, NIF et exercice modifiable (test Cap 1er janv. 2027)', async () => {
  const parametres = await readFile(new URL('../../frontend/src/modules/ParametresModule.jsx', import.meta.url), 'utf8');
  const inscription = await readFile(new URL('../../frontend/src/pages/Inscription.jsx', import.meta.url), 'utf8');
  const backend = await readFile(new URL('../src/routes/public-inscription.js', import.meta.url), 'utf8');
  // Logo dans Informations Entreprise, pas seulement derrière Modifier
  assert.match(parametres, /id="logo-entreprise-info"/);
  assert.match(parametres, /Téléverser le logo \(PNG ou JPEG\)/);
  // SIRET remplacé par NIF à l'écran
  assert.doesNotMatch(parametres, /label="SIRET"/);
  assert.match(parametres, /NIF \(numéro d’identification fiscale\)/);
  // Exercice choisi à l'inscription, validé côté serveur
  assert.match(inscription, /id="trial-exercice"/);
  assert.match(backend, /exerciceComptable/);
  assert.match(backend, /Exercice comptable invalide/);
});
