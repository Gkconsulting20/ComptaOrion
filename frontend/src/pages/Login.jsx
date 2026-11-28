import React, { useState } from 'react';
import api from '../api';
import OrionLogo from '../components/OrionLogo';
import guideUrl from '../../../docs/Guide-demarrage-ComptaOrion.html?url';
import { VerificationEmail } from './VerificationEmail';

export function Login({ onLoginSuccess }) {
  // Lien de réinitialisation (e-mail « Mot de passe oublié ») : le jeton
  // est dans l'URL (?token=...) et ouvre directement le mode reset.
  const [mode, setMode] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('token') ? 'reset' : 'login';
    } catch {
      return 'login';
    }
  });
  const [resetToken] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('token') || '';
    } catch {
      return '';
    }
  });
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [formData, setFormData] = useState({
    email: '',
    password: ''
  });
  const [registerData, setRegisterData] = useState({
    username: '',
    email: '',
    password: '',
    confirmPassword: '',
    nom: '',
    prenom: '',
    entrepriseNom: '',
    entrepriseEmail: '',
    entrepriseTelephone: '',
    entrepriseAdresse: ''
  });
  const [resetEmail, setResetEmail] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(false);
  const [demoLoading, setDemoLoading] = useState(false);
  // Message d'essai expiré posé par api.js (code TRIAL_EXPIRED) : affiché une
  // fois, avec un appel à l'action vers les abonnements.
  const [trialExpiredMessage] = useState(() => {
    try {
      const message = localStorage.getItem('trialExpired');
      if (message) localStorage.removeItem('trialExpired');
      return message || '';
    } catch {
      return '';
    }
  });

  const handleStartDemo = async () => {
    setError('');
    setDemoLoading(true);
    try {
      const response = await fetch('/api/public/demo', {
        method: 'POST',
        credentials: 'include',
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || data.error || 'La démonstration n’a pas pu démarrer.');
      }
      localStorage.setItem('user', JSON.stringify(data.user));
      localStorage.setItem('entrepriseId', data.user.entrepriseId);
      if (data.entreprise) {
        localStorage.setItem('entreprise', JSON.stringify({ ...data.entreprise, isDemo: true }));
      }
      onLoginSuccess(data.user, { ...data.entreprise, isDemo: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setDemoLoading(false);
    }
  };

  const handleLogin = async (e) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    try {
      const response = await fetch('/api/auth-security/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          ...formData,
          email: formData.email.trim().toLowerCase(),
        })
      });

      const data = await response.json();

      if (!response.ok) {
        // Compte non vérifié : bascule vers la saisie du code, e-mail pré-rempli.
        if (data.code === 'EMAIL_NOT_VERIFIED') {
          setError(data.error || 'Vérifiez votre adresse e-mail avant de vous connecter.');
          setMode('verification');
          return;
        }
        throw new Error(data.error || 'Erreur de connexion');
      }

      localStorage.setItem('user', JSON.stringify(data.user));
      localStorage.setItem('entrepriseId', data.user.entrepriseId);
      if (data.entreprise) {
        localStorage.setItem('entreprise', JSON.stringify(data.entreprise));
      }
      if (data.session && data.session.id) {
        localStorage.setItem('sessionId', data.session.id);
      }

      onLoginSuccess(data.user, data.entreprise);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e) => {
    e.preventDefault();
    window.location.assign('/inscription');
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    if (newPassword.length < 8) {
      setError('Le mot de passe doit contenir au moins 8 caractères.');
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setError('Les mots de passe ne correspondent pas.');
      return;
    }
    setLoading(true);
    try {
      const response = await fetch('/api/auth-security/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: resetToken, newPassword }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Réinitialisation impossible.');
      }
      setSuccess('Mot de passe réinitialisé avec succès. Vous pouvez vous connecter.');
      setMode('login');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setLoading(true);

    try {
      const response = await fetch('/api/auth-security/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          email: resetEmail
        })
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error || 'Erreur lors de la demande');
      }

      setSuccess('Un email de réinitialisation a été envoyé à votre adresse.');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{
      minHeight: '100vh',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: 'linear-gradient(135deg, #1e3c72 0%, #2a5298 50%, #7e22ce 100%)',
      padding: '20px',
      position: 'relative',
      overflow: 'hidden'
    }}>
      <div style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundImage: 'radial-gradient(circle at 20% 50%, rgba(255,255,255,0.1) 0%, transparent 50%), radial-gradient(circle at 80% 80%, rgba(255,255,255,0.1) 0%, transparent 50%)',
        pointerEvents: 'none'
      }}></div>
      
      <div style={{
        backgroundColor: 'white',
        borderRadius: '20px',
        boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
        width: '100%',
        maxWidth: mode === 'register' ? '900px' : '480px',
        padding: '50px',
        position: 'relative',
        zIndex: 1
      }}>
        <div style={{ textAlign: 'center', marginBottom: '40px' }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '18px' }}>
            <OrionLogo variant="full" className="login-brand-logo" />
          </div>
          <h1 style={{ 
            margin: '0 0 10px 0', 
            color: '#1a202c', 
            fontSize: '36px',
            fontWeight: '700',
            letterSpacing: '-0.5px'
          }}>ComptaOrion</h1>
          <p style={{ 
            color: '#4a5568', 
            margin: 0,
            fontSize: '16px',
            fontWeight: '500',
            letterSpacing: '0.3px'
          }}>La gestion moderne sans limite</p>
        </div>

        {mode === 'login' && (
          <form onSubmit={handleLogin}>
            <h2 style={{ marginTop: 0, color: '#2c3e50' }}>Connexion</h2>

            {trialExpiredMessage && (
              <div style={{
                padding: '12px',
                backgroundColor: '#fff3e0',
                color: '#7a4a00',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ffb74d'
              }}>
                {trialExpiredMessage}
                <div style={{ marginTop: '8px' }}>
                  <button
                    type="button"
                    onClick={() => window.location.assign('/inscription')}
                    style={{
                      padding: '8px 16px',
                      backgroundColor: '#27ae60',
                      color: 'white',
                      border: 'none',
                      borderRadius: '6px',
                      cursor: 'pointer',
                      fontSize: '14px',
                      fontWeight: 'bold'
                    }}
                  >
                    Voir les abonnements
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div style={{
                padding: '12px',
                backgroundColor: '#ffebee',
                color: '#c62828',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ef5350'
              }}>
                {error}
              </div>
            )}

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                Email *
              </label>
              <input
                type="email"
                autoComplete="username"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                required
                style={{
                  width: '100%',
                  padding: '12px',
                  border: '2px solid #e0e0e0',
                  borderRadius: '6px',
                  fontSize: '16px',
                  transition: 'border 0.3s'
                }}
                onFocus={(e) => e.target.style.borderColor = '#667eea'}
                onBlur={(e) => e.target.style.borderColor = '#e0e0e0'}
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                Mot de passe *
              </label>
              <input
                type="password"
                autoComplete="current-password"
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                required
                style={{
                  width: '100%',
                  padding: '12px',
                  border: '2px solid #e0e0e0',
                  borderRadius: '6px',
                  fontSize: '16px',
                  transition: 'border 0.3s'
                }}
                onFocus={(e) => e.target.style.borderColor = '#667eea'}
                onBlur={(e) => e.target.style.borderColor = '#e0e0e0'}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                width: '100%',
                padding: '14px',
                backgroundColor: '#667eea',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                fontSize: '16px',
                fontWeight: 'bold',
                cursor: loading ? 'not-allowed' : 'pointer',
                transition: 'background 0.3s',
                opacity: loading ? 0.7 : 1
              }}
              onMouseEnter={(e) => !loading && (e.target.style.backgroundColor = '#5568d3')}
              onMouseLeave={(e) => e.target.style.backgroundColor = '#667eea'}
            >
              {loading ? 'Connexion...' : 'Se connecter'}
            </button>

            <div style={{ marginTop: '20px', textAlign: 'center' }}>
              <button
                type="button"
                onClick={() => setMode('forgot')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#667eea',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: '14px'
                }}
              >
                Mot de passe oublié?
              </button>
            </div>

            <div style={{ marginTop: '20px', textAlign: 'center', paddingTop: '20px', borderTop: '1px solid #e0e0e0' }}>
              <p style={{ color: '#7f8c8d', margin: '0 0 10px 0' }}>Pas encore de compte?</p>
              <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => window.location.assign('/inscription')}
                  style={{
                    padding: '10px 24px',
                    backgroundColor: '#27ae60',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: 'pointer',
                    fontSize: '14px',
                    fontWeight: 'bold'
                  }}
                >
                  Essai gratuit 30 jours
                </button>
                <button
                  type="button"
                  onClick={handleStartDemo}
                  disabled={demoLoading}
                  style={{
                    padding: '10px 24px',
                    backgroundColor: '#f39c12',
                    color: 'white',
                    border: 'none',
                    borderRadius: '6px',
                    cursor: demoLoading ? 'wait' : 'pointer',
                    fontSize: '14px',
                    fontWeight: 'bold',
                    opacity: demoLoading ? 0.7 : 1
                  }}
                >
                  {demoLoading ? 'Préparation de la démo…' : 'Essayer la démo'}
                </button>
              </div>
              <p style={{ color: '#95a5a6', fontSize: '12px', margin: '10px 0 0 0' }}>
                Démonstration sans inscription, avec des données fictives.
              </p>
              <p style={{ margin: '16px 0 0 0', fontSize: '14px' }}>
                Besoin d’aide pour commencer ?{' '}
                <a
                  href={guideUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: '#667eea', fontWeight: 'bold' }}
                >
                  Consulter le guide de démarrage
                </a>
              </p>
              <p style={{ margin: '10px 0 0 0', fontSize: '14px' }}>
                <a
                  href="/commercial"
                  style={{ color: '#667eea', fontWeight: 'bold' }}
                >
                  Voir les forfaits ComptaOrion
                </a>
              </p>
            </div>
          </form>
        )}

        {mode === 'register' && (
          <form onSubmit={handleRegister}>
            <h2 style={{ marginTop: 0, color: '#2c3e50' }}>Créer un compte</h2>
            
            {error && (
              <div style={{
                padding: '12px',
                backgroundColor: '#ffebee',
                color: '#c62828',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ef5350'
              }}>
                {error}
              </div>
            )}

            {success && (
              <div style={{
                padding: '12px',
                backgroundColor: '#e8f5e9',
                color: '#2e7d32',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #66bb6a'
              }}>
                {success}
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '15px' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Nom d'utilisateur *
                </label>
                <input
                  type="text"
                  value={registerData.username}
                  onChange={(e) => setRegisterData({ ...registerData, username: e.target.value })}
                  required
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Email *
                </label>
                <input
                  type="email"
                  value={registerData.email}
                  onChange={(e) => setRegisterData({ ...registerData, email: e.target.value })}
                  required
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Nom
                </label>
                <input
                  type="text"
                  value={registerData.nom}
                  onChange={(e) => setRegisterData({ ...registerData, nom: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Prénom
                </label>
                <input
                  type="text"
                  value={registerData.prenom}
                  onChange={(e) => setRegisterData({ ...registerData, prenom: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Mot de passe *
                </label>
                <input
                  type="password"
                  value={registerData.password}
                  onChange={(e) => setRegisterData({ ...registerData, password: e.target.value })}
                  required
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Confirmer mot de passe *
                </label>
                <input
                  type="password"
                  value={registerData.confirmPassword}
                  onChange={(e) => setRegisterData({ ...registerData, confirmPassword: e.target.value })}
                  required
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>
            </div>

            <h3 style={{ marginTop: '30px', color: '#2c3e50' }}>Informations Entreprise</h3>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '15px' }}>
              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Nom de l'entreprise
                </label>
                <input
                  type="text"
                  value={registerData.entrepriseNom}
                  onChange={(e) => setRegisterData({ ...registerData, entrepriseNom: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                  Téléphone
                </label>
                <input
                  type="text"
                  value={registerData.entrepriseTelephone}
                  onChange={(e) => setRegisterData({ ...registerData, entrepriseTelephone: e.target.value })}
                  style={{
                    width: '100%',
                    padding: '12px',
                    border: '2px solid #e0e0e0',
                    borderRadius: '6px',
                    fontSize: '14px'
                  }}
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                width: '100%',
                padding: '14px',
                backgroundColor: '#27ae60',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                fontSize: '16px',
                fontWeight: 'bold',
                cursor: loading ? 'not-allowed' : 'pointer',
                marginTop: '20px',
                opacity: loading ? 0.7 : 1
              }}
            >
              {loading ? 'Création...' : 'Créer mon compte'}
            </button>

            <div style={{ marginTop: '20px', textAlign: 'center' }}>
              <button
                type="button"
                onClick={() => setMode('login')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#667eea',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: '14px'
                }}
              >
                Retour à la connexion
              </button>
            </div>
          </form>
        )}

        {mode === 'verification' && (
          <div>
            {error && (
              <div style={{
                padding: '12px',
                backgroundColor: '#fff3e0',
                color: '#7a4a00',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ffb74d'
              }}>
                {error}
              </div>
            )}
            <VerificationEmail
              email={formData.email}
              onVerified={() => setSuccess('Adresse e-mail vérifiée. Vous pouvez vous connecter.')}
            />
            <div style={{ marginTop: '20px', textAlign: 'center' }}>
              <button
                type="button"
                onClick={() => setMode('login')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#667eea',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: '14px'
                }}
              >
                Retour à la connexion
              </button>
            </div>
          </div>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleResetPassword}>
            <h2 style={{ marginTop: 0, color: '#2c3e50' }}>Nouveau mot de passe</h2>

            {error && (
              <div style={{
                padding: '12px',
                backgroundColor: '#ffebee',
                color: '#c62828',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ef5350'
              }}>
                {error}
              </div>
            )}

            <p style={{ color: '#7f8c8d', marginBottom: '20px' }}>
              Choisissez un nouveau mot de passe (8 caractères minimum).
            </p>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                Nouveau mot de passe *
              </label>
              <input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
                style={{ width: '100%', padding: '12px', border: '2px solid #e0e0e0', borderRadius: '6px', fontSize: '16px' }}
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                Confirmer le mot de passe *
              </label>
              <input
                type="password"
                value={confirmNewPassword}
                onChange={(e) => setConfirmNewPassword(e.target.value)}
                required
                style={{ width: '100%', padding: '12px', border: '2px solid #e0e0e0', borderRadius: '6px', fontSize: '16px' }}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                width: '100%',
                padding: '14px',
                backgroundColor: '#667eea',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                fontSize: '16px',
                fontWeight: 'bold',
                cursor: loading ? 'not-allowed' : 'pointer',
                opacity: loading ? 0.7 : 1
              }}
            >
              {loading ? 'Enregistrement…' : 'Réinitialiser le mot de passe'}
            </button>

            <div style={{ marginTop: '20px', textAlign: 'center' }}>
              <button
                type="button"
                onClick={() => setMode('login')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#667eea',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: '14px'
                }}
              >
                Retour à la connexion
              </button>
            </div>
          </form>
        )}

        {mode === 'forgot' && (
          <form onSubmit={handleForgotPassword}>
            <h2 style={{ marginTop: 0, color: '#2c3e50' }}>Mot de passe oublié</h2>
            
            {error && (
              <div style={{
                padding: '12px',
                backgroundColor: '#ffebee',
                color: '#c62828',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #ef5350'
              }}>
                {error}
              </div>
            )}

            {success && (
              <div style={{
                padding: '12px',
                backgroundColor: '#e8f5e9',
                color: '#2e7d32',
                borderRadius: '6px',
                marginBottom: '20px',
                border: '1px solid #66bb6a'
              }}>
                {success}
              </div>
            )}

            <p style={{ color: '#7f8c8d', marginBottom: '20px' }}>
              Entrez votre adresse email pour réinitialiser votre mot de passe.
            </p>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', marginBottom: '8px', fontWeight: 'bold', color: '#2c3e50' }}>
                Email *
              </label>
              <input
                type="email"
                value={resetEmail}
                onChange={(e) => setResetEmail(e.target.value)}
                required
                style={{
                  width: '100%',
                  padding: '12px',
                  border: '2px solid #e0e0e0',
                  borderRadius: '6px',
                  fontSize: '16px'
                }}
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              style={{
                width: '100%',
                padding: '14px',
                backgroundColor: '#667eea',
                color: 'white',
                border: 'none',
                borderRadius: '6px',
                fontSize: '16px',
                fontWeight: 'bold',
                cursor: loading ? 'not-allowed' : 'pointer',
                opacity: loading ? 0.7 : 1
              }}
            >
              {loading ? 'Envoi...' : 'Envoyer le lien'}
            </button>

            <div style={{ marginTop: '20px', textAlign: 'center' }}>
              <button
                type="button"
                onClick={() => setMode('login')}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#667eea',
                  cursor: 'pointer',
                  textDecoration: 'underline',
                  fontSize: '14px'
                }}
              >
                Retour à la connexion
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
