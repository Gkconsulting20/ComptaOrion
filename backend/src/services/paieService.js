// Module Paie togolaise — calcul pur, testable sans base de données.
//
// Défauts officiels vérifiés le 12 déc. 2026 (tous modifiables par
// entreprise, principe de Cap : aucun taux ni code bloqué) :
// - CNSS (décret 2012-038, cnss.tg) : pension employeur 12,5 % / salarié
//   4 %, prestations familiales 3 % employeur, risques professionnels 2 %
//   employeur (3 %/4 % si majoration notifiée). Aucun plafond, plancher
//   d'assiette = SMIG, avantages en nature inclus, remboursements de
//   frais et prestations familiales exclus.
// - AMU (privé depuis le 1er janv. 2024, gérée par la CNSS) : 10 % au
//   total, défaut 5 % employeur / 5 % salarié (employeur ≥ 50 %),
//   plancher SMIG, aucun plafond. Avantages en nature inclus par défaut
//   (paramètre : le point reste incertain dans les textes publics).
// - IRPP (loi de finances 2023) : barème annuel 0 % jusqu'à 900 000,
//   puis 3/10/15/20/25/30/35 % ; revenu net arrondi au millier inférieur,
//   impôt à la dizaine inférieure, pas de minimum de perception.
//   Revenu net : brut − pension obligatoire (≤ 6 % du brut) − cotisations
//   salariales maladie obligatoires (AMU) − retenues d'avantages en
//   nature, puis abattement forfaitaire 28 % sur la fraction ≤ 10 M
//   FCFA/an, puis charges de famille 10 000 FCFA/mois/personne (max 6).
//   Méthode mensuelle par défaut : cumulative sur l'année (impôt sur le
//   cumul annualisé − retenues déjà opérées), paramétrable en « simple ».
// - SMIG 52 500 FCFA/mois depuis le 1er janv. 2023.
// - Taxe sur les salaires supprimée en 2019 (défaut 0) ; formation
//   professionnelle : ligne libre, défaut 0.
// - Heures supplémentaires (majorations par défaut, paramétrables) :
//   +20 % (41e-48e h), +40 % (au-delà), +65 % dimanche/férié de jour,
//   +65 % nuit jour ouvrable, +100 % nuit dimanche/férié.
// - Congés (Code du travail 2021 art. 200-202 ; CCIT 2026 art. 49) :
//   2,5 jours calendaires par mois de service effectif (30/an), droit
//   après 1 an (prorata dès 6 mois par accord), allocation = 1/12 de la
//   rémunération de la période de référence.
// - Prime d'ancienneté (CCIT 2026 art. 40, en vigueur 20 mai 2026) :
//   majoration du salaire minimum de base de la catégorie : 2 % après
//   2 ans de présence, +1 % par année à partir de la 4e, plafond 35 %.
//   Cotisable CNSS/AMU et imposable IRPP comme un salaire.
// - Échéances : DRC CNSS+AMU et IRPP au plus tard le 15 du mois suivant,
//   régularisation IRPP le 15 janvier, DAS le 31 janvier.

export const DEFAULT_PAIE_PARAMETERS = Object.freeze({
  source: 'Défauts Togo vérifiés le 12 déc. 2026 (CNSS décret 2012-038, AMU 2024, IRPP LF 2023, SMIG 2023) — modifiables par entreprise.',
  smig: 52500,
  cnss: { pensionEmployer: 12.5, pensionEmployee: 4, family: 3, risk: 2 },
  amu: { total: 10, employer: 5, employee: 5, includeBenefits: true },
  irpp: {
    allowanceRate: 28,
    allowanceCapAnnual: 10000000,
    familyChargeMonthly: 10000,
    familyMax: 6,
    pensionDeductionCapRate: 6,
    method: 'cumulative',
    brackets: [
      { upTo: 900000, rate: 0 },
      { upTo: 3000000, rate: 3 },
      { upTo: 6000000, rate: 10 },
      { upTo: 9000000, rate: 15 },
      { upTo: 12000000, rate: 20 },
      { upTo: 15000000, rate: 25 },
      { upTo: 20000000, rate: 30 },
      { upTo: null, rate: 35 },
    ],
  },
  overtime: {
    monthlyHours: 173.33,
    h41to48: 20,
    over48: 40,
    sundayHolidayDay: 65,
    nightWeekday: 65,
    nightSundayHoliday: 100,
  },
  leave: { daysPerMonth: 2.5, allocationDivisor: 12, referenceDays: 30, payBalanceOnDeparture: true },
  seniority: { enabled: true, firstYears: 2, firstRate: 2, yearlyRate: 1, cap: 35 },
  absenceDivisor: 30,
  salaryTaxRate: 0,
  trainingRate: 0,
  deadlines: { drcDay: 15, irppDay: 15, regularization: '15 janvier', das: '31 janvier' },
});

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const roundFranc = (value) => Math.round(Number(value) || 0);
const clampRate = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 100 ? number : fallback;
};
const positiveNumber = (value, fallback, { allowZero = true } = {}) => {
  const number = Number(value);
  return Number.isFinite(number) && (allowZero ? number >= 0 : number > 0) ? number : fallback;
};

function sanitizeBrackets(raw) {
  const fallback = DEFAULT_PAIE_PARAMETERS.irpp.brackets;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return fallback.map((b) => ({ ...b }));
  const brackets = [];
  let previous = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const rate = clampRate(raw[i]?.rate, null);
    if (rate === null) return fallback.map((b) => ({ ...b }));
    const isLast = i === raw.length - 1;
    const upTo = raw[i]?.upTo === null || raw[i]?.upTo === '' ? null : Number(raw[i]?.upTo);
    if (isLast) {
      if (upTo !== null && !(Number.isFinite(upTo) && upTo > previous)) return fallback.map((b) => ({ ...b }));
      brackets.push({ upTo: null, rate });
    } else {
      if (!Number.isFinite(upTo) || upTo <= previous) return fallback.map((b) => ({ ...b }));
      brackets.push({ upTo, rate });
      previous = upTo;
    }
  }
  return brackets;
}

/** Fusionne les paramètres de l'entreprise avec les défauts officiels. */
export function sanitizePaieParameters(raw = {}) {
  const input = isObject(raw) ? raw : {};
  const d = DEFAULT_PAIE_PARAMETERS;
  const cnss = isObject(input.cnss) ? input.cnss : {};
  const amu = isObject(input.amu) ? input.amu : {};
  const irpp = isObject(input.irpp) ? input.irpp : {};
  const overtime = isObject(input.overtime) ? input.overtime : {};
  const leave = isObject(input.leave) ? input.leave : {};
  const seniority = isObject(input.seniority) ? input.seniority : {};
  const deadlines = isObject(input.deadlines) ? input.deadlines : {};

  const amuTotal = clampRate(amu.total, d.amu.total);
  let amuEmployer = clampRate(amu.employer, d.amu.employer);
  let amuEmployee = clampRate(amu.employee, d.amu.employee);
  // Répartition légale : employeur ≥ 50 % du total, somme = total.
  // Une saisie incohérente est ramenée à la répartition par défaut 50/50
  // du total choisi plutôt que de produire un bulletin faux.
  if (Math.abs(amuEmployer + amuEmployee - amuTotal) > 0.01 || amuEmployer < amuTotal / 2 - 0.001) {
    amuEmployer = amuTotal / 2;
    amuEmployee = amuTotal / 2;
  }

  return {
    source: typeof input.source === 'string' && input.source.trim()
      ? input.source.trim().slice(0, 500) : d.source,
    smig: positiveNumber(input.smig, d.smig),
    cnss: {
      pensionEmployer: clampRate(cnss.pensionEmployer, d.cnss.pensionEmployer),
      pensionEmployee: clampRate(cnss.pensionEmployee, d.cnss.pensionEmployee),
      family: clampRate(cnss.family, d.cnss.family),
      risk: clampRate(cnss.risk, d.cnss.risk),
    },
    amu: {
      total: amuTotal,
      employer: amuEmployer,
      employee: amuEmployee,
      includeBenefits: amu.includeBenefits !== false,
    },
    irpp: {
      allowanceRate: clampRate(irpp.allowanceRate, d.irpp.allowanceRate),
      allowanceCapAnnual: positiveNumber(irpp.allowanceCapAnnual, d.irpp.allowanceCapAnnual),
      familyChargeMonthly: positiveNumber(irpp.familyChargeMonthly, d.irpp.familyChargeMonthly),
      familyMax: Math.min(30, Math.max(0, Math.floor(positiveNumber(irpp.familyMax, d.irpp.familyMax)))),
      pensionDeductionCapRate: clampRate(irpp.pensionDeductionCapRate, d.irpp.pensionDeductionCapRate),
      method: irpp.method === 'simple' ? 'simple' : 'cumulative',
      brackets: sanitizeBrackets(irpp.brackets),
    },
    overtime: {
      monthlyHours: positiveNumber(overtime.monthlyHours, d.overtime.monthlyHours, { allowZero: false }),
      h41to48: clampRate(overtime.h41to48, d.overtime.h41to48),
      over48: clampRate(overtime.over48, d.overtime.over48),
      sundayHolidayDay: clampRate(overtime.sundayHolidayDay, d.overtime.sundayHolidayDay),
      nightWeekday: clampRate(overtime.nightWeekday, d.overtime.nightWeekday),
      nightSundayHoliday: clampRate(overtime.nightSundayHoliday, d.overtime.nightSundayHoliday),
    },
    leave: {
      daysPerMonth: positiveNumber(leave.daysPerMonth, d.leave.daysPerMonth),
      allocationDivisor: positiveNumber(leave.allocationDivisor, d.leave.allocationDivisor, { allowZero: false }),
      referenceDays: positiveNumber(leave.referenceDays, d.leave.referenceDays, { allowZero: false }),
      payBalanceOnDeparture: leave.payBalanceOnDeparture !== false,
    },
    seniority: {
      enabled: seniority.enabled !== false,
      firstYears: positiveNumber(seniority.firstYears, d.seniority.firstYears),
      firstRate: clampRate(seniority.firstRate, d.seniority.firstRate),
      yearlyRate: clampRate(seniority.yearlyRate, d.seniority.yearlyRate),
      cap: clampRate(seniority.cap, d.seniority.cap),
    },
    absenceDivisor: positiveNumber(input.absenceDivisor, d.absenceDivisor, { allowZero: false }),
    salaryTaxRate: clampRate(input.salaryTaxRate, d.salaryTaxRate),
    trainingRate: clampRate(input.trainingRate, d.trainingRate),
    deadlines: {
      drcDay: Math.min(28, Math.max(1, Math.floor(positiveNumber(deadlines.drcDay, d.deadlines.drcDay, { allowZero: false })))),
      irppDay: Math.min(28, Math.max(1, Math.floor(positiveNumber(deadlines.irppDay, d.deadlines.irppDay, { allowZero: false })))),
      regularization: String(deadlines.regularization || d.deadlines.regularization).slice(0, 60),
      das: String(deadlines.das || d.deadlines.das).slice(0, 60),
    },
  };
}

export const RUBRIQUE_TYPES = ['gain', 'avantage', 'remboursement', 'retenue_net'];

/**
 * Rubriques par défaut d'un employé à partir de sa fiche : salaire de
 * base, indemnités espèces (transport/logement/autres) et avantages en
 * nature. Drapeaux par défaut : espèces oui/oui/oui, avantages
 * oui/paramètre AMU/oui, remboursement de frais réels non/non/non.
 */
export function defaultRubriquesFromEmployee(employee = {}) {
  const amount = (value) => Number(value) || 0;
  const rubriques = [];
  const push = (code, label, type, value, flags) => {
    if (amount(value) !== 0) rubriques.push({ code, label, type, amount: amount(value), ...flags });
  };
  push('BASE', 'Salaire de base', 'gain', employee.salaireBase, { cnss: true, amu: true, irpp: true });
  push('IND_TRANSPORT', 'Indemnité de transport', 'gain', employee.indemnitesRegulieresTransport, { cnss: true, amu: true, irpp: true });
  push('IND_LOGEMENT', 'Indemnité de logement', 'gain', employee.indemnitesRegulieresLogement, { cnss: true, amu: true, irpp: true });
  push('IND_AUTRES', 'Autres indemnités', 'gain', employee.indemnitesRegulieresAutres, { cnss: true, amu: true, irpp: true });
  push('AV_LOGEMENT', 'Avantage en nature — logement', 'avantage', employee.avantagesNatureLogement, { cnss: true, amu: true, irpp: true });
  push('AV_VEHICULE', 'Avantage en nature — véhicule', 'avantage', employee.avantagesNatureVehicule, { cnss: true, amu: true, irpp: true });
  push('AV_AUTRES', 'Avantages en nature — autres', 'avantage', employee.avantagesNatureAutres, { cnss: true, amu: true, irpp: true });
  const recurrentes = Array.isArray(employee.rubriquesRecurrentes) ? employee.rubriquesRecurrentes : [];
  for (const rubrique of recurrentes) {
    const clean = sanitizeRubrique(rubrique);
    if (clean) rubriques.push(clean);
  }
  return rubriques;
}

export function sanitizeRubrique(raw) {
  if (!isObject(raw)) return null;
  const amount = Number(raw.amount);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 999999999) return null;
  const type = RUBRIQUE_TYPES.includes(raw.type) ? raw.type : 'gain';
  const defaults = type === 'remboursement'
    ? { cnss: false, amu: false, irpp: false }
    : { cnss: true, amu: true, irpp: true };
  return {
    code: String(raw.code || 'RUBRIQUE').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 40) || 'RUBRIQUE',
    label: String(raw.label || 'Rubrique').trim().slice(0, 160) || 'Rubrique',
    type,
    amount: roundFranc(amount),
    cnss: typeof raw.cnss === 'boolean' ? raw.cnss : defaults.cnss,
    amu: typeof raw.amu === 'boolean' ? raw.amu : defaults.amu,
    irpp: typeof raw.irpp === 'boolean' ? raw.irpp : defaults.irpp,
    ...(Number.isFinite(Number(raw.quantity)) && raw.quantity !== undefined && raw.quantity !== null
      ? { quantity: Number(raw.quantity) } : {}),
    ...(Number.isFinite(Number(raw.rate)) && raw.rate !== undefined && raw.rate !== null
      ? { rate: Number(raw.rate) } : {}),
    ...(Number.isSafeInteger(Number(raw.depenseId)) && Number(raw.depenseId) > 0
      ? { depenseId: Number(raw.depenseId) } : {}),
  };
}

/**
 * Transforme les ajustements ponctuels du mois en rubriques.
 * Types : prime, indemnite, avantage, remboursement, absence (jours ou
 * montant), heures_sup (heures + catégorie de majoration), avance
 * (retenue sur net, compte 422), retenue_net.
 */
export function rubriquesFromAdjustments(adjustments = [], employee = {}, parameters) {
  const params = sanitizePaieParameters(parameters);
  const salaireBase = Number(employee.salaireBase) || 0;
  const rubriques = [];
  for (const raw of Array.isArray(adjustments) ? adjustments : []) {
    if (!isObject(raw)) continue;
    const label = String(raw.label || '').trim().slice(0, 160);
    const amount = Number(raw.amount);
    switch (raw.type) {
      case 'heures_sup': {
        const hours = Number(raw.hours);
        if (!Number.isFinite(hours) || hours <= 0 || hours > 400) break;
        const majoration = params.overtime[raw.category] ?? params.overtime.h41to48;
        const hourly = Number(raw.hourlyRate) > 0
          ? Number(raw.hourlyRate) : salaireBase / params.overtime.monthlyHours;
        const value = Number.isFinite(amount) && amount > 0
          ? amount : hours * hourly * (1 + majoration / 100);
        rubriques.push(sanitizeRubrique({
          code: 'HEURES_SUP', label: label || `Heures supplémentaires (+${majoration} %)`,
          type: 'gain', amount: value, quantity: hours, rate: majoration,
          cnss: raw.cnss, amu: raw.amu, irpp: raw.irpp,
        }));
        break;
      }
      case 'absence': {
        const days = Number(raw.days);
        const value = Number.isFinite(amount) && amount !== 0
          ? -Math.abs(amount)
          : Number.isFinite(days) && days > 0
            ? -(days * salaireBase) / params.absenceDivisor : 0;
        if (!value) break;
        rubriques.push(sanitizeRubrique({
          code: 'ABSENCE', label: label || `Absence (${days} j)`, type: 'gain',
          amount: value, quantity: Number.isFinite(days) ? days : undefined,
          cnss: raw.cnss, amu: raw.amu, irpp: raw.irpp,
        }));
        break;
      }
      case 'avance':
        if (Number.isFinite(amount) && amount > 0) {
          rubriques.push(sanitizeRubrique({
            code: 'AVANCE', label: label || 'Avance sur salaire (reprise)',
            type: 'retenue_net', amount: -Math.abs(amount), cnss: false, amu: false, irpp: false,
          }));
        }
        break;
      case 'remboursement_depense':
        // Note de frais validée remboursée via la paie : pas un salaire,
        // ni cotisable ni imposable, ajouté au net (Cap, 12 déc. 2026).
        if (Number.isFinite(amount) && amount > 0) {
          rubriques.push(sanitizeRubrique({
            code: 'REMB_DEPENSE',
            label: label || 'Remboursement de note de frais',
            type: 'remboursement', amount, cnss: false, amu: false, irpp: false,
            depenseId: raw.depenseId,
          }));
        }
        break;
      case 'remboursement':
        if (Number.isFinite(amount) && amount !== 0) {
          rubriques.push(sanitizeRubrique({
            code: 'REMBOURSEMENT', label: label || 'Remboursement de frais',
            type: 'remboursement', amount, cnss: raw.cnss, amu: raw.amu, irpp: raw.irpp,
          }));
        }
        break;
      case 'avantage':
        if (Number.isFinite(amount) && amount !== 0) {
          rubriques.push(sanitizeRubrique({
            code: 'AVANTAGE', label: label || 'Avantage en nature',
            type: 'avantage', amount, cnss: raw.cnss, amu: raw.amu, irpp: raw.irpp,
          }));
        }
        break;
      case 'retenue_net':
        if (Number.isFinite(amount) && amount !== 0) {
          rubriques.push(sanitizeRubrique({
            code: 'RETENUE', label: label || 'Autre retenue',
            type: 'retenue_net', amount: -Math.abs(amount), cnss: false, amu: false, irpp: false,
          }));
        }
        break;
      case 'prime':
      case 'indemnite':
      case 'gain':
      default:
        if (Number.isFinite(amount) && amount !== 0) {
          rubriques.push(sanitizeRubrique({
            code: raw.code || 'PRIME', label: label || 'Prime / indemnité',
            type: 'gain', amount, cnss: raw.cnss, amu: raw.amu, irpp: raw.irpp,
          }));
        }
        break;
    }
  }
  return rubriques.filter(Boolean);
}

/** Impôt annuel IRPP sur un revenu net imposable annuel (arrondis légaux). */
export function annualIrpp(taxableAnnual, brackets) {
  const rounded = Math.max(0, Math.floor((Number(taxableAnnual) || 0) / 1000) * 1000);
  let tax = 0;
  let previous = 0;
  const detail = [];
  for (const bracket of brackets) {
    const top = bracket.upTo === null ? Infinity : bracket.upTo;
    const slice = Math.max(0, Math.min(rounded, top) - previous);
    if (slice > 0) {
      const amount = (slice * bracket.rate) / 100;
      tax += amount;
      detail.push({ from: previous, to: bracket.upTo, rate: bracket.rate, base: slice, amount: roundFranc(amount) });
    }
    previous = top;
    if (rounded <= top) break;
  }
  return { taxableRounded: rounded, tax: Math.floor(tax / 10) * 10, detail };
}


/** Années complètes de présence à une date (fin de période par défaut). */
export function seniorityYears(dateEmbauche, atDate) {
  if (!dateEmbauche || !atDate) return 0;
  const start = new Date(`${String(dateEmbauche).slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${String(atDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  let years = end.getUTCFullYear() - start.getUTCFullYear();
  const anniversary = Date.UTC(end.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  if (end.getTime() < anniversary) years -= 1;
  return Math.max(0, years);
}

/** Mois complets de service (acquisition des congés). */
export function serviceMonths(dateEmbauche, atDate) {
  if (!dateEmbauche || !atDate) return 0;
  const start = new Date(`${String(dateEmbauche).slice(0, 10)}T00:00:00Z`);
  const end = new Date(`${String(atDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12
    + (end.getUTCMonth() - start.getUTCMonth());
  if (end.getUTCDate() < start.getUTCDate()) months -= 1;
  return Math.max(0, months);
}

/** Taux CCIT art. 40 : 2 % à 2 ans, +1 %/an dès la 4e année, plafond. */
export function seniorityRate(years, parameters) {
  const params = sanitizePaieParameters(parameters);
  const cfg = params.seniority;
  if (!cfg.enabled || years < cfg.firstYears) return 0;
  const extra = Math.max(0, years - cfg.firstYears - 1);
  return Math.min(cfg.cap, cfg.firstRate + extra * cfg.yearlyRate);
}

/** Solde de congés : acquis (2,5 j/mois de service) − jours pris. */
export function leaveBalance(employee, takenDays, atDate, parameters) {
  const params = sanitizePaieParameters(parameters);
  const months = serviceMonths(employee?.dateEmbauche, atDate);
  const acquis = Math.round(months * params.leave.daysPerMonth * 10) / 10;
  const pris = Math.round((Number(takenDays) || 0) * 10) / 10;
  return { months, acquis, pris, solde: Math.round((acquis - pris) * 10) / 10 };
}

/**
 * Calcule un bulletin mensuel complet.
 * @param {object} input
 * @param {object} input.employee fiche employé (salaireBase, indemnités,
 *   avantages, personnesACharge, rubriquesRecurrentes…)
 * @param {Array} [input.rubriques] rubriques explicites (remplacent celles
 *   déduites de la fiche)
 * @param {Array} [input.adjustments] ajustements ponctuels du mois
 * @param {object} [input.parameters] paramètres entreprise (défauts Togo)
 * @param {number} [input.month] mois 1-12
 * @param {object} [input.prior] cumul de l'année avant ce mois :
 *   { months, netBeforeAllowance, irppWithheld, brut, net } (méthode
 *   cumulative ; ignoré en méthode simple)
 */
export function calculatePayslip({
  employee = {}, rubriques = null, adjustments = [], parameters = {},
  month = 1, year = null, prior = null, leave = null,
} = {}) {
  const params = sanitizePaieParameters(parameters);
  let baseRubriques = (Array.isArray(rubriques) ? rubriques.map(sanitizeRubrique).filter(Boolean)
    : defaultRubriquesFromEmployee(employee));
  // Départ en cours de mois : prorata exact (jours travaillés / jours
  // du mois) sur salaire de base, indemnités fixes et avantages.
  const departDate = employee.dateDepart ? String(employee.dateDepart).slice(0, 10) : null;
  let depart = null;
  if (departDate && year) {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const periodStart = `${year}-${String(month).padStart(2, '0')}-01`;
    const periodEndIso = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;
    if (departDate >= periodStart && departDate < periodEndIso) {
      const daysWorked = Number(departDate.slice(8, 10));
      const ratio = daysWorked / daysInMonth;
      baseRubriques = baseRubriques.map((r) => (
        ['BASE', 'IND_TRANSPORT', 'IND_LOGEMENT', 'IND_AUTRES',
          'AV_LOGEMENT', 'AV_VEHICULE', 'AV_AUTRES'].includes(r.code)
          ? { ...r, amount: roundFranc(r.amount * ratio),
              label: `${r.label} (prorata départ ${daysWorked}/${daysInMonth} j)` }
          : r));
      depart = { dateDepart: departDate, daysWorked, daysInMonth, ratio };
    } else if (departDate >= periodStart && departDate <= periodEndIso) {
      depart = { dateDepart: departDate, daysWorked: daysInMonth, daysInMonth, ratio: 1 };
    }
  }
  // Ancienneté automatique (CCIT art. 40) sauf prime récurrente manuelle.
  const periodEnd = year
    ? new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) : null;
  const years = periodEnd ? seniorityYears(employee.dateEmbauche, periodEnd) : 0;
  const rate = seniorityRate(years, params);
  const seniorityBase = Number(employee.salaireMinimumCategorie) > 0
    ? Number(employee.salaireMinimumCategorie) : Number(employee.salaireBase) || 0;
  const seniorityAmount = rate > 0
    ? roundFranc(((seniorityBase * rate) / 100) * (depart?.ratio ?? 1)) : 0;
  const autoRubriques = [];
  if (seniorityAmount > 0 && !baseRubriques.some((r) => r.code === 'PRIME_ANCIENNETE')) {
    autoRubriques.push(sanitizeRubrique({
      code: 'PRIME_ANCIENNETE',
      label: `Prime d'ancienneté (${years} ans, ${rate} %)`,
      type: 'gain', amount: seniorityAmount, rate,
      cnss: true, amu: true, irpp: true,
    }));
  }
  // Congés du mois : l'allocation (1/12 de la rémunération de référence,
  // prorata des jours) remplace le salaire de base des jours d'absence.
  const leaveDays = Math.max(0, Number(leave?.days) || 0);
  let leaveAllocation = 0;
  if (leaveDays > 0) {
    const referenceMonthly = Number(leave?.referenceMonthly) > 0
      ? Number(leave.referenceMonthly)
      : (Number(employee.salaireBase) || 0)
        + (Number(employee.indemnitesRegulieresTransport) || 0)
        + (Number(employee.indemnitesRegulieresLogement) || 0)
        + (Number(employee.indemnitesRegulieresAutres) || 0) + seniorityAmount;
    leaveAllocation = Number(leave?.allocation) > 0
      ? roundFranc(leave.allocation)
      : roundFranc((referenceMonthly / params.leave.referenceDays) * leaveDays);
    const replaced = roundFranc(((Number(employee.salaireBase) || 0)
      / params.leave.referenceDays) * leaveDays);
    autoRubriques.push(sanitizeRubrique({
      code: 'CONGE_SALAIRE_REMPLACE', label: `Congé — salaire remplacé (${leaveDays} j)`,
      type: 'gain', amount: -replaced, quantity: leaveDays, cnss: true, amu: true, irpp: true,
    }));
    autoRubriques.push(sanitizeRubrique({
      code: 'ALLOCATION_CONGE', label: `Allocation de congé (${leaveDays} j)`,
      type: 'gain', amount: leaveAllocation, quantity: leaveDays,
      cnss: true, amu: true, irpp: true,
    }));
  }
  let indemniteCongesDepart = 0;
  if (depart && params.leave.payBalanceOnDeparture && Number(leave?.solde) > 0) {
    const referenceMonthly = (Number(employee.salaireBase) || 0)
      + (Number(employee.indemnitesRegulieresTransport) || 0)
      + (Number(employee.indemnitesRegulieresLogement) || 0)
      + (Number(employee.indemnitesRegulieresAutres) || 0)
      + (rate > 0 ? roundFranc((seniorityBase * rate) / 100) : 0);
    indemniteCongesDepart = roundFranc(
      (referenceMonthly / params.leave.referenceDays) * Number(leave.solde));
    if (indemniteCongesDepart > 0) {
      autoRubriques.push(sanitizeRubrique({
        code: 'INDEMNITE_CONGES_DEPART',
        label: `Indemnité compensatrice de congés (${leave.solde} j restants)`,
        type: 'gain', amount: indemniteCongesDepart, quantity: Number(leave.solde),
        cnss: true, amu: true, irpp: true,
      }));
    }
  }
  const allRubriques = [...baseRubriques, ...autoRubriques.filter(Boolean),
    ...rubriquesFromAdjustments(adjustments, employee, params)];

  const sum = (predicate) => allRubriques.filter(predicate)
    .reduce((total, r) => total + r.amount, 0);
  const brutEspeces = sum((r) => r.type === 'gain');
  const avantagesNature = sum((r) => r.type === 'avantage');
  const remboursements = sum((r) => r.type === 'remboursement');
  const remboursementsDepenses = sum(
    (r) => r.type === 'remboursement' && r.code === 'REMB_DEPENSE',
  );
  const retenuesNet = -sum((r) => r.type === 'retenue_net'); // positif
  const avances = -sum((r) => r.type === 'retenue_net' && r.code === 'AVANCE');
  const autresRetenuesNet = retenuesNet - avances;
  const brut = brutEspeces + avantagesNature;

  const baseCnssBrute = sum((r) => r.cnss && r.type !== 'retenue_net');
  const baseAmuBrute = sum((r) => r.amu && r.type !== 'retenue_net'
    && (params.amu.includeBenefits || r.type !== 'avantage'));
  const baseIrppBrute = sum((r) => r.irpp && r.type !== 'retenue_net');
  // Plancher d'assiette = SMIG (CNSS et AMU), aucun plafond. Pas de
  // cotisation si aucune rémunération du mois.
  const floor = brut > 0 ? params.smig : 0;
  const baseCnss = Math.max(baseCnssBrute, floor);
  const baseAmu = Math.max(baseAmuBrute, floor);

  const cotisation = (base, rate) => roundFranc((base * rate) / 100);
  const cnssPensionEmployee = cotisation(baseCnss, params.cnss.pensionEmployee);
  const cnssPensionEmployer = cotisation(baseCnss, params.cnss.pensionEmployer);
  const cnssFamily = cotisation(baseCnss, params.cnss.family);
  const cnssRisk = cotisation(baseCnss, params.cnss.risk);
  const cnssEmployee = cnssPensionEmployee;
  const cnssEmployer = cnssPensionEmployer + cnssFamily + cnssRisk;
  const amuEmployee = cotisation(baseAmu, params.amu.employee);
  const amuEmployer = cotisation(baseAmu, params.amu.employer);
  const salaryTax = cotisation(baseCnss, params.salaryTaxRate);
  const training = cotisation(baseCnss, params.trainingRate);
  const employerCharges = cnssEmployer + amuEmployer + salaryTax + training;
  const employeeCharges = cnssEmployee + amuEmployee;

  // --- IRPP -------------------------------------------------------------
  const pensionDeductible = Math.min(
    cnssPensionEmployee,
    roundFranc((Math.max(baseIrppBrute, 0) * params.irpp.pensionDeductionCapRate) / 100),
  );
  const netBeforeAllowance = baseIrppBrute - pensionDeductible - amuEmployee - avantagesNature;
  const persons = Math.min(
    params.irpp.familyMax,
    Math.max(0, Math.floor(Number(employee.personnesACharge) || 0)),
  );
  const cumulative = params.irpp.method === 'cumulative';
  const priorMonths = cumulative ? Math.max(0, Math.floor(Number(prior?.months) || 0)) : 0;
  const monthsElapsed = priorMonths + 1;
  const cumulativeNetBeforeAllowance = (cumulative ? Number(prior?.netBeforeAllowance) || 0 : 0)
    + netBeforeAllowance;
  const annualized = (cumulativeNetBeforeAllowance / monthsElapsed) * 12;
  const allowance = roundFranc(
    (Math.min(Math.max(annualized, 0), params.irpp.allowanceCapAnnual)
      * params.irpp.allowanceRate) / 100,
  );
  const familyAnnual = persons * params.irpp.familyChargeMonthly * 12;
  const taxableAnnual = Math.max(0, annualized - allowance - familyAnnual);
  const { taxableRounded, tax: annualTax, detail: bracketDetail } = annualIrpp(
    taxableAnnual, params.irpp.brackets,
  );
  const cumulativeDue = roundFranc((annualTax * monthsElapsed) / 12);
  const priorWithheld = cumulative ? Math.max(0, Number(prior?.irppWithheld) || 0) : 0;
  const irpp = Math.max(0, cumulativeDue - priorWithheld);

  const netImposable = roundFranc(netBeforeAllowance
    - (Math.min(Math.max(netBeforeAllowance, 0) * 12, params.irpp.allowanceCapAnnual)
      * params.irpp.allowanceRate) / 1200
    - persons * params.irpp.familyChargeMonthly);

  const netAPayer = brut - avantagesNature - employeeCharges - irpp
    - retenuesNet + remboursements;
  const coutEmployeur = brut + remboursements + employerCharges;

  const lines = [
    ...allRubriques.map((r) => ({
      code: r.code, label: r.label, type: r.type, base: null, rate: r.rate ?? null,
      quantity: r.quantity ?? null, amount: r.amount,
      cnss: r.cnss, amu: r.amu, irpp: r.irpp,
    })),
    { code: 'CNSS_PENSION_SAL', label: 'CNSS — pension (salarié)', type: 'cotisation_salariale', base: baseCnss, rate: params.cnss.pensionEmployee, amount: -cnssPensionEmployee },
    { code: 'AMU_SAL', label: 'AMU — assurance maladie (salarié)', type: 'cotisation_salariale', base: baseAmu, rate: params.amu.employee, amount: -amuEmployee },
    { code: 'IRPP', label: 'IRPP — impôt sur le revenu', type: 'impot', base: netImposable, rate: null, amount: -irpp },
    { code: 'CNSS_PENSION_PAT', label: 'CNSS — pension (employeur)', type: 'cotisation_patronale', base: baseCnss, rate: params.cnss.pensionEmployer, amount: cnssPensionEmployer },
    { code: 'CNSS_FAMILLE', label: 'CNSS — prestations familiales', type: 'cotisation_patronale', base: baseCnss, rate: params.cnss.family, amount: cnssFamily },
    { code: 'CNSS_RISQUES', label: 'CNSS — risques professionnels', type: 'cotisation_patronale', base: baseCnss, rate: params.cnss.risk, amount: cnssRisk },
    { code: 'AMU_PAT', label: 'AMU — assurance maladie (employeur)', type: 'cotisation_patronale', base: baseAmu, rate: params.amu.employer, amount: amuEmployer },
    ...(salaryTax ? [{ code: 'TAXE_SALAIRES', label: 'Taxe sur les salaires', type: 'cotisation_patronale', base: baseCnss, rate: params.salaryTaxRate, amount: salaryTax }] : []),
    ...(training ? [{ code: 'FORMATION', label: 'Formation professionnelle', type: 'cotisation_patronale', base: baseCnss, rate: params.trainingRate, amount: training }] : []),
  ];

  return {
    month: Math.min(12, Math.max(1, Math.floor(Number(month) || 1))),
    rubriques: allRubriques,
    lines,
    brut,
    brutEspeces,
    avantagesNature,
    remboursements,
    remboursementsDepenses,
    retenuesNet,
    avances,
    autresRetenuesNet,
    baseCnss,
    baseAmu,
    baseIrpp: baseIrppBrute,
    cnss: {
      pensionEmployee: cnssPensionEmployee, pensionEmployer: cnssPensionEmployer,
      family: cnssFamily, risk: cnssRisk, employee: cnssEmployee, employer: cnssEmployer,
    },
    amu: { employee: amuEmployee, employer: amuEmployer },
    salaryTax,
    training,
    employerCharges,
    employeeCharges,
    irpp,
    irppDetail: {
      method: params.irpp.method,
      pensionDeductible,
      netBeforeAllowance,
      persons,
      monthsElapsed,
      cumulativeNetBeforeAllowance,
      annualized: roundFranc(annualized),
      allowance,
      familyAnnual,
      taxableAnnual: roundFranc(taxableAnnual),
      taxableRounded,
      annualTax,
      cumulativeDue,
      priorWithheld,
      bracketDetail,
      netImposable,
    },
    netAPayer,
    coutEmployeur,
    seniority: { years, rate, base: seniorityBase, amount: seniorityAmount },
    leave: {
      daysPerMonth: params.leave.daysPerMonth,
      accruedDaysYearToDate: params.leave.daysPerMonth * monthsElapsed,
      daysThisMonth: leaveDays,
      allocation: leaveAllocation,
      acquis: leave?.acquis ?? null,
      pris: leave?.pris ?? null,
      solde: leave?.solde ?? null,
    },
    depart: depart ? { ...depart, indemniteConges: indemniteCongesDepart,
      soldeCongesRestant: leave?.solde ?? null } : null,
    parameters: params,
  };
}

/** Totaux d'une période à partir des bulletins calculés. */
export function summarizePayslips(payslips = []) {
  const total = (pick) => payslips.reduce((sum, p) => sum + (Number(pick(p)) || 0), 0);
  return {
    nombreBulletins: payslips.length,
    brut: total((p) => p.brut),
    avantagesNature: total((p) => p.avantagesNature),
    remboursements: total((p) => p.remboursements),
    remboursementsDepenses: total((p) => p.remboursementsDepenses),
    retenuesNet: total((p) => p.retenuesNet),
    avances: total((p) => p.avances),
    autresRetenuesNet: total((p) => p.autresRetenuesNet),
    baseCnss: total((p) => p.baseCnss),
    baseAmu: total((p) => p.baseAmu),
    cnssSalarie: total((p) => p.cnss?.employee),
    cnssEmployeur: total((p) => p.cnss?.employer),
    amuSalarie: total((p) => p.amu?.employee),
    amuEmployeur: total((p) => p.amu?.employer),
    salaryTax: total((p) => p.salaryTax),
    training: total((p) => p.training),
    chargesPatronales: total((p) => p.employerCharges),
    chargesSalariales: total((p) => p.employeeCharges),
    irpp: total((p) => p.irpp),
    netAPayer: total((p) => p.netAPayer),
    coutEmployeur: total((p) => p.coutEmployeur),
    // Montants à reverser : CNSS+AMU (DRC) et IRPP (bordereau).
    aReverserCnssAmu: total((p) => (p.cnss?.employee || 0) + (p.cnss?.employer || 0)
      + (p.amu?.employee || 0) + (p.amu?.employer || 0) + (p.training || 0)),
    aReverserIrpp: total((p) => (p.irpp || 0) + (p.salaryTax || 0)),
  };
}

/**
 * Lignes de l'écriture de validation (journal SA) à partir des totaux.
 * Débit 641 brut (+ remboursements de frais), 645 charges patronales ;
 * crédit 421 net à payer, 431 CNSS+AMU (+ formation), 4471 IRPP
 * (+ taxe sur les salaires), 641 retenue des avantages en nature,
 * 422 reprise des avances. Les autres retenues nettes sont créditées
 * au 421 (à reverser au bénéficiaire de la retenue) : le net à payer
 * affiché reste le net versé au salarié, le 421 porte donc
 * net + autres retenues. Équilibrée par construction.
 * `accounts` : { remuneration, socialCharges, payable, socialOrganisms,
 * incomeTax, advanceRecovery } — ids de comptes déjà résolus.
 */
export function buildPayrollValidationLines(totals, accounts, label) {
  const lines = [];
  const debit = (account, amount, lineLabel) => {
    if (amount) lines.push({ compteComptableId: account, debit: amount, credit: 0, libelle: lineLabel });
  };
  const credit = (account, amount, lineLabel) => {
    if (amount) lines.push({ compteComptableId: account, debit: 0, credit: amount, libelle: lineLabel });
  };
  debit(accounts.remuneration, totals.brut, `${label} — rémunérations brutes`);
  // Remboursements de frais génériques : charge. Notes de frais déjà
  // comptabilisées à leur validation (D charge / C 421) : on éteint la
  // dette envers l'employé (D 421), aucune charge en double.
  debit(accounts.remuneration,
    (totals.remboursements || 0) - (totals.remboursementsDepenses || 0),
    `${label} — remboursements de frais`);
  debit(accounts.payable, totals.remboursementsDepenses,
    `${label} — extinction dette notes de frais remboursées via paie`);
  debit(accounts.socialCharges, totals.chargesPatronales, `${label} — charges sociales patronales`);
  credit(accounts.payable, totals.netAPayer + (totals.autresRetenuesNet || 0), `${label} — net à payer au personnel`);
  credit(accounts.socialOrganisms, totals.aReverserCnssAmu, `${label} — CNSS + AMU à reverser`);
  credit(accounts.incomeTax, totals.aReverserIrpp, `${label} — IRPP à reverser`);
  credit(accounts.remuneration, totals.avantagesNature, `${label} — retenue des avantages en nature`);
  credit(accounts.advanceRecovery, totals.avances, `${label} — reprise des avances au personnel`);
  return lines;
}

/** Contrepassation : mêmes lignes, débit/crédit inversés. */
export function reverseEntryLines(lines = []) {
  return lines.map((line) => ({
    compteComptableId: line.compteComptableId,
    debit: Number(line.credit) || 0,
    credit: Number(line.debit) || 0,
    libelle: line.libelle,
  })).filter((line) => line.debit || line.credit);
}
