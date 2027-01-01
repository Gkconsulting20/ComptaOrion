import React from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { registerPwaUpdates } from './pwaUpdate.js';
import { installChunkRecovery, recoverFromChunkError } from './chunkRecovery.js';

// PWA : enregistrement du service worker avec vérification forcée des
// mises à jour (sw.js versionné à chaque build, updateViaCache 'none',
// registration.update(), contrôle de version /version.json, bandeau
// visible si saisie en cours — voir pwaUpdate.js).
registerPwaUpdates();

// Fichier de module périmé après un déploiement : rechargement automatique
// unique au lieu d'un écran blanc (1er janv. 2027 — voir chunkRecovery.js).
installChunkRecovery();

// Barrière d'erreur au niveau de toute l'application (1er janv. 2027) :
// une erreur d'affichage, où qu'elle arrive, ne doit jamais laisser un
// écran blanc total. Fichier périmé = rechargement automatique unique ;
// sinon message clair et bouton Recharger. Le bandeau de mise à jour
// (pwaUpdate.js) vit hors React et reste visible même ici.
class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    recoverFromChunkError(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" style={{ padding: '24px', maxWidth: '560px', fontFamily: 'sans-serif' }}>
        <h2>ComptaOrion a rencontré un problème d’affichage</h2>
        <p>
          Une nouvelle version vient peut-être d’être déployée. Rechargez la
          page pour récupérer la version à jour ; vos données enregistrées
          ne sont pas perdues.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            padding: '10px 18px', backgroundColor: '#1d4ed8', color: '#fff',
            border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold',
          }}
        >
          Recharger la page
        </button>
      </div>
    );
  }
}

const root = createRoot(document.getElementById('root'));
import('./App.jsx')
  .then(({ default: App }) => {
    root.render(
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>,
    );
  })
  .catch((error) => {
    if (recoverFromChunkError(error)) return;
    // Jamais d'écran blanc silencieux : message clair + rechargement.
    root.render(
      <div role="alert" style={{ padding: '24px', maxWidth: '560px', fontFamily: 'sans-serif' }}>
        <h2>ComptaOrion n’a pas pu démarrer</h2>
        <p>Une nouvelle version vient peut-être d’être déployée. Rechargez la page.</p>
        <button type="button" onClick={() => window.location.reload()}>
          Recharger la page
        </button>
      </div>,
    );
  });
