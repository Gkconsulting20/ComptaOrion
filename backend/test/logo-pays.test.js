// Logo + pays (Cap, 16 déc. 2026) : les 17 pays OHADA/SYSCOHADA
// sélectionnables partout, Togo par défaut, aucun autre pays bloqué ;
// logo d'inscription validé par signature réelle (PNG/JPEG, 2 Mo max)
// et jamais bloquant (null = ignoré). Tests purs, aucune base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PAYS_OHADA, PAYS_SUPPORTES, PAYS_DEFAUT, normaliserPays } from '../src/utils/pays.js';
import { decoderLogoDataUrl, LOGO_INSCRIPTION_MAX_OCTETS } from '../src/utils/logoInscription.js';
// db.js exige DATABASE_URL à l'import (factureShare) : URL factice,
// aucune connexion n'est ouverte sans requête.
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';
const { renderFactureHtml } = await import('../src/services/factureShare.js');

const OHADA_ATTENDUS = [
  'Bénin', 'Burkina Faso', 'Cameroun', 'Centrafrique', 'Comores', 'Congo',
  "Côte d'Ivoire", 'Gabon', 'Guinée', 'Guinée-Bissau', 'Guinée équatoriale',
  'Mali', 'Niger', 'RD Congo', 'Sénégal', 'Tchad', 'Togo',
];

test('pays : les 17 OHADA/SYSCOHADA, Togo par défaut', () => {
  assert.deepEqual(PAYS_OHADA.map((p) => p.nom), OHADA_ATTENDUS);
  assert.equal(PAYS_DEFAUT, 'Togo');
  for (const nom of OHADA_ATTENDUS) {
    assert.ok(PAYS_SUPPORTES.some((p) => p.nom === nom), `${nom} dans la liste supportée`);
  }
});

test('pays : normalisation (défaut, anciens libellés, casse, libre conservé)', () => {
  assert.equal(normaliserPays(undefined), 'Togo');
  assert.equal(normaliserPays(''), 'Togo');
  assert.equal(normaliserPays('  '), 'Togo');
  assert.equal(normaliserPays('Congo-Brazzaville'), 'Congo');
  assert.equal(normaliserPays('Congo-Kinshasa'), 'RD Congo');
  assert.equal(normaliserPays('comores'), 'Comores');
  assert.equal(normaliserPays('France'), 'France');
  assert.equal(normaliserPays('Madagascar'), 'Madagascar'); // libre, jamais bloqué
});

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const JPEG_MIN = `data:image/jpeg;base64,${Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0]).toString('base64')}`;

test('logo inscription : PNG et JPEG réels acceptés', () => {
  const png = decoderLogoDataUrl(PNG_1PX);
  assert.equal(png.extension, 'png');
  assert.equal(png.contentType, 'image/png');
  const jpg = decoderLogoDataUrl(JPEG_MIN);
  assert.equal(jpg.extension, 'jpg');
  assert.equal(jpg.contentType, 'image/jpeg');
});

test('logo inscription : invalide ou trop gros → null (jamais bloquant)', () => {
  assert.equal(decoderLogoDataUrl(undefined), null);
  assert.equal(decoderLogoDataUrl(''), null);
  assert.equal(decoderLogoDataUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null);
  // Type déclaré mensonger : contenu texte annoncé PNG.
  assert.equal(decoderLogoDataUrl(`data:image/png;base64,${Buffer.from('pas une image').toString('base64')}`), null);
  // JPEG annoncé PNG.
  assert.equal(decoderLogoDataUrl(JPEG_MIN.replace('image/jpeg', 'image/png')), null);
  const tropGros = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.alloc(LOGO_INSCRIPTION_MAX_OCTETS),
  ]);
  assert.equal(decoderLogoDataUrl(`data:image/png;base64,${tropGros.toString('base64')}`), null);
});

test('facture PDF : logo affiché, réglage factureAfficherLogo respecté', () => {
  const base = {
    facture: { numeroFacture: 'F-1', totalHT: 100, totalTVA: 18, totalTTC: 118, montantPaye: 0 },
    items: [], client: { nom: 'Client' },
  };
  const avec = renderFactureHtml({ ...base, entreprise: { nom: 'ACME', logoUrl: '/uploads/logos/x.png', factureAfficherLogo: true } });
  assert.ok(avec.includes('<img src="/uploads/logos/x.png"'));
  const sans = renderFactureHtml({ ...base, entreprise: { nom: 'ACME', logoUrl: '/uploads/logos/x.png', factureAfficherLogo: false } });
  assert.ok(!sans.includes('<img'));
  const aucun = renderFactureHtml({ ...base, entreprise: { nom: 'ACME' } });
  assert.ok(!aucun.includes('<img'));
});

test('rapports comptables : plus aucun entreprise.logo (champ inexistant)', () => {
  const source = readFileSync(new URL('../src/routes/comptabilite.js', import.meta.url), 'utf8');
  assert.ok(!/entreprise\?\.logo[,}]/.test(source), 'entreprise?.logo doit avoir disparu');
  assert.ok(source.includes('logoUrl: entreprise?.logoUrl'));
  assert.equal((source.match(/entreprise: entrepriseRapportHeader\(entreprise\)/g) || []).length, 6);
});
