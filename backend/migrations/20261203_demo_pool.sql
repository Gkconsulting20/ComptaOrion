-- 20261203_demo_pool.sql
-- Démo instantanée (décision de Cap, 3 déc. 2026) : pool d'entreprises démo
-- pré-créées (exercice 2025 complet + clôture) en attente d'attribution.
-- Une ligne par entreprise démo en stock ; `disponible` tant qu'aucun
-- visiteur ne l'a reçue, `attribuee` ensuite. La démo attribuée reste une
-- démo jetable ordinaire (purge à 7 jours, comme toute démo) ; la ligne du
-- pool est supprimée avec l'entreprise (DELETE_STEPS,
-- services/trialLifecycle.js). Une démo disponible n'est JAMAIS purgée
-- (listDemoCandidates l'exclut) : c'est du stock, pas une démo utilisée.
-- À appliquer sur la base Neon live de ComptaOrion AVANT le déploiement du
-- Worker (le code d'attribution lit cette table), puis vérifier dans
-- information_schema. Idempotent (IF NOT EXISTS).

CREATE TABLE IF NOT EXISTS demo_pool (
  id SERIAL PRIMARY KEY,
  entreprise_id INTEGER NOT NULL REFERENCES entreprises(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  statut VARCHAR(20) NOT NULL DEFAULT 'disponible',
  attributed_at TIMESTAMP,
  attributed_ip VARCHAR(45),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS demo_pool_entreprise_unique
  ON demo_pool (entreprise_id);
CREATE INDEX IF NOT EXISTS demo_pool_statut_created_idx
  ON demo_pool (statut, created_at);
