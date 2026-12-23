import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const wizard=readFileSync(new URL('../src/components/ImportWizard.jsx',import.meta.url),'utf8');
test('assistant migration Sage complet et tout ou rien',()=>{
  for(const expected of [/Journal \/ écritures/,/Balance d’ouverture/,/Stock initial/,/Factures ouvertes/,/Migration Sage/,/tout ou rien/,/Date de bascule/,/Créer les comptes absents/])assert.match(wizard,expected);
});
