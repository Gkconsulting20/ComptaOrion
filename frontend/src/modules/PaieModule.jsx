// Module Paie togolaise (Premium, Cap 12 déc. 2026) — chargé à la
// demande uniquement (chunk séparé). Interface alignée sur les autres
// modules le 16 déc. 2026 (Cap : « différent des autres modules ») :
// ReportPageHeader, onglets soulignés type Clients, Button, Table,
// Modal, cartes KPI du Dashboard, badges de statut type Dépenses.
import React, { useCallback, useEffect, useState } from 'react';
import api from '../api';
import { NumberInput } from '../components/NumberInput';
import { Button } from '../components/Button';
import { Modal } from '../components/Modal';
import { Table } from '../components/Table';
import ReportPageHeader from '../components/ReportPageHeader';
import { entrepriseHeaderHtml } from '../utils/printHeader';

const fmt = (value) => `${Math.round(Number(value) || 0).toLocaleString('fr-FR')} FCFA`;
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet',
  'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const STATUTS = { brouillon: 'En préparation', validee: 'Validée', payee: 'Payée', annulee: 'Annulée' };
const BADGE_COLORS = {
  brouillon: ['#fff3cd', '#856404'], validee: ['#d4edda', '#155724'],
  payee: ['#cce5ff', '#004085'], annulee: ['#f8d7da', '#721c24'],
  actif: ['#d4edda', '#155724'], inactif: ['#e2e3e5', '#383d41'],
};
const badge = (label, key) => {
  const [bg, color] = BADGE_COLORS[key] || BADGE_COLORS.inactif;
  return <span style={{ backgroundColor: bg, color, padding: '4px 10px',
    borderRadius: 12, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' }}>{label}</span>;
};
const dateFr = (value) => {
  const iso = String(value || '').slice(0, 10);
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : (iso || '—');
};
const inputStyle = { padding: '10px 12px', border: '1px solid #ced4da',
  borderRadius: 4, fontSize: 14, width: '100%', boxSizing: 'border-box' };

function printHtml(title, body) {
  const win = window.open('', '_blank');
  if (!win) { alert('Autorisez les fenêtres pop-up pour imprimer / enregistrer en PDF.'); return; }
  win.document.write(`<!doctype html><html lang="fr"><head><meta charset="utf-8">`
    + `<title>${esc(title)}</title><style>body{font-family:Arial,sans-serif;color:#111;margin:32px}`
    + `h1{font-size:20px}h2{font-size:15px;margin-top:24px}table{width:100%;border-collapse:collapse;margin:12px 0}`
    + `th,td{border:1px solid #bbb;padding:6px 8px;font-size:12px;text-align:left}`
    + `td.n,th.n{text-align:right}.tot{font-weight:bold;background:#f3f4f6}`
    + `.cols{display:flex;justify-content:space-between;gap:24px}.small{font-size:11px;color:#444}`
    + `@media print{button{display:none}}</style></head><body>${body}`
    + `<p class="small">Document généré par ComptaOrion — à vérifier avant transmission `
    + `(aucune télédéclaration n'est effectuée par le logiciel).</p>`
    + `<script>window.onload=()=>window.print()<\/script></body></html>`);
  win.document.close();
}

function downloadCsv(filename, rows) {
  const csv = rows.map((row) => row.map((cell) => {
    const value = String(cell ?? '');
    return /[";\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  }).join(';')).join('\n');
  const url = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  URL.revokeObjectURL(url);
}

const lineRows = (lines) => lines.map((l) => `<tr><td>${esc(l.label)}</td>`
  + `<td class="n">${l.base != null ? fmt(l.base) : ''}</td>`
  + `<td class="n">${l.rate != null ? `${l.rate} %` : ''}</td>`
  + `<td class="n">${fmt(l.amount)}</td></tr>`).join('');

function bulletinHtml(bulletin, periode, employeur) {
  const d = bulletin.detail || {};
  const e = d.employee || {};
  const gains = (d.lines || []).filter((l) => ['gain', 'avantage', 'remboursement'].includes(l.type));
  const retenues = (d.lines || []).filter((l) => ['cotisation_salariale', 'impot', 'retenue_net'].includes(l.type));
  const patronales = (d.lines || []).filter((l) => l.type === 'cotisation_patronale');
  return entrepriseHeaderHtml(employeur)
    + `<h1>Bulletin de paie — ${MOIS[periode.mois - 1]} ${periode.annee}</h1>`
    + `<div class="cols"><div><strong>${esc(employeur.raisonSociale || employeur.nom)}</strong><br>`
    + `${esc(employeur.adresse || '')} ${esc(employeur.ville || '')}<br>`
    + `NIF : ${esc(employeur.numeroTva || '—')} · RCCM : ${esc(employeur.registreCommerce || '—')}<br>`
    + `N° CNSS employeur : ${esc(employeur.numeroCnss || '—')}</div>`
    + `<div><strong>${esc(e.prenom)} ${esc(e.nom)}</strong><br>Matricule : ${esc(e.matricule || '—')}<br>`
    + `N° CNSS : ${esc(e.numeroCnss || '—')}<br>Emploi : ${esc(e.poste || '—')} · Catégorie : ${esc(e.categorie || '—')}<br>`
    + `Embauche : ${esc(e.dateEmbauche || '—')} · Contrat : ${esc(e.typeContrat || '—')}<br>`
    + `Personnes à charge : ${esc(e.personnesACharge ?? 0)}</div></div>`
    + `<h2>Gains</h2><table><tr><th>Rubrique</th><th class="n">Base</th><th class="n">Taux</th><th class="n">Montant</th></tr>`
    + `${lineRows(gains)}<tr class="tot"><td>Salaire brut</td><td></td><td></td><td class="n">${fmt(d.brut)}</td></tr></table>`
    + `<h2>Retenues salariales</h2><table><tr><th>Rubrique</th><th class="n">Base</th><th class="n">Taux</th><th class="n">Montant</th></tr>`
    + `${lineRows(retenues)}</table>`
    + `<h2>Charges patronales</h2><table><tr><th>Rubrique</th><th class="n">Base</th><th class="n">Taux</th><th class="n">Montant</th></tr>`
    + `${lineRows(patronales)}<tr class="tot"><td>Coût employeur</td><td></td><td></td><td class="n">${fmt(d.coutEmployeur)}</td></tr></table>`
    + `<table><tr class="tot"><td>Net à payer</td><td class="n">${fmt(d.netAPayer)}</td></tr>`
    + `<tr><td>Cumuls année — brut / net / IRPP</td><td class="n">${fmt(d.cumuls?.brut)} / ${fmt(d.cumuls?.net)} / ${fmt(d.cumuls?.irpp)}</td></tr>`
    + `<tr><td>Ancienneté</td><td class="n">${esc(d.seniority?.years ?? 0)} an(s) · prime ${esc(d.seniority?.rate ?? 0)} %</td></tr>`
    + `<tr><td>Congés — acquis / pris / solde</td><td class="n">${esc(d.cumuls?.congesAcquisJours ?? '')} / ${esc(d.cumuls?.congesPrisJours ?? '')} / ${esc(d.cumuls?.congesSoldeJours ?? '')} jours</td></tr></table>`;
}

const emptyEmployee = {
  matricule: '', nom: '', prenom: '', numeroCnss: '', poste: '', categorie: '',
  departement: '', typeContrat: 'CDI', dateEmbauche: '', salaireBase: '',
  indemnitesRegulieresTransport: '', indemnitesRegulieresLogement: '',
  indemnitesRegulieresAutres: '', avantagesNatureLogement: '',
  avantagesNatureVehicule: '', avantagesNatureAutres: '',
  personnesACharge: 0, modePaiement: 'virement', telephone: '', email: '',
  salaireMinimumCategorie: '', dateDepart: '', actif: true,
};

export function PaieModule() {
  const [tab, setTab] = useState('periodes');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [data, setData] = useState(null);
  const [detail, setDetail] = useState(null);
  const [employeeForm, setEmployeeForm] = useState(emptyEmployee);
  const [editingEmployee, setEditingEmployee] = useState(null);
  const [employeeModal, setEmployeeModal] = useState(false);
  const now = new Date();
  const [newPeriod, setNewPeriod] = useState({ annee: now.getFullYear(), mois: now.getMonth() + 1 });
  const [payment, setPayment] = useState({ datePaiement: now.toISOString().slice(0, 10), modePaiement: 'virement', compteBancaireId: '' });
  const [adjustmentDraft, setAdjustmentDraft] = useState({});
  const [paramsForm, setParamsForm] = useState(null);
  const [congeForm, setCongeForm] = useState({ employeId: '', dateDebut: '', dateFin: '', motif: '' });
  const [numeroCnss, setNumeroCnss] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const bootstrap = await api.get('/paie/bootstrap');
      setData(bootstrap);
      setParamsForm(bootstrap.parametres);
      setNumeroCnss(bootstrap.numeroCnss || '');
      setError('');
    } catch (err) {
      setError(err.message || 'Impossible de charger la paie.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Le bandeau de succès se referme tout seul (alignement 16 déc. 2026).
  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);

  const openPeriod = async (id) => {
    try {
      setDetail(await api.get(`/paie/periodes/${id}`));
      setError('');
    } catch (err) { setError(err.message); }
  };

  const act = async (fn, success) => {
    try {
      await fn();
      setNotice(success);
      setError('');
      await load();
      if (detail) await openPeriod(detail.periode.id);
      return true;
    } catch (err) { setError(err.message); return false; }
  };

  // Export CSV des écritures de paie (endpoint auditeur du backend).
  // Était appelé sans être défini avant le 16 déc. 2026 : clic = erreur.
  const downloadEcrituresCsv = async (annee, mois) => {
    try {
      const query = mois ? `?annee=${annee}&mois=${mois}` : `?annee=${annee}`;
      const response = await fetch(`/api/paie/ecritures.csv${query}`, { credentials: 'include' });
      if (!response.ok) throw new Error('Export des écritures de paie impossible.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `ecritures_paie_${annee}${mois ? `_${String(mois).padStart(2, '0')}` : ''}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) { setError(err.message); }
  };

  if (loading) return <div style={{ padding: 24 }}>Chargement du module Paie…</div>;
  if (!data) {
    const premium = /Premium/.test(error);
    return (
      <div>
        <ReportPageHeader title="Paie"
          description="CNSS · AMU · IRPP — forfait Premium" />
        <p>{error}</p>
        {premium && <p>Le module Paie (CNSS, AMU, IRPP, bulletins, livre de paie, états DRC/IRPP)
          est inclus dans le forfait <strong>Premium à 29 900 FCFA/mois</strong> et pendant
          l'essai gratuit de 30 jours. Passez en Premium depuis vos paramètres d'abonnement
          pour l'activer — vos données restent inchangées.</p>}
      </div>
    );
  }

  const periode = detail?.periode;
  const totaux = detail?.totaux || {};
  // Champ aligné sur FormField partagé (label 14px/500, input 10/12).
  const field = (label, value, onChange, type = 'text') => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5,
      fontSize: 14, fontWeight: 500, color: '#495057' }}>
      {label}
      {type === 'number' ? (
        <NumberInput value={value ?? ''} onChange={(e) => onChange(e.target.value)}
          style={inputStyle} />
      ) : (
        <input type={type} value={value ?? ''} onChange={(e) => onChange(e.target.value)}
          style={inputStyle} />
      )}
    </label>
  );
  const selectField = (label, value, onChange, options) => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5,
      fontSize: 14, fontWeight: 500, color: '#495057' }}>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>
        {options}
      </select>
    </label>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 12 };
  const thStyle = { padding: '12px 15px', textAlign: 'left', fontWeight: 600,
    fontSize: 13, color: '#495057', textTransform: 'uppercase' };
  const tdStyle = { padding: '12px 15px', fontSize: 14, color: '#495057' };

  const openNewEmployee = () => {
    setEditingEmployee(null);
    setEmployeeForm(emptyEmployee);
    setEmployeeModal(true);
  };
  const openEditEmployee = (e) => {
    setEditingEmployee(e.id);
    setEmployeeForm({ ...emptyEmployee, ...e, numeroCnss: e.numeroCnss || '',
      dateEmbauche: String(e.dateEmbauche || '').slice(0, 10),
      dateDepart: String(e.dateDepart || '').slice(0, 10),
      salaireMinimumCategorie: e.salaireMinimumCategorie || '' });
    setEmployeeModal(true);
  };

  const saveEmployee = async (event) => {
    event.preventDefault();
    const payload = { ...employeeForm };
    const ok = await act(async () => {
      if (editingEmployee) await api.put(`/paie/employes/${editingEmployee}`, payload);
      else await api.post('/paie/employes', payload);
    }, 'Employé enregistré.');
    if (ok) {
      setEmployeeModal(false);
      setEmployeeForm(emptyEmployee);
      setEditingEmployee(null);
    }
  };

  const exportLivreCsv = () => {
    const rows = [['Matricule', 'Employé', 'Brut', 'Base CNSS', 'CNSS salarié', 'AMU salarié',
      'IRPP', 'Net à payer', 'Charges patronales', 'Coût employeur']];
    for (const b of detail.bulletins) {
      const d = b.detail || {};
      rows.push([d.employee?.matricule || '', `${d.employee?.prenom || ''} ${d.employee?.nom || ''}`,
        d.brut, d.baseCnss, d.cnss?.employee, d.amu?.employee, d.irpp, d.netAPayer,
        d.employerCharges, d.coutEmployeur]);
    }
    rows.push(['TOTAL', '', totaux.brut, totaux.baseCnss, totaux.cnssSalarie, totaux.amuSalarie,
      totaux.irpp, totaux.netAPayer, totaux.chargesPatronales, totaux.coutEmployeur]);
    downloadCsv(`livre-paie-${periode.annee}-${String(periode.mois).padStart(2, '0')}.csv`, rows);
  };

  const etatHtml = (kind) => {
    const etat = detail.etats[kind];
    const rows = kind === 'drc'
      ? [['Base CNSS', etat.baseCnss], ['Base AMU', etat.baseAmu],
        ['CNSS salarié', etat.cnssSalarie], ['CNSS employeur', etat.cnssEmployeur],
        ['AMU salarié', etat.amuSalarie], ['AMU employeur', etat.amuEmployeur],
        ['Formation professionnelle', etat.formation]]
      : [['IRPP retenu', etat.irpp], ['Taxe sur les salaires', etat.taxeSalaires]];
    return entrepriseHeaderHtml(detail.employeur)
      + `<h1>${esc(etat.titre)} — ${MOIS[periode.mois - 1]} ${periode.annee}</h1>`
      + `<p><strong>${esc(detail.employeur.raisonSociale || detail.employeur.nom)}</strong> · `
      + `NIF : ${esc(detail.employeur.numeroTva || '—')} · N° CNSS : ${esc(detail.employeur.numeroCnss || '—')}<br>`
      + `Effectif : ${detail.bulletins.length} · Échéance : ${esc(etat.echeance)}`
      + `${kind === 'irpp' ? ` · Régularisation : ${esc(etat.regularisation)} · DAS : ${esc(etat.das)}` : ''}</p>`
      + `<table>${rows.map(([label, value]) => `<tr><td>${esc(label)}</td><td class="n">${fmt(value)}</td></tr>`).join('')}`
      + `<tr class="tot"><td>Total à reverser</td><td class="n">${fmt(etat.total)}</td></tr></table>`;
  };

  const tabs = [
    ['periodes', '📅 Périodes & Bulletins'],
    ['employes', `👥 Employés (${data.employes.length})`],
    ['conges', '🗓️ Congés'],
    ['parametres', '⚙️ Paramètres & Taux'],
  ];

  return (
    <div>
      <ReportPageHeader title="Paie"
        description="Paie togolaise — CNSS · AMU · IRPP, forfait Premium. Les employés sont les mêmes que dans le module Dépenses (notes de frais)."
        actions={(
          <Button onClick={openNewEmployee}>+ Nouvel Employé</Button>
        )} />
      {error && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: 12, borderRadius: 8, marginBottom: 12 }}>{error}</div>}
      {notice && <div role="status" style={{ background: '#ecfdf5', color: '#065f46', padding: 12, borderRadius: 8, marginBottom: 12 }}>{notice}</div>}

      {/* Onglets soulignés, modèle Clients/Fournisseurs */}
      <div style={{ borderBottom: '2px solid #e0e0e0', marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
          {tabs.map(([id, label]) => (
            <button key={id} type="button" onClick={() => setTab(id)}
              style={{
                padding: '12px 24px', border: 'none',
                backgroundColor: tab === id ? '#3498db' : 'transparent',
                color: tab === id ? 'white' : '#333',
                cursor: 'pointer', borderRadius: '8px 8px 0 0',
                fontWeight: tab === id ? 600 : 400, fontSize: 14,
                transition: 'all 0.2s',
              }}>{label}</button>
          ))}
        </div>
      </div>

      {tab === 'periodes' && (
        <div>
          <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
            onSubmit={(e) => { e.preventDefault(); act(async () => {
              const created = await api.post('/paie/periodes', newPeriod);
              await openPeriod(created.periode.id);
            }, 'Période créée et bulletins générés.'); }}>
            {field('Année', newPeriod.annee, (v) => setNewPeriod({ ...newPeriod, annee: Number(v) }), 'number')}
            {selectField('Mois', newPeriod.mois,
              (v) => setNewPeriod({ ...newPeriod, mois: Number(v) }),
              MOIS.map((label, i) => <option key={label} value={i + 1}>{label}</option>))}
            <Button type="submit" variant="success">Créer la Paie du Mois</Button>
          </form>

          <Table
            columns={[
              { key: 'periode', label: 'Période',
                render: (_v, p) => `${MOIS[p.mois - 1]} ${p.annee}` },
              { key: 'statut', label: 'Statut',
                render: (_v, p) => badge(STATUTS[p.statut] || p.statut, p.statut) },
              { key: 'bulletins', label: 'Bulletins',
                render: (_v, p) => p.totaux?.nombreBulletins ?? '—' },
              { key: 'brut', label: 'Brut', render: (_v, p) => fmt(p.totaux?.brut) },
              { key: 'net', label: 'Net à payer', render: (_v, p) => fmt(p.totaux?.netAPayer) },
              { key: 'cout', label: 'Coût employeur', render: (_v, p) => fmt(p.totaux?.coutEmployeur) },
            ]}
            data={data.periodes}
            customActions={(p) => (
              <Button size="small" variant="outline" onClick={() => openPeriod(p.id)}>Ouvrir</Button>
            )} />
          {data.periodes.length === 0 && (
            <p style={{ color: '#64748b', fontSize: 14 }}>
              Aucune période — ajoutez vos employés puis créez la paie du mois.</p>
          )}

          {periode && (
            <section style={{ marginTop: 24 }}>
              <h3>Livre de paie — {MOIS[periode.mois - 1]} {periode.annee}{' '}
                {badge(STATUTS[periode.statut], periode.statut)}</h3>
              {/* Totaux en cartes KPI, modèle Dashboard */}
              <div className="dashboard-kpi-grid">
                {[
                  ['Salaire brut', fmt(totaux.brut), `${totaux.nombreBulletins || 0} bulletin(s)`],
                  ['Net à payer', fmt(totaux.netAPayer), 'Versé au personnel'],
                  ['Charges patronales', fmt(totaux.chargesPatronales), `Coût employeur ${fmt(totaux.coutEmployeur)}`],
                  ['CNSS + AMU à reverser', fmt(totaux.aReverserCnssAmu),
                    `Échéance ${dateFr(detail.etats.drc.echeance)}`],
                  ['IRPP à reverser', fmt(totaux.aReverserIrpp),
                    `Échéance ${dateFr(detail.etats.irpp.echeance)}`],
                  ['Avances reprises', fmt(totaux.avances), 'Compte 422'],
                ].map(([title, value, subtitle]) => (
                  <div key={title} className="dashboard-kpi-card is-small">
                    <span className="dashboard-kpi-title">{title}</span>
                    <span className="dashboard-kpi-value">{value}</span>
                    <span className="dashboard-kpi-subtitle">{subtitle}</span>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
                {periode.statut === 'brouillon' && <>
                  <Button size="small" variant="outline"
                    onClick={() => act(() => api.post(`/paie/periodes/${periode.id}/generer`), 'Bulletins régénérés.')}>Régénérer</Button>
                  <Button size="small" variant="success"
                    onClick={() => window.confirm('Valider la paie ? La période sera verrouillée et l’écriture comptable (journal SA) passée.')
                      && act(() => api.post(`/paie/periodes/${periode.id}/valider`), 'Paie validée, écriture SA passée.')}>Valider + Écriture Comptable</Button>
                </>}
                <Button size="small" variant="outline" onClick={exportLivreCsv}>Livre de Paie CSV</Button>
                <Button size="small" variant="outline"
                  onClick={() => downloadEcrituresCsv(periode.annee, periode.mois)}>
                  Écritures de Paie CSV (Auditeur)</Button>
                <Button size="small" variant="outline"
                  onClick={() => downloadEcrituresCsv(periode.annee)}>
                  Écritures CSV — Année {periode.annee}</Button>
                <Button size="small" variant="outline" onClick={() => printHtml('Livre de paie',
                  entrepriseHeaderHtml(detail.employeur)
                  + `<h1>Livre de paie — ${MOIS[periode.mois - 1]} ${periode.annee}</h1><table>`
                  + '<tr><th>Employé</th><th class="n">Brut</th><th class="n">CNSS sal.</th><th class="n">AMU sal.</th>'
                  + '<th class="n">IRPP</th><th class="n">Net</th><th class="n">Coût employeur</th></tr>'
                  + detail.bulletins.map((b) => `<tr><td>${esc(b.detail?.employee?.prenom)} ${esc(b.detail?.employee?.nom)}</td>`
                    + `<td class="n">${fmt(b.detail?.brut)}</td><td class="n">${fmt(b.detail?.cnss?.employee)}</td>`
                    + `<td class="n">${fmt(b.detail?.amu?.employee)}</td><td class="n">${fmt(b.detail?.irpp)}</td>`
                    + `<td class="n">${fmt(b.detail?.netAPayer)}</td><td class="n">${fmt(b.detail?.coutEmployeur)}</td></tr>`).join('')
                  + `<tr class="tot"><td>Total</td><td class="n">${fmt(totaux.brut)}</td><td class="n">${fmt(totaux.cnssSalarie)}</td>`
                  + `<td class="n">${fmt(totaux.amuSalarie)}</td><td class="n">${fmt(totaux.irpp)}</td>`
                  + `<td class="n">${fmt(totaux.netAPayer)}</td><td class="n">${fmt(totaux.coutEmployeur)}</td></tr></table>`)}>
                  Livre de Paie PDF</Button>
                <Button size="small" variant="outline"
                  onClick={() => printHtml('DRC CNSS AMU', etatHtml('drc'))}>État DRC CNSS+AMU PDF</Button>
                <Button size="small" variant="outline"
                  onClick={() => downloadCsv(`drc-${periode.annee}-${periode.mois}.csv`,
                    [['État', 'DRC CNSS+AMU'], ['Période', `${periode.mois}/${periode.annee}`],
                     ['Échéance', detail.etats.drc.echeance], ['Base CNSS', detail.etats.drc.baseCnss],
                     ['Base AMU', detail.etats.drc.baseAmu], ['CNSS salarié', detail.etats.drc.cnssSalarie],
                     ['CNSS employeur', detail.etats.drc.cnssEmployeur], ['AMU salarié', detail.etats.drc.amuSalarie],
                     ['AMU employeur', detail.etats.drc.amuEmployeur], ['Total', detail.etats.drc.total]])}>
                  DRC CSV</Button>
                <Button size="small" variant="outline"
                  onClick={() => printHtml('Bordereau IRPP', etatHtml('irpp'))}>Bordereau IRPP PDF</Button>
                <Button size="small" variant="outline"
                  onClick={() => downloadCsv(`irpp-${periode.annee}-${periode.mois}.csv`,
                    [['État', 'Bordereau IRPP'], ['Période', `${periode.mois}/${periode.annee}`],
                     ['Échéance', detail.etats.irpp.echeance], ['IRPP', detail.etats.irpp.irpp],
                     ['Taxe salaires', detail.etats.irpp.taxeSalaires], ['Total', detail.etats.irpp.total]])}>
                  IRPP CSV</Button>
                {periode.statut !== 'annulee' && (
                  <Button size="small" variant="danger"
                    onClick={() => window.confirm('Annuler cette paie ? Une période validée/payée est contrepassée, jamais supprimée.')
                      && act(() => api.post(`/paie/periodes/${periode.id}/annuler`, {}), 'Paie annulée (contrepassation si validée).')}>
                    Annuler la Période</Button>
                )}
              </div>

              {periode.statut === 'validee' && (
                <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
                  onSubmit={(e) => { e.preventDefault(); act(() => api.post(`/paie/periodes/${periode.id}/payer`, {
                    ...payment, compteBancaireId: payment.compteBancaireId || null,
                  }), 'Salaires payés, écriture de trésorerie passée.'); }}>
                  {field('Date de paiement', payment.datePaiement,
                    (v) => setPayment({ ...payment, datePaiement: v }), 'date')}
                  {selectField('Mode', payment.modePaiement,
                    (v) => setPayment({ ...payment, modePaiement: v }),
                    [<option key="v" value="virement">Virement</option>,
                     <option key="e" value="especes">Espèces</option>,
                     <option key="m" value="mobile_money">Mobile money</option>,
                     <option key="c" value="cheque">Chèque</option>])}
                  {selectField('Compte de trésorerie', payment.compteBancaireId,
                    (v) => setPayment({ ...payment, compteBancaireId: v }),
                    [<option key="" value="">Banque/caisse par défaut (521/571)</option>,
                     ...data.comptesBancaires.map((c) => (
                       <option key={c.id} value={c.id}>{c.nomCompte} ({c.type})</option>))])}
                  <Button type="submit" variant="success">Payer les Salaires ({fmt(totaux.netAPayer)})</Button>
                </form>
              )}

              {/* Tableau bulletins sur-mesure (sous-ligne d'ajustements),
                  styles du composant Table + défilement horizontal mobile */}
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse',
                  backgroundColor: 'white', marginTop: 20 }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f8f9fa', borderBottom: '2px solid #dee2e6' }}>
                      {['Employé', 'Brut', 'CNSS sal.', 'AMU sal.', 'IRPP',
                        'Net à payer', 'Coût employeur'].map((label) => (
                        <th key={label} style={thStyle}>{label}</th>
                      ))}
                      <th style={{ ...thStyle, textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.bulletins.length === 0 && (
                      <tr><td colSpan={8} style={{ padding: 40, textAlign: 'center', color: '#999' }}>
                        Aucune donnée disponible</td></tr>
                    )}
                    {detail.bulletins.map((b) => {
                      const d = b.detail || {};
                      const draft = adjustmentDraft[b.id] || { type: 'prime', label: '', amount: '', hours: '', days: '', category: 'h41to48' };
                      const setDraft = (patch) => setAdjustmentDraft({ ...adjustmentDraft, [b.id]: { ...draft, ...patch } });
                      return (
                        <React.Fragment key={b.id}>
                          <tr style={{ borderBottom: '1px solid #dee2e6' }}>
                            <td style={tdStyle}>{d.employee?.prenom} {d.employee?.nom}<br />
                              <small>{d.employee?.matricule || ''} {d.employee?.poste || ''}</small></td>
                            <td style={tdStyle}>{fmt(d.brut)}</td>
                            <td style={tdStyle}>{fmt(d.cnss?.employee)}</td>
                            <td style={tdStyle}>{fmt(d.amu?.employee)}</td>
                            <td style={tdStyle}>{fmt(d.irpp)}</td>
                            <td style={tdStyle}><strong>{fmt(d.netAPayer)}</strong></td>
                            <td style={tdStyle}>{fmt(d.coutEmployeur)}</td>
                            <td style={{ ...tdStyle, textAlign: 'right' }}>
                              <Button size="small" variant="outline"
                                onClick={() => printHtml(`Bulletin ${d.employee?.nom}`, bulletinHtml(b, periode, detail.employeur))}>
                                Bulletin PDF</Button></td>
                          </tr>
                          {periode.statut === 'brouillon' && (
                            <tr><td colSpan={8} style={{ background: '#f8fafc', padding: '12px 15px' }}>
                              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
                                <span style={{ fontSize: 13 }}>Ajustements : {(b.ajustements || []).map((a) =>
                                  `${a.type}${a.amount ? ` ${a.amount}` : ''}${a.hours ? ` ${a.hours}h` : ''}${a.days ? ` ${a.days}j` : ''}`).join(' · ') || 'aucun'}</span>
                                <select value={draft.type} style={{ ...inputStyle, width: 'auto' }}
                                  onChange={(e) => setDraft({ type: e.target.value })}>
                                  <option value="prime">Prime</option><option value="heures_sup">Heures sup.</option>
                                  <option value="absence">Absence</option><option value="avance">Avance (reprise)</option>
                                  <option value="remboursement">Remboursement frais</option>
                                  <option value="remboursement_depense">Rembourser une note de frais validée</option>
                                  <option value="avantage">Avantage en nature</option>
                                  <option value="retenue_net">Autre retenue</option>
                                </select>
                                {draft.type === 'heures_sup' && <>
                                  <NumberInput placeholder="Heures" value={draft.hours}
                                    style={{ ...inputStyle, width: 90 }}
                                    onChange={(e) => setDraft({ hours: e.target.value })} />
                                  <select value={draft.category} style={{ ...inputStyle, width: 'auto' }}
                                    onChange={(e) => setDraft({ category: e.target.value })}>
                                    <option value="h41to48">41e-48e h</option><option value="over48">Au-delà 48 h</option>
                                    <option value="sundayHolidayDay">Dimanche/férié jour</option>
                                    <option value="nightWeekday">Nuit jour ouvrable</option>
                                    <option value="nightSundayHoliday">Nuit dimanche/férié</option>
                                  </select></>}
                                {draft.type === 'absence' && (
                                  <NumberInput placeholder="Jours" value={draft.days}
                                    style={{ ...inputStyle, width: 90 }}
                                    onChange={(e) => setDraft({ days: e.target.value })} />)}
                                {draft.type === 'remboursement_depense' && (
                                  <select value={draft.depenseId || ''} style={{ ...inputStyle, width: 'auto' }}
                                    onChange={(e) => setDraft({ depenseId: e.target.value })}>
                                    <option value="">Note de frais validée de cet employé…</option>
                                    {(data.depensesApprouvees || [])
                                      .filter((dep) => dep.beneficiaireEmployeId === b.employeId)
                                      .map((dep) => (
                                        <option key={dep.id} value={dep.id}>
                                          n° {dep.id} — {dep.description} — restant {fmt(
                                            Number(dep.montantApprouve || 0) - Number(dep.montantRembourse || 0))}
                                        </option>))}
                                  </select>)}
                                {draft.type !== 'heures_sup' && draft.type !== 'absence'
                                  && draft.type !== 'remboursement_depense' && (
                                  <NumberInput placeholder="Montant FCFA" value={draft.amount}
                                    style={{ ...inputStyle, width: 140 }}
                                    onChange={(e) => setDraft({ amount: e.target.value })} />)}
                                <input placeholder="Libellé" value={draft.label}
                                  style={{ ...inputStyle, width: 160 }}
                                  onChange={(e) => setDraft({ label: e.target.value })} />
                                <Button size="small" variant="success" onClick={() => act(
                                  () => api.put(`/paie/periodes/${periode.id}/bulletins/${b.id}/ajustements`, {
                                    ajustements: [...(b.ajustements || []), {
                                      type: draft.type, label: draft.label || undefined,
                                      amount: draft.amount ? Number(draft.amount) : undefined,
                                      hours: draft.hours ? Number(draft.hours) : undefined,
                                      days: draft.days ? Number(draft.days) : undefined,
                                      category: draft.category,
                                      depenseId: draft.depenseId ? Number(draft.depenseId) : undefined,
                                    }],
                                  }), 'Bulletin recalculé.')}>Ajouter + Recalculer</Button>
                                {(b.ajustements || []).length > 0 && (
                                  <Button size="small" variant="outline" onClick={() => act(
                                    () => api.put(`/paie/periodes/${periode.id}/bulletins/${b.id}/ajustements`,
                                      { ajustements: [] }), 'Ajustements effacés.')}>Tout Effacer</Button>)}
                              </div>
                            </td></tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {tab === 'employes' && (
        <div>
          <Table
            columns={[
              { key: 'employe', label: 'Employé', render: (_v, e) => `${e.prenom} ${e.nom}` },
              { key: 'matricule', label: 'Matricule', render: (_v, e) => e.matricule || '—' },
              { key: 'poste', label: 'Poste', render: (_v, e) => e.poste || '—' },
              { key: 'salaire', label: 'Salaire de base', render: (_v, e) => fmt(e.salaireBase) },
              { key: 'anciennete', label: 'Ancienneté',
                render: (_v, e) => `${e.ancienneteAnnees ?? 0} an(s) · ${e.primeAncienneteTaux ?? 0} %` },
              { key: 'conges', label: 'Solde congés',
                render: (_v, e) => `${e.conges?.solde ?? '—'} j (acquis ${e.conges?.acquis ?? '—'}, pris ${e.conges?.pris ?? '—'})` },
              { key: 'statut', label: 'Statut',
                render: (_v, e) => (e.dateDepart
                  ? badge(`Parti le ${dateFr(e.dateDepart)}`, 'inactif')
                  : badge(e.actif ? 'Actif' : 'Inactif', e.actif ? 'actif' : 'inactif')) },
            ]}
            data={data.employes}
            onEdit={openEditEmployee}
            customActions={(e) => (e.actif
              ? <Button size="small" variant="secondary" onClick={() =>
                  window.confirm(`Rendre ${e.prenom} ${e.nom} inactif ? Il sortira des prochaines paies et des nouvelles notes de frais, sans perdre son historique.`)
                  && act(() => api.put(`/paie/employes/${e.id}`, { ...e, numeroCnss: e.numeroCnss, actif: false }),
                    'Employé rendu inactif.')}>Rendre Inactif</Button>
              : <Button size="small" variant="success" onClick={() =>
                  act(() => api.put(`/paie/employes/${e.id}`, { ...e, numeroCnss: e.numeroCnss, actif: true, dateDepart: null }),
                    'Employé réactivé.')}>Réactiver</Button>)} />
        </div>
      )}

      {tab === 'conges' && (
        <section>
          <p style={{ fontSize: 14, color: '#475569' }}>Acquisition : 2,5 jours par mois de service
            (30 jours par an). Enregistrez les congés pris : l’allocation de congé du mois
            (1/12 de la rémunération de référence) est calculée automatiquement sur le bulletin.</p>
          <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
            onSubmit={(ev) => { ev.preventDefault(); act(async () => {
              await api.post('/paie/conges', congeForm);
              setCongeForm({ employeId: '', dateDebut: '', dateFin: '', motif: '' });
            }, 'Congé enregistré.'); }}>
            {selectField('Employé', congeForm.employeId,
              (v) => setCongeForm({ ...congeForm, employeId: v }),
              [<option key="" value="">Choisir…</option>,
               ...data.employes.filter((e) => e.actif).map((e) => (
                 <option key={e.id} value={e.id}>{e.prenom} {e.nom} (solde {e.conges?.solde ?? '—'} j)</option>))])}
            {field('Début du congé', congeForm.dateDebut, (v) => setCongeForm({ ...congeForm, dateDebut: v }), 'date')}
            {field('Fin du congé', congeForm.dateFin, (v) => setCongeForm({ ...congeForm, dateFin: v }), 'date')}
            {field('Motif (facultatif)', congeForm.motif, (v) => setCongeForm({ ...congeForm, motif: v }))}
            <Button type="submit" variant="success">Enregistrer le Congé</Button>
          </form>
          <Table
            columns={[
              { key: 'employe', label: 'Employé', render: (_v, c) => {
                const emp = data.employes.find((e) => e.id === c.employeId);
                return emp ? `${emp.prenom} ${emp.nom}` : `#${c.employeId}`;
              } },
              { key: 'du', label: 'Du', render: (_v, c) => dateFr(c.dateDebut) },
              { key: 'au', label: 'Au', render: (_v, c) => dateFr(c.dateFin) },
              { key: 'jours', label: 'Jours', render: (_v, c) => Number(c.jours) },
              { key: 'motif', label: 'Motif', render: (_v, c) => c.motif || '—' },
            ]}
            data={data.conges || []}
            onDelete={(c) => window.confirm('Supprimer ce congé ? Le solde et les bulletins en préparation seront recalculés.')
              && act(() => api.delete(`/paie/conges/${c.id}`), 'Congé supprimé.')} />
        </section>
      )}

      {tab === 'parametres' && paramsForm && (
        <div style={{ maxWidth: 860 }}>
          <p style={{ fontSize: 14 }}>Tous les taux sont modifiables par entreprise.
            Défauts officiels Togo : CNSS pension 12,5 %/4 %, prestations familiales 3 %,
            risques professionnels 2 % ; AMU 10 % (5 %/5 %) ; IRPP barème LF 2023,
            abattement 28 % ; SMIG 52 500 FCFA ; prime d’ancienneté CCIT art. 40
            (2 % après 2 ans, +1 % par an dès la 4e année, plafond 35 %) ;
            congés 2,5 jours par mois, allocation 1/12. Échéances le 15 du mois suivant.</p>
          <div style={grid}>
            {field('N° CNSS de l’employeur', numeroCnss, setNumeroCnss)}
            {field('SMIG (FCFA)', paramsForm.smig, (v) => setParamsForm({ ...paramsForm, smig: Number(v) }), 'number')}
            {field('CNSS pension employeur %', paramsForm.cnss.pensionEmployer, (v) => setParamsForm({ ...paramsForm, cnss: { ...paramsForm.cnss, pensionEmployer: Number(v) } }), 'number')}
            {field('CNSS pension salarié %', paramsForm.cnss.pensionEmployee, (v) => setParamsForm({ ...paramsForm, cnss: { ...paramsForm.cnss, pensionEmployee: Number(v) } }), 'number')}
            {field('CNSS prestations familiales %', paramsForm.cnss.family, (v) => setParamsForm({ ...paramsForm, cnss: { ...paramsForm.cnss, family: Number(v) } }), 'number')}
            {field('CNSS risques professionnels %', paramsForm.cnss.risk, (v) => setParamsForm({ ...paramsForm, cnss: { ...paramsForm.cnss, risk: Number(v) } }), 'number')}
            {field('AMU employeur %', paramsForm.amu.employer, (v) => setParamsForm({ ...paramsForm, amu: { ...paramsForm.amu, employer: Number(v), total: Number(v) + paramsForm.amu.employee } }), 'number')}
            {field('AMU salarié %', paramsForm.amu.employee, (v) => setParamsForm({ ...paramsForm, amu: { ...paramsForm.amu, employee: Number(v), total: paramsForm.amu.employer + Number(v) } }), 'number')}
            {field('IRPP abattement %', paramsForm.irpp.allowanceRate, (v) => setParamsForm({ ...paramsForm, irpp: { ...paramsForm.irpp, allowanceRate: Number(v) } }), 'number')}
            {field('IRPP charge de famille /mois', paramsForm.irpp.familyChargeMonthly, (v) => setParamsForm({ ...paramsForm, irpp: { ...paramsForm.irpp, familyChargeMonthly: Number(v) } }), 'number')}
            {field('Ancienneté : taux après 2 ans %', paramsForm.seniority.firstRate, (v) => setParamsForm({ ...paramsForm, seniority: { ...paramsForm.seniority, firstRate: Number(v) } }), 'number')}
            {field('Ancienneté : +%/an dès la 4e année', paramsForm.seniority.yearlyRate, (v) => setParamsForm({ ...paramsForm, seniority: { ...paramsForm.seniority, yearlyRate: Number(v) } }), 'number')}
            {field('Ancienneté : plafond %', paramsForm.seniority.cap, (v) => setParamsForm({ ...paramsForm, seniority: { ...paramsForm.seniority, cap: Number(v) } }), 'number')}
            {field('Congés acquis /mois (jours)', paramsForm.leave.daysPerMonth, (v) => setParamsForm({ ...paramsForm, leave: { ...paramsForm.leave, daysPerMonth: Number(v) } }), 'number')}
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, fontSize: 14 }}>
            <input type="checkbox" checked={paramsForm.seniority.enabled !== false}
              onChange={(e) => setParamsForm({ ...paramsForm, seniority: { ...paramsForm.seniority, enabled: e.target.checked } })} />
            Prime d’ancienneté automatique sur les bulletins
          </label>
          <div style={{ marginTop: 16 }}>
            <Button variant="success"
              onClick={() => act(() => api.put('/paie/parametres', { parametres: paramsForm, numeroCnss }),
                'Paramètres de paie enregistrés (appliqués aux prochaines générations).')}>
              Enregistrer les Paramètres</Button>
          </div>
        </div>
      )}

      {/* Formulaire employé en modale, comme Clients/Fournisseurs/Dépenses */}
      <Modal isOpen={employeeModal} onClose={() => setEmployeeModal(false)}
        title={editingEmployee ? 'Modifier l’Employé' : 'Nouvel Employé'} size="xlarge">
        <form onSubmit={saveEmployee}>
          <div style={grid}>
            {field('Nom *', employeeForm.nom, (v) => setEmployeeForm({ ...employeeForm, nom: v }))}
            {field('Prénom *', employeeForm.prenom, (v) => setEmployeeForm({ ...employeeForm, prenom: v }))}
            {field('Matricule', employeeForm.matricule, (v) => setEmployeeForm({ ...employeeForm, matricule: v }))}
            {field('N° CNSS', employeeForm.numeroCnss, (v) => setEmployeeForm({ ...employeeForm, numeroCnss: v }))}
            {field('Poste', employeeForm.poste, (v) => setEmployeeForm({ ...employeeForm, poste: v }))}
            {field('Catégorie', employeeForm.categorie, (v) => setEmployeeForm({ ...employeeForm, categorie: v }))}
            {field('Département', employeeForm.departement, (v) => setEmployeeForm({ ...employeeForm, departement: v }))}
            {field('Contrat (CDI, CDD…)', employeeForm.typeContrat, (v) => setEmployeeForm({ ...employeeForm, typeContrat: v }))}
            {field('Date d’embauche', employeeForm.dateEmbauche, (v) => setEmployeeForm({ ...employeeForm, dateEmbauche: v }), 'date')}
            {field('Date de départ (si parti)', employeeForm.dateDepart, (v) => setEmployeeForm({ ...employeeForm, dateDepart: v }), 'date')}
            {field('Salaire de base (FCFA)', employeeForm.salaireBase, (v) => setEmployeeForm({ ...employeeForm, salaireBase: v }), 'number')}
            {field('Salaire minimum de la catégorie (prime d’ancienneté)', employeeForm.salaireMinimumCategorie, (v) => setEmployeeForm({ ...employeeForm, salaireMinimumCategorie: v }), 'number')}
            {field('Indemnité transport', employeeForm.indemnitesRegulieresTransport, (v) => setEmployeeForm({ ...employeeForm, indemnitesRegulieresTransport: v }), 'number')}
            {field('Indemnité logement (espèces)', employeeForm.indemnitesRegulieresLogement, (v) => setEmployeeForm({ ...employeeForm, indemnitesRegulieresLogement: v }), 'number')}
            {field('Autres indemnités', employeeForm.indemnitesRegulieresAutres, (v) => setEmployeeForm({ ...employeeForm, indemnitesRegulieresAutres: v }), 'number')}
            {field('Avantage nature logement', employeeForm.avantagesNatureLogement, (v) => setEmployeeForm({ ...employeeForm, avantagesNatureLogement: v }), 'number')}
            {field('Avantage nature véhicule', employeeForm.avantagesNatureVehicule, (v) => setEmployeeForm({ ...employeeForm, avantagesNatureVehicule: v }), 'number')}
            {field('Avantages nature autres', employeeForm.avantagesNatureAutres, (v) => setEmployeeForm({ ...employeeForm, avantagesNatureAutres: v }), 'number')}
            {field('Personnes à charge (IRPP)', employeeForm.personnesACharge, (v) => setEmployeeForm({ ...employeeForm, personnesACharge: Number(v) }), 'number')}
            {field('Téléphone', employeeForm.telephone, (v) => setEmployeeForm({ ...employeeForm, telephone: v }))}
            {field('E-mail', employeeForm.email, (v) => setEmployeeForm({ ...employeeForm, email: v }))}
          </div>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, fontSize: 14 }}>
            <input type="checkbox" checked={employeeForm.actif}
              onChange={(e) => setEmployeeForm({ ...employeeForm, actif: e.target.checked })} />
            Employé actif (inclus dans la paie mensuelle)
          </label>
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <Button type="submit" variant="success">
              {editingEmployee ? 'Mettre à Jour l’Employé' : '+ Créer l’Employé'}</Button>
            <Button variant="secondary" onClick={() => setEmployeeModal(false)}>Annuler</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
