import React from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';

// PWA : enregistrement du service worker (remplace l'ancien désinstallateur).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.error("Échec de l'enregistrement du service worker :", error);
    });
  });
}

const root = createRoot(document.getElementById('root'));
import('./App.jsx').then(({ default: App }) => {
  root.render(<App />);
});
