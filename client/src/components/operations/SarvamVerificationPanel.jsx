import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Layers,
  PhoneCall,
  RefreshCw,
  ShieldCheck,
  XCircle
} from 'lucide-react';
import { formatDateTime } from '../../lib/api.js';
import { Card, CardHeader, StatusPill } from '../UI.jsx';

const HEALTH_BADGES = {
  healthy: { tone: 'emerald', label: 'All Checks Healthy' },
  ready_for_calls: { tone: 'sky', label: 'Calling Ready (Authoring SSO Needed)' },
  degraded: { tone: 'amber', label: 'Attention Required' },
  disconnected: { tone: 'rose', label: 'Disconnected' },
  unverified: { tone: 'amber', label: 'Verification Pending' }
};

function CheckStatusIcon({ ok, warn = false }) {
  if (ok) return <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />;
  if (warn) return <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />;
  return <XCircle className="w-4 h-4 text-rose-600 shrink-0" />;
}

export default function SarvamVerificationPanel({
  status,
  testBusy,
  onVerifyAll,
  onSyncWebhooks = null,
  uiMode = 'simple'
}) {
  const [showMatrix, setShowMatrix] = useState(uiMode === 'advanced');
  const checks = status?.sarvamChecks || null;
  const samvaad = status?.samvaad || {};
  const telephony = status?.telephony || {};
  const mcpAuth = status?.mcpAuth || {};
  const healthKey = status?.connectionHealth || (telephony.verified ? 'ready_for_calls' : 'unverified');
  const health = HEALTH_BADGES[healthKey] || HEALTH_BADGES.unverified;
  const lastSuccessAt = status?.lastSuccessfulVerificationAt || telephony.verifiedAt || '';
  const capabilities = Array.isArray(status?.capabilities) ? status.capabilities : [];

  const rows = [
    {
      id: 'apiConnection',
      title: 'Verify API Connection',
      ok: checks?.apiConnection?.ok ?? Boolean(samvaad.samvaadApiKeyConfigured && telephony.verified),
      badge: checks?.apiConnection?.ok
        ? 'Authenticated'
        : samvaad.samvaadApiKeyConfigured
          ? (telephony.verified ? 'Authenticated' : 'Unverified')
          : 'Missing Key',
      detail: checks?.apiConnection?.detail || `Org ${samvaad.orgId || '—'} · Key ${samvaad.samvaadApiKeyConfigured ? 'Present' : 'Missing'}`
    },
    {
      id: 'agent',
      title: 'Verify Agent',
      ok: checks?.agent?.ok ?? Boolean(telephony.verified && samvaad.expectedAppId),
      warn: Boolean(!checks?.agent?.ok && telephony.verified && samvaad.expectedAppId),
      badge: checks?.agent?.ok
        ? (mcpAuth.connected ? 'Verified (Workspace + Deployment)' : 'Linked')
        : 'Needs Check',
      detail: checks?.agent?.detail || `${samvaad.agentName || 'Bambora Farms Sales Agent'} (${samvaad.expectedAppId || 'Not set'})`
    },
    {
      id: 'phoneNumber',
      title: 'Verify Existing Phone Number',
      ok: checks?.phoneNumber?.ok ?? Boolean(telephony.isPhoneMatched),
      badge: (checks?.phoneNumber?.ok ?? telephony.isPhoneMatched) ? '+917971414478 Active' : 'Unverified',
      detail: checks?.phoneNumber?.detail || `Sarvam Vobiz line ${samvaad.agentPhoneNumber || '+917971414478'}`
    },
    {
      id: 'deployment',
      title: 'Verify Deployment',
      ok: checks?.deployment?.ok ?? Boolean(telephony.verified && telephony.deploymentStatus === 'active'),
      badge: (checks?.deployment?.ok ?? telephony.deploymentStatus === 'active')
        ? `Active (v${samvaad.appVersion ?? '?'})`
        : (telephony.deploymentStatus || 'Unverified'),
      detail: checks?.deployment?.detail || `${samvaad.deploymentName || 'M2W Realty - Bambora Inbound AI'} (${samvaad.expectedDeploymentId || '—'})`
    },
    {
      id: 'publicWebhook',
      title: 'Public HTTPS Webhook',
      ok: checks?.publicWebhook?.ok ?? Boolean(samvaad.publicWebhookReachable),
      warn: checks?.publicWebhook?.status === 'crm_on_start_not_ready',
      badge: checks?.publicWebhook?.isTunnelDisconnected
        ? 'Tunnel Disconnected'
        : (checks?.publicWebhook?.ok ?? samvaad.publicWebhookReachable)
          ? (checks?.publicWebhook?.isTemporaryTunnel ? 'Reachable (Tunnel)' : 'Reachable (HTTPS)')
          : checks?.publicWebhook?.status === 'crm_on_start_not_ready'
            ? 'Reachable · CRM Lookup Blocked'
            : checks?.publicWebhook?.status === 'missing_https_url'
              ? 'HTTPS Required'
              : 'Needs Verification',
      detail: checks?.publicWebhook?.actionHint && !checks?.publicWebhook?.ok
        ? `${checks.publicWebhook.detail} ${checks.publicWebhook.actionHint}`
        : (checks?.publicWebhook?.detail || (samvaad.publicWebhookBaseUrl || 'Configure PUBLIC_WEBHOOK_BASE_URL=https://...'))
    },
    {
      id: 'webhookAuth',
      title: 'Webhook Authentication',
      ok: checks?.webhookAuth?.ok ?? Boolean(samvaad.webhookSecretConfigured && samvaad.crmLookupTokenConfigured),
      warn: Boolean(!checks?.webhookAuth?.ok && samvaad.webhookSecretConfigured && samvaad.crmLookupTokenConfigured),
      badge: checks?.webhookAuth?.ok
        ? 'Signed & Attached'
        : (samvaad.webhookSecretConfigured && samvaad.crmLookupTokenConfigured ? 'Secrets Ready' : 'Secrets Missing'),
      detail: checks?.webhookAuth?.detail || 'Verifies X-CRM-Lookup-Token, X-Samvaad-Secret, and Sarvam webhook signature.'
    },
    {
      id: 'crmRuntime',
      title: 'CRM on_start & Revision',
      ok: checks?.crmRuntime?.ok ?? Boolean(status?.crmRuntime?.configured && status?.publishedScript?.available),
      badge: checks?.crmRuntime?.behaviorVerified || status?.crmRuntime?.behaviorVerified
        ? 'Live & Readback Verified'
        : (checks?.crmRuntime?.ok || status?.crmRuntime?.configured)
          ? `Rev ${status?.publishedScript?.revision ?? '?'} Ready`
          : 'Setup Required',
      detail: checks?.crmRuntime?.detail || status?.publishedScript?.error || 'Live assistant revision returned by /api/crm/on-start.'
    },
    {
      id: 'outboundReady',
      title: 'Outbound Calling Ready',
      ok: checks?.outboundReady?.ok ?? Boolean(samvaad.outboundReady),
      badge: (checks?.outboundReady?.ok ?? samvaad.outboundReady) ? 'Ready (+917971414478)' : 'Blocked',
      detail: checks?.outboundReady?.detail || 'Requires active deployment, reachable HTTPS webhook, and verified CRM runtime.'
    }
  ];

  return (
    <Card>
      <CardHeader
        title="Sarvam Voice Agents Connection Health & Verification"
        subtitle="Single-dashboard diagnostics for API credentials, Bambora Farms agent, +917971414478 line, and live deployment"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={health.tone}>{health.label}</StatusPill>
            {onSyncWebhooks && (checks?.webhookAuth?.ok === false || uiMode === 'advanced') && (
              <button
                type="button"
                disabled={Boolean(testBusy)}
                onClick={onSyncWebhooks}
                className="inline-flex items-center gap-1.5 rounded-xl border border-teal-600/40 bg-white dark:bg-slate-900 hover:bg-teal-50 dark:hover:bg-slate-800 text-teal-700 dark:text-teal-300 px-3 py-1.5 text-xs font-semibold disabled:opacity-50 transition"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testBusy === 'webhook_sync' ? 'animate-spin' : ''}`} />
                {testBusy === 'webhook_sync' ? 'Syncing Webhook...' : 'Sync Sarvam Webhook'}
              </button>
            )}
            <button
              type="button"
              disabled={testBusy === 'voice'}
              onClick={onVerifyAll}
              className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-3.5 py-1.5 text-xs font-semibold shadow-xs disabled:opacity-50 transition"
            >
              {testBusy === 'voice' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PhoneCall className="w-3.5 h-3.5" />}
              {testBusy === 'voice' ? 'Running Checks...' : 'Verify API, Agent, Number & Deployment'}
            </button>
          </div>
        }
      />

      <div className="p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
          {rows.map((row) => (
            <div
              key={row.id}
              className={`rounded-xl border p-3.5 text-xs ${
                row.ok
                  ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/20'
                  : 'border-amber-200 dark:border-amber-900 bg-amber-50/40 dark:bg-amber-950/20'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-white">
                  <CheckStatusIcon ok={row.ok} warn={row.warn} />
                  <span>{row.title}</span>
                </div>
              </div>
              <div className="mt-1.5">
                <StatusPill tone={row.ok ? 'emerald' : 'amber'}>{row.badge}</StatusPill>
              </div>
              <p className="mt-2 text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed break-words">
                {row.detail}
              </p>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-slate-50 dark:bg-slate-950/50 border border-slate-200 dark:border-slate-800 px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
            <Clock className="w-3.5 h-3.5 text-slate-500" />
            <span>Last Successful Verification:</span>
            <strong className="text-slate-900 dark:text-white">
              {lastSuccessAt ? formatDateTime(lastSuccessAt) : 'Not verified yet — click button above'}
            </strong>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <ShieldCheck className="w-3.5 h-3.5 text-indigo-600" />
            <span>OAuth Publishing: {mcpAuth.connected ? 'Connected' : mcpAuth.expired ? 'Expired (Reconnect)' : 'Not Connected'}</span>
            {samvaad.lastHttpStatus ? <span className="font-mono">· HTTP {samvaad.lastHttpStatus}</span> : null}
          </div>
        </div>

        {capabilities.length > 0 && (
          <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
            <button
              type="button"
              onClick={() => setShowMatrix((p) => !p)}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:text-teal-700 dark:hover:text-teal-300"
            >
              {showMatrix ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              <Layers className="w-3.5 h-3.5 text-teal-600" />
              Capability Matrix ({capabilities.length} integrations inspected)
            </button>

            {showMatrix && (
              <div className="mt-3 overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-[11px]">
                  <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                    <tr>
                      <th className="px-3 py-2">Feature</th>
                      <th className="px-3 py-2">Official Endpoint / MCP Tool</th>
                      <th className="px-3 py-2">Auth</th>
                      <th className="px-3 py-2">Status</th>
                      <th className="px-3 py-2">Notes / Limitations</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800 bg-white dark:bg-slate-900">
                    {capabilities.map((cap) => (
                      <tr key={cap.id}>
                        <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-100">
                          <div>{cap.feature}</div>
                          <div className="text-[10px] font-normal text-slate-400">{cap.category}</div>
                        </td>
                        <td className="px-3 py-2 font-mono text-[10px] text-slate-600 dark:text-slate-300">{cap.endpointOrTool}</td>
                        <td className="px-3 py-2 whitespace-nowrap text-slate-600 dark:text-slate-300">{cap.auth}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <StatusPill tone={cap.ready ? 'emerald' : 'amber'}>{cap.status}</StatusPill>
                        </td>
                        <td className="px-3 py-2 text-slate-500 dark:text-slate-400">
                          {cap.limitation || 'Verified'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
