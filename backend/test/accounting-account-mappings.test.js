import test from 'node:test';
import assert from 'node:assert/strict';
import { isPriceVarianceAccount } from '../src/services/accountingAccountMappings.js';

test('recognizes expense and income accounts across SYSCOHADA naming variants', () => {
  assert.equal(isPriceVarianceAccount({ numero: '603', type: 'charges' }), true);
  assert.equal(isPriceVarianceAccount({ numero: '701', type: 'produits' }), true);
  assert.equal(isPriceVarianceAccount({ numero: '600', type: 'expense' }), true);
  assert.equal(isPriceVarianceAccount({ numero: '700', type: 'income' }), true);
  assert.equal(isPriceVarianceAccount({ numero: '640', type: 'other' }), true);
  assert.equal(isPriceVarianceAccount({ numero: 'FRAIS-02', type: 'other', categorie: 'Résultat' }), true);
  assert.equal(isPriceVarianceAccount({ numero: '801', type: 'capitaux', categorie: 'Résultat' }), false);
  assert.equal(isPriceVarianceAccount({ numero: '401', type: 'passif' }), false);
});

import {
  ACCOUNTING_ACCOUNT_ROLES,
  REQUIRED_ACCOUNTING_ACCOUNT_ROLES,
  OPTIONAL_ACCOUNTING_ACCOUNT_ROLES,
} from '../src/services/accountingAccountMappings.js';

test('les rôles historiques restent obligatoires, les nouveaux sont optionnels (défaut SYSCOHADA)', () => {
  assert.equal(REQUIRED_ACCOUNTING_ACCOUNT_ROLES.length, 23);
  assert.deepEqual(
    OPTIONAL_ACCOUNTING_ACCOUNT_ROLES.map((role) => [role.key, role.defaultNumber]),
    [
      ['customer_services', '4112'],
      ['result_profit', '120'],
      ['result_loss', '129'],
      // Module Paie (12 déc. 2026) : rôles optionnels, défauts SYSCOHADA.
      ['personnel_remuneration', '641'],
      ['personnel_social_charges', '645'],
      ['personnel_payable', '421'],
      ['social_organisms', '431'],
      ['salary_income_tax', '4471'],
      ['personnel_advance_recovery', '422'],
    ],
  );
  assert.equal(ACCOUNTING_ACCOUNT_ROLES.length, 32);
  const keys = ACCOUNTING_ACCOUNT_ROLES.map((role) => role.key);
  assert.equal(new Set(keys).size, keys.length);
});
