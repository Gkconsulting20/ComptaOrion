// Module Paie togolaise (Cap, 12 déc. 2026) — réservé au forfait
// Premium, inclus pendant l'essai gratuit de 30 jours. Chargé à la
// demande côté frontend (chunk séparé) ; endpoints agrégés sobres :
// une requête par écran, isolation tenant stricte (entreprise_id du
// JWT, jamais du corps de la requête).
import express from 'express';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db.js';
import {
  bulletinsPaie, comptesBancaires, comptesComptables, congesEmployes,
  depenses, ecritures, employes, journaux, lignesEcritures, paiementsPaie,
  parametresPaie, periodesPaie, users,
} from '../schema.js';
import { getPlanCapabilities } from '../services/planEntitlements.js';
import {
  calculatePayslip, leaveBalance, sanitizePaieParameters, sanitizeRubrique,
  seniorityRate, seniorityYears, summarizePayslips,
} from '../services/paieService.js';
import {
  cancelPeriod, employerHeader, ensureRepriseColumns, generatePeriodBulletins, getPaieSettings,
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
    salaireMinimumCategorie: Number(body.salaireMinimumCategorie) > 0
      ? money(body.salaireMinimumCategorie) : null,
    dateDepart: isoDate(body.dateDepart) ? body.dateDepart : null,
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

const isDuplicateMatricule = (error) => {
  const chain = [error, error?.cause, error?.cause?.cause];
  return chain.some((e) => e && (e.code === '23505'
    || String(e.constraint || e.message || '').includes('employes_entreprise_matricule_unique')));
};

function fail(res, error, fallback) {
  const status = error?.status || 500;
  if (status >= 500) console.error('Erreur paie:', error?.message);
  return res.status(status).json({ error: status >= 500 ? fallback : error.message });
}

// Écran principal : paramètres + employés + périodes + comptes de
// trésorerie + en-tête employeur, en une réponse.
router.get('/bootstrap', async (req, res) => {
  try {
    await ensureRepriseColumns(db);
    const [settings, employees, periods, bankAccounts, employer, conges, depensesApprouvees] = await Promise.all([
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
      db.select().from(congesEmployes)
        .where(eq(congesEmployes.entrepriseId, req.entrepriseId))
        .orderBy(desc(congesEmployes.dateDebut)).limit(200),
      // Notes de frais validées remboursables via un bulletin
      // (ajustement remboursement_depense) : sans cette liste,
      // le sélecteur de l'interface reste toujours vide.
      db.select({
        id: depenses.id, description: depenses.description,
        beneficiaireEmployeId: depenses.beneficiaireEmployeId,
        montantApprouve: depenses.montantApprouve,
        montantRembourse: depenses.montantRembourse,
        statut: depenses.statut,
      }).from(depenses)
        .where(and(eq(depenses.entrepriseId, req.entrepriseId),
          inArray(depenses.statut, ['approuvée', 'partiellement_remboursée'])))
        .orderBy(desc(depenses.id)).limit(200),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const enrich = (employee) => {
      const taken = conges.filter((c) => c.employeId === employee.id)
        .reduce((sum, c) => sum + (Number(c.jours) || 0), 0);
      const years = seniorityYears(employee.dateEmbauche, today);
      return {
        ...publicEmployee(employee),
        ancienneteAnnees: years,
        primeAncienneteTaux: seniorityRate(years, settings.parametres),
        conges: leaveBalance(employee, taken, today, settings.parametres),
      };
    };
    res.json({
      parametres: settings.parametres,
      numeroCnss: settings.numeroCnss,
      employes: employees.map(enrich),
      conges,
      depensesApprouvees: depensesApprouvees.filter((d) =>
        Number(d.montantApprouve || 0) - Number(d.montantRembourse || 0) > 0),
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
      year: req.body?.annee || null,
      leave: req.body?.conges || null,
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
    await ensureRepriseColumns(db);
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
    // Identité unique : si un compte utilisateur de l'entreprise porte
    // le même e-mail, l'employé lui est lié (notes de frais = lui-même).
    if (values.email) {
      const [linkedUser] = await db.select({ id: users.id }).from(users)
        .where(and(eq(users.email, values.email),
          eq(users.entrepriseId, req.entrepriseId))).limit(1);
      if (linkedUser) values.userId = linkedUser.id;
    }
    const [created] = await db.insert(employes).values(values).returning();
    await logAudit({
      ...extractAuditInfo(req), action: 'CREATE', table: 'employes',
      recordId: created.id, nouvelleValeur: publicEmployee(created),
      description: `Employé créé (paie) : ${created.prenom} ${created.nom}`,
    });
    return res.status(201).json(publicEmployee(created));
  } catch (error) {
    if (isDuplicateMatricule(error)) {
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
    if (isDuplicateMatricule(error)) {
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

// --- Congés -------------------------------------------------------------

router.get('/conges', async (req, res) => {
  try {
    const rows = await db.select().from(congesEmployes)
      .where(eq(congesEmployes.entrepriseId, req.entrepriseId))
      .orderBy(desc(congesEmployes.dateDebut)).limit(200);
    res.json(rows);
  } catch (error) { fail(res, error, 'Impossible de charger les congés.'); }
});

router.post('/conges', async (req, res) => {
  const employeId = Number(req.body?.employeId);
  const { dateDebut, dateFin } = req.body || {};
  if (!safeId(employeId) || !isoDate(dateDebut) || !isoDate(dateFin) || dateFin < dateDebut) {
    return res.status(400).json({ error: 'Employé et dates de congé valides requis.' });
  }
  const joursCalcule = Math.round(
    (Date.parse(`${dateFin}T00:00:00Z`) - Date.parse(`${dateDebut}T00:00:00Z`)) / 86400000,
  ) + 1;
  const jours = Number(req.body?.jours) > 0 ? Number(req.body.jours) : joursCalcule;
  try {
    const [employee] = await db.select({ id: employes.id }).from(employes)
      .where(and(eq(employes.id, employeId), eq(employes.entrepriseId, req.entrepriseId))).limit(1);
    if (!employee) return res.status(404).json({ error: 'Employé introuvable.' });
    const [created] = await db.insert(congesEmployes).values({
      entrepriseId: req.entrepriseId, employeId, dateDebut, dateFin,
      jours: jours.toFixed(2), motif: text(req.body?.motif, 255),
    }).returning();
    await logAudit({
      ...extractAuditInfo(req), action: 'CREATE', table: 'conges_employes',
      recordId: created.id, nouvelleValeur: created,
      description: `Congé enregistré : ${jours} j du ${dateDebut} au ${dateFin}`,
    });
    return res.status(201).json(created);
  } catch (error) { return fail(res, error, 'Impossible d’enregistrer le congé.'); }
});

router.delete('/conges/:id', async (req, res) => {
  if (!safeId(req.params.id)) return res.status(400).json({ error: 'Congé invalide.' });
  try {
    const [deleted] = await db.delete(congesEmployes)
      .where(and(eq(congesEmployes.id, Number(req.params.id)),
        eq(congesEmployes.entrepriseId, req.entrepriseId))).returning();
    if (!deleted) return res.status(404).json({ error: 'Congé introuvable.' });
    return res.json({ ok: true });
  } catch (error) { return fail(res, error, 'Impossible de supprimer le congé.'); }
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

/**
 * Export CSV des écritures comptables générées par la paie
 * (validation, paiement, contrepassations), pour les auditeurs.
 * ?annee=2026[&mois=1] — comptes réellement utilisés (SYSCOHADA par
 * défaut, comptes personnalisés de l'entreprise le cas échéant).
 */
router.get('/ecritures.csv', async (req, res) => {
  try {
    const annee = Number(req.query.annee);
    const mois = req.query.mois ? Number(req.query.mois) : null;
    if (!Number.isInteger(annee)) {
      return res.status(400).json({ error: 'Paramètre annee requis.' });
    }
    const conditions = [
      eq(periodesPaie.entrepriseId, req.entrepriseId),
      eq(periodesPaie.annee, annee),
    ];
    if (mois) conditions.push(eq(periodesPaie.mois, mois));
    const periodes = await db.select().from(periodesPaie)
      .where(and(...conditions)).orderBy(asc(periodesPaie.mois));
    const ids = [...new Set(periodes.flatMap((p) => [
      p.ecritureId, p.ecriturePaiementId, p.ecritureContrepassationId,
    ]).filter(Boolean))];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [[
      'Période', 'Date', 'Journal', 'N° pièce', 'Libellé écriture',
      'Compte', 'Intitulé du compte', 'Libellé ligne', 'Débit', 'Crédit',
    ].map(esc).join(';')];
    let totalDebit = 0; let totalCredit = 0;
    if (ids.length > 0) {
      const lignes = await db.select({
        ecritureId: lignesEcritures.ecritureId,
        debit: lignesEcritures.debit, credit: lignesEcritures.credit,
        libelleLigne: lignesEcritures.libelle,
        numero: comptesComptables.numero, intitule: comptesComptables.nom,
        date: ecritures.dateEcriture, libelle: ecritures.libelle,
        numeroPiece: ecritures.numeroPiece, journalCode: journaux.code,
      }).from(lignesEcritures)
        .innerJoin(ecritures, eq(ecritures.id, lignesEcritures.ecritureId))
        .innerJoin(comptesComptables, eq(comptesComptables.id, lignesEcritures.compteComptableId))
        .leftJoin(journaux, eq(journaux.id, ecritures.journalId))
        .where(and(
          eq(lignesEcritures.entrepriseId, req.entrepriseId),
          inArray(lignesEcritures.ecritureId, ids),
        ))
        .orderBy(asc(ecritures.dateEcriture), asc(lignesEcritures.ecritureId), asc(lignesEcritures.id));
      const periodeParEcriture = new Map();
      for (const p of periodes) {
        for (const id of [p.ecritureId, p.ecriturePaiementId, p.ecritureContrepassationId]) {
          if (id) periodeParEcriture.set(id, `${p.annee}-${String(p.mois).padStart(2, '0')}`);
        }
      }
      for (const l of lignes) {
        totalDebit += Number(l.debit || 0);
        totalCredit += Number(l.credit || 0);
        rows.push([
          periodeParEcriture.get(l.ecritureId) || '',
          String(l.date).slice(0, 10), l.journalCode || '', l.numeroPiece || '',
          l.libelle || '', l.numero || '', l.intitule || '', l.libelleLigne || '',
          Number(l.debit || 0).toFixed(2), Number(l.credit || 0).toFixed(2),
        ].map(esc).join(';'));
      }
    }
    rows.push(['', '', '', '', 'TOTAUX', '', '', '',
      totalDebit.toFixed(2), totalCredit.toFixed(2)].map(esc).join(';'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename=ecritures_paie_${annee}${mois ? `_${String(mois).padStart(2, '0')}` : ''}.csv`);
    return res.send('\uFEFF' + rows.join('\r\n'));
  } catch (error) {
    return fail(res, error, 'Export des écritures de paie impossible.');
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
      db.select().from(congesEmployes)
        .where(eq(congesEmployes.entrepriseId, req.entrepriseId))
        .orderBy(desc(congesEmployes.dateDebut)).limit(200),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const enrich = (employee) => {
      const taken = conges.filter((c) => c.employeId === employee.id)
        .reduce((sum, c) => sum + (Number(c.jours) || 0), 0);
      const years = seniorityYears(employee.dateEmbauche, today);
      return {
        ...publicEmployee(employee),
        ancienneteAnnees: years,
        primeAncienneteTaux: seniorityRate(years, settings.parametres),
        conges: leaveBalance(employee, taken, today, settings.parametres),
      };
    };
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
        throw Object.assign(new Error('Période verrouillée : les ajustements ne sont possibles qu’en préparation.'), { status: 409 });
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
