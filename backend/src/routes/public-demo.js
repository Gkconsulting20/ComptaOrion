// Route publique de démonstration — ComptaOrion.
// Étude : ~/workspace/demo-mode-design-2026-11-27.md (§4.2, §4.6).
//
// Démo FIXE (décision de Cap, 4 déc. 2026) : UNE seule entreprise démo
// permanente (entreprise 41, utilisateur 43), restaurée chaque nuit par
// le reset. Le bouton « Essayer la démo » ouvre TOUJOURS cette même
// entreprise : plus de création par clic, plus d'attribution tournante,
// plus de limite de 5 créations/IP/jour (plus rien n'est créé).
//
// POST /api/public/demo — ouvre la démo fixe, pose les cookies
// d'authentification et renvoie { user, entreprise, isDemo: true }.
// Réponse 200 (spécification).
// POST /api/public/demo/reset — authentifié, entreprise démo uniquement :
// remet la démo fixe EXACTEMENT comme le seed (wipe + reseed sur place).
// POST /api/public/demo/quit — efface seulement les cookies (la démo
// fixe n'est JAMAIS supprimée).
import express from 'express';
import { generateToken, setAuthCookies, clearAuthCookies, authMiddleware } from '../auth.js';
import { getFixedDemo, resetFixedDemo } from '../services/fixedDemo.js';
import { isFixedDemo as isFixedDemoId } from '../services/demoGuard.js';

const router = express.Router();

function buildAuthPayload(user, entreprise) {
  return {
    user: {
      id: user.id,
      username: user.username,
      nom: user.nom,
      email: user.email,
      role: user.role,
      entrepriseId: user.entrepriseId,
    },
    entreprise: {
      id: entreprise.id,
      nom: entreprise.nom,
      email: entreprise.email,
      ville: entreprise.ville,
      pays: entreprise.pays,
      devise: entreprise.devise,
      systemeComptable: entreprise.systemeComptable,
      tauxTva: entreprise.tauxTva,
    },
    isDemo: true,
  };
}

function issueDemoSession(res, user, entreprise) {
  const token = generateToken(user);
  const refreshToken = generateToken(user, true);
  setAuthCookies(res, token, refreshToken);
  return res.status(200).json(buildAuthPayload(user, entreprise));
}

router.post('/demo', async (req, res) => {
  try {
    // Toujours la même entreprise, toujours le même utilisateur.
    const { entreprise, user } = await getFixedDemo();
    return issueDemoSession(res, user, entreprise);
  } catch (error) {
    console.error('Ouverture de la démonstration échouée:', error);
    return res.status(500).json({
      message: 'La démonstration n’a pas pu être ouverte. Réessayez dans quelques instants.',
    });
  }
});

router.post('/demo/reset', authMiddleware, async (req, res) => {
  try {
    const entrepriseId = Number(req.user?.entrepriseId);
    if (!Number.isSafeInteger(entrepriseId)) return res.status(401).json({ message: 'Session invalide.' });
    // Seule la démo fixe peut être réinitialisée ici (les autres démos,
    // pré-pool, ne passent pas par cette route).
    if (!isFixedDemoId(entrepriseId)) {
      return res.status(403).json({ message: 'Cette action est réservée à la démonstration.' });
    }
    const { entreprise, user } = await resetFixedDemo();
    return issueDemoSession(res, user, entreprise);
  } catch (error) {
    console.error('Réinitialisation de la démonstration échouée:', error);
    return res.status(500).json({
      message: 'La démonstration n’a pas pu être réinitialisée. Réessayez dans quelques instants.',
    });
  }
});

router.post('/demo/quit', authMiddleware, async (req, res) => {
  // La démo fixe n'est JAMAIS supprimée : on efface seulement les cookies.
  clearAuthCookies(res);
  return res.status(200).json({ ok: true });
});

export default router;
