import { useEffect, useState } from 'react';
import { Bot, User, Volume2 } from 'lucide-react';
import { apiFetch, apiRawFetch, formatDateTime } from '../../lib/api.js';
import {
  formatCallOutcomeLabel,
  formatHumanDuration,
  formatLeadStatusLabel,
  humanizeError
} from '../../lib/friendlyErrors.js';
import { CollapsibleSection, FriendlyErrorNotice, Modal } from '../UI.jsx';

export default function SimpleConversationModal({ callId, onClose, uiMode = 'simple' }) {
  const isAdvanced = uiMode === 'advanced';
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [audioUrl, setAudioUrl] = useState('');

  useEffect(() => {
    if (!callId) {
      setData(null);
      setAudioUrl('');
      return;
    }
    let revokedUrl = '';
    const load = async () => {
      setLoading(true);
      setError(null);
      setAudioUrl('');
      try {
        const res = await apiFetch(`/api/calls/${callId}`);
        setData(res);

        // Fetch authenticated audio ONLY when a real stored recording exists
        if (res.recording?.recordingId && res.recording?.storagePath) {
          const audioPath = res.recording.audioApiPath || `/api/samvaad/recordings/${res.recording.recordingId}/audio`;
          const audioResp = await apiRawFetch(audioPath);
          if (audioResp.ok) {
            const blob = await audioResp.blob();
            revokedUrl = URL.createObjectURL(blob);
            setAudioUrl(revokedUrl);
          }
        }
      } catch (err) {
        setError(humanizeError(err));
      } finally {
        setLoading(false);
      }
    };
    load();

    return () => {
      if (revokedUrl) URL.revokeObjectURL(revokedUrl);
    };
  }, [callId]);

  const call = data?.call;
  const lead = data?.lead;
  const customer = data?.customer;
  const memory = data?.memory;
  const appointment = data?.appointment;
  const transcript = data?.transcript;
  const recording = data?.recording;

  const customerDisplayName =
    (customer?.name && !customer.name.startsWith('Caller ') ? customer.name : '') ||
    lead?.name ||
    call?.callerNumber ||
    'Customer';
  const requirement =
    lead?.requirementSummary ||
    memory?.previousSummary ||
    call?.summary ||
    (lead?.budget ? `Budget ${lead.budget}` : '') ||
    'Bambora Farms property enquiry';
  const nextAction =
    appointment?.preferredDate
      ? `Site visit planned: ${appointment.preferredDate}`
      : lead?.nextAction ||
        (call?.classification === 'NEEDS_HUMAN'
          ? 'Sales executive callback recommended'
          : 'Review lead & follow up if interested');

  const turns = Array.isArray(transcript?.turns) ? transcript.turns : [];
  const rawTranscriptText = transcript?.fullText || call?.transcriptText || '';

  return (
    <Modal
      open={Boolean(callId)}
      onClose={onClose}
      title="Customer Conversation"
      subtitle={call ? `${formatDateTime(call.startedAt || call.createdAt)} · ${call.direction === 'outbound' ? 'Outbound Call' : 'Inbound Call'}` : ''}
      maxWidth="max-w-3xl"
      footer={
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg bg-slate-900 dark:bg-teal-600 text-white px-4 py-2 text-xs font-semibold"
        >
          Close
        </button>
      }
    >
      {loading && <div className="py-8 text-center text-xs text-slate-500">Loading conversation summary...</div>}
      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} />}

      {!loading && call && (
        <div className="space-y-4">
          {/* Plain-English Customer Summary Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3">
              <div className="text-[11px] text-slate-500 font-medium">Customer</div>
              <div className="font-bold text-slate-900 dark:text-white mt-0.5">{customerDisplayName}</div>
              {(call.callerNumber || customer?.phone) && (
                <div className="text-[11px] text-slate-500 mt-0.5">{call.direction === 'outbound' ? call.calleeNumber : call.callerNumber}</div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3">
              <div className="text-[11px] text-slate-500 font-medium">Call Duration</div>
              <div className="font-bold text-slate-900 dark:text-white mt-0.5">
                {formatHumanDuration(call.durationSeconds)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3">
              <div className="text-[11px] text-slate-500 font-medium">Call Outcome</div>
              <div className="font-bold text-slate-900 dark:text-white mt-0.5">
                {formatCallOutcomeLabel(call, lead)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3">
              <div className="text-[11px] text-slate-500 font-medium">Lead Status</div>
              <div className="font-bold text-teal-700 dark:text-teal-300 mt-0.5">
                {formatLeadStatusLabel(call.classification || lead?.classification || lead?.leadStatus)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3 sm:col-span-2">
              <div className="text-[11px] text-slate-500 font-medium">Customer Requirement</div>
              <div className="font-medium text-slate-800 dark:text-slate-200 mt-0.5 leading-relaxed">{requirement}</div>
            </div>

            <div className="rounded-xl border border-teal-200/80 dark:border-teal-900/60 bg-teal-50/50 dark:bg-teal-950/20 p-3 sm:col-span-3">
              <div className="text-[11px] font-semibold text-teal-700 dark:text-teal-300">Next Action</div>
              <div className="font-semibold text-slate-900 dark:text-white mt-0.5">{nextAction}</div>
            </div>
          </div>

          {/* Conditional Real Recording Audio */}
          {audioUrl ? (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
                <Volume2 className="w-4 h-4 text-teal-600" />
                Call Recording
              </div>
              <audio controls src={audioUrl} className="w-full h-9" />
            </div>
          ) : recording?.recordingId ? (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 px-3.5 py-2.5 text-[11px] text-slate-500">
              Recording file has not finished syncing yet or is restricted to administrators.
            </div>
          ) : (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/30 px-3.5 py-2.5 text-[11px] text-slate-500">
              No audio recording was stored for this conversation.
            </div>
          )}

          {/* Expandable Full Transcript */}
          <CollapsibleSection
            title="View Full Transcript"
            subtitle={turns.length > 0 ? `${turns.length} conversation messages` : 'Complete conversation log'}
            defaultOpen
          >
            <div className="pt-3 max-h-72 overflow-y-auto space-y-2.5">
              {turns.length > 0 ? (
                turns.map((t, idx) => {
                  const isCustomer = String(t.speaker || t.role || '').toLowerCase().includes('user') || String(t.speaker || '').toLowerCase().includes('customer');
                  return (
                    <div key={idx} className={`flex items-start gap-2 text-xs ${isCustomer ? 'justify-end' : ''}`}>
                      {!isCustomer && (
                        <div className="w-6 h-6 rounded-full bg-teal-600 text-white grid place-items-center shrink-0 mt-0.5">
                          <Bot className="w-3 h-3" />
                        </div>
                      )}
                      <div
                        className={`max-w-[85%] rounded-xl px-3 py-2 leading-relaxed ${
                          isCustomer
                            ? 'bg-slate-800 text-white'
                            : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100'
                        }`}
                      >
                        <div className="text-[10px] opacity-70 mb-0.5 font-semibold">
                          {isCustomer ? 'Customer' : 'Bambora AI'}
                        </div>
                        {t.text || t.content}
                      </div>
                      {isCustomer && (
                        <div className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-700 grid place-items-center shrink-0 mt-0.5">
                          <User className="w-3 h-3" />
                        </div>
                      )}
                    </div>
                  );
                })
              ) : rawTranscriptText ? (
                <pre className="whitespace-pre-wrap text-xs text-slate-700 dark:text-slate-300 font-sans leading-relaxed">
                  {rawTranscriptText}
                </pre>
              ) : (
                <p className="text-xs text-slate-500">Full transcript text was not captured for this call.</p>
              )}
            </div>
          </CollapsibleSection>

          {isAdvanced && (
            <CollapsibleSection title="View Technical Details (Admin Only)">
              <pre className="mt-2 text-[10px] font-mono overflow-x-auto text-slate-700 dark:text-slate-300">
                {JSON.stringify(
                  {
                    callId: call.callId,
                    interactionId: call.interactionId,
                    sarvamAppVersion: call.appVersion,
                    channel: call.channel,
                    status: call.status,
                    eventsCount: (data?.events || []).length
                  },
                  null,
                  2
                )}
              </pre>
            </CollapsibleSection>
          )}
        </div>
      )}
    </Modal>
  );
}

