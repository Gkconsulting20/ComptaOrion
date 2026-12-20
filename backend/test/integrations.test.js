// Module Intégrations complété (Cap, 20 déc. 2026) : clés API cloisonnées
// révocables consommées par l'API externe, webhooks signés avec journaux
// et réessais, sauvegardes programmées téléchargeables avec rétention.
// Tests purs + assertions de câblage, aucune base réelle touchée.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';

process.env.DATABASE_URL ??= 'postgres://test:test@localhost:5432/test';

const {
  generateApiKey, parseApiKey, verifyApiKeySecret, normalizePermissions,
  generateWebhookSecret, encryptSecret, decryptSecret, signWebhookPayload,
  validateWebhookUrl, retryDelayMinutes, WEBHOOK_MAX_ATTEMPTS,
  nextBackupDate, selectBackupsToPurge, validateBackupKey, AVAILABLE_EVENTS,
} = await import('../src/services/integrations.js');

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('clé API : génération, analyse et vérification du secret haché', () => {
  const { fullKey, prefix, hash } = generateApiKey();
  const parsed = parseApiKey(fullKey);
  assert.equal(parsed.prefix, prefix);
  assert.equal(verifyApiKeySecret(parsed.secret, hash), true);
  assert.equal(verifyApiKeySecret('0'.repeat(64), hash), false);
  assert.equal(parseApiKey('pas-une-cle'), null);
  assert.equal(parseApiKey(''), null);
  assert.equal(parseApiKey(null), null);
  // Le hash stocké ne contient jamais la clé en clair.
  assert.ok(!hash.includes(parsed.secret));
});

test('permissions : seules read/write, défaut read', () => {
  assert.deepEqual(normalizePermissions(['read', 'write', 'admin']), ['read', 'write']);
  assert.deepEqual(normalizePermissions([]), ['read']);
  assert.deepEqual(normalizePermissions(undefined), ['read']);
  assert.deepEqual(normalizePermissions('write'), ['read']);
});

test('secret webhook : chiffré au repos, jamais en clair', () => {
  const secret = generateWebhookSecret();
  const encrypted = encryptSecret(secret);
  assert.ok(!encrypted.includes(secret));
  assert.equal(decryptSecret(encrypted), secret);
});

test('signature webhook HMAC vérifiable par le destinataire', () => {
  const payload = JSON.stringify({ event: 'facture.created', data: { id: 1 } });
  const secret = generateWebhookSecret();
  const { timestamp, signature } = signWebhookPayload(payload, secret, 1700000000);
  const expected = 'v1=' + crypto.createHmac('sha256', secret)
    .update(`1700000000.${payload}`).digest('hex');
  assert.equal(signature, expected);
  assert.equal(timestamp, 1700000000);
});

test('URL webhook : HTTPS public uniquement, anti-SSRF', () => {
  assert.equal(validateWebhookUrl('https://client.example.com/webhook').ok, true);
  assert.equal(validateWebhookUrl('http://client.example.com/webhook').ok, false);
  assert.equal(validateWebhookUrl('https://localhost/webhook').ok, false);
  assert.equal(validateWebhookUrl('https://127.0.0.1/webhook').ok, false);
  assert.equal(validateWebhookUrl('https://192.168.1.10/webhook').ok, false);
  assert.equal(validateWebhookUrl('https://10.0.0.5/webhook').ok, false);
  assert.equal(validateWebhookUrl('pas une url').ok, false);
});

test('réessais webhook : délais croissants bornés', () => {
  assert.equal(WEBHOOK_MAX_ATTEMPTS, 5);
  assert.ok(retryDelayMinutes(1) < retryDelayMinutes(2));
  assert.ok(retryDelayMinutes(2) < retryDelayMinutes(3));
  assert.equal(retryDelayMinutes(99), 720);
});

test('sauvegardes : prochaine échéance selon fréquence', () => {
  const from = new Date('2026-12-20T03:00:00Z');
  assert.equal(nextBackupDate('daily', from).toISOString(), '2026-12-21T03:00:00.000Z');
  assert.equal(nextBackupDate('weekly', from).toISOString(), '2026-12-27T03:00:00.000Z');
  assert.equal(nextBackupDate('monthly', from).toISOString(), '2027-01-20T03:00:00.000Z');
});

test('rétention : seules les copies au-delà de la limite sont purgées', () => {
  const jobs = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    statut: 'completed',
    createdAt: new Date(2026, 11, i + 1),
  }));
  jobs.push({ id: 99, statut: 'failed', createdAt: new Date(2026, 11, 20) });
  const purge = selectBackupsToPurge(jobs, 7);
  assert.deepEqual(purge.map(j => j.id), [3, 2, 1]);
  assert.deepEqual(selectBackupsToPurge(jobs, 20), []);
});

test('clé de stockage sauvegarde strictement validée', () => {
  assert.equal(validateBackupKey('backups/entreprise-41/backup-3-abcdef12-3456-7890-abcd-ef1234567890.json'), true);
  assert.equal(validateBackupKey('../etc/passwd'), false);
  assert.equal(validateBackupKey('logos/entreprise-41-logo-x.png'), false);
  assert.equal(validateBackupKey(''), false);
});

test('événements métier couverts', () => {
  for (const event of ['facture.created', 'facture.sent', 'paiement.received',
    'client.created', 'fournisseur.created', 'backup.completed', 'backup.failed']) {
    assert.ok(AVAILABLE_EVENTS.includes(event), event);
  }
});

test('câblage : API externe, événements, cron, aucun secret exposé', () => {
  const app = read('../src/app.js');
  assert.ok(app.includes("app.use('/api/external/v1', externalApiRoutes)"));
  assert.ok(app.includes('WEBHOOK_EVENT_ROUTES'));
  assert.ok(app.includes('emitWebhookEvent'));
  const routes = read('../src/routes/integrations.js');
  assert.ok(routes.includes('publicWebhook'), 'secret webhook retiré des réponses');
  assert.ok(!routes.includes('destination: \'url\''), 'destination fictive retirée');
  assert.ok(routes.includes("'/backup-jobs/:id/download'"));
  assert.ok(routes.includes("'/backup-configs/:id/run'"));
  assert.ok(routes.includes('processWebhookRetries'));
  const worker = read('../../cloudflare/worker.js');
  assert.ok(worker.includes('runScheduledBackups'));
  assert.ok(worker.includes('processWebhookRetries'));
  const external = read('../src/routes/external-api.js');
  assert.ok(external.includes("apiKeyAuth('write')"));
  assert.ok(external.includes('req.entrepriseId'), 'cloisonnement entreprise');
});
