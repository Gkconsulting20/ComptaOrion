import { httpServerHandler } from 'cloudflare:node';
import app from '../backend/src/app.js';
import { createRequestDatabase } from '../backend/src/db.js';
import { runtimeContext } from '../backend/src/runtime-context.js';
import { purgeExpiredTrials } from '../backend/src/services/trialLifecycle.js';
import { executerRelancesQuotidiennes } from '../backend/src/services/relancesClients.js';
import { runScheduledBackups, processWebhookRetries } from '../backend/src/services/integrations.js';

// Pool Neon PAR REQUÊTE (corrigé le 12 déc. 2026). La réutilisation
// du pool entre requêtes (28 nov.) est interdite par Cloudflare
// Workers : un client WebSocket créé dans le contexte d'une requête
// ne peut pas servir une autre requête (« Cannot perform I/O on
// behalf of a different request », erreur 1101 intermittente sur
// ~1 requête API sur 2, constatée en direct le 12 déc. : module
// paie qui ne s'ouvre pas, validation impossible). Chaque requête
// crée donc son pool et le ferme après la réponse. Le cron garde
// son propre pool frais (créé + fermé à chaque exécution).
// Correctif durable possible plus tard : binding Hyperdrive.

app.listen(3000);
const server = httpServerHandler({ port: 3000 });

export default {
  // Cron quotidien 03:00 UTC (triggers.crons dans wrangler.jsonc) :
  // purge des essais expirés non convertis (30 j d'essai + 30 j de blocage),
  // des démos de plus de 7 jours et des comptes jamais vérifiés (e-mail
  // non vérifié après 7 jours, 28 nov. 2026). Tant que
  // trial_purge_enabled = false en base (défaut), le run est un dry-run :
  // sélection + journalisation, aucune suppression réelle.
  // Voir services/trialLifecycle.js.
  async scheduled(event, env, ctx) {
    const connectionString = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
    if (!connectionString) {
      console.error('Purge cron impossible : DATABASE_URL absente.');
      return;
    }
    // Le service courriel lit MAKE_WEBHOOK_URL dans process.env : en cron,
    // le secret arrive par env (pas de requête HTTP pour l'injecter).
    if (env.MAKE_WEBHOOK_URL && !process.env.MAKE_WEBHOOK_URL) {
      process.env.MAKE_WEBHOOK_URL = env.MAKE_WEBHOOK_URL;
    }
    const database = createRequestDatabase(connectionString);
    ctx.waitUntil((async () => {
      try {
        await runtimeContext.run({ ...database, uploads: env.UPLOADS }, async () => {
          const summary = await purgeExpiredTrials({
            deletedBy: 'systeme:cron-03h00',
            uploads: env.UPLOADS || null,
          });
          console.log('Purge quotidienne terminée:', JSON.stringify(summary));
          // Relances clients automatiques (lot 6, 16 déc. 2026) : après la
          // purge, toutes entreprises actives hors démos, échec d'une
          // entreprise sans bloquer les autres (géré dans le service).
          try {
            const relances = await executerRelancesQuotidiennes();
            console.log('Relances clients quotidiennes terminées:', JSON.stringify(relances));
          } catch (error) {
            console.error('Relances clients quotidiennes échouées:', error);
          }
          // Intégrations (20 déc. 2026) : sauvegardes programmées dues et
          // réessais des livraisons webhook en échec, chaque entreprise
          // isolée, échec sans bloquer le reste du cron.
          try {
            const backups = await runScheduledBackups();
            console.log('Sauvegardes programmées terminées:', JSON.stringify(backups));
          } catch (error) {
            console.error('Sauvegardes programmées échouées:', error);
          }
          try {
            const retries = await processWebhookRetries();
            console.log('Réessais webhooks terminés:', JSON.stringify(retries));
          } catch (error) {
            console.error('Réessais webhooks échoués:', error);
          }
        });
      } catch (error) {
        console.error('Purge quotidienne échouée:', error);
      } finally {
        await database.pool.end();
      }
    })());
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/uploads/')) {
      if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
      const key = url.pathname.slice('/uploads/'.length);
      // Only public branding files are served without a session, never backups.
      if (!/^logos\/entreprise-\d+-logo-[a-zA-Z0-9-]+\.(png|jpe?g|gif|svg)$/.test(key)) {
        return new Response('Introuvable', { status: 404 });
      }
      const object = await env.UPLOADS.get(key);
      if (!object) return new Response('Introuvable', { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set('X-Content-Type-Options', 'nosniff');
      headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
      headers.set('ETag', object.httpEtag);
      return new Response(request.method === 'HEAD' ? null : object.body, { headers });
    }
    if (url.pathname === '/lite' || url.pathname.startsWith('/lite/')) {
      return new Response('Lite est un projet indépendant.', { status: 410 });
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      // Cache bord (Cache API) pour la seule lecture publique quasi
      // statique : les forfaits. 60 s (en-tête posé par la route), aucune
      // donnée d’entreprise, aucun cookie : la page d’inscription ne paie
      // plus une connexion Neon à chaque visite (vitesse, 16 déc. 2026).
      // Tout le reste de l’API n’est jamais mis en cache.
      const cacheablePlans = request.method === 'GET' && url.pathname === '/api/public/plans';
      const cache = cacheablePlans ? caches.default : null;
      if (cache) {
        const hit = await cache.match(request);
        if (hit) return hit;
      }
      const connectionString = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
      if (!connectionString || !env.JWT_SECRET || !env.JWT_REFRESH_SECRET) {
        return Response.json({ error: 'Configuration serveur incomplète' }, { status: 503 });
      }
      const database = createRequestDatabase(connectionString);
      try {
        const response = await runtimeContext.run({ ...database, uploads: env.UPLOADS }, async () => {
          return await server.fetch(request, env, ctx);
        });
        if (cache && response.status === 200) {
          ctx.waitUntil(cache.put(request, response.clone()).catch(() => { /* cache best-effort */ }));
        }
        return response;
      } finally {
        ctx.waitUntil(database.pool.end().catch(() => { /* pool déjà fermé */ }));
      }
    }
    const assetResponse = await env.ASSETS.fetch(request);
    // Fichier de module périmé après un déploiement (1er janv. 2027) :
    // le repli SPA répondait la page HTML en 200 avec cache immutable
    // d'un an pour un ancien /assets/*.js absent — l'import dynamique
    // échouait et l'écran devenait blanc à chaque changement d'onglet.
    // Un code absent répond maintenant une vraie 404 sans cache, que la
    // récupération côté page transforme en rechargement automatique unique.
    if (
      url.pathname.startsWith('/assets/') &&
      /\.(?:js|mjs|css)$/.test(url.pathname) &&
      /text\/html/i.test(assetResponse.headers.get('Content-Type') || '')
    ) {
      return new Response('Fichier de module périmé ou absent', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return assetResponse;
  },
};
