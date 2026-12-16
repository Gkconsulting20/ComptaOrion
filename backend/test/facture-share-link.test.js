// Liens de partage de factures (28 nov. 2026) : règles pures (sans base).
// Règles : jeton aléatoire 256 bits (64 hex), seul le hash SHA-256 est
// stocké, périmètre d'une seule facture, validité 30 jours, jeton inconnu
// et jeton expiré indistinguables côté résolution, échappement HTML de
// toutes les données affichées dans la page imprimable.
import test from 'node:test';
import assert from 'node:assert/strict';

// db.js exige DATABASE_URL à l'import : une valeur factice suffit, les
// tests purs (aucune connexion n'est ouverte sans requête).
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';

const {
  SHARE_LINK_DAYS,
  hashShareToken,
  escapeHtml,
  renderFactureHtml,
} = await import('../src/services/factureShare.js');

test('lien de partage : validité 30 jours', () => {
  assert.equal(SHARE_LINK_DAYS, 30);
});

test('hash du jeton : SHA-256 hex, déterministe, jamais le jeton en clair', () => {
  const token = 'a'.repeat(64);
  const hash = hashShareToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hash, hashShareToken(token));
  assert.notEqual(hash, token);
  assert.notEqual(hashShareToken('b'.repeat(64)), hash);
});

test('jeton : 32 octets aléatoires encodés hex (64 caractères)', async () => {
  const { createFactureShareLink } = await import('../src/services/factureShare.js');
  // createFactureShareLink exige un exécuteur : on vérifie ici uniquement
  // le format via un faux exécuteur qui capture les valeurs insérées.
  let captured = null;
  const fakeExecutor = {
    insert: () => ({
      values: (row) => {
        captured = row;
        return { returning: async () => [{ id: 1 }] };
      },
    }),
  };
  const now = new Date('2026-11-28T12:00:00.000Z');
  const result = await createFactureShareLink(fakeExecutor, { factureId: 12, entrepriseId: 3, now });
  assert.match(result.token, /^[0-9a-f]{64}$/);
  assert.equal(result.expiresAt.toISOString(), '2026-12-28T12:00:00.000Z');
  assert.equal(captured.tokenHash, hashShareToken(result.token));
  assert.equal(captured.factureId, 12);
  assert.equal(captured.entrepriseId, 3);
  assert.equal(result.linkId, 1);
});

test('résolution : jeton mal formé → introuvable, sans accès base', async () => {
  const { resolveFactureShareLink } = await import('../src/services/factureShare.js');
  const fakeExecutor = {
    select: () => { throw new Error('la base ne doit pas être touchée pour un jeton mal formé'); },
  };
  for (const bad of [undefined, null, '', 'xyz', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)]) {
    const resolved = await resolveFactureShareLink(fakeExecutor, bad);
    assert.equal(resolved.ok, false);
    assert.equal(resolved.expired, false);
  }
});

test('page imprimable : échappe les données utilisateur (XSS) et affiche les totaux', () => {
  const html = renderFactureHtml({
    facture: {
      numeroFacture: 'FACT-2026-3-0001', dateFacture: '2026-11-20', dateEcheance: '2026-12-20',
      statut: 'envoyee', totalHT: '100000.00', totalTVA: '18000.00', totalTTC: '118000.00',
      montantPaye: '0', notes: '<script>alert(1)</script>',
    },
    items: [{ description: 'Prestation <b>test</b>', quantite: '2', prixUnitaire: '50000.00', totalLigne: '100000.00' }],
    client: { nom: 'Client "Test" & Cie', adresse: 'Lomé', telephone: '+228 90 00 00 00', email: 'c@example.com' },
    entreprise: { nom: 'Ma Société', adresse: 'Agoè', telephone: '+228 22 00 00 00', email: 'e@example.com', devise: 'XOF' },
  });
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Prestation &lt;b&gt;test&lt;\/b&gt;/);
  assert.match(html, /Client &quot;Test&quot; &amp; Cie/);
  assert.match(html, /118\s?000,00 FCFA/);
  assert.match(html, /window\.print\(\)/);
  assert.match(html, /FACT-2026-3-0001/);
});

test('échappement HTML : tous les caractères dangereux', () => {
  assert.equal(escapeHtml('<a href="x">&\'y\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;y&#39;&lt;/a&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
});
