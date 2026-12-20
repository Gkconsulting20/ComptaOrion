// API externe ComptaOrion (20 déc. 2026) : accès par clé API cloisonnée
// par entreprise, permissions read/write, révocation et expiration
// appliquées par apiKeyAuth. Aucune donnée d'une autre entreprise.
import express from 'express';
import { db } from '../db.js';
import { clients, fournisseurs, factures, produits, ecritures } from '../schema.js';
import { eq, desc } from 'drizzle-orm';
import { apiKeyAuth, emitWebhookEvent } from '../services/integrations.js';

const router = express.Router();

function listHandler(table) {
  return async (req, res) => {
    try {
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
      const rows = await db.select().from(table)
        .where(eq(table.entrepriseId, req.entrepriseId))
        .orderBy(desc(table.id))
        .limit(limit);
      res.json({ success: true, count: rows.length, data: rows });
    } catch (error) {
      console.error('Erreur API externe:', error);
      res.status(500).json({ success: false, error: 'Erreur interne' });
    }
  };
}

router.get('/ping', apiKeyAuth('read'), (req, res) => {
  res.json({
    success: true,
    entrepriseId: req.entrepriseId,
    permissions: req.apiKeyPermissions,
    message: 'Clé API valide',
  });
});

router.get('/clients', apiKeyAuth('read'), listHandler(clients));
router.get('/fournisseurs', apiKeyAuth('read'), listHandler(fournisseurs));
router.get('/factures', apiKeyAuth('read'), listHandler(factures));
router.get('/produits', apiKeyAuth('read'), listHandler(produits));
router.get('/ecritures', apiKeyAuth('read'), listHandler(ecritures));

router.post('/clients', apiKeyAuth('write'), async (req, res) => {
  try {
    const { nom, email, telephone, adresse, ville, pays } = req.body || {};
    if (!nom || !String(nom).trim()) {
      return res.status(400).json({ success: false, error: 'Le nom du client est obligatoire' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Format d’email invalide' });
    }
    const [created] = await db.insert(clients).values({
      entrepriseId: req.entrepriseId,
      nom: String(nom).trim(),
      email: email || null,
      telephone: telephone || null,
      adresse: adresse || null,
      ville: ville || null,
      pays: pays || null,
    }).returning();
    await emitWebhookEvent(req.entrepriseId, 'client.created', {
      id: created.id, nom: created.nom, source: 'api',
    });
    return res.status(201).json({ success: true, data: created });
  } catch (error) {
    console.error('Erreur API externe POST /clients:', error);
    return res.status(500).json({ success: false, error: 'Erreur interne' });
  }
});

export default router;
