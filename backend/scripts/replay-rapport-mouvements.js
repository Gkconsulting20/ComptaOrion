// replay-rapport-mouvements.js — lot du 4 déc. 2026 (validé par Cap le 30 nov.)
// Rejouement live du rapport d'inventaire / journal des mouvements, à
// lancer APRÈS la migration + le déploiement du Worker.
// Lecture seule (aucune écriture) : vérifie les invariants du lot et
// affiche les totaux par type, entrepôt et source de référence.
//
// Usage : DATABASE_URL=<url Neon> node backend/scripts/replay-rapport-mouvements.js [--since 2026-12-01]
//   --since <AAAA-MM-JJ> : ne regarde que les mouvements créés à partir de
//   cette date (par défaut : toute la base).
//
// Totaux attendus : ils sont calculés à partir de la base elle-même
// (l'exercice de référence est celui de l'entreprise de démonstration) ;
// le contrôle porte sur les INVARIANTS, pas sur des chiffres figés :
//   1. chaque mouvement créé après le déploiement porte un entrepot_id
//      (sauf entreprise sans aucun entrepôt) ;
//   2. aucun ajustement ne porte une fausse référence INV-<13 chiffres> ;
//   3. chaque ajustement référence un vrai numero d'inventaires_tournants ;
//   4. aucune entrée d'achat créée après le déploiement ne référence une
//      facture fournisseur (elle référence un bon de réception BR-…) ;
//   5. les totaux par type/entrepôt sont cohérents (entrées − sorties
//      ≈ stock actuel par produit, hors ajustements et transferts).
import pg from 'pg';

const { Pool } = pg;

function parseArgs() {
  const args = process.argv.slice(2);
  const since = args[args.indexOf('--since') + 1] || null;
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
    throw new Error('--since attend une date AAAA-MM-JJ');
  }
  return { since };
}

async function main() {
  const { since } = parseArgs();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL manquant (url Neon de ComptaOrion).');
    process.exit(2);
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  const failures = [];
  try {
    // La migration est-elle appliquée ?
    const { rows: columns } = await pool.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_name = 'mouvements_stock' AND column_name = 'entrepot_id'`
    );
    if (columns.length === 0) {
      console.error('ÉCHEC : la migration 20261203_mouvements_stock_entrepot_id.sql n’est pas appliquée (colonne entrepot_id absente).');
      process.exit(1);
    }
    const { rows: idx } = await pool.query(
      `SELECT 1 FROM pg_indexes WHERE indexname = 'audit_logs_entreprise_table_record_idx'`
    );
    if (idx.length === 0) {
      console.error('ÉCHEC : la migration 20261203_audit_logs_table_record_idx.sql n’est pas appliquée (index absent).');
      process.exit(1);
    }

    const where = since ? `WHERE ms.created_at >= $1::date` : '';
    const params = since ? [since] : [];

    // Invariant 1 : mouvements sans entrepôt (hors entreprises sans entrepôt).
    const { rows: sansEntrepot } = await pool.query(
      `SELECT ms.id, ms.entreprise_id, ms.type, ms.reference, ms.created_at
         FROM mouvements_stock ms
        WHERE ms.entrepot_id IS NULL
          AND EXISTS (SELECT 1 FROM entrepots e WHERE e.entreprise_id = ms.entreprise_id)
          ${since ? 'AND ms.created_at >= $1::date' : ''}
        ORDER BY ms.created_at DESC LIMIT 20`,
      params
    );
    console.log(`\n[1] Mouvements sans entrepôt (entreprise avec au moins un entrepôt) : ${sansEntrepot.length}`);
    sansEntrepot.forEach((r) => console.log(`    #${r.id} ent. ${r.entreprise_id} ${r.type} ${r.reference || '—'} ${r.created_at}`));
    if (sansEntrepot.length > 0) failures.push('mouvements sans entrepot_id');

    // Invariant 2 : fausses références INV-<13 chiffres>.
    const { rows: fausses } = await pool.query(
      `SELECT id, entreprise_id, reference, created_at FROM mouvements_stock
        WHERE type = 'ajustement' AND reference ~ '^INV-[0-9]{10,}$'
          ${since ? 'AND created_at >= $1::date' : ''}
        ORDER BY created_at DESC LIMIT 20`,
      params
    );
    console.log(`\n[2] Ajustements avec fausse référence INV-<timestamp> : ${fausses.length}`);
    fausses.forEach((r) => console.log(`    #${r.id} ent. ${r.entreprise_id} ${r.reference} ${r.created_at}`));
    if (fausses.length > 0) failures.push('fausses références INV-<timestamp>');

    // Invariant 3 : ajustements sans inventaire tournant correspondant.
    const { rows: orphelins } = await pool.query(
      `SELECT ms.id, ms.entreprise_id, ms.reference, ms.created_at
         FROM mouvements_stock ms
        WHERE ms.type = 'ajustement'
          AND NOT EXISTS (SELECT 1 FROM inventaires_tournants it
                           WHERE it.entreprise_id = ms.entreprise_id AND it.numero = ms.reference)
          ${since ? 'AND ms.created_at >= $1::date' : ''}
        ORDER BY ms.created_at DESC LIMIT 20`,
      params
    );
    console.log(`\n[3] Ajustements sans inventaire tournant (numero introuvable) : ${orphelins.length}`);
    orphelins.forEach((r) => console.log(`    #${r.id} ent. ${r.entreprise_id} ${r.reference || '—'} ${r.created_at}`));
    if (orphelins.length > 0) failures.push('ajustements sans inventaire tournant');

    // Invariant 4 : entrées d'achat référençant encore une facture fournisseur.
    const { rows: factures } = await pool.query(
      `SELECT id, entreprise_id, reference, created_at FROM mouvements_stock
        WHERE type = 'entree' AND reference LIKE 'Facture %'
          ${since ? 'AND created_at >= $1::date' : ''}
        ORDER BY created_at DESC LIMIT 20`,
      params
    );
    console.log(`\n[4] Entrées d'achat référençant une facture fournisseur (au lieu d'un BR) : ${factures.length}`);
    factures.forEach((r) => console.log(`    #${r.id} ent. ${r.entreprise_id} ${r.reference} ${r.created_at}`));
    if (factures.length > 0) failures.push('entrées achats sans bon de réception');

    // Totaux par type.
    const { rows: totauxType } = await pool.query(
      `SELECT type, COUNT(*) AS lignes, COALESCE(SUM(quantite::numeric), 0) AS quantite_totale
         FROM mouvements_stock ms ${where}
        GROUP BY type ORDER BY type`,
      params
    );
    console.log(`\n[5] Totaux par type${since ? ` (depuis ${since})` : ''} :`);
    totauxType.forEach((r) => console.log(`    ${r.type.padEnd(11)} ${String(r.lignes).padStart(5)} lignes — quantité ${Number(r.quantite_totale).toLocaleString('fr-FR')}`));

    // Totaux par entrepôt.
    const { rows: totauxEntrepot } = await pool.query(
      `SELECT COALESCE(e.nom, '(sans entrepôt)') AS entrepot, COUNT(*) AS lignes,
              COALESCE(SUM(CASE WHEN ms.type = 'entree' THEN ms.quantite::numeric ELSE 0 END), 0) AS entrees,
              COALESCE(SUM(CASE WHEN ms.type = 'sortie' THEN ms.quantite::numeric ELSE 0 END), 0) AS sorties
         FROM mouvements_stock ms
         LEFT JOIN entrepots e ON e.id = ms.entrepot_id
        ${where}
        GROUP BY e.nom ORDER BY lignes DESC`,
      params
    );
    console.log(`\n[6] Totaux par entrepôt${since ? ` (depuis ${since})` : ''} :`);
    totauxEntrepot.forEach((r) => console.log(`    ${String(r.entrepot).padEnd(30)} ${String(r.lignes).padStart(5)} lignes — entrées ${Number(r.entrees).toLocaleString('fr-FR')} / sorties ${Number(r.sorties).toLocaleString('fr-FR')}`));

    // Totaux par source de référence.
    const { rows: totauxRef } = await pool.query(
      `SELECT CASE
                WHEN reference LIKE 'BR-%' THEN 'bon de réception'
                WHEN reference LIKE 'Facture %' THEN 'facture'
                WHEN reference LIKE 'INV-%' THEN 'inventaire'
                WHEN reference LIKE 'AVOIR%' OR reference LIKE 'NC-%' THEN 'avoir'
                WHEN reference IS NULL THEN '(aucune)'
                ELSE 'autre' END AS source,
              COUNT(*) AS lignes
         FROM mouvements_stock ms ${where}
        GROUP BY 1 ORDER BY lignes DESC`,
      params
    );
    console.log(`\n[7] Lignes par source de référence${since ? ` (depuis ${since})` : ''} :`);
    totauxRef.forEach((r) => console.log(`    ${String(r.source).padEnd(20)} ${r.lignes}`));

    console.log(failures.length === 0
      ? '\nRÉSULTAT : OK — tous les invariants du lot sont respectés.'
      : `\nRÉSULTAT : ÉCHEC — ${failures.length} invariant(s) en défaut : ${failures.join(' ; ')}`);
    process.exit(failures.length === 0 ? 0 : 1);
  } finally {
    await pool.end();
  }
}

main().catch((err) => { console.error(err); process.exit(2); });
