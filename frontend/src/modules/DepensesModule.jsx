import React, { useState, useEffect } from 'react';
import { Modal } from '../components/Modal';
import { Table } from '../components/Table';
import { Button } from '../components/Button';
import { FormField } from '../components/FormField';
import { DetailsModal } from '../components/DetailsModal';
import PeriodFilter, { getPeriodeDates } from '../components/PeriodFilter';
import ReportPageHeader from '../components/ReportPageHeader';
import api from '../api';

export function DepensesModule() {
  const [depenses, setDepenses] = useState([]);
  const [categories, setCategories] = useState([]);
  const [comptesCharges, setComptesCharges] = useState([]);
  const [projetsAssociatifs, setProjetsAssociatifs] = useState([]);
  const [employes, setEmployes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [showCategoryModal, setShowCategoryModal] = useState(false);
  const [showApprovalModal, setShowApprovalModal] = useState(false);
  const [showRemboursementModal, setShowRemboursementModal] = useState(false);
  const [showDepenseDetails, setShowDepenseDetails] = useState(false);
  const [editingDepense, setEditingDepense] = useState(null);
  const [selectedDepense, setSelectedDepense] = useState(null);
  const [raisonApprobation, setRaisonApprobation] = useState('');
  const [remboursementFormData, setRemboursementFormData] = useState({
    montantRembourse: '',
    dateRemboursement: new Date().toISOString().split('T')[0],
    methodePaiement: 'especes',
  });
  
  // getPeriodeDates renvoie { dateDebut, dateFin } en chaînes ISO —
  // l'ancien accès .debut/.fin (undefined) plantait le module entier
  // dès l'ouverture (barrière d'erreur, web et application installée).
  const fiscalDates = getPeriodeDates('fiscal_courant');
  const [dateDebut, setDateDebut] = useState(fiscalDates.dateDebut);
  const [dateFin, setDateFin] = useState(fiscalDates.dateFin);
  const [formData, setFormData] = useState({
    categorieId: '',
    projetId: '',
    beneficiaireEmployeId: '',
    montant: 0,
    dateDepense: new Date().toISOString().split('T')[0],
    description: '',
    récurrente: false,
  });
  const [categoryFormData, setCategoryFormData] = useState({
    nom: '',
    description: '',
    limiteApproval: 0,
    compteComptableId: '',
  });

  useEffect(() => {
    loadData();
  }, []);

  const loadData = async () => {
    try {
      const params = `?dateDebut=${dateDebut}&dateFin=${dateFin}`;
      const [depensesRes, categoriesRes, projectsRes, accountsRes, employesRes] = await Promise.all([
        api.get(`/depenses/list${params}`),
        api.get('/depenses/categories'),
        api.get('/depenses/projects-options'),
        api.get('/comptabilite/comptes'),
        api.get('/depenses/employes').catch(() => []),
      ]);
      setEmployes(employesRes || []);
      setDepenses(depensesRes || []);
      setCategories(categoriesRes || []);
      setProjetsAssociatifs(projectsRes || []);
      // Compte de catégorie défini par l'entreprise : aucun code bloqué
      // (classe 6 en SYSCOHADA par défaut, ou tout compte actif du plan).
      setComptesCharges((accountsRes || []).filter((account) => account.actif));
    } catch (error) {
      console.error('Erreur:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    try {
      if (editingDepense) {
        await api.put(`/depenses/${editingDepense.id}`, { ...formData, userId: 1, ipAddress: '127.0.0.1' });
      } else {
        await api.post('/depenses/create', { ...formData, userId: 1, ipAddress: '127.0.0.1' });
      }
      setShowModal(false);
      setEditingDepense(null);
      resetForm();
      loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const handleCategorySubmit = async (e) => {
    e.preventDefault();
    try {
      await api.post('/depenses/categories', categoryFormData);
      setShowCategoryModal(false);
      setCategoryFormData({ nom: '', description: '', limiteApproval: 0, compteComptableId: '' });
      loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const handleCategoryAccountSave = async (e, category) => {
    e.preventDefault();
    const compteComptableId = new FormData(e.currentTarget).get('compteComptableId');
    try {
      await api.put(`/depenses/categories/${category.id}`, { compteComptableId });
      await loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const handleEdit = (depense) => {
    setEditingDepense(depense);
    setFormData({
      categorieId: depense.categorieId || '',
      projetId: depense.projetId || '',
      montant: depense.montant || 0,
      dateDepense: depense.dateDepense ? String(depense.dateDepense).split('T')[0] : new Date().toISOString().split('T')[0],
      description: depense.description || '',
      récurrente: depense.récurrente || false,
    });
    setShowModal(true);
  };

  const handleDelete = async (depense) => {
    if (!confirm(`Supprimer la dépense ?`)) return;
    try {
      await api.delete(`/depenses/${depense.id}`);
      loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const handleApproval = async (etape, statut) => {
    try {
      await api.post(`/depenses/approve/${selectedDepense.id}/${etape}`, {
        statut,
        raison: raisonApprobation,
      });
      setShowApprovalModal(false);
      setSelectedDepense(null);
      setRaisonApprobation('');
      loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const openRemboursementModal = () => {
    setRemboursementFormData({
      montantRembourse: selectedDepense.montantApprouve || selectedDepense.montant || '',
      dateRemboursement: new Date().toISOString().split('T')[0],
      methodePaiement: 'especes',
    });
    setShowRemboursementModal(true);
  };

  const handleRembourser = async (e) => {
    e.preventDefault();
    try {
      await api.post('/depenses/remboursement', {
        depenseId: selectedDepense.id,
        montantRembourse: Number(remboursementFormData.montantRembourse),
        dateRemboursement: remboursementFormData.dateRemboursement,
        methodePaiement: remboursementFormData.methodePaiement,
      });
      setShowRemboursementModal(false);
      setShowApprovalModal(false);
      setSelectedDepense(null);
      loadData();
    } catch (error) {
      alert('Erreur: ' + error.message);
    }
  };

  const resetForm = () => {
    setFormData({
      categorieId: '',
      projetId: '',
      beneficiaireEmployeId: '',
      montant: 0,
      dateDepense: new Date().toISOString().split('T')[0],
      description: '',
      récurrente: false,
    });
  };

  const columns = [
    { key: 'id', label: 'ID' },
    { key: 'description', label: 'Description' },
    { key: 'employeNom', label: 'Employé', render: (val) => val || '—' },
    { key: 'montant', label: 'Montant', render: (val) => `${val} XOF` },
    { key: 'dateDepense', label: 'Date', render: (val) => val?.split('T')[0] || '-' },
    { 
      key: 'statut', 
      label: 'Statut',
      render: (val) => {
        const colors = {
          en_attente: '#f39c12',
          'approuvée': '#27ae60',
          'rejetée': '#e74c3c',
          'remboursée': '#3498db',
          'partiellement_remboursée': '#8e44ad'
        };
        return <span style={{ 
          padding: '4px 8px', 
          borderRadius: '4px', 
          backgroundColor: colors[val] || '#999',
          color: 'white',
          fontSize: '11px',
          fontWeight: '600'
        }}>{val?.replace('_', ' ')}</span>;
      }
    },
  ];

  if (loading) return <p>Chargement...</p>;

  return (
    <div>
      <ReportPageHeader
        title="Dépenses"
        description="Suivi des dépenses sur la période sélectionnée"
        actions={<>
          <Button variant="outline" onClick={() => setShowCategoryModal(true)}>
            Gérer Catégories
          </Button>
          <Button onClick={() => { resetForm(); setEditingDepense(null); setShowModal(true); }}>
            + Nouvelle Dépense
          </Button>
        </>}
      >
        <PeriodFilter
          dateDebut={dateDebut}
          dateFin={dateFin}
          onDateDebutChange={setDateDebut}
          onDateFinChange={setDateFin}
          onApply={loadData}
          loading={loading}
          showFiscalPeriods={true}
          compactSelector={true}
          ariaLabel="Période des dépenses"
        />
      </ReportPageHeader>

      <Table 
        columns={columns} 
        data={depenses}
        onRowClick={(depense) => { setSelectedDepense(depense); setShowDepenseDetails(true); }}
        onEdit={handleEdit}
        onDelete={handleDelete}
        actions={true}
      />

      <Modal
        isOpen={showModal}
        onClose={() => { setShowModal(false); setEditingDepense(null); resetForm(); }}
        title={editingDepense ? 'Modifier Dépense' : 'Nouvelle Dépense'}
        size="large"
      >
        <form onSubmit={handleSubmit}>
          <FormField
            label="Catégorie"
            name="categorieId"
            type="select"
            value={formData.categorieId}
            onChange={(e) => setFormData({ ...formData, categorieId: e.target.value })}
            options={categories.map(cat => ({ value: cat.id, label: cat.nom }))}
            required
          />
          <FormField
            label="Projet associatif (facultatif)"
            name="projetId"
            type="select"
            value={formData.projetId || ''}
            onChange={(e) => setFormData({ ...formData, projetId: e.target.value })}
            options={[{ value: '', label: 'Aucun projet' }, ...projetsAssociatifs.map(project => ({
              value: project.id,
              label: `${project.code} — ${project.nom}`,
            }))]}
          />
          <FormField
            label="Employé bénéficiaire (annuaire commun Paie/Dépenses)"
            name="beneficiaireEmployeId"
            type="select"
            value={formData.beneficiaireEmployeId || ''}
            onChange={(e) => setFormData({ ...formData, beneficiaireEmployeId: e.target.value })}
            options={[{ value: '', label: 'Moi-même / non précisé' },
              ...employes.filter((e) => e.actif !== false).map((e) => ({
                value: e.id, label: `${e.prenom} ${e.nom}${e.poste ? ` — ${e.poste}` : ''}`,
              }))]}
          />
          <FormField
            label="Montant (XOF)"
            name="montant"
            type="number"
            value={formData.montant}
            onChange={(e) => setFormData({ ...formData, montant: parseFloat(e.target.value) })}
            required
          />
          <FormField
            label="Date Dépense"
            name="dateDepense"
            type="date"
            value={formData.dateDepense}
            onChange={(e) => setFormData({ ...formData, dateDepense: e.target.value })}
            required
          />
          <FormField
            label="Description"
            name="description"
            type="textarea"
            value={formData.description}
            onChange={(e) => setFormData({ ...formData, description: e.target.value })}
            required
          />
          <div style={{ marginTop: '20px', display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => { setShowModal(false); setEditingDepense(null); resetForm(); }}>
              Annuler
            </Button>
            <Button type="submit" variant="success">
              {editingDepense ? 'Mettre à jour' : 'Créer Dépense'}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={showCategoryModal}
        onClose={() => setShowCategoryModal(false)}
        title="Catégories de dépenses"
        size="medium"
      >
        <form onSubmit={handleCategorySubmit}>
          <FormField
            label="Nom"
            value={categoryFormData.nom}
            onChange={(e) => setCategoryFormData({ ...categoryFormData, nom: e.target.value })}
            required
          />
          <FormField
            label="Description"
            type="textarea"
            value={categoryFormData.description}
            onChange={(e) => setCategoryFormData({ ...categoryFormData, description: e.target.value })}
          />
          <FormField
            label="Limite d'Approbation (XOF)"
            type="number"
            value={categoryFormData.limiteApproval}
            onChange={(e) => setCategoryFormData({ ...categoryFormData, limiteApproval: parseFloat(e.target.value) })}
          />
          <FormField
            label="Compte de charge"
            type="select"
            value={categoryFormData.compteComptableId}
            onChange={(e) => setCategoryFormData({ ...categoryFormData, compteComptableId: e.target.value })}
            options={[
              { value: '', label: 'Choisir un compte de charge' },
              ...comptesCharges.map((account) => ({
                value: String(account.id),
                label: `${account.numero} — ${account.nom}`,
              })),
            ]}
            required
          />
          <div style={{ marginTop: '20px', display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
            <Button type="button" variant="secondary" onClick={() => setShowCategoryModal(false)}>
              Annuler
            </Button>
            <Button type="submit" variant="success">
              Créer Catégorie
            </Button>
          </div>
        </form>
        <section style={{ marginTop: '24px', borderTop: '1px solid #e5e7eb', paddingTop: '18px' }}>
          <h3 style={{ margin: '0 0 12px' }}>Comptes des catégories existantes</h3>
          {categories.map((category) => (
            <form
              key={category.id}
              onSubmit={(e) => handleCategoryAccountSave(e, category)}
              style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr auto', gap: '10px', alignItems: 'end', marginBottom: '12px' }}
            >
              <strong>{category.nom}</strong>
              <label style={{ display: 'grid', gap: '5px', fontSize: '13px' }}>
                Compte de charge
                <select
                  name="compteComptableId"
                  defaultValue={category.compteComptableId || ''}
                  required
                  style={{ minHeight: '38px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '6px 8px', background: '#fff' }}
                >
                  <option value="">Choisir un compte</option>
                  {comptesCharges.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.numero} — {account.nom}
                    </option>
                  ))}
                </select>
              </label>
              <Button type="submit" variant="secondary">Enregistrer</Button>
            </form>
          ))}
        </section>
      </Modal>

      <Modal
        isOpen={showApprovalModal}
        onClose={() => { setShowApprovalModal(false); setSelectedDepense(null); }}
        title="Workflow d'Approbation (3 Niveaux)"
        size="medium"
      >
        {selectedDepense && (
          <div>
            <p><strong>Description:</strong> {selectedDepense.description}</p>
            <p><strong>Montant:</strong> {selectedDepense.montant} XOF</p>
            <p><strong>Statut:</strong> {selectedDepense.statut}</p>
            
            <div style={{ marginTop: '20px', padding: '15px', backgroundColor: '#f8f9fa', borderRadius: '8px' }}>
              <h4>Étapes du Workflow</h4>
              <div style={{ marginTop: '15px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                  <div style={{ 
                    width: '30px', 
                    height: '30px', 
                    borderRadius: '50%', 
                    backgroundColor: '#3498db', 
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 'bold'
                  }}>1</div>
                  <span>Approbation Manager</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '10px' }}>
                  <div style={{ 
                    width: '30px', 
                    height: '30px', 
                    borderRadius: '50%', 
                    backgroundColor: '#95a5a6', 
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 'bold'
                  }}>2</div>
                  <span>Approbation Comptable</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div style={{ 
                    width: '30px', 
                    height: '30px', 
                    borderRadius: '50%', 
                    backgroundColor: '#95a5a6', 
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 'bold'
                  }}>3</div>
                  <span>Remboursement</span>
                </div>
              </div>
            </div>
            
            <div style={{ marginTop: '20px' }}>
              <h4>Actions</h4>
              <FormField
                label="Raison (facultatif)"
                type="textarea"
                value={raisonApprobation}
                onChange={(e) => setRaisonApprobation(e.target.value)}
              />
              <div style={{ display: 'flex', gap: '10px', marginTop: '10px', flexWrap: 'wrap' }}>
                <Button variant="success" onClick={() => handleApproval('manager', 'approuvee')}>
                  ✓ Approuver (Manager)
                </Button>
                <Button variant="success" onClick={() => handleApproval('comptable', 'approuvee')}>
                  ✓ Approuver (Comptable)
                </Button>
                <Button variant="danger" onClick={() => handleApproval('manager', 'rejetee')}>
                  × Rejeter
                </Button>
                {selectedDepense.statut === 'approuvée' && (
                  <Button variant="primary" onClick={openRemboursementModal}>
                    💰 Marquer comme Remboursé
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={showRemboursementModal}
        onClose={() => setShowRemboursementModal(false)}
        title="Rembourser la dépense"
        size="medium"
      >
        {selectedDepense && (
          <form onSubmit={handleRembourser}>
            <p><strong>Description:</strong> {selectedDepense.description}</p>
            <p><strong>Montant approuvé:</strong> {selectedDepense.montantApprouve || selectedDepense.montant} XOF</p>
            <FormField
              label="Montant remboursé (XOF)"
              name="montantRembourse"
              type="number"
              value={remboursementFormData.montantRembourse}
              onChange={(e) => setRemboursementFormData({ ...remboursementFormData, montantRembourse: e.target.value })}
              required
            />
            <FormField
              label="Date de remboursement"
              name="dateRemboursement"
              type="date"
              value={remboursementFormData.dateRemboursement}
              onChange={(e) => setRemboursementFormData({ ...remboursementFormData, dateRemboursement: e.target.value })}
              required
            />
            <FormField
              label="Mode de paiement"
              name="methodePaiement"
              type="select"
              value={remboursementFormData.methodePaiement}
              onChange={(e) => setRemboursementFormData({ ...remboursementFormData, methodePaiement: e.target.value })}
              options={[
                { value: 'especes', label: 'Espèces (caisse)' },
                { value: 'virement', label: 'Virement (banque)' },
              ]}
              required
            />
            <div style={{ marginTop: '20px', display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
              <Button type="button" variant="secondary" onClick={() => setShowRemboursementModal(false)}>
                Annuler
              </Button>
              <Button type="submit" variant="success">
                Enregistrer le remboursement
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* MODAL DE DÉTAILS DÉPENSE */}
      {selectedDepense && (
        <DetailsModal
          isOpen={showDepenseDetails}
          onClose={() => { setShowDepenseDetails(false); setSelectedDepense(null); }}
          title={`Détails Dépense #${selectedDepense.id}`}
          sections={[
            {
              title: 'Informations Générales',
              fields: [
                { label: 'ID', value: selectedDepense.id },
                { label: 'Description', value: selectedDepense.description || '-' },
                { label: 'Montant', value: `${Number(selectedDepense.montant || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} XOF` },
                { label: 'Date', value: selectedDepense.dateDepense?.split('T')[0] || '-' },
                { label: 'Statut', value: selectedDepense.statut?.replace('_', ' ') }
              ]
            },
            {
              title: 'Détails',
              fields: [
                { label: 'Catégorie', value: (() => {
                  const cat = categories.find(c => c.id === selectedDepense.categorieId);
                  return cat ? cat.nom : 'Non catégorisé';
                })() },
                { label: 'Récurrente', value: selectedDepense.récurrente ? 'Oui' : 'Non' }
              ]
            }
          ]}
          actions={[
            {
              label: '✏️ Modifier',
              variant: 'info',
              onClick: () => {
                setShowDepenseDetails(false);
                handleEdit(selectedDepense);
              }
            },
            {
              label: '✓ Approuver',
              variant: 'success',
              onClick: () => {
                setShowDepenseDetails(false);
                setShowApprovalModal(true);
              },
              disabled: selectedDepense.statut === 'remboursée'
            }
          ]}
        />
      )}
    </div>
  );
}
