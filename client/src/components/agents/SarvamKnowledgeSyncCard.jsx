import { useCallback, useEffect, useState } from 'react';
import { BookOpenCheck, CheckCircle2, CloudUpload, RefreshCw, ShieldAlert } from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import { Card, CardHeader, StatusNotice, StatusPill } from '../UI.jsx';

export default function SarvamKnowledgeSyncCard({ user, uiMode = 'simple' }) {
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/knowledge/sarvam');
      setStatus(res);
    } catch (err) {
      setErrMsg(humanizeError(err).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  const handleSyncToSarvam = async () => {
    if (!isAdmin) return;
    setSyncing(true);
    setErrMsg('');
    setNotice('');
    try {
      const res = await apiFetch('/api/knowledge/sarvam/sync', {
        method: 'POST',
        body: JSON.stringify({ attachToAgent: true })
      });
      setNotice(
        `Uploaded ${res.verifiedCount} Manager-approved fact(s) to Sarvam Knowledge Base (${res.fileStatus || 'uploaded'}) and linked to Bambora Farms Sales Agent draft. ${res.excludedCount} unverified/blocked fact(s) stayed protected locally.`
      );
      await loadStatus();
    } catch (err) {
      setErrMsg(humanizeError(err).message || err?.message || 'Unable to sync Knowledge Base to Sarvam.');
    } finally {
      setSyncing(false);
    }
  };

  const remote = status?.sarvam || {};
  const local = status?.localSummary || {};
  const lastSync = status?.lastSync || null;
  const connected = Boolean(remote.connected);

  return (
    <Card>
      <CardHeader
        title="Sarvam Knowledge Base Sync"
        subtitle="Sync ONLY Approved-for-Calls property facts into Sarvam Voice Agents. Unverified or disputed entries are never uploaded."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={connected ? 'emerald' : 'amber'}>
              {connected ? `${(remote.kbs || []).length} Sarvam KB(s)` : 'Sarvam SSO Needed'}
            </StatusPill>
            <button
              type="button"
              onClick={loadStatus}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={handleSyncToSarvam}
                disabled={syncing || !connected || (local.verifiedCount || 0) === 0}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white px-3.5 py-1.5 text-xs font-semibold shadow-xs disabled:opacity-45 disabled:cursor-not-allowed transition"
              >
                <CloudUpload className="w-3.5 h-3.5" />
                {syncing ? 'Uploading Approved Facts...' : 'Sync Approved Facts to Sarvam KB'}
              </button>
            )}
          </div>
        }
      />
      <div className="p-5 space-y-3 text-xs">
        {errMsg && <StatusNotice type="error">{errMsg}</StatusNotice>}
        {notice && <StatusNotice type="success">{notice}</StatusNotice>}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900 bg-emerald-50/50 dark:bg-emerald-950/20 p-3">
            <div className="flex items-center gap-1.5 font-semibold text-emerald-900 dark:text-emerald-200">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
              Eligible for Sarvam Upload
            </div>
            <div className="text-lg font-bold text-slate-900 dark:text-white mt-1">
              {local.verifiedCount ?? 0} Verified Fact(s)
            </div>
          </div>

          <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/20 p-3">
            <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
              <ShieldAlert className="w-3.5 h-3.5 text-amber-600" />
              Protected Locally (Never Sent)
            </div>
            <div className="text-lg font-bold text-slate-900 dark:text-white mt-1">
              {local.blockedOrPendingCount ?? 0} Pending / Blocked
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-3">
            <div className="flex items-center gap-1.5 font-semibold text-slate-800 dark:text-slate-200">
              <BookOpenCheck className="w-3.5 h-3.5 text-indigo-600" />
              Last Sarvam KB Sync
            </div>
            <div className="font-semibold text-slate-900 dark:text-white mt-1">
              {lastSync?.syncedAt ? formatDateTime(lastSync.syncedAt) : 'Not synced to Sarvam KB yet'}
            </div>
            {uiMode === 'advanced' && lastSync?.kbId && (
              <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                KB: {lastSync.kbId} ({lastSync.fileStatus})
              </div>
            )}
          </div>
        </div>

        {!connected && (
          <div className="text-[11px] text-amber-700 dark:text-amber-300">
            Connect your Sarvam Admin SSO account in <strong>Test &amp; Publish</strong> or <strong>Settings → Integrations</strong> to upload/manage remote Sarvam Knowledge Bases. Verified facts remain automatically injected into your agent prompt on Draft Upload either way.
          </div>
        )}
      </div>
    </Card>
  );
}

