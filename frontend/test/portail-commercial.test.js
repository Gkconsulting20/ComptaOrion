import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const portal = readFileSync(new URL('../src/pages/CommercialPortal.jsx', import.meta.url), 'utf8');
const inscription = readFileSync(new URL('../src/pages/Inscription.jsx', import.meta.url), 'utf8');
const admin = readFileSync(new URL('../src/modules/SaaSAdminModule.jsx', import.meta.url), 'utf8');
const guide = readFileSync(new URL('../../docs/Guide-demarrage-ComptaOrion.html', import.meta.url), 'utf8');

// Portail commercial complété le 18 déc. 2026.

test('portail : démo, guide public et forfaits reliés', () => {
  assert.match(portal, /href="\/demo"/);
  assert.match(portal, /Guide-demarrage-ComptaOrion\.html\?url/);
  assert.match(portal, /href="#forfaits"/);
  assert.match(portal, /id="forfaits"/);
  assert.match(portal, /CommercialOffers/);
});

test('non connecté : accès connexion commercial en haut, ancre vers le formulaire', () => {
  // Friction 20 déc. 2026 : formulaire enterré après démo/guide/forfaits.
  assert.match(portal, /href="#connexion-commercial"/);
  assert.match(portal, /id="connexion-commercial"/);
  assert.match(portal, /Se connecter à mon espace commercial/);
  const accesConnexion = portal.indexOf('href="#connexion-commercial"');
  const liensUtiles = portal.indexOf('<LiensUtiles />');
  const forfaits = portal.indexOf('<div id="forfaits">');
  assert.ok(accesConnexion > -1 && accesConnexion < liensUtiles,
    'accès connexion avant les liens démo/guide/forfaits');
  assert.ok(accesConnexion < forfaits, 'accès connexion avant les forfaits');
  // Les liens démo, guide et forfaits restent présents et inchangés.
  assert.match(portal, /href="\/demo"/);
  assert.match(portal, /Guide-demarrage-ComptaOrion\.html\?url/);
  assert.match(portal, /href="#forfaits"/);
});

test('guide commercial intégré : discours de vente, aucun secret, signature Direction', () => {
  for (const expected of [
    /Guide commercial/,
    /Le vrai concurrent, c’est Excel/,
    /essai gratuit de 30 jours/,
    /2 mois gratuits/,
    /facturation commence au 3e mois/,
    /9 900 XOF\/mois, 3 utilisateurs/,
    /29 900 XOF\/mois, 10 utilisateurs/,
    /Paie togolaise en Premium/,
    /Rapprochement bancaire assisté/,
    /Relances automatiques/,
    /Prévision de trésorerie sur 30 jours/,
    /comptabilisée immédiatement/,
    /Codes comptables définis par l’utilisateur/,
    /la Direction d’ORIONEXA/,
    /Administration ORIONEXA/,
  ]) assert.match(portal, expected);
  assert.doesNotMatch(portal, /\bCap\b/);
  assert.doesNotMatch(portal, /FCFA/);
  assert.doesNotMatch(portal, /brouillon/i);
});

test('portail : code court, commission 10 % fixe, états séparés, rapport CSV', () => {
  assert.match(portal, /Code court à dicter/);
  assert.match(portal, /10 % \(fixe\)/);
  assert.match(portal, /acquise uniquement lorsque le client paie réellement/);
  assert.match(portal, /Commissions à venir/);
  assert.match(portal, /Commissions acquises \/ dues/);
  assert.match(portal, /Commissions payées/);
  assert.match(portal, /\/api\/commercial\/rapport\?debut=/);
  assert.match(portal, /\/api\/commercial\/rapport\.csv\?debut=/);
  assert.match(portal, /Exporter en CSV/);
});

test('inscription : champ code commercial validé, erreur claire', () => {
  assert.match(inscription, /Code commercial \(si un commercial vous a recommandé/);
  assert.match(inscription, /\/api\/public\/commercial\/code\//);
  assert.match(inscription, /Code commercial invalide/);
  assert.match(inscription, /codeCommercial/);
});

test('admin : désactivation, confirmation paiement, marquage payée, taux fixe', () => {
  assert.match(admin, /Désactiver/);
  assert.match(admin, /desactiver/);
  assert.match(admin, /Confirmer le paiement client/);
  assert.match(admin, /Marquer commission payée/);
  assert.match(admin, /10 % \(taux fixe, non modifiable\)/);
  assert.match(admin, /Code court/);
});

test('guide public : aucune commission, aucun FCFA', () => {
  assert.doesNotMatch(guide, /commission/i);
  assert.doesNotMatch(guide, /FCFA/);
});
