import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('avoir fournisseur : libellé « Avoir » et motif en liste déroulante', async () => {
  const [suppliers, clients, field, guide, offer] = await Promise.all([
    read('../src/modules/GestionFournisseurs.jsx'),
    read('../src/modules/ClientsModule.jsx'),
    read('../src/components/AvoirMotifField.jsx'),
    read('../../docs/Guide-demarrage-ComptaOrion.html'),
    read('../src/pages/CommercialOffers.jsx'),
  ]);
  for (const source of [suppliers, clients, guide, offer]) {
    assert.doesNotMatch(source, /avoir qualité|avoirs qualité|motif de qualité/i);
  }
  assert.match(suppliers, /^\s+Avoir\s*$/m);
  assert.match(suppliers, /Créer un avoir fournisseur/);
  assert.match(suppliers, /avoir-sans-retour/);
  for (const motif of ['Retour marchandise', 'Erreur de prix', 'Erreur de quantité', 'Remise', 'Annulation', 'Autre']) {
    assert.match(field, new RegExp(motif));
  }
  assert.match(field, /<select/);
  assert.match(field, /Précision \(facultative\)/);
  assert.match(clients, /AvoirMotifField/);
  assert.match(guide, /motif au choix \(retour marchandise, erreur de prix, erreur de quantité, remise, annulation ou autre\)/);
});

test('factures importées : le nom du tiers s’affiche (raisonSociale fournisseur, nom client)', async () => {
  const [suppliers, achats, factures, importer] = await Promise.all([
    read('../src/modules/GestionFournisseurs.jsx'),
    read('../../backend/src/routes/achats.js'),
    read('../../backend/src/routes/factures.js'),
    read('../../backend/src/routes/import.js'),
  ]);
  // Le fournisseur importé stocke son nom en raisonSociale, pas en nom :
  // la colonne lisait value.nom et affichait « — » (OUV-F1-2026, Cap).
  assert.match(suppliers, /render: value => value\?\.raisonSociale \|\| value\?\.nom \|\| '—'/);
  assert.match(importer, /raisonSociale: n\.tiersNom/);
  assert.match(importer, /fournisseurId: tiersId/);
  assert.match(importer, /nom: n\.tiersNom/);
  assert.match(importer, /clientId: tiersId/);
  // Jointures tiers cloisonnées à l’entreprise, listes et détails.
  assert.match(achats, /leftJoin\(fournisseurs, and\(eq\(facturesAchat\.fournisseurId, fournisseurs\.id\), eq\(fournisseurs\.entrepriseId, req\.entrepriseId\)\)\)/);
  assert.match(factures, /nom: clients\.nom/);
  assert.match(factures, /leftJoin\(clients, and\(eq\(factures\.clientId, clients\.id\), eq\(clients\.entrepriseId, req\.entrepriseId\)\)\)/);
});

test('avoir sans retour : contre-passation équilibrée, TVA et stock de valeur', async () => {
  const [route, service] = await Promise.all([
    read('../../backend/src/routes/achats.js'),
    read('../../backend/src/services/comptabiliteService.js'),
  ]);
  assert.doesNotMatch(route + service, /avoir qualité/i);
  assert.match(route, /nature: 'ajustement'/);
  assert.match(route, /calculateCreditNoteVat\(totalHT, invoice\.totalHT, invoice\.totalTVA\)/);
  assert.match(route, /reductionStock: Number\(reductionStock\.toFixed\(2\)\)/);
  assert.match(route, /reductionCoutVendu: Number\(\(creditHT - reductionStock\)\.toFixed\(2\)\)/);
  // D 401 TTC / C 31 valeur stock restante / C 609 reste / C 445 TVA.
  assert.match(service, /createEcritureAvoirFournisseurSansRetour/);
  assert.match(service, /supplier\.id, debit: totalTTC/);
  assert.match(service, /stock\.id,\s+debit: 0,\s+credit: reductionStock/);
  assert.match(service, /purchaseAdjustment\.id,\s+debit: 0,\s+credit: reductionCoutVendu/);
  assert.match(service, /vatDeductible\.id,\s+debit: 0,\s+credit: totalTVA/);
});
