// Pool de démonstrations instantanées — ComptaOrion.
// Décision de Cap (3 déc. 2026) : la génération à la demande prend ~97 s
// (seed 2025 complet + clôture) ; le visiteur reçoit donc une entreprise
// démo pré-créée, en ~2 s. La génération à la demande reste en repli quand
// le pool est vide.
//
// Règles :
// - Une démo du pool est une démo jetable ordinaire (purge à 7 jours, comme
//   toute démo) ; seul son ATTRIBUTION change. La ligne du pool est
//   supprimée avec l'entreprise (DELETE_STEPS, services/trialLifecycle.js).
// - Une démo `disponible` n'est jamais purgée (listDemoCandidates l'exclut).
// - Attribution atomique : FOR UPDATE SKIP LOCKED sur la plus ancienne
//   ligne `disponible` — deux visiteurs ne reçoivent jamais la même démo.
// - Le remplissage est déclenché par l'admin (route saas-admin) ou le
//   script backend/scripts/refill-demo-pool.js (cron nocturne prévu) :
//   ne jamais lancer deux remplissages en concurrence.
// - La démo pré-créée vieillit en stock : sa date d'expiration d'essai
//   court depuis sa création, pas depuis son attribution. maxAgeDays = 3
//   borne ce vieillissement (rotation des démos trop vieilles).
import { db } from '../db.js';
import { demoPool, entreprises, users } from '../schema.js';
import { eq, sql, and, asc } from 'drizzle-orm';
import { createDemoEnterprise } from './demoSeed.js';
import { deleteEnterpriseData } from './trialLifecycle.js';

export const DEMO_POOL_TARGET = 5;
export const DEMO_POOL_MAX_AGE_DAYS = 3;

/**
 * Attribue la plus ancienne démo disponible du pool, ou null si le pool
 * est vide (la route démo bascule alors sur la génération à la demande).
 * La ligne passe à `attribuee` avec la date et l'IP du visiteur.
 */
export async function assignPooledDemo({ ipAddress, userAgent } = {}) {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT id, entreprise_id AS "entrepriseId", user_id AS "userId"
      FROM demo_pool
      WHERE statut = 'disponible'
      ORDER BY created_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);
    const row = rows.rows?.[0] || rows[0];
    if (!row) return null;
    const [entreprise] = await tx.select().from(entreprises)
      .where(eq(entreprises.id, Number(row.entrepriseId))).limit(1);
    const [user] = await tx.select().from(users)
      .where(eq(users.id, Number(row.userId))).limit(1);
    if (!entreprise || !user) {
      // Ligne orpheline (ne devrait pas arriver : FK + DELETE_STEPS) —
      // on la retire et on signale vide pour laisser le repli agir.
      await tx.delete(demoPool).where(eq(demoPool.id, Number(row.id)));
      return null;
    }
    await tx.update(demoPool).set({
      statut: 'attribuee', attributedAt: new Date(),
      attributedIp: ipAddress ? String(ipAddress).slice(0, 45) : null,
      updatedAt: new Date(),
    }).where(eq(demoPool.id, Number(row.id)));
    return { entreprise, user, pooled: true, poolRowId: Number(row.id) };
  });
}

/** Nombre de démos par statut + âge de la plus ancienne disponible. */
export async function getPoolStatus(executor = db) {
  const result = await executor.execute(sql`
    SELECT statut, COUNT(*)::int AS "nombre",
           MIN(created_at) AS "plusAncienne"
    FROM demo_pool GROUP BY statut
  `);
  const rows = result.rows || result || [];
  const status = { disponible: 0, attribuee: 0 };
  let plusAncienneDisponible = null;
  for (const row of rows) {
    status[row.statut] = Number(row.nombre);
    if (row.statut === 'disponible') plusAncienneDisponible = row.plusAncienne;
  }
  return { ...status, plusAncienneDisponible };
}

/**
 * Remplit le pool jusqu'à `target` démos disponibles.
 * 1) Les démos disponibles plus vieilles que `maxAgeDays` sont supprimées
 *    (rotation : le stock reste frais, l'expiration d'essai court depuis
 *    la création).
 * 2) Les places manquantes sont créées (exercice 2025 complet + clôture).
 * Retourne { supprimees, creees, disponible }.
 */
export async function refillDemoPool({ target = DEMO_POOL_TARGET, maxAgeDays = DEMO_POOL_MAX_AGE_DAYS } = {}) {
  const status = await getPoolStatus();
  let supprimees = 0;
  if (status.disponible > 0 && status.plusAncienneDisponible) {
    const ageMs = Date.now() - new Date(status.plusAncienneDisponible).getTime();
    if (ageMs > maxAgeDays * 24 * 60 * 60 * 1000) {
      const vieilles = await db.execute(sql`
        SELECT entreprise_id AS "entrepriseId" FROM demo_pool
        WHERE statut = 'disponible'
          AND created_at < now() - make_interval(days => ${Number(maxAgeDays)})
        ORDER BY created_at ASC
      `);
      const vieillesRows = vieilles.rows || vieilles || [];
      for (const row of vieillesRows) {
        const deleted = await deleteEnterpriseData(Number(row.entrepriseId), {
          motif: 'demo_pool_rotation', supprimePar: 'system:demo-pool', journal: false,
        });
        if (deleted.deleted) supprimees += 1;
      }
    }
  }
  const apresRotation = await getPoolStatus();
  let creees = 0;
  const manquantes = Math.max(0, target - apresRotation.disponible);
  for (let i = 0; i < manquantes; i += 1) {
    const { entreprise, user } = await createDemoEnterprise({
      ipAddress: 'system:demo-pool', userAgent: 'demo-pool-refill',
    });
    await db.insert(demoPool).values({
      entrepriseId: entreprise.id, userId: user.id, statut: 'disponible',
    });
    creees += 1;
  }
  const final = await getPoolStatus();
  return { supprimees, creees, disponible: final.disponible, attribuee: final.attribuee };
}
