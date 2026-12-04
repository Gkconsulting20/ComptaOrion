// refill-demo-pool.js — démo instantanée (décision de Cap, 3 déc. 2026).
// Remplit le pool de démos pré-créées (exercice 2025 complet + clôture)
// jusqu'à la cible (5 par défaut). À lancer par cron nocturne (ou à la
// main) AVANT que le pool ne se vide, jamais en concurrence avec un autre
// remplissage.
//
// Usage : DATABASE_URL=<url Neon de ComptaOrion> node backend/scripts/refill-demo-pool.js [--target N] [--max-age-days N]
//   --target N        : nombre de démos disponibles visées (défaut 5, max 20)
//   --max-age-days N  : rotation des démos disponibles plus vieilles (défaut 3)
// Sortie : JSON { supprimees, creees, disponible, attribuee }.
// NE JAMAIS lancer contre une autre base que celle de ComptaOrion.
import { refillDemoPool } from '../src/services/demoPool.js';

function parseArgs() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? Number(args[i + 1]) : undefined;
  };
  const target = valueOf('--target');
  const maxAgeDays = valueOf('--max-age-days');
  if (target !== undefined && (!Number.isSafeInteger(target) || target <= 0 || target > 20)) {
    throw new Error('--target attend un entier entre 1 et 20');
  }
  if (maxAgeDays !== undefined && (!Number.isSafeInteger(maxAgeDays) || maxAgeDays < 0)) {
    throw new Error('--max-age-days attend un entier >= 0');
  }
  return { target, maxAgeDays };
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL manquant (url Neon de ComptaOrion).');
    process.exit(2);
  }
  const options = parseArgs();
  const result = await refillDemoPool(options);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  console.error('Remplissage du pool de démos échoué:', error);
  process.exit(1);
});
