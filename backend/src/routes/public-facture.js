// Route publique — facture partagée par lien sécurisé (28 nov. 2026).
//
// GET /api/public/factures/partage/:token — ouvre la facture en page
// imprimable, sans authentification : le jeton (256 bits, hash SHA-256
// stocké, une seule facture, 30 jours) EST l'autorisation. Jeton inconnu
// ou expiré → même 404 générique (pas d'oracle).
import express from 'express';
import { db } from '../db.js';
import { renderFactureHtml, resolveFactureShareLink } from '../services/factureShare.js';

const router = express.Router();

router.get('/factures/partage/:token', async (req, res) => {
  try {
    const resolved = await resolveFactureShareLink(db, req.params.token);
    if (!resolved.ok) {
      return res.status(404).send(
        '<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Lien invalide</title></head>'
        + '<body style="font-family:Arial,sans-serif;padding:40px;">'
        + '<h1>Ce lien est invalide ou a expiré.</h1>'
        + '<p>Demandez à l’entreprise de vous renvoyer la facture : chaque lien n’est valable que 30 jours.</p>'
        + '</body></html>',
      );
    }
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(renderFactureHtml(resolved));
  } catch (error) {
    console.error('Erreur GET /api/public/factures/partage/:token:', error);
    return res.status(500).send('Erreur serveur.');
  }
});

export default router;
