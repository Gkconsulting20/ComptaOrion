-- Relances clients automatiques (lot 6, Cap 16 déc. 2026) — migration ADDITIVE.
-- Journal des relances (envoyée / échec / ignorée + raison), niveaux selon
-- le retard (1 à J+3, 2 à J+7, 3 à J+14, 4 à J+30), anti-doublon par
-- niveau, désactivation par client. Idempotente : ré-exécutable sans effet.

ALTER TABLE "clients"
  ADD COLUMN IF NOT EXISTS "relances_actives" boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS "relances_clients" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL REFERENCES "entreprises"("id"),
	"facture_id" integer NOT NULL REFERENCES "factures"("id"),
	"client_id" integer NOT NULL REFERENCES "clients"("id"),
	"niveau" integer NOT NULL,
	"jours_retard" integer,
	"destinataire" varchar(255),
	"statut" varchar(20) NOT NULL,
	"raison" text,
	"montant_restant" numeric(15, 2),
	"date_echeance" date,
	"declencheur" varchar(20) DEFAULT 'automatique' NOT NULL,
	"user_id" integer REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "relances_clients_entreprise_date_idx"
	ON "relances_clients" ("entreprise_id", "created_at");
CREATE INDEX IF NOT EXISTS "relances_clients_facture_idx"
	ON "relances_clients" ("facture_id");

-- Verrou anti-doublon : un seul envoi (en cours ou envoyé) par facture et
-- par niveau. La ligne « en_cours » est insérée avant l'envoi du courriel
-- puis finalisée en envoye/echec (un échec libère le niveau pour réessai).
CREATE UNIQUE INDEX IF NOT EXISTS "relances_clients_facture_niveau_verrou"
	ON "relances_clients" ("facture_id", "niveau")
	WHERE "statut" IN ('en_cours', 'envoye');

-- Cloisonnement tenant (même policy que les tables du lot 5).
ALTER TABLE "relances_clients" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "relances_clients";
CREATE POLICY tenant_isolation_policy ON "relances_clients" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);
