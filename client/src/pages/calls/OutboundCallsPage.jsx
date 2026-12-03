import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  PhoneOutgoing,
  RefreshCw,
  ShieldCheck,
  Wrench
} from 'lucide-react';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  ConfirmActionModal,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  formatCallOutcomeLabel,
  formatHumanDuration,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

const OUTBOUND_BADGES = {
  queued: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300',
  initiated: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300',
  active: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300',
  completed: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300',
  missed: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300',
  failed: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300'
};

export default function OutboundCallsPage({ telephonyStatus, uiMode = 'simple', user }) {
  const isAdmin = user?.role === 'admin';
  const isSalesExec = user?.role === 'agent';

  const [leads, setLeads] = useState([]);
  const [outboundCalls, setOutboundCalls] = useState([]);
  const [scriptVersions, setScriptVersions] = useState([]);
  const [telephony, setTelephony] = useState(telephonyStatus || null);

  const [searchParams] = useSearchParams();
  const [selectedLeadId, setSelectedLeadId] = useState('');
  const [latestInitiatedCall, setLatestInitiatedCall] = useState(null);
  const [manualPhone, setManualPhone] = useState('');
  const [manualName, setManualName] = useState('');
  const [purpose, setPurpose] = useState('Follow-up on Bambora Farms inquiry & site visit');
  const [selectedScriptVersionId, setSelectedScriptVersionId] = useState('');
  const [consentConfirmed, setConsentConfirmed] = useState(false);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(true);
  const [dialBusy, setDialBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [overrideHours, setOverrideHours] = useState(false);
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const loadData = async () => {
    const [a, l, t, c] = await Promise.all([
      apiFetch('/api/agents'),
      apiFetch('/api/leads'),
      apiFetch('/api/telephony/status'),
      apiFetch('/api/calls?direction=outbound')
    ]);
    const agentList = a.agents || [];
    const primaryAgent = agentList.find((x) => x.isDefault) || agentList[0];
    setLeads(l.leads || []);
    setTelephony(t);
    setOutboundCalls((c.calls || []).filter((x) => x.channel === 'samvaad_outbound' || x.userPhoneNumber).slice(0, 25));

    const paramLeadId = searchParams.get('leadId');
    if (paramLeadId && !selectedLeadId) {
      const preLead = (l.leads || []).find((item) => item.leadId === paramLeadId);
      if (preLead) {
        setSelectedLeadId(preLead.leadId);
        const hasDoc = Boolean(
          preLead.consentBasis &&
          preLead.consentBasis !== 'pending_verification' &&
          preLead.consentBasis !== 'Customer opted out'
        );
        setConsentConfirmed(hasDoc && !preLead.doNotCall);
      }
    }

    if (primaryAgent) {
      const verRes = await apiFetch(`/api/agents/${primaryAgent.agentId}/versions`).catch(() => ({ versions: [] }));
      const versions = verRes.versions || [];
      setScriptVersions(versions);
      const liveVer = versions.find((v) => v.lifecycleStatus === 'live') || versions[0];
      const currentSelected = versions.find((v) => v.versionId === selectedScriptVersionId);
      if (liveVer && (!selectedScriptVersionId || !currentSelected || currentSelected.lifecycleStatus === 'archived')) {
        setSelectedScriptVersionId(liveVer.versionId);
      }
    }
  };

  useEffect(() => {
    loadData().finally(() => setBusy(false));
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      loadData().catch(() => {});
    }, 25_000);
    const onFocus = () => loadData().catch(() => {});
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedLead = leads.find((l) => l.leadId === selectedLeadId) || null;
  const targetPhone = selectedLead ? (selectedLead.phone || '') : manualPhone.trim();
  const rawCustomerName = selectedLead ? (selectedLead.name || '').trim() : manualName.trim();
  const targetName = rawCustomerName || 'Prospective Customer';

  const leadIsDnc = Boolean(selectedLead && (selectedLead.doNotCall || selectedLead.classification === 'DO_NOT_CALL'));
  const leadHasMissingPhone = Boolean(selectedLead && !String(selectedLead.phone || '').trim());
  const leadHasDocumentedConsent = selectedLead
    ? Boolean(selectedLead.consentBasis && selectedLead.consentBasis !== 'pending_verification' && selectedLead.consentBasis !== 'Customer opted out')
    : false;

  const { publicWebhook, crmRuntime } = telephony || {};
  const webhookNeedsRuntime = publicWebhook?.status === 'crm_on_start_not_ready';
  const canAttemptCall = Boolean(
    telephony?.outboundReady &&
    publicWebhook?.ok &&
    crmRuntime?.configured &&
    targetPhone &&
    consentConfirmed &&
    !leadIsDnc &&
    !leadHasMissingPhone &&
    !dialBusy
  );

  const handleSelectLead = (leadId) => {
    setSelectedLeadId(leadId);
    setErrorObj(null);
    setNotice(null);
    const l = leads.find((item) => item.leadId === leadId);
    if (l) {
      const hasDoc = Boolean(l.consentBasis && l.consentBasis !== 'pending_verification' && l.consentBasis !== 'Customer opted out');
      setConsentConfirmed(hasDoc && !l.doNotCall);
    } else {
      setConsentConfirmed(false);
    }
  };

  const executeDial = async () => {
    if (!canAttemptCall) {
      setConfirmOpen(false);
      return;
    }
    setDialBusy(true);
    setErrorObj(null);
    setNotice(null);
    try {
      const selectedVer = scriptVersions.find((v) => v.versionId === selectedScriptVersionId);
      const useExplicitVersionOverride = Boolean(
        isAdmin &&
        uiMode === 'advanced' &&
        selectedVer &&
        selectedVer.lifecycleStatus !== 'live'
      );
      const res = await apiFetch('/api/telephony/outbound', {
        method: 'POST',
        body: JSON.stringify({
          leadId: selectedLeadId || undefined,
          phone: selectedLeadId ? undefined : targetPhone,
          customerName: rawCustomerName || undefined,
          callPurpose: purpose || undefined,
          consentConfirmed,
          overrideCallingHours: isAdmin ? overrideHours : false,
          scriptVersionId: useExplicitVersionOverride ? selectedScriptVersionId : undefined,
          appVersion: useExplicitVersionOverride && selectedVer?.sarvamAppVersion ? Number(selectedVer.sarvamAppVersion) : undefined
        })
      });
      setConfirmOpen(false);
      await loadData();
      const createdCallId = res.call?.callId || res.callId || '';
      if (createdCallId) {
        setLatestInitiatedCall({
          callId: createdCallId,
          customerName: targetName,
          phone: res.phone || targetPhone,
          status: res.call?.status || 'initiated',
          startedAt: res.call?.startedAt || new Date().toISOString()
        });
      }
      setNotice({
        type: 'success',
        text: `Call initiated from +917971414478 to ${res.phone || targetName}. Status updates automatically as the call completes.`
      });
    } catch (err) {
      setConfirmOpen(false);
      setErrorObj(humanizeError(err));
    } finally {
      setDialBusy(false);
    }
  };

  const handleSyncAttempts = async () => {
    setSyncBusy(true);
    setNotice(null);
    try {
      const res = await apiFetch('/api/integrations/samvaad/sync-attempts', {
        method: 'POST',
        body: JSON.stringify({})
      });
      await loadData();
      setNotice({
        type: 'success',
        text: `Call results refreshed (${res.updated || 0} updated, ${res.imported || 0} new record(s)).`
      });
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const handleVerifySarvam = async () => {
    setVerifyBusy(true);
    setErrorObj(null);
    try {
      const res = await apiFetch('/api/integrations/verify-sarvam-voice', { method: 'POST' });
      await loadData();
      setNotice({
        type: res.connected ? 'success' : 'warning',
        text: res.connected ? 'Calling line +917971414478 verified and ready.' : (res.error || 'Calling check returned a warning.')
      });
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setVerifyBusy(false);
    }
  };

  if (busy) return <LoadingState label="Preparing outbound calling desk..." />;

  const eligibleLeads = leads.filter((l) => !l.doNotCall && l.classification !== 'DO_NOT_CALL' && String(l.phone || '').trim());

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Authorised Customer Outreach"
        title="Make a Call"
        subtitle="Call one customer directly using your official M2W Realty number +917971414478."
        actions={
          <button
            type="button"
            onClick={handleSyncAttempts}
            disabled={syncBusy}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold px-3.5 py-2 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncBusy ? 'animate-spin' : ''}`} />
            {syncBusy ? 'Updating Results...' : 'Refresh Call Results'}
          </button>
        }
      />

      {errorObj && (
        <FriendlyErrorNotice
          error={errorObj}
          showAdvanced={uiMode === 'advanced'}
          onDismiss={() => setErrorObj(null)}
        />
      )}
      {notice && <StatusNotice type={notice.type}>{notice.text}</StatusNotice>}

      {latestInitiatedCall && (
        <Card className="p-4 border-teal-200 dark:border-teal-800 bg-teal-50/40 dark:bg-teal-950/20">
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="space-y-0.5">
              <div className="font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-teal-600" />
                Active / Recent Call: {latestInitiatedCall.customerName} ({latestInitiatedCall.phone})
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                Status:{' '}
                <strong className="uppercase">
                  {outboundCalls.find((c) => c.callId === latestInitiatedCall.callId)?.status || latestInitiatedCall.status}
                </strong>
                {' · '}Started {formatDateTime(latestInitiatedCall.startedAt)}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={syncBusy}
                onClick={handleSyncAttempts}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 font-semibold hover:bg-slate-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${syncBusy ? 'animate-spin' : ''}`} />
                Check Call Result
              </button>
              <Link
                to={`/calls/${latestInitiatedCall.callId}`}
                className="inline-flex items-center gap-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-3 py-1.5 font-semibold"
              >
                View Result &amp; Transcript
              </Link>
            </div>
          </div>
        </Card>
      )}

      {!telephony?.outboundReady && (
        <StatusNotice type="warning" title="Outbound Calling Needs Verification">
          The +917971414478 calling line is not verified as ready for outgoing calls right now. Ask your Administrator to check connection status below.
        </StatusNotice>
      )}
      {telephony?.outboundReady && publicWebhook && !publicWebhook.ok && !webhookNeedsRuntime && (
        <StatusNotice
          type="warning"
          title={publicWebhook.isTunnelDisconnected ? 'Public HTTPS Tunnel Disconnected' : 'Public HTTPS Endpoint Needs Verification'}
        >
          {publicWebhook.detail} {publicWebhook.actionHint}
        </StatusNotice>
      )}
      {telephony?.outboundReady && (webhookNeedsRuntime || (publicWebhook?.ok && !crmRuntime?.configured)) && (
        <StatusNotice type="warning" title="CRM Assistant Runtime Verification Required">
          {webhookNeedsRuntime
            ? publicWebhook.detail
            : 'Sarvam cloud calls require a published CRM script and a verified on_start hook. Open System Health or AI Assistant to verify the runtime.'}
        </StatusNotice>
      )}

      {/* Single-Task Business Call Card */}
      <Card>
        <CardHeader
          title="Place an AI Sales Call"
          subtitle="Select an authorised customer from your CRM or enter an opted-in phone number"
          action={
            <StatusPill tone={telephony?.outboundReady ? 'emerald' : 'amber'}>
              <CheckCircle2 className="w-3.5 h-3.5" />
              Caller ID: +917971414478
            </StatusPill>
          }
        />
        <div className="p-5 space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <label className="block space-y-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-200">1. Choose Customer</span>
              <select
                value={selectedLeadId}
                onChange={(e) => handleSelectLead(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
              >
                <option value="">-- Enter Phone Manually --</option>
                {leads.map((l) => {
                  const dnc = l.doNotCall || l.classification === 'DO_NOT_CALL';
                  const noPhone = !String(l.phone || '').trim();
                  return (
                    <option key={l.leadId} value={l.leadId} disabled={dnc || noPhone}>
                      {l.name} ({l.phone ? (isSalesExec ? maskPhoneDisplay(l.phone) : l.phone) : 'No Phone'})
                      {dnc ? ' — DO NOT CALL' : noPhone ? ' — Missing Phone' : ''}
                    </option>
                  );
                })}
              </select>
              <p className="text-[11px] text-slate-500">
                {eligibleLeads.length} eligible customer(s) ready with valid phone numbers. Do Not Call contacts are automatically locked.
              </p>
            </label>

            <div className="space-y-1.5">
              <span className="font-semibold text-slate-700 dark:text-slate-200">2. Call Purpose</span>
              <select
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
              >
                <option value="Follow-up on Bambora Farms inquiry & site visit">Follow-up on Bambora Farms Enquiry</option>
                <option value="Confirm requested weekend site visit timing">Confirm Requested Site Visit Timing</option>
                <option value="Reconnect with earlier warm enquiry">Reconnect with Earlier Enquiry</option>
              </select>
              <p className="text-[11px] text-slate-500">
                Using active published Bambora Farms AI Assistant (v{telephony?.appVersion || 2}).
              </p>
            </div>
          </div>

          {!selectedLeadId && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              <label className="block space-y-1">
                <span className="font-semibold text-slate-700 dark:text-slate-200">Customer Name</span>
                <input
                  type="text"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="e.g., Rajesh Sharma"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-semibold text-slate-700 dark:text-slate-200">Phone Number</span>
                <input
                  type="tel"
                  value={manualPhone}
                  onChange={(e) => setManualPhone(e.target.value)}
                  placeholder="e.g., +91 98290 12345"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs font-mono"
                />
              </label>
            </div>
          )}

          {selectedLead && (leadIsDnc || leadHasMissingPhone) && (
            <StatusNotice type="error" title="This customer cannot be called">
              {leadIsDnc
                ? 'This customer is marked Do Not Call. Calling is blocked for compliance.'
                : 'No phone number is saved for this customer. Update their phone in Customers & Leads first.'}
            </StatusNotice>
          )}

          {/* Consent Check */}
          <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 cursor-pointer">
            <input
              type="checkbox"
              checked={consentConfirmed}
              onChange={(e) => setConsentConfirmed(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
            />
            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-100">
                Customer Consent Confirmed
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">
                I confirm this customer submitted an enquiry or agreed to receive a call from M2W Realty.
                {selectedLead && (
                  <span className="ml-1 font-medium text-teal-700 dark:text-teal-400">
                    ({leadHasDocumentedConsent ? `Saved basis: ${selectedLead.consentBasis}` : 'No saved consent on file — confirm before calling'})
                  </span>
                )}
              </div>
            </div>
          </label>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="inline-flex items-center gap-1.5 text-[11px] text-slate-500">
              <ShieldCheck className="w-3.5 h-3.5 text-teal-600" />
              Calling hours guard ({telephony?.callingHours?.start || '00:00'}–{telephony?.callingHours?.end || '23:59'} {telephony?.callingHours?.timezone === 'Asia/Kolkata' ? 'IST' : (telephony?.callingHours?.timezone || 'IST')}) & DNC checks run automatically.
            </div>
            <button
              type="button"
              disabled={!canAttemptCall}
              onClick={() => setConfirmOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 disabled:opacity-45 text-white text-xs font-semibold px-5 py-2.5 shadow-xs"
            >
              <PhoneOutgoing className="w-4 h-4" />
              Call Now
            </button>
          </div>
        </div>
      </Card>

      {/* Recent Outgoing Calls */}
      <Card>
        <CardHeader
          title="Recent Outgoing Calls"
          subtitle="Live status of calls placed from +917971414478"
        />
        {outboundCalls.length === 0 ? (
          <EmptyState
            icon={PhoneOutgoing}
            title="No outgoing calls placed yet"
            description="Calls initiated above or via Campaigns appear here with live status and summaries."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                <tr>
                  <th className="px-4 py-2.5">Customer / Number</th>
                  <th className="px-4 py-2.5">Status</th>
                  <th className="px-4 py-2.5">Duration</th>
                  <th className="px-4 py-2.5">Summary</th>
                  <th className="px-4 py-2.5">When</th>
                  <th className="px-4 py-2.5 text-right">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {outboundCalls.map((c) => {
                  const statusStyle = OUTBOUND_BADGES[c.status] || OUTBOUND_BADGES.initiated;
                  return (
                    <tr key={c.callId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-medium text-slate-900 dark:text-white">
                        {isSalesExec ? maskPhoneDisplay(c.userPhoneNumber) : (c.userPhoneNumber || '—')}
                      </td>
                      <td className="px-4 py-3">
                        <span className={`inline-flex px-2 py-0.5 rounded-md border text-[11px] font-semibold ${statusStyle}`}>
                          {formatCallOutcomeLabel(c)}
                        </span>
                      </td>
                      <td className="px-4 py-3">{formatHumanDuration(c.durationSeconds)}</td>
                      <td className="px-4 py-3 max-w-xs truncate text-slate-600 dark:text-slate-300">{c.aiSummary || '—'}</td>
                      <td className="px-4 py-3 text-slate-400 whitespace-nowrap">{formatDateTime(c.startedAt)}</td>
                      <td className="px-4 py-3 text-right">
                        <Link
                          to={`/calls/${c.callId}`}
                          className="text-teal-700 dark:text-teal-300 font-semibold hover:underline"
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
        )}
      </Card>

      {/* Admin Only Quick Connection & Override Tools */}
      {isAdmin && (
        <CollapsibleSection
          title="Administrator Controls: Version Override & Connection Check"
          subtitle="Strictly for Technical Administrators verifying Sarvam Voice Agents or testing draft script versions."
          badge={<StatusPill tone="indigo"><Wrench className="w-3 h-3" /> Admin Only</StatusPill>}
          defaultOpen={uiMode === 'advanced'}
        >
          <div className="pt-3 space-y-3 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="block space-y-1">
                <span className="font-semibold text-slate-700 dark:text-slate-200">Select Sarvam Script Version</span>
                <select
                  value={selectedScriptVersionId}
                  onChange={(e) => setSelectedScriptVersionId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
                >
                  {scriptVersions.map((v) => (
                    <option key={v.versionId} value={v.versionId}>
                      {v.label || v.versionId} ({v.lifecycleStatus} · Sarvam v{v.sarvamAppVersion ?? '?'})
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex items-center gap-2 pt-5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideHours}
                  onChange={(e) => setOverrideHours(e.target.checked)}
                />
                <span>Admin override calling hours window (for internal test call only)</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <span className="text-[11px] font-mono text-slate-500">
                Deployment: {telephony?.deploymentId || 'Not set'} · Connection: {telephony?.connectionId || 'Not set'}
              </span>
              <button
                type="button"
                onClick={handleVerifySarvam}
                disabled={verifyBusy}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 font-semibold hover:opacity-90 disabled:opacity-50"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                {verifyBusy ? 'Verifying...' : 'Verify Sarvam Line (+917971414478)'}
              </button>
            </div>
          </div>
        </CollapsibleSection>
      )}

      <ConfirmActionModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={executeDial}
        busy={dialBusy}
        title="Confirm Outgoing AI Call"
        message={`Start a real phone call from +917971414478 to ${targetName} (${isSalesExec ? maskPhoneDisplay(targetPhone) : targetPhone}) for "${purpose}"?`}
        confirmLabel="Yes, Call Now"
        confirmTone="primary"
      />
    </div>
  );
}

