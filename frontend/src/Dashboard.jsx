import React, { useState, useEffect } from 'react';
import { BarChart, Bar, AreaChart, Area, ReferenceLine, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import api from './api';
import PeriodFilter, { getPeriodeDates, getPeriodeLabel } from './components/PeriodFilter';
import OrionIcon from './components/OrionIcon';

const COLORS = ['#39769a', '#c79a43', '#5a9a8e', '#a8b4bc', '#8b76a8'];

function formatMoney(value) {
  return `${new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value || 0)} XOF`;
}

function formatKpiMoney(value) {
  return value === null || value === undefined ? 'N/D' : formatMoney(value);
}

function formatDays(value) {
  return value === null || value === undefined || !Number.isFinite(Number(value))
    ? 'N/D'
    : `${value} jours`;
}

function formatDate(date) {
  if (!date) return '-';
  return new Date(date).toLocaleDateString('fr-FR');
}

function DrillDownModal({ isOpen, onClose, title, loading, data, columns, renderRow }) {
  if (!isOpen) return null;
  
  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex',
      justifyContent: 'center', alignItems: 'center', zIndex: 1000
    }}>
      <div style={{
        backgroundColor: 'white', borderRadius: '8px', width: '90%', maxWidth: '900px',
        maxHeight: '80vh', overflow: 'hidden', display: 'flex', flexDirection: 'column'
      }}>
        <div style={{
          padding: '16px 20px', borderBottom: '1px solid #eee',
          display: 'flex', justifyContent: 'space-between', alignItems: 'center'
        }}>
          <h3 style={{ margin: 0, fontSize: '18px' }}>{title}</h3>
          <button onClick={onClose} style={{
            background: 'none', border: 'none', fontSize: '24px', cursor: 'pointer', color: '#666'
          }}>&times;</button>
        </div>
        <div style={{ padding: '20px', overflowY: 'auto', flex: 1 }}>
          {loading ? (
            <div style={{ textAlign: 'center', padding: '40px', color: '#666' }}>Chargement...</div>
          ) : data?.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px', color: '#999' }}>Aucune donnée</div>
          ) : (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8f9fa' }}>
                  {columns.map((col, i) => (
                    <th key={i} style={{ padding: '12px', textAlign: 'left', borderBottom: '2px solid #dee2e6', fontSize: '13px' }}>
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data?.map((item, index) => renderRow(item, index))}
              </tbody>
            </table>
          )}
        </div>
        <div style={{ padding: '12px 20px', borderTop: '1px solid #eee', textAlign: 'right' }}>
          <span style={{ color: '#666', fontSize: '13px' }}>{data?.length || 0} élément(s)</span>
        </div>
      </div>
    </div>
  );
}

export function DashboardView({ entrepriseName }) {
  const [loading, setLoading] = useState(true);
  const [kpis, setKpis] = useState(null);
  const [ventesMensuelles, setVentesMensuelles] = useState([]);
  const [depensesCategories, setDepensesCategories] = useState([]);
  const [tresoreriePrevisionnelle, setTresoreriePrevisionnelle] = useState(null);
  
  // Filtres de période : année fiscale courante par défaut — sauf pour la
  // démo, dont les données sont sur l'exercice précédent : elle s'ouvre sur
  // l'année fiscale précédente pour que le prospect voie les données.
  const isDemoEntreprise = (() => {
    try {
      return JSON.parse(localStorage.getItem('entreprise') || 'null')?.isDemo === true;
    } catch {
      return false;
    }
  })();
  const initialDates = getPeriodeDates(isDemoEntreprise ? 'fiscal_precedent' : 'fiscal_courant');
  const [dateDebut, setDateDebut] = useState(initialDates.dateDebut);
  const [dateFin, setDateFin] = useState(initialDates.dateFin);
  
  const [drillDown, setDrillDown] = useState({ open: false, type: null, title: '', data: [], loading: false });
  // Nom de l'entreprise cliente en en-tête. Décision Cap, 1er janv. 2027 :
  // pas de logo sur l'interface, le nom suffit à l'écran ; le logo reste
  // sur les factures, rapports financiers et bulletins de paie.
  const [entrepriseInfo, setEntrepriseInfo] = useState(null);
  useEffect(() => {
    let annule = false;
    api.get('/parametres/entreprise')
      .then((r) => { if (!annule && r?.data) setEntrepriseInfo(r.data); })
      .catch(() => {});
    return () => { annule = true; };
  }, []);
  const nomEntreprise = entrepriseInfo?.nom || entrepriseName || '';

  // Label dynamique selon la période
  const getDynamicPeriodeLabel = () => {
    return getPeriodeLabel(dateDebut, dateFin);
  };

  useEffect(() => {
    // Charger automatiquement quand les dates changent
    loadDashboard();
  }, [dateDebut, dateFin]);

  // Les dates peuvent être passées en paramètres (appel depuis le sélecteur
  // de période) : sans elles, la fonction lirait les dates de l'état avant
  // leur mise à jour et rechargerait l'ancienne période.
  const loadDashboard = async (debutOverride, finOverride) => {
    setLoading(true);
    try {
      const params = `?dateDebut=${debutOverride || dateDebut}&dateFin=${finOverride || dateFin}`;
      // Un seul appel (vitesse, 16 déc. 2026) : KPI + ventes mensuelles +
      // dépenses par catégorie. Avant : 3 appels parallèles repayant
      // chacun connexion base + contrôle d’accès.
      const overview = await api.get(`/dashboard/overview${params}`);

      setKpis(overview.kpis);
      setVentesMensuelles(overview.ventesMensuelles || []);
      setDepensesCategories(overview.depensesCategories || []);
      setTresoreriePrevisionnelle(overview.tresoreriePrevisionnelle || null);
    } catch (error) {
      console.error('Erreur dashboard:', error);
    } finally {
      setLoading(false);
    }
  };

  const openDrillDown = async (type, title) => {
    setDrillDown({ open: true, type, title, data: [], loading: true });
    try {
      const params = `?dateDebut=${dateDebut}&dateFin=${dateFin}`;
      const data = await api.get(`/dashboard/detail/${type}${params}`);
      setDrillDown(prev => ({ ...prev, data: data || [], loading: false }));
    } catch (error) {
      console.error('Erreur drill-down:', error);
      setDrillDown(prev => ({ ...prev, data: [], loading: false }));
    }
  };

  const closeDrillDown = () => {
    setDrillDown({ open: false, type: null, title: '', data: [], loading: false });
  };

  const getDrillDownConfig = () => {
    switch (drillDown.type) {
      case 'ventes':
        return {
          columns: ['Date', 'N° Facture', 'Client', 'Montant TTC', 'Statut'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.dateFacture)}</td>
              <td style={{ padding: '10px' }}>{item.numero}</td>
              <td style={{ padding: '10px' }}>{item.clientNom || '-'}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#28a745' }}>{formatMoney(item.montantTTC)}</td>
              <td style={{ padding: '10px' }}>
                <span style={{
                  padding: '4px 8px', borderRadius: '4px', fontSize: '12px',
                  backgroundColor: item.statut === 'payee' ? '#d4edda' : item.statut === 'partielle' ? '#fff3cd' : '#f8d7da',
                  color: item.statut === 'payee' ? '#155724' : item.statut === 'partielle' ? '#856404' : '#721c24'
                }}>{({ envoyee: 'Envoyée', payee: 'Payée', partielle: 'Partiellement payée', retard: 'En retard', validee: 'Validée', annulee: 'Annulée' })[item.statut] || 'En préparation — à finaliser'}</span>
              </td>
            </tr>
          )
        };
      case 'depenses':
        return {
          columns: ['Date', 'Description', 'Catégorie', 'Montant'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.date)}</td>
              <td style={{ padding: '10px' }}>{item.description}</td>
              <td style={{ padding: '10px' }}>{item.categorie || '-'}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#dc3545' }}>{formatMoney(item.montant)}</td>
            </tr>
          )
        };
      case 'factures-retard':
        return {
          columns: ['Date', 'N° Facture', 'Client', 'Échéance', 'Jours retard', 'Solde restant'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.dateFacture)}</td>
              <td style={{ padding: '10px' }}>{item.numero}</td>
              <td style={{ padding: '10px' }}>{item.clientNom || '-'}</td>
              <td style={{ padding: '10px', color: '#dc3545' }}>{formatDate(item.dateEcheance)}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#dc3545' }}>{item.joursRetard}j</td>
              <td style={{ padding: '10px', fontWeight: 'bold' }}>{formatMoney(item.soldeRestant)}</td>
            </tr>
          )
        };
      case 'stock-faible':
        return {
          columns: ['Référence', 'Nom', 'Quantité actuelle', 'Seuil minimum', 'Entrepôt'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{item.reference}</td>
              <td style={{ padding: '10px' }}>{item.nom}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#dc3545' }}>{item.quantite}</td>
              <td style={{ padding: '10px' }}>{item.seuilMin || '-'}</td>
              <td style={{ padding: '10px' }}>{item.entrepot || '-'}</td>
            </tr>
          )
        };
      case 'cashflow':
        return {
          columns: ['Date', 'Type', 'Description', 'Entrée', 'Sortie', 'Solde'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.date)}</td>
              <td style={{ padding: '10px' }}>{item.type}</td>
              <td style={{ padding: '10px' }}>{item.description}</td>
              <td style={{ padding: '10px', color: '#28a745' }}>{item.entree ? formatMoney(item.entree) : '-'}</td>
              <td style={{ padding: '10px', color: '#dc3545' }}>{item.sortie ? formatMoney(item.sortie) : '-'}</td>
              <td style={{ padding: '10px', fontWeight: 'bold' }}>{formatMoney(item.solde)}</td>
            </tr>
          )
        };
      case 'marge':
        return {
          columns: ['Type', 'Description', 'Montant', 'Impact'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{item.type}</td>
              <td style={{ padding: '10px' }}>{item.description}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: item.montant == null ? '#6c757d' : item.montant >= 0 ? '#28a745' : '#dc3545' }}>{item.montant == null ? 'N/D' : formatMoney(item.montant)}</td>
              <td style={{ padding: '10px' }}>{item.impact}</td>
            </tr>
          )
        };
      case 'ventes-mois':
        return {
          columns: ['Date', 'N° Facture', 'Client', 'Montant TTC', 'Statut'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.dateFacture)}</td>
              <td style={{ padding: '10px' }}>{item.numero}</td>
              <td style={{ padding: '10px' }}>{item.clientNom || '-'}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#28a745' }}>{formatMoney(item.montantTTC)}</td>
              <td style={{ padding: '10px' }}>
                <span style={{
                  padding: '4px 8px', borderRadius: '4px', fontSize: '12px',
                  backgroundColor: item.statut === 'payee' ? '#d4edda' : item.statut === 'partielle' ? '#fff3cd' : '#f8d7da',
                  color: item.statut === 'payee' ? '#155724' : item.statut === 'partielle' ? '#856404' : '#721c24'
                }}>{({ envoyee: 'Envoyée', payee: 'Payée', partielle: 'Partiellement payée', retard: 'En retard', validee: 'Validée', annulee: 'Annulée' })[item.statut] || 'En préparation — à finaliser'}</span>
              </td>
            </tr>
          )
        };
      case 'depenses-categorie':
        return {
          columns: ['Date', 'Description', 'Catégorie', 'Montant'],
          renderRow: (item, i) => (
            <tr key={i} style={{ borderBottom: '1px solid #eee' }}>
              <td style={{ padding: '10px' }}>{formatDate(item.date)}</td>
              <td style={{ padding: '10px' }}>{item.description}</td>
              <td style={{ padding: '10px' }}>{item.categorie || '-'}</td>
              <td style={{ padding: '10px', fontWeight: 'bold', color: '#dc3545' }}>{formatMoney(item.montant)}</td>
            </tr>
          )
        };
      default:
        return { columns: [], renderRow: () => null };
    }
  };

  const handleBarClick = async (data) => {
    if (data && data.activePayload && data.activePayload[0]) {
      const mois = data.activePayload[0].payload.mois;
      setDrillDown({ open: true, type: 'ventes-mois', title: `Ventes - ${mois}`, data: [], loading: true });
      try {
        const params = `?mois=${encodeURIComponent(mois)}&dateDebut=${dateDebut}&dateFin=${dateFin}`;
        const result = await api.get(`/dashboard/detail/ventes-mois${params}`);
        setDrillDown(prev => ({ ...prev, data: result || [], loading: false }));
      } catch (error) {
        console.error('Erreur drill-down mois:', error);
        setDrillDown(prev => ({ ...prev, data: [], loading: false }));
      }
    }
  };

  const handlePieClick = async (data) => {
    if (data && data.categorie) {
      setDrillDown({ open: true, type: 'depenses-categorie', title: `Dépenses - ${data.categorie}`, data: [], loading: true });
      try {
        const params = `?compte=${encodeURIComponent(data.numeroCompte)}&dateDebut=${dateDebut}&dateFin=${dateFin}`;
        const result = await api.get(`/dashboard/detail/depenses-categorie${params}`);
        setDrillDown(prev => ({ ...prev, data: result || [], loading: false }));
      } catch (error) {
        console.error('Erreur drill-down catégorie:', error);
        setDrillDown(prev => ({ ...prev, data: [], loading: false }));
      }
    }
  };

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100%', padding: '40px' }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{ fontSize: '24px', marginBottom: '10px' }}>Chargement...</div>
          <div style={{ color: '#666' }}>Veuillez patienter</div>
        </div>
      </div>
    );
  }

  const config = getDrillDownConfig();
  const totalDepenses = depensesCategories.reduce((sum, entry) => sum + Number(entry.montant || 0), 0);

  return (
    <div className="dashboard-page">
      <div className="dashboard-page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '16px', flexWrap: 'wrap', minWidth: 0 }}>
          <div style={{ minWidth: 0 }}>
            <h1 className="dashboard-page-title">Vue d’ensemble{nomEntreprise ? ` — ${nomEntreprise}` : ''}</h1>
            <p className="dashboard-page-subtitle">Votre activité financière sur la période sélectionnée</p>
          </div>
        </div>
        
        {/* Composant PeriodFilter avec toutes les périodes fiscales */}
        <PeriodFilter
          dateDebut={dateDebut}
          dateFin={dateFin}
          onDateDebutChange={setDateDebut}
          onDateFinChange={setDateFin}
          onApply={loadDashboard}
          loading={loading}
          showTitle={false}
          compactSelector={true}
          showFiscalPeriods={true}
          ariaLabel="Période du tableau de bord"
        />
      </div>

      <div className="dashboard-kpi-grid">
        <KpiCard 
          title="Ventes"
          value={formatKpiMoney(kpis?.ventesMois)}
          color="#28a745"
          icon="trend-up"
          subtitle={getDynamicPeriodeLabel()}
          onClick={() => openDrillDown('ventes', `Détail des ventes ${getDynamicPeriodeLabel()}`)}
        />
        <KpiCard 
          title="Dépenses"
          value={formatKpiMoney(kpis?.depensesMois)}
          color="#dc3545"
          icon="trend-down"
          subtitle={`Charges comptabilisées · ${getDynamicPeriodeLabel()}`}
          onClick={() => openDrillDown('depenses', `Détail des dépenses ${getDynamicPeriodeLabel()}`)}
        />
        <KpiCard 
          title="Marge brute" 
          value={kpis?.margeBrute !== null && kpis?.margeBrute !== undefined ? `${kpis.margeBrute}%` : 'N/D'}
          color="#17a2b8"
          icon="chart"
          subtitle={kpis?.ventesHT ? `CA HT: ${formatMoney(kpis.ventesHT)} | ${kpis.cmv != null ? `CMV: ${formatMoney(kpis.cmv)}` : 'CMV non disponible'}` : null}
          onClick={() => openDrillDown('marge', 'Détail de la marge brute')}
        />
        <KpiCard 
          title="Cash-flow opérationnel"
          value={formatKpiMoney(kpis?.cashflow)}
          color={kpis?.cashflow == null ? '#6c757d' : parseFloat(kpis.cashflow) >= 0 ? '#28a745' : '#dc3545'}
          icon="wallet"
          subtitle={kpis?.cashflowDefinition || 'Paiements clients − fournisseurs'}
          onClick={() => openDrillDown('cashflow', 'Détail du cashflow')}
        />
        <KpiCard 
          title="Factures en retard" 
          value={`${kpis?.facturesEnRetard?.nombre || 0}`}
          subtitle={`${formatMoney(kpis?.facturesEnRetard?.montant)} · ${kpis?.compteurs?.factures ?? 0} facture(s) au total`}
          color="#ffc107"
          icon="invoice"
          onClick={() => openDrillDown('factures-retard', 'Factures en retard de paiement')}
        />
        <KpiCard
          title="Stock faible"
          value={`${kpis?.stockFaible?.nombre || 0} produits`}
          subtitle={`sur ${kpis?.compteurs?.produits ?? 0} produit(s) au catalogue`}
          color="#6c757d"
          icon="stock"
          onClick={() => openDrillDown('stock-faible', 'Produits en stock faible')}
        />
      </div>

      <div style={{ marginBottom: '24px' }}>
        <h3 className="dashboard-section-title">Cycle de trésorerie</h3>
        <div className="dashboard-cycle-grid">
          <KpiCard 
            title="Délai paiement clients (DSO)" 
            value={formatDays(kpis?.dso)}
            color="#6f42c1"
            icon="calendar"
            small
          />
          <KpiCard 
            title="Délai paiement fournisseurs (DPO)" 
            value={formatDays(kpis?.dpo)}
            color="#20c997"
            icon="supplier"
            small
          />
          <KpiCard 
            title="Rotation stock (DIO)" 
            value={formatDays(kpis?.dio)}
            color="#fd7e14"
            icon="stock"
            subtitle={kpis?.dio == null ? 'Historique de stock insuffisant' : null}
            small
          />
          <KpiCard 
            title="Cycle conversion tréso (CCC)" 
            value={formatDays(kpis?.ccc)}
            color={kpis?.ccc == null ? '#6c757d' : kpis.ccc > 60 ? '#dc3545' : kpis.ccc > 30 ? '#ffc107' : '#28a745'}
            icon="rotation"
            subtitle={kpis?.ccc == null ? 'DIO non disponible' : null}
            small
          />
          <KpiCard 
            title="Valeur stock" 
            value={formatKpiMoney(kpis?.valeurStock)}
            color="#17a2b8"
            icon="inventory"
            subtitle={kpis?.valeurStockDisponible === false ? 'Coût moyen manquant sur certains produits' : null}
            small
          />
          <KpiCard 
            title="CMV (Coût Marchandises)" 
            value={formatKpiMoney(kpis?.cmv)}
            color="#6c757d"
            icon="cost"
            subtitle={kpis?.cmv == null ? 'Coût manquant pour certaines ventes' : 'Coût enregistré à la vente'}
            small
          />
        </div>
      </div>


      {tresoreriePrevisionnelle && (
        <div style={{ marginBottom: '24px' }}>
          <h3 className="dashboard-section-title">Trésorerie prévisionnelle 30 jours</h3>
          <div className="dashboard-cycle-grid">
            <KpiCard title="Solde actuel" value={formatMoney(tresoreriePrevisionnelle.soldeActuel)} color="#39769a" icon="wallet" subtitle="Tous comptes actifs" small />
            <KpiCard title="Solde projeté à J+30" value={formatMoney(tresoreriePrevisionnelle.soldeProjeteFinHorizon)} color={tresoreriePrevisionnelle.soldeProjeteFinHorizon >= 0 ? '#28a745' : '#dc3545'} icon="trend-up" subtitle={formatDate(tresoreriePrevisionnelle.dateFinHorizon)} small />
            <KpiCard title="Minimum sur 30 jours" value={formatMoney(tresoreriePrevisionnelle.minimum?.montant)} color={tresoreriePrevisionnelle.minimum?.montant >= 0 ? '#5a9a8e' : '#dc3545'} icon="trend-down" subtitle={formatDate(tresoreriePrevisionnelle.minimum?.date)} small />
            <KpiCard title="Encaissements attendus" value={formatMoney(tresoreriePrevisionnelle.creances?.totalHorizon)} color="#28a745" icon="invoice" subtitle="Soldes restants clients à échéance" small />
            <KpiCard title="Décaissements attendus" value={formatMoney(tresoreriePrevisionnelle.dettes?.totalHorizon)} color="#dc3545" icon="supplier" subtitle="Soldes restants fournisseurs à échéance" small />
          </div>
          {(tresoreriePrevisionnelle.alertes || []).map((alerte, index) => (
            <div key={index} role="alert" style={{ padding: '12px', marginTop: '10px', backgroundColor: alerte.type === 'solde_negatif' ? '#f8d7da' : '#fff3cd', borderRadius: '4px', borderLeft: `4px solid ${alerte.type === 'solde_negatif' ? '#dc3545' : '#ffc107'}` }}>
              <strong>Alerte de tension :</strong> {alerte.message}
            </div>
          ))}
          {((tresoreriePrevisionnelle.sansEcheance?.totalCreances || 0) > 0 || (tresoreriePrevisionnelle.sansEcheance?.totalDettes || 0) > 0) && (
            <p style={{ color: '#666', fontSize: '13px', marginTop: '10px' }}>
              Hors courbe (sans date d’échéance, non inventées dans la projection) :
              {' '}créances {formatMoney(tresoreriePrevisionnelle.sansEcheance.totalCreances)},
              {' '}dettes {formatMoney(tresoreriePrevisionnelle.sansEcheance.totalDettes)}.
              Renseignez leurs échéances pour les intégrer.
            </p>
          )}
          <div className="dashboard-chart-card" style={{ marginTop: '12px' }}>
            <h3>Solde projeté jour par jour</h3>
            <ResponsiveContainer width="100%" height={226}>
              <AreaChart data={tresoreriePrevisionnelle.jours || []}>
                <CartesianGrid strokeDasharray="3 3" stroke="#edf0ef" />
                <XAxis dataKey="date" axisLine={false} tickLine={false} tick={{ fill: '#84919a', fontSize: 9 }} tickFormatter={(v) => formatDate(v)} interval={4} />
                <YAxis axisLine={false} tickLine={false} tick={{ fill: '#84919a', fontSize: 9 }} tickFormatter={(v) => `${(v / 1000).toFixed(0)}k`} />
                <Tooltip contentStyle={{ border: '1px solid #e3e9e8', borderRadius: 7, fontSize: 10 }} formatter={(v, name) => [formatMoney(v), name]} labelFormatter={(v) => formatDate(v)} />
                <ReferenceLine y={0} stroke="#dc3545" strokeDasharray="4 4" />
                <Area type="monotone" dataKey="soldeProjete" name="Solde projeté" stroke="#39769a" fill="#39769a33" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
            <p style={{ color: '#666', fontSize: '12px', margin: '8px 0 0' }}>
              Échues placées au jour 1 (à encaisser/payer immédiatement) ; seuls les soldes restants des factures à échéance dans les 30 jours entrent dans la courbe.
            </p>
          </div>
        </div>
      )}

      <div className="dashboard-charts-grid">
        <div className="dashboard-chart-card">
          <h3>
            Évolution des ventes (12 mois)
            <span className="dashboard-chart-hint">Cliquer sur une barre pour les détails</span>
          </h3>
            <ResponsiveContainer width="100%" height={226}>
            <BarChart data={ventesMensuelles} onClick={handleBarClick} style={{ cursor: 'pointer' }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#edf0ef" />
              <XAxis dataKey="mois" axisLine={false} tickLine={false} tick={{ fill: '#84919a', fontSize: 10 }} />
              <YAxis axisLine={false} tickLine={false} tick={{ fill: '#84919a', fontSize: 9 }} tickFormatter={(v) => `${(v/1000).toFixed(0)}k`} />
              <Tooltip contentStyle={{ border: '1px solid #e3e9e8', borderRadius: 7, fontSize: 10 }} formatter={(v) => formatMoney(v)} />
              <Bar dataKey="ventes" fill="#39769a" radius={[4, 4, 0, 0]} maxBarSize={34} />
            </BarChart>
          </ResponsiveContainer>
        </div>

        <div className="dashboard-chart-card">
          <h3>
            Charges comptabilisées par compte
            <span className="dashboard-chart-hint">Cliquer sur une tranche pour les détails</span>
          </h3>
          {depensesCategories.length > 0 ? (
            <ResponsiveContainer width="100%" height={226}>
              <PieChart>
                <Pie
                  data={depensesCategories}
                  cx="50%"
                  cy="50%"
                  innerRadius={53}
                  outerRadius={82}
                  paddingAngle={3}
                  stroke="none"
                  dataKey="montant"
                  nameKey="categorie"
                  onClick={handlePieClick}
                  style={{ cursor: 'pointer' }}
                >
                  {depensesCategories.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                  ))}
                </Pie>
                <Tooltip contentStyle={{ border: '1px solid #e3e9e8', borderRadius: 7, fontSize: 10 }} formatter={(v) => formatMoney(v)} />
              </PieChart>
            </ResponsiveContainer>
          ) : (
            <div className="dashboard-chart-empty">
              Aucune donnée disponible
            </div>
          )}
          {depensesCategories.length > 0 && (
            <div className="dashboard-chart-legend" aria-label="Légende des dépenses">
              {depensesCategories.map((item, index) => {
                const percentage = totalDepenses > 0 ? Math.round(Number(item.montant || 0) / totalDepenses * 100) : 0;
                return (
                  <span className="dashboard-chart-legend-item" key={`${item.categorie}-${index}`}>
                    <i style={{ background: COLORS[index % COLORS.length] }} aria-hidden="true" />
                    {item.categorie} {percentage}%
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {(kpis?.facturesEnRetard?.nombre > 0 || kpis?.stockFaible?.nombre > 0) && (
        <div className="dashboard-alerts">
          <h3 style={{ marginTop: 0, marginBottom: '16px', fontSize: '16px', color: '#333' }}>Alertes</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {kpis?.facturesEnRetard?.nombre > 0 && (
              <div 
                onClick={() => openDrillDown('factures-retard', 'Factures en retard de paiement')}
                style={{ padding: '12px', backgroundColor: '#fff3cd', borderRadius: '4px', borderLeft: '4px solid #ffc107', cursor: 'pointer' }}
              >
                <strong>Factures en retard:</strong> {kpis.facturesEnRetard.nombre} facture(s) pour un montant de {formatMoney(kpis.facturesEnRetard.montant)}
                <span style={{ float: 'right', color: '#856404' }}>Voir détail →</span>
              </div>
            )}
            {kpis?.stockFaible?.nombre > 0 && (
              <div 
                onClick={() => openDrillDown('stock-faible', 'Produits en stock faible')}
                style={{ padding: '12px', backgroundColor: '#f8d7da', borderRadius: '4px', borderLeft: '4px solid #dc3545', cursor: 'pointer' }}
              >
                <strong>Stock faible:</strong> {kpis.stockFaible.nombre} produit(s) en dessous du seuil minimum
                <span style={{ float: 'right', color: '#721c24' }}>Voir détail →</span>
              </div>
            )}
          </div>
        </div>
      )}

      <DrillDownModal
        isOpen={drillDown.open}
        onClose={closeDrillDown}
        title={drillDown.title}
        loading={drillDown.loading}
        data={drillDown.data}
        columns={config.columns}
        renderRow={config.renderRow}
      />
    </div>
  );
}

function KpiCard({ title, value, subtitle, color, icon, onClick, small }) {
  const handleKeyDown = (event) => {
    if (onClick && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      onClick();
    }
  };

  return (
    <div
      className={`dashboard-kpi-card${small ? ' is-small' : ''}${onClick ? ' is-clickable' : ''}`}
      style={{ '--kpi-accent': color, '--kpi-soft': `${color}14` }}
      onClick={onClick}
      onKeyDown={handleKeyDown}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      aria-label={onClick ? `${title}: ${value}. Cliquer pour voir le détail.` : undefined}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <span className="dashboard-kpi-title">{title}</span>
          <strong className="dashboard-kpi-value">{value}</strong>
          {subtitle && <span className="dashboard-kpi-subtitle">{subtitle}</span>}
        </div>
        <span className="dashboard-kpi-icon"><OrionIcon name={icon} size={16} /></span>
      </div>
      {onClick && !small && <span className="dashboard-kpi-subtitle">Cliquer pour voir le détail</span>}
    </div>
  );
}

export default DashboardView;
