import React from 'react';
import './commercial-offers.css';

const CORE_FEATURES = [
  'Clients et fournisseurs avec identifiant unique et état de compte',
  'Devis transformables en facture, factures comptabilisées à l’enregistrement et envoyables au client par courriel, règlements, échéances et escompte de règlement',
  'Relances clients automatiques par courriel : factures échues relancées selon le retard (J+3, J+7, J+14, J+30, ton adapté), envoi quotidien automatique ou manuel, journal des relances, désactivation par client',
  'Retours et avoirs client et fournisseur (retour, erreur de prix ou de quantité, remise, annulation), notes de débit client',
  'Commandes fournisseur, réceptions de stock et factures directes pour les services sans stock',
  'Trésorerie : banque, caisse, prévisions, réception et dépôt des chèques clients',
  'Trésorerie prévisionnelle 30 jours au tableau de bord : solde projeté jour par jour depuis les soldes restants clients et fournisseurs à échéance, minimum sur la période et alertes de tension (solde négatif ou chute forte)',
  'Rapprochement bancaire assisté : import du relevé CSV, propositions automatiques de pointage avec score, validation manuelle ligne par ligne, solde rapproché et écart, historique des imports',
  'Stock, entrepôts, unités et conversions ; comptage d’inventaire avec écriture OD selon la cause choisie par le comptable (bris, vol, perte), stock jamais négatif',
  'Dépenses : création, approbations manager puis comptable, remboursement sur le compte bancaire exact (521 virement / 571 espèces) ; aucune TVA déductible automatique',
  'TVA au taux de l’entreprise choisi à l’inscription (0 %, 18 % ou personnalisé), avec aperçu TVA sur les ventes',
  'Clôture et réouverture d’exercice, avec protection des périodes clôturées',
  'Migration depuis Sage en CSV/Excel : plan comptable, clients, fournisseurs, produits, balance d’ouverture, journal, stock initial et factures ouvertes, contrôlée en tout ou rien ; exports par domaine (CSV/JSON) et export complet téléchargeable',
  'Intégrations : clés API cloisonnées et révocables pour applications externes, webhooks signés sur événements métier avec journal et réessais, sauvegardes complètes programmées téléchargeables avec rétention',
  'Comptabilité générale, journaux, balance, grand livre et états financiers ; contrôle d’intégrité des écritures (équilibres, doublons, lacunes de numérotation)',
  'Inviter un comptable : votre propre comptable en accès lecture gratuit, sans consommer d’utilisateur du forfait, pour consulter et auditer vos états financiers ; ORIONEXA ne fait pas l’audit',
  'SYSCOHADA par défaut, avec plan comptable personnalisé facultatif',
  'Impôts : relevés TVA et déclarations indicatives, sans dépôt auprès de l’OTR ; aucun paiement d’impôt depuis le logiciel',
  'Gestion des utilisateurs et des droits par module',
  'Tableau de bord de suivi'
];

const OFFERS = [
  {
    name: 'Base',
    audience: 'Pour démarrer avec une gestion centralisée',
    description: 'Les fonctions essentielles pour suivre l’activité et tenir les comptes.',
    features: [
      ...CORE_FEATURES,
      'Coût unitaire et prix de vente définis manuellement',
      'Support par courriel'
    ],
    usersIncluded: 3,
    monthlyPrice: '9 900,00 XOF',
    annualPrice: '99 000,00 XOF',
    accent: 'base'
  },
  {
    name: 'Premium',
    audience: 'Pour les organisations et activités par projet',
    description: 'Le socle Base, avec la lecture OCR des factures fournisseurs, le calcul automatique du coût réel et la paie togolaise.',
    features: [
      ...CORE_FEATURES,
      'Lecture OCR des factures fournisseurs par photo (français) : préremplissage du numéro, de la date et des montants HT, TVA et TTC, avec signalement des champs manquants ou des totaux incohérents à vérifier ; photo lue sur l’appareil et non conservée',
      'Coût moyen pondéré calculé depuis les réceptions, avec frais logistiques répartis selon le poids',
      'Prix de vente calculé depuis le coût réel reçu et la majoration choisie; aucun prix calculé avant réception',
      'Comptabilité associative : budgets, financements et dépenses par projet',
      'Suivi des paiements partiels et du solde des projets',
      'Paie togolaise : CNSS, AMU, IRPP, prime d’ancienneté et congés automatiques, bulletins, livre de paie, états DRC/IRPP, remboursement de notes de frais sur le bulletin et export CSV des écritures pour les auditeurs (taux modifiables)',
      'Détail des montants des états financiers et accès aux opérations',
      'Support prioritaire'
    ],
    usersIncluded: 10,
    monthlyPrice: '29 900,00 XOF',
    annualPrice: '299 000,00 XOF',
    accent: 'premium',
    featured: true
  }
];

export default function CommercialOffers({ showInternalNote = false }) {
  return (
    <section className="commercial-offers" aria-labelledby="commercial-offers-title">
      <div className="commercial-offers__heading">
        <div>
          <span className="commercial-offers__eyebrow">OFFRE COMMERCIALE</span>
          <h2 id="commercial-offers-title">Les forfaits ComptaOrion</h2>
          <p>Une gestion comptable et opérationnelle adaptée à la taille de l’activité.</p>
          <p>Essai gratuit de 30 jours avec accès aux fonctions Premium (calcul automatique, paie togolaise) pour évaluer le logiciel.</p>
          <p>Offre de lancement : 2 mois gratuits sur chaque nouvel abonnement payant — la facturation commence au 3e mois ; sur 12 mois, le client paie 10 mois.</p>
        </div>
        <span className="commercial-offers__status">Tarifs proposés</span>
      </div>

      <div className="commercial-offers__grid">
        {OFFERS.map((offer) => (
          <article
            className={`commercial-offer-card commercial-offer-card--${offer.accent}${offer.featured ? ' is-featured' : ''}`}
            key={offer.name}
          >
            {offer.featured && <span className="commercial-offer-card__badge">Le plus complet au quotidien</span>}
            <h3>{offer.name}</h3>
            <p className="commercial-offer-card__audience">{offer.audience}</p>
            <p className="commercial-offer-card__description">{offer.description}</p>
            <div className="commercial-offer-card__price">
              <div className="commercial-offer-card__monthly">
                <strong>{offer.monthlyPrice}</strong>
                <span>/ mois</span>
              </div>
              <small>Par entreprise · {offer.usersIncluded} utilisateurs inclus</small>
              <div className="commercial-offer-card__annual">
                {offer.annualPrice} / an, soit 10 mois payés sur 12 (2 mois offerts inclus)
              </div>
            </div>
            <h4>Fonctionnalités incluses</h4>
            <ul>
              {offer.features.map((feature) => (
                <li key={feature}><span aria-hidden="true">✓</span>{feature}</li>
              ))}
            </ul>
          </article>
        ))}
      </div>

      {showInternalNote && (
      <aside className="commercial-offers__internal-note">
        <strong>Repères pour l’équipe commerciale</strong>
        <span>
          Assistant IA est exclu de l’offre actuelle.
          Le calcul automatique du coût, la lecture OCR des factures fournisseurs et la
          comptabilité associative et la paie togolaise sont contrôlés côté serveur pour Premium et l’essai. TVA : taux de l’entreprise
          choisi à l’inscription, aperçu sur les ventes, déclarations indicatives fonctionnelles. L’accès gratuit d’un
          comptable invité reste un avantage prévu, mais son parcours de connexion, notamment le lien WhatsApp,
          doit être validé avant de le présenter comme opérationnel. Ne pas présenter la préparation fiscale comme un dépôt officiel.
        </span>
      </aside>
      )}
    </section>
  );
}
