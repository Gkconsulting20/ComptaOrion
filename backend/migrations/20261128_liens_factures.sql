-- Liens de partage de factures (28 nov. 2026)
-- Contexte : le webhook Make ne transporte pas de pièces jointes
-- ({to, subject, message} uniquement) : une facture envoyée par e-mail part
-- sans PDF. L'e-mail contient donc un lien de téléchargement sécurisé vers
-- la facture en page imprimable (le client l'enregistre en PDF depuis son
-- navigateur). Jeton aléatoire 256 bits, seul son hash SHA-256 est stocké,
-- périmètre d'une seule facture, validité 30 jours.
-- Idempotent : CREATE TABLE IF NOT EXISTS — ré-appliquer est sans effet.
-- À appliquer sur la base Neon live de ComptaOrion avant le déploiement
-- du Worker, puis vérifier dans information_schema.

CREATE TABLE IF NOT EXISTS liens_factures (
  id serial PRIMARY KEY,
  token_hash varchar(64) NOT NULL UNIQUE,
  facture_id integer NOT NULL REFERENCES factures(id),
  entreprise_id integer NOT NULL REFERENCES entreprises(id),
  expires_at timestamp NOT NULL,
  telechargements integer NOT NULL DEFAULT 0,
  created_at timestamp DEFAULT now()
);
