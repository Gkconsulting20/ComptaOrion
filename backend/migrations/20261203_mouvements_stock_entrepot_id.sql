-- 20261203_mouvements_stock_entrepot_id.sql
-- Lot du 4 déc. 2026 (validé par Cap le 30 nov.) : rapport d'inventaire /
-- journal des mouvements. L'audit demandé exige l'entrepôt sur chaque
-- mouvement ; avant, POST /mouvements acceptait entrepotId mais la colonne
-- n'existait pas en base — l'entrepôt était silencieusement perdu.
-- À appliquer sur la base Neon live de ComptaOrion AVANT le déploiement du
-- Worker (le code écrit désormais la colonne), puis vérifier dans
-- information_schema. NE PAS appliquer deux fois sans vérifier : idempotent
-- (IF NOT EXISTS). Lecture seule sur les données existantes, sauf le
-- remplissage ci-dessous (UPDATE de backfill, sans suppression).
-- Le code reste compatible avec une base non migrée : la colonne est
-- nullable et les mouvements historiques sans entrepôt affichent « — ».

ALTER TABLE mouvements_stock
  ADD COLUMN IF NOT EXISTS entrepot_id INTEGER REFERENCES entrepots(id);

-- Remplissage (a) : entrées issues d'un bon de réception (référence = n°
-- BR) → entrepôt du bon.
UPDATE mouvements_stock ms
SET entrepot_id = br.entrepot_id
FROM bons_reception br
WHERE ms.entrepot_id IS NULL
  AND br.entreprise_id = ms.entreprise_id
  AND br.numero = ms.reference
  AND br.entrepot_id IS NOT NULL;

-- Remplissage (b) : entrepôt où le produit a le plus de stock disponible.
UPDATE mouvements_stock ms
SET entrepot_id = sp.entrepot_id
FROM (
  SELECT DISTINCT ON (entreprise_id, produit_id) entreprise_id, produit_id, entrepot_id
  FROM stock_par_entrepot
  WHERE COALESCE(quantite_disponible, 0) > 0
  ORDER BY entreprise_id, produit_id, quantite_disponible DESC
) sp
WHERE ms.entrepot_id IS NULL
  AND sp.entreprise_id = ms.entreprise_id
  AND sp.produit_id = ms.produit_id;

-- Remplissage (c) : premier entrepôt de l'entreprise (défaut).
UPDATE mouvements_stock ms
SET entrepot_id = e.id
FROM (
  SELECT DISTINCT ON (entreprise_id) entreprise_id, id
  FROM entrepots
  ORDER BY entreprise_id, id
) e
WHERE ms.entrepot_id IS NULL
  AND e.entreprise_id = ms.entreprise_id;

-- Les mouvements restés sans entrepôt après (a)-(c) sont ceux d'entreprises
-- sans aucun entrepôt : ils restent NULL (colonne nullable, affichage « — »).

CREATE INDEX IF NOT EXISTS mouvements_stock_entreprise_entrepot_idx
  ON mouvements_stock (entreprise_id, entrepot_id);
