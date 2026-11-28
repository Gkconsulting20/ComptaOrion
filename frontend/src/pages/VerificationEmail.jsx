import React, { useEffect, useState } from 'react';

// Vérification de l'adresse e-mail par code à 6 chiffres (28 nov. 2026).
// Utilisée après l'inscription et quand la connexion est refusée avec
// EMAIL_NOT_VERIFIED. Le code est valable 15 minutes ; renvoi possible
// après 60 s (3 renvois max par heure) ; l'adresse peut être corrigée
// avant un renvoi.
export function VerificationEmail({ email: initialEmail = '', onVerified }) {
  const [email, setEmail] = useState(initialEmail);
  const [code, setCode] = useState('');
  const [nouvelEmail, setNouvelEmail] = useState('');
  const [showCorrection, setShowCorrection] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [retryAfter, setRetryAfter] = useState(0);

  useEffect(() => {
    if (retryAfter <= 0) return undefined;
    const timer = setTimeout(() => setRetryAfter((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [retryAfter]);

  const handleVerify = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Saisissez le code à 6 chiffres reçu par e-mail.');
      return;
    }
    setLoading(true);
    try {
      const response = await fetch('/api/public/verifier-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim().toLowerCase(), code: code.trim() }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Vérification impossible.');
      }
      setSuccess(data.message || 'Adresse e-mail vérifiée. Vous pouvez vous connecter.');
      if (onVerified) onVerified();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');
    setResending(true);
    try {
      const response = await fetch('/api/public/renvoyer-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          ...(nouvelEmail.trim() ? { nouvelEmail: nouvelEmail.trim().toLowerCase() } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (typeof data.retryAfterSeconds === 'number') setRetryAfter(data.retryAfterSeconds);
        throw new Error(data.error || 'Renvoi impossible.');
      }
      if (nouvelEmail.trim()) {
        setEmail(nouvelEmail.trim().toLowerCase());
        setNouvelEmail('');
        setShowCorrection(false);
      }
      setRetryAfter(60);
      setSuccess(data.message || 'Un nouveau code a été envoyé.');
    } catch (err) {
      setError(err.message);
    } finally {
      setResending(false);
    }
  };

  return (
    <div>
      <h2 style={{ marginTop: 0, color: '#2c3e50' }}>Vérifiez votre adresse e-mail</h2>
      <p style={{ color: '#4b5563', lineHeight: 1.6 }}>
        Un code à 6 chiffres a été envoyé à votre adresse e-mail (valable 15 minutes).
        Saisissez-le ci-dessous pour activer votre compte : votre essai gratuit de 30 jours démarrera alors.
      </p>
      {error && (
        <div style={{ padding: '12px', backgroundColor: '#fdecea', color: '#7a1f1a', borderRadius: '6px', marginBottom: '16px' }}>{error}</div>
      )}
      {success && (
        <div style={{ padding: '12px', backgroundColor: '#e6f4ea', color: '#1e5c2e', borderRadius: '6px', marginBottom: '16px' }}>{success}</div>
      )}
      <form onSubmit={handleVerify}>
        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 600 }}>Adresse e-mail</label>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          style={{ width: '100%', padding: '12px', marginBottom: '16px', border: '1px solid #cbd5e0', borderRadius: '6px', fontSize: '16px' }}
        />
        <label style={{ display: 'block', marginBottom: '6px', fontWeight: 600 }}>Code à 6 chiffres</label>
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          placeholder="123456"
          required
          style={{ width: '100%', padding: '12px', marginBottom: '20px', border: '1px solid #cbd5e0', borderRadius: '6px', fontSize: '20px', letterSpacing: '6px', textAlign: 'center' }}
        />
        <button
          type="submit"
          disabled={loading}
          style={{ width: '100%', padding: '14px', backgroundColor: '#3157a4', color: 'white', border: 'none', borderRadius: '6px', fontSize: '16px', fontWeight: 700, cursor: loading ? 'not-allowed' : 'pointer' }}
        >
          {loading ? 'Vérification…' : 'Vérifier mon e-mail'}
        </button>
      </form>
      <div style={{ marginTop: '18px', textAlign: 'center' }}>
        <button
          type="button"
          onClick={handleResend}
          disabled={resending || retryAfter > 0}
          style={{ background: 'none', border: 'none', color: '#3157a4', fontWeight: 700, cursor: resending || retryAfter > 0 ? 'not-allowed' : 'pointer', textDecoration: 'underline' }}
        >
          {retryAfter > 0 ? `Renvoyer le code (${retryAfter} s)` : 'Renvoyer le code'}
        </button>
        {' · '}
        <button
          type="button"
          onClick={() => setShowCorrection((value) => !value)}
          style={{ background: 'none', border: 'none', color: '#3157a4', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}
        >
          Corriger mon adresse e-mail
        </button>
      </div>
      {showCorrection && (
        <form onSubmit={handleResend} style={{ marginTop: '16px' }}>
          <label style={{ display: 'block', marginBottom: '6px', fontWeight: 600 }}>Nouvelle adresse e-mail</label>
          <input
            type="email"
            value={nouvelEmail}
            onChange={(e) => setNouvelEmail(e.target.value)}
            required
            style={{ width: '100%', padding: '12px', marginBottom: '12px', border: '1px solid #cbd5e0', borderRadius: '6px', fontSize: '16px' }}
          />
          <button
            type="submit"
            disabled={resending}
            style={{ width: '100%', padding: '12px', backgroundColor: '#e8eef7', color: '#3157a4', border: 'none', borderRadius: '6px', fontSize: '15px', fontWeight: 700, cursor: 'pointer' }}
          >
            Corriger et renvoyer le code
          </button>
        </form>
      )}
    </div>
  );
}
