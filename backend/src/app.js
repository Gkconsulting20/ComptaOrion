import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.js';
import clientsRoutes from './routes/clients.js';
import produitsRoutes from './routes/produits.js';
import stockRoutes from './routes/stock.js';
import devisRoutes from './routes/devis.js';
import facturesRoutes from './routes/factures.js';
import parametresRoutes from './routes/parametres.js';
import fournisseursRoutes from './routes/fournisseurs.js';
import commandesAchatRoutes from './routes/commandes-achat.js';
import receptionsRoutes from './routes/receptions.js';
import achatsRoutes from './routes/achats.js';
import dashboardRoutes from './routes/dashboard.js';
import authSecurityRoutes from './routes/auth-security.js';
import saasAdminRoutes from './routes/saas-admin.js';
import dépensesRoutes from './routes/dépenses.js';
import comptabiliteRoutes from './routes/comptabilite.js';
import tresorerieRoutes from './routes/tresorerie.js';
import auditLogsRoutes from './routes/audit-logs.js';
import bonsLivraisonRoutes from './routes/bons-livraison.js';
import uploadRoutes from './routes/upload.js';
import ecrituresRecurrentesRoutes from './routes/ecritures-recurrentes.js';
import iaAssistantRoutes from './routes/ia-assistant.js';
import publicInscriptionRoutes from './routes/public-inscription.js';
import publicDemoRoutes from './routes/public-demo.js';
import publicFactureRoutes from './routes/public-facture.js';
import commercialPortalRoutes from './routes/commercial-portal.js';
import impotsRoutes from './routes/impots.js';
import integrationsRoutes from './routes/integrations.js';
import externalApiRoutes from './routes/external-api.js';
import { emitWebhookEvent } from './services/integrations.js';
import importRoutes from './routes/import.js';
import devisesRoutes from './routes/devises.js';
import associationAccountingRoutes from './routes/association-accounting.js';
import paieRoutes from './routes/paie.js';
import { authMiddleware, entrepriseIsolation, saasAdminOnly, requireRole } from './auth.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import { tenantAccessControl } from './middleware/tenant-access.js';
import { demoReadOnlyGuard } from './middleware/demo-readonly.js';
import { createTenantMiddleware } from './utils/rlsPolicies.js';
import userManagementRoutes from './routes/user-management.js';
import {
  companyAccountantInvitationRoutes,
  publicAccountantInvitationRoutes,
} from './routes/accountant-invitations.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = process.env.RUNTIME_CLOUDFLARE === 'true'
  ? '/bundle/backend/src/app.js' : fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const AI_ENABLED = process.env.AI_ENABLED === 'true';

app.use(cors());

// Configurer express.json() pour capturer le body brut (nécessaire pour vérification signature FedaPay)
app.use(express.json({
  // 4 Mo : le logo optionnel d'inscription voyage en data URL
  // (image PNG/JPEG de 2 Mo max, validée côté serveur).
  limit: '4mb',
  verify: (req, res, buf) => {
    // Stocker le body brut pour la vérification de signature HMAC
    req.rawBody = buf.toString('utf8');
  }
}));

if (process.env.RUNTIME_CLOUDFLARE !== 'true') {
  app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
}

// Routes d'authentification (publiques - pas de middleware)
app.use('/api/auth', authRoutes);
app.use('/api/auth-security', authSecurityRoutes);

// Routes publiques d'inscription (pas d'authentification requise)
app.use('/api/public', publicInscriptionRoutes);
app.use('/api/public', publicAccountantInvitationRoutes);
// Démonstration publique : POST /api/public/demo (sans auth) ; reset/quit
// protégés par authMiddleware dans le routeur lui-même.
app.use('/api/public', publicDemoRoutes);
// Facture partagée par lien sécurisé : GET /api/public/factures/partage/:token
// (sans auth — le jeton est l'autorisation, une seule facture, 30 jours).
app.use('/api/public', publicFactureRoutes);

// API externe par clé API cloisonnée par entreprise (Intégrations,
// 20 déc. 2026) : authentification propre, avant le JWT utilisateur.
app.use('/api/external/v1', externalApiRoutes);

// Espace commercial (authentification séparée via JWT commercial)
app.use('/api/commercial', commercialPortalRoutes);

// Route de santé (publique)
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'ComptaOrion serveur opérationnel' });
});

// ===============================================
// MIDDLEWARE GLOBAL POUR TOUTES LES ROUTES PROTÉGÉES
// ===============================================
// Toutes les routes après ce point nécessitent une authentification
// et sont automatiquement filtrées par entreprise

// ===============================================
// ROUTES SAAS ADMIN (protégées par JWT + role admin uniquement)
// ===============================================
// Note: SaaS Admin routes sont montées AVANT entrepriseIsolation car elles
// gèrent des données globales (tous clients, tous commerciaux) et non isolées par entreprise
app.use('/api/saas-admin', authMiddleware, saasAdminOnly,
  createTenantMiddleware({ platformAdmin: true }), saasAdminRoutes);

// L'isolation RLS est optionnelle : lorsqu'elle est activée, le contexte
// tenant est fixé dans une transaction qui couvre toute la requête protégée.
// demoReadOnlyGuard : démo figée en lecture seule (Cap, 11 déc. 2026) —
// un visiteur de la démo ne peut modifier aucune donnée partagée.
app.use('/api', authMiddleware, entrepriseIsolation, createTenantMiddleware(), tenantAccessControl, demoReadOnlyGuard, idempotencyMiddleware);

// Événements métier vers les webhooks signés des entreprises (Intégrations,
// 20 déc. 2026) : émission après succès de l'opération, journalisée avec
// réessais par le cron ; un échec webhook ne bloque jamais l'opération.
const WEBHOOK_EVENT_ROUTES = [
  { method: 'POST', pattern: /^\/api\/clients$/, event: 'client.created' },
  { method: 'PUT', pattern: /^\/api\/clients\/\d+$/, event: 'client.updated' },
  { method: 'POST', pattern: /^\/api\/fournisseurs$/, event: 'fournisseur.created' },
  { method: 'PUT', pattern: /^\/api\/fournisseurs\/\d+$/, event: 'fournisseur.updated' },
  { method: 'POST', pattern: /^\/api\/factures$/, event: 'facture.created' },
  { method: 'POST', pattern: /^\/api\/factures\/\d+\/paiement$/, event: 'paiement.received' },
  { method: 'POST', pattern: /^\/api\/factures\/\d+\/send-email$/, event: 'facture.sent' },
];
app.use('/api', (req, res, next) => {
  const match = WEBHOOK_EVENT_ROUTES.find(
    r => r.method === req.method && r.pattern.test((req.originalUrl || req.path).split('?')[0]),
  );
  if (!match || !req.entrepriseId) return next();
  const originalJson = res.json.bind(res);
  let emitted = false;
  res.json = (body) => {
    if (!emitted && res.statusCode >= 200 && res.statusCode < 300
      && body && body.success !== false) {
      emitted = true;
      const data = body.data ?? body.client ?? body.facture ?? body.fournisseur ?? {};
      const safeData = (data && typeof data === 'object' && !Array.isArray(data))
        ? Object.fromEntries(Object.entries(data).filter(
          ([k]) => !/password|secret|token|hash/i.test(k),
        ).slice(0, 40))
        : {};
      // Émission avant envoi de la réponse : en Workers, un travail après
      // réponse peut être interrompu. Timeout webhook borné à 5 s et
      // seulement si l'entreprise a des abonnements actifs.
      emitWebhookEvent(req.entrepriseId, match.event, safeData)
        .catch(() => {})
        .finally(() => originalJson(body));
      return res;
    }
    return originalJson(body);
  };
  return next();
});
app.use('/api/user-management', userManagementRoutes);
app.use('/api/accountant-invitations', companyAccountantInvitationRoutes);
app.use('/api/associations', associationAccountingRoutes);
// Module Paie togolaise (Premium, 12 déc. 2026) — garde forfait dans le routeur.
app.use('/api/paie', paieRoutes);

// ===============================================
// ROUTES CRUD DES MODULES
// ===============================================

// Dashboard (protégé par authentification)
app.use('/api/dashboard', dashboardRoutes);

// Module Clients
app.use('/api/clients', clientsRoutes);

// Module Produits & Stock
app.use('/api/produits', produitsRoutes);
app.use('/api/stock', stockRoutes);

// Module Devis (Quotes)
app.use('/api/devis', devisRoutes);

// Module Factures (Invoices)
app.use('/api/factures', facturesRoutes);

// Module Bons de Livraison
app.use('/api/bons-livraison', bonsLivraisonRoutes);

// Module Paramètres & Configuration
app.use('/api/parametres', parametresRoutes);

// Upload de fichiers
app.use('/api/upload', uploadRoutes);

// Dashboard

// Module Dépenses
app.use('/api/depenses', dépensesRoutes);

// Module Comptabilité Générale
app.use('/api/comptabilite', comptabiliteRoutes);
app.use('/api/ecritures-recurrentes', ecrituresRecurrentesRoutes);

// Module Trésorerie
app.use('/api/tresorerie', tresorerieRoutes);
app.use('/api/audit-logs', auditLogsRoutes);

// Module Fournisseurs & Achats
app.use('/api/fournisseurs', fournisseursRoutes);
app.use('/api/commandes-achat', commandesAchatRoutes);
app.use('/api/receptions', receptionsRoutes);
app.use('/api/achats', achatsRoutes);

// Module Assistant IA
app.use('/api/ia', iaAssistantRoutes);

// Module Impôts & Taxes
app.use('/api/impots', impotsRoutes);

// Module Intégrations & Sauvegardes
app.use('/api/integrations', requireRole('admin'), integrationsRoutes);

// Module Import de données externes (QuickBooks, Sage, etc.)
app.use('/api/import', importRoutes);
app.use('/api/devises', devisesRoutes);

// ===============================================
// ROUTE INFO API
// ===============================================
app.get('/api', (req, res) => {
  res.json({ 
    nom: 'ComptaOrion API',
    version: '2.0.0',
    description: 'Solution de gestion d\'entreprise professionnelle',
    entrepriseId: req.entrepriseId,
    modules: [
      'Tableau de bord',
      'Gestion clients',
      'Gestion fournisseurs',
      'Gestion de trésorerie',
      'Gestion de stock',
      'Comptabilité complète',
      ...(AI_ENABLED ? ['Assistant IA'] : [])
    ]
  });
});

// ===============================================
// SPA FALLBACK POUR PRODUCTION
// ===============================================
// Servir les fichiers statiques du frontend buildé
const frontendDistPath = path.join(__dirname, '../../frontend/dist');
if (process.env.RUNTIME_CLOUDFLARE !== 'true') {
  app.use(express.static(frontendDistPath));
}

// Fallback SPA : toutes les routes non-API retournent index.html
app.get('*', (req, res) => {
  if (process.env.RUNTIME_CLOUDFLARE === 'true') {
    return res.status(404).json({ error: 'Route introuvable' });
  }
  // Ne pas intercepter les routes API
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'Route non trouvée' });
  }
  res.sendFile(path.join(frontendDistPath, 'index.html'));
});

export default app;
