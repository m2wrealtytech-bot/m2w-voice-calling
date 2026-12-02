import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CalendarCheck,
  CheckCircle2,
  Clock,
  Flame,
  PhoneCall,
  PhoneForwarded,
  PhoneIncoming,
  PhoneOff,
  PhoneOutgoing,
  RefreshCw,
  Trash2,
  UserCheck
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import {
  Card,
  CardHeader,
  ConfirmActionModal,
  DateRangeBar,
  EmptyState,
  FriendlyErrorNotice,
  KpiCard,
  LoadingState,
  PageHeader,
  StatusNotice
} from '../components/UI.jsx';
import { apiFetch, formatDateTime } from '../lib/api.js';
import { formatHumanDuration, formatLeadStatusLabel, humanizeError } from '../lib/friendlyErrors.js';

const LEAD_PIE_COLORS = {
  HOT: '#e11d48',
  WARM: '#d97706',
  COLD: '#0284c7',
  UNKNOWN: '#64748b',
  NEEDS_HUMAN: '#7c3aed',
  NOT_INTERESTED: '#94a3b8',
  DO_NOT_CALL: '#b91c1c'
};

export default function OverviewPage({ health, notifications, uiMode = 'simple', user }) {
  const navigate = useNavigate();
  const role = user?.role || 'agent';
  const canManageSamples = role === 'admin' || role === 'manager';

  const [data, setData] = useState(null);
  const [dateFilter, setDateFilter] = useState({ preset: 'all', dateFrom: '', dateTo: '' });
  const [viewMode, setViewMode] = useState('combined');
  const [busy, setBusy] = useState(true);
  const [clearing, setClearing] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [error, setError] = useState(null);

  const load = useCallback(async (range = dateFilter) => {
    setBusy(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (range.preset && range.preset !== 'all') qs.set('preset', range.preset);
      if (range.dateFrom) qs.set('dateFrom', range.dateFrom);
      if (range.dateTo) qs.set('dateTo', range.dateTo);
      const res = await apiFetch(`/api/analytics/overview?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }, [dateFilter]);

  useEffect(() => {
    load(dateFilter);
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      load(dateFilter);
    }, 25_000);
    const onFocus = () => load(dateFilter);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [dateFilter, load]);

  const handleClearSample = async () => {
    setClearing(true);
    try {
      const res = await apiFetch('/api/analytics/clear-sample', { method: 'POST' });
      setData(res.overview);
      setViewMode('liveOnly');
      setConfirmClearOpen(false);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setClearing(false);
    }
  };

  if (busy && !data) return <LoadingState label="Loading M2W Realty Business Overview..." />;

  const metrics = viewMode === 'liveOnly' ? data?.liveOnly : data?.combined;
  const chartData = (data?.dailyCallVolume || []).map((row) => ({
    date: row.date,
    Incoming: row.inbound,
    Outgoing: row.outbound
  }));
  const pieData = (data?.leadClassification || [])
    .map((row) => ({
      key: row.name,
      name: formatLeadStatusLabel(row.name),
      value: viewMode === 'liveOnly' ? row.live : row.value
    }))
    .filter((r) => r.value > 0);

  const funnelData = [
    { step: 'Calls Handled', count: metrics?.totalCalls || 0 },
    { step: 'Interested Leads', count: (metrics?.hotLeads || 0) + (metrics?.warmLeads || 0) },
    { step: 'Visits Requested', count: metrics?.siteVisitRequests || 0 },
    { step: 'Visits Confirmed', count: metrics?.siteVisitsConfirmed || 0 }
  ];

  const attentionItems = notifications?.notifications || [];

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="M2W Realty · Bambora Farms"
        title="Business Overview"
        subtitle="Your calls, leads and follow-ups in one place."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <DateRangeBar
              preset={dateFilter.preset}
              dateFrom={dateFilter.dateFrom}
              dateTo={dateFilter.dateTo}
              onChange={setDateFilter}
            />
            <button
              type="button"
              onClick={() => load(dateFilter)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-medium hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {data?.hasSampleData && (
              <div className="inline-flex rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setViewMode('combined')}
                  className={`px-2.5 py-1 rounded-lg font-medium ${viewMode === 'combined' ? 'bg-teal-600 text-white' : 'text-slate-600 dark:text-slate-300'}`}
                >
                  All Records
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('liveOnly')}
                  className={`px-2.5 py-1 rounded-lg font-medium ${viewMode === 'liveOnly' ? 'bg-teal-600 text-white' : 'text-slate-600 dark:text-slate-300'}`}
                >
                  Live Customer Calls
                </button>
              </div>
            )}
            {data?.hasSampleData && canManageSamples && (
              <button
                type="button"
                onClick={() => setConfirmClearOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-3 py-1.5 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-100"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Remove Sample Data
              </button>
            )}
          </div>
        }
      />

      {error && <FriendlyErrorNotice error={error} showAdvanced={uiMode === 'advanced'} onDismiss={() => setError(null)} />}

      <div className="flex flex-wrap items-center gap-2">
        {health?.dbMode === 'mongodb' && health?.dbVerified !== false && health?.dbPingOk !== false && health?.dbWriteReadVerified !== false && (
          <div className="inline-flex items-center gap-2 rounded-xl border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/30 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
            <span className="w-2 h-2 rounded-full bg-emerald-500" />
            Database: MongoDB Connected
            {health?.dbName && uiMode === 'advanced' ? <span className="font-normal text-emerald-600 dark:text-emerald-400">({health.dbName})</span> : null}
          </div>
        )}
        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span className={`w-2 h-2 rounded-full ${health?.telephonyReady ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          AI Calling — {health?.telephonyReady ? 'Working' : 'Connection Needs Attention'}
        </div>
        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span className={`w-2 h-2 rounded-full ${health?.dbMode === 'mongodb' && health?.dbWriteReadVerified !== false ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          Customer Data — {health?.dbMode === 'mongodb' && health?.dbWriteReadVerified !== false ? 'Connected' : 'Storage Issue'}
        </div>
        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span className="w-2 h-2 rounded-full bg-emerald-500" />
          Follow-ups — Working
        </div>
        <div className="inline-flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
          <span className={`w-2 h-2 rounded-full ${health?.n8nConfigured ? 'bg-emerald-500' : 'bg-amber-500'}`} />
          Automation — {health?.n8nConfigured ? 'Working' : 'Automatic Follow-up Needs Setup'}
        </div>
      </div>

      {(!health?.dbMode || health.dbMode !== 'mongodb' || health?.dbVerified === false || health?.dbPingOk === false || health?.dbWriteReadVerified === false) && health && (
        <StatusNotice type="warning" title="Customer Data Storage Issue (Local Backup Active)">
          Customer records are currently saved safely on this local server.{' '}
          {health?.dbReason || 'Primary MongoDB connection is currently offline.'}
          {health?.dbActionHint ? ` ${health.dbActionHint}` : ''}
        </StatusNotice>
      )}

      {/* 8 Business KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard
          label="Calls Handled"
          value={metrics?.totalCalls ?? 0}
          hint={`${metrics?.totalInboundCalls ?? 0} Incoming · ${metrics?.totalOutboundCalls ?? 0} Outgoing`}
          tooltip="Includes real incoming and outgoing phone calls on +917971414478. Browser mic practice sessions are tracked separately."
          icon={PhoneCall}
          tone="teal"
          onClick={() => navigate('/calls')}
        />
        <KpiCard
          label="Avg Conversation Time"
          value={formatHumanDuration(metrics?.avgCallDurationSeconds ?? 0)}
          hint={`${metrics?.totalCallMinutes ?? 0} total minutes talked`}
          tooltip="Average duration of completed phone conversations (excludes 0-second failed or unanswered attempts)."
          icon={Clock}
          tone="slate"
        />
        <KpiCard
          label="Highly Interested Leads"
          value={metrics?.hotLeads ?? 0}
          hint={`${metrics?.warmLeads ?? 0} Interested · ${metrics?.coldLeads ?? 0} Not Interested Yet`}
          tooltip="Customers who showed strong purchase or site visit interest."
          icon={Flame}
          tone="rose"
          onClick={() => navigate('/leads')}
        />
        <KpiCard
          label="Follow-ups Pending"
          value={metrics?.followupsNeeded ?? 0}
          hint={`${metrics?.followupsCompleted ?? 0} completed`}
          tooltip="Customers waiting for a human follow-up or active sales callback."
          icon={UserCheck}
          tone="amber"
          onClick={() => navigate('/leads')}
        />
        <KpiCard
          label="Site Visits Confirmed"
          value={metrics?.siteVisitsConfirmed ?? 0}
          hint={`${metrics?.siteVisitsPending ?? 0} waiting for date/time confirmation`}
          tooltip="Visits verified with exact calendar date and time slot by your team."
          icon={CalendarCheck}
          tone="emerald"
          onClick={() => navigate('/appointments')}
        />
        <KpiCard
          label="Human Help Requested"
          value={metrics?.humanNeeded ?? 0}
          hint="Needs pricing or coordinator call"
          tooltip="Calls where AI escalated to a human advisor rather than guessing unverified details."
          icon={PhoneOutgoing}
          tone="violet"
          onClick={() => navigate('/leads')}
        />
        <KpiCard
          label="Call Completion Rate"
          value={`${metrics?.callSuccessRatePct ?? 0}%`}
          hint={`${metrics?.aiConversationsCompleted ?? 0} completed phone calls`}
          tooltip="Completed AI phone conversations divided by total real phone calls."
          icon={PhoneIncoming}
          tone="teal"
        />
        <KpiCard
          label="Do Not Call"
          value={metrics?.doNotCallCount ?? 0}
          hint="Automatically blocked from campaigns"
          tooltip="Contacts who opted out of future calls. Protected across all campaigns and manual dials."
          icon={PhoneOff}
          tone="rose"
          onClick={() => navigate('/leads')}
        />
      </div>

      {metrics?.testSimulationCallsCount > 0 && (
        <div className="text-[11px] text-slate-500 px-1">
          Note: {metrics.testSimulationCallsCount} browser microphone or imported conversation test(s) are saved in Call History and excluded from phone KPI totals above.
        </div>
      )}

      {/* Human Call Transfer Summary */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between px-1">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Human Call Transfers &amp; Executive Callbacks
          </h3>
          <button
            type="button"
            onClick={() => navigate('/calls?transferredOnly=true')}
            className="inline-flex items-center gap-1 text-xs font-semibold text-teal-700 dark:text-teal-300 hover:underline"
          >
            View Transferred Calls <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <KpiCard
            label="Transfer Requests"
            value={metrics?.transferRequests ?? 0}
            hint="Calls handed over or needing an executive"
            tooltip="Total live calls where AI triggered or attempted a human call transfer."
            icon={PhoneForwarded}
            tone="teal"
            onClick={() => navigate('/calls?transferredOnly=true')}
          />
          <KpiCard
            label="Successful Transfers"
            value={metrics?.successfulTransfers ?? 0}
            hint="Confirmed executive connected"
            tooltip="Only counted when phone records explicitly confirm a senior advisor answered."
            icon={CheckCircle2}
            tone="emerald"
            onClick={() => navigate('/calls?transferredOnly=true')}
          />
          <KpiCard
            label="Unanswered Transfers"
            value={metrics?.unansweredTransfers ?? 0}
            hint="No answer, failed, or not confirmed"
            tooltip="Transfers where executive phone did not answer or provider logs did not confirm pickup."
            icon={PhoneOff}
            tone="rose"
            onClick={() => navigate('/calls?transferredOnly=true')}
          />
          <KpiCard
            label="Callbacks Pending"
            value={metrics?.callbacksPendingFromTransfers ?? 0}
            hint="Waiting for senior advisor follow-up"
            tooltip="Transferred callers waiting for your team to call back."
            icon={UserCheck}
            tone="amber"
            onClick={() => navigate('/calls?transferredOnly=true')}
          />
        </div>
      </div>

      {/* What Needs Attention + Customer Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2">
          <CardHeader
            title="What Needs Your Attention Today"
            subtitle="Prioritised tasks across site visits, interested leads, and assistant updates"
          />
          <div className="p-5">
            {attentionItems.length === 0 ? (
              <EmptyState
                icon={CheckCircle2}
                title="Everything is up to date"
                description="No pending site visits, hot leads waiting for callbacks, or script approvals right now."
              />
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {attentionItems.slice(0, 6).map((item) => (
                  <div key={item.id} className="py-3 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <AlertTriangle
                        className={`w-4 h-4 shrink-0 mt-0.5 ${
                          item.severity === 'urgent'
                            ? 'text-rose-600'
                            : item.severity === 'warning'
                              ? 'text-amber-600'
                              : 'text-teal-600'
                        }`}
                      />
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900 dark:text-white">{item.title}</div>
                        <p className="text-xs text-slate-500 mt-0.5">{item.detail}</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigate(item.route || '/')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/50 shrink-0 self-start sm:self-center"
                    >
                      {item.actionLabel}
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Customer Interest Breakdown" subtitle="Based on recorded conversations" />
          <div className="p-4 h-72 flex items-center justify-center">
            {pieData.length === 0 ? (
              <EmptyState title="No customer leads in this date range" description="Try expanding the date filter or handle new calls." />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <PieChart>
                  <Pie
                    data={pieData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius={52}
                    outerRadius={82}
                    paddingAngle={3}
                  >
                    {pieData.map((entry) => (
                      <Cell key={entry.key} fill={LEAD_PIE_COLORS[entry.key] || '#0d9488'} />
                    ))}
                  </Pie>
                  <Tooltip />
                </PieChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>
      </div>

      {/* Charts Row 2 */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader title="Phone Call Volume by Date (IST)" subtitle="Real incoming and outgoing calls on +917971414478" />
          <div className="p-4 h-72">
            {chartData.length === 0 ? (
              <EmptyState title="No phone calls recorded in this date range" description="Phone calls handled by +917971414478 will appear here automatically." />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Bar dataKey="Incoming" fill="#0d9488" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="Outgoing" fill="#0284c7" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>

        <Card>
          <CardHeader title="Lead-to-Site-Visit Funnel" subtitle="Progression from phone calls to confirmed site visits" />
          <div className="p-4 h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={funnelData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="step" tick={{ fontSize: 11 }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar dataKey="count" name="Customers / Calls" fill="#14b8a6" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>

      {/* Recent Activity */}
      <Card>
        <CardHeader title="Recent Customer & System Activity" subtitle="Latest calls, lead updates, and site visit requests (IST)" />
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {(data?.recentActivities || []).length === 0 ? (
            <EmptyState title="No recent activity in this timeframe" description="New customer calls and coordinator updates will appear here." />
          ) : (
            (data?.recentActivities || []).slice(0, 8).map((act) => (
              <div key={act.activityId} className="px-5 py-3 flex items-center justify-between gap-4 text-xs">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                    <span className="truncate">{act.title}</span>
                    {act.isSample && (
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                        Sample
                      </span>
                    )}
                  </div>
                  {act.detail && <div className="text-slate-500 truncate mt-0.5">{act.detail}</div>}
                </div>
                <div className="text-slate-400 whitespace-nowrap">{formatDateTime(act.createdAt)}</div>
              </div>
            ))
          )}
        </div>
      </Card>

      <ConfirmActionModal
        open={confirmClearOpen}
        onClose={() => setConfirmClearOpen(false)}
        onConfirm={handleClearSample}
        busy={clearing}
        title="Remove Sample Demo Records?"
        message="This will remove pre-loaded demo leads, calls, and sample site visits while preserving all real customer data and your Bambora Farms AI assistant configuration."
        confirmLabel="Remove Sample Data"
        confirmTone="danger"
      />
    </div>
  );
}
