-- Portail commercial ComptaOrion (18 déc. 2026) — migration additive.
-- Appliquée aussi de façon idempotente par le Worker à la première requête
-- concernée (backend/src/services/commercialPortal.js, ensureCommercialSchema),
-- car le Worker n'a pas d'accès direct à la base hors requête.
-- Code court dicible par commercial + états de commission séparés
-- (à venir / due au paiement réel / payée). Taux figé à 10 %.

ALTER TABLE saas_commerciaux ADD COLUMN IF NOT EXISTS code_court varchar(20);
CREATE UNIQUE INDEX IF NOT EXISTS saas_commerciaux_code_court_unique
  ON saas_commerciaux (code_court) WHERE code_court IS NOT NULL;

ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS statut_commission varchar(30) DEFAULT 'a_venir';
ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS date_paiement_client timestamp;
ALTER TABLE saas_ventes ADD COLUMN IF NOT EXISTS date_commission_payee timestamp;

UPDATE saas_commerciaux SET commission = 10 WHERE commission IS DISTINCT FROM 10;

UPDATE saas_ventes
SET statut_commission = CASE
      WHEN commercial_id IS NULL THEN 'sans_objet'
      WHEN notes ILIKE '%fedapay%' THEN 'due'
      ELSE 'a_venir'
    END,
    date_paiement_client = CASE
      WHEN commercial_id IS NOT NULL AND notes ILIKE '%fedapay%' THEN date_vente
      ELSE date_paiement_client
    END
WHERE statut_commission IS NULL;
