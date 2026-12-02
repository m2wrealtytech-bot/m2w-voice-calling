import { useCallback, useEffect, useState } from 'react';
import { Activity, AlertCircle, CheckCircle2, KeyRound, PauseCircle, PlayCircle, RefreshCw, Sparkles, Workflow } from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { Card, CardHeader, StatusNotice, StatusPill } from '../UI.jsx';

export default function N8nWorkflowsPanel({ user, onWorkflowsChanged }) {
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [togglingId, setTogglingId] = useState('');
  const [savingApi, setSavingApi] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [apiUrlInput, setApiUrlInput] = useState('https://m2wrealty.app.n8n.cloud');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [msg, setMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const loadWorkflows = useCallback(async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const res = await apiFetch('/api/n8n/workflows');
      setData(res);
      if (res?.apiHostUrl) {
        setApiUrlInput(res.apiHostUrl);
      }
    } catch (err) {
      setErrMsg(err?.message || 'Unable to inspect n8n workflows.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkflows();
  }, [loadWorkflows]);

  const handleSaveApiConfig = async (e) => {
    e.preventDefault();
    if (!isAdmin) return;
    setSavingApi(true);
    setMsg('');
    setErrMsg('');
    try {
      const res = await apiFetch('/api/n8n/config', {
        method: 'POST',
        body: JSON.stringify({
          n8nApiUrl: apiUrlInput.trim(),
          ...(apiKeyInput.trim() ? { n8nApiKey: apiKeyInput.trim() } : {})
        })
      });
      setApiKeyInput('');
      setMsg(res.message || 'Saved n8n REST API settings on server.');
      await loadWorkflows();
      if (onWorkflowsChanged) onWorkflowsChanged();
    } catch (err) {
      setErrMsg(err?.message || 'Unable to save n8n API settings.');
    } finally {
      setSavingApi(false);
    }
  };

  const handleSyncAndProvision = async () => {
    if (!isAdmin) return;
    setSyncingAll(true);
    setMsg('');
    setErrMsg('');
    try {
      const res = await apiFetch('/api/n8n/sync-workflows', {
        method: 'POST',
        body: JSON.stringify({ activate: true })
      });
      setMsg(
        `Synced n8n Cloud workflows: ${res.matched?.length || 0} matched, ${res.created?.length || 0} created, ${res.activated?.length || 0} activated.`
      );
      await loadWorkflows();
      if (onWorkflowsChanged) onWorkflowsChanged();
    } catch (err) {
      setErrMsg(err?.payload?.error || err?.message || 'Unable to provision workflows via n8n REST API.');
    } finally {
      setSyncingAll(false);
    }
  };

  const handleToggleWorkflow = async (wf) => {
    if (!isAdmin) return;
    setTogglingId(wf.id);
    setMsg('');
    setErrMsg('');
    try {
      const res = await apiFetch(`/api/n8n/workflows/${encodeURIComponent(wf.id)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ active: !wf.active })
      });
      setMsg(`Workflow "${res.workflow?.name || wf.name}" is now ${res.workflow?.active ? 'Active' : 'Paused'} in n8n.`);
      await loadWorkflows();
      if (onWorkflowsChanged) onWorkflowsChanged();
    } catch (err) {
      setErrMsg(err?.message || 'Unable to update workflow state in n8n.');
    } finally {
      setTogglingId('');
    }
  };

  const apiConfigured = Boolean(data?.apiConfigured);
  const workflows = Array.isArray(data?.workflows) ? data.workflows : [];
  const executions = Array.isArray(data?.executions) ? data.executions : [];
  const localTemplates = Array.isArray(data?.localTemplates) ? data.localTemplates : [];
  const configuredWebhooks = data?.configuredWebhooks || {};

  return (
    <Card>
      <CardHeader
        title="n8n Cloud Workflows & Execution History"
        subtitle={`Workspace: ${data?.apiHostUrl || 'https://m2wrealty.app.n8n.cloud'} · Manage and verify workflows directly inside M2W Realty CRM`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={apiConfigured ? (data?.ok ? 'emerald' : 'amber') : 'amber'}>
              {apiConfigured ? (data?.ok ? `${workflows.length} Live Workflow(s)` : 'API Key Rejected') : 'Webhook Mode (API Key Optional)'}
            </StatusPill>
            {isAdmin && apiConfigured && data?.ok && (
              <button
                type="button"
                onClick={handleSyncAndProvision}
                disabled={syncingAll}
                className="inline-flex items-center gap-1 rounded-lg bg-teal-600 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-teal-700 disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {syncingAll ? 'Syncing n8n Cloud...' : 'Create Missing & Activate All'}
              </button>
            )}
            <button
              type="button"
              onClick={loadWorkflows}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      <div className="p-5 space-y-4 text-xs">
        {errMsg && <StatusNotice type="error">{errMsg}</StatusNotice>}
        {msg && <StatusNotice type="success">{msg}</StatusNotice>}

        {/* Discovered M2W Realty Workflow Mapping */}
        {localTemplates.length > 0 && (
          <div className="space-y-2">
            <div className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <Workflow className="w-3.5 h-3.5 text-teal-600" />
              Discovered M2W Realty Workflow Definitions & Production Webhook Status
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              {localTemplates.map((tpl) => {
                const primaryKey = tpl.matchedCrmKeys?.[0] || 'saveCallDetails';
                const whState = configuredWebhooks[primaryKey];
                const isVerified = Boolean(whState?.verified);
                const isInactive404 = whState?.executionState === 'workflow_not_active' || whState?.lastHttpStatus === 404;
                return (
                  <div key={tpl.file} className="p-3 flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-semibold text-slate-900 dark:text-white">{tpl.name}</div>
                      <div className="text-[11px] text-slate-500 font-mono truncate">
                        POST {whState?.webhookUrl || tpl.productionUrl || `/webhook/${tpl.webhookPath}`}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {isVerified ? (
                        <StatusPill tone="emerald">
                          <CheckCircle2 className="w-3 h-3" /> Verified (HTTP {whState.lastHttpStatus || 200})
                        </StatusPill>
                      ) : isInactive404 ? (
                        <StatusPill tone="amber">Inactive in n8n Cloud (HTTP 404)</StatusPill>
                      ) : (
                        <StatusPill tone="amber">Unverified</StatusPill>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {!apiConfigured ? (
          <div className="rounded-xl border border-amber-200 dark:border-amber-900 bg-amber-50/50 dark:bg-amber-950/20 p-4 text-amber-900 dark:text-amber-200 space-y-3">
            <div className="font-semibold flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
              Webhook-Only Mode Active — Remote Workflow API Key Not Configured
            </div>
            <p className="text-[11px] leading-relaxed">
              Your primary <strong>Save Customer Call Details</strong> workflow on <span className="font-mono">https://m2wrealty.app.n8n.cloud/webhook/m2w-realty-call-ended</span> works directly over authenticated HTTPS webhooks. To list, create, activate, or pause the remaining 3 workflows directly from this CRM without opening n8n Cloud, paste your n8n Public REST API key below (stored server-side only).
            </p>
            {isAdmin && (
              <form onSubmit={handleSaveApiConfig} className="grid grid-cols-1 md:grid-cols-3 gap-2 pt-1">
                <input
                  type="url"
                  value={apiUrlInput}
                  onChange={(e) => setApiUrlInput(e.target.value)}
                  placeholder="https://m2wrealty.app.n8n.cloud"
                  className="px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 font-mono text-xs"
                />
                <input
                  type="password"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                  placeholder="Paste n8n API Key (server-side only)"
                  className="px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 font-mono text-xs"
                />
                <button
                  type="submit"
                  disabled={savingApi || !apiKeyInput.trim()}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold disabled:opacity-50"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  {savingApi ? 'Connecting...' : 'Connect n8n Cloud API'}
                </button>
              </form>
            )}
          </div>
        ) : !data?.ok ? (
          <StatusNotice type="warning" title="n8n REST API Could Not Connect">
            {data?.error || 'Verify N8N_API_URL and N8N_API_KEY in server/.env.'}
          </StatusNotice>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-2">
              <div className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                <Workflow className="w-3.5 h-3.5 text-teal-600" />
                Live n8n Cloud Workflows ({workflows.length})
              </div>
              {workflows.length === 0 ? (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-slate-500">
                  No workflows returned by n8n REST API.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                  {workflows.map((wf) => (
                    <div key={wf.id} className="p-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900 dark:text-white truncate">{wf.name}</div>
                        <div className="text-[11px] text-slate-500 font-mono">
                          ID: {wf.id}{wf.webhookPaths?.length ? ` · /webhook/${wf.webhookPaths[0]}` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <StatusPill tone={wf.active ? 'emerald' : 'slate'}>
                          {wf.active ? 'Active' : 'Paused'}
                        </StatusPill>
                        {isAdmin && (
                          <button
                            type="button"
                            disabled={togglingId === wf.id}
                            onClick={() => handleToggleWorkflow(wf)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                          >
                            {wf.active ? <PauseCircle className="w-3.5 h-3.5" /> : <PlayCircle className="w-3.5 h-3.5" />}
                            {togglingId === wf.id ? 'Updating...' : wf.active ? 'Pause' : 'Activate'}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-indigo-600" />
                Recent n8n Executions ({executions.length})
              </div>
              {executions.length === 0 ? (
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 text-slate-500">
                  No recent executions reported by n8n API.
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                  {executions.map((ex) => (
                    <div key={ex.id} className="p-2.5 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-800 dark:text-slate-100 truncate">
                          {ex.workflowName || `Workflow ${ex.workflowId || ex.id}`}
                        </div>
                        <div className="text-[10px] text-slate-400">{formatDateTime(ex.startedAt)}</div>
                      </div>
                      <StatusPill tone={ex.status === 'success' ? 'emerald' : ex.status === 'error' ? 'rose' : 'amber'}>
                        <CheckCircle2 className="w-3 h-3" /> {ex.status}
                      </StatusPill>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

