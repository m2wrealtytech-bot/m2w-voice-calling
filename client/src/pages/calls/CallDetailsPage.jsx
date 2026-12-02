import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  CalendarPlus,
  CheckCircle2,
  ClipboardList,
  MessageSquareText,
  PhoneForwarded,
  PhoneOff,
  Sparkles,
  UserCheck
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  CollapsibleSection,
  FriendlyErrorNotice,
  LoadingState,
  Modal,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import AuthenticatedAudioPlayer from './AuthenticatedAudioPlayer.jsx';
import CallSummaryTab from './CallSummaryTab.jsx';
import CallTranscriptTab from './CallTranscriptTab.jsx';
import CallLeadDetailsTab from './CallLeadDetailsTab.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  TRANSFER_STATUS_META,
  formatAnalysisStatusMeta,
  formatCallOutcomeLabel,
  formatChannelLabel,
  formatHumanDuration,
  formatRecordingReason,
  formatTransferStatusLabel,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

const DETAIL_TABS = [
  { id: 'summary', label: 'Call Summary', icon: Sparkles },
  { id: 'transcript', label: 'Full Conversation', icon: MessageSquareText },
  { id: 'details', label: 'Customer Requirements', icon: ClipboardList },
  { id: 'recording', label: 'Recording', icon: CheckCircle2 }
];

export default function CallDetailsPage({ uiMode = 'simple', user, onRefreshNotifications }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const role = user?.role || 'agent';
  const isSalesExec = role === 'agent';
  const canSuggestImprovements = role === 'admin' || role === 'manager';

  const initialTab = DETAIL_TABS.some((t) => t.id === searchParams.get('tab')) ? searchParams.get('tab') : 'summary';
  const [activeTab, setActiveTab] = useState(initialTab);

  const [detail, setDetail] = useState(null);
  const [proposals, setProposals] = useState([]);
  const [busy, setBusy] = useState(true);
  const [proposalBusy, setProposalBusy] = useState(false);
  const [regenBusy, setRegenBusy] = useState(false);
  const [saveCorrectionBusy, setSaveCorrectionBusy] = useState(false);

  const [visitModalOpen, setVisitModalOpen] = useState(false);
  const [visitDateText, setVisitDateText] = useState('');
  const [visitNotes, setVisitNotes] = useState('');
  const [visitBusy, setVisitBusy] = useState(false);
  const [transferBusy, setTransferBusy] = useState(false);

  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const switchTab = (tabId) => {
    setActiveTab(tabId);
    const next = new URLSearchParams(searchParams);
    next.set('tab', tabId);
    setSearchParams(next, { replace: true });
  };

  const load = useCallback(async () => {
    setBusy(true);
    setErrorObj(null);
    try {
      const [d, p] = await Promise.all([
        apiFetch(`/api/calls/${id}`),
        apiFetch(`/api/learning/proposals?callId=${encodeURIComponent(id)}`).catch(() => ({ proposals: [] }))
      ]);
      setDetail(d);
      setProposals(p.proposals || []);
      setVisitDateText(d.lead?.preferredVisitTime || '');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  const handleRegenerateSummary = async () => {
    setRegenBusy(true);
    setNotice(null);
    setErrorObj(null);
    try {
      const res = await apiFetch(`/api/calls/${id}/regenerate-summary`, {
        method: 'POST',
        body: JSON.stringify({ mode: 'auto', fetchRemoteTranscript: true })
      });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      const status = res.callSummary?.analysisStatus || 'Updated';
      if (res.ok === false && res.error) {
        setErrorObj(humanizeError(new Error(res.error)));
      } else {
        setNotice(`AI Call Summary refreshed cleanly (${status}).`);
      }
    } catch (err) {
      await load().catch(() => {});
      setErrorObj(humanizeError(err));
    } finally {
      setRegenBusy(false);
    }
  };

  const handleSaveCorrections = async (payload) => {
    setSaveCorrectionBusy(true);
    setNotice(null);
    setErrorObj(null);
    try {
      await apiFetch(`/api/calls/${id}/summary-corrections`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('Corrections saved cleanly. Original AI output remains preserved in audit history.');
      return true;
    } catch (err) {
      setErrorObj(humanizeError(err));
      return false;
    } finally {
      setSaveCorrectionBusy(false);
    }
  };

  const handleGenerateProposal = async () => {
    setProposalBusy(true);
    setNotice(null);
    setErrorObj(null);
    try {
      await apiFetch(`/api/calls/${id}/generate-proposal`, { method: 'POST', body: JSON.stringify({ force: true }) });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('AI Assistant improvement suggestion created for Manager/Admin review in AI Assistants.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setProposalBusy(false);
    }
  };

  const handleCreateVisitRequest = async (e) => {
    e.preventDefault();
    if (!visitDateText.trim()) return;
    setVisitBusy(true);
    setErrorObj(null);
    try {
      await apiFetch('/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          leadId: detail?.lead?.leadId || '',
          leadName: detail?.lead?.name || detail?.customer?.name || 'Customer Enquiry',
          leadPhone: detail?.call?.userPhoneNumber || detail?.lead?.phone || '',
          requestedTime: visitDateText.trim(),
          sourceCallId: detail?.call?.callId || '',
          notes: visitNotes.trim(),
          status: 'requested'
        })
      });
      setVisitModalOpen(false);
      setVisitNotes('');
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('Site visit request logged in Visits & Follow-ups (waiting for team date/time confirmation).');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setVisitBusy(false);
    }
  };

  const handleMarkDnc = async () => {
    if (!detail?.lead?.leadId) return;
    try {
      await apiFetch(`/api/leads/${detail.lead.leadId}`, {
        method: 'PATCH',
        body: JSON.stringify({ doNotCall: true, classification: 'DO_NOT_CALL' })
      });
      await load();
      setNotice('Customer marked Do Not Call and removed from future campaigns.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  const handleMarkTransferCallbackDone = async () => {
    const trId = detail?.transfer?.transferId || detail?.call?.transferId;
    if (!trId) return;
    setTransferBusy(true);
    setErrorObj(null);
    try {
      await apiFetch(`/api/transfers/${trId}`, {
        method: 'PATCH',
        body: JSON.stringify({ callbackStatus: 'completed', callbackRequired: false })
      });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('Marked executive callback as completed.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setTransferBusy(false);
    }
  };

  if (busy && !detail) return <LoadingState label="Opening conversation details..." />;
  if (!detail?.call) {
    return (
      <div className="space-y-4">
        <Link to="/calls" className="inline-flex items-center gap-1.5 text-xs font-semibold text-teal-700 hover:underline">
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Call History
        </Link>
        {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} />}
      </div>
    );
  }

  const { call, callSummary, transfer, lead, customer, memory, appointment, transcript, recording, events } = detail;
  const displayName = callSummary?.structuredLeadData?.customer?.customerName
    || lead?.name
    || customer?.name
    || (call.userPhoneNumber ? 'Incoming Caller' : 'Practice Conversation');
  const rawPhone = call.userPhoneNumber || call.callerNumber || lead?.phone || customer?.phone || '';
  const displayPhone = rawPhone ? (isSalesExec ? maskPhoneDisplay(rawPhone) : rawPhone) : 'Practice / No Phone';
  const playbackUrl = recording?.status === 'stored' ? `/api/recordings/${recording.recordingId}/audio` : '';
  const forwardedAudioUrl =
    transfer?.transferId && transfer?.forwardedRecordingStatus === 'stored' && canSuggestImprovements
      ? `/api/transfers/${transfer.transferId}/recording`
      : '';
  const showTransferStory = Boolean(transfer || call.transferRequested);
  const transferStatus = transfer?.transferStatus || call.transferStatus || 'status_not_confirmed';
  const transferMeta = TRANSFER_STATUS_META[transferStatus] || TRANSFER_STATUS_META.status_not_confirmed;
  const summaryStatusMeta = formatAnalysisStatusMeta(
    callSummary?.analysisStatus || (call.aiSummary ? 'Summary Ready' : 'Transcript Unavailable')
  );

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <Link to="/calls" className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-teal-700">
          <ArrowLeft className="w-3.5 h-3.5" /> Back to Call History
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          {lead?.leadId && (
            <button
              type="button"
              onClick={() => navigate(`/leads?lead=${lead.leadId}`)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-50"
            >
              <UserCheck className="w-3.5 h-3.5 text-teal-600" /> View Customer Profile
            </button>
          )}
          <button
            type="button"
            onClick={() => setVisitModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold"
          >
            <CalendarPlus className="w-3.5 h-3.5" /> Log Site Visit / Follow-up
          </button>
          {lead?.leadId && !lead.doNotCall && (
            <button
              type="button"
              onClick={handleMarkDnc}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-semibold hover:bg-rose-100"
            >
              <PhoneOff className="w-3.5 h-3.5" /> Mark Do Not Call
            </button>
          )}
        </div>
      </div>

      <PageHeader
        eyebrow={`${formatChannelLabel(call.channel)} · ${formatDateTime(call.startedAt)}`}
        title={displayName}
        subtitle={`Phone: ${displayPhone} · Length: ${formatHumanDuration(call.durationSeconds)}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone={summaryStatusMeta.tone}>{summaryStatusMeta.label}</StatusPill>
            <ClassificationBadge value={callSummary?.interestLevel || call.interestClassification || lead?.classification} />
            <StatusPill tone="slate">{callSummary?.callOutcome || formatCallOutcomeLabel(call, lead)}</StatusPill>
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      {/* 4-Step Human Call Transfer Story (Honest Status Only) */}
      {showTransferStory && (
        <Card>
          <CardHeader
            title="Human Call Transfer Story"
            subtitle="Step-by-step record of how this conversation was handed over to a senior M2W executive"
            action={
              <StatusPill tone={transferMeta.tone || 'amber'}>
                {formatTransferStatusLabel(transferStatus)}
              </StatusPill>
            }
          />
          <div className="p-5 space-y-4 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] font-semibold text-slate-500">1. Why Transfer Happened</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-1 leading-snug">
                  {transfer?.transferTriggerReason || call.transferTriggerReason || 'Customer requested a senior human advisor'}
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] font-semibold text-slate-500">2. When Attempted &amp; Executive</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-1">
                  {formatDateTime(transfer?.transferAttemptedAt || call.endedAt || call.startedAt)}
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  {transfer?.executiveName || 'M2W Senior Sales Executive'}
                  {(transfer?.transferDestination || call.transferDestination)
                    ? ` · ${transfer?.transferDestination || call.transferDestination}`
                    : ''}
                </div>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] font-semibold text-slate-500">3. Transfer Outcome</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-1 flex items-center gap-1.5">
                  <PhoneForwarded className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                  {formatTransferStatusLabel(transferStatus)}
                </div>
                <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                  {transfer?.failureReason || transferMeta.summary}
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800 flex flex-col justify-between gap-2">
                <div>
                  <div className="text-[11px] font-semibold text-slate-500">4. Follow-Up Action Needed</div>
                  <div className="font-semibold text-slate-900 dark:text-white mt-1">
                    {transfer?.callbackStatus === 'completed'
                      ? 'Callback Completed'
                      : transfer?.callbackRequired
                        ? 'Priority Team Callback Required'
                        : 'No Callback Needed'}
                  </div>
                </div>
                {canSuggestImprovements && transfer?.transferId && transfer?.callbackRequired && transfer?.callbackStatus !== 'completed' && (
                  <button
                    type="button"
                    disabled={transferBusy}
                    onClick={handleMarkTransferCallbackDone}
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-[11px] font-semibold disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    {transferBusy ? 'Updating...' : 'Mark Callback Done'}
                  </button>
                )}
              </div>
            </div>

            {forwardedAudioUrl && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <AuthenticatedAudioPlayer url={forwardedAudioUrl} label="Listen to Executive Forwarded Call Audio" />
              </div>
            )}
          </div>
        </Card>
      )}

      {/* 3-Tab Call Details Navigation */}
      <div
        role="tablist"
        aria-label="Call Details Tabs"
        className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3"
      >
        {DETAIL_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => switchTab(tab.id)}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-semibold transition ${
                isActive
                  ? 'bg-teal-600 text-white shadow-sm'
                  : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      {activeTab === 'summary' && (
        <CallSummaryTab
          call={call}
          callSummary={callSummary}
          lead={lead}
          customer={customer}
          memory={memory}
          appointment={appointment}
          recording={recording}
          playbackUrl={playbackUrl}
          onRegenerate={handleRegenerateSummary}
          regenBusy={regenBusy}
          role={role}
          proposals={proposals}
          proposalBusy={proposalBusy}
          onGenerateProposal={handleGenerateProposal}
          onSwitchToTab={switchTab}
        />
      )}

      {activeTab === 'transcript' && (
        <CallTranscriptTab
          call={call}
          callSummary={callSummary}
          transcript={transcript}
          playbackUrl={playbackUrl}
          recording={recording}
        />
      )}

      {activeTab === 'details' && (
        <CallLeadDetailsTab
          call={call}
          callSummary={callSummary}
          lead={lead}
          customer={customer}
          memory={memory}
          appointment={appointment}
          role={role}
          isSalesExec={isSalesExec}
          onSaveCorrections={handleSaveCorrections}
          saveBusy={saveCorrectionBusy}
        />
      )}

      {activeTab === 'recording' && (
        <Card>
          <CardHeader
            title="Call Recording & Audio Playback"
            subtitle="Authenticated customer call audio from +917971414478 when recording consent and provider audio are available"
            action={
              <StatusPill tone={playbackUrl ? 'emerald' : 'slate'}>
                {playbackUrl ? 'Recording Available' : formatRecordingReason(recording)}
              </StatusPill>
            }
          />
          <div className="p-5 space-y-4 text-xs">
            {playbackUrl ? (
              <AuthenticatedAudioPlayer url={playbackUrl} label="Listen to Customer Call Recording" />
            ) : (
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-4 text-slate-600 dark:text-slate-300">
                {formatRecordingReason(recording)}
              </div>
            )}

            {forwardedAudioUrl && (
              <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                <AuthenticatedAudioPlayer url={forwardedAudioUrl} label="Listen to Executive Forwarded Call Audio" />
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Call Duration</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">{formatHumanDuration(call.durationSeconds)}</div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Channel</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">{formatChannelLabel(call.channel)}</div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-800">
                <div className="text-[11px] text-slate-500">Recording Consent</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {call.recordingConsent ? 'Confirmed' : 'Standard Call Log'}
                </div>
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* Admin Only Technical Diagnostics */}
      {(role === 'admin' || uiMode === 'advanced') && (
        <CollapsibleSection
          title="Technical Call Diagnostics (Admin Only)"
          subtitle="Internal identifiers, raw Sarvam interaction IDs, and webhook audit events"
          defaultOpen={uiMode === 'advanced'}
        >
          <div className="pt-3 grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] font-mono">
            <div>callId: {call.callId}</div>
            <div>summaryId: {callSummary?.summaryId || '—'}</div>
            <div>interactionId: {call.interactionId || '—'}</div>
            <div>attemptId: {call.attemptId || '—'}</div>
            <div>channel: {call.channel}</div>
            <div>agentPhoneNumber: {call.agentPhoneNumber || '+917971414478'}</div>
            <div>analysisStatus: {callSummary?.analysisStatus || '—'}</div>
            <div>eventsLogged: {(events || []).length}</div>
            {showTransferStory && (
              <>
                <div>transferId: {transfer?.transferId || call.transferId || '—'}</div>
                <div>transferStatus: {transferStatus}</div>
                <div>providerEndReason: {transfer?.providerEndReason || call.providerEndReason || '—'}</div>
                <div>forwardedInteractionId: {transfer?.forwardedInteractionId || call.forwardedInteractionId || '—'}</div>
              </>
            )}
          </div>
        </CollapsibleSection>
      )}

      <Modal
        open={visitModalOpen}
        onClose={() => setVisitModalOpen(false)}
        title="Log Customer Site Visit or Follow-up"
        subtitle="Visits remain 'Waiting for Confirmation' until a team member confirms exact date & time."
        footer={
          <>
            <button type="button" onClick={() => setVisitModalOpen(false)} className="px-3.5 py-2 rounded-lg border text-xs font-medium">
              Cancel
            </button>
            <button
              type="submit"
              form="call-detail-visit-form"
              disabled={visitBusy || !visitDateText.trim()}
              className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold disabled:opacity-50"
            >
              {visitBusy ? 'Saving...' : 'Save Visit Request'}
            </button>
          </>
        }
      >
        <form id="call-detail-visit-form" onSubmit={handleCreateVisitRequest} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="font-semibold">Customer Requested Time / Note</span>
            <input
              type="text"
              required
              value={visitDateText}
              onChange={(e) => setVisitDateText(e.target.value)}
              placeholder="e.g., This Sunday 11 AM or 2026-11-18 4:00 PM"
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </label>
          <label className="block space-y-1">
            <span className="font-semibold">Coordinator Notes</span>
            <textarea
              rows={3}
              value={visitNotes}
              onChange={(e) => setVisitNotes(e.target.value)}
              placeholder="Pickup location, family members attending, questions about Bambora Farms..."
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </label>
        </form>
      </Modal>
    </div>
  );
}
