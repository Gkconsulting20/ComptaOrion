import React, { useState, useEffect } from 'react';
import guideUrl from '../../../docs/Guide-demarrage-ComptaOrion.html?url';
import { NumberInput } from '../components/NumberInput';
import { resolveTauxTvaInscription } from '../utils/tauxTva';
import { PAYS_OHADA, AUTRES_PAYS, PAYS_DEFAUT, exempleTelephone } from '../utils/pays';
import { VerificationEmail } from './VerificationEmail';

export function Inscription() {
  const [plans, setPlans] = useState([]);
  const [loading, setLoading] = useState(true);
  const [commercialInfo, setCommercialInfo] = useState(null);
  // Code court dicible au téléphone (18 déc. 2026) : saisi par le prospect
  // recommandé par un commercial, en plus du lien de parrainage. Un code
  // invalide bloque l'inscription avec un message clair.
  const [codeCommercial, setCodeCommercial] = useState('');
  const [codeError, setCodeError] = useState('');
  const [formData, setFormData] = useState({
    nomEntreprise: '',
    nomAdministrateur: '',
    email: '',
    telephone: '',
    pays: PAYS_DEFAUT,
    planId: '',
    motDePasse: '',
    confirmationMotDePasse: '',
    commercialId: null,
    exerciceComptable: new Date().getFullYear()
  });
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [registeredEmail, setRegisteredEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Taux de TVA de l'entreprise : 18 % (Togo, défaut), 0 % (exonéré) ou
  // taux personnalisé 0–100. Il sera appliqué aux factures, devis et achats.
  // Pays libre quand « Autre pays… » est choisi (jamais bloqué).
  const [paysLibre, setPaysLibre] = useState('');
  // Logo optionnel (16 déc. 2026) : data URL PNG/JPEG ≤ 2 Mo, jamais
  // bloquant — un fichier refusé est simplement ignoré, le logo reste
  // modifiable ensuite dans Paramètres.
  const [logoDataUrl, setLogoDataUrl] = useState('');
  const [logoAvertissement, setLogoAvertissement] = useState('');
  const [choixTva, setChoixTva] = useState('18');
  const [tauxTvaPersonnalise, setTauxTvaPersonnalise] = useState('');

  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const refId = urlParams.get('ref');
    if (refId) {
      fetch(`/api/public/commercial/${refId}`)
        .then(async res => {
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Lien de parrainage indisponible');
          return data;
        })
        .then(data => {
          if (data.nom) {
            setFormData(prev => ({ ...prev, commercialId: parseInt(refId) }));
            setCommercialInfo(data);
          }
        })
        .catch((err) => {
          // Lien invalide ou commercial désactivé : message clair, et
          // l'inscription reste possible sans parrainage.
          setFormData(prev => ({ ...prev, commercialId: null }));
          setError(err.message);
        });
    }
    const codeParam = urlParams.get('code');
    if (codeParam) {
      setCodeCommercial(codeParam.toUpperCase());
    }
  }, []);

  const verifierCodeCommercial = async (code) => {
    const normalized = code.trim().toUpperCase().replace(/[\s-]+/g, '');
    if (!normalized) {
      setCodeError('');
      return true;
    }
    try {
      const res = await fetch(`/api/public/commercial/code/${encodeURIComponent(normalized)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Code commercial invalide.');
      setCodeError('');
      setCommercialInfo(data);
      return true;
    } catch (err) {
      setCodeError(err.message);
      return false;
    }
  };


  useEffect(() => {
    fetch('/api/public/plans')
      .then(res => {
        if (!res.ok) throw new Error('Erreur lors du chargement des forfaits');
        return res.json();
      })
      .then(data => {
        if (!Array.isArray(data)) throw new Error('Réponse des forfaits invalide');
        // L'inscription publique ne vend que l'essai gratuit (30 jours) :
        // /api/public/plans liste aussi Base et Premium à titre informatif,
        // mais POST /inscription refuse tout plan payant (prix = 0 exigé).
        const trialPlans = data.filter(plan => Number(plan.prix) === 0);
        setPlans(trialPlans);
        if (trialPlans.length > 0) {
          setFormData(prev => ({ ...prev, planId: trialPlans[0].id }));
        }
      })
      .catch(err => {
        console.error('Erreur chargement plans:', err);
        setError('Impossible de charger les plans tarifaires');
      })
      .finally(() => setLoading(false));
  }, []);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({
      ...prev,
      [name]: name === 'planId' ? Number(value) : value,
    }));
  };

  const handleLogoChange = (e) => {
    const file = e.target.files?.[0];
    setLogoAvertissement('');
    if (!file) { setLogoDataUrl(''); return; }
    if (!['image/png', 'image/jpeg'].includes(file.type)) {
      setLogoDataUrl('');
      setLogoAvertissement('Logo ignoré : choisissez une image PNG ou JPEG. Vous pourrez l’ajouter plus tard dans les paramètres.');
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setLogoDataUrl('');
      setLogoAvertissement('Logo ignoré : image supérieure à 2 Mo. Vous pourrez l’ajouter plus tard dans les paramètres.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setLogoDataUrl(String(reader.result || ''));
    reader.onerror = () => {
      setLogoDataUrl('');
      setLogoAvertissement('Logo illisible, il a été ignoré. Vous pourrez l’ajouter plus tard dans les paramètres.');
    };
    reader.readAsDataURL(file);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    if (!selectedPlan) {
      setError('Aucun forfait actif n’est disponible pour le moment.');
      return;
    }
    if (formData.motDePasse.length < 8) {
      setError('Le mot de passe doit contenir au moins 8 caractères.');
      return;
    }
    if (formData.motDePasse !== formData.confirmationMotDePasse) {
      setError('Les mots de passe ne correspondent pas.');
      return;
    }
    const tauxTva = resolveTauxTvaInscription(choixTva, tauxTvaPersonnalise);
    if (tauxTva === null) {
      setError('Choisissez un taux de TVA personnalisé entre 0 et 100 %.');
      return;
    }
    if (codeCommercial.trim() && !(await verifierCodeCommercial(codeCommercial))) {
      setError('Code commercial invalide. Vérifiez le code dicté par votre commercial, ou laissez le champ vide.');
      return;
    }
    setSubmitting(true);

    try {
      const response = await fetch('/api/public/inscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...formData,
          ...(codeCommercial.trim() ? { codeCommercial: codeCommercial.trim().toUpperCase() } : {}),
          pays: formData.pays === '__autre__' ? (paysLibre.trim() || PAYS_DEFAUT) : formData.pays,
          tauxTva,
          ...(logoDataUrl ? { logoDataUrl } : {}),
        })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Erreur lors de l\'inscription');
      }

      setRegisteredEmail(data.email || formData.email);
      setSuccess(data.message || 'Votre espace est créé. Vérifiez votre adresse e-mail pour activer votre compte.');
    } catch (err) {
      console.error('Erreur inscription:', err);
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const selectedPlan = plans.find(p => p.id === parseInt(formData.planId));

  if (loading) {
    return (
      <div style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: '#f5f5f5'
      }}>
        <div style={{ textAlign: 'center' }}>
          <p style={{ fontSize: '18px', color: '#666' }}>Chargement...</p>
        </div>
      </div>
    );
  }

  if (success) {
    return (
      <main style={{
        minHeight: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: '24px',
        backgroundColor: '#f5f5f5',
      }}>
        <section style={{
          width: '100%',
          maxWidth: '520px',
          padding: '36px',
          borderRadius: '12px',
          backgroundColor: 'white',
          boxShadow: '0 4px 16px rgba(0,0,0,0.08)',
          textAlign: 'center',
        }}>
          <h1 style={{ color: '#256b48', marginTop: 0 }}>Vérifiez votre adresse e-mail</h1>
          <p aria-live="polite" style={{ color: '#4b5563', lineHeight: 1.6 }}>{success}</p>
          <div style={{ textAlign: 'left', marginTop: '20px' }}>
            <VerificationEmail email={registeredEmail} />
          </div>
          <a href="/" style={{
            display: 'inline-block',
            marginTop: '20px',
            padding: '12px 20px',
            borderRadius: '8px',
            backgroundColor: '#3157a4',
            color: 'white',
            fontWeight: 700,
            textDecoration: 'none',
          }}>
            Se connecter
          </a>
           <p style={{ margin: '18px 0 0', color: '#64748b', fontSize: '14px' }}>
             Besoin d’aide pour commencer ?
           </p>
           <a
             href={guideUrl}
             target="_blank"
             rel="noreferrer"
             style={{ color: '#3157a4', fontWeight: 700, textDecoration: 'underline' }}
           >
             Ouvrir le guide de test
           </a>
        </section>
      </main>
    );
  }

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: '#f5f5f5',
      padding: '20px'
    }}>
      <div style={{
        maxWidth: '900px',
        margin: '0 auto',
        backgroundColor: 'white',
        borderRadius: '12px',
        boxShadow: '0 4px 6px rgba(0,0,0,0.1)',
        overflow: 'hidden'
      }}>
        {/* Header */}
        <div style={{
          background: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
          padding: '40px 30px',
          color: 'white',
          textAlign: 'center'
        }}>
          <h1 style={{ margin: '0 0 10px 0', fontSize: '32px', fontWeight: 'bold' }}>
            💼 ComptaOrion
          </h1>
          <p style={{ margin: 0, fontSize: '18px', opacity: 0.95 }}>
            L'ERP professionnel pour l'Afrique
          </p>
          {commercialInfo && (
            <div style={{
              marginTop: '15px',
              padding: '10px 20px',
              backgroundColor: 'rgba(255,255,255,0.2)',
              borderRadius: '20px',
              display: 'inline-block'
            }}>
              Recommandé par <strong>{commercialInfo.nom} {commercialInfo.prenom}</strong>
            </div>
          )}
        </div>

        {/* Corps */}
        <div style={{ padding: '40px 30px' }}>
          <h2 style={{ marginTop: 0, marginBottom: '10px', fontSize: '24px', color: '#333' }}>
            Essayez ComptaOrion gratuitement
          </h2>
          <p style={{ color: '#666', marginBottom: '30px' }}>
            Créez l’espace de votre entreprise en quelques minutes. Aucun paiement ni carte bancaire n’est demandé.
          </p>
          <p style={{ margin: '-16px 0 24px', fontSize: '14px' }}>
            <a
              href={guideUrl}
              target="_blank"
              rel="noreferrer"
              style={{ color: '#3157a4', fontWeight: 700 }}
            >
              Consulter le guide de test et de prise en main
            </a>
          </p>

          {error && (
            <div style={{
              backgroundColor: '#fee',
              border: '1px solid #fcc',
              borderRadius: '6px',
              padding: '12px 15px',
              marginBottom: '20px',
              color: '#c33'
            }}>
              ⚠️ {error}
            </div>
          )}

          {success && (
            <div role="status" aria-live="polite" style={{
              backgroundColor: '#e8f5e9',
              border: '1px solid #81c784',
              borderRadius: '6px',
              padding: '12px 15px',
              marginBottom: '20px',
              color: '#256b48',
            }}>
              {success}
            </div>
          )}

          <form onSubmit={handleSubmit}>
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
              gap: '20px',
              marginBottom: '20px',
            }}>
              <div>
                <label style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Nom de l'Entreprise *
                </label>
                <input
                  type="text"
                  name="nomEntreprise"
                  value={formData.nomEntreprise}
                  onChange={handleChange}
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box'
                  }}
                  placeholder="Ex: Entreprise SARL"
                />
              </div>

              <div>
                <label htmlFor="trial-email" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Email *
                </label>
                <input
                  id="trial-email"
                  type="email"
                  name="email"
                  value={formData.email}
                  onChange={handleChange}
                  autoComplete="email"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box'
                  }}
                  placeholder="contact@entreprise.com"
                />
              </div>
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label htmlFor="trial-admin-name" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                Nom complet de l’administrateur *
              </label>
              <input
                id="trial-admin-name"
                type="text"
                name="nomAdministrateur"
                value={formData.nomAdministrateur}
                onChange={handleChange}
                minLength={2}
                maxLength={120}
                autoComplete="name"
                required
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: '1px solid #ddd',
                  borderRadius: '6px',
                  fontSize: '15px',
                  boxSizing: 'border-box',
                }}
                placeholder="Ex. Afi Mensah"
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label htmlFor="trial-code-commercial" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                Code commercial (si un commercial vous a recommandé ComptaOrion)
              </label>
              <input
                id="trial-code-commercial"
                type="text"
                value={codeCommercial}
                onChange={(e) => { setCodeCommercial(e.target.value.toUpperCase()); setCodeError(''); }}
                onBlur={() => verifierCodeCommercial(codeCommercial)}
                autoComplete="off"
                maxLength={12}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: `1px solid ${codeError ? '#e57373' : '#ddd'}`,
                  borderRadius: '6px',
                  fontSize: '15px',
                  boxSizing: 'border-box',
                  textTransform: 'uppercase',
                  letterSpacing: '2px',
                }}
                placeholder="Ex. K7M-2PX (laissez vide sinon)"
              />
              {codeError && (
                <p role="alert" style={{ margin: '6px 0 0', color: '#c33', fontSize: '14px' }}>{codeError}</p>
              )}
            </div>

            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
              gap: '20px',
              marginBottom: '20px',
            }}>
              <div>
                <label style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Téléphone
                </label>
                <input
                  type="tel"
                  name="telephone"
                  value={formData.telephone}
                  onChange={handleChange}
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box'
                  }}
                  placeholder={exempleTelephone(formData.pays)}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Pays *
                </label>
                <select
                  name="pays"
                  value={formData.pays}
                  onChange={handleChange}
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box'
                  }}
                >
                  <optgroup label="Pays OHADA / SYSCOHADA">
                    {PAYS_OHADA.map(pays => (
                      <option key={pays} value={pays}>{pays}</option>
                    ))}
                  </optgroup>
                  <optgroup label="Autres pays">
                    {AUTRES_PAYS.map(pays => (
                      <option key={pays} value={pays}>{pays}</option>
                    ))}
                    <option value="__autre__">Autre pays…</option>
                  </optgroup>
                </select>
              </div>
            </div>

            {formData.pays === '__autre__' && (
              <div style={{ marginBottom: '20px' }}>
                <label htmlFor="trial-pays-libre" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Votre pays
                </label>
                <input
                  id="trial-pays-libre"
                  type="text"
                  value={paysLibre}
                  onChange={(e) => setPaysLibre(e.target.value)}
                  maxLength={100}
                  placeholder="Nom de votre pays"
                  style={{
                    width: '100%', padding: '10px 12px', border: '1px solid #ddd',
                    borderRadius: '6px', fontSize: '15px', boxSizing: 'border-box',
                  }}
                />
              </div>
            )}

            <div style={{ marginBottom: '20px' }}>
              <label htmlFor="trial-exercice" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                Exercice comptable (année)
              </label>
              <p style={{ margin: '0 0 8px', fontSize: '13px', color: '#666' }}>
                L'année sur laquelle vous allez travailler. Si vous reprenez une balance d'ouverture au 1er janvier d'une année passée, choisissez cette année-là. Modifiable ensuite dans les paramètres.
              </p>
              <select
                id="trial-exercice"
                name="exerciceComptable"
                value={formData.exerciceComptable}
                onChange={handleChange}
                required
                style={{ width: '100%', padding: '10px 12px', border: '1px solid #ddd', borderRadius: '6px', fontSize: '15px', boxSizing: 'border-box' }}
              >
                {Array.from({ length: 12 }, (_, i) => new Date().getFullYear() + 1 - i).map((annee) => (
                  <option key={annee} value={annee}>{annee}</option>
                ))}
              </select>
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label htmlFor="trial-logo" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                Logo de votre entreprise (optionnel)
              </label>
              <p style={{ margin: '0 0 8px', fontSize: '13px', color: '#666' }}>
                Image PNG ou JPEG, 2 Mo maximum. Il apparaîtra sur vos factures, vos rapports comptables et vos bulletins de paie. Vous pourrez le changer ou le supprimer ensuite dans les paramètres.
              </p>
              <input
                id="trial-logo"
                type="file"
                accept="image/png,image/jpeg"
                onChange={handleLogoChange}
                style={{ padding: '8px', border: '1px solid #ddd', borderRadius: '6px', width: '100%', boxSizing: 'border-box' }}
              />
              {logoDataUrl && (
                <img src={logoDataUrl} alt="Aperçu de votre logo"
                  style={{ display: 'block', marginTop: '10px', maxHeight: '70px', maxWidth: '220px', objectFit: 'contain', border: '1px solid #ddd', borderRadius: '4px' }} />
              )}
              {logoAvertissement && (
                <p role="status" style={{ margin: '8px 0 0', fontSize: '13px', color: '#735515' }}>{logoAvertissement}</p>
              )}
            </div>

            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 340px), 1fr))',
              gap: '20px',
              marginBottom: '20px',
            }}>
              <div>
                <label htmlFor="trial-password" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Mot de passe *
                </label>
                <input
                  id="trial-password"
                  type="password"
                  name="motDePasse"
                  value={formData.motDePasse}
                  onChange={handleChange}
                  minLength={8}
                  autoComplete="new-password"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
              <div>
                <label htmlFor="trial-password-confirm" style={{ display: 'block', marginBottom: '6px', fontWeight: '600', color: '#333' }}>
                  Confirmer le mot de passe *
                </label>
                <input
                  id="trial-password-confirm"
                  type="password"
                  name="confirmationMotDePasse"
                  value={formData.confirmationMotDePasse}
                  onChange={handleChange}
                  minLength={8}
                  autoComplete="new-password"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 12px',
                    border: '1px solid #ddd',
                    borderRadius: '6px',
                    fontSize: '15px',
                    boxSizing: 'border-box',
                  }}
                />
              </div>
            </div>

            <div style={{
              backgroundColor: '#f9f9f9',
              borderRadius: '8px',
              padding: '20px',
              marginBottom: '20px'
            }}>
              <h3 style={{ marginTop: 0, marginBottom: '15px', fontSize: '18px', color: '#333' }}>
                Votre essai gratuit
              </h3>

              <div style={{ marginBottom: '15px' }}>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: '600', color: '#333' }}>
                  Forfait d’essai *
                </label>
                <div style={{ display: 'grid', gap: '10px' }}>
                  {plans.length === 0 && (
                    <div role="status" style={{
                      padding: '14px',
                      borderRadius: '8px',
                      border: '1px solid #f0d58a',
                      backgroundColor: '#fff8e7',
                      color: '#735515'
                    }}>
                      Aucun forfait actif n’est disponible. L’inscription en ligne est momentanément indisponible ; veuillez contacter l’administrateur.
                    </div>
                  )}
                  {plans.map(plan => (
                    <label
                      key={plan.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        padding: '15px',
                        border: formData.planId === plan.id ? '2px solid #667eea' : '1px solid #ddd',
                        borderRadius: '8px',
                        backgroundColor: formData.planId === plan.id ? '#f0f4ff' : 'white',
                        cursor: 'pointer',
                        transition: 'all 0.2s'
                      }}
                    >
                      <input
                        type="radio"
                        name="planId"
                        value={plan.id}
                        checked={formData.planId === plan.id}
                        onChange={handleChange}
                        style={{ marginRight: '12px' }}
                      />
                      <div style={{ flex: 1 }}>
                        <strong style={{ fontSize: '16px', color: '#333' }}>{plan.nom}</strong>
                        <p style={{ margin: '4px 0 0 0', fontSize: '13px', color: '#666' }}>
                          {plan.descriptionFeatures || 'Plan complet'}
                        </p>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <strong style={{ fontSize: '20px', color: '#667eea' }}>
                          {parseFloat(plan.prix).toLocaleString('fr-FR', { maximumFractionDigits: plan.devise === 'XOF' || !plan.devise ? 0 : 2 })} {!plan.devise || plan.devise === 'XOF' || plan.devise === 'FCFA' ? 'XOF' : plan.devise}
                        </strong>
                        <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: '#999' }}>
                          30 jours
                        </p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div role="note" style={{
                padding: '14px 16px',
                borderRadius: '8px',
                border: '1px solid #81c784',
                backgroundColor: '#e8f5e9',
                color: '#256b48',
              }}>
                Les 30 jours commencent à la vérification de votre adresse e-mail. Aucun paiement n’est demandé.
              </div>

              <div style={{ marginTop: '20px' }}>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: '600', color: '#333' }}>
                  Taux de TVA de votre entreprise *
                </label>
                <p style={{ margin: '0 0 10px', fontSize: '13px', color: '#666' }}>
                  Il sera appliqué à vos factures, devis et achats. Vous pourrez le modifier ensuite dans les paramètres.
                </p>
                <div style={{ display: 'grid', gap: '10px' }}>
                  {[
                    { value: '18', label: '18 % — taux normal (Togo)', hint: 'Le taux en vigueur au Togo.' },
                    { value: '0', label: '0 % — exonéré', hint: 'Aucune TVA ne sera ajoutée à vos factures.' },
                    { value: 'custom', label: 'Taux personnalisé', hint: 'Un autre taux, entre 0 et 100 %.' },
                  ].map((option) => (
                    <label
                      key={option.value}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        padding: '12px 14px',
                        border: choixTva === option.value ? '2px solid #667eea' : '1px solid #ddd',
                        borderRadius: '8px',
                        backgroundColor: choixTva === option.value ? '#f0f4ff' : 'white',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="radio"
                        name="choixTva"
                        value={option.value}
                        checked={choixTva === option.value}
                        onChange={(e) => setChoixTva(e.target.value)}
                        style={{ marginRight: '12px', marginTop: '3px' }}
                      />
                      <span style={{ flex: 1 }}>
                        <strong style={{ fontSize: '15px', color: '#333' }}>{option.label}</strong>
                        <span style={{ display: 'block', fontSize: '13px', color: '#666', marginTop: '2px' }}>
                          {option.hint}
                        </span>
                        {option.value === 'custom' && choixTva === 'custom' && (
                          <span style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '10px' }}>
                            <NumberInput
                              name="tauxTvaPersonnalise"
                              value={tauxTvaPersonnalise}
                              onChange={(e) => setTauxTvaPersonnalise(e.target.value)}
                              min={0}
                              max={100}
                              step="0.01"
                              placeholder="Ex. 19,25"
                              aria-label="Taux de TVA personnalisé en pourcent"
                              style={{
                                width: '140px',
                                padding: '8px 10px',
                                border: '1px solid #ddd',
                                borderRadius: '6px',
                                fontSize: '15px',
                                boxSizing: 'border-box',
                              }}
                            />
                            <span style={{ fontSize: '15px', color: '#333' }}>%</span>
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || !selectedPlan}
              style={{
                width: '100%',
                padding: '16px',
                backgroundColor: submitting || !selectedPlan ? '#ccc' : '#667eea',
                color: 'white',
                border: 'none',
                borderRadius: '8px',
                fontSize: '18px',
                fontWeight: 'bold',
                cursor: submitting || !selectedPlan ? 'not-allowed' : 'pointer',
                transition: 'background-color 0.2s'
              }}
            >
              {submitting ? 'Création de votre espace…' : 'Créer mon espace gratuitement'}
            </button>

            <p style={{ marginTop: '20px', fontSize: '13px', color: '#999', textAlign: 'center' }}>
              En vous inscrivant, vous acceptez nos conditions d'utilisation et notre politique de confidentialité.
            </p>
          </form>
        </div>
      </div>

      {/* Footer */}
      <div style={{ textAlign: 'center', marginTop: '30px', paddingBottom: '20px' }}>
        <p style={{ color: '#666', fontSize: '14px' }}>
          Déjà un compte ? <a href="/" style={{ color: '#667eea', textDecoration: 'none', fontWeight: 'bold' }}>Se connecter</a>
        </p>
      </div>
    </div>
  );
}
