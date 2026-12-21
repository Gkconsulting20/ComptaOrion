import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseSupplierInvoiceText, supplierInvoiceOcrScore } from '../src/utils/supplierInvoiceOcr.js';

test('extracts supplier invoice number, date and totals from French text', () => {
  const result = parseSupplierInvoiceText(`
    FACTURE N°: FT-2026-004
    Date: 17/02/2026
    Total HT: 450 000 XOF
    Montant TVA: 81 000 XOF
    Total TTC: 531 000 XOF
  `);

  assert.equal(result.numeroFactureFournisseur, 'FT-2026-004');
  assert.equal(result.dateFacture, '2026-02-17');
  assert.equal(result.montantHT, 450000);
  assert.equal(result.montantTVA, 81000);
  assert.equal(result.montantTTC, 531000);
  assert.deepEqual(result.avertissements, []);
  assert.equal(supplierInvoiceOcrScore(result), 13);
});

test('does not take the generic title as the invoice number and reads VAT rate plus amount', () => {
  const result = parseSupplierInvoiceText(`
    FACTURE FOURNISSEUR
    Fournisseur : ETS TEST ORIONEXA
    Facture N° FAC-2026-001
    Date : 21/12/2026
    Montant HT : 100 000 XOF
    TVA 18 % : 18 000 XOF
    Total TTC : 118 000 XOF
  `);

  assert.equal(result.numeroFactureFournisseur, 'FAC-2026-001');
  assert.equal(result.dateFacture, '2026-12-21');
  assert.equal(result.montantHT, 100000);
  assert.equal(result.montantTVA, 18000);
  assert.equal(result.montantTTC, 118000);
  assert.deepEqual(result.avertissements, []);
});

test('recognizes common invoice-number labels', () => {
  const cases = [
    ['Facture fournisseur N° 2026/045', '2026/045'],
    ['N° de facture : A-123', 'A-123'],
    ['Référence facture : REF-88', 'REF-88'],
    ['Réf. : R-2026-7', 'R-2026-7'],
    ['Pièce n° P-2026-9', 'P-2026-9'],
    ['Facture FAC-2026-010', 'FAC-2026-010']
  ];

  for (const [line, expected] of cases) {
    assert.equal(parseSupplierInvoiceText(line).numeroFactureFournisseur, expected, line);
  }
  assert.equal(parseSupplierInvoiceText('FACTURE FOURNISSEUR').numeroFactureFournisseur, '');
  assert.equal(parseSupplierInvoiceText('Facture fournisseur : ETS TEST').numeroFactureFournisseur, '');
});

test('parses decimal-formatted amounts and ignores a VAT percentage as an amount', () => {
  const result = parseSupplierInvoiceText(`
    Invoice No: INV-25-009
    Date facture: 2025-12-03
    Total HT: 1.234,56
    TVA 18%
    Montant TVA: 222,22
    Net à payer: 1.456,78
  `);

  assert.equal(result.numeroFactureFournisseur, 'INV-25-009');
  assert.equal(result.dateFacture, '2025-12-03');
  assert.equal(result.montantHT, 1234.56);
  assert.equal(result.montantTVA, 222.22);
  assert.equal(result.montantTTC, 1456.78);
});

test('reads French written dates and does not use the due date', () => {
  const result = parseSupplierInvoiceText(`
    Référence : REF-88
    Émise le 1er janvier 2027
    Échéance : 31/01/2027
    Sous-total HT : 1 000
    TVA (18 %) 180
    Total à payer : 1 180
  `);

  assert.equal(result.dateFacture, '2027-01-01');
  assert.equal(result.montantHT, 1000);
  assert.equal(result.montantTVA, 180);
  assert.equal(result.montantTTC, 1180);
});

test('does not confuse telephone, account, rate or date with totals', () => {
  const result = parseSupplierInvoiceText(`
    Référence : REF-88
    Date facture : 21 décembre 2026
    Tél. 90 54 15 15
    Compte bancaire : 123456789012
    Total hors taxe : 10 000 XOF
    TVA : 18%
    Total : 11 800 XOF
  `);

  assert.equal(result.montantHT, 10000);
  assert.equal(result.montantTVA, null);
  assert.equal(result.montantTTC, 11800);
  assert.ok(result.avertissements.some((warning) => warning.champ === 'montantTVA'));
});

test('chooses coherent totals and can sum several VAT lines', () => {
  const result = parseSupplierInvoiceText(`
    Facture N° MULTI-1
    Date : 02/03/2026
    Ligne HT : 500
    Total HT : 1 000
    TVA 18 % : 180
    TVA 0 % : 0
    Total TTC : 1 180
  `);

  assert.equal(result.montantHT, 1000);
  assert.equal(result.montantTVA, 180);
  assert.equal(result.montantTTC, 1180);
  assert.deepEqual(result.avertissements, []);
});

test('does not invent values and warns about missing or incoherent fields', () => {
  const result = parseSupplierInvoiceText(`
    Facture N°: F-1234
    Date: 31/02/2026
    Montant HT: 100
    Montant TVA: 18
    Total TTC: 999
  `);

  assert.equal(result.dateFacture, '');
  assert.equal(result.montantHT, 100);
  assert.equal(result.montantTVA, 18);
  assert.equal(result.montantTTC, 999);
  assert.ok(result.avertissements.some((warning) => warning.code === 'champ_non_reconnu' && warning.champ === 'dateFacture'));
  assert.ok(result.avertissements.some((warning) => warning.code === 'totaux_incoherents'));
});

test('keeps invoice-image recognition local, preprocessed and without automatic saving', async () => {
  const component = await readFile(new URL('../src/modules/SupplierInvoiceOcr.jsx', import.meta.url), 'utf8');

  assert.match(component, /import\('tesseract\.js'\)/);
  assert.match(component, /preprocessImage/);
  assert.match(component, /setParameters/);
  assert.match(component, /avertissements/);
  assert.match(component, /sans enregistrement automatique/);
  assert.doesNotMatch(component, /\bfetch\s*\(|api\.post|XMLHttpRequest/);
});
