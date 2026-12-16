// Lot du 4 déc. 2026 (validé par Cap le 30 nov.) : rapport d'inventaire /
// journal des mouvements + piste d'audit par item, phase 1 Inventaire.
// Style du dépôt : assertions sur le code source (pas de base de données
// pour la plupart des tests) + tests purs du détecteur de fausses
// références. Le rejouement live (totaux attendus écrits d'avance) est
// dans backend/scripts/replay-rapport-mouvements.js — le parent le lance
// après le déploiement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isFakeInventaireReference } from '../src/services/stockMovement.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

// --- Détecteur de fausses références INV-<timestamp> (pur) ---

test('isFakeInventaireReference détecte les fausses références INV-<timestamp>', () => {
  assert.equal(isFakeInventaireReference(`INV-${Date.now()}`), true);
  assert.equal(isFakeInventaireReference('INV-1764800000000'), true);
  assert.equal(isFakeInventaireReference('INV-1234567890123'), true);
});

test('isFakeInventaireReference accepte les vrais numéros d’inventaire', () => {
  assert.equal(isFakeInventaireReference('INV-2026-000123'), false);
  assert.equal(isFakeInventaireReference('INV-2025-000001'), false);
  assert.equal(isFakeInventaireReference('BR-2026-000123'), false);
  assert.equal(isFakeInventaireReference('Facture FACT-2026-1-0001'), false);
  assert.equal(isFakeInventaireReference(null), false);
  assert.equal(isFakeInventaireReference(''), false);
  assert.equal(isFakeInventaireReference('INV-123'), false);
});

// --- Schéma : entrepot_id sur mouvements_stock, index composite audit_logs ---

test('mouvements_stock porte entrepot_id (FK entrepots) + index par entreprise/entrepôt', async () => {
  const schema = await read('../src/schema.js');
  const mouvements = schema.slice(schema.indexOf('export const mouvementsStock'));
  assert.match(mouvements, /entrepotId: integer\('entrepot_id'\)/);
  assert.match(mouvements, /\.references\(\(\) => entrepots\.id\)/);
  assert.match(mouvements, /mouvements_stock_entreprise_entrepot_idx/);
});

test('audit_logs porte l’index composite entreprise/table/record', async () => {
  const schema = await read('../src/schema.js');
  const audit = schema.slice(schema.indexOf('export const auditLogs'));
  assert.match(audit, /audit_logs_entreprise_table_record_idx/);
  assert.match(audit, /index\('audit_logs_entreprise_table_record_idx'\)\.on\(table\.entrepriseId, table\.tableName, table\.recordId\)/);
});

// --- Mouvements : entrepôt enregistré à chaque point de création ---

test('POST /mouvements enregistre l’entrepôt et l’auteur, et résout la référence d’ajustement', async () => {
  const routes = await read('../src/routes/stock.js');
  const create = routes.slice(routes.indexOf("router.post('/mouvements'"));
  assert.match(create, /referenceAjustement\(tx, \{/);
  assert.match(create, /entrepotId: parseInt\(entrepotId\),\n\s+type,/);
  assert.match(create, /userId: req\.user\?\.id \|\| null/);
});

test('la réception de stock enregistre son entrepôt (plus de champ mort dateMouvement)', async () => {
  const routes = await read('../src/routes/receptions.js');
  assert.match(routes, /entrepotId: warehouseId,/);
  assert.doesNotMatch(routes, /dateMouvement: date,/);
});

test('la validation d’une facture fournisseur crée un bon de réception et référence son numéro', async () => {
  const routes = await read('../src/routes/achats.js');
  const validation = routes.slice(
    routes.indexOf("router.put('/factures/:id/valider'"),
    routes.indexOf("router.put('/factures/:id/annuler-validation'")
  );
  assert.match(validation, /statut: 'facturee'/);
  assert.match(validation, /factureAchatId: facture\.id/);
  assert.match(validation, /numero: receptionNumero/);
  assert.match(validation, /reference: receptionNumero \|\| `Facture \$\{updated\.numeroFacture\}`/);
  assert.match(validation, /entrepotId: receptionEntrepotId/);
  assert.match(validation, /mouvementStockId: movement\.id/);
  assert.doesNotMatch(validation, /reference: `Facture \$\{updated\.numeroFacture\}`,\n\s+notes: `Réception depuis facture fournisseur/);
});

test('les sorties ventes et les retours portent l’entrepôt résolu', async () => {
  const factures = await read('../src/routes/factures.js');
  // Entrepôt résolu une fois, porté par le mouvement ET ajusté dans
  // stock_par_entrepot (vente : delta négatif, retour : delta positif).
  assert.match(factures, /const entrepotVenteId = await resolveEntrepotId\(tx, req\.entrepriseId, item\.produitId\)/);
  assert.match(factures, /entrepotId: entrepotVenteId/);
  assert.match(factures, /const entrepotRetourId = await resolveEntrepotId\(tx, req\.entrepriseId, product\.id\)/);
  assert.match(factures, /entrepotId: entrepotRetourId/);
  const achats = await read('../src/routes/achats.js');
  assert.match(achats, /entrepotId: await resolveEntrepotId\(tx, req\.entrepriseId, line\.product\.id\)/);
});

test('l’ajustement de stock utilise un vrai inventaire tournant (jamais INV-<timestamp>)', async () => {
  const routes = await read('../src/routes/produits.js');
  const ajuster = routes.slice(routes.indexOf("router.post('/:id/ajuster-stock'"));
  assert.match(ajuster, /referenceAjustement\(tx, \{/);
  assert.match(ajuster, /entrepotId: entrepotResolu/);
  assert.match(ajuster, /notes: motif \|\| null/);
  assert.doesNotMatch(ajuster, /dateMouvement:/);
  const service = await read('../src/services/stockMovement.js');
  assert.match(service, /numero = `INV-\$\{new Date\(today\)\.getFullYear\(\)\}-\$\{String\(inventaire\.id\)\.padStart\(6, '0'\)\}`/);
});

// --- Endpoint enrichi : jointure entrepôt + filtre entrepotId ---

test('GET /stock/rapports/mouvements joint l’entrepôt et accepte le filtre entrepotId', async () => {
  const routes = await read('../src/routes/stock.js');
  const endpoint = routes.slice(routes.indexOf("router.get('/rapports/mouvements'"));
  assert.match(endpoint, /LEFT JOIN entrepots e ON ms\.entrepot_id = e\.id/);
  assert.match(endpoint, /e\.nom as entrepot_nom/);
  assert.ok(endpoint.includes('if (entrepotId) {'));
  assert.ok(endpoint.includes('AND ms.entrepot_id = ${entrepotId}')); 
});

// --- Piste d'audit : filtre recordId + nom de l’utilisateur ---

test('GET /api/audit-logs filtre par recordId et joint le nom de l’utilisateur', async () => {
  const routes = await read('../src/routes/audit-logs.js');
  assert.match(routes, /if \(recordId\) \{\n\s+whereConditions\.push\(eq\(auditLogs\.recordId, parseInt\(recordId\)\)\);/);
  assert.match(routes, /leftJoin\(users, eq\(auditLogs\.userId, users\.id\)\)/);
  assert.match(routes, /userNom: users\.nom/);
  assert.match(routes, /userPrenom: users\.prenom/);
  assert.match(routes, /\.\.\.getTableColumns\(auditLogs\)/);
});

// --- Frontend : onglet Journal + Historique produit + fin de la fausse référence ---

test('l’onglet Journal des mouvements existe avec filtres, export et impression', async () => {
  const module = await read('../../frontend/src/modules/StockInventaire.jsx');
  assert.match(module, /function JournalMouvementsTab/);
  assert.match(module, /'journal'/);
  assert.match(module, /Journal des mouvements/);
  assert.match(module, /entrepotId/);
  assert.match(module, /DownloadReportButton elementId="journal-mouvements-content"/);
  assert.doesNotMatch(module, /reference: `INV-\$\{Date\.now\(\)\}`/);
});

test('la fiche produit a un onglet Historique qui fusionne mouvements et audit', async () => {
  const module = await read('../../frontend/src/modules/StockInventaire.jsx');
  assert.match(module, /function ProduitHistoriqueTab/);
  assert.match(module, /function ProduitDetailsModal/);
  assert.match(module, /\/audit-logs\?table=produits&recordId=\$\{produit\.id\}/);
  assert.match(module, /\/stock\/rapports\/mouvements\?produitId=\$\{produit\.id\}/);
  assert.match(module, /formatAuteur\(/);
  assert.doesNotMatch(module, /import \{ DetailsModal \} from '\.\.\/components\/DetailsModal';/);
});

// --- Migrations préparées (non appliquées : approbation de Cap requise) ---

test('les deux migrations du lot sont préparées et idempotentes', async () => {
  const entrepot = await read('../migrations/20261203_mouvements_stock_entrepot_id.sql');
  assert.match(entrepot, /ADD COLUMN IF NOT EXISTS entrepot_id INTEGER REFERENCES entrepots\(id\)/);
  assert.match(entrepot, /mouvements_stock_entreprise_entrepot_idx/);
  assert.match(entrepot, /bons_reception/);
  assert.match(entrepot, /stock_par_entrepot/);
  const audit = await read('../migrations/20261203_audit_logs_table_record_idx.sql');
  assert.match(audit, /CREATE INDEX IF NOT EXISTS audit_logs_entreprise_table_record_idx/);
  assert.match(audit, /ON audit_logs \(entreprise_id, table_name, record_id\)/);
});
