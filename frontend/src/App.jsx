import React, { lazy, Suspense, useState, useEffect } from 'react';
import './app.css';
import api from './api';
import OrionIcon from './components/OrionIcon';
import OrionLogo from './components/OrionLogo';
import guideUrl from '../../docs/Guide-demarrage-ComptaOrion.html?url';
import { roleCanAccessModule } from '@shared/access-policy.js';
import { loadWithChunkRecovery, recoverFromChunkError, hardReload } from './chunkRecovery.js';

// Fichier de module périmé après un déploiement : rechargement automatique
// unique au lieu d'un écran blanc (1er janv. 2027, voir chunkRecovery.js).
const loadNamed = (loader, exportName) => lazy(() =>
  loadWithChunkRecovery(loader).then(module => ({ default: module[exportName] }))
);
const loadDefault = (loader) => lazy(() => loadWithChunkRecovery(loader));

const ClientsModule = loadNamed(() => import('./modules/ClientsModule'), 'ClientsModule');
const GestionFournisseurs = loadNamed(() => import('./modules/GestionFournisseurs'), 'GestionFournisseurs');
const TresorerieModule = loadNamed(() => import('./modules/TresorerieModule'), 'TresorerieModule');
const StockInventaire = loadNamed(() => import('./modules/StockInventaire'), 'StockInventaire');
const ModuleComptabilite = loadNamed(() => import('./modules/ModuleComptabilite'), 'ModuleComptabilite');
const ParametresModule = loadNamed(() => import('./modules/ParametresModule'), 'ParametresModule');
const AuthenticationModule = loadNamed(() => import('./modules/AuthenticationModule'), 'AuthenticationModule');
const SaaSAdminModule = loadNamed(() => import('./modules/SaaSAdminModule'), 'SaaSAdminModule');
const IAAssistantModule = loadNamed(() => import('./modules/IAAssistantModule'), 'IAAssistantModule');
const ImpotsModule = loadNamed(() => import('./modules/ImpotsModule'), 'ImpotsModule');
const IntegrationsModule = loadDefault(() => import('./modules/IntegrationsModule'));
const Login = loadNamed(() => import('./pages/Login'), 'Login');
const Inscription = loadNamed(() => import('./pages/Inscription'), 'Inscription');
const CommercialPortal = loadNamed(() => import('./pages/CommercialPortal'), 'CommercialPortal');
const ProspectDemo = loadNamed(() => import('./pages/ProspectDemo'), 'ProspectDemo');
const CommercialOffers = loadDefault(() => import('./pages/CommercialOffers'));
const AccountantInvitationAccept = loadNamed(
  () => import('./pages/AccountantInvitationAccept'),
  'AccountantInvitationAccept'
);
const DashboardView = loadNamed(() => import('./Dashboard'), 'DashboardView');
const AssociationAccountingModule = loadNamed(
  () => import('./modules/AssociationAccountingModule'),
  'AssociationAccountingModule'
);
const DepensesModule = loadNamed(() => import('./modules/DepensesModule'), 'DepensesModule');
// Paie (Premium, 12 déc. 2026) : lazy comme les autres modules, chargé
// uniquement au clic — aucun poids dans le chargement initial.
const PaieModule = loadNamed(() => import('./modules/PaieModule'), 'PaieModule');

function LazyModuleFallback() {
  return (
    <div role="status" aria-live="polite" style={{ padding: '24px', color: '#64748b' }}>
      Chargement du module…
    </div>
  );
}

// Barrière d'erreur (1er janv. 2027) : un module qui échoue au chargement
// ou à l'affichage ne doit jamais laisser un écran blanc. Fichier périmé
// après déploiement = rechargement automatique unique ; sinon message
// clair, bouton Recharger, et la navigation reste utilisable.
class ModuleErrorBoundary extends React.Component {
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
      <div role="alert" style={{ padding: '24px', maxWidth: '560px' }}>
        <h2 style={{ marginTop: 0 }}>Ce module n’a pas pu s’afficher</h2>
        <p style={{ color: '#475569' }}>
          Une nouvelle version vient peut-être d’être déployée. Rechargez la
          page pour récupérer la version à jour ; vos données enregistrées
          ne sont pas perdues.
        </p>
        <button
          type="button"
          onClick={() => hardReload()}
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

function GuardedModule({ children }) {
  return (
    <ModuleErrorBoundary>
      <Suspense fallback={<LazyModuleFallback />}>{children}</Suspense>
    </ModuleErrorBoundary>
  );
}

// L'assistant reste dans le code pour une activation future, mais il est
// désactivé par défaut afin qu'aucun appel IA payant ne puisse être déclenché.
const AI_ENABLED = import.meta.env.VITE_AI_ENABLED === 'true';

const ALL_MODULES = [
  { id: 'dashboard', label: 'Tableau de Bord', requiresSuperAdmin: false },
  { id: 'saas-admin', label: 'Admin SaaS', requiresSuperAdmin: true, requiresAdmin: true },
  { id: 'clients', label: 'Clients', requiresSuperAdmin: false },
  { id: 'fournisseurs', label: 'Fournisseurs', requiresSuperAdmin: false },
  { id: 'tresorerie', label: 'Trésorerie', requiresSuperAdmin: false },
  { id: 'stock', label: 'Stock', requiresSuperAdmin: false },
  { id: 'depenses', label: 'Dépenses', requiresSuperAdmin: false },
  { id: 'paie', label: 'Paie', requiresSuperAdmin: false },
  { id: 'comptabilite', label: 'Comptabilité', requiresSuperAdmin: false },
  { id: 'associations', label: 'Comptabilité associations' },
  { id: 'impots', label: 'Impôts', requiresSuperAdmin: false },
  { id: 'integrations', label: 'Intégrations', requiresSuperAdmin: false, requiresAdmin: true },
  ...(AI_ENABLED
    ? [{ id: 'ia-assistant', label: 'Assistant IA', requiresSuperAdmin: false }]
    : []),
  { id: 'authentication', label: 'Authentification & sécurité', requiresSuperAdmin: true, requiresAdmin: true },
  { id: 'parametres', label: 'Paramètres', requiresSuperAdmin: false }
];

const NAVIGATION_GROUPS = [
  { title: 'Pilotage', moduleIds: ['dashboard'] },
  { title: 'Tiers', moduleIds: ['clients', 'fournisseurs'] },
  { title: 'Opérations', moduleIds: ['tresorerie', 'stock', 'depenses', 'paie'] },
  { title: 'Comptabilité', moduleIds: ['comptabilite', 'associations', 'impots'] },
  { title: 'Configuration', moduleIds: ['integrations', 'parametres'] },
  { title: 'Administration', moduleIds: ['saas-admin', 'authentication'] },
  { title: 'Outils', moduleIds: ['ia-assistant'] }
];

function NavigationToggleIcon({ open }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      {open ? <path d="m6 6 12 12M18 6 6 18" /> : <path d="M4 6h16M4 12h16M4 18h16" />}
    </svg>
  );
}

function LogoutIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 17l5-5-5-5M15 12H3" /><path d="M12 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6" /></svg>;
}


export default function App() {
  const [currentView, setCurrentView] = useState('dashboard');
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window === 'undefined' || window.innerWidth > 680
  );
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [user, setUser] = useState(null);
  const [entreprise, setEntreprise] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showInscription, setShowInscription] = useState(false);
  const [showCommercialPortal, setShowCommercialPortal] = useState(false);
  const [showProspectDemo, setShowProspectDemo] = useState(false);
  const [showAccountantInvitation, setShowAccountantInvitation] = useState(false);
  const [publicPage, setPublicPage] = useState(null); // 'guide' | 'forfaits'
  // PWA : invite d'installation capturée (beforeinstallprompt). Tant qu'elle
  // n'a pas été déclenchée (navigateur non compatible, application déjà
  // installée), aucun bouton n'est affiché — repli discret.
  const [installPrompt, setInstallPrompt] = useState(null);

  useEffect(() => {
    const onBeforeInstallPrompt = (event) => {
      event.preventDefault();
      setInstallPrompt(event);
    };
    const onAppInstalled = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
    };
  }, []);

  const handleInstall = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  };

  useEffect(() => {
    let cancelled = false;
    const initialize = async () => {
      const urlPath = window.location.pathname;
      if (urlPath === '/inscription' || urlPath.startsWith('/inscription')) {
        setShowInscription(true);
        setLoading(false);
        return;
      }
      if (urlPath === '/commercial' || urlPath.startsWith('/commercial')) {
        setShowCommercialPortal(true);
        setLoading(false);
        return;
      }
      if (urlPath === '/demo' || urlPath.startsWith('/demo/')) {
        setShowProspectDemo(true);
        setLoading(false);
        return;
      }
      if (urlPath === '/guide' || urlPath === '/forfaits') {
        setPublicPage(urlPath.slice(1));
        setLoading(false);
        return;
      }
      if (urlPath === '/invitation-comptable') {
        setShowAccountantInvitation(true);
        setLoading(false);
        return;
      }

      try {
        let response = await fetch('/api/auth-security/session', { credentials: 'include' });
        if (response.status === 401) {
          const refreshResponse = await fetch('/api/auth-security/refresh', {
            method: 'POST',
            credentials: 'include'
          });
          if (refreshResponse.ok) {
            response = await fetch('/api/auth-security/session', { credentials: 'include' });
          }
        }
        if (response.ok) {
          const data = await response.json();
          if (!cancelled) {
            setIsAuthenticated(true);
            setUser(data.user);
            setEntreprise(data.entreprise || null);
            localStorage.setItem('user', JSON.stringify(data.user));
            localStorage.setItem('entrepriseId', data.user.entrepriseId);
            if (data.entreprise) localStorage.setItem('entreprise', JSON.stringify(data.entreprise));
          }
        } else {
          ['user', 'entreprise', 'entrepriseId', 'sessionId'].forEach(key => localStorage.removeItem(key));
        }
      } catch (error) {
        console.error('Impossible de vérifier la session:', error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    initialize();
    return () => { cancelled = true; };
  }, []);

  const handleLogin = (userData, entrepriseData) => {
    setIsAuthenticated(true);
    setUser(userData);
    setEntreprise(entrepriseData || null);
  };

  // Filtrer les modules selon les permissions
  // Super Admin = entrepriseId === 1 (ComptaOrion lui-même)
  const isAdmin = user?.role === 'admin';
  const isSuperAdmin = isAdmin && Number(user?.entrepriseId) === 1;
  const MODULES = ALL_MODULES.filter(m =>
    (!m.requiresSuperAdmin || isSuperAdmin) &&
    (!m.requiresAdmin || isAdmin) &&
    (m.id === 'parametres'
      ? roleCanAccessModule(user?.role, 'parametres', user?.modulePermissions) ||
        roleCanAccessModule(user?.role, 'audit', user?.modulePermissions)
      : roleCanAccessModule(user?.role, m.id, user?.modulePermissions))
  );
  const activeModule = MODULES.find(module => module.id === currentView);
  const visibleModuleGroups = NAVIGATION_GROUPS
    .map(group => ({
      title: group.title,
      modules: group.moduleIds.map(id => MODULES.find(module => module.id === id)).filter(Boolean)
    }))
    .filter(group => group.modules.length > 0);
  const groupedModuleIds = new Set(NAVIGATION_GROUPS.flatMap(group => group.moduleIds));
  const ungroupedModules = MODULES.filter(module => !groupedModuleIds.has(module.id));
  if (ungroupedModules.length > 0) {
    visibleModuleGroups.push({ title: 'Autres', modules: ungroupedModules });
  }

  const handleModuleSelect = (moduleId) => {
    setCurrentView(moduleId);
    if (window.innerWidth <= 680) setSidebarOpen(false);
  };

  const handleLogout = async () => {
    const sessionId = localStorage.getItem('sessionId');

    try {
      await api.post('/auth-security/logout', { sessionId: sessionId ? parseInt(sessionId) : null });
    } catch (error) {
      console.error('Logout error:', error);
    }

    ['user', 'entreprise', 'entrepriseId', 'sessionId'].forEach(key => localStorage.removeItem(key));
    setIsAuthenticated(false);
    setUser(null);
    setEntreprise(null);
    setCurrentView('dashboard');
  };

  // --- Mode démo (27 nov. 2026 ; figée en lecture seule le 11 déc. 2026) ----
  const isDemo = entreprise?.isDemo === true;

  const handleQuitDemo = async () => {
    try {
      await fetch('/api/public/demo/quit', { method: 'POST', credentials: 'include' });
    } catch {
      // La démo sera purgée automatiquement ; on quitte quand même.
    }
    ['user', 'entreprise', 'entrepriseId', 'sessionId'].forEach(key => localStorage.removeItem(key));
    setIsAuthenticated(false);
    setUser(null);
    setEntreprise(null);
    setCurrentView('dashboard');
  };

  if (loading) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '100vh',
        backgroundColor: '#f5f5f5'
      }}>
        <div style={{ textAlign: 'center' }}>
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '15px' }}>
            <OrionLogo variant="full" className="loading-brand-logo" />
          </div>
          <h2>ComptaOrion</h2>
          <p>Chargement...</p>
        </div>
      </div>
    );
  }

  if (showInscription) {
    return <GuardedModule><Inscription /></GuardedModule>;
  }

  if (showCommercialPortal) {
    return <GuardedModule><CommercialPortal /></GuardedModule>;
  }

  if (showProspectDemo) {
    return <GuardedModule><ProspectDemo /></GuardedModule>;
  }

  if (publicPage === 'guide') {
    return (
      <main style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', background: '#f5f5f5' }}>
        <header style={{ display: 'flex', gap: 16, alignItems: 'center', padding: '14px 20px', background: '#fff', borderBottom: '1px solid #e2e8f0' }}>
          <strong>Guide de démarrage ComptaOrion</strong>
          <a href="/forfaits">Voir les forfaits</a>
          <a href="/" style={{ marginLeft: 'auto' }}>Se connecter</a>
        </header>
        <iframe title="Guide de démarrage ComptaOrion" src={guideUrl} style={{ flex: 1, width: '100%', border: 0, minHeight: 'calc(100vh - 57px)' }} />
      </main>
    );
  }

  if (publicPage === 'forfaits') {
    return (
      <main style={{ minHeight: '100vh', background: '#f8fafc', padding: '24px 16px 48px' }}>
        <header style={{ maxWidth: 1100, margin: '0 auto 20px', display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <strong>ComptaOrion</strong>
          <a href="/guide">Guide de démarrage</a>
          <a href="/inscription">Essai gratuit 30 jours</a>
          <a href="/" style={{ marginLeft: 'auto' }}>Se connecter</a>
        </header>
        <div style={{ maxWidth: 1100, margin: '0 auto' }}>
          <GuardedModule><CommercialOffers /></GuardedModule>
        </div>
      </main>
    );
  }

  if (showAccountantInvitation) {
    return <GuardedModule><AccountantInvitationAccept /></GuardedModule>;
  }

  if (!isAuthenticated) {
    return <GuardedModule><Login onLoginSuccess={handleLogin} /></GuardedModule>;
  }

  const renderView = () => {
    switch (currentView) {
      case 'dashboard': return <DashboardView entrepriseName={entreprise?.nom} />;
      case 'saas-admin': return <SaaSAdminModule />;
      case 'clients': return <ClientsModule />;
      case 'fournisseurs': return <GestionFournisseurs />;
      case 'tresorerie': return <TresorerieModule />;
      case 'stock': return <StockInventaire />;
      case 'depenses': return <DepensesModule />;
      case 'paie': return <PaieModule />;
      case 'comptabilite': return <ModuleComptabilite />;
      case 'associations': return <AssociationAccountingModule />;
      case 'impots': return <ImpotsModule />;
      case 'integrations': return <IntegrationsModule />;
      case 'ia-assistant': return AI_ENABLED ? <IAAssistantModule /> : <DashboardView entrepriseName={entreprise?.nom} />;
      case 'authentication': return <AuthenticationModule />;
      case 'parametres': return <ParametresModule user={user} />;
      default: return <DashboardView />;
    }
  };

  return (
    <div className="app">
      {sidebarOpen && typeof window !== 'undefined' && window.innerWidth <= 680 && (
        <button
          type="button"
          className="app-sidebar-backdrop"
          aria-label="Fermer la navigation"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        id="app-navigation"
        className={`app-sidebar ${sidebarOpen ? 'is-open' : 'is-closed'}`}
        aria-label="Navigation principale"
      >
        <div className="app-sidebar-brand">
          <OrionLogo
            variant={sidebarOpen ? 'full' : 'symbol'}
            className="app-brand-logo"
          />
          {sidebarOpen && (
            <div className="app-sidebar-brand-copy">
              <span>Gestion financière</span>
            </div>
          )}
        </div>

        <nav className="app-sidebar-nav" aria-label="Modules">
          {visibleModuleGroups.map(group => (
            <section className="app-nav-group" key={group.title} aria-label={group.title}>
              {sidebarOpen && <h2 className="app-nav-group-title">{group.title}</h2>}
              {group.modules.map(module => (
                <button
                  type="button"
                  key={module.id}
                  className={`app-nav-item ${currentView === module.id ? 'is-active' : ''}`}
                  onClick={() => handleModuleSelect(module.id)}
                  aria-current={currentView === module.id ? 'page' : undefined}
                  aria-label={module.label}
                  title={module.label}
                >
                  <span className="app-nav-icon"><OrionIcon name={module.id} /></span>
                  {sidebarOpen && <span className="app-nav-label">{module.label}</span>}
                </button>
              ))}
            </section>
          ))}
        </nav>
        {sidebarOpen && (
          <div className="app-sidebar-foot">
            {entreprise?.nom ? `${entreprise.nom} · Espace de gestion` : 'Espace de gestion'}
          </div>
        )}
      </aside>

      <div className="app-main">
        {isDemo && (
          <div
            role="status"
            style={{
              backgroundColor: '#f39c12',
              color: '#fff',
              padding: '10px 16px',
              display: 'flex',
              alignItems: 'center',
              gap: '12px',
              flexWrap: 'wrap',
              fontSize: '14px',
              fontWeight: 'bold',
              position: 'sticky',
              top: 0,
              zIndex: 50,
            }}
          >
            <span>Démonstration — données figées en lecture seule. Créez votre compte pour saisir vos propres données.</span>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => window.location.assign('/inscription')}
                style={{ padding: '6px 14px', backgroundColor: '#27ae60', color: '#fff', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Créer mon compte
              </button>
              <button
                type="button"
                onClick={handleQuitDemo}
                style={{ padding: '6px 14px', backgroundColor: 'transparent', color: '#fff', border: '1px solid #fff', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
              >
                Quitter la démo
              </button>
            </span>
          </div>
        )}
        <header className="app-topbar">
          <div className="app-topbar-heading">
            <button
              type="button"
              className="app-menu-toggle"
              onClick={() => setSidebarOpen(open => !open)}
              aria-label={sidebarOpen ? 'Réduire la navigation' : 'Ouvrir la navigation'}
              aria-expanded={sidebarOpen}
              aria-controls="app-navigation"
            >
              <NavigationToggleIcon open={sidebarOpen} />
            </button>
            <div className="app-page-heading">
              <h1>{activeModule?.label || 'Tableau de bord'}</h1>
              <span className="app-company-chip" title={`Entreprise : ${entreprise?.nom || 'ComptaOrion ERP'}`}>
                <i className="app-company-mark" aria-hidden="true" />
                {entreprise?.nom || 'ComptaOrion ERP'}
              </span>
            </div>
          </div>

          <div className="app-topbar-actions">
            {installPrompt && (
              <button
                type="button"
                className="app-install-button"
                onClick={handleInstall}
                aria-label="Installer ComptaOrion sur cet appareil"
                title="Installer ComptaOrion"
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3v12" />
                  <path d="m7 10 5 5 5-5" />
                  <path d="M4 21h16" />
                </svg>
                <span>Installer</span>
              </button>
            )}
            <a
              href={guideUrl}
              className="app-guide-link"
              target="_blank"
              rel="noreferrer"
              aria-label="Ouvrir le guide de test ComptaOrion dans un nouvel onglet"
              title="Guide de test"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 4.75A2.75 2.75 0 0 1 7.75 2H20v17H7.75A2.75 2.75 0 0 0 5 21.75z" />
                <path d="M5 5v16.75M9 6h7M9 10h7" />
              </svg>
              <span>Guide de test</span>
            </a>
            <div className="app-user-chip" title={user?.nom || user?.username || 'Utilisateur'}>
              <span className="app-user-avatar" aria-hidden="true">
                {(user?.nom || user?.username || 'U').trim().charAt(0).toUpperCase()}
              </span>
              <span className="app-user-name">{user?.nom || user?.username || 'Utilisateur'}</span>
            </div>
            <button type="button" className="app-logout-button" onClick={handleLogout}>
              <LogoutIcon />
              <span>Déconnexion</span>
            </button>
          </div>
        </header>

        <main className="app-content-scroll">
          <div className={`app-view-container${currentView === 'dashboard' ? ' is-dashboard-view' : ''}`}>
            <ModuleErrorBoundary key={currentView}>
              <Suspense fallback={<LazyModuleFallback />}>
                {renderView()}
              </Suspense>
            </ModuleErrorBoundary>
          </div>
        </main>
      </div>
    </div>
  );
}
