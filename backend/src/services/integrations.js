// Module Intégrations complété (Cap, 20 déc. 2026) : clés API réellement
// consommées par l'API externe cloisonnée par entreprise, webhooks signés
// émis sur événements métier avec journaux et réessais, sauvegardes
// programmées exécutées (cron quotidien), stockées en privé (R2),
// téléchargeables par l'admin de l'entreprise, rétention appliquée.
// Aucun secret n'est exposé : clés hachées, secrets webhook chiffrés et
// affichés une seule fois à la création.
import crypto from 'crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../db.js';
import {
  apiKeys, webhookSubscriptions, webhookDeliveries,
  backupConfigs, backupJobs,
  clients, fournisseurs, factures, paiements,
  ecritures, comptesComptables, produits, mouvementsStock,
  comptesBancaires, transactionsTresorerie, employes, depenses,
} from '../schema.js';
import { eq, and, desc, sql, lte, inArray } from 'drizzle-orm';
import { runtimeContext } from '../runtime-context.js';

// ---------------------------------------------------------------- schéma
let schemaReady = null;
export function ensureIntegrationsSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await db.execute(sql`ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS prochain_essai_at timestamp`);
      await db.execute(sql`ALTER TABLE backup_configs ADD COLUMN IF NOT EXISTS retention_copies integer DEFAULT 7`);
      await db.execute(sql`ALTER TABLE backup_jobs ADD COLUMN IF NOT EXISTS storage_key text`);
    })().catch((error) => { schemaReady = null; throw error; });
  }
  return schemaReady;
}

// ---------------------------------------------------------------- clés API
export function generateApiKey() {
  const prefix = 'co_' + crypto.randomBytes(4).toString('hex');
  const secret = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(secret).digest('hex');
  return { fullKey: `${prefix}_${secret}`, prefix, hash };
}

export function parseApiKey(fullKey) {
  if (typeof fullKey !== 'string') return null;
  const match = fullKey.trim().match(/^(co_[a-f0-9]{8})_([a-f0-9]{64})$/);
  if (!match) return null;
  return { prefix: match[1], secret: match[2] };
}

export function verifyApiKeySecret(secret, storedHash) {
  const hash = crypto.createHash('sha256').update(secret).digest();
  const stored = Buffer.from(String(storedHash || ''), 'hex');
  return stored.length === hash.length && crypto.timingSafeEqual(hash, stored);
}

export function normalizePermissions(permissions) {
  const list = Array.isArray(permissions) ? permissions : ['read'];
  const clean = [...new Set(list.filter(p => ['read', 'write'].includes(p)))];
  return clean.length ? clean : ['read'];
}

function parseJsonField(value, fallback) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : fallback; }
    catch { return fallback; }
  }
  return fallback;
}

// Authentification de l'API externe par clé API : cloisonnée par entreprise,
// révocable (actif=false ou suppression), expiration et liste d'IP respectées.
export function apiKeyAuth(requiredPermission = 'read') {
  return async (req, res, next) => {
    try {
      const header = req.headers['x-api-key']
        || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const parsed = parseApiKey(header);
      if (!parsed) {
        return res.status(401).json({ success: false, error: 'Clé API manquante ou invalide' });
      }
      await ensureIntegrationsSchema();
      const [key] = await db.select().from(apiKeys)
        .where(eq(apiKeys.keyPrefix, parsed.prefix)).limit(1);
      if (!key || !verifyApiKeySecret(parsed.secret, key.keyHash)) {
        return res.status(401).json({ success: false, error: 'Clé API invalide' });
      }
      if (key.actif === false) {
        return res.status(401).json({ success: false, error: 'Clé API révoquée' });
      }
      if (key.expiresAt && new Date(key.expiresAt) <= new Date()) {
        return res.status(401).json({ success: false, error: 'Clé API expirée' });
      }
      const permissions = normalizePermissions(parseJsonField(key.permissions, ['read']));
      if (!permissions.includes(requiredPermission)) {
        return res.status(403).json({ success: false, error: `Permission « ${requiredPermission} » requise pour cette clé` });
      }
      const allowlist = parseJsonField(key.ipAllowlist, []);
      if (allowlist.length && !allowlist.includes(req.ip)) {
        return res.status(403).json({ success: false, error: 'Adresse IP non autorisée pour cette clé' });
      }
      req.entrepriseId = key.entrepriseId;
      req.apiKeyId = key.id;
      req.apiKeyPermissions = permissions;
      // Trace d'utilisation, sans bloquer la requête en cas d'échec.
      db.update(apiKeys).set({ lastUsedAt: new Date() })
        .where(eq(apiKeys.id, key.id)).catch(() => {});
      return next();
    } catch (error) {
      console.error('Erreur authentification clé API:', error);
      return res.status(500).json({ success: false, error: 'Erreur interne' });
    }
  };
}

// ---------------------------------------------------------------- webhooks
export const AVAILABLE_EVENTS = [
  'facture.created', 'facture.paid', 'facture.sent',
  'paiement.received', 'paiement.created',
  'client.created', 'client.updated',
  'fournisseur.created', 'fournisseur.updated',
  'ecriture.posted', 'ecriture.validated',
  'stock.alert', 'stock.movement',
  'backup.completed', 'backup.failed',
];

export function generateWebhookSecret() {
  return 'whsec_' + crypto.randomBytes(32).toString('hex');
}

const getEncryptionKey = () => crypto.createHash('sha256')
  .update(process.env.WEBHOOK_ENCRYPTION_KEY || process.env.DATABASE_URL || 'comptaorion-fallback-key')
  .digest();

export function encryptSecret(plaintext) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', getEncryptionKey(), iv);
  const encrypted = cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
  return iv.toString('hex') + ':' + encrypted;
}

export function decryptSecret(encryptedData) {
  const [ivHex, encrypted] = String(encryptedData).split(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', getEncryptionKey(), Buffer.from(ivHex, 'hex'));
  return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
}

export function signWebhookPayload(payloadString, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const signature = crypto.createHmac('sha256', secret)
    .update(`${timestamp}.${payloadString}`).digest('hex');
  return { timestamp, signature: `v1=${signature}` };
}

// URL webhook : HTTPS obligatoire, pas d'adresse locale/privée (anti-SSRF).
export function validateWebhookUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return { ok: false, error: 'URL invalide' }; }
  if (url.protocol !== 'https:') return { ok: false, error: 'URL HTTPS requise pour les webhooks' };
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'Adresse locale interdite pour les webhooks' };
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return { ok: false, error: 'Adresse IP privée interdite pour les webhooks' };
    }
  }
  if (host.includes(':')) return { ok: false, error: 'Adresse IP interdite pour les webhooks' };
  return { ok: true, url: url.toString() };
}

export const WEBHOOK_MAX_ATTEMPTS = 5;
export function retryDelayMinutes(tentative) {
  return [5, 15, 60, 240, 720][Math.min(tentative - 1, 4)] ?? 720;
}

async function attemptDelivery(delivery, subscription) {
  const payloadString = JSON.stringify(delivery.payload);
  const secret = decryptSecret(subscription.secret);
  const { timestamp, signature } = signWebhookPayload(payloadString, secret);
  const start = Date.now();
  let responseStatus = 0;
  let responseBody = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(subscription.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-ComptaOrion-Signature': signature,
          'X-ComptaOrion-Timestamp': String(timestamp),
          'X-ComptaOrion-Event': delivery.evenement,
          'X-ComptaOrion-Delivery': String(delivery.id),
        },
        body: payloadString,
        signal: controller.signal,
        redirect: 'manual',
      });
      responseStatus = response.status;
      responseBody = (await response.text()).substring(0, 1000);
    } finally { clearTimeout(timer); }
  } catch (error) {
    responseBody = String(error?.message || error).substring(0, 1000);
  }
  const durationMs = Date.now() - start;
  const success = responseStatus >= 200 && responseStatus < 300;
  const tentative = delivery.tentative || 1;
  const willRetry = !success && tentative < WEBHOOK_MAX_ATTEMPTS;
  await db.update(webhookDeliveries).set({
    responseStatus,
    responseBody,
    durationMs,
    statut: success ? 'success' : 'failed',
    prochainEssaiAt: willRetry
      ? new Date(Date.now() + retryDelayMinutes(tentative) * 60000) : null,
  }).where(eq(webhookDeliveries.id, delivery.id));
  await db.update(webhookSubscriptions).set({
    lastDeliveryAt: new Date(),
    lastDeliveryStatus: success ? 'success' : 'failed',
    failureCount: success ? 0 : (subscription.failureCount || 0) + 1,
    updatedAt: new Date(),
  }).where(eq(webhookSubscriptions.id, subscription.id));
  return { success, responseStatus, durationMs, responseBody };
}

// Émet un événement métier vers les abonnements actifs de l'entreprise.
// Ne lève jamais : un webhook en échec ne bloque pas l'opération métier,
// la livraison est journalisée et réessayée par le cron.
export async function emitWebhookEvent(entrepriseId, event, data) {
  try {
    if (!entrepriseId || !AVAILABLE_EVENTS.includes(event)) return { sent: 0 };
    await ensureIntegrationsSchema();
    const subs = await db.select().from(webhookSubscriptions)
      .where(and(
        eq(webhookSubscriptions.entrepriseId, entrepriseId),
        eq(webhookSubscriptions.actif, true),
      ));
    const targets = subs.filter(s => parseJsonField(s.evenements, []).includes(event));
    let sent = 0;
    for (const sub of targets) {
      const payload = {
        event,
        entrepriseId,
        occurredAt: new Date().toISOString(),
        data: data ?? {},
      };
      const [delivery] = await db.insert(webhookDeliveries).values({
        subscriptionId: sub.id,
        evenement: event,
        payload,
        tentative: 1,
        statut: 'pending',
      }).returning();
      const result = await attemptDelivery(delivery, sub);
      if (result.success) sent += 1;
    }
    return { sent, targets: targets.length };
  } catch (error) {
    console.error(`Émission webhook ${event} échouée:`, error);
    return { sent: 0, error: error.message };
  }
}

// Réessais dus (appelé par le cron quotidien et réessai manuel admin).
export async function processWebhookRetries({ deliveryId = null } = {}) {
  await ensureIntegrationsSchema();
  const conditions = [
    eq(webhookDeliveries.statut, 'failed'),
    lte(webhookDeliveries.tentative, WEBHOOK_MAX_ATTEMPTS - 1),
  ];
  if (deliveryId) conditions.push(eq(webhookDeliveries.id, deliveryId));
  else conditions.push(lte(webhookDeliveries.prochainEssaiAt, new Date()));
  const due = await db.select().from(webhookDeliveries)
    .where(and(...conditions)).limit(100);
  let retried = 0;
  let succeeded = 0;
  for (const delivery of due) {
    const [sub] = await db.select().from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.id, delivery.subscriptionId)).limit(1);
    if (!sub || sub.actif === false) continue;
    const [retry] = await db.insert(webhookDeliveries).values({
      subscriptionId: sub.id,
      evenement: delivery.evenement,
      payload: delivery.payload,
      tentative: (delivery.tentative || 1) + 1,
      statut: 'pending',
    }).returning();
    await db.update(webhookDeliveries)
      .set({ prochainEssaiAt: null })
      .where(eq(webhookDeliveries.id, delivery.id));
    const result = await attemptDelivery(retry, sub);
    retried += 1;
    if (result.success) succeeded += 1;
  }
  return { retried, succeeded };
}

// ---------------------------------------------------------------- exports
export const EXPORT_DOMAINS = {
  clients: { table: clients, name: 'Clients' },
  fournisseurs: { table: fournisseurs, name: 'Fournisseurs' },
  factures: { table: factures, name: 'Factures' },
  paiements: { table: paiements, name: 'Paiements' },
  ecritures: { table: ecritures, name: 'Écritures Comptables' },
  comptes: { table: comptesComptables, name: 'Plan Comptable' },
  produits: { table: produits, name: 'Produits/Services' },
  mouvements_stock: { table: mouvementsStock, name: 'Mouvements Stock' },
  comptes_bancaires: { table: comptesBancaires, name: 'Comptes Bancaires' },
  transactions: { table: transactionsTresorerie, name: 'Transactions Trésorerie' },
  employes: { table: employes, name: 'Employés' },
  depenses: { table: depenses, name: 'Dépenses' },
};

export async function buildFullExport(entrepriseId, domainesInclus = ['all']) {
  const wanted = !domainesInclus?.length || domainesInclus.includes('all')
    ? Object.keys(EXPORT_DOMAINS)
    : domainesInclus.filter(d => EXPORT_DOMAINS[d]);
  const domains = {};
  for (const key of wanted) {
    const table = EXPORT_DOMAINS[key].table;
    domains[key] = table.entrepriseId
      ? await db.select().from(table).where(eq(table.entrepriseId, entrepriseId))
      : [];
  }
  return {
    exportedAt: new Date().toISOString(),
    entrepriseId,
    version: '1.0',
    domains,
  };
}

// ---------------------------------------------------------------- sauvegardes
const localBackupRoot = process.env.RUNTIME_CLOUDFLARE === 'true' ? null
  : fileURLToPath(new URL('../../uploads/', import.meta.url));

export function validateBackupKey(key) {
  return /^backups\/entreprise-\d+\/backup-\d+-[a-f0-9-]+\.json$/.test(key || '');
}

async function putBackupObject(key, buffer) {
  if (!validateBackupKey(key)) throw new Error('Clé de sauvegarde invalide');
  const bucket = runtimeContext.getStore()?.uploads;
  if (bucket) {
    await bucket.put(key, buffer, { httpMetadata: { contentType: 'application/json' } });
  } else {
    if (!localBackupRoot) throw new Error('Le binding R2 UPLOADS est requis');
    const file = path.join(localBackupRoot, key);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, buffer);
  }
}

async function getBackupObject(key) {
  if (!validateBackupKey(key)) return null;
  const bucket = runtimeContext.getStore()?.uploads;
  if (bucket) {
    const object = await bucket.get(key);
    if (!object) return null;
    return Buffer.from(await object.arrayBuffer());
  }
  if (!localBackupRoot) return null;
  try { return await fs.readFile(path.join(localBackupRoot, key)); }
  catch { return null; }
}

async function deleteBackupObject(key) {
  if (!validateBackupKey(key)) return;
  const bucket = runtimeContext.getStore()?.uploads;
  if (bucket) await bucket.delete(key).catch(() => {});
  else if (localBackupRoot) {
    await fs.rm(path.join(localBackupRoot, key), { force: true }).catch(() => {});
  }
}

export function nextBackupDate(frequence, from = new Date()) {
  const next = new Date(from);
  if (frequence === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (frequence === 'monthly') next.setUTCMonth(next.getUTCMonth() + 1);
  else next.setUTCDate(next.getUTCDate() + 7); // weekly par défaut
  return next;
}

// Jobs terminés au-delà de la rétention, plus anciens d'abord (purge).
export function selectBackupsToPurge(jobs, retentionCopies) {
  const retention = Math.max(1, Number(retentionCopies) || 7);
  const completed = jobs
    .filter(j => j.statut === 'completed')
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return completed.slice(retention);
}

export async function runBackup({ entrepriseId, config = null, type = 'manual' }) {
  await ensureIntegrationsSchema();
  const domaines = config ? parseJsonField(config.domainesInclus, ['all']) : ['all'];
  const [job] = await db.insert(backupJobs).values({
    configId: config?.id ?? null,
    entrepriseId,
    type,
    format: 'json',
    domainesExportes: domaines,
    destination: 'comptaorion',
    statut: 'running',
    demarreAt: new Date(),
  }).returning();
  try {
    const fullExport = await buildFullExport(entrepriseId, domaines);
    const buffer = Buffer.from(JSON.stringify(fullExport), 'utf8');
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    const storageKey = `backups/entreprise-${entrepriseId}/backup-${job.id}-${crypto.randomUUID()}.json`;
    await putBackupObject(storageKey, buffer);
    const [done] = await db.update(backupJobs).set({
      statut: 'completed',
      tailleFichier: buffer.length,
      checksum,
      storageKey,
      urlTelechargement: `/api/integrations/backup-jobs/${job.id}/download`,
      expirationUrl: new Date(Date.now() + 30 * 86400000),
      termineAt: new Date(),
    }).where(eq(backupJobs.id, job.id)).returning();
    // Rétention : ne garder que les N dernières sauvegardes terminées.
    const retention = config?.retentionCopies ?? 7;
    const jobs = await db.select().from(backupJobs)
      .where(eq(backupJobs.entrepriseId, entrepriseId))
      .orderBy(desc(backupJobs.createdAt));
    for (const old of selectBackupsToPurge(jobs, retention)) {
      await deleteBackupObject(old.storageKey);
      await db.delete(backupJobs).where(eq(backupJobs.id, old.id));
    }
    await emitWebhookEvent(entrepriseId, 'backup.completed', {
      backupJobId: job.id, tailleFichier: buffer.length, checksum,
    });
    return done;
  } catch (error) {
    await db.update(backupJobs).set({
      statut: 'failed',
      messageErreur: String(error?.message || error).substring(0, 500),
      termineAt: new Date(),
    }).where(eq(backupJobs.id, job.id)).catch(() => {});
    await emitWebhookEvent(entrepriseId, 'backup.failed', {
      backupJobId: job.id, error: String(error?.message || error).substring(0, 200),
    });
    throw error;
  }
}

export async function downloadBackupJob(entrepriseId, jobId) {
  await ensureIntegrationsSchema();
  const [job] = await db.select().from(backupJobs)
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.entrepriseId, entrepriseId)))
    .limit(1);
  if (!job || job.statut !== 'completed' || !job.storageKey) return null;
  const buffer = await getBackupObject(job.storageKey);
  if (!buffer) return null;
  return { job, buffer };
}

// Sauvegardes programmées dues (cron quotidien) : chaque entreprise isolée,
// un échec ne bloque pas les autres.
export async function runScheduledBackups(now = new Date()) {
  await ensureIntegrationsSchema();
  const configs = await db.select().from(backupConfigs)
    .where(eq(backupConfigs.actif, true));
  const due = configs.filter(c => !c.prochainBackup || new Date(c.prochainBackup) <= now);
  const results = [];
  for (const config of due) {
    try {
      const job = await runBackup({
        entrepriseId: config.entrepriseId, config, type: 'scheduled',
      });
      await db.update(backupConfigs).set({
        dernierBackup: now,
        prochainBackup: nextBackupDate(config.frequence, now),
        updatedAt: now,
      }).where(eq(backupConfigs.id, config.id));
      results.push({ configId: config.id, entrepriseId: config.entrepriseId, jobId: job.id, ok: true });
    } catch (error) {
      // Reprogrammer pour ne pas boucler sur un échec permanent.
      await db.update(backupConfigs).set({
        prochainBackup: nextBackupDate(config.frequence, now),
        updatedAt: now,
      }).where(eq(backupConfigs.id, config.id)).catch(() => {});
      results.push({ configId: config.id, entrepriseId: config.entrepriseId, ok: false, error: error.message });
    }
  }
  return results;
}

export { parseJsonField };
