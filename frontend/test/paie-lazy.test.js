// Module Paie (12 déc. 2026) : chargé à la demande uniquement —
// import dynamique dans App.jsx, aucun import statique lourd
// (jspdf/xlsx/recharts) dans le module, bulletins en HTML imprimable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const paie = readFileSync(new URL('../src/modules/PaieModule.jsx', import.meta.url), 'utf8');

test('paie : chunk lazy chargé au clic, pas dans le chargement initial', () => {
  assert.match(app, /loadNamed\(\(\) => import\('\.\/modules\/PaieModule'\), 'PaieModule'\)/);
  assert.doesNotMatch(app, /from '\.\/modules\/PaieModule'/);
  assert.match(app, /case 'paie': return <PaieModule \/>/);
});

test('paie : aucun import statique jspdf/xlsx/recharts dans le module', () => {
  assert.doesNotMatch(paie, /from '(jspdf|xlsx|recharts)/);
  assert.match(paie, /window\.print\(\)|win\.print\(\)/);
  assert.match(paie, /réservée au forfait Premium|forfait <strong>Premium/);
});
