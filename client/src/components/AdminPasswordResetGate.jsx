import { useEffect, useState } from 'react';
import { AudioLines, KeyRound, ShieldCheck } from 'lucide-react';
import { Link } from 'react-router-dom';
import { apiFetch } from '../lib/api.js';

export default function AdminPasswordResetGate() {
  const [resetToken, setResetToken] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [complete, setComplete] = useState(false);

  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const token = fragment.get('token') || '';
    if (token) {
      setResetToken(token);
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
    }

    apiFetch('/api/auth/admin-reset/status', { retryOnNetworkError: false })
      .then((status) => {
        setEnabled(Boolean(status.enabled));
        setAdminEmail(String(status.adminEmail || ''));
      })
      .catch(() => setError('Could not verify the one-time reset link. Reload this page and try again.'))
      .finally(() => setLoading(false));
  }, []);

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError('');
    if (!resetToken) {
      setError('The one-time reset link is missing. Open the reset link again.');
      return;
    }
    if (password.length < 12) {
      setError('Choose a new password with at least 12 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('The passwords do not match.');
      return;
    }

    setBusy(true);
    try {
      await apiFetch('/api/auth/admin-reset', {
        method: 'POST',
        retryOnNetworkError: false,
        headers: { 'X-Admin-Password-Reset-Token': resetToken },
        body: JSON.stringify({ password })
      });
      setResetToken('');
      setPassword('');
      setConfirmPassword('');
      setComplete(true);
    } catch (requestError) {
      setError(requestError.message || 'The one-time reset could not be completed.');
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
            <div className="text-[11px] font-semibold tracking-wider text-teal-600 dark:text-teal-400 uppercase">AI Calling Studio</div>
          </div>
        </div>

        <h1 className="text-xl font-bold text-slate-900 dark:text-white">Reset administrator password</h1>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 mb-5">
          {adminEmail ? `One-time reset for ${adminEmail}.` : 'One-time reset for the configured administrator account.'}
          {' '}Choose a new password that has not been shared in chat.
        </p>

        {error && <div role="alert" className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">{error}</div>}

        {loading ? (
          <p className="text-sm text-slate-500 dark:text-slate-400">Checking reset link…</p>
        ) : complete ? (
          <div className="space-y-4">
            <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
              Password updated. Sign in with your new password.
            </div>
            <Link to="/" className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold text-sm py-2.5 transition">
              Return to sign in
            </Link>
          </div>
        ) : !enabled ? (
          <div className="space-y-4">
            <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              This one-time reset is unavailable or has expired. Request a new reset link.
            </div>
            <Link to="/" className="w-full inline-flex items-center justify-center rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-medium text-sm py-2.5 transition">
              Return to sign in
            </Link>
          </div>
        ) : !resetToken ? (
          <div className="space-y-4">
            <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              Open the one-time reset link again to continue.
            </div>
            <Link to="/" className="w-full inline-flex items-center justify-center rounded-lg border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-medium text-sm py-2.5 transition">
              Return to sign in
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3.5">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">New password</label>
              <input
                type="password"
                required
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="At least 12 characters"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Confirm new password</label>
              <input
                type="password"
                required
                minLength={12}
                maxLength={128}
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                placeholder="Enter it again"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
              />
            </div>
            <button
              type="submit"
              disabled={busy || !resetToken}
              className="w-full flex items-center justify-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold text-sm py-2.5 transition disabled:opacity-50"
            >
              <KeyRound className="w-4 h-4" />
              {busy ? 'Updating password…' : 'Set new password'}
            </button>
            <p className="flex items-center justify-center gap-1 text-[11px] text-slate-400">
              <ShieldCheck className="w-3.5 h-3.5" />
              This reset token works once and expires automatically.
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
