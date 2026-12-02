import { useCallback, useEffect, useState } from 'react';
import { BarChart3, Download, Info, RefreshCw } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis
} from 'recharts';
import {
  Card,
  CardHeader,
  DateRangeBar,
  EmptyState,
  FriendlyErrorNotice,
  KpiCard,
  LoadingState,
  PageHeader,
  StatusNotice
} from '../../components/UI.jsx';
import { apiFetch, apiRawFetch } from '../../lib/api.js';
import { formatHumanDuration, formatLeadStatusLabel, humanizeError } from '../../lib/friendlyErrors.js';

export default function AnalyticsPage({ uiMode = 'simple', user }) {
  const role = user?.role || 'agent';
  const canExport = role === 'admin' || role === 'manager';

  const [data, setData] = useState(null);
  const [dateFilter, setDateFilter] = useState({ preset: 'all', dateFrom: '', dateTo: '' });
  const [busy, setBusy] = useState(true);
  const [errorObj, setErrorObj] = useState(null);

  const load = useCallback(async (range = dateFilter) => {
    setBusy(true);
    setErrorObj(null);
    try {
      const qs = new URLSearchParams();
      if (range.preset && range.preset !== 'all') qs.set('preset', range.preset);
      if (range.dateFrom) qs.set('dateFrom', range.dateFrom);
      if (range.dateTo) qs.set('dateTo', range.dateTo);
      const res = await apiFetch(`/api/analytics/overview?${qs.toString()}`);
      setData(res);
    } catch (err) {
      setErrorObj(humanizeError(err));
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

  const handleExportLeadsCsv = async () => {
    try {
      const res = await apiRawFetch('/api/leads/export');
      if (!res.ok) throw new Error('Permission required or export failed.');
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `m2w-realty-report-${dateFilter.preset || 'all'}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  if (busy && !data) return <LoadingState label="Generating M2W Realty performance report..." />;

  const m = data?.combined || {};
  const interestData = (data?.leadClassification || []).map((r) => ({
    label: formatLeadStatusLabel(r.name),
    Customers: r.value
  }));
  const volumeData = (data?.dailyCallVolume || []).map((r) => ({
    date: r.date,
    Incoming: r.inbound,
    Outgoing: r.outbound
  }));
  const campaignData = (data?.campaignPerformance || []).map((c) => ({
    name: c.name,
    Completed: c.completed,
    Interested: c.hotLeads
  }));

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Performance & Conversion"
        title="Reports & Performance"
        subtitle="Consistent phone call metrics, customer interest breakdown, and campaign outcomes."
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
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} /> Refresh
            </button>
            {canExport && (
              <button
                type="button"
                onClick={handleExportLeadsCsv}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold"
              >
                <Download className="w-3.5 h-3.5" /> Export Leads CSV
              </button>
            )}
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}

      <StatusNotice type="info" title="How These Numbers Are Calculated">
        Phone KPIs count only real incoming and outgoing calls handled on +917971414478 ({m.testSimulationCallsCount || 0} browser mic / imported transcript test sessions excluded). Average conversation duration averages only calls with recorded audio duration &gt; 0.
      </StatusNotice>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <KpiCard label="Total Phone Calls" value={m.totalCalls ?? 0} hint={`${m.totalInboundCalls ?? 0} Incoming · ${m.totalOutboundCalls ?? 0} Outgoing`} />
        <KpiCard label="Call Completion Rate" value={`${m.callSuccessRatePct ?? 0}%`} hint={`${m.aiConversationsCompleted ?? 0} completed calls`} />
        <KpiCard label="Avg Conversation Length" value={formatHumanDuration(m.avgCallDurationSeconds ?? 0)} hint={`${m.answeredCallsWithDurationCount ?? 0} conversations with audio`} />
        <KpiCard
          label="Estimated AI Cost"
          value={`$${m.estimatedApiUsageUsd ?? 0} (Estimated)`}
          hint="Estimate only — check Sarvam bill"
          tooltip="Estimated model token cost from local logs. Not an official telecom/Sarvam invoice."
          icon={Info}
        />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader title="Daily Call Volume (IST)" subtitle="Incoming vs Outgoing calls on +917971414478" />
          <div className="p-4 h-72">
            {volumeData.length === 0 ? (
              <EmptyState icon={BarChart3} title="No phone calls in selected range" description="Adjust the date filter above to inspect earlier calling activity." />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={volumeData}>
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
          <CardHeader title="Customer Interest Stages" subtitle="Qualified leads across M2W Realty pipeline" />
          <div className="p-4 h-72">
            {interestData.length === 0 ? (
              <EmptyState icon={BarChart3} title="No lead data in selected range" description="No qualified leads were created in this period." />
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={interestData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Bar dataKey="Customers" fill="#14b8a6" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </Card>
      </div>

      <Card>
        <CardHeader title="Campaign Results Overview" subtitle="Completed outreach vs interested customers generated" />
        <div className="p-4 h-64">
          {campaignData.length === 0 ? (
            <EmptyState title="No campaigns created yet" description="Launch a campaign from the Campaigns tab to see conversion metrics here." />
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={campaignData}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                <Tooltip />
                <Bar dataKey="Completed" fill="#0284c7" radius={[4, 4, 0, 0]} />
                <Bar dataKey="Interested" fill="#e11d48" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </Card>
    </div>
  );
}

