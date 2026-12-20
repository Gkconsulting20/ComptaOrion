import React, { useState, useEffect } from 'react';
import CommercialOffers from './CommercialOffers.jsx';
import guideUrl from '../../../docs/Guide-demarrage-ComptaOrion.html?url';

const API_BASE = '';

const STATUT_COMMISSION = {
  a_venir: { label: 'À venir — en attente du paiement du client', bg: '#fff3cd', color: '#856404' },
  due: { label: 'Acquise / due — paiement du client confirmé', bg: '#d4edda', color: '#155724' },
  payee: { label: 'Payée', bg: '#dbeafe', color: '#1e40af' },
  sans_objet: { label: 'Sans commission', bg: '#f1f5f9', color: '#475569' },
};

const formatXof = (value) => `${Number(value || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF`;
const formatDate = (value) => (value ? new Date(value).toLocaleDateString('fr-FR') : '—');
const isoDay = (date) => date.toISOString().slice(0, 10);

function LiensUtiles() {
  const linkStyle = {
    display: 'inline-block', padding: '12px 20px', borderRadius: '6px',
    fontWeight: 'bold', textDecoration: 'none', color: 'white',
  };
  return (
    <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', marginBottom: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
      <h2 style={{ margin: '0 0 8px 0', color: '#9b59b6' }}>À montrer à vos prospects</h2>
      <p style={{ color: '#666', margin: '0 0 15px 0' }}>
        La démonstration, le guide de démarrage et les forfaits sont publics :
        partagez-les librement pendant vos visites et appels.
      </p>
      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
        <a href="/demo" style={{ ...linkStyle, backgroundColor: '#27ae60' }}>Ouvrir la démonstration</a>
        <a href={guideUrl} target="_blank" rel="noreferrer" style={{ ...linkStyle, backgroundColor: '#3157a4' }}>Guide de démarrage</a>
        <a href="#forfaits" style={{ ...linkStyle, backgroundColor: '#9b59b6' }}>Voir les forfaits</a>
      </div>
    </div>
  );
}

// Guide commercial court, intégré au portail connecté. Aucun secret
// d'entreprise : ni processus interne, ni origine de données, ni stratégie,
// ni chiffres internes. Discours de vente uniquement.
function GuideCommercial() {
  const points = [
    ['Le vrai concurrent, c’est Excel', 'Beaucoup d’entreprises tiennent encore leurs comptes sur tableur : formules cassées, versions multiples, aucun contrôle. ComptaOrion centralise ventes, achats, stock, trésorerie et comptabilité SYSCOHADA dans un seul espace, avec des chiffres cohérents.'],
    ['Commencez par la démonstration', 'Montrez la démonstration publique, puis proposez l’essai gratuit de 30 jours avec les fonctions Premium, sans paiement ni carte bancaire. L’essai démarre à la vérification de l’adresse e-mail.'],
    ['Offre de lancement', 'Chaque nouvel abonnement payant inclut 2 mois gratuits : la facturation commence au 3e mois. Sur 12 mois, le client paie 10 mois. Base : 9 900 XOF/mois, 3 utilisateurs. Premium : 29 900 XOF/mois, 10 utilisateurs.'],
    ['Paie togolaise en Premium', 'CNSS, AMU, IRPP, prime d’ancienneté et congés automatiques, bulletins, livre de paie et export CSV des écritures pour les auditeurs.'],
    ['Rapprochement bancaire assisté', 'Import du relevé CSV, propositions automatiques de pointage avec score, validation manuelle ligne par ligne, solde rapproché et historique des imports.'],
    ['Relances automatiques', 'Les factures échues sont relancées par courriel selon le retard (J+3, J+7, J+14, J+30), avec journal des relances et désactivation possible par client.'],
    ['Prévision de trésorerie sur 30 jours', 'Au tableau de bord : solde projeté jour par jour depuis les encaissements et décaissements attendus, minimum sur la période et alertes de tension.'],
    ['Enregistrement = comptabilisation', 'Une facture enregistrée est comptabilisée immédiatement et partout, sans étape intermédiaire à valider ensuite.'],
    ['Codes comptables définis par l’utilisateur', 'SYSCOHADA par défaut, ou comptes internes personnalisés : l’entreprise définit ses propres comptes, aucun code n’est imposé.'],
    ['Votre rattachement', 'Partagez votre lien de parrainage, ou dictez votre code court au téléphone : le prospect le saisit à l’inscription d’essai et vous êtes rattaché automatiquement. Votre commission de 10 % (taux fixe) est acquise uniquement lorsque le client paie réellement.'],
  ];
  return (
    <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', marginBottom: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
      <h2 style={{ margin: '0 0 8px 0', color: '#9b59b6' }}>Guide commercial</h2>
      <p style={{ color: '#666', margin: '0 0 15px 0' }}>
        L’essentiel pour présenter ComptaOrion, validé par la Direction d’ORIONEXA.
      </p>
      {points.map(([title, text]) => (
        <div key={title} style={{ marginBottom: '14px' }}>
          <h3 style={{ margin: '0 0 4px 0', color: '#333', fontSize: '16px' }}>{title}</h3>
          <p style={{ margin: 0, color: '#555', lineHeight: 1.55 }}>{text}</p>
        </div>
      ))}
      <p style={{ margin: '18px 0 0 0', color: '#888', fontSize: '14px' }}>
        Une question pendant une visite ? Écrivez à l’Administration ORIONEXA.
      </p>
    </div>
  );
}

export function CommercialPortal() {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [commercial, setCommercial] = useState(null);
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loginData, setLoginData] = useState({ email: '', password: '' });
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const today = new Date();
  const [periode, setPeriode] = useState({
    debut: isoDay(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))),
    fin: isoDay(today),
  });
  const [rapport, setRapport] = useState(null);
  const [rapportError, setRapportError] = useState('');

  useEffect(() => {
    localStorage.removeItem('commercialToken');
    const storedCommercial = localStorage.getItem('commercial');
    if (storedCommercial) {
      setIsAuthenticated(true);
      setCommercial(JSON.parse(storedCommercial));
      loadDashboard();
    } else {
      setLoading(false);
    }
  }, []);

  const loadDashboard = async () => {
    try {
      const response = await fetch(`${API_BASE}/api/commercial/dashboard`, {
        credentials: 'include'
      });
      if (!response.ok) throw new Error('Session expirée');
      const data = await response.json();
      setDashboard(data);
      if (data.commercial) {
        setCommercial(data.commercial);
        localStorage.setItem('commercial', JSON.stringify(data.commercial));
      }
    } catch (err) {
      console.error(err);
      handleLogout();
    } finally {
      setLoading(false);
    }
  };

  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const response = await fetch(`${API_BASE}/api/commercial/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(loginData)
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Erreur de connexion');
      }

      localStorage.setItem('commercial', JSON.stringify(data.commercial));
      setIsAuthenticated(true);
      setCommercial(data.commercial);
      loadDashboard();
    } catch (err) {
      setError(err.message);
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    await fetch(`${API_BASE}/api/commercial/logout`, {
      method: 'POST',
      credentials: 'include'
    }).catch(() => {});
    localStorage.removeItem('commercialToken');
    localStorage.removeItem('commercial');
    setIsAuthenticated(false);
    setCommercial(null);
    setDashboard(null);
    setRapport(null);
  };

  const copyText = (text, key) => {
    navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(''), 2000);
  };

  const loadRapport = async () => {
    setRapportError('');
    try {
      const response = await fetch(
        `${API_BASE}/api/commercial/rapport?debut=${periode.debut}&fin=${periode.fin}`,
        { credentials: 'include' },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Rapport indisponible');
      setRapport(data);
    } catch (err) {
      setRapport(null);
      setRapportError(err.message);
    }
  };

  const exportCsv = async () => {
    setRapportError('');
    try {
      const response = await fetch(
        `${API_BASE}/api/commercial/rapport.csv?debut=${periode.debut}&fin=${periode.fin}`,
        { credentials: 'include' },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'Export CSV indisponible');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `rapport-commercial-${periode.debut}-${periode.fin}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setRapportError(err.message);
    }
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#f5f5f5' }}>
        <p>Chargement...</p>
      </div>
    );
  }

  // Forfaits publics (27 nov. 2026) : la page des offres est
  // visible sans connexion, au-dessus du formulaire de connexion commercial.
  // Seuls le tableau de bord, les clients et les ventes restent derrière login.
  // Friction vérifiée le 20 déc. 2026 : le formulaire de connexion était
  // enterré après démo, guide et forfaits. Un accès connexion est donc en
  // haut de page, en ancre vers le formulaire (#connexion-commercial),
  // sans déplacer ni casser les liens démo, guide et forfaits.
  if (!isAuthenticated) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f5f5f5', padding: '20px' }}>
        <div style={{ maxWidth: '1200px', margin: '0 auto' }}>
          <div style={{ background: 'linear-gradient(135deg, #9b59b6 0%, #8e44ad 100%)', borderRadius: '12px', padding: '25px', marginBottom: '25px', color: 'white', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '15px' }}>
            <div>
              <h1 style={{ margin: '0 0 5px 0', fontSize: '24px' }}>Espace Commercial</h1>
              <p style={{ margin: 0, opacity: 0.9 }}>ComptaOrion — espace des commerciaux ORIONEXA</p>
            </div>
            <a
              href="#connexion-commercial"
              style={{ display: 'inline-block', padding: '14px 28px', backgroundColor: 'white', color: '#8e44ad', borderRadius: '6px', fontSize: '16px', fontWeight: 'bold', textDecoration: 'none' }}
            >
              Se connecter à mon espace commercial
            </a>
          </div>

          <LiensUtiles />
          <div id="forfaits">
            <CommercialOffers />
          </div>

          <div style={{ textAlign: 'center', margin: '0 0 30px 0' }}>
            <a
              href="/inscription"
              style={{ display: 'inline-block', padding: '14px 28px', backgroundColor: '#27ae60', color: 'white', borderRadius: '6px', fontSize: '16px', fontWeight: 'bold', textDecoration: 'none' }}
            >
              Créer mon compte — Essai gratuit 30 jours
            </a>
          </div>

          <div id="connexion-commercial" style={{ display: 'flex', justifyContent: 'center', scrollMarginTop: '20px' }}>
        <div style={{ backgroundColor: 'white', borderRadius: '12px', boxShadow: '0 4px 6px rgba(0,0,0,0.1)', width: '100%', maxWidth: '400px', overflow: 'hidden' }}>
          <div style={{ background: 'linear-gradient(135deg, #9b59b6 0%, #8e44ad 100%)', padding: '30px', color: 'white', textAlign: 'center' }}>
            <h1 style={{ margin: '0 0 10px 0', fontSize: '24px' }}>Espace Commercial</h1>
            <p style={{ margin: 0, opacity: 0.9 }}>ComptaOrion — connexion commercial</p>
          </div>

          <form onSubmit={handleLogin} style={{ padding: '30px' }}>
            {error && (
              <div style={{ backgroundColor: '#fee', border: '1px solid #fcc', borderRadius: '6px', padding: '12px', marginBottom: '20px', color: '#c33' }}>
                {error}
              </div>
            )}

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>Email</label>
              <input
                type="email"
                value={loginData.email}
                onChange={(e) => setLoginData({...loginData, email: e.target.value})}
                required
                style={{ width: '100%', padding: '12px', border: '1px solid #ddd', borderRadius: '6px', fontSize: '15px', boxSizing: 'border-box' }}
                placeholder="votre@email.com"
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>Mot de passe</label>
              <input
                type="password"
                value={loginData.password}
                onChange={(e) => setLoginData({...loginData, password: e.target.value})}
                required
                style={{ width: '100%', padding: '12px', border: '1px solid #ddd', borderRadius: '6px', fontSize: '15px', boxSizing: 'border-box' }}
                placeholder="Votre mot de passe"
              />
            </div>

            <button type="submit" style={{ width: '100%', padding: '14px', backgroundColor: '#9b59b6', color: 'white', border: 'none', borderRadius: '6px', fontSize: '16px', fontWeight: 'bold', cursor: 'pointer' }}>
              Se connecter
            </button>
          </form>
        </div>
          </div>
        </div>
      </div>
    );
  }

  const baseUrl = window.location.origin;
  const lienParrainage = `${baseUrl}/inscription?ref=${commercial.id}`;
  const codeCourt = dashboard?.codeCourt || commercial.codeCourt || '';
  const codeCourtAffiche = dashboard?.codeCourtAffiche || commercial.codeCourtAffiche || codeCourt;
  const stats = dashboard?.stats || {};

  const statCards = [
    { label: 'Total Clients', value: stats.total_clients || 0, color: '#333', border: '#9b59b6' },
    { label: 'Clients Actifs', value: stats.clients_actifs || 0, color: '#27ae60', border: '#27ae60' },
    { label: 'CA encaissé (clients payés)', value: formatXof(stats.ca_encaisse), color: '#3498db', border: '#3498db' },
    { label: 'Commissions à venir', value: formatXof(stats.commissions_a_venir), color: '#856404', border: '#e6c34a' },
    { label: 'Commissions acquises / dues', value: formatXof(stats.commissions_dues), color: '#155724', border: '#27ae60' },
    { label: 'Commissions payées', value: formatXof(stats.commissions_payees), color: '#1e40af', border: '#3498db' },
  ];

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f5f5f5' }}>
      <div style={{ background: 'linear-gradient(135deg, #9b59b6 0%, #8e44ad 100%)', color: 'white', padding: '20px 30px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h1 style={{ margin: 0, fontSize: '24px' }}>Espace Commercial</h1>
          <p style={{ margin: '5px 0 0 0', opacity: 0.9 }}>Bienvenue, {commercial.prenom} {commercial.nom}</p>
        </div>
        <button onClick={handleLogout} style={{ padding: '10px 20px', backgroundColor: 'rgba(255,255,255,0.2)', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer' }}>
          Deconnexion
        </button>
      </div>

      <div style={{ padding: '30px', maxWidth: '1200px', margin: '0 auto' }}>
        <LiensUtiles />

        <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', marginBottom: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
          <h2 style={{ margin: '0 0 15px 0', color: '#9b59b6' }}>Votre lien de parrainage et votre code court</h2>
          <p style={{ color: '#666', marginBottom: '15px' }}>
            Partagez ce lien avec vos prospects, ou dictez votre code court au téléphone :
            le prospect le saisit à l’inscription d’essai. Dans les deux cas, le rattachement est automatique.
          </p>

          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '15px' }}>
            <input
              type="text"
              value={lienParrainage}
              readOnly
              style={{ flex: 1, minWidth: '300px', padding: '12px', border: '1px solid #ddd', borderRadius: '6px', backgroundColor: '#f9f9f9', fontSize: '14px' }}
            />
            <button onClick={() => copyText(lienParrainage, 'lien')} style={{ padding: '12px 24px', backgroundColor: copied === 'lien' ? '#27ae60' : '#9b59b6', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
              {copied === 'lien' ? 'Copie !' : 'Copier le lien'}
            </button>
          </div>

          <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ color: '#666' }}>Code court à dicter :</span>
            <strong style={{ fontSize: '28px', letterSpacing: '3px', color: '#9b59b6' }}>{codeCourtAffiche}</strong>
            <button onClick={() => copyText(codeCourt, 'code')} style={{ padding: '10px 20px', backgroundColor: copied === 'code' ? '#27ae60' : '#9b59b6', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
              {copied === 'code' ? 'Copie !' : 'Copier le code'}
            </button>
          </div>

          <p style={{ marginTop: '15px', fontSize: '14px', color: '#888' }}>
            Taux de commission : <strong style={{ color: '#9b59b6' }}>10 % (fixe)</strong> —
            acquise uniquement lorsque le client paie réellement (facturation au 3e mois,
            après l’essai de 30 jours et les 2 mois gratuits de l’abonnement).
          </p>
        </div>

        <GuideCommercial />

        <div id="forfaits">
          <CommercialOffers showInternalNote />
        </div>

        {dashboard && (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '20px', marginBottom: '25px' }}>
              {statCards.map((card) => (
                <div key={card.label} style={{ backgroundColor: 'white', borderRadius: '12px', padding: '20px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)', borderLeft: `4px solid ${card.border}` }}>
                  <h3 style={{ margin: '0 0 5px 0', color: '#666', fontSize: '14px' }}>{card.label}</h3>
                  <p style={{ margin: 0, fontSize: '24px', fontWeight: 'bold', color: card.color }}>{card.value}</p>
                </div>
              ))}
            </div>

            <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', marginBottom: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
              <h2 style={{ margin: '0 0 15px 0', color: '#333' }}>Rapport par période</h2>
              <p style={{ color: '#666', margin: '0 0 15px 0' }}>
                Clients apportés, ventes et commissions (à venir, acquises/dues, payées) sur la période choisie.
              </p>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'end', flexWrap: 'wrap' }}>
                <label style={{ color: '#333', fontWeight: '600' }}>
                  Du
                  <input type="date" value={periode.debut} onChange={(e) => setPeriode({ ...periode, debut: e.target.value })}
                    style={{ display: 'block', marginTop: '6px', padding: '10px', border: '1px solid #ddd', borderRadius: '6px' }} />
                </label>
                <label style={{ color: '#333', fontWeight: '600' }}>
                  Au
                  <input type="date" value={periode.fin} onChange={(e) => setPeriode({ ...periode, fin: e.target.value })}
                    style={{ display: 'block', marginTop: '6px', padding: '10px', border: '1px solid #ddd', borderRadius: '6px' }} />
                </label>
                <button onClick={loadRapport} style={{ padding: '12px 24px', backgroundColor: '#9b59b6', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
                  Afficher le rapport
                </button>
                <button onClick={exportCsv} style={{ padding: '12px 24px', backgroundColor: '#27ae60', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}>
                  Exporter en CSV
                </button>
              </div>
              {rapportError && (
                <div style={{ backgroundColor: '#fee', border: '1px solid #fcc', borderRadius: '6px', padding: '12px', marginTop: '15px', color: '#c33' }}>
                  {rapportError}
                </div>
              )}
              {rapport && (
                <div style={{ marginTop: '20px', color: '#333', lineHeight: 1.7 }}>
                  <p style={{ margin: 0 }}>
                    Période du {formatDate(rapport.periode.debut)} au {formatDate(rapport.periode.fin)} :
                    {' '}<strong>{rapport.clients.length} client(s) apporté(s)</strong>,
                    {' '}ventes <strong>{formatXof(rapport.totaux.montantVentes)}</strong>,
                    {' '}commissions à venir <strong>{formatXof(rapport.totaux.commissionsAVenir)}</strong>,
                    {' '}acquises/dues <strong>{formatXof(rapport.totaux.commissionsDues)}</strong>,
                    {' '}payées <strong>{formatXof(rapport.totaux.commissionsPayees)}</strong>.
                  </p>
                </div>
              )}
            </div>

            <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', marginBottom: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
              <h2 style={{ margin: '0 0 20px 0', color: '#333' }}>Mes Clients ({dashboard.clients?.length || 0})</h2>
              {dashboard.clients?.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f8f9fa', borderBottom: '2px solid #dee2e6' }}>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Entreprise</th>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Statut</th>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Date inscription</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dashboard.clients.map(client => (
                      <tr key={client.id} style={{ borderBottom: '1px solid #dee2e6' }}>
                        <td style={{ padding: '12px' }}>{client.entrepriseNom}</td>
                        <td style={{ padding: '12px' }}>
                          <span style={{ padding: '4px 12px', borderRadius: '12px', fontSize: '12px', backgroundColor: client.statut === 'actif' ? '#d4edda' : '#fff3cd', color: client.statut === 'actif' ? '#155724' : '#856404' }}>
                            {client.statut}
                          </span>
                        </td>
                        <td style={{ padding: '12px' }}>{new Date(client.dateInscription).toLocaleDateString('fr-FR')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p style={{ color: '#666', textAlign: 'center', padding: '30px' }}>Aucun client pour le moment. Partagez votre lien de parrainage ou votre code court !</p>
              )}
            </div>

            <div style={{ backgroundColor: 'white', borderRadius: '12px', padding: '25px', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
              <h2 style={{ margin: '0 0 20px 0', color: '#333' }}>Mes Ventes ({dashboard.ventes?.length || 0})</h2>
              {dashboard.ventes?.length > 0 ? (
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f8f9fa', borderBottom: '2px solid #dee2e6' }}>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Client</th>
                      <th style={{ padding: '12px', textAlign: 'right' }}>Montant</th>
                      <th style={{ padding: '12px', textAlign: 'right' }}>Commission (10 %)</th>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Date</th>
                      <th style={{ padding: '12px', textAlign: 'left' }}>Début de facturation</th>
                      <th style={{ padding: '12px', textAlign: 'left' }}>État de la commission</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dashboard.ventes.map(vente => {
                      const etat = STATUT_COMMISSION[vente.statutCommission] || STATUT_COMMISSION.a_venir;
                      return (
                        <tr key={vente.id} style={{ borderBottom: '1px solid #dee2e6' }}>
                          <td style={{ padding: '12px' }}>{vente.clientNom}</td>
                          <td style={{ padding: '12px', textAlign: 'right', fontWeight: 'bold' }}>{formatXof(vente.montantVente)}</td>
                          <td style={{ padding: '12px', textAlign: 'right', color: '#e67e22', fontWeight: 'bold' }}>{formatXof(vente.commission)}</td>
                          <td style={{ padding: '12px' }}>{formatDate(vente.dateVente)}</td>
                          <td style={{ padding: '12px' }}>{formatDate(vente.dateEcheanceCommission)}</td>
                          <td style={{ padding: '12px' }}>
                            <span style={{ padding: '4px 12px', borderRadius: '12px', fontSize: '12px', backgroundColor: etat.bg, color: etat.color }}>
                              {etat.label}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <p style={{ color: '#666', textAlign: 'center', padding: '30px' }}>Aucune vente pour le moment.</p>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
