import { ArrowLeft, CheckCircle2, Clock, PhoneCall, Shield, Sparkles } from 'lucide-react';
import { formatDateTime } from '../../lib/api.js';
import { SIMPLE_VERSION_STATUS } from '../../lib/friendlyErrors.js';

const LANG_NAMES = {
  'hi-IN': 'Hindi / Hinglish',
  'en-IN': 'Indian English',
  'en-hi': 'Bilingual (Hinglish + English)'
};

export default function AgentStatusHeader({
  agent,
  versions = [],
  liveState = null,
  statusSummary = null,
  telephonyReady = false,
  uiMode = 'simple',
  isDirty = false,
  onBack
}) {
  if (!agent) return null;

  const isAdvanced = uiMode === 'advanced';
  const draftVersion = versions.find((v) =>
    ['local_draft', 'synced_draft', 'committed', 'tested'].includes(v.lifecycleStatus)
  ) || null;
  const sarvamLiveAppVersion = liveState?.ok && liveState?.summary?.appVersion != null
    ? liveState.summary.appVersion
    : (statusSummary?.deploymentReadbackVerified ? statusSummary.actualLiveDeploymentVersion : null);
  const runtimeVerifiedLive = Boolean(statusSummary?.verifiedLive);
  const crmRuntimeConfigured = Boolean(statusSummary?.crmRuntimeConfigured);

  return (
    <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/90 p-5 shadow-xs space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="space-y-1.5">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-teal-700 dark:text-teal-400 hover:underline"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            All AI Agents
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
              {agent.name}
            </h1>
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${agent.active
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${agent.active ? 'bg-emerald-500' : 'bg-slate-400'}`} />
              {agent.active ? 'Active' : 'Paused'}
            </span>
            {agent.isDefault ? (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-teal-50 text-teal-800 border border-teal-200 dark:bg-teal-950/60 dark:text-teal-300 dark:border-teal-800">
                <PhoneCall className="w-3 h-3" />
                Live Phone Agent (+917971414478)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700">
                Custom Assistant (Practice / Draft Only)
              </span>
            )}
            {isDirty && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800">
                Unsaved edits
              </span>
            )}
          </div>

          <p className="text-xs text-slate-500 dark:text-slate-400">
            Project: <strong className="text-slate-700 dark:text-slate-200">{agent.business || 'M2W Realty'}</strong> · Language:{' '}
            <strong className="text-slate-700 dark:text-slate-200">{LANG_NAMES[agent.primaryLanguage] || agent.primaryLanguage}</strong> · Voice:{' '}
            <strong className="capitalize text-slate-700 dark:text-slate-200">{agent.voice || 'priya'}</strong> · Last updated:{' '}
            <span>{formatDateTime(agent.updatedAt)}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {agent.isDefault ? (
            <div className={`rounded-xl border px-3.5 py-2 ${sarvamLiveAppVersion != null
              ? 'border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/40'
              : 'border-amber-200 dark:border-amber-800/80 bg-amber-50/70 dark:bg-amber-950/40'
              }`}>
              <div className={`flex items-center gap-1.5 font-semibold ${runtimeVerifiedLive
                ? 'text-emerald-800 dark:text-emerald-300'
                : 'text-amber-800 dark:text-amber-300'
                }`}>
                {runtimeVerifiedLive ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Clock className="w-3.5 h-3.5" />}
                {runtimeVerifiedLive
                  ? `Live & Verified: Version ${sarvamLiveAppVersion}`
                  : crmRuntimeConfigured && sarvamLiveAppVersion != null
                    ? `CRM Runtime Configured: Version ${sarvamLiveAppVersion}`
                    : sarvamLiveAppVersion != null
                      ? `Deployment Observed: Version ${sarvamLiveAppVersion}; CRM Runtime Needs Setup`
                      : 'Live Version Unverified (Check Sarvam)'}
              </div>
              <div className="text-[11px] text-emerald-700/90 dark:text-emerald-300/80">
                {runtimeVerifiedLive && telephonyReady
                  ? 'Answering & dialing on +917971414478'
                  : crmRuntimeConfigured
                    ? 'Effective CRM revision readback is pending'
                    : 'CRM on_start lookup must be verified before calls'}
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 px-3.5 py-2">
              <div className="font-semibold text-slate-800 dark:text-slate-200">Not connected to live phone line</div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Use this assistant to test ideas safely</div>
            </div>
          )}

          {draftVersion && (
            <div className="rounded-xl border border-amber-200 dark:border-amber-800/80 bg-amber-50/80 dark:bg-amber-950/30 px-3.5 py-2">
              <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-300">
                <Sparkles className="w-3.5 h-3.5" />
                Your Draft: {draftVersion.label}
              </div>
              <div className="text-[11px] text-amber-800/90 dark:text-amber-300/80 flex items-center gap-1">
                <Clock className="w-3 h-3" />
                {SIMPLE_VERSION_STATUS[draftVersion.lifecycleStatus]?.label || 'Draft (Not Live)'}
              </div>
            </div>
          )}
        </div>
      </div>

      {isAdvanced && (
        <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[11px] text-slate-500 dark:text-slate-400">
          <span className="inline-flex items-center gap-1 font-semibold text-indigo-700 dark:text-indigo-300">
            <Shield className="w-3.5 h-3.5" />
            Admin Technical View
          </span>
          <span>Agent ID: <code className="font-mono text-slate-700 dark:text-slate-300">{agent.agentId}</code></span>
          {(liveState?.orgId || liveState?.mcpAuth?.verifiedWorkspace?.orgId) && (
            <span>Org ID: <code className="font-mono text-slate-700 dark:text-slate-300">{liveState.orgId || liveState.mcpAuth.verifiedWorkspace.orgId}</code></span>
          )}
          {(liveState?.workspaceId || liveState?.mcpAuth?.verifiedWorkspace?.workspaceId) && (
            <span>Workspace ID: <code className="font-mono text-slate-700 dark:text-slate-300">{liveState.workspaceId || liveState.mcpAuth.verifiedWorkspace.workspaceId}</code></span>
          )}
          {liveState?.summary?.deploymentId && (
            <span>Sarvam Deployment: <code className="font-mono text-slate-700 dark:text-slate-300">{liveState.summary.deploymentId}</code></span>
          )}
          {liveState?.summary?.appId && (
            <span>App ID: <code className="font-mono text-slate-700 dark:text-slate-300">{liveState.summary.appId}</code></span>
          )}
          {sarvamLiveAppVersion && (
            <span>Live Sarvam app_version: <code className="font-mono text-slate-700 dark:text-slate-300">v{sarvamLiveAppVersion}</code></span>
          )}
        </div>
      )}
    </div>
  );
}

