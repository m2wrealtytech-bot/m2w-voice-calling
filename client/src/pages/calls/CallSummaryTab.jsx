import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Disc,
  HelpCircle,
  Lightbulb,
  ListChecks,
  RefreshCw,
  ShieldCheck,
  Sparkles
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  CollapsibleSection,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import AuthenticatedAudioPlayer from './AuthenticatedAudioPlayer.jsx';
import { formatDateTime } from '../../lib/api.js';
import {
  formatAnalysisStatusMeta,
  formatBuyingPurposeLabel,
  formatRecordingReason,
  formatSentimentMeta
} from '../../lib/friendlyErrors.js';

function displayValue(val, fallback = 'Not discussed') {
  if (val === null || val === undefined) return fallback;
  const s = String(val).trim();
  return s ? s : fallback;
}

export default function CallSummaryTab({
  call,
  callSummary,
  lead,
  customer,
  memory,
  appointment,
  recording,
  playbackUrl,
  onRegenerate,
  regenBusy = false,
  role = 'agent',
  proposals = [],
  proposalBusy = false,
  onGenerateProposal,
  onSwitchToTab
}) {
  const canSuggestImprovements = role === 'admin' || role === 'manager';
  const analysisStatus = callSummary?.analysisStatus
    || (call?.aiSummary ? 'Summary Ready' : 'Transcript Unavailable');
  const statusMeta = formatAnalysisStatusMeta(analysisStatus);
  const structured = callSummary?.structuredLeadData || {};
  const cData = structured.customer || {};
  const pData = structured.property || {};
  const sData = structured.sales || {};

  const sentiment = callSummary?.sentiment || sData.sentiment || 'Unavailable';
  const sentimentMeta = formatSentimentMeta(sentiment);
  const interestLevel = callSummary?.interestLevel || sData.interestLevel || call?.interestClassification || lead?.classification || 'UNKNOWN';
  const callOutcome = callSummary?.callOutcome || sData.callOutcome || call?.callOutcome || 'Call Logged';

  const summaryText = callSummary?.summaryText
    || call?.aiSummary
    || statusMeta.description;

  const objections = callSummary?.objections?.length
    ? callSummary.objections
    : (sData.objections || memory?.objections || []);
  const questionsAsked = callSummary?.questionsAsked?.length
    ? callSummary.questionsAsked
    : (sData.questionsAsked || []);
  const nextActions = callSummary?.nextActions?.length
    ? callSummary.nextActions
    : (sData.nextActions || []);
  const pendingTeamActions = callSummary?.pendingTeamActions?.length
    ? callSummary.pendingTeamActions
    : (sData.pendingTeamActions || []);

  const rateText = pData.rateQuoted
    ? `${pData.rateQuoted}${pData.rateUnit ? ` ${pData.rateUnit}` : ''}${pData.rateSource ? ` (${pData.rateSource})` : ''}`
    : null;

  return (
    <div className="space-y-6">
      {/* Status + Regenerate Header Strip */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <StatusPill tone={statusMeta.tone}>{statusMeta.label}</StatusPill>
          <ClassificationBadge value={interestLevel} />
          <StatusPill tone={sentimentMeta.tone}>Sentiment: {sentimentMeta.label}</StatusPill>
          <StatusPill tone="slate">{callOutcome}</StatusPill>
          {callSummary?.adminEdited && (
            <StatusPill tone="indigo">Edited by Admin</StatusPill>
          )}
          {callSummary?.analyzedAt && (
            <span className="text-[11px] text-slate-500">
              Updated {formatDateTime(callSummary.analyzedAt)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onRegenerate}
          disabled={regenBusy}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-teal-600 hover:bg-slate-800 dark:hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${regenBusy ? 'animate-spin' : ''}`} />
          {regenBusy ? 'Regenerating Summary...' : 'Regenerate Summary'}
        </button>
      </div>

      {analysisStatus === 'Analysis Failed' && (
        <StatusNotice type="error">
          Automatic AI analysis did not finish: {callSummary?.lastError || 'Upstream analysis error.'} Click
          {' '}<strong>Regenerate Summary</strong> above to retry safely without duplicating this call.
        </StatusNotice>
      )}

      {(analysisStatus === 'Transcript Unavailable' || analysisStatus === 'Pending Transcript') && (
        <StatusNotice type="warning">
          {analysisStatus === 'Pending Transcript'
            ? 'The final transcript has not arrived from Sarvam yet. Click Regenerate Summary in a few moments to fetch the transcript and analyze it.'
            : 'This call did not contain a usable spoken transcript (for example, an unanswered ring or immediate disconnect). M2W Realty will never invent summary details.'}
        </StatusNotice>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Executive Summary & Core Requirements */}
        <Card className="lg:col-span-2">
          <CardHeader
            title="AI Call Summary & Key Takeaways"
            subtitle={
              callSummary?.analysisSource
                ? `Generated via ${callSummary.analysisSource.replace(/_/g, ' ')}${callSummary.retryCount ? ` · Retries: ${callSummary.retryCount}` : ''}`
                : 'Concise sales brief extracted from the completed call'
            }
            action={
              onSwitchToTab && (
                <button
                  type="button"
                  onClick={() => onSwitchToTab('details')}
                  className="text-xs font-semibold text-teal-700 dark:text-teal-300 hover:underline"
                >
                  Inspect Full Property Fields →
                </button>
              )
            }
          />
          <div className="p-5 space-y-5 text-xs">
            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/60">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1.5">
                <Sparkles className="w-3.5 h-3.5 text-teal-600" /> Executive Call Brief
              </div>
              <p className="text-sm text-slate-800 dark:text-slate-100 leading-relaxed whitespace-pre-line">
                {summaryText}
              </p>
            </div>

            {callSummary?.adminEdited && callSummary?.originalAiOutput?.summaryText && (
              <CollapsibleSection
                title="View Original AI Output (Before Admin Edit)"
                subtitle="Audit snapshot preserved automatically whenever an Administrator edits extracted details"
              >
                <div className="pt-3 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                  <p className="leading-relaxed">{callSummary.originalAiOutput.summaryText}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 text-[11px]">
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                      <span className="text-slate-500">AI Budget:</span>{' '}
                      <strong>{callSummary.originalAiOutput.structuredLeadData?.property?.budgetText || 'Not discussed'}</strong>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                      <span className="text-slate-500">AI Property Location:</span>{' '}
                      <strong>{callSummary.originalAiOutput.structuredLeadData?.property?.preferredPropertyLocation || 'Not discussed'}</strong>
                    </div>
                    <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/50">
                      <span className="text-slate-500">AI Customer City:</span>{' '}
                      <strong>{callSummary.originalAiOutput.structuredLeadData?.customer?.customerLocation || 'Not shared'}</strong>
                    </div>
                  </div>
                </div>
              </CollapsibleSection>
            )}

            {/* Main Property Requirements Snapshot (strictly non-mixed) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Customer Stated Budget</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {displayValue(pData.budgetText || lead?.budget || memory?.budget || customer?.budget)}
                </div>
                {rateText && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                    Rate discussed separately: {rateText}
                  </div>
                )}
              </div>

              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Preferred Property Location & Size</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {displayValue(pData.preferredPropertyLocation || lead?.preferredPropertyLocation)}
                  {pData.requiredPlotSize ? ` · ${pData.requiredPlotSize}` : ''}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Customer home city: {displayValue(cData.customerLocation || lead?.city || customer?.city, 'Not shared')}
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Property Type & Buying Purpose</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {displayValue(pData.propertyType || lead?.propertyType || memory?.propertyPreference)}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Purpose: {formatBuyingPurposeLabel(pData.buyingPurpose || lead?.buyingPurpose)}
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Site Visit Request Status</div>
                <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
                  {appointment
                    ? `${appointment.requestedTime} (${appointment.status === 'confirmed' ? 'Confirmed' : 'Pending Team Confirmation'})`
                    : sData.siteVisitRequested
                      ? `${sData.preferredSiteVisitDateTime || 'Time requested'} (Pending Confirmation)`
                      : 'Not requested on this call'}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Timeline: {displayValue(pData.purchaseTimeline || lead?.purchaseTimeline, 'Not mentioned')}
                </div>
              </div>
            </div>

            {/* Key Questions & Objections */}
            {(questionsAsked.length > 0 || objections.length > 0) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
                {questionsAsked.length > 0 && (
                  <div className="p-3.5 rounded-xl border border-slate-200/80 dark:border-slate-800 space-y-2">
                    <div className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                      <HelpCircle className="w-3.5 h-3.5 text-sky-600" /> Key Questions Asked by Customer
                    </div>
                    <ul className="space-y-1 text-slate-600 dark:text-slate-300 list-disc pl-4">
                      {questionsAsked.map((q, idx) => (
                        <li key={idx}>{q}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {objections.length > 0 && (
                  <div className="p-3.5 rounded-xl border border-amber-200/80 dark:border-amber-900/60 bg-amber-50/40 dark:bg-amber-950/20 space-y-2">
                    <div className="font-semibold text-amber-900 dark:text-amber-300 flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-600" /> Concerns / Objections Raised
                    </div>
                    <ul className="space-y-1 text-amber-900/90 dark:text-amber-200 list-disc pl-4">
                      {objections.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* Next Actions & Pending Team Actions */}
            {(nextActions.length > 0 || pendingTeamActions.length > 0) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
                <div className="p-3.5 rounded-xl border border-teal-200/80 dark:border-teal-900/60 bg-teal-50/40 dark:bg-teal-950/20 space-y-2">
                  <div className="font-semibold text-teal-900 dark:text-teal-200 flex items-center gap-1.5">
                    <ListChecks className="w-3.5 h-3.5 text-teal-600" /> Recommended Next Actions
                  </div>
                  {nextActions.length === 0 ? (
                    <div className="text-slate-500">No immediate follow-up action needed.</div>
                  ) : (
                    <ul className="space-y-1 text-slate-700 dark:text-slate-200 list-disc pl-4">
                      {nextActions.map((act, idx) => (
                        <li key={idx}>{act}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <ClipboardList className="w-3.5 h-3.5 text-indigo-600" /> Pending Sales Team Tasks
                  </div>
                  {pendingTeamActions.length === 0 ? (
                    <div className="text-slate-500">No pending coordinator approvals logged.</div>
                  ) : (
                    <ul className="space-y-1 text-slate-700 dark:text-slate-300 list-disc pl-4">
                      {pendingTeamActions.map((task, idx) => (
                        <li key={idx}>{task}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
          </div>
        </Card>

        {/* Right Sidebar: Recording Player + Consent Guard + Script Proposal */}
        <div className="space-y-6">
          <Card>
            <CardHeader title="Call Audio Recording" subtitle="Consent-verified audio playback" />
            <div className="p-5 space-y-4 text-xs">
              <div className="flex items-center gap-2">
                <Disc className={`w-4 h-4 ${playbackUrl ? 'text-emerald-600' : 'text-slate-400'}`} />
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  {formatRecordingReason(recording)}
                </span>
              </div>
              {playbackUrl ? (
                <AuthenticatedAudioPlayer url={playbackUrl} label="Play Call Recording" />
              ) : (
                <p className="text-slate-500 leading-relaxed">
                  Audio playback is shown only when a consented call recording is stored for this call. Switch to the Full
                  Conversation Transcript tab to inspect the written record.
                </p>
              )}

              <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-1.5 text-[11px] text-slate-600 dark:text-slate-300">
                <div className="font-semibold flex items-center gap-1.5 text-slate-700 dark:text-slate-200">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" /> Compliance & Verification
                </div>
                <div>Do Not Call: <strong>{sData.doNotCall || lead?.doNotCall ? 'Yes (Suppressed)' : 'No'}</strong></div>
                <div>WhatsApp Consent: <strong>{sData.whatsappConsent && !sData.doNotCall ? 'Granted on call' : 'Not granted'}</strong></div>
                <div>Site Visit Auto-Booking: <strong>Blocked (Requires Team Confirmation)</strong></div>
              </div>

              {canSuggestImprovements && onGenerateProposal && (
                <div className="pt-3 border-t border-slate-100 dark:border-slate-800 space-y-2">
                  <div className="font-semibold text-slate-700 dark:text-slate-200 flex items-center gap-1.5">
                    <Lightbulb className="w-3.5 h-3.5 text-amber-500" /> Improve Future AI Answers
                  </div>
                  <button
                    type="button"
                    disabled={proposalBusy}
                    onClick={onGenerateProposal}
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    {proposalBusy ? 'Reviewing Call...' : 'Generate Script Suggestion'}
                  </button>
                  {proposals.length > 0 && (
                    <div className="text-[11px] text-teal-700 dark:text-teal-400 flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <Link to="/agents" className="underline">{proposals.length} suggestion ready in AI Assistants</Link>
                    </div>
                  )}
                </div>
              )}
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
