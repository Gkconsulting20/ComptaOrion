// Module Paie togolaise (Premium, Cap 12 déc. 2026) — chargé à la
// demande uniquement (chunk séparé, aucun import statique lourd :
// bulletins/états en HTML imprimable + window.print(), exports CSV).
import React, { useCallback, useEffect, useState } from 'react';
import api from '../api';
import { NumberInput } from '../components/NumberInput';

const fmt = (value) => `${Math.round(Number(value) || 0).toLocaleString('fr-FR')} FCFA`;
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet',
  'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const STATUTS = { brouillon: 'Brouillon', validee: 'Validée', payee: 'Payée', annulee: 'Annulée' };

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
  return `<h1>Bulletin de paie — ${MOIS[periode.mois - 1]} ${periode.annee}</h1>`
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
    } catch (err) { setError(err.message); }
  };

  if (loading) return <div style={{ padding: 24 }}>Chargement du module Paie…</div>;
  if (!data) {
    const premium = /Premium/.test(error);
    return (
      <div style={{ padding: 24, maxWidth: 640 }}>
        <h2>Paie togolaise {premium ? '(Premium)' : ''}</h2>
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
  const field = (label, value, onChange, type = 'text') => (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
      {label}
      {type === 'number' ? (
        <NumberInput value={value ?? ''} onChange={(e) => onChange(e.target.value)}
          style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }} />
      ) : (
        <input type={type} value={value ?? ''} onChange={(e) => onChange(e.target.value)}
          style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }} />
      )}
    </label>
  );
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: 12 };

  const saveEmployee = async (event) => {
    event.preventDefault();
    const payload = { ...employeeForm };
    await act(async () => {
      if (editingEmployee) await api.put(`/paie/employes/${editingEmployee}`, payload);
      else await api.post('/paie/employes', payload);
      setEmployeeForm(emptyEmployee); setEditingEmployee(null);
    }, 'Employé enregistré.');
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
    return `<h1>${esc(etat.titre)} — ${MOIS[periode.mois - 1]} ${periode.annee}</h1>`
      + `<p><strong>${esc(detail.employeur.raisonSociale || detail.employeur.nom)}</strong> · `
      + `NIF : ${esc(detail.employeur.numeroTva || '—')} · N° CNSS : ${esc(detail.employeur.numeroCnss || '—')}<br>`
      + `Effectif : ${detail.bulletins.length} · Échéance : ${esc(etat.echeance)}`
      + `${kind === 'irpp' ? ` · Régularisation : ${esc(etat.regularisation)} · DAS : ${esc(etat.das)}` : ''}</p>`
      + `<table>${rows.map(([label, value]) => `<tr><td>${esc(label)}</td><td class="n">${fmt(value)}</td></tr>`).join('')}`
      + `<tr class="tot"><td>Total à reverser</td><td class="n">${fmt(etat.total)}</td></tr></table>`;
  };

  return (
    <div style={{ padding: 20 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <h2 style={{ marginTop: 0 }}>Paie togolaise <span style={{ fontSize: 13, color: '#64748b' }}>
          CNSS · AMU · IRPP — forfait Premium</span></h2>
        <button type="button" className="btn-primary" onClick={() => {
          setTab('employes'); setEditingEmployee(null); setEmployeeForm(emptyEmployee);
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }}>＋ Nouvel employé</button>
      </div>
      <p style={{ fontSize: 13, color: '#475569' }}>Les employés sont les mêmes que dans le module
        Dépenses (notes de frais) : un employé créé ici y est utilisable, et inversement.</p>
      {error && <div role="alert" style={{ background: '#fef2f2', color: '#991b1b', padding: 12, borderRadius: 8, marginBottom: 12 }}>{error}</div>}
      {notice && <div role="status" style={{ background: '#ecfdf5', color: '#065f46', padding: 12, borderRadius: 8, marginBottom: 12 }}>{notice}</div>}
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        {[['periodes', 'Périodes & bulletins'], ['employes', `Employés (${data.employes.length})`],
          ['parametres', 'Paramètres & taux']].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setTab(id)}
            className={tab === id ? 'btn-primary' : 'btn-secondary'}>{label}</button>
        ))}
      </div>

      {tab === 'periodes' && (
        <div>
          <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
            onSubmit={(e) => { e.preventDefault(); act(async () => {
              const created = await api.post('/paie/periodes', newPeriod);
              await openPeriod(created.periode.id);
            }, 'Période créée et bulletins générés.'); }}>
            {field('Année', newPeriod.annee, (v) => setNewPeriod({ ...newPeriod, annee: Number(v) }), 'number')}
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Mois
              <select value={newPeriod.mois} onChange={(e) => setNewPeriod({ ...newPeriod, mois: Number(e.target.value) })}
                style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }}>
                {MOIS.map((label, i) => <option key={label} value={i + 1}>{label}</option>)}
              </select></label>
            <button type="submit" className="btn-primary">Créer la paie du mois</button>
          </form>

          <table className="data-table" style={{ width: '100%' }}>
            <thead><tr><th>Période</th><th>Statut</th><th>Bulletins</th><th>Brut</th><th>Net à payer</th><th>Coût employeur</th><th /></tr></thead>
            <tbody>
              {data.periodes.map((p) => (
                <tr key={p.id}>
                  <td>{MOIS[p.mois - 1]} {p.annee}</td><td>{STATUTS[p.statut] || p.statut}</td>
                  <td>{p.totaux?.nombreBulletins ?? '—'}</td><td>{fmt(p.totaux?.brut)}</td>
                  <td>{fmt(p.totaux?.netAPayer)}</td><td>{fmt(p.totaux?.coutEmployeur)}</td>
                  <td><button type="button" className="btn-small" onClick={() => openPeriod(p.id)}>Ouvrir</button></td>
                </tr>
              ))}
              {data.periodes.length === 0 && <tr><td colSpan={7}>Aucune période — ajoutez vos employés puis créez la paie du mois.</td></tr>}
            </tbody>
          </table>

          {periode && (
            <section style={{ marginTop: 24 }}>
              <h3>Livre de paie — {MOIS[periode.mois - 1]} {periode.annee} ({STATUTS[periode.statut]})</h3>
              <p style={{ fontSize: 14 }}>
                Brut {fmt(totaux.brut)} · Net {fmt(totaux.netAPayer)} · Charges patronales {fmt(totaux.chargesPatronales)}
                {' '}· CNSS+AMU à reverser {fmt(totaux.aReverserCnssAmu)} (échéance {detail.etats.drc.echeance})
                {' '}· IRPP {fmt(totaux.aReverserIrpp)} (échéance {detail.etats.irpp.echeance})
              </p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
                {periode.statut === 'brouillon' && <>
                  <button type="button" className="btn-secondary"
                    onClick={() => act(() => api.post(`/paie/periodes/${periode.id}/generer`), 'Bulletins régénérés.')}>Régénérer</button>
                  <button type="button" className="btn-primary"
                    onClick={() => window.confirm('Valider la paie ? La période sera verrouillée et l’écriture comptable (journal SA) passée.')
                      && act(() => api.post(`/paie/periodes/${periode.id}/valider`), 'Paie validée, écriture SA passée.')}>Valider + écriture comptable</button>
                </>}
                <button type="button" className="btn-secondary" onClick={exportLivreCsv}>Livre de paie CSV</button>
                <button type="button" className="btn-secondary"
                  onClick={() => downloadEcrituresCsv(periode.annee, periode.mois)}>
                  Écritures de paie CSV (auditeur)</button>
                <button type="button" className="btn-secondary"
                  onClick={() => downloadEcrituresCsv(periode.annee)}>
                  Écritures de paie CSV — année {periode.annee}</button>
                <button type="button" className="btn-secondary" onClick={() => printHtml('Livre de paie',
                  `<h1>Livre de paie — ${MOIS[periode.mois - 1]} ${periode.annee}</h1><table>`
                  + '<tr><th>Employé</th><th class="n">Brut</th><th class="n">CNSS sal.</th><th class="n">AMU sal.</th>'
                  + '<th class="n">IRPP</th><th class="n">Net</th><th class="n">Coût employeur</th></tr>'
                  + detail.bulletins.map((b) => `<tr><td>${esc(b.detail?.employee?.prenom)} ${esc(b.detail?.employee?.nom)}</td>`
                    + `<td class="n">${fmt(b.detail?.brut)}</td><td class="n">${fmt(b.detail?.cnss?.employee)}</td>`
                    + `<td class="n">${fmt(b.detail?.amu?.employee)}</td><td class="n">${fmt(b.detail?.irpp)}</td>`
                    + `<td class="n">${fmt(b.detail?.netAPayer)}</td><td class="n">${fmt(b.detail?.coutEmployeur)}</td></tr>`).join('')
                  + `<tr class="tot"><td>Total</td><td class="n">${fmt(totaux.brut)}</td><td class="n">${fmt(totaux.cnssSalarie)}</td>`
                  + `<td class="n">${fmt(totaux.amuSalarie)}</td><td class="n">${fmt(totaux.irpp)}</td>`
                  + `<td class="n">${fmt(totaux.netAPayer)}</td><td class="n">${fmt(totaux.coutEmployeur)}</td></tr></table>`)}>
                  Livre de paie PDF</button>
                <button type="button" className="btn-secondary"
                  onClick={() => printHtml('DRC CNSS AMU', etatHtml('drc'))}>État DRC CNSS+AMU PDF</button>
                <button type="button" className="btn-secondary"
                  onClick={() => downloadCsv(`drc-${periode.annee}-${periode.mois}.csv`,
                    [['État', 'DRC CNSS+AMU'], ['Période', `${periode.mois}/${periode.annee}`],
                     ['Échéance', detail.etats.drc.echeance], ['Base CNSS', detail.etats.drc.baseCnss],
                     ['Base AMU', detail.etats.drc.baseAmu], ['CNSS salarié', detail.etats.drc.cnssSalarie],
                     ['CNSS employeur', detail.etats.drc.cnssEmployeur], ['AMU salarié', detail.etats.drc.amuSalarie],
                     ['AMU employeur', detail.etats.drc.amuEmployeur], ['Total', detail.etats.drc.total]])}>
                  DRC CSV</button>
                <button type="button" className="btn-secondary"
                  onClick={() => printHtml('Bordereau IRPP', etatHtml('irpp'))}>Bordereau IRPP PDF</button>
                <button type="button" className="btn-secondary"
                  onClick={() => downloadCsv(`irpp-${periode.annee}-${periode.mois}.csv`,
                    [['État', 'Bordereau IRPP'], ['Période', `${periode.mois}/${periode.annee}`],
                     ['Échéance', detail.etats.irpp.echeance], ['IRPP', detail.etats.irpp.irpp],
                     ['Taxe salaires', detail.etats.irpp.taxeSalaires], ['Total', detail.etats.irpp.total]])}>
                  IRPP CSV</button>
                {periode.statut !== 'annulee' && (
                  <button type="button" className="btn-secondary"
                    onClick={() => window.confirm('Annuler cette paie ? Une période validée/payée est contrepassée, jamais supprimée.')
                      && act(() => api.post(`/paie/periodes/${periode.id}/annuler`, {}), 'Paie annulée (contrepassation si validée).')}>
                    Annuler la période</button>
                )}
              </div>

              {periode.statut === 'validee' && (
                <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
                  onSubmit={(e) => { e.preventDefault(); act(() => api.post(`/paie/periodes/${periode.id}/payer`, {
                    ...payment, compteBancaireId: payment.compteBancaireId || null,
                  }), 'Salaires payés, écriture de trésorerie passée.'); }}>
                  {field('Date de paiement', payment.datePaiement,
                    (v) => setPayment({ ...payment, datePaiement: v }), 'date')}
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Mode
                    <select value={payment.modePaiement}
                      onChange={(e) => setPayment({ ...payment, modePaiement: e.target.value })}
                      style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }}>
                      <option value="virement">Virement</option><option value="especes">Espèces</option>
                      <option value="mobile_money">Mobile money</option><option value="cheque">Chèque</option>
                    </select></label>
                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Compte de trésorerie
                    <select value={payment.compteBancaireId}
                      onChange={(e) => setPayment({ ...payment, compteBancaireId: e.target.value })}
                      style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }}>
                      <option value="">Banque/caisse par défaut (521/571)</option>
                      {data.comptesBancaires.map((c) => (
                        <option key={c.id} value={c.id}>{c.nomCompte} ({c.type})</option>))}
                    </select></label>
                  <button type="submit" className="btn-primary">Payer les salaires ({fmt(totaux.netAPayer)})</button>
                </form>
              )}

              <table className="data-table" style={{ width: '100%' }}>
                <thead><tr><th>Employé</th><th>Brut</th><th>CNSS sal.</th><th>AMU sal.</th>
                  <th>IRPP</th><th>Net à payer</th><th>Coût employeur</th><th /></tr></thead>
                <tbody>
                  {detail.bulletins.map((b) => {
                    const d = b.detail || {};
                    const draft = adjustmentDraft[b.id] || { type: 'prime', label: '', amount: '', hours: '', days: '', category: 'h41to48' };
                    const setDraft = (patch) => setAdjustmentDraft({ ...adjustmentDraft, [b.id]: { ...draft, ...patch } });
                    return (
                      <React.Fragment key={b.id}>
                        <tr>
                          <td>{d.employee?.prenom} {d.employee?.nom}<br />
                            <small>{d.employee?.matricule || ''} {d.employee?.poste || ''}</small></td>
                          <td>{fmt(d.brut)}</td><td>{fmt(d.cnss?.employee)}</td><td>{fmt(d.amu?.employee)}</td>
                          <td>{fmt(d.irpp)}</td><td><strong>{fmt(d.netAPayer)}</strong></td><td>{fmt(d.coutEmployeur)}</td>
                          <td><button type="button" className="btn-small"
                            onClick={() => printHtml(`Bulletin ${d.employee?.nom}`, bulletinHtml(b, periode, detail.employeur))}>
                            Bulletin PDF</button></td>
                        </tr>
                        {periode.statut === 'brouillon' && (
                          <tr><td colSpan={8} style={{ background: '#f8fafc' }}>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
                              <span style={{ fontSize: 13 }}>Ajustements : {(b.ajustements || []).map((a) =>
                                `${a.type}${a.amount ? ` ${a.amount}` : ''}${a.hours ? ` ${a.hours}h` : ''}${a.days ? ` ${a.days}j` : ''}`).join(' · ') || 'aucun'}</span>
                              <select value={draft.type} onChange={(e) => setDraft({ type: e.target.value })}>
                                <option value="prime">Prime</option><option value="heures_sup">Heures sup.</option>
                                <option value="absence">Absence</option><option value="avance">Avance (reprise)</option>
                                <option value="remboursement">Remboursement frais</option>
                                <option value="remboursement_depense">Rembourser une note de frais validée</option>
                                <option value="avantage">Avantage en nature</option>
                                <option value="retenue_net">Autre retenue</option>
                              </select>
                              {draft.type === 'heures_sup' && <>
                                <NumberInput placeholder="Heures" value={draft.hours} style={{ width: 80 }}
                                  onChange={(e) => setDraft({ hours: e.target.value })} />
                                <select value={draft.category} onChange={(e) => setDraft({ category: e.target.value })}>
                                  <option value="h41to48">41e-48e h</option><option value="over48">Au-delà 48 h</option>
                                  <option value="sundayHolidayDay">Dimanche/férié jour</option>
                                  <option value="nightWeekday">Nuit jour ouvrable</option>
                                  <option value="nightSundayHoliday">Nuit dimanche/férié</option>
                                </select></>}
                              {draft.type === 'absence' && (
                                <NumberInput placeholder="Jours" value={draft.days} style={{ width: 80 }}
                                  onChange={(e) => setDraft({ days: e.target.value })} />)}
                              {draft.type === 'remboursement_depense' && (
                                <select value={draft.depenseId || ''}
                                  onChange={(e) => setDraft({ depenseId: e.target.value })}>
                                  <option value="">Note de frais validée de cet employé…</option>
                                  {(data.depensesApprouvees || [])
                                    .filter((dep) => dep.beneficiaireEmployeId === b.employeId)
                                    .map((dep) => (
                                      <option key={dep.id} value={dep.id}>
                                        n° {dep.id} — {dep.description} — restant {fmt(
                                          Number(dep.montantApprouve || 0) - Number(dep.montantRembourse || 0))} FCFA
                                      </option>))}
                                </select>)}
                              {draft.type !== 'heures_sup' && draft.type !== 'absence'
                                && draft.type !== 'remboursement_depense' && (
                                <NumberInput placeholder="Montant FCFA" value={draft.amount} style={{ width: 130 }}
                                  onChange={(e) => setDraft({ amount: e.target.value })} />)}
                              <input placeholder="Libellé" value={draft.label} style={{ width: 150 }}
                                onChange={(e) => setDraft({ label: e.target.value })} />
                              <button type="button" className="btn-small" onClick={() => act(
                                () => api.put(`/paie/periodes/${periode.id}/bulletins/${b.id}/ajustements`, {
                                  ajustements: [...(b.ajustements || []), {
                                    type: draft.type, label: draft.label || undefined,
                                    amount: draft.amount ? Number(draft.amount) : undefined,
                                    hours: draft.hours ? Number(draft.hours) : undefined,
                                    days: draft.days ? Number(draft.days) : undefined,
                                    category: draft.category,
                                    depenseId: draft.depenseId ? Number(draft.depenseId) : undefined,
                                  }],
                                }), 'Bulletin recalculé.')}>Ajouter + recalculer</button>
                              {(b.ajustements || []).length > 0 && (
                                <button type="button" className="btn-small" onClick={() => act(
                                  () => api.put(`/paie/periodes/${periode.id}/bulletins/${b.id}/ajustements`,
                                    { ajustements: [] }), 'Ajustements effacés.')}>Tout effacer</button>)}
                            </div>
                          </td></tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </section>
          )}
        </div>
      )}

      {tab === 'employes' && (
        <div>
          <h3>{editingEmployee ? 'Modifier l’employé' : 'Créer un nouvel employé'}</h3>
          <form onSubmit={saveEmployee} style={{ marginBottom: 20 }}>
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
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, fontSize: 14 }}>
              <input type="checkbox" checked={employeeForm.actif}
                onChange={(e) => setEmployeeForm({ ...employeeForm, actif: e.target.checked })} />
              Employé actif (inclus dans la paie mensuelle)
            </label>
            <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
              <button type="submit" className="btn-primary">
                {editingEmployee ? 'Mettre à jour l’employé' : '＋ Créer l’employé'}</button>
              {editingEmployee && <button type="button" className="btn-secondary"
                onClick={() => { setEditingEmployee(null); setEmployeeForm(emptyEmployee); }}>Annuler</button>}
            </div>
          </form>
          <table className="data-table" style={{ width: '100%' }}>
            <thead><tr><th>Employé</th><th>Matricule</th><th>Poste</th><th>Salaire de base</th>
              <th>Ancienneté</th><th>Prime ancienneté</th><th>Solde congés</th><th>Statut</th><th>Actions</th></tr></thead>
            <tbody>
              {data.employes.map((e) => (
                <tr key={e.id}>
                  <td>{e.prenom} {e.nom}</td><td>{e.matricule || '—'}</td><td>{e.poste || '—'}</td>
                  <td>{fmt(e.salaireBase)}</td>
                  <td>{e.ancienneteAnnees ?? 0} an(s)</td>
                  <td>{e.primeAncienneteTaux ?? 0} %</td>
                  <td>{e.conges?.solde ?? '—'} j (acquis {e.conges?.acquis ?? '—'}, pris {e.conges?.pris ?? '—'})</td>
                  <td>{e.dateDepart ? `Parti le ${e.dateDepart}` : (e.actif ? 'Actif' : 'Inactif')}</td>
                  <td style={{ display: 'flex', gap: 6 }}>
                    <button type="button" className="btn-small" onClick={() => {
                      setEditingEmployee(e.id);
                      setEmployeeForm({ ...emptyEmployee, ...e, numeroCnss: e.numeroCnss || '',
                        dateEmbauche: e.dateEmbauche || '', dateDepart: e.dateDepart || '',
                        salaireMinimumCategorie: e.salaireMinimumCategorie || '' });
                    }}>Modifier</button>
                    {e.actif
                      ? <button type="button" className="btn-small"
                          onClick={() => window.confirm(`Rendre ${e.prenom} ${e.nom} inactif ? Il sortira des prochaines paies et des nouvelles notes de frais, sans perdre son historique.`)
                            && act(() => api.put(`/paie/employes/${e.id}`, { ...e, numeroCnss: e.numeroCnss, actif: false }),
                              'Employé rendu inactif.')}>Rendre inactif</button>
                      : <button type="button" className="btn-small"
                          onClick={() => act(() => api.put(`/paie/employes/${e.id}`, { ...e, numeroCnss: e.numeroCnss, actif: true, dateDepart: null }),
                            'Employé réactivé.')}>Réactiver</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'employes' && (
        <section style={{ marginTop: 28 }}>
          <h3>Congés des employés</h3>
          <p style={{ fontSize: 13, color: '#475569' }}>Acquisition : 2,5 jours par mois de service
            (30 jours par an). Enregistrez les congés pris : l’allocation de congé du mois
            (1/12 de la rémunération de référence) est calculée automatiquement sur le bulletin.</p>
          <form style={{ ...grid, alignItems: 'end', marginBottom: 16 }}
            onSubmit={(ev) => { ev.preventDefault(); act(async () => {
              await api.post('/paie/conges', congeForm);
              setCongeForm({ employeId: '', dateDebut: '', dateFin: '', motif: '' });
            }, 'Congé enregistré.'); }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>Employé
              <select required value={congeForm.employeId}
                onChange={(e) => setCongeForm({ ...congeForm, employeId: e.target.value })}
                style={{ padding: '7px 9px', border: '1px solid #cbd5e1', borderRadius: 6 }}>
                <option value="">Choisir…</option>
                {data.employes.filter((e) => e.actif).map((e) => (
                  <option key={e.id} value={e.id}>{e.prenom} {e.nom} (solde {e.conges?.solde ?? '—'} j)</option>))}
              </select></label>
            {field('Début du congé', congeForm.dateDebut, (v) => setCongeForm({ ...congeForm, dateDebut: v }), 'date')}
            {field('Fin du congé', congeForm.dateFin, (v) => setCongeForm({ ...congeForm, dateFin: v }), 'date')}
            {field('Motif (facultatif)', congeForm.motif, (v) => setCongeForm({ ...congeForm, motif: v }))}
            <button type="submit" className="btn-primary">Enregistrer le congé</button>
          </form>
          <table className="data-table" style={{ width: '100%' }}>
            <thead><tr><th>Employé</th><th>Du</th><th>Au</th><th>Jours</th><th>Motif</th><th /></tr></thead>
            <tbody>
              {(data.conges || []).map((c) => {
                const emp = data.employes.find((e) => e.id === c.employeId);
                return (
                  <tr key={c.id}>
                    <td>{emp ? `${emp.prenom} ${emp.nom}` : `#${c.employeId}`}</td>
                    <td>{String(c.dateDebut).slice(0, 10)}</td><td>{String(c.dateFin).slice(0, 10)}</td>
                    <td>{Number(c.jours)}</td><td>{c.motif || '—'}</td>
                    <td><button type="button" className="btn-small"
                      onClick={() => window.confirm('Supprimer ce congé ? Le solde et les bulletins en brouillon seront recalculés.')
                        && act(() => api.delete(`/paie/conges/${c.id}`), 'Congé supprimé.')}>Supprimer</button></td>
                  </tr>
                );
              })}
              {(data.conges || []).length === 0 && <tr><td colSpan={6}>Aucun congé enregistré.</td></tr>}
            </tbody>
          </table>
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
          <button type="button" className="btn-primary" style={{ marginTop: 12 }}
            onClick={() => act(() => api.put('/paie/parametres', { parametres: paramsForm, numeroCnss }),
              'Paramètres de paie enregistrés (appliqués aux prochaines générations).')}>
            Enregistrer les paramètres</button>
        </div>
      )}
    </div>
  );
}
