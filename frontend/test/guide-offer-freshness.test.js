import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const guide = readFileSync(new URL('../../docs/Guide-demarrage-ComptaOrion.html', import.meta.url), 'utf8')
  // Le guide est du HTML : ses apostrophes sont des entités &#8217;.
  .replace(/&#8217;/g, '’')
  .replace(/&amp;/g, '&');
const offer = readFileSync(new URL('../src/pages/CommercialOffers.jsx', import.meta.url), 'utf8');

// Le guide est une présentation (Cap, 27 nov. 2026) : il dit ce que le logiciel
// permet de faire, sans tutoriel pas à pas. Les assertions ci-dessous portent
// sur ce que le guide énonce réellement, et sur son alignement avec l'offre à
// deux forfaits (Base 9 900 / Premium 29 900, fusion validée le 27 nov. 2026).
// Les prix sont comparés en montants numériques : l'offre les affiche
// « 9 900,00 XOF », le guide « 9 900 XOF / mois ».

const parseAmount = (text) => Number(text.replace(/\s/g, '').replace(',', '.'));

test('le guide explique les forfaits, le test de 30 jours et les règles de coût', () => {
  assert.match(guide, /Deux forfaits payants/);
  assert.match(guide, /Essai gratuit de 30 jours/);
  assert.match(guide, /2 mois gratuits sur l’abonnement/);
  assert.match(guide, /Coût unitaire et prix de vente saisis manuellement/);
  assert.match(guide, /En Premium et pendant l’essai : calcul automatique du coût réel/);
  assert.match(guide, /prix de vente calculé depuis le coût réel et la majoration choisie/);
});

test('le guide décrit la vérification de l’adresse e-mail par code', () => {
  const section = guide.match(/<section id="verification-email">([\s\S]*?)<\/section>/)?.[1];
  assert.ok(section, 'La section Vérification e-mail doit être présente');
  for (const expected of [
    /la connexion est refusée tant que l’adresse e-mail n’est pas vérifiée/,
    /Un code à 6 chiffres est envoyé par e-mail ; il est valable 15 minutes/,
    /Après 5 tentatives incorrectes, le code est invalidé/,
    /Le renvoi d’un code est possible après 60 secondes, 3 renvois maximum par heure/,
    /L’essai gratuit de 30 jours démarre à la vérification de l’adresse e-mail/,
    /Un compte dont l’adresse e-mail n’est jamais vérifiée est supprimé après 7 jours/,
    /Aucun mot de passe n’est jamais envoyé par e-mail/,
  ]) assert.match(section, expected);
});

test('le guide couvre commandes de stock, retours, chèques et rapports', () => {
  assert.match(guide, /Commandes fournisseur, réceptions de stock/);
  assert.match(guide, /Retours et avoirs client et fournisseur, avec motif au choix/);
  assert.match(guide, /Saisie directe des factures pour les services et achats sans stock/);
  assert.match(guide, /réception et dépôt des chèques clients/);
  assert.match(guide, /Rapports de stock \(situation actuelle\)/);
  assert.match(guide, /Tableau de bord de suivi/);
});

test('le guide décrit la clôture et la réouverture d’exercice', () => {
  assert.match(guide, /Clôture et réouverture d’exercice, avec protection des périodes clôturées/);
});

test('l’offre distingue la saisie manuelle, l’OCR et le calcul Premium', () => {
  assert.match(offer, /Coût unitaire et prix de vente définis manuellement/);
  assert.match(offer, /Lecture OCR des factures fournisseurs par photo/);
  assert.match(offer, /Coût moyen pondéré calculé depuis les réceptions/);
  assert.match(offer, /29 900,00 XOF/);
  assert.match(offer, /lien WhatsApp/);
});

test('les prix du guide restent alignés sur les deux forfaits de l’offre', () => {
  const offerPrices = [...offer.matchAll(/(?:monthlyPrice|annualPrice): '([^']+)'/g)].map((match) => match[1]);
  assert.equal(offerPrices.length, 4, 'Deux prix mensuels et deux prix annuels doivent être documentés');
  const offerAmounts = offerPrices
    .map((price) => parseAmount(price.replace(' XOF', '')))
    .sort((a, b) => a - b);
  const guidePrices = [...guide.matchAll(/([\d\s]+) XOF \/ (?:mois|an)/g)].map((match) => parseAmount(match[1]));
  assert.equal(guidePrices.length, 4, 'Le guide doit afficher les quatre prix des deux forfaits');
  assert.deepEqual(
    guidePrices.sort((a, b) => a - b),
    offerAmounts,
    'Les montants du guide et de l’offre doivent être identiques',
  );
  for (const name of ['Base', 'Premium']) {
    assert.ok(offer.includes(`name: '${name}'`), `Forfait absent de l’offre : ${name}`);
    assert.ok(guide.includes(name), `Forfait absent du guide : ${name}`);
  }
  assert.doesNotMatch(offer, /Standard/, 'Le forfait Standard supprimé ne doit plus apparaître dans l’offre');
  assert.doesNotMatch(guide, /Standard/, 'Le forfait Standard supprimé ne doit plus apparaître dans le guide');
});

test('le guide décrit la comptabilité SYSCOHADA, les journaux et le parcours vente', () => {
  assert.match(guide, /L’utilisateur définit ses propres comptes : plan SYSCOHADA par défaut, ou ses comptes internes personnalisés/);
  assert.match(guide, /Aucun code n’est imposé ni bloqué/);
  assert.doesNotMatch(guide, /\d+\s+comptes/, 'Le guide ne doit pas annoncer de nombre de comptes (Cap, 18 déc. 2026)');
  assert.doesNotMatch(offer, /\d+\s+comptes/, 'Les offres ne doivent pas annoncer de nombre de comptes (Cap, 18 déc. 2026)');
  assert.match(guide, /Journaux, écritures, grand livre, balance, états financiers/);
  assert.match(guide, /Devis transformables en facture, factures envoyables au client par courriel, bons de livraison, règlements/);
  assert.match(guide, /TVA : taux de l’entreprise choisi à l’inscription/);
  assert.match(guide, /Écritures récurrentes, historique d’audit et contrôle d’intégrité des écritures/);
});

test('toutes les entrées du sommaire du guide pointent vers une section existante', () => {
  const ids = new Set([...guide.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  for (const [, anchor] of guide.matchAll(/href="#([^"]+)"/g)) {
    assert.ok(ids.has(anchor), `Section absente du guide : ${anchor}`);
  }
});

test('le guide distingue les possibilités fiscales des démarches officielles non intégrées', () => {
  const fiscalSection = guide.match(/<section id="impots">([\s\S]*?)<\/section>/)?.[1];
  assert.ok(fiscalSection, 'La section Impôts doit être présente');
  for (const expected of [
    /Relevés TVA d’une période \(TVA collectée, TVA déductible, solde indicatif\) et déclarations TVA indicatives, non déposées/,
    /Consultation du résultat comptable avant retraitements fiscaux/,
    /il ne transmet aucune déclaration à l’OTR/,
    /ne calcule pas l’impôt dû/,
    /Le paiement des impôts ne se fait pas depuis le logiciel/,
    /l’utilisateur confie normalement le calcul à un cabinet/,
  ]) assert.match(fiscalSection, expected);
  assert.match(guide, /Aucun dépôt de déclaration auprès de l’OTR, aucune validation fiscale automatique, aucun paiement d’impôt depuis le logiciel/);
});

test('le guide décrit le bilan signé, le libellé XOF et l’utilisateur créé par l’admin', () => {
  assert.match(guide, /Bilan présenté en montants signés qui s’additionnent aux totaux actif et passif/);
  assert.match(guide, /422 personnel\) en dettes, découvert bancaire et caisse créditrice \(571\) en trésorerie passif/);
  assert.match(guide, /Tous les montants du logiciel et des documents sont libellés en XOF/);
  assert.match(guide, /Un utilisateur créé par l’administrateur de l’entreprise peut se connecter immédiatement/);
  assert.match(guide, /sans code de vérification/);
  assert.doesNotMatch(guide, /FCFA/);
});

test('la paie togolaise est Premium dans le guide et l’offre, prix inchangés', () => {
  assert.match(guide, /Paie togolaise \(Premium\)/);
  assert.match(guide, /CNSS \(pension employeur 12,5 % \/ salarié 4 %/);
  assert.match(guide, /AMU 10 % \(5 % \/ 5 % par défaut\)/);
  assert.match(guide, /réservée au forfait Premium et incluse pendant l’essai gratuit de 30 jours/);
  assert.match(guide, /Aucune télédéclaration/);
  assert.doesNotMatch(guide, /Paie & RH et Immobilisations : modules supprimés/);
  assert.match(offer, /Paie togolaise : CNSS, AMU, IRPP, prime d’ancienneté et congés automatiques, bulletins, livre de paie/);
  assert.match(offer, /9 900,00 XOF/);
  assert.match(offer, /29 900,00 XOF/);
});

test('les relances clients automatiques sont dans le socle Base et Premium, guide et offre', () => {
  assert.match(guide, /Relances clients automatiques, incluses dans les forfaits Base et Premium/);
  assert.match(guide, /niveau 1 à J\+3, niveau 2 à J\+7, niveau 3 à J\+14, niveau 4 à J\+30/);
  assert.match(guide, /Un même niveau n’est jamais envoyé deux fois pour une facture/);
  assert.match(guide, /désactivées client par client/);
  assert.match(offer, /Relances clients automatiques par courriel/);
  assert.match(offer, /J\+3, J\+7, J\+14, J\+30/);
});

test('aucune commission ni utilisateur supplémentaire dans le guide et les offres publiques, prix maintenus', () => {
  // Cap, 18 déc. 2026 : prix maintenus Base 9 900 / Premium 29 900 XOF,
  // commission interne seulement, et aucun prix d'utilisateur supplémentaire
  // (la limite d'utilisateurs du forfait est appliquée telle quelle).
  assert.doesNotMatch(guide, /commission/i);
  assert.doesNotMatch(offer, /commission/i);
  assert.doesNotMatch(guide, /utilisateur supplémentaire/i);
  assert.doesNotMatch(offer, /utilisateur supplémentaire/i);
  assert.doesNotMatch(offer, /2 500/);
  assert.match(offer, /showInternalNote = false/, 'La note interne commerciale ne doit pas être publique par défaut');
  assert.match(guide, /9 900 XOF \/ mois/);
  assert.match(guide, /29 900 XOF \/ mois/);
});

test('audit 18 déc. 2026 : aucune sauvegarde programmée promise, exports et import réels décrits', () => {
  // Les configurations de sauvegarde existent en base mais aucune exécution
  // programmée ne les lance : le guide ne doit pas les promettre.
  assert.doesNotMatch(guide, /sauvegardes programmées/i);
  assert.doesNotMatch(offer, /sauvegardes programmées/i);
  assert.match(guide, /migration depuis Sage en CSV\/Excel[\s\S]*balance d’ouverture[\s\S]*journal des écritures[\s\S]*stock initial et factures ouvertes[\s\S]*tout ou rien/);
  assert.match(guide, /export complet téléchargeable/);
  assert.match(offer, /Migration depuis Sage en CSV\/Excel[\s\S]*balance d’ouverture[\s\S]*stock initial et factures ouvertes/);
  assert.match(guide, /contrôle d’intégrité des écritures/);
  assert.match(offer, /contrôle d’intégrité des écritures/);
  assert.match(guide, /Devis transformables en facture, factures envoyables au client par courriel/);
  assert.match(guide, /Inviter un comptable[\s\S]*accès lecture nominatif et gratuit, sans consommer d’utilisateur du forfait, pour consulter et auditer ses états financiers/); assert.match(guide, /ORIONEXA ne fait pas l’audit/);
  assert.match(offer, /Inviter un comptable : votre propre comptable en accès lecture gratuit[\s\S]*ORIONEXA ne fait pas l’audit/);
  // Support : aligné sur les descriptions publiques des plans.
  assert.match(guide, /3 utilisateurs inclus, support par courriel/);
  assert.match(guide, /10 utilisateurs inclus, support prioritaire/);
  assert.match(offer, /Support par courriel/);
  assert.match(offer, /Support prioritaire/);
  // Annuel : 2 mois offerts inclus dans le prix annuel, pas en plus.
  assert.match(offer, /10 mois payés sur 12 \(2 mois offerts inclus\)/);
});
