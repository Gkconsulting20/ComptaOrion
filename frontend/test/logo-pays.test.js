// Logo + pays côté interface (Cap, 16 déc. 2026) : mêmes noms de pays
// que le backend, Togo par défaut, en-tête d'impression commun
// logo + nom, URL de logo dangereuses refusées. Tests purs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PAYS_OHADA, AUTRES_PAYS, PAYS_DEFAUT } from '../src/utils/pays.js';
import { entrepriseHeaderHtml, logoUrlSure } from '../src/utils/printHeader.js';

test('pays : les 17 OHADA/SYSCOHADA, Togo par défaut, autres conservés', () => {
  assert.deepEqual(PAYS_OHADA, [
    'Bénin', 'Burkina Faso', 'Cameroun', 'Centrafrique', 'Comores', 'Congo',
    "Côte d'Ivoire", 'Gabon', 'Guinée', 'Guinée-Bissau', 'Guinée équatoriale',
    'Mali', 'Niger', 'RD Congo', 'Sénégal', 'Tchad', 'Togo',
  ]);
  assert.equal(PAYS_DEFAUT, 'Togo');
  assert.ok(AUTRES_PAYS.includes('France'));
});

test('en-tête impression : logo + nom + coordonnées, échappés', () => {
  const html = entrepriseHeaderHtml({
    nom: 'ACME <b>SARL</b>', logoUrl: '/uploads/logos/entreprise-1-logo-x.png',
    adresse: 'Rue 1', ville: 'Lomé', pays: 'Togo', telephone: '+228 90 00 00 00',
  });
  assert.ok(html.includes('<img src="/uploads/logos/entreprise-1-logo-x.png"'));
  assert.ok(html.includes('ACME &lt;b&gt;SARL&lt;/b&gt;'));
  assert.ok(html.includes('Lomé, Togo'));
});

test('en-tête impression : sans logo ou logo masqué → nom seul', () => {
  assert.ok(!entrepriseHeaderHtml({ nom: 'ACME' }).includes('<img'));
  const masque = entrepriseHeaderHtml(
    { nom: 'ACME', logoUrl: '/uploads/logos/x.png' }, { afficherLogo: false });
  assert.ok(!masque.includes('<img'));
  assert.equal(entrepriseHeaderHtml(null), '');
});

test('logoUrlSure : schémas dangereux refusés, alias logo toléré', () => {
  assert.equal(logoUrlSure({ logoUrl: 'javascript:alert(1)' }), '');
  assert.equal(logoUrlSure({ logoUrl: 'data:text/html;base64,PHNjcmlwdD4=' }), '');
  assert.equal(logoUrlSure({ logo: '/logo-comptaorion.png' }), '/logo-comptaorion.png');
  assert.equal(logoUrlSure({ logoUrl: '/uploads/logos/x.jpg' }), '/uploads/logos/x.jpg');
});

test('inscription : pays par défaut Togo, champ logo optionnel présent', () => {
  const source = readFileSync(new URL('../src/pages/Inscription.jsx', import.meta.url), 'utf8');
  assert.ok(source.includes('pays: PAYS_DEFAUT'));
  assert.ok(source.includes('PAYS_OHADA.map'));
  assert.ok(source.includes('id="trial-logo"'));
  assert.ok(!source.includes('Congo-Brazzaville'));
});

test('paramètres : défaut Togo (plus Sénégal), logo modifiable/supprimable', () => {
  const source = readFileSync(new URL('../src/modules/ParametresModule.jsx', import.meta.url), 'utf8');
  assert.ok(source.includes("pays: initialData?.pays || 'Togo'"));
  assert.ok(source.includes("api.post('/upload/logo'"));
  assert.ok(source.includes("api.delete('/upload/logo')"));
});
