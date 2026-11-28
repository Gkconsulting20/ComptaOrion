// Webhook FedaPay (28 nov. 2026) : vérification de signature par le SDK
// officiel, avec un événement simulé (Webhook.generateTestHeaderString).
// Règles FedaPay (docs officielles + SDK fedapay 1.2.5) :
// - en-tête « t=<timestamp>,s=<signature> » (schéma « s », tolérance 5 min) ;
// - secret = secret de l'endpoint webhook (« wh_… »), PAS la clé API ;
// - l'ancien code lisait le schéma « v1 » et signait avec la clé API :
//   AUCUN vrai webhook ne pouvait passer (403 systématique).
// - l'événement porte `name` (« transaction.approved »…) ; l'id de la
//   transaction est extrait de façon tolérante (premier niveau ou imbriqué)
//   puis re-vérifié auprès de FedaPay par le handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';

// db.js exige DATABASE_URL à l'import : une valeur factice suffit, les
// tests purs (aucune connexion n'est ouverte sans requête).
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';

const { parseFedaPayEvent } = await import('../src/routes/public-inscription.js');
const fedapayModule = await import('fedapay');
const { Webhook } = fedapayModule;

const SECRET = 'wh_sandbox_test_secret_pour_tests_uniquement';

function signedEvent(payloadObject, secret = SECRET) {
  const payload = JSON.stringify(payloadObject);
  const header = Webhook.generateTestHeaderString({ payload, secret });
  return { payload, header };
}

test('webhook : événement simulé approuvé, signature valide', () => {
  const { payload, header } = signedEvent({
    name: 'transaction.approved',
    transaction_id: 12345,
    status: 'approved',
  });
  const parsed = parseFedaPayEvent(payload, header, SECRET);
  assert.equal(parsed.transactionId, 12345);
  assert.equal(parsed.status, 'approved');
  assert.equal(parsed.eventName, 'transaction.approved');
});

test('webhook : transaction imbriquée dans l’événement', () => {
  const { payload, header } = signedEvent({
    name: 'transaction.approved',
    transaction: { id: 67890, status: 'approved' },
  });
  const parsed = parseFedaPayEvent(payload, header, SECRET);
  assert.equal(parsed.transactionId, 67890);
  assert.equal(parsed.status, 'approved');
});

test('webhook : événement annulé → statut canceled', () => {
  const { payload, header } = signedEvent({ name: 'transaction.canceled', transaction_id: 11 });
  const parsed = parseFedaPayEvent(payload, header, SECRET);
  assert.equal(parsed.status, 'canceled');
});

test('webhook : signature invalide → rejet', () => {
  const { payload } = signedEvent({ name: 'transaction.approved', transaction_id: 1 });
  assert.throws(() => parseFedaPayEvent(payload, 't=1234567890,s=deadbeef', SECRET));
});

test('webhook : mauvais secret → rejet', () => {
  const { payload, header } = signedEvent({ name: 'transaction.approved', transaction_id: 1 });
  assert.throws(() => parseFedaPayEvent(payload, header, 'wh_sandbox_mauvais_secret'));
});

test('webhook : ancien schéma « v1 » → rejet (c’était le bug : le code lisait v1)', () => {
  const payload = JSON.stringify({ name: 'transaction.approved', transaction_id: 1 });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = nodeCrypto.createHmac('sha256', SECRET).update(`${timestamp}.${payload}`).digest('hex');
  const headerV1 = `t=${timestamp},v1=${signature}`;
  assert.throws(() => parseFedaPayEvent(payload, headerV1, SECRET));
});

test('webhook : secret manquant ou corps manquant → rejet', () => {
  const { payload, header } = signedEvent({ name: 'transaction.approved', transaction_id: 1 });
  assert.throws(() => parseFedaPayEvent(payload, header, ''));
  assert.throws(() => parseFedaPayEvent('', header, SECRET));
  assert.throws(() => parseFedaPayEvent(payload, null, SECRET));
});
