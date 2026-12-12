// reset-fixed-demo.js — démo fixe (décision de Cap, 4 déc. 2026).
// Remet la démo fixe (entreprise 41, utilisateur 43) EXACTEMENT comme le
// seed : wipe + reseed sur place, mêmes identifiants, dans UNE seule
// transaction (si le reseed échoue, le wipe est annulé aussi).
// À lancer par cron nocturne (03:00 America/Toronto) — il remplace le
// refill du pool (backend/scripts/refill-demo-pool.js, supprimé).
//
// Usage : DATABASE_URL=<redacted> node backend/scripts/reset-fixed-demo.js
//   --entreprise-id N : entreprise à réinitialiser (défaut 41)
//   --user-id N       : utilisateur démo (défaut 43)
// Sortie : JSON { entrepriseId, userId, seed: { facturesClient,
//   facturesFournisseur, mouvements, cloture: { resultatNet }, completude } }.
// Refuse proprement si la démo fixe n'existe pas (code 3) — il ne crée
// JAMAIS une démo : la réparation se fait côté base, pas ici.
// NE JAMAIS lancer contre une autre base que celle de ComptaOrion.
import { resetFixedDemo } from '../src/services/fixedDemo.js';

function parseArgs() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? Number(args[i + 1]) : undefined;
  };
  const entrepriseId = valueOf('--entreprise-id');
  const userId = valueOf('--user-id');
  if (entrepriseId !== undefined && (!Number.isSafeInteger(entrepriseId) || entrepriseId <= 0)) {
    throw new Error('--entreprise-id attend un entier > 0');
  }
  if (userId !== undefined && (!Number.isSafeInteger(userId) || userId <= 0)) {
    throw new Error('--user-id attend un entier > 0');
  }
  return { entrepriseId, userId };
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL manquant (url Neon de ComptaOrion).');
    process.exit(2);
  }
  const options = parseArgs();
  try {
    const result = await resetFixedDemo(options.entrepriseId, options.userId);
    // Contrôles de la démo refaite avec paie (12 déc. 2026) : la paie de
    // janvier 2026 doit être validée avec les totaux attendus, sinon le
    // reset est considéré en échec (la transaction a déjà commité, mais
    // le cron doit alerter plutôt que servir une démo incohérente).
    const paie = result.seed?.paie;
    const expected = {
      employes: 4, statut: 'validee', brut: 856854, netAPayer: 727766,
      aReverserCnssAmu: 269910, aReverserIrpp: 6971, coutEmployeur: 1049647,
    };
    const ok = paie && paie.employes === expected.employes
      && paie.statut === expected.statut
      && paie.totaux?.brut === expected.brut
      && paie.totaux?.netAPayer === expected.netAPayer
      && paie.totaux?.aReverserCnssAmu === expected.aReverserCnssAmu
      && paie.totaux?.aReverserIrpp === expected.aReverserIrpp
      && paie.totaux?.coutEmployeur === expected.coutEmployeur
      && result.seed?.bilan2026?.equilibre === true
      && result.seed?.bilan2026?.resultatNet === -1019647;
    if (!ok) {
      console.error('Contrôle paie de la démo en échec:', JSON.stringify(paie));
      process.exit(4);
    }
    console.log(JSON.stringify({
      entrepriseId: result.entreprise.id,
      userId: result.user.id,
      seed: result.seed,
    }, null, 2));
    process.exit(0);
  } catch (error) {
    console.error('Reset de la démo fixe échoué:', error.message);
    // La démo fixe n'existe pas / n'est pas une démo : rien n'a été touché.
    process.exit(3);
  }
}

main();
