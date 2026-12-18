import express from 'express';
import { db } from '../db.js';
import { saasCommerciaux, saasClients, saasVentes, entreprises } from '../schema.js';
import { eq, and, desc, sql, gte } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import {
  COMMISSION_RATE_PERCENT,
  buildRapportCsv,
  ensureCodeCourt,
  ensureCommercialSchema,
  formatCodeCourt,
  parsePeriode,
  totauxVentes,
} from '../services/commercialPortal.js';

// Portail commercial (complété le 18 déc. 2026) :
// - connexion séparée, désactivation immédiate par l'admin (contrôle en
//   base à chaque requête : un jeton encore valide est refusé dès la
//   désactivation) ;
// - lien de parrainage + code court dicible au téléphone ;
// - cloisonnement strict : le commercial ne voit que ses clients apportés
//   et ses ventes/commissions, jamais les données comptables des clients,
//   jamais les clients d'un autre commercial (accès croisé = 404) ;
// - commissions séparées « à venir » / « acquise-due » / « payée », taux
//   figé à 10 % affiché, acquise seulement au paiement réel du client ;
// - rapports par période + export CSV.

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET;
const COMMERCIAL_COOKIE = 'comptaorion_commercial';

function readCommercialCookie(req) {
  const prefix = `${COMMERCIAL_COOKIE}=`;
  const value = (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(prefix));
  if (!value) return null;
  try {
    return decodeURIComponent(value.slice(prefix.length));
  } catch {
    return null;
  }
}

function setCommercialCookie(res, token) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append('Set-Cookie', `${COMMERCIAL_COOKIE}=${encodeURIComponent(token)}; Path=/api/commercial; Max-Age=604800; HttpOnly; SameSite=Strict${secure}`);
}

function clearCommercialCookie(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.append('Set-Cookie', `${COMMERCIAL_COOKIE}=; Path=/api/commercial; Max-Age=0; HttpOnly; SameSite=Strict${secure}`);
}

async function authenticateCommercial(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ')
    ? authHeader.split(' ')[1]
    : readCommercialCookie(req);
  if (!token) {
    return res.status(401).json({ error: 'Token manquant' });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ error: 'Token invalide' });
  }
  if (decoded.type !== 'commercial') {
    return res.status(403).json({ error: 'Accès non autorisé' });
  }

  try {
    await ensureCommercialSchema(db);
    // Désactivation immédiate : l'état actif est relu en base à chaque
    // requête, un jeton émis avant la désactivation ne sert plus à rien.
    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      actif: saasCommerciaux.actif,
    })
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.id, decoded.id))
      .limit(1);
    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }
    if (!commercial.actif) {
      clearCommercialCookie(res);
      return res.status(403).json({ error: 'Compte désactivé. Contactez la Direction d’ORIONEXA.' });
    }
    req.commercial = decoded;
    next();
  } catch (error) {
    console.error('Erreur authentification commercial:', error);
    return res.status(500).json({ error: error.message });
  }
}

function publicCommercial(commercial, codeCourt) {
  return {
    id: commercial.id,
    nom: commercial.nom,
    prenom: commercial.prenom,
    email: commercial.email,
    telephone: commercial.telephone ?? null,
    region: commercial.region,
    // Taux figé à 10 %, non modifiable par le commercial.
    commission: COMMISSION_RATE_PERCENT,
    codeCourt,
    codeCourtAffiche: formatCodeCourt(codeCourt || ''),
    lienParrainage: `/inscription?ref=${commercial.id}`,
  };
}

router.post('/login', async (req, res) => {
  try {
    await ensureCommercialSchema(db);
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis' });
    }

    const [commercial] = await db.select()
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.email, email.toLowerCase()))
      .limit(1);

    if (!commercial) {
      return res.status(401).json({ error: 'Identifiants incorrects' });
    }

    if (!commercial.actif) {
      return res.status(403).json({ error: 'Compte désactivé. Contactez la Direction d’ORIONEXA.' });
    }

    if (!commercial.passwordHash) {
      return res.status(400).json({ error: 'Mot de passe non configuré. Contactez l\'administrateur.' });
    }

    const isValidPassword = await bcrypt.compare(password, commercial.passwordHash);
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Identifiants incorrects' });
    }

    const codeCourt = await ensureCodeCourt(db, commercial);
    const token = jwt.sign(
      {
        id: commercial.id,
        email: commercial.email,
        nom: commercial.nom,
        prenom: commercial.prenom,
        type: 'commercial'
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    setCommercialCookie(res, token);
    res.json({
      success: true,
      commercial: publicCommercial(commercial, codeCourt),
    });
  } catch (error) {
    console.error('Erreur login commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/logout', (_req, res) => {
  clearCommercialCookie(res);
  res.json({ success: true });
});

router.get('/me', authenticateCommercial, async (req, res) => {
  try {
    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      email: saasCommerciaux.email,
      telephone: saasCommerciaux.telephone,
      region: saasCommerciaux.region,
      codeCourt: saasCommerciaux.codeCourt,
      objectifMensuel: saasCommerciaux.objectifMensuel
    })
    .from(saasCommerciaux)
    .where(eq(saasCommerciaux.id, req.commercial.id))
    .limit(1);

    if (!commercial) {
      return res.status(404).json({ error: 'Commercial non trouvé' });
    }

    const codeCourt = await ensureCodeCourt(db, commercial);
    res.json({
      ...publicCommercial(commercial, codeCourt),
      objectifMensuel: commercial.objectifMensuel,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

const clientFields = {
  id: saasClients.id,
  entrepriseNom: entreprises.nom,
  statut: saasClients.statut,
  dateInscription: saasClients.dateInscription,
  source: saasClients.source
};

const venteFields = {
  id: saasVentes.id,
  clientNom: entreprises.nom,
  montantVente: saasVentes.montantVente,
  commission: saasVentes.commission,
  statutCommission: saasVentes.statutCommission,
  dateEcheanceCommission: saasVentes.dateEcheanceCommission,
  datePaiementClient: saasVentes.datePaiementClient,
  dateCommissionPayee: saasVentes.dateCommissionPayee,
  dateVente: saasVentes.dateVente,
  statut: saasVentes.statut
};

router.get('/dashboard', authenticateCommercial, async (req, res) => {
  try {
    const commercialId = req.commercial.id;

    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      email: saasCommerciaux.email,
      telephone: saasCommerciaux.telephone,
      region: saasCommerciaux.region,
      codeCourt: saasCommerciaux.codeCourt,
    })
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.id, commercialId))
      .limit(1);
    const codeCourt = commercial ? await ensureCodeCourt(db, commercial) : null;

    const clients = await db.select(clientFields)
    .from(saasClients)
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(eq(saasClients.commercialId, commercialId))
    .orderBy(desc(saasClients.dateInscription));

    const ventes = await db.select(venteFields)
    .from(saasVentes)
    .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(eq(saasVentes.commercialId, commercialId))
    .orderBy(desc(saasVentes.dateVente));

    // Agrégats en sous-requêtes séparées (l'ancien JOIN clients × ventes
    // multipliait les sommes). Commissions séparées par état : à venir
    // (client pas encore payé), acquise/due (paiement réel confirmé),
    // payée. Le CA encaissé ne compte que les ventes réellement payées.
    const statsResult = await db.execute(sql`
      SELECT
        (SELECT COUNT(*) FROM saas_clients WHERE commercial_id = ${commercialId}) AS total_clients,
        (SELECT COUNT(*) FROM saas_clients WHERE commercial_id = ${commercialId} AND statut = 'actif') AS clients_actifs,
        COALESCE(SUM(montant_vente), 0) AS ca_total,
        COALESCE(SUM(CASE WHEN statut_commission IN ('due', 'payee') THEN montant_vente ELSE 0 END), 0) AS ca_encaisse,
        COALESCE(SUM(CASE WHEN statut_commission = 'a_venir' THEN commission ELSE 0 END), 0) AS commissions_a_venir,
        COALESCE(SUM(CASE WHEN statut_commission = 'due' THEN commission ELSE 0 END), 0) AS commissions_dues,
        COALESCE(SUM(CASE WHEN statut_commission = 'payee' THEN commission ELSE 0 END), 0) AS commissions_payees,
        COALESCE(SUM(CASE WHEN date_vente >= date_trunc('month', CURRENT_DATE) THEN montant_vente ELSE 0 END), 0) AS ca_mois,
        COALESCE(SUM(CASE WHEN date_vente >= date_trunc('month', CURRENT_DATE) AND statut_commission IN ('due', 'payee') THEN commission ELSE 0 END), 0) AS commissions_mois
      FROM saas_ventes
      WHERE commercial_id = ${commercialId} AND statut = 'confirmée'
    `);
    const stats = statsResult.rows?.[0] || statsResult[0] || {};

    res.json({
      commercial: commercial ? publicCommercial(commercial, codeCourt) : null,
      stats,
      clients,
      ventes,
      lienParrainage: `/inscription?ref=${commercialId}`,
      codeCourt,
      codeCourtAffiche: formatCodeCourt(codeCourt || ''),
      tauxCommission: COMMISSION_RATE_PERCENT,
    });
  } catch (error) {
    console.error('Erreur dashboard commercial:', error);
    res.status(500).json({ error: error.message });
  }
});

// Cloisonnement : un client apporté par un autre commercial est introuvable
// (404), jamais visible. Aucune donnée comptable du client n'est exposée.
router.get('/clients/:id', authenticateCommercial, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(404).json({ error: 'Client non trouvé' });
    }
    const [client] = await db.select(clientFields)
      .from(saasClients)
      .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
      .where(and(
        eq(saasClients.id, id),
        eq(saasClients.commercialId, req.commercial.id),
      ))
      .limit(1);
    if (!client) {
      return res.status(404).json({ error: 'Client non trouvé' });
    }
    res.json(client);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/ventes/:id', authenticateCommercial, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(404).json({ error: 'Vente non trouvée' });
    }
    const [vente] = await db.select(venteFields)
      .from(saasVentes)
      .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
      .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
      .where(and(
        eq(saasVentes.id, id),
        eq(saasVentes.commercialId, req.commercial.id),
      ))
      .limit(1);
    if (!vente) {
      return res.status(404).json({ error: 'Vente non trouvée' });
    }
    res.json(vente);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

async function loadRapport(commercialId, periode) {
  const debut = new Date(`${periode.debut}T00:00:00.000Z`);
  const finExclusive = new Date(`${periode.fin}T00:00:00.000Z`);
  finExclusive.setUTCDate(finExclusive.getUTCDate() + 1);

  const clients = await db.select(clientFields)
    .from(saasClients)
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(and(
      eq(saasClients.commercialId, commercialId),
      gte(saasClients.dateInscription, debut),
      sql`${saasClients.dateInscription} < ${finExclusive}`,
    ))
    .orderBy(desc(saasClients.dateInscription));

  const ventes = await db.select(venteFields)
    .from(saasVentes)
    .leftJoin(saasClients, eq(saasVentes.clientId, saasClients.id))
    .leftJoin(entreprises, eq(saasClients.entrepriseId, entreprises.id))
    .where(and(
      eq(saasVentes.commercialId, commercialId),
      gte(saasVentes.dateVente, debut),
      sql`${saasVentes.dateVente} < ${finExclusive}`,
    ))
    .orderBy(desc(saasVentes.dateVente));

  return { clients, ventes, totaux: totauxVentes(ventes) };
}

// Rapport par période : clients apportés, ventes et commissions par état.
router.get('/rapport', authenticateCommercial, async (req, res) => {
  try {
    const periode = parsePeriode(req.query);
    const rapport = await loadRapport(req.commercial.id, periode);
    res.json({ periode, tauxCommission: COMMISSION_RATE_PERCENT, ...rapport });
  } catch (error) {
    const status = /Période|Dates de période|date de début/.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message });
  }
});

router.get('/rapport.csv', authenticateCommercial, async (req, res) => {
  try {
    const periode = parsePeriode(req.query);
    const [commercial] = await db.select({
      id: saasCommerciaux.id,
      nom: saasCommerciaux.nom,
      prenom: saasCommerciaux.prenom,
      codeCourt: saasCommerciaux.codeCourt,
    })
      .from(saasCommerciaux)
      .where(eq(saasCommerciaux.id, req.commercial.id))
      .limit(1);
    const codeCourt = commercial ? await ensureCodeCourt(db, commercial) : '';
    const rapport = await loadRapport(req.commercial.id, periode);
    const csv = buildRapportCsv({
      commercial: { ...commercial, codeCourt },
      periode,
      ...rapport,
    });
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="rapport-commercial-${periode.debut}-${periode.fin}.csv"`);
    res.send(csv);
  } catch (error) {
    const status = /Période|Dates de période|date de début/.test(error.message) ? 400 : 500;
    res.status(status).json({ error: error.message });
  }
});

export default router;
