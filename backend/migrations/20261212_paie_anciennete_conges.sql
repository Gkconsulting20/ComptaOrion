-- Module Paie — ancienneté et congés (12 déc. 2026, demande de Cap).
-- Migration ADDITIVE, à appliquer via :
--   node backend/scripts/upgrade-schema.js --scope=paie --apply

-- Assiette de la prime d'ancienneté (CCIT art. 40 : salaire minimum
-- de base de la catégorie).
ALTER TABLE "employes" ADD COLUMN IF NOT EXISTS "salaire_minimum_categorie" numeric(15, 2);

-- Congés pris par employé (solde = 2,5 j/mois de service − jours pris).
CREATE TABLE IF NOT EXISTS "conges_employes" (
	"id" serial PRIMARY KEY NOT NULL,
	"entreprise_id" integer NOT NULL,
	"employe_id" integer NOT NULL,
	"date_debut" date NOT NULL,
	"date_fin" date NOT NULL,
	"jours" numeric(8, 2) NOT NULL,
	"motif" varchar(255),
	"created_at" timestamp DEFAULT now(),
	"updated_at" timestamp DEFAULT now()
);

-- Plan personnalisé : valeur d'énumération manquante en production
-- (bloquait l'enregistrement des comptes automatiques personnalisés).
ALTER TYPE systeme_comptable ADD VALUE IF NOT EXISTS 'PERSONNALISE';
