import { Component, useCallback, useEffect, useRef, useState } from 'react';
import { BrowserRouter, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  AudioLines,
  BarChart3,
  Bell,
  Bot,
  CalendarCheck,
  CheckCircle2,
  ChevronRight,
  Disc,
  History,
  LogOut,
  Megaphone,
  Menu,
  Moon,
  PhoneCall,
  PhoneIncoming,
  PhoneOutgoing,
  Plug,
  RefreshCw,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
  Users,
  Workflow,
  X
} from 'lucide-react';
import AuthGate from './components/AuthGate.jsx';
import AdminPasswordResetGate from './components/AdminPasswordResetGate.jsx';
import { LoadingState } from './components/UI.jsx';
import { apiFetch, getToken, setToken, setUnauthorizedHandler } from './lib/api.js';
import { formatRoleLabel } from './lib/friendlyErrors.js';
import OverviewPage from './pages/OverviewPage.jsx';
import AgentsPage from './pages/AgentsPage.jsx';
import {
  CallDetailsPage,
  CallHistoryPage,
  CallRecordingsPage,
  InboundCallsPage,
  OutboundCallsPage
} from './pages/CallsChannelsPages.jsx';
import { AppointmentsPage, LeadsPage } from './pages/CrmPages.jsx';
import CampaignsPage from './pages/CampaignsPage.jsx';
import {
  AnalyticsPage,
  AutomationsPage,
  IntegrationsPage,
  SettingsPage
} from './pages/OperationsPages.jsx';

const PRIMARY_NAV = [
  { to: '/', label: 'Dashboard', icon: Activity, end: true },
  { to: '/agents', label: 'AI Assistant', icon: Bot }
];

const CALLS_NAV = [
  { to: '/inbound', label: 'Incoming Calls', icon: PhoneIncoming },
  { to: '/outbound', label: 'Make a Call', icon: PhoneOutgoing },
  { to: '/calls', label: 'Call History', icon: History },
  { to: '/recordings', label: 'Recordings', icon: Disc }
];

const BUSINESS_NAV = [
  { to: '/leads', label: 'Customers & Leads', icon: Users },
  { to: '/campaigns', label: 'Campaigns', icon: Megaphone, roles: ['admin', 'manager', 'agent'] },
  { to: '/appointments', label: 'Visits & Follow-ups', icon: CalendarCheck },
  { to: '/automations', label: 'Automations', icon: Workflow },
  { to: '/analytics', label: 'Reports', icon: BarChart3 },
  { to: '/settings', label: 'Settings', icon: Settings }
];

const ADMIN_TOOLS_NAV = [
  { to: '/integrations', label: 'System Health', icon: Plug, roles: ['admin'] }
];

function NavItemRow({ item, onClick }) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onClick}
      className={({ isActive }) =>
        `flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition ${
          isActive
            ? 'bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300 font-semibold'
            : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
        }`
      }
    >
      <item.icon className="w-4 h-4 shrink-0" />
      <span className="truncate">{item.label}</span>
    </NavLink>
  );
}

function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const [darkMode, setDarkMode] = useState(() => localStorage.getItem('m2w_theme') === 'dark');
  const [preferredMode, setPreferredMode] = useState(() => (
    localStorage.getItem('m2w_ui_mode') === 'advanced' ? 'advanced' : 'simple'
  ));
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [authBooting, setAuthBooting] = useState(true);
  const [bootError, setBootError] = useState('');
  const [authStatus, setAuthStatus] = useState(null);
  const [user, setUser] = useState(null);
  const [health, setHealth] = useState(null);
  const [telephonyStatus, setTelephonyStatus] = useState(null);
  const [integrationStatus, setIntegrationStatus] = useState(null);
  const [notificationsData, setNotificationsData] = useState({ notifications: [], unreadCount: 0 });
  const [openPopover, setOpenPopover] = useState(null); // 'health' | 'notifications' | null
  const popoverRef = useRef(null);

  const role = user?.role || 'agent';
  const isAdmin = role === 'admin';
  const uiMode = isAdmin && preferredMode === 'advanced' ? 'advanced' : 'simple';

  const handleSetUiMode = (nextMode) => {
    if (!isAdmin && nextMode === 'advanced') return;
    const normalized = nextMode === 'advanced' ? 'advanced' : 'simple';
    setPreferredMode(normalized);
    localStorage.setItem('m2w_ui_mode', normalized);
  };

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('m2w_theme', darkMode ? 'dark' : 'light');
  }, [darkMode]);

  useEffect(() => {
    const onOutside = (e) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target)) {
        setOpenPopover(null);
      }
    };
    document.addEventListener('mousedown', onOutside);
    return () => document.removeEventListener('mousedown', onOutside);
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const [h, tel] = await Promise.all([
        apiFetch('/api/health').catch(() => null),
        getToken() ? apiFetch('/api/telephony/status').catch(() => null) : Promise.resolve(null)
      ]);
      if (h) setHealth(h);
      if (tel) setTelephonyStatus(tel);
    } catch {
      setHealth(null);
    }
  }, []);

  const loadNotifications = useCallback(async () => {
    if (!getToken()) return;
    try {
      const data = await apiFetch('/api/notifications');
      setNotificationsData(data || { notifications: [], unreadCount: 0 });
    } catch {
      // keep silent in header
    }
  }, []);

  const loadIntegrationStatus = useCallback(async () => {
    if (!getToken()) return;
    try {
      const data = await apiFetch('/api/integrations/status');
      setIntegrationStatus(data || null);
    } catch {
      setIntegrationStatus(null);
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setAuthBooting(true);
    setBootError('');
    try {
      const [statusRes, healthRes] = await Promise.all([
        apiFetch('/api/auth/status', { retryOnNetworkError: true }),
        apiFetch('/api/health', { retryOnNetworkError: true }).catch(() => null)
      ]);
      if (!statusRes || typeof statusRes.hasUsers !== 'boolean') {
        throw new Error('The backend returned an invalid authentication status. Check the production API connection and try again.');
      }
      setAuthStatus(statusRes);
      setHealth(healthRes);

      if (getToken()) {
        try {
          const me = await apiFetch('/api/auth/me');
          setUser(me.user);
          const [tel, notif, integrations] = await Promise.all([
            apiFetch('/api/telephony/status').catch(() => null),
            apiFetch('/api/notifications').catch(() => ({ notifications: [], unreadCount: 0 })),
            apiFetch('/api/integrations/status').catch(() => null)
          ]);
          if (tel) setTelephonyStatus(tel);
          if (notif) setNotificationsData(notif);
          setIntegrationStatus(integrations);
        } catch {
          setToken('');
          setUser(null);
        }
      }
    } catch (err) {
      setBootError(err?.message || 'Unable to reach M2W Realty backend server.');
    } finally {
      setAuthBooting(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setTelephonyStatus(null);
      setIntegrationStatus(null);
      setNotificationsData({ notifications: [], unreadCount: 0 });
    });
    bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!user) return undefined;
    const pollMs = health?.dbInitializing
      ? 2_000
      : health?.dbMode === 'mongodb' && health?.dbVerified !== false && health?.dbWriteReadVerified !== false
        ? 25_000
        : 15_000;
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadHealth();
      loadNotifications();
    }, pollMs);
    const onFocus = () => {
      loadHealth();
      loadNotifications();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [user, health?.dbInitializing, health?.dbMode, health?.dbVerified, health?.dbWriteReadVerified, loadHealth, loadNotifications]);

  const logout = () => {
    setToken('');
    setUser(null);
    setOpenPopover(null);
  };

  if (authBooting) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 grid place-items-center">
        <LoadingState label="Initializing M2W Realty AI Calling Studio..." />
      </div>
    );
  }

  if (location.pathname === '/admin-password-reset') {
    return <AdminPasswordResetGate />;
  }

  if (bootError && !authStatus) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
        <div className="w-full max-w-md rounded-2xl border border-rose-200 dark:border-rose-900 bg-white dark:bg-slate-900 p-6 shadow-sm space-y-4">
          <div className="flex items-center gap-2.5 text-rose-700 dark:text-rose-300 font-bold text-base">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <span>Unable to reach M2W Realty server</span>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            The dashboard could not connect to the backend API ({bootError}). Please check that the API server is running and try again.
          </p>
          <button
            type="button"
            onClick={bootstrap}
            className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white font-semibold text-xs py-2.5 transition"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthGate
        authStatus={authStatus}
        onAuthenticated={(u) => {
          setUser(u);
          loadHealth();
          loadNotifications();
          loadIntegrationStatus();
        }}
      />
    );
  }

  const aiReady = Boolean(health?.sarvamConfigured && (telephonyStatus?.inboundActive || telephonyStatus?.outboundReady || health?.telephonyReady));
  const dbHealthy =
    health?.dbMode === 'mongodb' &&
    health?.dbVerified !== false &&
    health?.dbPingOk !== false &&
    health?.dbWriteReadVerified !== false;
  const needsAttention =
    !health?.sarvamConfigured ||
    !telephonyStatus?.outboundReady ||
    !dbHealthy ||
    health?.publicWebhookReady === false ||
    health?.crmRuntimeReady === false;
  const workflowChecks = Object.values(integrationStatus?.n8n?.workflows || {});
  const activeWorkflowCount = workflowChecks.filter((workflow) => workflow?.verified).length;
  const allWorkflowsReady = Boolean(
    workflowChecks.length > 0 &&
    activeWorkflowCount === workflowChecks.length &&
    !integrationStatus?.n8n?.setupRequired
  );
  const followUpWorkflowsReady = Boolean(
    integrationStatus?.n8n?.workflows?.qualifyInterestedLeads?.verified &&
    integrationStatus?.n8n?.workflows?.scheduleCustomerFollowups?.verified
  );
  const assistantPillTone = !health
    ? 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800'
    : !needsAttention && aiReady
      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
      : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800';
  const assistantPillLabel = !health
    ? 'AI Assistant: Offline'
    : !needsAttention && aiReady
      ? 'AI Assistant: Available'
      : 'AI Assistant: Needs Attention';

  const dataSyncStatus = health?.dataSyncStatus || (dbHealthy ? 'up_to_date' : 'needs_attention');
  const dataSyncStatusLabel = health?.dataSyncStatusLabel || (dbHealthy ? 'Up to Date' : 'Needs Attention');
  const dataSyncPillTone =
    dataSyncStatus === 'up_to_date'
      ? 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/50 dark:text-teal-300 dark:border-teal-800'
      : dataSyncStatus === 'updating'
        ? 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800'
        : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800';

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex">
      {/* Mobile Sidebar Overlay */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/50 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 flex flex-col transition-transform lg:static lg:translate-x-0 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-16 px-4 flex items-center justify-between border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-teal-600 text-white grid place-items-center shadow-xs">
              <AudioLines className="w-5 h-5" />
            </div>
            <div>
              <div className="text-sm font-bold tracking-tight text-slate-900 dark:text-white leading-tight">
                M2W Realty
              </div>
              <div className="text-[11px] font-medium text-teal-600 dark:text-teal-400">
                AI Calling Studio
              </div>
            </div>
          </div>
          <button
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-4" aria-label="Primary Navigation">
          <div className="space-y-1">
            {PRIMARY_NAV.map((item) => (
              <NavItemRow key={item.to} item={item} onClick={() => setMobileMenuOpen(false)} />
            ))}
          </div>

          <div className="space-y-1">
            <div className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Calls
            </div>
            {CALLS_NAV.map((item) => (
              <NavItemRow key={item.to} item={item} onClick={() => setMobileMenuOpen(false)} />
            ))}
          </div>

          <div className="space-y-1">
            <div className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400">
              Sales & Operations
            </div>
            {BUSINESS_NAV.map((item) => (
              <NavItemRow key={item.to} item={item} onClick={() => setMobileMenuOpen(false)} />
            ))}
          </div>

          {role === 'admin' && (
            <div className="space-y-1">
              <div className="px-3 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Super Admin
              </div>
              {ADMIN_TOOLS_NAV.filter((item) => !item.roles || item.roles.includes(role)).map((item) => (
                <NavItemRow key={item.to} item={item} onClick={() => setMobileMenuOpen(false)} />
              ))}
            </div>
          )}
        </nav>

        <div className="p-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
          <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900 dark:text-white truncate">{user.name}</span>
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 shrink-0">
                {formatRoleLabel(role)}
              </span>
            </div>
            <div className="text-[11px] text-slate-500 truncate mt-0.5">{user.email}</div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setDarkMode((d) => !d)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5 text-amber-500" /> : <Moon className="w-3.5 h-3.5" />}
              {darkMode ? 'Light' : 'Dark'}
            </button>
            <button
              onClick={logout}
              className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/40"
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="h-16 bg-white/95 dark:bg-slate-900/95 backdrop-blur border-b border-slate-200 dark:border-slate-800 px-4 lg:px-8 flex items-center justify-between gap-3 sticky top-0 z-30">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300"
              aria-label="Open navigation"
            >
              <Menu className="w-4 h-4" />
            </button>
            <div className="hidden sm:flex items-center gap-2.5 min-w-0">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate">
                M2W Realty | AI Calling Studio
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-medium text-slate-700 dark:text-slate-200">
                <PhoneCall className="w-3 h-3 text-teal-600" />
                Calling Number: +917971414478
              </span>
            </div>
          </div>

          <div ref={popoverRef} className="relative flex flex-wrap items-center gap-2 text-[11px]">
            {/* Data Sync Freshness Pill */}
            <button
              type="button"
              onClick={() => setOpenPopover((p) => (p === 'health' ? null : 'health'))}
              className={`hidden md:inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border font-semibold transition cursor-pointer ${dataSyncPillTone}`}
              title="CRM Data Sync Status"
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  dataSyncStatus === 'up_to_date'
                    ? 'bg-teal-500'
                    : dataSyncStatus === 'updating'
                      ? 'bg-sky-500 animate-pulse'
                      : 'bg-amber-500'
                }`}
              />
              <span>Data: {dataSyncStatusLabel}</span>
            </button>

            {/* Clickable AI Assistant Health Pill */}
            <button
              type="button"
              onClick={() => setOpenPopover((p) => (p === 'health' ? null : 'health'))}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full border font-semibold transition cursor-pointer ${assistantPillTone}`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${!health ? 'bg-rose-500' : !needsAttention && aiReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              <span>{assistantPillLabel}</span>
            </button>

            {/* Notifications Action Centre Bell */}
            <button
              type="button"
              onClick={() => {
                loadNotifications();
                setOpenPopover((p) => (p === 'notifications' ? null : 'notifications'));
              }}
              aria-label="Open notifications action centre"
              className="relative inline-flex items-center justify-center p-2 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Bell className="w-4 h-4" />
              {notificationsData.unreadCount > 0 && (
                <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-bold grid place-items-center">
                  {notificationsData.unreadCount > 9 ? '9+' : notificationsData.unreadCount}
                </span>
              )}
            </button>

            {/* Admin-only Simple / Advanced toggle */}
            {isAdmin && (
              <div
                className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100/80 dark:bg-slate-800 p-0.5"
                role="group"
                aria-label="Interface Mode"
              >
                <button
                  type="button"
                  onClick={() => handleSetUiMode('simple')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${
                    uiMode === 'simple'
                      ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <SlidersHorizontal className="w-3 h-3" />
                  Simple
                </button>
                <button
                  type="button"
                  onClick={() => handleSetUiMode('advanced')}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${
                    uiMode === 'advanced'
                      ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Shield className="w-3 h-3" />
                  Advanced
                </button>
              </div>
            )}

            {/* System Health Popover */}
            {openPopover === 'health' && (
              <div className="absolute right-0 top-12 w-80 sm:w-96 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl p-4 z-50 space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-sm text-slate-900 dark:text-white">System Status</div>
                  <button
                    type="button"
                    onClick={() => {
                      loadHealth();
                      loadIntegrationStatus();
                    }}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-700 dark:text-teal-400 hover:underline"
                  >
                    <RefreshCw className="w-3 h-3" /> Refresh
                  </button>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <span className="text-slate-600 dark:text-slate-300">AI Calling (+917971414478)</span>
                    <span className={`font-semibold ${aiReady ? 'text-emerald-600' : 'text-amber-600'}`}>
                      {aiReady
                        ? (telephonyStatus?.appVersion ? `Working (Live v${telephonyStatus.appVersion})` : 'Working')
                        : 'AI Calling Connection Needs Attention'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <div>
                      <div className="text-slate-600 dark:text-slate-300">Customer Data</div>
                      {health?.dbName && dbHealthy && uiMode === 'advanced' && (
                        <div className="text-[10px] text-slate-400">
                          {health.dbName}{health.dbLatencyMs != null ? ` · ${health.dbLatencyMs}ms ping` : ''}
                        </div>
                      )}
                    </div>
                    <span className={`font-semibold ${dbHealthy ? 'text-emerald-600' : 'text-amber-600'}`}>
                      {dbHealthy ? 'Connected (Database: MongoDB Connected)' : 'Customer Data Storage Issue'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <div>
                      <div className="text-slate-600 dark:text-slate-300">CRM Data Sync</div>
                      {health?.pendingEventsCount > 0 && (
                        <div className="text-[10px] text-slate-400">
                          {health.pendingEventsCount} pending event(s)
                        </div>
                      )}
                    </div>
                    <span
                      className={`font-semibold ${
                        dataSyncStatus === 'up_to_date'
                          ? 'text-emerald-600'
                          : dataSyncStatus === 'updating'
                            ? 'text-sky-600'
                            : 'text-amber-600'
                      }`}
                    >
                      {dataSyncStatusLabel}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <span className="text-slate-600 dark:text-slate-300">Follow-ups</span>
                    <span className={`font-semibold ${followUpWorkflowsReady ? 'text-emerald-600' : 'text-amber-600'}`}>
                      {followUpWorkflowsReady ? 'Working' : integrationStatus ? 'Workflow Inactive' : 'Checking'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <span className="text-slate-600 dark:text-slate-300">Automation</span>
                    <span className={`font-semibold ${allWorkflowsReady ? 'text-emerald-600' : 'text-amber-600'}`}>
                      {allWorkflowsReady
                        ? 'Working'
                        : integrationStatus
                          ? `${activeWorkflowCount}/${workflowChecks.length} active`
                          : health?.n8nConfigured
                            ? 'Checking'
                            : 'Needs Setup'}
                    </span>
                  </div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenPopover(null);
                      navigate('/integrations');
                    }}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold text-xs hover:opacity-90"
                  >
                    Open System Health (Admin Only)
                  </button>
                )}
              </div>
            )}

            {/* Notifications Action Centre Popover */}
            {openPopover === 'notifications' && (
              <div className="absolute right-0 top-12 w-80 sm:w-96 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xl overflow-hidden z-50 text-xs">
                <div className="px-4 py-3 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between">
                  <div>
                    <div className="font-semibold text-sm text-slate-900 dark:text-white">Action Centre</div>
                    <div className="text-[11px] text-slate-500">Items needing your team's review</div>
                  </div>
                  <button
                    type="button"
                    onClick={loadNotifications}
                    className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
                    title="Refresh alerts"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
                  {notificationsData.notifications.length === 0 ? (
                    <div className="p-6 text-center text-slate-500 space-y-1">
                      <CheckCircle2 className="w-6 h-6 text-emerald-500 mx-auto" />
                      <div className="font-semibold text-slate-800 dark:text-slate-200">All caught up</div>
                      <p className="text-[11px]">No pending site visits, handoffs, or system alerts.</p>
                    </div>
                  ) : (
                    notificationsData.notifications.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setOpenPopover(null);
                          navigate(item.route || '/');
                        }}
                        className="w-full text-left px-4 py-3 hover:bg-slate-50 dark:hover:bg-slate-800/60 flex items-start gap-3 transition"
                      >
                        <AlertTriangle
                          className={`w-4 h-4 shrink-0 mt-0.5 ${
                            item.severity === 'urgent'
                              ? 'text-rose-600'
                              : item.severity === 'warning'
                                ? 'text-amber-600'
                                : 'text-teal-600'
                          }`}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold text-slate-900 dark:text-white">{item.title}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5 line-clamp-2">{item.detail}</div>
                          <span className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-teal-700 dark:text-teal-400 mt-1">
                            {item.actionLabel} <ChevronRight className="w-3 h-3" />
                          </span>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-8 max-w-7xl w-full mx-auto">
          <Routes>
            <Route path="/" element={<OverviewPage health={health} telephonyStatus={telephonyStatus} notifications={notificationsData} uiMode={uiMode} user={user} />} />
            <Route
              path="/agents"
              element={
                <AgentsPage
                  sarvamConfigured={Boolean(health?.sarvamConfigured)}
                  telephonyReady={Boolean(health?.telephonyReady)}
                  uiMode={uiMode}
                  onChangeUiMode={handleSetUiMode}
                  user={user}
                />
              }
            />
            <Route path="/inbound" element={<InboundCallsPage health={health} telephonyStatus={telephonyStatus} uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/outbound" element={<OutboundCallsPage health={health} telephonyStatus={telephonyStatus} uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/campaigns" element={<CampaignsPage health={health} telephonyStatus={telephonyStatus} uiMode={uiMode} user={user} />} />
            <Route path="/leads" element={<LeadsPage uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/calls" element={<CallHistoryPage uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/calls/:id" element={<CallDetailsPage uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/recordings" element={<CallRecordingsPage uiMode={uiMode} user={user} />} />
            <Route path="/appointments" element={<AppointmentsPage uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/automations" element={<AutomationsPage health={health} uiMode={uiMode} user={user} onRefreshNotifications={loadNotifications} />} />
            <Route path="/analytics" element={<AnalyticsPage uiMode={uiMode} user={user} />} />
            <Route path="/integrations" element={<IntegrationsPage onRefreshHealth={() => { loadHealth(); loadNotifications(); loadIntegrationStatus(); }} uiMode={uiMode} user={user} />} />
            <Route
              path="/settings"
              element={
                <SettingsPage
                  darkMode={darkMode}
                  onToggleDarkMode={() => setDarkMode((d) => !d)}
                  uiMode={uiMode}
                  user={user}
                  health={health}
                />
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

class PageErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, message: error?.message || 'Unexpected display error.' };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="rounded-2xl border border-rose-200 dark:border-rose-900 bg-rose-50/80 dark:bg-rose-950/30 p-6 space-y-3 text-sm">
          <h2 className="text-base font-bold text-rose-900 dark:text-rose-200">
            This screen needs a quick refresh
          </h2>
          <p className="text-xs text-rose-800 dark:text-rose-300 leading-relaxed">
            A recent update changed page files while this tab was open ({this.state.message}). Reloading will load the latest version safely without affecting your data.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <BrowserRouter>
      <PageErrorBoundary>
        <AppShell />
      </PageErrorBoundary>
    </BrowserRouter>
  );
}
