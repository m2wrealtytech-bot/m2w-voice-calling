import { useEffect, useState } from 'react';
import { CheckCircle2, Eye, Sparkles, XCircle } from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import { Card, CardHeader, CollapsibleSection, EmptyState, FriendlyErrorNotice, StatusNotice } from '../UI.jsx';

function cleanIssueSentence(raw) {
  return String(raw || '')
    .replace(/(\d+)\.\d+s\b/g, (_, whole) => `${whole} seconds`)
    .replace(/\(USER_ENDS\)/g, '')
    .replace(/\(AGENT_ENDS\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveProposalDisplay(p) {
  const linkedCallId = p.callId || p.sourceCallId || '';
  const hasDropOff = (p.qualityIssues || []).some((x) => /drop-off|greeting|opening/i.test(x));
  const hasObjections = Array.isArray(p.objections) && p.objections.length > 0;
  const hasUnanswered = Array.isArray(p.unansweredQuestions) && p.unansweredQuestions.length > 0;

  const categoryLabel =
    p.category === 'faq' || hasUnanswered
      ? 'Missing Information / Discovery'
      : p.category === 'objection' || hasObjections
      ? 'Objection Handling'
      : hasDropOff
      ? 'Call Opening'
      : 'Conversation Flow';

  const title =
    p.title ||
    (hasDropOff
      ? 'Improve opening hook to prevent early caller drop-off'
      : hasObjections
      ? 'Sharpen calm response to customer objections'
      : hasUnanswered
      ? 'Ask clearer discovery questions earlier on the call'
      : 'Script Improvement Suggestion');

  const problemText =
    cleanIssueSentence(p.improvementSummary || p.summary || p.qualityIssues?.[0] || p.unansweredQuestions?.[0]) ||
    'Customer needed a clearer response on this conversation.';

  const suggestedText =
    cleanIssueSentence(p.suggestedPromptDelta || p.suggestedAddition || p.suggestedPatch?.salesPitch) ||
    'Refine the opening & qualification lines in your Sales Script draft.';

  const whyItHelps =
    cleanIssueSentence(p.suggestedSalesStrategy || p.rationale) ||
    'Helps customers understand the value quickly and stay engaged until a site visit or callback is scheduled.';

  const detailBullets = [
    ...(Array.isArray(p.qualityIssues) ? p.qualityIssues : []),
    ...(Array.isArray(p.unansweredQuestions) ? p.unansweredQuestions : [])
  ]
    .slice(0, 3)
    .map(cleanIssueSentence)
    .filter(Boolean);

  return { linkedCallId, categoryLabel, title, problemText, suggestedText, whyItHelps, detailBullets };
}

export default function AiImprovementsTab({
  agent,
  uiMode = 'simple',
  onViewConversation,
  onAppliedToDraft
}) {
  const isAdvanced = uiMode === 'advanced';
  const [proposals, setProposals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');

  const loadProposals = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/learning/proposals');
      setProposals(res.proposals || []);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadProposals();
  }, [agent?.agentId]);

  const handleAction = async (proposal, status) => {
    setBusyId(proposal.proposalId);
    setError(null);
    setNotice('');
    try {
      const res = await apiFetch(`/api/learning/proposals/${proposal.proposalId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status,
          createLocalDraftVersion: status === 'approved'
        })
      });
      await loadProposals();
      if (status === 'approved') {
        setNotice('Suggestion applied safely to your Draft Script! Review or test it before going live.');
        if (res.draftScriptVersion?.versionId) {
          onAppliedToDraft?.(res.draftScriptVersion.versionId);
        }
      } else {
        setNotice('Suggestion marked as Ignored.');
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setBusyId('');
    }
  };

  const pendingCount = proposals.filter((p) => p.status === 'pending_review').length;

  return (
    <div className="space-y-5">
      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}
      {notice && <StatusNotice type="success" title="Updated">{notice}</StatusNotice>}

      <Card>
        <CardHeader
          title="Make Your AI Better"
          subtitle="Smart script suggestions from real customer conversations. Applying a suggestion updates your Draft only — live calls remain safe until you publish."
          action={
            <span className="px-3 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800 text-xs font-semibold">
              {pendingCount} Pending Review
            </span>
          }
        />
      </Card>

      {loading ? (
        <div className="py-10 text-center text-xs text-slate-500">Loading AI suggestions...</div>
      ) : proposals.length === 0 ? (
        <Card className="p-6">
          <EmptyState
            icon={Sparkles}
            title="No AI suggestions yet"
            description="As customer calls complete, M2W Realty automatically spots questions customers ask often and suggests script improvements here."
          />
        </Card>
      ) : (
        <div className="space-y-3.5">
          {proposals.map((p) => {
            const isPending = p.status === 'pending_review';
            const statusLabel = p.status === 'approved' ? 'Applied to Draft' : p.status === 'rejected' ? 'Ignored' : 'Needs Review';
            const statusClass =
              p.status === 'approved'
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800'
                : p.status === 'rejected'
                ? 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800';

            const d = deriveProposalDisplay(p);

            return (
              <Card key={p.proposalId} className="p-5 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="px-2.5 py-0.5 rounded-md bg-teal-50 text-teal-800 dark:bg-teal-950/50 dark:text-teal-300 font-semibold">
                      {d.categoryLabel}
                    </span>
                    <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${statusClass}`}>
                      {statusLabel}
                    </span>
                    <span className="text-[11px] text-slate-500">
                      Found on {formatDateTime(p.createdAt)} · {p.occurrenceCount || 1} {(p.occurrenceCount || 1) === 1 ? 'call' : 'calls'}
                    </span>
                  </div>
                </div>

                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {d.title}
                </h3>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3 space-y-1.5">
                    <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">
                      Problem Found
                    </div>
                    <p className="text-slate-800 dark:text-slate-200 leading-relaxed">{d.problemText}</p>
                    {d.detailBullets.length > 0 && (
                      <ul className="list-disc pl-4 text-[11px] text-slate-600 dark:text-slate-400 space-y-0.5">
                        {d.detailBullets.map((b, i) => (
                          <li key={i}>{b}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="rounded-xl border border-teal-200/80 dark:border-teal-900/60 bg-teal-50/50 dark:bg-teal-950/20 p-3">
                    <div className="text-[11px] font-semibold text-teal-700 dark:text-teal-300 uppercase tracking-wide mb-1">
                      Suggested Improvement
                    </div>
                    <p className="text-slate-800 dark:text-slate-200 leading-relaxed">{d.suggestedText}</p>
                  </div>

                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3">
                    <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide mb-1">
                      Why This Helps
                    </div>
                    <p className="text-slate-700 dark:text-slate-300 leading-relaxed">{d.whyItHelps}</p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex flex-wrap items-center gap-2">
                    {d.linkedCallId && (
                      <button
                        type="button"
                        onClick={() => onViewConversation?.(d.linkedCallId)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        View Conversation
                      </button>
                    )}
                  </div>

                  {isPending && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={busyId === p.proposalId}
                        onClick={() => handleAction(p, 'rejected')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        Ignore
                      </button>
                      <button
                        type="button"
                        disabled={busyId === p.proposalId}
                        onClick={() => handleAction(p, 'approved')}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-1.5 text-xs font-semibold shadow-xs disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {busyId === p.proposalId ? 'Applying...' : 'Apply to Draft'}
                      </button>
                    </div>
                  )}
                </div>

                {isAdvanced && (
                  <CollapsibleSection title="Technical Proposal Payload (Admin Only)">
                    <pre className="mt-2 text-[10px] font-mono overflow-x-auto text-slate-700 dark:text-slate-300">
                      {JSON.stringify({ proposalId: p.proposalId, callId: d.linkedCallId, interactionId: p.interactionId, targetVersion: p.targetVersion, qualityIssues: p.qualityIssues }, null, 2)}
                    </pre>
                  </CollapsibleSection>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
