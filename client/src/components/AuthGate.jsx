import { useState } from 'react';
import { AudioLines, KeyRound, ShieldCheck, Sparkles } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiFetch, setToken } from '../lib/api.js';
import { StatusNotice } from './UI.jsx';

export default function AuthGate({ authStatus, onAuthenticated }) {
  const hasUsers = Boolean(authStatus?.hasUsers);
  const allowDevAuth = Boolean(authStatus?.allowDevAuth);
  const allowPublicSetup = authStatus?.allowPublicSetup !== false;
  const setupRequiresToken = Boolean(authStatus?.setupRequiresToken);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isSetupFlow = !hasUsers && allowPublicSetup;

  const handleSubmit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const path = isSetupFlow ? '/api/auth/setup' : '/api/auth/login';
      const body = isSetupFlow
        ? { name, email, password, ...(setupRequiresToken ? { setupToken } : {}) }
        : { email, password };
      const res = await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
      setToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDevSession = async () => {
    setBusy(true);
    setError('');
    try {
      const res = await apiFetch('/api/auth/dev-session', { method: 'POST' });
      setToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-lg p-6 sm:p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 rounded-xl bg-teal-600 text-white grid place-items-center shadow-sm">
            <AudioLines className="w-5 h-5" />
          </div>
          <div>
            <div className="font-display font-bold text-lg text-slate-900 dark:text-white">M2W Realty</div>
            <div className="text-[11px] font-semibold tracking-wider text-teal-600 dark:text-teal-400 uppercase">
              AI Calling Studio
            </div>
          </div>
        </div>

        <h1 className="text-xl font-bold text-slate-900 dark:text-white">
          {isSetupFlow ? 'Create initial admin account' : 'Sign in to Studio'}
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-5">
          {isSetupFlow
            ? 'No hardcoded passwords exist. Create your administrator login below.'
            : 'Private APIs, CRM leads, and call transcripts are protected by JWT authentication.'}
        </p>

        {error && <div className="mb-4"><StatusNotice type="error">{error}</StatusNotice></div>}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          {isSetupFlow && (
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Full Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Sumit Thakur"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
          )}
          {isSetupFlow && setupRequiresToken && (
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Administrator Setup Token</label>
              <input
                type="password"
                required
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
                placeholder="Provided by ADMIN_SETUP_TOKEN env var"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Email</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@m2wrealty.com"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Password</label>
            <input
              type="password"
              required
              minLength={isSetupFlow ? 8 : 1}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={isSetupFlow ? 'Minimum 8 characters' : 'Enter password'}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold text-sm py-2.5 transition disabled:opacity-50"
          >
            <KeyRound className="w-4 h-4" />
            {busy ? 'Authenticating...' : isSetupFlow ? 'Create Admin & Continue' : 'Sign In'}
          </button>
        </form>

        <div className="mt-4 text-center">
          <Link to="/admin-password-reset" className="text-xs font-medium text-teal-700 hover:text-teal-800 dark:text-teal-300 dark:hover:text-teal-200">
            Have a one-time admin reset link?
          </Link>
        </div>

        {allowDevAuth && (
          <div className="mt-5 pt-5 border-t border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={handleDevSession}
              disabled={busy}
              className="w-full flex items-center justify-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 font-medium text-xs py-2.5 transition"
            >
              <Sparkles className="w-4 h-4 text-teal-600" />
              Continue with Local Dev JWT Session (Dev Mode Only)
            </button>
            <p className="flex items-center justify-center gap-1 text-[11px] text-slate-400 mt-2">
              <ShieldCheck className="w-3.5 h-3.5" />
              Disabled automatically when NODE_ENV=production
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

