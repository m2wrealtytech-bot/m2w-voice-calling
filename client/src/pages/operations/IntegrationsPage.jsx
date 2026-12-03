import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Database,
  MessageSquareOff,
  PhoneCall,
  RefreshCw,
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
import { consumeSarvamOAuthQuerySignal, humanizeError } from '../../lib/friendlyErrors.js';
import SarvamOAuthCard from '../../components/agents/SarvamOAuthCard.jsx';
import SarvamVerificationPanel from '../../components/operations/SarvamVerificationPanel.jsx';

export default function IntegrationsPage({ onRefreshHealth, uiMode = 'simple', user }) {
  const isAdmin = user?.role === 'admin';
  const [status, setStatus] = useState(null);
  const [events, setEvents] = useState([]);
  const [busy, setBusy] = useState(true);
  const [testBusy, setTestBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const load = useCallback(async () => {
    setBusy(true);
    setErrorObj(null);
    try {
      const [s, e] = await Promise.all([
        apiFetch('/api/integrations/status'),
        apiFetch('/api/events').catch(() => ({ events: [] }))
      ]);
      setStatus(s);
      setEvents((e.events || []).slice(0, 15));
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleOAuthChange = useCallback(() => {
    load();
    if (onRefreshHealth) onRefreshHealth();
  }, [load, onRefreshHealth]);

  useEffect(() => {
    if (isAdmin) {
      const oauthSignal = consumeSarvamOAuthQuerySignal();
      if (oauthSignal && window.opener && !window.opener.closed) {
        try {
          window.close();
          return;
        } catch {
          // Continue in current window if popup close is blocked
        }
      }
      if (oauthSignal) {
        if (oauthSignal.ok) {
          setNotice({ type: 'success', text: 'Sarvam publishing account connected successfully.' });
        } else {
          setErrorObj(humanizeError({ message: oauthSignal.reason || 'Sarvam authorization failed.', code: 'SARVAM_SSO_REQUIRED' }));
        }
      }
      load();
    } else {
      setBusy(false);
    }
  }, [isAdmin]);

  if (!isAdmin) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Restricted Technical Area"
          title="Integrations"
          subtitle="API keys, phone line verification, database diagnostics, and webhook setup are restricted to Technical Administrators."
        />
        <StatusNotice type="info" title="Administrator Access Required">
          Your role does not require managing server integrations. Contact your M2W Realty Technical Administrator if calling or automation status shows a warning.
        </StatusNotice>
      </div>
    );
  }

  const runAction = async (key, endpoint, label) => {
    setTestBusy(key);
    setNotice(null);
    setErrorObj(null);
    try {
      const res = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify({}) });
      await load();
      if (onRefreshHealth) onRefreshHealth();
      setNotice({
        type: res.ok === false || res.connected === false ? 'warning' : 'success',
        text: res.message || `${label} check finished cleanly.`
      });
    } catch (err) {
      await load();
      if (onRefreshHealth) onRefreshHealth();
      setErrorObj(humanizeError(err));
    } finally {
      setTestBusy('');
    }
  };

  if (busy && !status) return <LoadingState label="Inspecting M2W Realty system integrations..." />;

  const dbConnected = status?.database?.mode === 'mongodb' && status?.database?.verified !== false && status?.database?.pingOk !== false;
  const telReady = Boolean(status?.telephony?.outboundReady);
  const inboundActive = Boolean(status?.telephony?.inboundActive);
  const syncHealth = status?.dataSyncHealth || null;
  const syncTone =
    syncHealth?.status === 'up_to_date'
      ? 'emerald'
      : syncHealth?.status === 'updating'
        ? 'sky'
        : 'amber';

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Technical Administration"
        title="Integrations & Connection Health"
        subtitle="Honest real-time health for Sarvam Voice Agents (+917971414478), MongoDB storage, and n8n automations."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={testBusy === 'sync-missing'}
              onClick={() => runAction('sync-missing', '/api/integrations/sync-missing-records', 'CRM & Provider Data Sync')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${testBusy === 'sync-missing' ? 'animate-spin' : ''}`} />
              {testBusy === 'sync-missing' ? 'Syncing Records...' : 'Sync Missing Records'}
            </button>
            <button
              type="button"
              onClick={load}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh All
            </button>
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type={notice.type}>{notice.text}</StatusNotice>}

      {/* Unified Data Sync & Freshness Health Monitor */}
      <Card>
        <CardHeader
          title="CRM Data Sync & Freshness Health"
          subtitle={
            syncHealth?.statusReason ||
            'End-to-end synchronization across Sarvam Voice Agents, MongoDB Atlas, local backup, and n8n webhooks.'
          }
          action={
            <div className="flex items-center gap-2">
              <StatusPill tone={syncTone}>
                {syncHealth?.statusLabel || (dbConnected ? 'Up to Date' : 'Needs Attention')}
              </StatusPill>
              <button
                type="button"
                disabled={testBusy === 'sync-missing'}
                onClick={() => runAction('sync-missing', '/api/integrations/sync-missing-records', 'CRM & Provider Data Sync')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 text-white text-xs font-semibold hover:bg-teal-700 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testBusy === 'sync-missing' ? 'animate-spin' : ''}`} />
                {testBusy === 'sync-missing' ? 'Syncing...' : 'Sync Missing Records'}
              </button>
            </div>
          }
        />
        <div className="p-5 space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Last Sarvam event received</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.lastSarvamEventAt ? formatDateTime(syncHealth.lastSarvamEventAt) : '—'}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Last provider reconciliation</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.lastProviderReconciliationAt ? formatDateTime(syncHealth.lastProviderReconciliationAt) : '—'}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Last MongoDB successful write</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.lastMongoWriteAt ? formatDateTime(syncHealth.lastMongoWriteAt) : '—'}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Last local backup write</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.lastLocalBackupWriteAt ? formatDateTime(syncHealth.lastLocalBackupWriteAt) : '—'}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Last n8n webhook success</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.lastN8nWebhookSuccessAt ? formatDateTime(syncHealth.lastN8nWebhookSuccessAt) : '—'}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Latest CRM-visible call</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.latestCrmCallAt ? formatDateTime(syncHealth.latestCrmCallAt) : '—'}
              </div>
              {syncHealth?.latestCrmCallId && (
                <div className="text-[10px] font-mono text-slate-500 truncate">
                  {syncHealth.latestCrmCallId} ({syncHealth.totalCallsCount || 0} calls · {syncHealth.totalLeadsCount || 0} leads)
                </div>
              )}
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Pending events</div>
              <div className="font-semibold text-slate-900 dark:text-white">
                {syncHealth?.pendingEventsCount ?? 0}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/50 space-y-1">
              <div className="text-[11px] font-medium text-slate-500">Failed events</div>
              <div className={`font-semibold ${(syncHealth?.failedEventsCount || 0) > 0 ? 'text-rose-600' : 'text-slate-900 dark:text-white'}`}>
                {syncHealth?.failedEventsCount ?? 0}
              </div>
            </div>
          </div>
        </div>
      </Card>

      <SarvamOAuthCard
        user={user}
        returnPath="/integrations"
        mcpAuth={status?.mcpAuth || null}
        onAuthChange={handleOAuthChange}
      />

      <SarvamVerificationPanel
        status={status}
        testBusy={testBusy}
        uiMode={uiMode}
        onVerifyAll={() => runAction('voice', '/api/integrations/verify-sarvam-voice', 'Sarvam Voice Agents')}
        onSyncWebhooks={() => runAction('webhook_sync', '/api/integrations/sync-sarvam-webhooks', 'Sarvam Webhook Sync')}
      />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Card 1: Phone Line & Voice Agents */}
        <Card>
          <CardHeader
            title="AI Calling Service (+917971414478)"
            subtitle="Sarvam Voice Agents & Vobiz managed telephony"
            action={
              <StatusPill tone={inboundActive && telReady ? 'emerald' : 'amber'}>
                {inboundActive && telReady ? 'Ready' : 'Needs Check'}
              </StatusPill>
            }
          />
          <div className="p-5 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Incoming Line</span>
              <span className="font-semibold">{inboundActive ? `Active (v${status?.samvaad?.appVersion ?? '?'})` : 'Unverified'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">Outgoing Calling</span>
              <span className="font-semibold">{telReady ? 'Ready' : 'Not Verified'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-500">AI Speech & Analysis API</span>
              <span className="font-semibold">{status?.sarvam?.configured ? (status.sarvam.verified ? 'Connected' : 'Key Present') : 'Missing Key'}</span>
            </div>
            <div className="flex flex-wrap gap-2 pt-2">
              <button
                type="button"
                disabled={testBusy === 'voice'}
                onClick={() => runAction('voice', '/api/integrations/verify-sarvam-voice', 'Sarvam Voice Agents')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 text-white font-semibold hover:bg-teal-700 disabled:opacity-50"
              >
                <PhoneCall className="w-3.5 h-3.5" />
                {testBusy === 'voice' ? 'Verifying...' : 'Verify Calling Line'}
              </button>
              <button
                type="button"
                disabled={testBusy === 'sarvam'}
                onClick={() => runAction('sarvam', '/api/integrations/test-sarvam', 'Sarvam AI Models')}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold hover:bg-slate-50"
              >
                {testBusy === 'sarvam' ? 'Testing...' : 'Test AI Model'}
              </button>
            </div>
          </div>
        </Card>

        {/* Card 2: Customer Database */}
        <Card>
          <CardHeader
            title="Customer Database Storage"
            subtitle="Verified MongoDB connectivity vs local JSON backup"
            action={
              <StatusPill tone={dbConnected ? 'emerald' : 'amber'}>
                {dbConnected ? 'MongoDB Connected' : 'Local Backup'}
              </StatusPill>
            }
          />
          <div className="p-5 space-y-3 text-xs">
            <div className="flex items-start gap-2.5">
              <Database className={`w-4 h-4 mt-0.5 ${dbConnected ? 'text-emerald-600' : 'text-amber-600'}`} />
              <div className="space-y-1">
                <div className="font-semibold text-slate-900 dark:text-white">
                  {dbConnected ? 'Database: MongoDB Connected' : 'Using Local JSON Storage Fallback'}
                </div>
                <p className="text-slate-500 leading-relaxed">
                  {dbConnected
                    ? `All customers, leads, calls, transcripts, appointments, and script versions save permanently to ${status?.database?.databaseName || 'MongoDB'}.`
                    : `${status?.database?.summary || status?.database?.mongoError || 'MongoDB connection is currently offline.'}${status?.database?.actionHint ? ` ${status.database.actionHint}` : ''} Local backup storage keeps CRM records safe until MongoDB reconnects.`}
                </p>
                {status?.database?.targetHost && (
                  <p className="text-[11px] text-slate-400">
                    Cluster: {status.database.targetHost} · DB: {status.database.databaseName || 'default'}
                    {dbConnected && status?.database?.lastPingLatencyMs != null ? ` · Ping: ${status.database.lastPingLatencyMs}ms` : ''}
                    {dbConnected && status?.database?.writeReadVerified ? ' · Read/Write Verified' : ''}
                  </p>
                )}
              </div>
            </div>
            <div className="pt-1 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={testBusy === 'mongodb'}
                onClick={() => runAction('mongodb', '/api/integrations/check-mongodb', 'MongoDB Atlas Connection')}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
              >
                {testBusy === 'mongodb'
                  ? 'Testing Ping & Sync...'
                  : dbConnected
                    ? 'Verify Live MongoDB Ping'
                    : 'Test, Sync & Reconnect MongoDB'}
              </button>
              {!dbConnected && status?.database?.reconnectAttempts > 0 && (
                <span className="text-[11px] text-slate-400">
                  Auto-reconnect attempts: {status.database.reconnectAttempts}
                </span>
              )}
            </div>
          </div>
        </Card>

        {/* Card 3: Follow-up Automations (n8n) */}
        <Card>
          <CardHeader
            title="Follow-up Automations (n8n)"
            subtitle="Webhook delivery to local or cloud n8n"
            action={
              <StatusPill tone={status?.n8n?.verified ? 'emerald' : 'amber'}>
                {status?.n8n?.verified ? 'Verified' : status?.n8n?.productionUrlConfigured ? 'Unverified' : 'Not Configured'}
              </StatusPill>
            }
          />
          <div className="p-5 space-y-3 text-xs">
            <div className="flex items-start gap-2.5">
              <Workflow className="w-4 h-4 mt-0.5 text-teal-600" />
              <div>
                <div className="font-semibold text-slate-900 dark:text-white">
                  {status?.n8n?.productionUrlConfigured ? 'Webhook URL Configured' : 'Webhook URL Empty in server/.env'}
                </div>
                {status?.n8n?.lastError && (
                  <p className="text-rose-600 mt-1">{status.n8n.lastError}</p>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                disabled={testBusy === 'n8n'}
                onClick={() => runAction('n8n', '/api/integrations/test-n8n', 'n8n Webhook')}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold hover:bg-slate-50 disabled:opacity-50"
              >
                {testBusy === 'n8n' ? 'Checking...' : 'Test Automation Webhook'}
              </button>
              <button
                type="button"
                disabled={testBusy === 'retry'}
                onClick={() => runAction('retry', '/api/integrations/retry-events', 'Pending Event Retry')}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold hover:bg-slate-50 disabled:opacity-50"
              >
                Retry Pending Syncs ({status?.samvaad?.retryPendingEventsCount || 0})
              </button>
            </div>
          </div>
        </Card>

        {/* Card 4: WhatsApp Messaging (Honest) */}
        <Card>
          <CardHeader
            title="WhatsApp Follow-up Delivery"
            subtitle="Customer brochure & visit confirmation messages"
            action={<StatusPill tone="slate">Not Configured</StatusPill>}
          />
          <div className="p-5 space-y-2 text-xs">
            <div className="flex items-start gap-2.5">
              <MessageSquareOff className="w-4 h-4 mt-0.5 text-slate-400" />
              <p className="text-slate-500 leading-relaxed">
                WhatsApp Business API templates are not connected in this studio yet. Customer WhatsApp opt-in consent flags are tracked accurately in Customers & Leads for manual or future n8n workflow delivery.
              </p>
            </div>
          </div>
        </Card>
      </div>

      {/* Technical Configuration & Webhook Logs (Admin Collapse) */}
      <CollapsibleSection
        title="Advanced Technical Configuration & Deployment Identifiers"
        subtitle="Sarvam IDs, webhook endpoints, and recent sync events."
        badge={<StatusPill tone="indigo"><Shield className="w-3 h-3" /> Advanced</StatusPill>}
        defaultOpen={uiMode === 'advanced'}
      >
        <div className="pt-3 space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 font-mono text-[11px] bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-800">
            <div>Org ID: {status?.samvaad?.orgId || '—'}</div>
            <div>Workspace ID: {status?.samvaad?.workspaceId || '—'}</div>
            <div>App ID: {status?.samvaad?.expectedAppId || '—'}</div>
            <div>Deployment ID: {status?.samvaad?.expectedDeploymentId || '—'}</div>
            <div>Connection ID: {status?.samvaad?.connectionId || '—'}</div>
            <div>Webhook Secret: {status?.samvaad?.webhookSecretConfigured ? 'Configured' : 'Missing'}</div>
          </div>

          {events.length > 0 && (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl bg-white dark:bg-slate-900">
              {events.map((ev) => (
                <div key={ev.eventId} className="px-3 py-2 flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-mono font-semibold">{ev.eventType}</span>
                  <span className="text-slate-500 truncate flex-1">{ev.errorMessage || ev.status}</span>
                  <span className="text-slate-400 whitespace-nowrap">{formatDateTime(ev.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </CollapsibleSection>
    </div>
  );
}
