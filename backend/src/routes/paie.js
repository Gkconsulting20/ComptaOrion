// Module Paie togolaise (Cap, 12 déc. 2026) — réservé au forfait
// Premium, inclus pendant l'essai gratuit de 30 jours. Chargé à la
// demande côté frontend (chunk séparé) ; endpoints agrégés sobres :
// une requête par écran, isolation tenant stricte (entreprise_id du
// JWT, jamais du corps de la requête).
import express from 'express';
import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db.js';
import {
  bulletinsPaie, comptesBancaires, employes, paiementsPaie,
  parametresPaie, periodesPaie,
} from '../schema.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import {
  calculatePayslip, sanitizePaieParameters, sanitizeRubrique, summarizePayslips,
} from '../services/paieService.js';
import {
  cancelPeriod, employerHeader, generatePeriodBulletins, getPaieSettings,
  payPeriod, recalculateBulletin, validatePeriod,
} from '../services/paiePeriodService.js';
import { logAudit, extractAuditInfo } from '../utils/auditLogger.js';

const router = express.Router();

// Garde Premium en tête (modèle association-accounting.js) : lecture
// comme écriture refusées en Base, sans exposer les salaires.
router.use(async (req, res, next) => {
  try {
    const { payroll } = await getPlanCapabilities(db, req.entrepriseId, { cache: false });
    if (!payroll) {
      return res.status(403).json({
        error: 'La paie est réservée au forfait Premium (incluse pendant l’essai gratuit de 30 jours).',
        code: 'PREMIUM_REQUIRED',
      });
    }
    return next();
  } catch (error) {
    console.error('Erreur contrôle forfait paie:', error.message);
    return res.status(500).json({ error: 'Impossible de vérifier votre forfait.' });
  }
});

const safeId = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const isoDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const text = (value, max = 255) => {
  const cleaned = String(value ?? '').trim();
  return cleaned ? cleaned.slice(0, max) : null;
};
const money = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= 999999999 ? number.toFixed(2) : '0.00';
};

function employeeValues(body, entrepriseId) {
  const rubriques = Array.isArray(body.rubriquesRecurrentes)
    ? body.rubriquesRecurrentes.map(sanitizeRubrique).filter(Boolean).slice(0, 30) : [];
  return {
    entrepriseId: Number(entrepriseId),
    matricule: text(body.matricule, 50),
    nom: text(body.nom, 100),
    prenom: text(body.prenom, 100),
    numeroCNPS: text(body.numeroCnss ?? body.numeroCNPS, 50),
    dateNaissance: isoDate(body.dateNaissance) ? body.dateNaissance : null,
    telephone: text(body.telephone, 50),
    email: text(body.email, 255),
    adresse: text(body.adresse, 500),
    poste: text(body.poste, 100),
    categorie: text(body.categorie, 100),
    departement: text(body.departement, 100),
    typeContrat: text(body.typeContrat, 50) || 'CDI',
    dateEmbauche: isoDate(body.dateEmbauche) ? body.dateEmbauche : null,
    dateFinContrat: isoDate(body.dateFinContrat) ? body.dateFinContrat : null,
    salaireBase: money(body.salaireBase),
    indemnitesRegulieresTransport: money(body.indemnitesRegulieresTransport),
    indemnitesRegulieresLogement: money(body.indemnitesRegulieresLogement),
    indemnitesRegulieresAutres: money(body.indemnitesRegulieresAutres),
    avantagesNatureLogement: money(body.avantagesNatureLogement),
    avantagesNatureVehicule: money(body.avantagesNatureVehicule),
    avantagesNatureAutres: money(body.avantagesNatureAutres),
    personnesACharge: Math.min(30, Math.max(0, Math.floor(Number(body.personnesACharge) || 0))),
    modePaiement: ['virement', 'especes', 'mobile_money', 'cheque'].includes(body.modePaiement)
      ? body.modePaiement : 'virement',
    rubriquesRecurrentes: rubriques,
    actif: body.actif !== false,
    updatedAt: new Date(),
  };
}

function publicEmployee(employee) {
  return { ...employee, numeroCnss: employee.numeroCNPS || null };
}

function fail(res, error, fallback) {
  const status = error?.status || 500;
  if (status >= 500) console.error('Erreur paie:', error?.message);
  return res.status(status).json({ error: status >= 500 ? fallback : error.message });
}

// Écran principal : paramètres + employés + périodes + comptes de
// trésorerie + en-tête employeur, en une réponse.
router.get('/bootstrap', async (req, res) => {
  try {
    const [settings, employees, periods, bankAccounts, employer] = await Promise.all([
      getPaieSettings(db, req.entrepriseId),
      db.select().from(employes)
        .where(eq(employes.entrepriseId, req.entrepriseId))
        .orderBy(employes.nom, employes.prenom),
      db.select().from(periodesPaie)
        .where(eq(periodesPaie.entrepriseId, req.entrepriseId))
        .orderBy(desc(periodesPaie.annee), desc(periodesPaie.mois)).limit(36),
      db.select({
        id: comptesBancaires.id, nomCompte: comptesBancaires.nomCompte,
        type: comptesBancaires.type, banque: comptesBancaires.banque,
      }).from(comptesBancaires)
        .where(and(eq(comptesBancaires.entrepriseId, req.entrepriseId), eq(comptesBancaires.actif, true))),
      employerHeader(db, req.entrepriseId),
    ]);
    res.json({
      parametres: settings.parametres,
      numeroCnss: settings.numeroCnss,
      employes: employees.map(publicEmployee),
      periodes: periods,
      comptesBancaires: bankAccounts,
      employeur: employer,
    });
  } catch (error) {
    fail(res, error, 'Impossible de charger le module Paie.');
  }
});

router.get('/parametres', async (req, res) => {
  try {
    const settings = await getPaieSettings(db, req.entrepriseId);
    res.json({ parametres: settings.parametres, numeroCnss: settings.numeroCnss });
  } catch (error) {
    fail(res, error, 'Impossible de charger les paramètres de paie.');
  }
});

router.put('/parametres', async (req, res) => {
  try {
    const parametres = sanitizePaieParameters(req.body?.parametres || {});
    const numeroCnss = text(req.body?.numeroCnss, 50);
    const [row] = await db.insert(parametresPaie).values({
      entrepriseId: req.entrepriseId, parametres, numeroCnss,
    }).onConflictDoUpdate({
      target: parametresPaie.entrepriseId,
      set: { parametres, numeroCnss, updatedAt: new Date() },
    }).returning();
    await logAudit({
      ...extractAuditInfo(req), action: 'UPDATE', table: 'parametres_paie',
      recordId: row.id, nouvelleValeur: { parametres, numeroCnss },
      description: 'Paramètres de paie mis à jour',
    });
    res.json({ parametres, numeroCnss });
  } catch (error) {
    fail(res, error, 'Impossible d’enregistrer les paramètres de paie.');
  }
});

// Calcul pur (simulation) : n'écrit rien — autorisé en démo lecture seule.
router.post('/calculer', async (req, res) => {
  try {
    const settings = await getPaieSettings(db, req.entrepriseId);
    const employee = req.body?.employee || {};
    const payslip = calculatePayslip({
      employee: {
        ...employee,
        salaireBase: Number(employee.salaireBase) || 0,
        personnesACharge: Number(employee.personnesACharge) || 0,
      },
      rubriques: Array.isArray(req.body?.rubriques) ? req.body.rubriques : null,
      adjustments: Array.isArray(req.body?.adjustments) ? req.body.adjustments : [],
      parameters: req.body?.parametres
        ? sanitizePaieParameters(req.body.parametres) : settings.parametres,
      month: req.body?.mois || 1,
      prior: req.body?.prior || null,
    });
    const { parameters, ...result } = payslip;
    res.json(result);
  } catch (error) {
    fail(res, error, 'Impossible de calculer ce bulletin.');
  }
});

// --- Employés -----------------------------------------------------------

router.get('/employes', async (req, res) => {
  try {
    const employees = await db.select().from(employes)
      .where(eq(employes.entrepriseId, req.entrepriseId))
      .orderBy(employes.nom, employes.prenom);
    res.json(employees.map(publicEmployee));
  } catch (error) {
    fail(res, error, 'Impossible de charger les employés.');
  }
});

router.post('/employes', async (req, res) => {
  const values = employeeValues(req.body || {}, req.entrepriseId);
  if (!values.nom || !values.prenom) {
    return res.status(400).json({ error: 'Le nom et le prénom de l’employé sont requis.' });
  }
  try {
    const [created] = await db.insert(employes).values(values).returning();
    await logAudit({
      ...extractAuditInfo(req), action: 'CREATE', table: 'employes',
      recordId: created.id, nouvelleValeur: publicEmployee(created),
      description: `Employé créé (paie) : ${created.prenom} ${created.nom}`,
    });
    return res.status(201).json(publicEmployee(created));
  } catch (error) {
    if (String(error?.message || '').includes('employes_entreprise_matricule_unique')) {
      return res.status(409).json({ error: 'Ce matricule est déjà utilisé dans votre entreprise.' });
    }
    return fail(res, error, 'Impossible de créer l’employé.');
  }
});

router.put('/employes/:id', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Employé invalide.' });
  const values = employeeValues(req.body || {}, req.entrepriseId);
  if (!values.nom || !values.prenom) {
    return res.status(400).json({ error: 'Le nom et le prénom de l’employé sont requis.' });
  }
  try {
    const [updated] = await db.update(employes).set(values)
      .where(and(eq(employes.id, Number(req.params.id)), eq(employes.entrepriseId, req.entrepriseId)))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Employé introuvable.' });
    await logAudit({
      ...extractAuditInfo(req), action: 'UPDATE', table: 'employes',
      recordId: updated.id, nouvelleValeur: publicEmployee(updated),
      description: `Employé mis à jour (paie) : ${updated.prenom} ${updated.nom}`,
    });
    return res.json(publicEmployee(updated));
  } catch (error) {
    if (String(error?.message || '').includes('employes_entreprise_matricule_unique')) {
      return res.status(409).json({ error: 'Ce matricule est déjà utilisé dans votre entreprise.' });
    }
    return fail(res, error, 'Impossible de mettre à jour l’employé.');
  }
});

// Désactivation (jamais de suppression physique : les bulletins passés
// doivent rester rattachés à l'employé).
router.delete('/employes/:id', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Employé invalide.' });
  try {
    const [updated] = await db.update(employes)
      .set({ actif: false, updatedAt: new Date() })
      .where(and(eq(employes.id, Number(req.params.id)), eq(employes.entrepriseId, req.entrepriseId)))
      .returning();
    if (!updated) return res.status(404).json({ error: 'Employé introuvable.' });
    return res.json(publicEmployee(updated));
  } catch (error) {
    return fail(res, error, 'Impossible de désactiver l’employé.');
  }
});

// --- Périodes -----------------------------------------------------------

router.get('/periodes', async (req, res) => {
  try {
    const periods = await db.select().from(periodesPaie)
      .where(eq(periodesPaie.entrepriseId, req.entrepriseId))
      .orderBy(desc(periodesPaie.annee), desc(periodesPaie.mois)).limit(60);
    res.json(periods);
  } catch (error) {
    fail(res, error, 'Impossible de charger les périodes de paie.');
  }
});

router.post('/periodes', async (req, res) => {
  const annee = Math.floor(Number(req.body?.annee));
  const mois = Math.floor(Number(req.body?.mois));
  if (!(annee >= 2000 && annee <= 2100) || !(mois >= 1 && mois <= 12)) {
    return res.status(400).json({ error: 'Année et mois de paie invalides.' });
  }
  try {
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx.select().from(periodesPaie)
        .where(and(
          eq(periodesPaie.entrepriseId, req.entrepriseId),
          eq(periodesPaie.annee, annee), eq(periodesPaie.mois, mois),
        )).limit(1);
      if (existing && existing.statut !== 'annulee') {
        throw Object.assign(new Error('Cette période de paie existe déjà.'), { status: 409 });
      }
      let periode = existing;
      if (existing) {
        // Période annulée : on la rouvre en brouillon (les écritures de
        // contrepassation restent dans les journaux).
        [periode] = await tx.update(periodesPaie).set({
          statut: 'brouillon', ecritureId: null, ecriturePaiementId: null,
          datePaiement: null, valideeLe: null, payeeLe: null, annuleeLe: null,
          motifAnnulation: null, updatedAt: new Date(),
        }).where(eq(periodesPaie.id, existing.id)).returning();
        await tx.update(bulletinsPaie).set({ statut: 'brouillon', ajustements: [] })
          .where(eq(bulletinsPaie.periodeId, periode.id));
      } else {
        [periode] = await tx.insert(periodesPaie).values({
          entrepriseId: req.entrepriseId, annee, mois, statut: 'brouillon',
          userId: req.user?.id || null,
        }).returning();
      }
      const generated = await generatePeriodBulletins(tx, req.entrepriseId, periode);
      await logAudit({
        ...extractAuditInfo(req), action: 'CREATE', table: 'periodes_paie',
        recordId: periode.id, nouvelleValeur: { annee, mois, totaux: generated.totaux },
        description: `Période de paie créée : ${String(mois).padStart(2, '0')}/${annee}`,
        executor: tx, required: true,
      });
      return generated;
    });
    return res.status(201).json({ periode: result.periode, totaux: result.totaux });
  } catch (error) {
    return fail(res, error, 'Impossible de créer la période de paie.');
  }
});

router.get('/periodes/:id', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Période invalide.' });
  try {
    const [periode] = await db.select().from(periodesPaie)
      .where(and(eq(periodesPaie.id, Number(req.params.id)), eq(periodesPaie.entrepriseId, req.entrepriseId)))
      .limit(1);
    if (!periode) return res.status(404).json({ error: 'Période de paie introuvable.' });
    const [bulletins, paiements, employer] = await Promise.all([
      db.select().from(bulletinsPaie)
        .where(and(eq(bulletinsPaie.periodeId, periode.id), eq(bulletinsPaie.entrepriseId, req.entrepriseId)))
        .orderBy(bulletinsPaie.id),
      db.select().from(paiementsPaie)
        .where(and(eq(paiementsPaie.periodeId, periode.id), eq(paiementsPaie.entrepriseId, req.entrepriseId))),
      employerHeader(db, req.entrepriseId),
    ]);
    const totaux = summarizePayslips(bulletins.map((b) => b.detail));
    // États récapitulatifs : DRC CNSS+AMU et bordereau IRPP (exports
    // PDF/CSV côté frontend, aucune télédéclaration).
    const parametres = periode.parametresSnapshot
      ? sanitizePaieParameters(periode.parametresSnapshot)
      : (await getPaieSettings(db, req.entrepriseId)).parametres;
    const echeance = (day) => {
      const next = new Date(Date.UTC(periode.annee, periode.mois, day));
      return next.toISOString().slice(0, 10);
    };
    res.json({
      periode, bulletins, paiements, employeur: employer, totaux, parametres,
      etats: {
        drc: {
          titre: 'Déclaration récapitulative CNSS + AMU (DRC)',
          echeance: echeance(parametres.deadlines.drcDay),
          baseCnss: totaux.baseCnss, baseAmu: totaux.baseAmu,
          cnssSalarie: totaux.cnssSalarie, cnssEmployeur: totaux.cnssEmployeur,
          amuSalarie: totaux.amuSalarie, amuEmployeur: totaux.amuEmployeur,
          formation: totaux.training, total: totaux.aReverserCnssAmu,
        },
        irpp: {
          titre: 'Bordereau de reversement IRPP',
          echeance: echeance(parametres.deadlines.irppDay),
          regularisation: parametres.deadlines.regularization,
          das: parametres.deadlines.das,
          irpp: totaux.irpp, taxeSalaires: totaux.salaryTax,
          total: totaux.aReverserIrpp,
        },
      },
    });
  } catch (error) {
    fail(res, error, 'Impossible de charger la période de paie.');
  }
});

router.post('/periodes/:id/generer', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Période invalide.' });
  try {
    const result = await db.transaction(async (tx) => {
      const [periode] = await tx.select().from(periodesPaie)
        .where(and(eq(periodesPaie.id, Number(req.params.id)), eq(periodesPaie.entrepriseId, req.entrepriseId)))
        .for('update').limit(1);
      if (!periode) throw Object.assign(new Error('Période de paie introuvable.'), { status: 404 });
      return generatePeriodBulletins(tx, req.entrepriseId, periode);
    });
    res.json({ periode: result.periode, totaux: result.totaux });
  } catch (error) {
    fail(res, error, 'Impossible de générer les bulletins.');
  }
});

router.put('/periodes/:id/bulletins/:bulletinId/ajustements', async (req, res) => {
  if (!safeId(req.params.id) || !safeId(req.params.bulletinId)) {
    return res.status(400).json({ error: 'Période ou bulletin invalide.' });
  }
  const adjustments = Array.isArray(req.body?.ajustements)
    ? req.body.ajustements.slice(0, 50) : null;
  if (!adjustments) return res.status(400).json({ error: 'Ajustements invalides.' });
  try {
    const result = await db.transaction(async (tx) => {
      const [periode] = await tx.select().from(periodesPaie)
        .where(and(eq(periodesPaie.id, Number(req.params.id)), eq(periodesPaie.entrepriseId, req.entrepriseId)))
        .for('update').limit(1);
      if (!periode) throw Object.assign(new Error('Période de paie introuvable.'), { status: 404 });
      if (periode.statut !== 'brouillon') {
        throw Object.assign(new Error('Période verrouillée : les ajustements ne sont possibles qu’en brouillon.'), { status: 409 });
      }
      const [bulletin] = await tx.select().from(bulletinsPaie)
        .where(and(
          eq(bulletinsPaie.id, Number(req.params.bulletinId)),
          eq(bulletinsPaie.periodeId, periode.id),
          eq(bulletinsPaie.entrepriseId, req.entrepriseId),
        )).limit(1);
      if (!bulletin) throw Object.assign(new Error('Bulletin introuvable.'), { status: 404 });
      return recalculateBulletin(tx, req.entrepriseId, periode, bulletin, adjustments);
    });
    res.json(result);
  } catch (error) {
    fail(res, error, 'Impossible de recalculer le bulletin.');
  }
});

router.post('/periodes/:id/valider', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Période invalide.' });
  try {
    const result = await db.transaction(async (tx) => {
      const validated = await validatePeriod(tx, req.entrepriseId, Number(req.params.id), req.user?.id || null);
      await logAudit({
        ...extractAuditInfo(req), action: 'UPDATE', table: 'periodes_paie',
        recordId: validated.periode.id,
        nouvelleValeur: { statut: 'validee', ecritureId: validated.ecriture.id, totaux: validated.totaux },
        description: `Paie validée : ${String(validated.periode.mois).padStart(2, '0')}/${validated.periode.annee} (écriture ${validated.ecriture.numeroEcriture})`,
        executor: tx, required: true,
      });
      return validated;
    });
    res.json({ periode: result.periode, ecriture: result.ecriture, totaux: result.totaux });
  } catch (error) {
    fail(res, error, 'Impossible de valider la paie (aucune écriture passée).');
  }
});

router.post('/periodes/:id/payer', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Période invalide.' });
  const datePaiement = isoDate(req.body?.datePaiement)
    ? req.body.datePaiement : new Date().toISOString().slice(0, 10);
  const modePaiement = ['virement', 'especes', 'mobile_money', 'cheque'].includes(req.body?.modePaiement)
    ? req.body.modePaiement : 'virement';
  const compteBancaireId = safeId(req.body?.compteBancaireId) ? Number(req.body.compteBancaireId) : null;
  try {
    const result = await db.transaction(async (tx) => {
      const paid = await payPeriod(tx, req.entrepriseId, Number(req.params.id), {
        datePaiement, modePaiement, compteBancaireId, userId: req.user?.id || null,
      });
      await logAudit({
        ...extractAuditInfo(req), action: 'UPDATE', table: 'periodes_paie',
        recordId: paid.periode.id,
        nouvelleValeur: { statut: 'payee', ecritureId: paid.ecriture.id, datePaiement, modePaiement },
        description: `Salaires payés : ${String(paid.periode.mois).padStart(2, '0')}/${paid.periode.annee}`,
        executor: tx, required: true,
      });
      return paid;
    });
    res.json({ periode: result.periode, ecriture: result.ecriture, totaux: result.totaux });
  } catch (error) {
    fail(res, error, 'Impossible de payer les salaires (aucune écriture passée).');
  }
});

router.post('/periodes/:id/annuler', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Période invalide.' });
  try {
    const result = await db.transaction(async (tx) => {
      const cancelled = await cancelPeriod(tx, req.entrepriseId, Number(req.params.id), {
        motif: text(req.body?.motif, 500),
        userId: req.user?.id || null,
      });
      await logAudit({
        ...extractAuditInfo(req), action: 'UPDATE', table: 'periodes_paie',
        recordId: cancelled.periode.id,
        nouvelleValeur: {
          statut: 'annulee',
          contrepassationId: cancelled.contrepassation?.id || null,
          contrepassationPaiementId: cancelled.contrepassationPaiement?.id || null,
        },
        description: `Paie annulée par contrepassation : ${String(cancelled.periode.mois).padStart(2, '0')}/${cancelled.periode.annee}`,
        executor: tx, required: true,
      });
      return cancelled;
    });
    res.json({
      periode: result.periode,
      contrepassation: result.contrepassation,
      contrepassationPaiement: result.contrepassationPaiement,
    });
  } catch (error) {
    fail(res, error, 'Impossible d’annuler la paie.');
  }
});

export default router;
