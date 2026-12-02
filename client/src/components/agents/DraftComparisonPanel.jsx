import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitCompare,
  RefreshCw
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { StatusPill } from '../UI.jsx';

export default function DraftComparisonPanel({
  agentId,
  versionId,
  syncTimestamp = '',
  mcpConnected = false,
  isAdmin = false
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [errMsg, setErrMsg] = useState('');
  const [showPromptDiff, setShowPromptDiff] = useState(false);

  const loadComparison = useCallback(async () => {
    if (!agentId || !versionId) return;
    setLoading(true);
    setErrMsg('');
    try {
      const res = await apiFetch(`/api/agents/${agentId}/versions/${versionId}/compare-sarvam`);
      setData(res);
    } catch (err) {
      setErrMsg(err?.message || 'Unable to compare Local Draft against Sarvam Draft.');
    } finally {
      setLoading(false);
    }
  }, [agentId, versionId]);

  useEffect(() => {
    if (isAdmin) {
      loadComparison();
    }
  }, [loadComparison, syncTimestamp, mcpConnected, isAdmin]);

  if (!isAdmin || !agentId || !versionId) return null;

  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <GitCompare className="w-4 h-4 text-indigo-600" />
          <div>
            <div className="font-semibold text-slate-900 dark:text-white">
              Local Draft vs Sarvam Draft Comparison
            </div>
            <div className="text-[11px] text-slate-500">
              Inspect exact differences before uploading to your Sarvam draft (live callers stay untouched).
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {data?.connected && data.hasDifferences === false && (
            <StatusPill tone="emerald">
              <CheckCircle2 className="w-3 h-3" /> In Sync with Sarvam Draft
            </StatusPill>
          )}
          {data?.connected && data.hasDifferences === true && (
            <StatusPill tone="amber">
              <AlertTriangle className="w-3 h-3" /> {data.changedCount} Change{data.changedCount === 1 ? '' : 's'} Pending Upload
            </StatusPill>
          )}
          {data && !data.connected && (
            <StatusPill tone="slate">Connect Sarvam SSO to Compare</StatusPill>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={loadComparison}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Comparing...' : 'Refresh Diff'}
          </button>
        </div>
      </div>

      {errMsg && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700">
          {errMsg}
        </div>
      )}

      {data && !data.connected && (
        <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200">
          {data.error || 'Connect your Sarvam Admin SSO account above to inspect and diff the live Sarvam draft.'}
          {data.deploymentAppVersion ? ` Active deployment is currently running v${data.deploymentAppVersion}.` : ''}
        </div>
      )}

      {Array.isArray(data?.diffs) && data.diffs.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-left text-[11px]">
            <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
              <tr>
                <th className="px-3 py-2">Setting</th>
                <th className="px-3 py-2">Local ({data.versionLabel || 'Draft'})</th>
                <th className="px-3 py-2">Sarvam Draft (v{data.draftVersionNumber ?? '?'})</th>
                <th className="px-3 py-2 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.diffs.map((row) => (
                <tr key={row.key}>
                  <td className="px-3 py-2 font-semibold text-slate-800 dark:text-slate-100 whitespace-nowrap">
                    {row.label}
                  </td>
                  <td className="px-3 py-2 text-slate-700 dark:text-slate-300 max-w-xs break-words">
                    {row.localValue || '—'}
                  </td>
                  <td className="px-3 py-2 text-slate-700 dark:text-slate-300 max-w-xs break-words">
                    {row.sarvamValue || '—'}
                  </td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {row.status === 'matched' && <StatusPill tone="emerald">Matched</StatusPill>}
                    {row.status === 'changed' && <StatusPill tone="amber">Changed</StatusPill>}
                    {row.status === 'info' && <StatusPill tone="slate">Info</StatusPill>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data?.promptDiff && (data.promptDiff.addedLines?.length > 0 || data.promptDiff.removedLines?.length > 0) && (
        <div>
          <button
            type="button"
            onClick={() => setShowPromptDiff((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:underline"
          >
            {showPromptDiff ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            {showPromptDiff ? 'Hide System Prompt Line Differences' : 'View System Prompt Line Differences'}
            <span className="text-slate-400 font-normal">
              (+{data.promptDiff.addedTotal} / -{data.promptDiff.removedTotal} lines)
            </span>
          </button>

          {showPromptDiff && (
            <div className="mt-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-950 text-slate-100 p-3 font-mono text-[10px] max-h-60 overflow-y-auto space-y-1">
              {data.promptDiff.addedLines.map((line, idx) => (
                <div key={`add-${idx}`} className="text-emerald-300 break-words">+ {line}</div>
              ))}
              {data.promptDiff.removedLines.map((line, idx) => (
                <div key={`rem-${idx}`} className="text-rose-300 break-words">- {line}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {data?.comparedAt && (
        <div className="text-[10px] text-slate-400 flex flex-wrap items-center justify-between gap-2">
          <span>
            Live Deployment: v{data.deploymentAppVersion ?? '?'} · Sarvam Draft: v{data.draftVersionNumber ?? '?'}
          </span>
          <span>Checked: {formatDateTime(data.comparedAt)}</span>
        </div>
      )}
    </div>
  );
}

