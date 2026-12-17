// Démo figée en lecture seule (décision de Cap, 11 déc. 2026).
//
// La démo fixe est une entreprise de démonstration aux données FIGÉES,
// pas une entreprise de test dynamique : un visiteur peut tout consulter
// (tableau de bord, ventes, achats, stock, trésorerie, rapports…), mais
// aucune écriture ne doit modifier durablement les données partagées.
// Avant ce garde, demoGuard.js ne bloquait que les invitations comptable,
// les uploads et les e-mails : un visiteur pouvait créer/modifier/supprimer
// des écritures, produits ou paramètres, visibles par tous jusqu'au reset
// nocturne.
//
// Règle : pour une entreprise démo, seules les méthodes de lecture
// (GET/HEAD/OPTIONS) passent, plus une courte liste d'endpoints POST qui
// ne font que calculer/générer un état sans rien enregistrer. Tout le
// reste reçoit un 403 explicite. Le reset nocturne n'est pas concerné :
// il passe par le script backend/scripts/reset-fixed-demo.js, pas par l'API.
import { isDemoEntreprise, DEMO_BLOCKED_MESSAGE } from '../services/demoGuard.js';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// POST en lecture seule : calculs et générations d'états, sans écriture
// en base et sans envoi d'e-mail (les variantes /email restent bloquées).
export const DEMO_READONLY_POST_PATHS = new Set([
  '/api/clients/etat-compte',
  '/api/fournisseurs/etat-compte',
  '/api/clients/prix-produits/calculer',
  '/api/devises/convertir',
  '/api/ia/chat',
  '/api/impots/parametres/tester-connexion',
  // Calcul paie pur (aucune écriture) : simulation visible en démo.
  '/api/paie/calculer',
]);

export function createDemoReadOnlyGuard(checkIsDemo = isDemoEntreprise) {
  return async function demoReadOnlyGuard(req, res, next) {
    try {
      if (READ_METHODS.has(req.method)) return next();
      const pathname = req.originalUrl?.split('?')[0] || req.path;
      if (req.method === 'POST' && DEMO_READONLY_POST_PATHS.has(pathname)) return next();
      const entrepriseId = Number(req.entrepriseId ?? req.user?.entrepriseId);
      if (!Number.isSafeInteger(entrepriseId) || entrepriseId <= 0) return next();
      // tenantAccessControl a déjà lu is_demo dans sa requête d’accès (même
      // fraîcheur, un aller-retour Neon en moins par écriture). Repli sur la
      // lecture directe si le garde est utilisé sans ce middleware.
      const isDemo = typeof req.entrepriseMeta?.isDemo === 'boolean'
        ? req.entrepriseMeta.isDemo
        : await checkIsDemo(entrepriseId);
      if (isDemo) {
        return res.status(403).json({ error: DEMO_BLOCKED_MESSAGE });
      }
      return next();
    } catch (error) {
      console.error('Erreur du garde démo lecture seule:', error);
      return res.status(503).json({ error: 'Impossible de vérifier vos autorisations pour le moment.' });
    }
  };
}

export const demoReadOnlyGuard = createDemoReadOnlyGuard();
