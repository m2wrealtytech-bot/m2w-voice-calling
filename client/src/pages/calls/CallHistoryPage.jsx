import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Disc, FileText, History, PhoneForwarded, RefreshCw, Search } from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  DateRangeBar,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  PageHeader,
  PaginationBar,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  TRANSFER_STATUS_META,
  formatAnalysisStatusMeta,
  formatCallOutcomeLabel,
  formatChannelLabel,
  formatHumanDuration,
  formatTransferStatusLabel,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

export default function CallHistoryPage({ uiMode = 'simple', user }) {
  const [searchParams] = useSearchParams();
  const isSalesExec = user?.role === 'agent';
  const [calls, setCalls] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const limit = 20;

  const [q, setQ] = useState('');
  const [direction, setDirection] = useState('');
  const [channel, setChannel] = useState('');
  const [classification, setClassification] = useState('');
  const [transferredOnly, setTransferredOnly] = useState(() => searchParams.get('transferredOnly') === 'true');
  const [dateFilter, setDateFilter] = useState({ preset: 'all', dateFrom: '', dateTo: '' });

  const [recordingsSet, setRecordingsSet] = useState(new Set());
  const [busy, setBusy] = useState(true);
  const [syncBusy, setSyncBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const load = useCallback(async (targetPage = page) => {
    setBusy(true);
    setErrorObj(null);
    try {
      const params = new URLSearchParams({ page: String(targetPage), limit: String(limit) });
      if (q.trim()) params.set('q', q.trim());
      if (direction) params.set('direction', direction);
      if (channel) params.set('channel', channel);
      if (classification) params.set('classification', classification);
      if (transferredOnly) params.set('transferredOnly', 'true');
      if (dateFilter.preset && dateFilter.preset !== 'all') params.set('preset', dateFilter.preset);
      if (dateFilter.dateFrom) params.set('dateFrom', dateFilter.dateFrom);
      if (dateFilter.dateTo) params.set('dateTo', dateFilter.dateTo);

      const [res, recRes] = await Promise.all([
        apiFetch(`/api/calls?${params.toString()}`),
        apiFetch('/api/recordings').catch(() => ({ recordings: [] }))
      ]);
      setCalls(res.calls || []);
      setTotal(res.total ?? (res.calls || []).length);
      setRecordingsSet(new Set((recRes.recordings || []).filter((r) => r.status === 'stored').map((r) => r.callId)));
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }, [page, q, direction, channel, classification, transferredOnly, dateFilter]);

  useEffect(() => {
    load(page);
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      load(page);
    }, 25_000);
    const onFocus = () => load(page);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [page, direction, channel, classification, transferredOnly, dateFilter, load]);

  const handleSync = async () => {
    setSyncBusy(true);
    setNotice(null);
    setErrorObj(null);
    try {
      const syncPayload = {
        limit: 100,
        paginate_all: true,
        include_transcript: true,
        include_recordings: false,
        include_debug: false
      };
      const [res, attemptsRes] = await Promise.all([
        apiFetch('/api/integrations/samvaad/sync', {
          method: 'POST',
          body: JSON.stringify(syncPayload)
        }),
        user?.role === 'admin' || user?.role === 'manager'
          ? apiFetch('/api/integrations/samvaad/sync-attempts', {
              method: 'POST',
              body: JSON.stringify({ limit: 100, paginate_all: true, include_debug: false })
            }).catch(() => null)
          : Promise.resolve(null)
      ]);
      await load(1);
      setPage(1);
      const totalSaved = (res.imported || 0) + (attemptsRes?.imported || 0);
      setNotice(
        totalSaved > 0
          ? `Refreshed call history: ${totalSaved} new/updated call(s) saved.`
          : 'Call history is up to date with the latest Sarvam call records.'
      );
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Complete Call Log"
        title="Call History"
        subtitle="Every customer conversation, transcript summary, and outcome in one searchable list."
        actions={
          <button
            type="button"
            onClick={handleSync}
            disabled={syncBusy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold px-4 py-2 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncBusy ? 'animate-spin' : ''}`} />
            {syncBusy ? 'Refreshing...' : 'Refresh Call History'}
          </button>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      <Card>
        <CardHeader
          title={`Recorded Conversations (${total})`}
          subtitle="Click any call to read the full conversation transcript and customer notes"
        />
        <div className="p-4 border-b border-slate-100 dark:border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative flex-1 min-w-[220px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setPage(1);
                    load(1);
                  }
                }}
                placeholder="Search customer phone, summary or transcript keywords..."
                className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
              />
            </div>

            <select
              value={direction}
              onChange={(e) => { setDirection(e.target.value); setPage(1); }}
              className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            >
              <option value="">All Directions</option>
              <option value="inbound">Incoming Calls</option>
              <option value="outbound">Outgoing Calls</option>
            </select>

            <select
              value={channel}
              onChange={(e) => { setChannel(e.target.value); setPage(1); }}
              className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            >
              <option value="">All Sources</option>
              <option value="telecom">Phone Calls Only</option>
              <option value="samvaad_inbound">Incoming (+917971414478)</option>
              <option value="samvaad_outbound">Outgoing (+917971414478)</option>
              <option value="browser_mic">Browser Practice Tests</option>
              <option value="imported_transcript">Imported Conversations</option>
            </select>

            <select
              value={classification}
              onChange={(e) => { setClassification(e.target.value); setPage(1); }}
              className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            >
              <option value="">All Interest Levels</option>
              <option value="HOT">Highly Interested</option>
              <option value="WARM">Interested</option>
              <option value="NEEDS_HUMAN">Human Assistance Needed</option>
              <option value="COLD">Not Interested Yet</option>
              <option value="DO_NOT_CALL">Do Not Call</option>
            </select>

            <button
              type="button"
              onClick={() => { setTransferredOnly((v) => !v); setPage(1); }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-semibold transition ${
                transferredOnly
                  ? 'border-teal-600 bg-teal-600 text-white'
                  : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:bg-slate-50'
              }`}
            >
              <PhoneForwarded className="w-3.5 h-3.5" />
              Transferred to Human
            </button>

            <button
              type="button"
              onClick={() => { setPage(1); load(1); }}
              className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold"
            >
              Apply
            </button>
          </div>

          <DateRangeBar
            preset={dateFilter.preset}
            dateFrom={dateFilter.dateFrom}
            dateTo={dateFilter.dateTo}
            onChange={(next) => { setDateFilter(next); setPage(1); }}
          />
        </div>

        {busy && calls.length === 0 ? (
          <LoadingState label="Loading call history..." />
        ) : calls.length === 0 ? (
          <EmptyState
            icon={History}
            title="No conversations match these filters"
            description="Try clearing a filter or clicking Refresh Call History to pull the latest phone calls."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-4 py-2.5">Customer / Phone</th>
                    <th className="px-4 py-2.5">Type</th>
                    <th className="px-4 py-2.5">Interest & Outcome</th>
                    <th className="px-4 py-2.5">Duration</th>
                    <th className="px-4 py-2.5">AI Summary & Status</th>
                    <th className="px-4 py-2.5">Audio / Transcript</th>
                    <th className="px-4 py-2.5">When (IST)</th>
                    <th className="px-4 py-2.5 text-right">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {calls.map((c) => {
                    const rawPhone = c.userPhoneNumber || c.callerNumber || '';
                    const phoneDisplay = rawPhone
                      ? (isSalesExec ? maskPhoneDisplay(rawPhone) : rawPhone)
                      : formatChannelLabel(c.channel);
                    const hasAudio = recordingsSet.has(c.callId);
                    return (
                      <tr key={c.callId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className="px-4 py-3">
                          <div className="font-semibold text-slate-900 dark:text-white">{phoneDisplay}</div>
                          {uiMode === 'advanced' && (
                            <div className="text-[10px] font-mono text-slate-400">{c.callId}</div>
                          )}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span className="inline-flex px-2 py-0.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px] font-medium">
                            {formatChannelLabel(c.channel)}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-col gap-1 items-start">
                            <ClassificationBadge value={c.interestClassification || c.classification} />
                            {c.transferRequested && (
                              <StatusPill tone={TRANSFER_STATUS_META[c.transferStatus]?.tone || 'amber'}>
                                {formatTransferStatusLabel(c.transferStatus)}
                              </StatusPill>
                            )}
                            <span className="text-[11px] text-slate-500">{c.callOutcome || formatCallOutcomeLabel(c)}</span>
                          </div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">{formatHumanDuration(c.durationSeconds)}</td>
                        <td className="px-4 py-3 max-w-xs text-slate-600 dark:text-slate-300 space-y-1.5">
                          {(() => {
                            const statusMeta = formatAnalysisStatusMeta(c.summaryStatus || (c.aiSummary ? 'Summary Ready' : 'Transcript Unavailable'));
                            return (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <StatusPill tone={statusMeta.tone}>{statusMeta.label}</StatusPill>
                                {c.adminEdited && (
                                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800 text-[10px] font-semibold">
                                    Edited
                                  </span>
                                )}
                              </div>
                            );
                          })()}
                          <div className="line-clamp-2">{c.aiSummary || 'No summary generated yet.'}</div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          {hasAudio ? (
                            <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 font-medium">
                              <Disc className="w-3.5 h-3.5" /> Recording
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-slate-500">
                              <FileText className="w-3.5 h-3.5" /> {c.transcriptStatus === 'unavailable' ? 'No Transcript' : 'Transcript Only'}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{formatDateTime(c.startedAt)}</td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <Link
                            to={`/calls/${c.callId}`}
                            title="View Details & AI Call Summary"
                            className="inline-flex items-center px-3 py-1.5 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50/70 dark:bg-teal-950/40 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-100 dark:hover:bg-teal-950/70"
                          >
                            View Details
                          </Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationBar page={page} total={total} limit={limit} onPageChange={setPage} />
          </>
        )}
      </Card>
    </div>
  );
}

