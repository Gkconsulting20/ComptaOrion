// Module Intégrations (admin entreprise) — complété le 20 déc. 2026 :
// clés API cloisonnées révocables, webhooks signés avec journaux/réessais,
// sauvegardes programmées exécutées et téléchargeables avec rétention.
// Aucun secret exposé : clé et secret webhook affichés une seule fois.
import express from 'express';
import { db } from '../db.js';
import {
  apiKeys, webhookSubscriptions, webhookDeliveries,
  backupConfigs, backupJobs, exportHistory,
} from '../schema.js';
import { eq, and, desc } from 'drizzle-orm';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';
import {
  ensureIntegrationsSchema, generateApiKey, normalizePermissions,
  AVAILABLE_EVENTS, generateWebhookSecret, encryptSecret, validateWebhookUrl,
  processWebhookRetries, signWebhookPayload, decryptSecret,
  EXPORT_DOMAINS, buildFullExport, runBackup, downloadBackupJob,
  nextBackupDate,
} from '../services/integrations.js';

const router = express.Router();

router.use(async (req, res, next) => {
  try { await ensureIntegrationsSchema(); next(); }
  catch (error) { next(error); }
});

// ==========================================
// CLÉS API
// ==========================================

router.get('/api-keys', async (req, res) => {
  try {
    const keys = await db
      .select({
        id: apiKeys.id,
        nom: apiKeys.nom,
        keyPrefix: apiKeys.keyPrefix,
        permissions: apiKeys.permissions,
        ipAllowlist: apiKeys.ipAllowlist,
        lastUsedAt: apiKeys.lastUsedAt,
        expiresAt: apiKeys.expiresAt,
        actif: apiKeys.actif,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.entrepriseId, req.entrepriseId))
      .orderBy(desc(apiKeys.createdAt));
    res.json({ success: true, data: keys });
  } catch (error) {
    console.error('Erreur GET /api/integrations/api-keys:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/api-keys', async (req, res) => {
  try {
    const { nom, ipAllowlist, expiresAt } = req.body;
    const permissions = normalizePermissions(req.body.permissions);
    if (!nom || !String(nom).trim()) {
      return res.status(400).json({ success: false, error: 'Le nom est requis' });
    }
    if (expiresAt && Number.isNaN(Date.parse(expiresAt))) {
      return res.status(400).json({ success: false, error: 'Date d’expiration invalide' });
    }
    const { fullKey, prefix, hash } = generateApiKey();
    const [newKey] = await db.insert(apiKeys).values({
      entrepriseId: req.entrepriseId,
      nom: String(nom).trim(),
      keyHash: hash,
      keyPrefix: prefix,
      permissions,
      ipAllowlist: Array.isArray(ipAllowlist) && ipAllowlist.length ? ipAllowlist : null,
      expiresAt: expiresAt ? new Date(expiresAt) : null,
      createdBy: req.userId,
    }).returning();
    await logAudit({
      ...extractAuditInfo(req),
      action: 'CREATE', table: 'api_keys', recordId: newKey.id,
      newValues: { nom, permissions },
    });
    res.json({
      success: true,
      data: {
        id: newKey.id, nom, apiKey: fullKey, prefix, permissions,
        message: 'Conservez cette clé précieusement, elle ne sera plus affichée.',
      },
    });
  } catch (error) {
    console.error('Erreur POST /api/integrations/api-keys:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/api-keys/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const deleted = await db.delete(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.entrepriseId, req.entrepriseId)))
      .returning({ id: apiKeys.id });
    if (!deleted.length) {
      return res.status(404).json({ success: false, error: 'Clé non trouvée' });
    }
    await logAudit({
      ...extractAuditInfo(req),
      action: 'DELETE', table: 'api_keys', recordId: id,
    });
    res.json({ success: true, message: 'Clé API révoquée et supprimée' });
  } catch (error) {
    console.error('Erreur DELETE /api/integrations/api-keys:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/api-keys/:id/toggle', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [key] = await db.select().from(apiKeys)
      .where(and(eq(apiKeys.id, id), eq(apiKeys.entrepriseId, req.entrepriseId)));
    if (!key) return res.status(404).json({ success: false, error: 'Clé non trouvée' });
    await db.update(apiKeys).set({ actif: !key.actif })
      .where(and(eq(apiKeys.id, id), eq(apiKeys.entrepriseId, req.entrepriseId)));
    res.json({ success: true, actif: !key.actif });
  } catch (error) {
    console.error('Erreur PUT /api/integrations/api-keys/:id/toggle:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// WEBHOOKS
// ==========================================

function publicWebhook(webhook) {
  const { secret, ...rest } = webhook;
  return rest;
}

function cleanEvents(evenements) {
  const list = Array.isArray(evenements) ? evenements : [];
  return [...new Set(list.filter(e => AVAILABLE_EVENTS.includes(e)))];
}

router.get('/webhooks', async (req, res) => {
  try {
    const webhooks = await db.select()
      .from(webhookSubscriptions)
      .where(eq(webhookSubscriptions.entrepriseId, req.entrepriseId))
      .orderBy(desc(webhookSubscriptions.createdAt));
    res.json({
      success: true,
      data: webhooks.map(publicWebhook),
      availableEvents: AVAILABLE_EVENTS,
    });
  } catch (error) {
    console.error('Erreur GET /api/integrations/webhooks:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/webhooks', async (req, res) => {
  try {
    const { nom, url } = req.body;
    const evenements = cleanEvents(req.body.evenements);
    if (!nom || !url) {
      return res.status(400).json({ success: false, error: 'Nom et URL requis' });
    }
    const validation = validateWebhookUrl(url);
    if (!validation.ok) {
      return res.status(400).json({ success: false, error: validation.error });
    }
    if (!evenements.length) {
      return res.status(400).json({ success: false, error: 'Choisissez au moins un événement valide' });
    }
    const plaintextSecret = generateWebhookSecret();
    const [webhook] = await db.insert(webhookSubscriptions).values({
      entrepriseId: req.entrepriseId,
      nom: String(nom).trim(),
      url: validation.url,
      secret: encryptSecret(plaintextSecret),
      evenements,
    }).returning();
    await logAudit({
      ...extractAuditInfo(req),
      action: 'CREATE', table: 'webhook_subscriptions', recordId: webhook.id,
      newValues: { nom, url: validation.url, evenements },
    });
    res.json({
      success: true,
      data: {
        ...publicWebhook(webhook),
        secret: plaintextSecret,
        message: 'IMPORTANT: Conservez ce secret maintenant - il ne sera plus jamais affiché.',
      },
    });
  } catch (error) {
    console.error('Erreur POST /api/integrations/webhooks:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.put('/webhooks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { nom, url, actif } = req.body;
    const updateData = { updatedAt: new Date() };
    if (nom) updateData.nom = String(nom).trim();
    if (url) {
      const validation = validateWebhookUrl(url);
      if (!validation.ok) return res.status(400).json({ success: false, error: validation.error });
      updateData.url = validation.url;
    }
    if (req.body.evenements !== undefined) {
      const evenements = cleanEvents(req.body.evenements);
      if (!evenements.length) {
        return res.status(400).json({ success: false, error: 'Choisissez au moins un événement valide' });
      }
      updateData.evenements = evenements;
    }
    if (typeof actif === 'boolean') updateData.actif = actif;
    const updated = await db.update(webhookSubscriptions).set(updateData)
      .where(and(
        eq(webhookSubscriptions.id, id),
        eq(webhookSubscriptions.entrepriseId, req.entrepriseId),
      )).returning({ id: webhookSubscriptions.id });
    if (!updated.length) {
      return res.status(404).json({ success: false, error: 'Webhook non trouvé' });
    }
    res.json({ success: true, message: 'Webhook mis à jour' });
  } catch (error) {
    console.error('Erreur PUT /api/integrations/webhooks/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/webhooks/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [webhook] = await db.select({ id: webhookSubscriptions.id })
      .from(webhookSubscriptions)
      .where(and(
        eq(webhookSubscriptions.id, id),
        eq(webhookSubscriptions.entrepriseId, req.entrepriseId),
      ));
    if (!webhook) return res.status(404).json({ success: false, error: 'Webhook non trouvé' });
    await db.delete(webhookDeliveries).where(eq(webhookDeliveries.subscriptionId, id));
    await db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.id, id));
    res.json({ success: true, message: 'Webhook supprimé' });
  } catch (error) {
    console.error('Erreur DELETE /api/integrations/webhooks/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

async function ownedWebhook(req, id) {
  const [webhook] = await db.select()
    .from(webhookSubscriptions)
    .where(and(
      eq(webhookSubscriptions.id, id),
      eq(webhookSubscriptions.entrepriseId, req.entrepriseId),
    ));
  return webhook || null;
}

router.get('/webhooks/:id/deliveries', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!await ownedWebhook(req, id)) {
      return res.status(404).json({ success: false, error: 'Webhook non trouvé' });
    }
    const deliveries = await db.select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.subscriptionId, id))
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(50);
    res.json({ success: true, data: deliveries });
  } catch (error) {
    console.error('Erreur GET /api/integrations/webhooks/:id/deliveries:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/webhooks/:id/test', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const webhook = await ownedWebhook(req, id);
    if (!webhook) return res.status(404).json({ success: false, error: 'Webhook non trouvé' });
    // Émission réelle signée et journalisée, limitée à cet abonnement :
    // on réutilise le moteur d'émission en ciblant un événement de test
    // via une livraison directe.
    const payload = {
      event: 'test.ping',
      entrepriseId: req.entrepriseId,
      occurredAt: new Date().toISOString(),
      data: { message: 'Test de connexion depuis ComptaOrion' },
    };
    const payloadString = JSON.stringify(payload);
    const { timestamp, signature } = signWebhookPayload(
      payloadString, decryptSecret(webhook.secret),
    );
    const start = Date.now();
    let responseStatus = 0;
    let responseBody = '';
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch(webhook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-ComptaOrion-Signature': signature,
            'X-ComptaOrion-Timestamp': String(timestamp),
            'X-ComptaOrion-Event': 'test.ping',
          },
          body: payloadString,
          signal: controller.signal,
          redirect: 'manual',
        });
        responseStatus = response.status;
        responseBody = (await response.text()).substring(0, 1000);
      } finally { clearTimeout(timer); }
    } catch (fetchError) {
      responseBody = String(fetchError?.message || fetchError).substring(0, 1000);
    }
    const durationMs = Date.now() - start;
    const success = responseStatus >= 200 && responseStatus < 300;
    await db.insert(webhookDeliveries).values({
      subscriptionId: id,
      evenement: 'test.ping',
      payload,
      responseStatus,
      responseBody,
      durationMs,
      tentative: 1,
      statut: success ? 'success' : 'failed',
    });
    await db.update(webhookSubscriptions).set({
      lastDeliveryAt: new Date(),
      lastDeliveryStatus: success ? 'success' : 'failed',
      updatedAt: new Date(),
    }).where(eq(webhookSubscriptions.id, id));
    res.json({
      success,
      data: { responseStatus, durationMs, responseBody: responseBody.substring(0, 500) },
    });
  } catch (error) {
    console.error('Erreur POST /api/integrations/webhooks/:id/test:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Réessai manuel d'une livraison en échec (journal conservé).
router.post('/webhooks/deliveries/:deliveryId/retry', async (req, res) => {
  try {
    const deliveryId = parseInt(req.params.deliveryId);
    const [delivery] = await db.select().from(webhookDeliveries)
      .where(eq(webhookDeliveries.id, deliveryId)).limit(1);
    if (!delivery || !await ownedWebhook(req, delivery.subscriptionId)) {
      return res.status(404).json({ success: false, error: 'Livraison non trouvée' });
    }
    const result = await processWebhookRetries({ deliveryId });
    res.json({ success: true, data: result });
  } catch (error) {
    console.error('Erreur réessai livraison webhook:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// EXPORTS DE DONNÉES
// ==========================================

router.get('/export/domains', async (req, res) => {
  res.json({
    success: true,
    data: Object.entries(EXPORT_DOMAINS).map(([key, val]) => ({ id: key, name: val.name })),
  });
});

router.get('/export-all', async (req, res) => {
  try {
    const fullExport = await buildFullExport(req.entrepriseId, ['all']);
    const count = Object.values(fullExport.domains)
      .reduce((sum, arr) => sum + arr.length, 0);
    await db.insert(exportHistory).values({
      entrepriseId: req.entrepriseId,
      userId: req.userId,
      domaine: 'all',
      format: 'json',
      nombreEnregistrements: count,
      ipAddress: req.ip,
    });
    await logAudit({
      ...extractAuditInfo(req),
      action: 'EXPORT', table: 'all_domains', newValues: { count },
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition',
      `attachment; filename="comptaorion_backup_${new Date().toISOString().split('T')[0]}.json"`);
    res.json(fullExport);
  } catch (error) {
    console.error('Erreur GET /api/integrations/export-all:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/export/:domain', async (req, res) => {
  try {
    const { domain } = req.params;
    const { format = 'json' } = req.query;
    if (!EXPORT_DOMAINS[domain]) {
      return res.status(400).json({ success: false, error: 'Domaine invalide' });
    }
    const table = EXPORT_DOMAINS[domain].table;
    const data = table.entrepriseId
      ? await db.select().from(table)
        .where(eq(table.entrepriseId, req.entrepriseId))
        .orderBy(desc(table.id))
      : [];
    await db.insert(exportHistory).values({
      entrepriseId: req.entrepriseId,
      userId: req.userId,
      domaine: domain,
      format,
      nombreEnregistrements: data.length,
      ipAddress: req.ip,
    });
    await logAudit({
      ...extractAuditInfo(req),
      action: 'EXPORT', table: domain, newValues: { format, count: data.length },
    });
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition',
        `attachment; filename="${domain}_export_${new Date().toISOString().split('T')[0]}.csv"`);
      if (!data.length) return res.send('');
      const headers = Object.keys(data[0]);
      const rows = [headers.join(',')];
      for (const row of data) {
        rows.push(headers.map(h => {
          const val = row[h];
          if (val === null || val === undefined) return '""';
          const text = typeof val === 'object' ? JSON.stringify(val) : String(val);
          return `"${text.replace(/"/g, '""')}"`;
        }).join(','));
      }
      return res.send(rows.join('\n'));
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition',
      `attachment; filename="${domain}_export_${new Date().toISOString().split('T')[0]}.json"`);
    return res.json({
      success: true,
      exportedAt: new Date().toISOString(),
      domain: EXPORT_DOMAINS[domain].name,
      count: data.length,
      data,
    });
  } catch (error) {
    console.error(`Erreur GET /api/integrations/export/${req.params.domain}:`, error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/export-history', async (req, res) => {
  try {
    const history = await db.select()
      .from(exportHistory)
      .where(eq(exportHistory.entrepriseId, req.entrepriseId))
      .orderBy(desc(exportHistory.createdAt))
      .limit(50);
    res.json({ success: true, data: history });
  } catch (error) {
    console.error('Erreur GET /api/integrations/export-history:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ==========================================
// SAUVEGARDES PROGRAMMÉES
// ==========================================

router.get('/backup-configs', async (req, res) => {
  try {
    const configs = await db.select()
      .from(backupConfigs)
      .where(eq(backupConfigs.entrepriseId, req.entrepriseId))
      .orderBy(desc(backupConfigs.createdAt));
    res.json({ success: true, data: configs });
  } catch (error) {
    console.error('Erreur GET /api/integrations/backup-configs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/backup-configs', async (req, res) => {
  try {
    const {
      nom, frequence = 'weekly', heureExecution = '02:00',
      domainesInclus = ['all'], retentionCopies = 7,
    } = req.body;
    if (!nom || !String(nom).trim()) {
      return res.status(400).json({ success: false, error: 'Le nom est requis' });
    }
    if (!['daily', 'weekly', 'monthly'].includes(frequence)) {
      return res.status(400).json({ success: false, error: 'Fréquence invalide (daily, weekly, monthly)' });
    }
    const retention = Math.min(90, Math.max(1, Number(retentionCopies) || 7));
    const domaines = Array.isArray(domainesInclus) && domainesInclus.length
      ? domainesInclus.filter(d => d === 'all' || EXPORT_DOMAINS[d])
      : ['all'];
    const [config] = await db.insert(backupConfigs).values({
      entrepriseId: req.entrepriseId,
      nom: String(nom).trim(),
      // Destination réelle : stockage privé ComptaOrion, téléchargeable
      // par l'admin de l'entreprise. Aucune URL externe de destination.
      destination: 'comptaorion',
      configDestination: {},
      format: 'json',
      frequence,
      heureExecution,
      domainesInclus: domaines.length ? domaines : ['all'],
      chiffrement: true,
      retentionCopies: retention,
      prochainBackup: nextBackupDate(frequence),
    }).returning();
    await logAudit({
      ...extractAuditInfo(req),
      action: 'CREATE', table: 'backup_configs', recordId: config.id,
      newValues: { nom, frequence, retentionCopies: retention },
    });
    res.json({ success: true, data: config });
  } catch (error) {
    console.error('Erreur POST /api/integrations/backup-configs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.delete('/backup-configs/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const deleted = await db.delete(backupConfigs)
      .where(and(
        eq(backupConfigs.id, id),
        eq(backupConfigs.entrepriseId, req.entrepriseId),
      )).returning({ id: backupConfigs.id });
    if (!deleted.length) {
      return res.status(404).json({ success: false, error: 'Configuration non trouvée' });
    }
    res.json({ success: true, message: 'Configuration supprimée' });
  } catch (error) {
    console.error('Erreur DELETE /api/integrations/backup-configs/:id:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Exécution immédiate d'une configuration (ou sauvegarde manuelle complète).
router.post('/backup-configs/:id/run', async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const [config] = await db.select().from(backupConfigs)
      .where(and(
        eq(backupConfigs.id, id),
        eq(backupConfigs.entrepriseId, req.entrepriseId),
      ));
    if (!config) {
      return res.status(404).json({ success: false, error: 'Configuration non trouvée' });
    }
    const job = await runBackup({
      entrepriseId: req.entrepriseId, config, type: 'manual',
    });
    await db.update(backupConfigs).set({
      dernierBackup: new Date(),
      prochainBackup: nextBackupDate(config.frequence),
      updatedAt: new Date(),
    }).where(eq(backupConfigs.id, id));
    const { storageKey, ...publicJob } = job;
    res.json({ success: true, data: publicJob });
  } catch (error) {
    console.error('Erreur exécution sauvegarde:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.post('/backup-now', async (req, res) => {
  try {
    const job = await runBackup({ entrepriseId: req.entrepriseId, type: 'manual' });
    const { storageKey, ...publicJob } = job;
    res.json({ success: true, data: publicJob });
  } catch (error) {
    console.error('Erreur sauvegarde manuelle:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

router.get('/backup-jobs', async (req, res) => {
  try {
    const jobs = await db.select()
      .from(backupJobs)
      .where(eq(backupJobs.entrepriseId, req.entrepriseId))
      .orderBy(desc(backupJobs.createdAt))
      .limit(20);
    res.json({
      success: true,
      data: jobs.map(({ storageKey, ...job }) => job),
    });
  } catch (error) {
    console.error('Erreur GET /api/integrations/backup-jobs:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Téléchargement authentifié, cloisonné par entreprise : le fichier n'est
// jamais servi par URL publique.
router.get('/backup-jobs/:id/download', async (req, res) => {
  try {
    const result = await downloadBackupJob(req.entrepriseId, parseInt(req.params.id));
    if (!result) {
      return res.status(404).json({ success: false, error: 'Sauvegarde non trouvée' });
    }
    await logAudit({
      ...extractAuditInfo(req),
      action: 'EXPORT', table: 'backup_jobs', recordId: result.job.id,
      newValues: { download: true },
    });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition',
      `attachment; filename="comptaorion_sauvegarde_${result.job.id}.json"`);
    res.setHeader('X-Backup-Checksum', result.job.checksum || '');
    return res.send(result.buffer);
  } catch (error) {
    console.error('Erreur téléchargement sauvegarde:', error);
    return res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
