import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Pause,
  Play,
  RefreshCw,
  Send,
  Shield,
  Workflow
} from 'lucide-react';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  FriendlyErrorNotice,
  LoadingState,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { formatAutomationState, humanizeError } from '../../lib/friendlyErrors.js';
import N8nWorkflowsPanel from '../../components/operations/N8nWorkflowsPanel.jsx';

const WORKFLOW_CARDS = [
  {
    key: 'saveCallDetails',
    title: 'Save Customer Call Details',
    workflowName: 'M2W Realty | Sarvam AI Call Transcript to Lead Analysis',
    webhookPath: '/webhook/m2w-realty-call-ended',
    description: 'Automatically send completed call transcripts to n8n Cloud (Sarvam 105B) and save structured customer, lead, and call summaries into your CRM.',
    triggerHint: 'Runs whenever a phone call on +917971414478 finishes.'
  },
  {
    key: 'qualifyInterestedLeads',
    title: 'Qualify Interested Customers',
    workflowName: 'M2W Realty | Workflow B — Lead Qualification & Follow-up Queue',
    webhookPath: '/webhook/m2w-realty-lead-followup',
    description: 'Classify warm and highly interested property buyers, verify explicit WhatsApp consent & DNC guards, and route them to your sales follow-up queue.',
    triggerHint: 'Runs when an analysed call identifies interest or a callback request.'
  },
  {
    key: 'notifyTeamOnSiteVisit',
    title: 'Notify Team About Site Visits',
    workflowName: 'M2W Realty | Workflow C — Site Visit Request Verification',
    webhookPath: '/webhook/m2w-realty-site-visit',
    description: 'Send a team coordination alert whenever a caller asks to visit Bambora Farms.',
    triggerHint: 'Logs visit as Waiting for Confirmation — never auto-confirms unverified dates.'
  },
  {
    key: 'scheduleCustomerFollowups',
    title: 'Schedule Customer Follow-ups',
    workflowName: 'M2W Realty | Workflow B — Lead Qualification & Follow-up Queue',
    webhookPath: '/webhook/m2w-realty-lead-followup',
    description: 'Automatically create priority follow-up tasks and callback reminders when a customer requests a callback or human executive.',
    triggerHint: 'Runs when a call ends with a callback request or unanswered transfer.'
  },
  {
    key: 'trackCampaignResults',
    title: 'Track Campaign Results',
    workflowName: 'M2W Realty | Workflow D — Campaign Analytics & Outcome Callback',
    webhookPath: '/webhook/m2w-realty-campaign-analytics',
    description: 'Record batch campaign call outcomes, answered status, and follow-up telemetry automatically.',
    triggerHint: 'Runs when batch campaign dials complete.'
  }
];

export default function AutomationsPage({ uiMode = 'simple', user, onRefreshNotifications }) {
  const role = user?.role || 'agent';
  const isAdmin = role === 'admin';
  const canToggle = role === 'admin' || role === 'manager';

  const [settings, setSettings] = useState(null);
  const [statusData, setStatusData] = useState(null);
  const [events, setEvents] = useState([]);
  const [testResults, setTestResults] = useState({});
  const [busy, setBusy] = useState(true);
  const [actionBusy, setActionBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const load = async () => {
    setBusy(true);
    setErrorObj(null);
    try {
      const [sRes, iRes, eRes] = await Promise.all([
        apiFetch('/api/settings'),
        apiFetch('/api/integrations/status'),
        apiFetch('/api/events').catch(() => ({ events: [] }))
      ]);
      setSettings(sRes.settings);
      setStatusData(iRes);
      setEvents((eRes.events || []).slice(0, 20));
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleToggleWorkflow = async (key) => {
    if (!canToggle || !settings) return;
    setActionBusy(key);
    setErrorObj(null);
    setNotice(null);
    const cur = settings.automationPreferences?.[key] ?? true;
    try {
      const res = await apiFetch('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify({
          automationPreferences: {
            ...(settings.automationPreferences || {}),
            [key]: !cur
          }
        })
      });
      setSettings(res.settings);
      setNotice(`${!cur ? 'Enabled' : 'Paused'} automation setting cleanly.`);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setActionBusy('');
    }
  };

  const handleSafeTest = async (wf) => {
    setActionBusy(`test:${wf.key}`);
    setErrorObj(null);
    setNotice(null);
    try {
      const res = await apiFetch('/api/integrations/test-n8n', {
        method: 'POST',
        body: JSON.stringify({ workflowKey: wf.key })
      });
      setTestResults((p) => ({
        ...p,
        [wf.key]: {
          ok: Boolean(res.ok),
          state: res.executionState || (res.ok ? 'workflow_completed' : 'unreachable'),
          message: res.responseSummary || res.message || res.error || formatAutomationState(res.executionState)
        }
      }));
      await load();
    } catch (err) {
      const msg = err?.payload?.error || err?.message || 'Automation webhook not configured or offline.';
      const state = err?.payload?.executionState || 'unreachable';
      setTestResults((p) => ({
        ...p,
        [wf.key]: { ok: false, state, message: msg }
      }));
      await load();
    } finally {
      setActionBusy('');
    }
  };

  const handleVerifyAll = async () => {
    setActionBusy('verify-all');
    setErrorObj(null);
    setNotice(null);
    try {
      const res = await apiFetch('/api/n8n/verify-all', { method: 'POST', body: JSON.stringify({}) });
      const results = res.results || {};
      const nextTests = {};
      for (const [k, v] of Object.entries(results)) {
        nextTests[k] = {
          ok: Boolean(v.ok),
          state: v.executionState || (v.ok ? 'workflow_completed' : 'failed'),
          message: v.responseSummary || v.error || formatAutomationState(v.executionState)
        };
      }
      setTestResults(nextTests);
      await load();
      const verifiedCount = ['saveCallDetails', 'qualifyInterestedLeads', 'notifyTeamOnSiteVisit', 'trackCampaignResults']
        .filter((k) => results[k]?.ok).length;
      setNotice(`Synthetic payload verification completed: ${verifiedCount}/4 core n8n Cloud workflows verified live.`);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setActionBusy('');
    }
  };

  const handleRetryEvents = async () => {
    setActionBusy('retry');
    setErrorObj(null);
    try {
      const res = await apiFetch('/api/integrations/retry-events', { method: 'POST' });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice(`Retry complete: ${res.succeeded || 0} delivered, ${res.remaining || 0} still pending.`);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setActionBusy('');
    }
  };

  if (busy && !settings) return <LoadingState label="Loading follow-up automations..." />;

  const prefs = settings?.automationPreferences || {};
  const n8nConfigured = Boolean(statusData?.n8n?.productionUrlConfigured || statusData?.n8n?.followupWebhookConfigured);

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Follow-up Workflows"
        title="Automations"
        subtitle="Control what happens automatically after customer conversations finish."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {canToggle && (
              <button
                type="button"
                disabled={actionBusy === 'verify-all'}
                onClick={handleVerifyAll}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-50"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {actionBusy === 'verify-all' ? 'Verifying All...' : 'Verify All Workflows'}
              </button>
            )}
            {canToggle && (
              <button
                type="button"
                disabled={actionBusy === 'retry'}
                onClick={handleRetryEvents}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200 text-xs font-semibold disabled:opacity-50"
              >
                <Activity className="w-3.5 h-3.5" />
                {actionBusy === 'retry' ? 'Retrying...' : 'Retry Failed Operations'}
              </button>
            )}
            <button
              type="button"
              onClick={load}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh Status
            </button>
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      {!n8nConfigured && (
        <StatusNotice type="warning" title="External Follow-up Webhooks Not Connected Yet">
          Call details and leads are still saved directly inside your M2W Realty CRM. To trigger external n8n workflows (email/WhatsApp alerts), your Administrator should configure webhook URLs in Integrations.
        </StatusNotice>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {WORKFLOW_CARDS.map((wf) => {
          const enabled = prefs[wf.key] !== false;
          const wfHealth = statusData?.n8n?.workflows?.[wf.key];
          const isConfigured = Boolean(wfHealth?.configured);
          const isVerified = Boolean(wfHealth?.verified);
          const isInactiveInN8n = wfHealth?.executionState === 'workflow_not_active' || wfHealth?.lastHttpStatus === 404;
          const setupRequired = !isConfigured || !wfHealth?.usable || isInactiveInN8n;
          const canPauseOrEnable = !setupRequired && (isVerified || !enabled);
          const testRes = testResults[wf.key];

          let statusBadge;
          if (setupRequired) {
            statusBadge = (
              <StatusPill tone="amber">
                {isInactiveInN8n ? 'Setup Required (Inactive in n8n)' : 'Setup Required'}
              </StatusPill>
            );
          } else if (!enabled) {
            statusBadge = (
              <StatusPill tone="slate">
                <Pause className="w-3 h-3" /> Paused
              </StatusPill>
            );
          } else if (isVerified) {
            statusBadge = (
              <StatusPill tone="emerald">
                <CheckCircle2 className="w-3 h-3" /> Verified & Active
              </StatusPill>
            );
          } else {
            statusBadge = <StatusPill tone="amber">Unverified — Test Required</StatusPill>;
          }

          return (
            <Card key={wf.key}>
              <CardHeader
                title={wf.title}
                subtitle={wf.triggerHint}
                action={statusBadge}
              />
              <div className="p-5 space-y-3.5 text-xs">
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">{wf.description}</p>

                <div className="rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800 px-3 py-2 space-y-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Matched n8n Workflow:</span>
                    <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">{wf.workflowName}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-slate-500">Production Webhook Path:</span>
                    <span className="font-mono text-slate-700 dark:text-slate-300">{wf.webhookPath}</span>
                  </div>
                  {wfHealth?.lastTestedAt && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500">Latest Verification:</span>
                      <span className="text-slate-700 dark:text-slate-300">
                        {wfHealth.lastHttpStatus ? `HTTP ${wfHealth.lastHttpStatus} · ` : ''}
                        {formatDateTime(wfHealth.lastTestedAt)}
                      </span>
                    </div>
                  )}
                </div>

                {setupRequired && (
                  <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50/70 dark:bg-amber-950/30 dark:border-amber-900 text-[11px] text-amber-800 dark:text-amber-200">
                    {wfHealth?.reason || wfHealth?.lastError || 'Configure and activate this workflow in n8n Cloud to enable this automation.'}
                  </div>
                )}

                {!setupRequired && isVerified && wfHealth?.lastResultSummary && !testRes && (
                  <div className="p-2.5 rounded-lg border border-emerald-200 bg-emerald-50/70 dark:bg-emerald-950/30 dark:border-emerald-900 text-[11px] text-emerald-800 dark:text-emerald-200">
                    <strong>Verified Live:</strong> {wfHealth.lastResultSummary}
                  </div>
                )}

                {testRes && (
                  <div className={`p-2.5 rounded-lg border text-[11px] ${testRes.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'}`}>
                    <strong>{formatAutomationState(testRes.state)}:</strong> {testRes.message}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  {setupRequired ? (
                    <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                      Setup required in n8n Cloud before enabling
                    </span>
                  ) : !canPauseOrEnable ? (
                    <span className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                      Run synthetic verification test to confirm live status
                    </span>
                  ) : canToggle ? (
                    <button
                      type="button"
                      disabled={actionBusy === wf.key}
                      onClick={() => handleToggleWorkflow(wf.key)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-semibold ${
                        enabled
                          ? 'border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                      }`}
                    >
                      {enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                      {enabled ? 'Pause Automation' : 'Enable Automation'}
                    </button>
                  ) : (
                    <span className="text-[11px] text-slate-400">Managed by owner/admin</span>
                  )}

                  <button
                    type="button"
                    disabled={actionBusy === `test:${wf.key}`}
                    onClick={() => handleSafeTest(wf)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 disabled:opacity-40"
                  >
                    <Send className="w-3.5 h-3.5" />
                    {actionBusy === `test:${wf.key}` ? 'Verifying...' : 'Test Safely'}
                  </button>
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      {/* Live n8n Server Workflow Controls */}
      <N8nWorkflowsPanel user={user} onWorkflowsChanged={load} />

      {/* Admin Webhook & Event Retry Queue */}
      {isAdmin && (
        <CollapsibleSection
          title="Administrator Diagnostics: n8n Webhook Delivery & Retry Queue"
          subtitle="Inspect failed webhook syncs and trigger retries safely."
          badge={<StatusPill tone="indigo"><Shield className="w-3 h-3" /> Admin Only</StatusPill>}
          defaultOpen={uiMode === 'advanced'}
        >
          <div className="pt-3 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-slate-600 dark:text-slate-300">
                n8n Verified: <strong>{statusData?.n8n?.verified ? 'Yes' : 'Not Yet'}</strong>
                {statusData?.n8n?.lastError && <span className="text-rose-600 ml-2">({statusData.n8n.lastError})</span>}
              </div>
              <button
                type="button"
                disabled={actionBusy === 'retry'}
                onClick={handleRetryEvents}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold disabled:opacity-50"
              >
                <Activity className="w-3.5 h-3.5" /> Retry Pending Webhook Syncs
              </button>
            </div>

            {events.length === 0 ? (
              <div className="text-slate-500">No automation events logged yet.</div>
            ) : (
              <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900">
                {events.map((evt) => (
                  <div key={evt.eventId} className="p-2.5 flex items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-slate-800 dark:text-slate-100">{evt.eventType}</div>
                      <div className="text-[11px] text-slate-500">{evt.errorMessage || evt.status}</div>
                    </div>
                    <div className="text-right">
                      <StatusPill tone={evt.status === 'delivered' ? 'emerald' : 'amber'}>{evt.status}</StatusPill>
                      <div className="text-[10px] text-slate-400 mt-0.5">{formatDateTime(evt.createdAt)}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CollapsibleSection>
      )}
    </div>
  );
}

