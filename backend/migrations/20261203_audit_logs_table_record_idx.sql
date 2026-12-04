-- 20261203_audit_logs_table_record_idx.sql
-- Lot du 4 déc. 2026 (validé par Cap le 30 nov.) : piste d'audit par item,
-- phase 1 Inventaire. L'onglet Historique de la fiche produit filtre
-- GET /api/audit-logs par table + recordId ; cet index composite sert ce
-- filtre (et le filtre global existant par entreprise).
-- À appliquer sur la base Neon live de ComptaOrion AVANT le déploiement du
-- Worker, puis vérifier dans information_schema. Idempotent
-- (IF NOT EXISTS). Un seul index (table, recordId), pas d'écriture
-- supplémentaire : la table générique audit_logs est réutilisée telle quelle.

CREATE INDEX IF NOT EXISTS audit_logs_entreprise_table_record_idx
  ON audit_logs (entreprise_id, table_name, record_id);
