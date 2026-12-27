import React from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';
import { registerPwaUpdates } from './pwaUpdate.js';

// PWA : enregistrement du service worker avec vérification forcée des
// mises à jour (updateViaCache 'none', registration.update(), rechargement
// unique sur controllerchange sauf saisie en cours — voir pwaUpdate.js).
registerPwaUpdates();

const root = createRoot(document.getElementById('root'));
import('./App.jsx').then(({ default: App }) => {
  root.render(<App />);
});
