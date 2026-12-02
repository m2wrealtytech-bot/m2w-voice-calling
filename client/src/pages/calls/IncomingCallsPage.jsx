import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  Mic,
  PhoneIncoming,
  RefreshCw,
  Search,
  UserCheck
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  CollapsibleSection,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import VoicePlayground from '../../components/VoicePlayground.jsx';
import AuthenticatedAudioPlayer from './AuthenticatedAudioPlayer.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  formatCallOutcomeLabel,
  formatChannelLabel,
  formatHumanDuration,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

export default function IncomingCallsPage({ health, telephonyStatus, uiMode = 'simple', user }) {
  const navigate = useNavigate();
  const isSalesExec = user?.role === 'agent';
  const [agents, setAgents] = useState([]);
  const [telephony, setTelephony] = useState(telephonyStatus || null);
  const [inboundCalls, setInboundCalls] = useState([]);
  const [recordingsByCallId, setRecordingsByCallId] = useState(new Map());
  const [channelScope, setChannelScope] = useState('telecom'); // 'telecom' | 'all'
  const [outcomeFilter, setOutcomeFilter] = useState('');
  const [search, setSearch] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState(null);
  const [busy, setBusy] = useState(true);

  const loadInbound = async () => {
    const params = new URLSearchParams({ direction: 'inbound' });
    if (channelScope === 'telecom') params.set('channel', 'samvaad_inbound');
    if (outcomeFilter) params.set('classification', outcomeFilter);
    if (search.trim()) params.set('q', search.trim());

    const [a, t, c, r] = await Promise.all([
      apiFetch('/api/agents'),
      apiFetch('/api/telephony/status'),
      apiFetch(`/api/calls?${params.toString()}`),
      apiFetch('/api/recordings').catch(() => ({ recordings: [] }))
    ]);
    setAgents(a.agents || []);
    setTelephony(t);
    setInboundCalls((c.calls || []).slice(0, 40));
    setRecordingsByCallId(new Map((r.recordings || []).map((rec) => [rec.callId, rec])));
  };

  useEffect(() => {
    setBusy(true);
    loadInbound().finally(() => setBusy(false));
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadInbound().catch(() => {});
    }, 25_000);
    const onFocus = () => loadInbound().catch(() => {});
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelScope, outcomeFilter]);

  const syncInboundFromSarvam = async () => {
    setSyncBusy(true);
    setSyncNotice(null);
    try {
      const res = await apiFetch('/api/integrations/samvaad/sync', {
        method: 'POST',
        body: JSON.stringify({
          limit: 100,
          paginate_all: true,
          include_transcript: true,
          include_recordings: false,
          include_debug: false
        })
      });
      await loadInbound();
      setSyncNotice({
        type: 'success',
        text:
          (res.imported || 0) > 0
            ? `Updated call list: ${res.imported || 0} new incoming call(s) saved.`
            : 'Incoming call list is up to date with the latest Sarvam records.'
      });
    } catch (err) {
      setSyncNotice({ type: 'error', error: humanizeError(err) });
    } finally {
      setSyncBusy(false);
    }
  };

  if (busy && inboundCalls.length === 0) {
    return <LoadingState label="Loading incoming customer calls..." />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Customer Support & Reception"
        title="Incoming Calls"
        subtitle="Customers calling your M2W Realty number +917971414478."
        actions={
          <button
            type="button"
            onClick={syncInboundFromSarvam}
            disabled={syncBusy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold px-4 py-2 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncBusy ? 'animate-spin' : ''}`} />
            {syncBusy ? 'Checking for New Calls...' : 'Refresh Latest Calls'}
          </button>
        }
      />

      {/* Compact Calling Status Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          <StatusPill tone={telephony?.inboundActive ? 'emerald' : 'amber'}>
            <CheckCircle2 className="w-3.5 h-3.5" />
            {telephony?.inboundActive ? 'Incoming AI Receptionist Active' : 'Connection Check Needed'}
          </StatusPill>
          <span className="text-slate-700 dark:text-slate-200 font-medium">
            Business Number: <strong className="font-mono">+917971414478</strong>
          </span>
          <span className="text-slate-500">
            Assistant: <strong>Bambora Farms Sales Agent</strong> (Published Version {telephony?.appVersion || 2})
          </span>
        </div>
        {uiMode === 'advanced' && (
          <span className="text-[11px] font-mono text-slate-400">
            Deployment: {telephony?.deploymentId || '—'} · App: {telephony?.appId || '—'}
          </span>
        )}
      </div>

      {syncNotice && (
        syncNotice.type === 'error'
          ? <FriendlyErrorNotice error={syncNotice.error} showAdvanced={uiMode === 'advanced'} onDismiss={() => setSyncNotice(null)} />
          : <StatusNotice type="success">{syncNotice.text}</StatusNotice>
      )}

      {/* Recent Incoming Calls */}
      <Card>
        <CardHeader
          title="Recent Incoming Customer Calls"
          subtitle="Click any conversation to read the full summary, questions asked, and customer details"
          action={
            <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setChannelScope('telecom')}
                className={`px-2.5 py-1 rounded-md font-semibold ${channelScope === 'telecom' ? 'bg-white dark:bg-slate-900 text-teal-700 shadow-xs' : 'text-slate-500'}`}
              >
                Phone Calls
              </button>
              <button
                type="button"
                onClick={() => setChannelScope('all')}
                className={`px-2.5 py-1 rounded-md font-semibold ${channelScope === 'all' ? 'bg-white dark:bg-slate-900 text-teal-700 shadow-xs' : 'text-slate-500'}`}
              >
                Include Browser Tests
              </button>
            </div>
          }
        />

        <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && loadInbound()}
              placeholder="Search caller name, phone or summary..."
              className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            />
          </div>
          <select
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value)}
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
            onClick={loadInbound}
            className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold"
          >
            Search
          </button>
        </div>

        {inboundCalls.length === 0 ? (
          <EmptyState
            icon={PhoneIncoming}
            title="No incoming calls matching your filter"
            description="Customer calls on +917971414478 appear here automatically or when you click Refresh Latest Calls."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Caller</th>
                  <th className="px-4 py-2.5">When</th>
                  <th className="px-4 py-2.5">Duration</th>
                  <th className="px-4 py-2.5">Interest & Outcome</th>
                  <th className="px-4 py-2.5">Summary</th>
                  <th className="px-4 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {inboundCalls.map((c) => {
                  const rec = recordingsByCallId.get(c.callId);
                  const rawPhone = c.userPhoneNumber || c.callerNumber || '';
                  const phoneDisplay = rawPhone
                    ? (isSalesExec ? maskPhoneDisplay(rawPhone) : rawPhone)
                    : formatChannelLabel(c.channel);
                  return (
                    <tr key={c.callId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900 dark:text-white">{phoneDisplay}</div>
                        <div className="text-[11px] text-slate-500">{formatChannelLabel(c.channel)}</div>
                      </td>
                      <td className="px-4 py-3 text-slate-500 whitespace-nowrap">{formatDateTime(c.startedAt)}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{formatHumanDuration(c.durationSeconds)}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <ClassificationBadge value={c.interestClassification} />
                          <span className="text-[11px] text-slate-500">{formatCallOutcomeLabel(c)}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 max-w-xs text-slate-600 dark:text-slate-300">
                        <div className="line-clamp-2">{c.aiSummary || 'Conversation logged.'}</div>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-2">
                          <Link
                            to={`/calls/${c.callId}`}
                            className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/50"
                          >
                            View Conversation
                          </Link>
                          <button
                            type="button"
                            onClick={() => navigate(c.leadId ? `/leads?lead=${c.leadId}` : '/leads')}
                            className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 hover:bg-slate-100"
                            title="View customer profile"
                          >
                            <UserCheck className="w-3.5 h-3.5" />
                          </button>
                          {rec?.playbackUrl && (
                            <AuthenticatedAudioPlayer url={rec.playbackUrl} label="Listen" />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Browser Microphone Test cleanly separated from live telephony */}
      <CollapsibleSection
        title="Test Your AI with Your Laptop Microphone"
        subtitle="Practice an incoming call here — this test stays inside your browser and does NOT count in real phone reports."
        badge={<StatusPill tone="sky"><Mic className="w-3 h-3" /> Practice Only</StatusPill>}
        defaultOpen={false}
      >
        <div className="pt-3">
          <VoicePlayground
            direction="inbound"
            agents={agents}
            sarvamConfigured={Boolean(health?.sarvamConfigured)}
          />
        </div>
      </CollapsibleSection>
    </div>
  );
}

