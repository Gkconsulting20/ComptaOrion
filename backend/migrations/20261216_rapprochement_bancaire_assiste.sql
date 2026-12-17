-- Rapprochement bancaire assisté (lot 5, Cap 16 déc. 2026) — migration ADDITIVE.
-- Import CSV du relevé, lignes persistées, propositions automatiques,
-- validation manuelle ligne par ligne. Aucune table existante modifiée.
-- Idempotente : ré-exécutable sans effet.

CREATE TABLE IF NOT EXISTS "imports_releves_bancaires" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL REFERENCES "entreprises"("id"),
	"compte_bancaire_id" integer NOT NULL REFERENCES "comptes_bancaires"("id"),
	"rapprochement_id" integer REFERENCES "rapprochements_bancaires"("id"),
	"nom_fichier" varchar(255),
	"date_debut" date,
	"date_fin" date,
	"solde_final_releve" numeric(15, 2),
	"nombre_lignes" integer DEFAULT 0 NOT NULL,
	"nombre_erreurs" integer DEFAULT 0 NOT NULL,
	"erreurs" jsonb DEFAULT '[]'::jsonb,
	"statut" varchar(50) DEFAULT 'importe' NOT NULL,
	"user_id" integer REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "imports_releves_entreprise_compte_idx"
	ON "imports_releves_bancaires" ("entreprise_id", "compte_bancaire_id");

CREATE TABLE IF NOT EXISTS "lignes_releve_bancaire" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL REFERENCES "entreprises"("id"),
	"import_id" integer NOT NULL REFERENCES "imports_releves_bancaires"("id"),
	"compte_bancaire_id" integer NOT NULL REFERENCES "comptes_bancaires"("id"),
	"ligne_source" integer,
	"date_operation" date NOT NULL,
	"libelle" text,
	"reference" varchar(100),
	"montant_signe" numeric(15, 2) NOT NULL,
	"statut" varchar(30) DEFAULT 'en_attente' NOT NULL,
	"transaction_id" integer REFERENCES "transactions_tresorerie"("id"),
	"score_proposition" integer,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "lignes_releve_import_idx"
	ON "lignes_releve_bancaire" ("import_id");
CREATE INDEX IF NOT EXISTS "lignes_releve_entreprise_compte_idx"
	ON "lignes_releve_bancaire" ("entreprise_id", "compte_bancaire_id");
CREATE INDEX IF NOT EXISTS "lignes_releve_transaction_idx"
	ON "lignes_releve_bancaire" ("transaction_id");

-- Cloisonnement tenant (même policy que les tables paie).
ALTER TABLE "imports_releves_bancaires" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "imports_releves_bancaires";
CREATE POLICY tenant_isolation_policy ON "imports_releves_bancaires" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);

ALTER TABLE "lignes_releve_bancaire" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "lignes_releve_bancaire";
CREATE POLICY tenant_isolation_policy ON "lignes_releve_bancaire" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);
