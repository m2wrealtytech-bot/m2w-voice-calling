import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Clock, ExternalLink, PhoneForwarded, RefreshCw } from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { Card, CardHeader, StatusNotice, StatusPill } from '../UI.jsx';

const TRANSFER_STATUS_TONES = {
  connected: { tone: 'emerald', label: 'Connected to Executive' },
  connected_to_executive: { tone: 'emerald', label: 'Connected to Executive' },
  completed: { tone: 'emerald', label: 'Transfer Completed' },
  no_answer: { tone: 'amber', label: 'Unanswered' },
  failed: { tone: 'rose', label: 'Failed' },
  callback_required: { tone: 'amber', label: 'Callback Required' },
  status_not_confirmed: { tone: 'amber', label: 'CALL_TRANSFER (Awaiting Bridge Confirm)' },
  transfer_attempted: { tone: 'sky', label: 'Transfer Attempted' },
  requested: { tone: 'sky', label: 'Transfer Requested' },
  initiated: { tone: 'sky', label: 'Forwarding Initiated' }
};

export default function HumanTransferHistoryPanel({ user }) {
  const canManageCallbacks = ['admin', 'manager'].includes((user?.role || '').toLowerCase());
  const [transfers, setTransfers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState('');
  const [errMsg, setErrMsg] = useState('');

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setErrMsg('');
    try {
      const res = await apiFetch('/api/transfers');
      setTransfers(Array.isArray(res?.transfers) ? res.transfers : []);
    } catch (err) {
      setErrMsg(err?.message || 'Unable to load human call transfer history.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const handleMarkCallbackDone = async (transferId) => {
    if (!canManageCallbacks) return;
    setUpdatingId(transferId);
    try {
      await apiFetch(`/api/transfers/${transferId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          callbackStatus: 'completed',
          callbackRequired: false
        })
      });
      await loadHistory();
    } catch (err) {
      setErrMsg(err?.message || 'Could not update callback status.');
    } finally {
      setUpdatingId('');
    }
  };

  const pendingCallbacks = transfers.filter((t) => t.callbackRequired && t.callbackStatus !== 'completed').length;
  const connectedCount = transfers.filter((t) => ['connected', 'connected_to_executive', 'completed'].includes(t.transferStatus)).length;

  return (
    <Card>
      <CardHeader
        title="Human Transfer History"
        subtitle="Real handoff attempts recorded during Sarvam Voice Agents phone calls on +917971414478"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={pendingCallbacks > 0 ? 'amber' : 'emerald'}>
              {pendingCallbacks} Callback{pendingCallbacks === 1 ? '' : 's'} Pending
            </StatusPill>
            <StatusPill tone="slate">{connectedCount} Connected</StatusPill>
            <button
              type="button"
              onClick={loadHistory}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
        }
      />

      <div className="p-5 text-xs space-y-3">
        {errMsg && <StatusNotice type="error">{errMsg}</StatusNotice>}

        {loading && transfers.length === 0 ? (
          <div className="py-8 text-center text-slate-500">Loading transfer history...</div>
        ) : transfers.length === 0 ? (
          <div className="py-8 text-center text-slate-500 space-y-1">
            <PhoneForwarded className="w-6 h-6 mx-auto text-slate-400" />
            <p className="font-semibold text-slate-700 dark:text-slate-300">No live call transfers recorded yet</p>
            <p className="text-[11px]">
              When a caller asks for a senior advisor or triggers handoff during a Sarvam call, the transfer outcome and callback status appear here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-left">
              <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                <tr>
                  <th className="px-3.5 py-2.5">Call ID &amp; Customer</th>
                  <th className="px-3.5 py-2.5">Destination</th>
                  <th className="px-3.5 py-2.5">Tool &amp; Provider Result</th>
                  <th className="px-3.5 py-2.5">Status &amp; Duration</th>
                  <th className="px-3.5 py-2.5">Callback Task</th>
                  <th className="px-3.5 py-2.5">Requested At</th>
                  <th className="px-3.5 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {transfers.map((tr) => {
                  const statusMeta = TRANSFER_STATUS_TONES[tr.transferStatus] || {
                    tone: 'slate',
                    label: tr.transferStatus || 'Recorded'
                  };
                  const needsCallback = Boolean(tr.callbackRequired && tr.callbackStatus !== 'completed');
                  const destPhone = tr.transferDestination || tr.destinationPhone || '—';
                  const durationSec = Number(tr.metadata?.forwardedDuration ?? tr.transferDurationSeconds ?? 0);
                  const providerResult = tr.providerEndReason || tr.providerStatus || '—';
                  const toolInvoked = Boolean(
                    /call_transfer|transfer/i.test(providerResult) ||
                    tr.metadata?.toolTraceMatched ||
                    tr.transferStatus !== 'requested'
                  );
                  return (
                    <tr key={tr.transferId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-3.5 py-2.5">
                        <div className="font-semibold text-slate-900 dark:text-white">{tr.customerName || 'Caller'}</div>
                        <div className="font-mono text-[11px] text-slate-500">{tr.customerPhone || '—'}</div>
                        <div className="font-mono text-[10px] text-slate-400">
                          Call: {tr.callId || tr.interactionId || '—'}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="font-medium text-slate-800 dark:text-slate-200">{tr.executiveName || 'Senior Advisor'}</div>
                        <div className="font-mono text-[11px] text-slate-500">{destPhone}</div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="font-mono text-[11px] text-teal-700 dark:text-teal-300 font-semibold">
                          {toolInvoked ? 'call_transfer' : 'pending'}
                        </div>
                        <div className="font-mono text-[10px] text-slate-500">
                          Result: {providerResult}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusPill tone={statusMeta.tone}>{statusMeta.label}</StatusPill>
                        <div className="text-[10px] text-slate-500 mt-1">
                          Duration: {durationSec > 0 ? `${durationSec}s` : '0s'}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        {tr.callbackStatus === 'completed' ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-300 font-semibold">
                            <CheckCircle2 className="w-3.5 h-3.5" /> Completed
                          </span>
                        ) : needsCallback ? (
                          <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300 font-semibold">
                            <Clock className="w-3.5 h-3.5" /> Pending Callback
                          </span>
                        ) : (
                          <span className="text-slate-400">Not needed</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 whitespace-nowrap text-slate-500">
                        {formatDateTime(tr.transferAttemptedAt || tr.createdAt)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap space-x-2">
                        {needsCallback && canManageCallbacks && (
                          <button
                            type="button"
                            disabled={updatingId === tr.transferId}
                            onClick={() => handleMarkCallbackDone(tr.transferId)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold hover:bg-emerald-700 disabled:opacity-50"
                          >
                            {updatingId === tr.transferId ? 'Saving...' : 'Mark Done'}
                          </button>
                        )}
                        {tr.callId && (
                          <Link
                            to={`/calls/${tr.callId}`}
                            className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 font-semibold hover:underline"
                          >
                            Call <ExternalLink className="w-3 h-3" />
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}

