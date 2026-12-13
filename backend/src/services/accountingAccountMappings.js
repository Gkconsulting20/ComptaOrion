export const ACCOUNTING_ACCOUNT_ROLES = [
  { key: 'stock', label: 'Stock de marchandises', defaultNumber: '31' },
  { key: 'opening_stock_counterpart', label: 'Contrepartie du stock d’ouverture', defaultNumber: '101' },
  { key: 'supplier', label: 'Fournisseurs', defaultNumber: '401' },
  { key: 'supplier_pending', label: 'Factures fournisseurs non parvenues', defaultNumber: '408' },
  { key: 'customer', label: 'Clients', defaultNumber: '4111' },
  { key: 'checks_to_deposit', label: 'Chèques à encaisser', defaultNumber: '5112' },
  { key: 'purchase_returns', label: 'Retours et réductions sur achats', defaultNumber: '609' },
  { key: 'employee_advances', label: 'Personnel créditeur — notes de frais (421)', defaultNumber: '421' },
  { key: 'vat_payable', label: 'TVA à payer', defaultNumber: '4434' },
  { key: 'tax_payable', label: 'Autres impôts et taxes à payer', defaultNumber: '44' },
  { key: 'bank', label: 'Banque', defaultNumber: '52' },
  { key: 'cash', label: 'Caisse', defaultNumber: '57' },
  { key: 'merchandise_purchases', label: 'Achats de marchandises', defaultNumber: '601' },
  { key: 'cost_of_goods_sold', label: 'Coût des marchandises vendues', defaultNumber: '603' },
  { key: 'price_variances', label: 'Écarts de prix sur achats', defaultNumber: '603' },
  { key: 'service_purchases', label: 'Achats de services et transport', defaultNumber: '61' },
  { key: 'external_expenses', label: 'Autres charges externes', defaultNumber: '62' },
  { key: 'sales', label: 'Ventes', defaultNumber: '701' },
  { key: 'vat_deductible', label: 'TVA déductible', defaultNumber: '445' },
  { key: 'vat_collected', label: 'TVA collectée', defaultNumber: '443' },
  { key: 'cash_discount_granted', label: 'Escomptes accordés', defaultNumber: '665' },
  { key: 'cash_discount_received', label: 'Escomptes obtenus', defaultNumber: '765' },
  { key: 'sales_returns', label: 'Retours et réductions sur ventes', defaultNumber: '709' },
  // Rôles optionnels (audit 11 déc. 2026, règle de Cap : l'utilisateur
  // définit ses codes, le logiciel ne bloque aucun code). Ils couvrent les
  // derniers comptes autrefois imposés par le code (collectif clients
  // services, résultat de clôture). Optionnels pour la compatibilité :
  // une entreprise déjà en plan personnalisé sans ces correspondances
  // garde exactement le comportement SYSCOHADA par défaut (4112 / 120 /
  // 129) jusqu'à ce qu'elle les associe elle-même.
  { key: 'customer_services', label: 'Clients - Prestations de services', defaultNumber: '4112', optional: true },
  { key: 'result_profit', label: 'Résultat de l’exercice (bénéfice)', defaultNumber: '120', optional: true },
  { key: 'result_loss', label: 'Résultat de l’exercice (perte)', defaultNumber: '129', optional: true },
  // Module Paie (12 déc. 2026) — optionnels, défauts SYSCOHADA, aucun
  // code bloqué. Clarifié le 12 déc. 2026 (Cap) : 421 = personnel
  // créditeur (net à payer, notes de frais approuvées à rembourser) ;
  // 422 = avances et acomptes versés au personnel (débiteur), repris
  // sur le bulletin. Rôles distincts, tous deux configurables.
  { key: 'personnel_remuneration', label: 'Paie — Rémunérations du personnel', defaultNumber: '641', optional: true },
  { key: 'personnel_social_charges', label: 'Paie — Charges de sécurité sociale', defaultNumber: '645', optional: true },
  { key: 'personnel_payable', label: 'Paie — Personnel, rémunérations dues', defaultNumber: '421', optional: true },
  { key: 'social_organisms', label: 'Paie — Organismes sociaux (CNSS/AMU)', defaultNumber: '431', optional: true },
  { key: 'salary_income_tax', label: 'Paie — Impôt sur salaires (IRPP)', defaultNumber: '4471', optional: true },
  { key: 'personnel_advance_recovery', label: 'Paie — Avances et acomptes au personnel', defaultNumber: '422', optional: true },
];

export const REQUIRED_ACCOUNTING_ACCOUNT_ROLES = ACCOUNTING_ACCOUNT_ROLES.filter((role) => !role.optional);
export const OPTIONAL_ACCOUNTING_ACCOUNT_ROLES = ACCOUNTING_ACCOUNT_ROLES.filter((role) => role.optional);

export const PRICE_VARIANCE_ACCOUNT_TYPES = ['charge', 'charges', 'produit', 'produits'];
const PRICE_VARIANCE_ACCOUNT_TYPE_SET = new Set([
  ...PRICE_VARIANCE_ACCOUNT_TYPES,
  'expense',
  'expenses',
  'income',
  'revenue',
  'revenues',
]);

export function isPriceVarianceAccount(account) {
  const type = String(account?.type || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
  const category = String(account?.categorie || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
  const number = String(account?.numero || '').trim();
  if (PRICE_VARIANCE_ACCOUNT_TYPE_SET.has(type) || /^[67]/.test(number)) return true;
  return ['charge', 'charges', 'produit', 'produits', 'resultat', 'results'].includes(category)
    && !/^[89]/.test(number);
}

export const ACCOUNTING_ACCOUNT_ROLE_BY_KEY = new Map(
  ACCOUNTING_ACCOUNT_ROLES.map((role) => [role.key, role]),
);
