# Hyperdrive — procédure d'activation (vitesse, 16 déc. 2026)

## Pourquoi

Chaque appel API crée un pool Neon **par requête** (obligatoire : la
réutilisation entre requêtes est interdite par Cloudflare Workers,
erreur 1101 du 12 déc. 2026). Chaque appel paie donc la poignée de
main WebSocket + authentification vers Neon (Francfort) avant sa
première requête. Mesures du 16 déc. 2026 (démo 41, depuis le bac à
sable, bord Cloudflare Miami) : plancher d'un appel API avec base
≈ 1,1–1,4 s, alors que `/api/health` (sans base) répond en ≈ 0,68 s
et l'accueil statique en ≈ 0,39 s. Les validations enchaînent
8 à 15 requêtes séquentielles en transaction : 5–8 s constatées.

Hyperdrive maintient un pool de connexions près de la base et
termine l'établissement de connexion au bord : le Worker ne paie
plus l'aller-retour complet vers Francfort à chaque appel.

## Coût (vérifié le 16 déc. 2026, docs Cloudflare)

- Inclus dans les plans Workers **Free et Paid**, sans frais
  supplémentaires, sans frais de transfert.
- Plan Free : **100 000 requêtes base/jour** (reset 00:00 UTC ;
  au-delà, les opérations échouent). Chaque instruction SQL compte,
  y compris les lectures servies par le cache Hyperdrive.
- Plan Paid : requêtes illimitées.
- Source : https://developers.cloudflare.com/hyperdrive/platform/pricing

À l'échelle actuelle (aucun client payant, démo + essais), le plan
Free suffit largement. Le seuil de 100 000/jour correspond, à
~10 requêtes par appel API, à ~10 000 appels API/jour.

## Ce que Cap doit faire (activation)

Le code est déjà prêt : `cloudflare/worker.js` lit
`env.HYPERDRIVE?.connectionString || env.DATABASE_URL`, et
`createRequestDatabase` bascule sur le pilote `pg` pour une chaîne
Hyperdrive. Il ne manque que la configuration, qui exige la chaîne
de connexion Neon (secret, illisible depuis le Worker) :

1. Dans Neon, copier la chaîne de connexion **directe** (hôte sans
   `-pooler`) de la base ComptaOrion, avec `sslmode=require`.
   Hyperdrive fait son propre pooling : ne pas empiler le pooler Neon.
2. Créer la configuration Hyperdrive **avec cache désactivé**
   (voir ci-dessous), soit dans le dashboard Cloudflare
   (Storage & databases → Hyperdrive → Create), soit par Wrangler :

   ```sh
   npx wrangler hyperdrive create comptaorion-neon \
     --connection-string "<chaîne Neon directe>" \
     --caching-disabled
   ```

   La chaîne ne doit jamais transiter par le chat ni être commitée.
3. Donner à Muse l'**identifiant de configuration** retourné
   (ce n'est pas un secret) : ajout du binding dans `wrangler.jsonc` :

   ```jsonc
   "hyperdrive": [
     { "binding": "HYPERDRIVE", "id": "<id de configuration>" }
   ]
   ```

4. Déploiement + vérification en direct (démo 41, tableau de bord,
   création/validation sur entreprise jetable, mesures avant/après).

## Cache Hyperdrive : à désactiver (important)

Par défaut, Hyperdrive cache les `SELECT` 60 s (+ 15 s
stale-while-revalidate) et **n'invalide pas** après une écriture :
une lecture juste après une validation peut retourner l'ancien
résultat. Inacceptable en comptabilité (solde après encaissement,
rôle après désactivation, idempotence). La configuration doit donc
être créée avec `--caching-disabled` : on garde le pooling et
l'établissement rapide de connexion, sans cache de requêtes.
Source : https://developers.cloudflare.com/hyperdrive/concepts/query-caching/

## Impact attendu (à confirmer par mesure après activation)

- Suppression de la poignée de main Neon par appel : gain estimé
  0,3 à 0,6 s par appel API dans nos conditions de mesure.
- Les validations gardent leurs requêtes séquentielles, mais chaque
  aller-retour Worker ↔ base devient un aller-retour bord ↔ pool
  Hyperdrive près de Francfort : gain proportionnel au nombre de
  requêtes.
- Aucun changement de comportement applicatif (cache désactivé).

## Retour arrière

Retirer le binding `hyperdrive` de `wrangler.jsonc` et redéployer :
le Worker retombe immédiatement sur `DATABASE_URL` (chemin actuel).
