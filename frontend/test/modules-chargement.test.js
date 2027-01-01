import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { hardReload, recoverFromChunkError } from '../src/chunkRecovery.js';
import { exerciceEntreprise } from '../src/utils/exercice.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('hardReload désenregistre le service worker, purge les caches, puis recharge', async () => {
  const calls = [];
  const win = {
    location: { reload: () => calls.push('reload') },
    navigator: {
      serviceWorker: {
        getRegistrations: async () => [
          { unregister: async () => calls.push('unregister') },
        ],
      },
    },
    caches: {
      keys: async () => ['ancien-cache'],
      delete: async (key) => calls.push(`delete:${key}`),
    },
  };
  await hardReload(win);
  assert.equal(calls[calls.length - 1], 'reload');
  assert.deepEqual([...calls].sort(), ['delete:ancien-cache', 'reload', 'unregister']);
});

test('hardReload sans service worker ni caches recharge simplement', async () => {
  let reloads = 0;
  await hardReload({ location: { reload: () => { reloads += 1; } } });
  assert.equal(reloads, 1);
});

test('recoverFromChunkError utilise le rechargement dur', () => {
  let hard = 0;
  const env = {
    window: { location: { reload: () => {} } },
    storage: { data: {}, getItem(k) { return this.data[k] ?? null; }, setItem(k, v) { this.data[k] = v; } },
    now: () => 5000000,
    hardReload: () => { hard += 1; },
  };
  assert.equal(recoverFromChunkError(new Error('Failed to fetch dynamically imported module'), env), true);
  assert.equal(hard, 1);
});

test('exerciceEntreprise : période par défaut = exercice de l’entreprise, pas l’année en cours', () => {
  assert.deepEqual(
    exerciceEntreprise({ debutAnneeFiscale: '2026-01-01', finAnneeFiscale: '2026-12-31' }),
    { dateDebut: '2026-01-01', dateFin: '2026-12-31', annee: 2026 },
  );
  assert.equal(exerciceEntreprise(null), null);
  assert.equal(exerciceEntreprise({ debutAnneeFiscale: 'x', finAnneeFiscale: '2026-12-31' }), null);
  assert.equal(exerciceEntreprise({ debutAnneeFiscale: '2027-01-01', finAnneeFiscale: '2026-12-31' }), null);
});

test('tous les modules sont chargés à la demande avec récupération de fichier périmé', async () => {
  const app = await read('../src/App.jsx');
  for (const mod of [
    'DashboardView', 'ClientsModule', 'GestionFournisseurs', 'TresorerieModule',
    'StockInventaire', 'DepensesModule', 'PaieModule', 'ModuleComptabilite',
    'AssociationAccountingModule', 'ImpotsModule', 'IntegrationsModule',
    'ParametresModule', 'SaaSAdminModule', 'AuthenticationModule',
  ]) {
    assert.match(app, new RegExp(`const ${mod} = load`), mod);
  }
  // Barrière réinitialisée à chaque changement de module.
  assert.match(app, /<ModuleErrorBoundary key=\{currentView\}>/);
  // Bouton Recharger = rechargement dur, pas la même ancienne page.
  assert.match(app, /onClick=\{\(\) => hardReload\(\)\}/);
  const compta = await read('../src/modules/ModuleComptabilite.jsx');
  assert.match(compta, /exerciceEntreprise\(entrepriseInfo\)/);
});
