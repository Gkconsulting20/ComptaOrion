import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { readFile, writeFile } from 'fs/promises';

// Identifiant de build unique à chaque compilation (1er janv. 2027) :
// injecté dans le code de la page (__APP_BUILD_ID__), dans sw.js et dans
// version.json. Chaque déploiement produit donc un service worker
// différent octet par octet : l'application installée détecte la mise à
// jour, l'active, purge l'ancien cache et recharge la page une fois.
// Avant, sw.js était identique d'un déploiement à l'autre et
// l'application installée restait coincée sur l'ancienne version
// (écran blanc au changement de module, signalé par Cap).
const BUILD_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function buildVersionPlugin() {
  return {
    name: 'comptaorion-build-version',
    apply: 'build',
    async closeBundle() {
      const dist = path.resolve(__dirname, 'dist');
      const swPath = path.join(dist, 'sw.js');
      const sw = await readFile(swPath, 'utf8');
      await writeFile(swPath, sw.split('__BUILD_ID__').join(BUILD_ID));
      await writeFile(
        path.join(dist, 'version.json'),
        JSON.stringify({ version: BUILD_ID, builtAt: new Date().toISOString() }) + '\n',
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), buildVersionPlugin()],
  define: { __APP_BUILD_ID__: JSON.stringify(BUILD_ID) },
  resolve: {
    alias: {
      '@assets': path.resolve(__dirname, '../attached_assets'),
      '@shared': path.resolve(__dirname, '../shared')
    }
  },
  server: {
    host: '0.0.0.0',
    port: 5000,
    allowedHosts: true,
    historyApiFallback: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      },
      '/uploads': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true
      }
    }
  },
  appType: 'spa'
});
