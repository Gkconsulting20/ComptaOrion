import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  COMMISSION_RATE,
  COMMISSION_RATE_PERCENT,
  STATUT_COMMISSION,
  buildRapportCsv,
  canTransitionCommission,
  commissionTransitionError,
  formatCodeCourt,
  generateCodeCourt,
  isValidCodeCourtFormat,
  normalizeCodeCourt,
  parsePeriode,
  totauxVentes,
} from '../src/services/commercialPortal.js';

// Portail commercial complété le 18 déc. 2026 : code court dicible,
// commission 10 % figée acquise au paiement réel seulement, états séparés
// à venir / due / payée, rapports par période + CSV, désactivation
// immédiate, cloisonnement.

test('taux de commission figé à 10 %', () => {
  assert.equal(COMMISSION_RATE_PERCENT, 10);
  assert.equal(COMMISSION_RATE, 0.10);
});

test('code court : 6 caractères dicibles, sans confusables, normalisation', () => {
  for (let i = 0; i < 200; i += 1) {
    const code = generateCodeCourt();
    assert.equal(code.length, 6);
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    assert.ok(isValidCodeCourtFormat(code));
  }
  assert.equal(normalizeCodeCourt(' k7m-2px '), 'K7M2PX');
  assert.equal(formatCodeCourt('K7M2PX'), 'K7M-2PX');
  assert.equal(isValidCodeCourtFormat('K7M2P'), false);
  assert.equal(isValidCodeCourtFormat('K7M2PO'), false); // O confusable exclu
  assert.equal(isValidCodeCourtFormat(''), false);
  assert.equal(normalizeCodeCourt(null), '');
});

test('commission : à venir → due → payée, payée avant paiement réel refusée', () => {
  assert.equal(canTransitionCommission('a_venir', 'due'), true);
  assert.equal(canTransitionCommission('due', 'payee'), true);
  assert.equal(canTransitionCommission('a_venir', 'payee'), false);
  assert.equal(canTransitionCommission('payee', 'due'), false);
  assert.equal(canTransitionCommission('due', 'due'), false);
  assert.equal(canTransitionCommission('sans_objet', 'due'), false);
  assert.match(
    commissionTransitionError('a_venir', 'payee'),
    /pas encore payé réellement/,
  );
});

test('période de rapport : validation et mois en cours par défaut', () => {
  assert.deepEqual(
    parsePeriode({ debut: '2026-12-01', fin: '2026-12-31' }),
    { debut: '2026-12-01', fin: '2026-12-31' },
  );
  assert.deepEqual(
    parsePeriode({}, new Date('2026-12-18T10:00:00Z')),
    { debut: '2026-12-01', fin: '2026-12-18' },
  );
  assert.throws(() => parsePeriode({ debut: '2026-12-31', fin: '2026-12-01' }), /antérieure/);
  assert.throws(() => parsePeriode({ debut: '18/12/2026', fin: '2026-12-31' }), /invalides/);
  assert.throws(() => parsePeriode({ debut: '2026-12-01' }), /incomplète/);
});

test('totaux et CSV : commissions séparées par état, XOF, aucun FCFA', () => {
  const ventes = [
    { clientNom: 'Client A', dateVente: '2026-12-10', montantVente: '99000', commission: '9900', statutCommission: 'a_venir', dateEcheanceCommission: '2027-02-10' },
    { clientNom: 'Client; B', dateVente: '2026-12-12', montantVente: '299000', commission: '29900', statutCommission: 'due', datePaiementClient: '2026-12-15' },
    { clientNom: 'Client C', dateVente: '2026-12-01', montantVente: '99000', commission: '9900', statutCommission: 'payee', datePaiementClient: '2026-12-05', dateCommissionPayee: '2026-12-16' },
  ];
  const totaux = totauxVentes(ventes);
  assert.equal(totaux.montantVentes, 497000);
  assert.equal(totaux.commissionsAVenir, 9900);
  assert.equal(totaux.commissionsDues, 29900);
  assert.equal(totaux.commissionsPayees, 9900);

  const csv = buildRapportCsv({
    commercial: { prenom: 'Afi', nom: 'Test', codeCourt: 'K7M2PX' },
    periode: { debut: '2026-12-01', fin: '2026-12-31' },
    clients: [{ entrepriseNom: 'Client A', statut: 'actif', dateInscription: '2026-12-10', source: 'commercial' }],
    ventes,
    totaux,
  });
  assert.match(csv, /K7M-2PX/);
  assert.match(csv, /10 % \(fixe, acquise au paiement réel du client\)/);
  assert.match(csv, /À venir \(en attente du paiement du client\)/);
  assert.match(csv, /Acquise \/ due \(paiement du client confirmé\)/);
  assert.match(csv, /"Client; B"/); // échappement CSV
  assert.match(csv, /Commissions à venir \(XOF\);9900,00/);
  assert.doesNotMatch(csv, /FCFA/);
  assert.doesNotMatch(csv, /brouillon/i);
});

test('routes : désactivation immédiate, cloisonnement, code invalide explicite', () => {
  const portal = readFileSync(new URL('../src/routes/commercial-portal.js', import.meta.url), 'utf8');
  // État actif relu en base à chaque requête authentifiée du portail.
  assert.match(portal, /authenticateCommercial[\s\S]*saasCommerciaux\.actif/);
  assert.match(portal, /Compte désactivé/);
  // Accès croisé : client/vente d'un autre commercial = 404.
  assert.match(portal, /eq\(saasClients\.commercialId, req\.commercial\.id\)/);
  assert.match(portal, /eq\(saasVentes\.commercialId, req\.commercial\.id\)/);
  // Rapports période + CSV.
  assert.match(portal, /router\.get\('\/rapport'/);
  assert.match(portal, /router\.get\('\/rapport\.csv'/);
  // Taux affiché figé, jamais lu depuis la ligne du commercial.
  assert.match(portal, /commission: COMMISSION_RATE_PERCENT/);
  assert.doesNotMatch(portal, /commercial\.commission/);

  const inscription = readFileSync(new URL('../src/routes/public-inscription.js', import.meta.url), 'utf8');
  assert.match(inscription, /Code commercial invalide/);
  assert.match(inscription, /codeCommercial/);
  assert.match(inscription, /STATUT_COMMISSION\.DUE/); // FedaPay approuvé = due

  const admin = readFileSync(new URL('../src/routes/saas-admin.js', import.meta.url), 'utf8');
  assert.match(admin, /STATUT_COMMISSION\.A_VENIR/); // abonnement créé = à venir
  assert.match(admin, /confirmer-paiement/);
  assert.match(admin, /marquer-commission-payee/);
  assert.match(admin, /canTransitionCommission\(from, STATUT_COMMISSION\.PAYEE\)/);
  assert.match(admin, /commerciaux\/:id\/desactiver/);
  // Le taux envoyé par l'admin ou le commercial est ignoré (figé à 10 %).
  assert.doesNotMatch(admin, /commission: commission \|\|/);
  assert.doesNotMatch(admin, /parseFloat\(commercial\.commission\)/);
});
