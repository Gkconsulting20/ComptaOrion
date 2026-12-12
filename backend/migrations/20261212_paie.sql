-- Module Paie togolaise (Cap, 12 déc. 2026) — migration ADDITIVE.
-- À appliquer via : node backend/scripts/upgrade-schema.js --scope=paie --apply
-- (jamais drizzle-kit push sur la base existante). Ce fichier documente
-- exactement ce que le scope « paie » crée : tables, colonnes employes,
-- matricule unique par entreprise, index uniques et policies RLS tenant.

-- Colonnes paie sur la fiche employé existante
ALTER TABLE "employes" ADD COLUMN IF NOT EXISTS "categorie" varchar(100);
ALTER TABLE "employes" ADD COLUMN IF NOT EXISTS "personnes_a_charge" integer DEFAULT 0;
ALTER TABLE "employes" ADD COLUMN IF NOT EXISTS "mode_paiement" varchar(50) DEFAULT 'virement';
ALTER TABLE "employes" ADD COLUMN IF NOT EXISTS "rubriques_recurrentes" jsonb DEFAULT '[]'::jsonb;

-- Matricule : unique global -> unique par entreprise
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'employes'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%(matricule)%' LOOP
    EXECUTE format('ALTER TABLE employes DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
DROP INDEX IF EXISTS employes_matricule_unique;

CREATE TABLE IF NOT EXISTS "parametres_paie" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"parametres" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"numero_cnss" varchar(50),
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "periodes_paie" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"annee" integer NOT NULL,
	"mois" integer NOT NULL,
	"statut" varchar(30) DEFAULT 'brouillon' NOT NULL,
	"parametres_snapshot" jsonb,
	"totaux" jsonb,
	"ecriture_id" integer,
	"ecriture_paiement_id" integer,
	"ecriture_contrepassation_id" integer,
	"date_paiement" date,
	"validee_le" timestamp,
	"payee_le" timestamp,
	"annulee_le" timestamp,
	"motif_annulation" text,
	"user_id" integer,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "bulletins_paie" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"periode_id" integer NOT NULL,
	"employe_id" integer NOT NULL,
	"statut" varchar(30) DEFAULT 'brouillon' NOT NULL,
	"brut" numeric(15, 2) DEFAULT '0' NOT NULL,
	"net_a_payer" numeric(15, 2) DEFAULT '0' NOT NULL,
	"cout_employeur" numeric(15, 2) DEFAULT '0' NOT NULL,
	"cnss_salarie" numeric(15, 2) DEFAULT '0' NOT NULL,
	"cnss_employeur" numeric(15, 2) DEFAULT '0' NOT NULL,
	"amu_salarie" numeric(15, 2) DEFAULT '0' NOT NULL,
	"amu_employeur" numeric(15, 2) DEFAULT '0' NOT NULL,
	"irpp" numeric(15, 2) DEFAULT '0' NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ajustements" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "lignes_bulletin" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"bulletin_id" integer NOT NULL,
	"ordre" integer DEFAULT 0 NOT NULL,
	"code" varchar(40) NOT NULL,
	"label" varchar(200) NOT NULL,
	"type" varchar(40) NOT NULL,
	"base" numeric(15, 2),
	"taux" numeric(8, 3),
	"quantite" numeric(12, 3),
	"montant" numeric(15, 2) DEFAULT '0' NOT NULL,
	"created_at" timestamp DEFAULT now()
);

CREATE TABLE IF NOT EXISTS "paiements_paie" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"periode_id" integer NOT NULL,
	"bulletin_id" integer,
	"employe_id" integer,
	"montant" numeric(15, 2) NOT NULL,
	"mode_paiement" varchar(50),
	"date_paiement" date NOT NULL,
	"compte_bancaire_id" integer,
	"ecriture_id" integer,
	"statut" varchar(30) DEFAULT 'paye' NOT NULL,
	"user_id" integer,
	"created_at" timestamp DEFAULT now()
);

ALTER TABLE "parametres_paie" ADD CONSTRAINT "parametres_paie_entreprise_id_entreprises_id_fk" FOREIGN KEY ("entreprise_id") REFERENCES "public"."entreprises"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "periodes_paie" ADD CONSTRAINT "periodes_paie_entreprise_id_entreprises_id_fk" FOREIGN KEY ("entreprise_id") REFERENCES "public"."entreprises"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "periodes_paie" ADD CONSTRAINT "periodes_paie_ecriture_id_ecritures_id_fk" FOREIGN KEY ("ecriture_id") REFERENCES "public"."ecritures"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "periodes_paie" ADD CONSTRAINT "periodes_paie_ecriture_paiement_id_ecritures_id_fk" FOREIGN KEY ("ecriture_paiement_id") REFERENCES "public"."ecritures"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "periodes_paie" ADD CONSTRAINT "periodes_paie_ecriture_contrepassation_id_ecritures_id_fk" FOREIGN KEY ("ecriture_contrepassation_id") REFERENCES "public"."ecritures"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "periodes_paie" ADD CONSTRAINT "periodes_paie_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "bulletins_paie" ADD CONSTRAINT "bulletins_paie_entreprise_id_entreprises_id_fk" FOREIGN KEY ("entreprise_id") REFERENCES "public"."entreprises"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "bulletins_paie" ADD CONSTRAINT "bulletins_paie_periode_id_periodes_paie_id_fk" FOREIGN KEY ("periode_id") REFERENCES "public"."periodes_paie"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "bulletins_paie" ADD CONSTRAINT "bulletins_paie_employe_id_employes_id_fk" FOREIGN KEY ("employe_id") REFERENCES "public"."employes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "lignes_bulletin" ADD CONSTRAINT "lignes_bulletin_entreprise_id_entreprises_id_fk" FOREIGN KEY ("entreprise_id") REFERENCES "public"."entreprises"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "lignes_bulletin" ADD CONSTRAINT "lignes_bulletin_bulletin_id_bulletins_paie_id_fk" FOREIGN KEY ("bulletin_id") REFERENCES "public"."bulletins_paie"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_entreprise_id_entreprises_id_fk" FOREIGN KEY ("entreprise_id") REFERENCES "public"."entreprises"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_periode_id_periodes_paie_id_fk" FOREIGN KEY ("periode_id") REFERENCES "public"."periodes_paie"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_bulletin_id_bulletins_paie_id_fk" FOREIGN KEY ("bulletin_id") REFERENCES "public"."bulletins_paie"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_employe_id_employes_id_fk" FOREIGN KEY ("employe_id") REFERENCES "public"."employes"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_compte_bancaire_id_comptes_bancaires_id_fk" FOREIGN KEY ("compte_bancaire_id") REFERENCES "public"."comptes_bancaires"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_ecriture_id_ecritures_id_fk" FOREIGN KEY ("ecriture_id") REFERENCES "public"."ecritures"("id") ON DELETE no action ON UPDATE no action;
ALTER TABLE "paiements_paie" ADD CONSTRAINT "paiements_paie_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;

CREATE UNIQUE INDEX IF NOT EXISTS "employes_entreprise_matricule_unique" ON "employes" USING btree ("entreprise_id","matricule") WHERE "employes"."matricule" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "parametres_paie_entreprise_unique" ON "parametres_paie" USING btree ("entreprise_id");
CREATE UNIQUE INDEX IF NOT EXISTS "periodes_paie_entreprise_periode_unique" ON "periodes_paie" USING btree ("entreprise_id","annee","mois");
CREATE UNIQUE INDEX IF NOT EXISTS "bulletins_paie_periode_employe_unique" ON "bulletins_paie" USING btree ("periode_id","employe_id");

ALTER TABLE "parametres_paie" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "parametres_paie" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "parametres_paie";
CREATE POLICY tenant_isolation_policy ON "parametres_paie" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);

ALTER TABLE "periodes_paie" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "periodes_paie" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "periodes_paie";
CREATE POLICY tenant_isolation_policy ON "periodes_paie" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);

ALTER TABLE "bulletins_paie" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "bulletins_paie" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "bulletins_paie";
CREATE POLICY tenant_isolation_policy ON "bulletins_paie" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);

ALTER TABLE "lignes_bulletin" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "lignes_bulletin" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "lignes_bulletin";
CREATE POLICY tenant_isolation_policy ON "lignes_bulletin" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);

ALTER TABLE "paiements_paie" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "paiements_paie" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "paiements_paie";
CREATE POLICY tenant_isolation_policy ON "paiements_paie" FOR ALL
  USING (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer)
  WITH CHECK (current_setting('app.current_tenant', true) = '*' OR
    entreprise_id = NULLIF(NULLIF(current_setting('app.current_tenant', true), ''), '*')::integer);
