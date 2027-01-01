import React from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { registerPwaUpdates } from './pwaUpdate.js';
import { installChunkRecovery, recoverFromChunkError } from './chunkRecovery.js';

// PWA : enregistrement du service worker avec vérification forcée des
// mises à jour (updateViaCache 'none', registration.update(), rechargement
// unique sur controllerchange sauf saisie en cours — voir pwaUpdate.js).
registerPwaUpdates();

// Fichier de module périmé après un déploiement : rechargement automatique
// unique au lieu d'un écran blanc (1er janv. 2027 — voir chunkRecovery.js).
installChunkRecovery();

const root = createRoot(document.getElementById('root'));
import('./App.jsx')
  .then(({ default: App }) => {
    root.render(<App />);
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
