import { useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Eye,
  RefreshCw,
  ShieldAlert
} from 'lucide-react';
import { Modal } from '../UI.jsx';

function formatFieldDiffValue(val) {
  if (val === null || val === undefined) return '—';
  if (Array.isArray(val)) {
    if (val.length === 0) return '—';
    return val
      .map((item) => {
        if (typeof item === 'string') return `• ${item}`;
        if (item && typeof item === 'object') {
          if (item.question || item.answer) return `Q: ${item.question || ''}\nA: ${item.answer || ''}`;
          return JSON.stringify(item);
        }
        return String(item);
      })
      .join('\n');
  }
  if (typeof val === 'object') {
    return JSON.stringify(val, null, 2);
  }
  const trimmed = String(val).trim();
  return trimmed || '—';
}

const COMPARABLE_FIELDS = [
  { key: 'inboundGreeting', label: 'Greeting for Incoming Calls' },
  { key: 'outboundGreeting', label: 'Greeting for Outgoing Calls' },
  { key: 'salesPitch', label: 'Main Sales Script' },
  { key: 'conversationRules', label: 'Natural Speaking Instructions' },
  { key: 'objectionHandling', label: 'Objection Handling' },
  { key: 'knowledgeNotes', label: 'Property Information Summary' },
  { key: 'faqs', label: 'Frequently Asked Questions' },
  { key: 'voice', label: 'Female Voice' },
  { key: 'primaryLanguage', label: 'Language' },
  { key: 'voicePace', label: 'Speaking Speed' },
  { key: 'pronunciationInstructions', label: 'Brand Pronunciation Rules' }
];

export default function DraftConflictModal({
  open,
  conflictState,
  myFields = {},
  onReviewLatest,
  onKeepMyChanges,
  onClose,
  busy = false
}) {
  const [showCompare, setShowCompare] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);

  if (!open || !conflictState) return null;

  const latestVersion = conflictState.currentVersion || conflictState.latestVersion || null;
  const latestConfig = latestVersion?.editedConfig || conflictState.remoteDraft || {};

  const diffs = COMPARABLE_FIELDS.map(({ key, label }) => {
    const mine = formatFieldDiffValue(myFields?.[key]);
    const latest = formatFieldDiffValue(latestConfig?.[key]);
    return {
      key,
      label,
      mine,
      latest,
      changed: mine !== latest
    };
  });

  const changedCount = diffs.filter((d) => d.changed).length;

  return (
    <Modal
      open={open}
      title="Newer changes are available."
      subtitle="Another session or team member updated this assistant while you were editing. Choose how you would like to proceed so no work is accidentally lost."
      onClose={busy ? undefined : onClose}
      maxWidth="max-w-3xl"
    >
      <div className="space-y-4 text-xs">
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/80 dark:bg-amber-950/30 p-4 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <p className="font-semibold text-sm text-amber-950 dark:text-amber-200">
              Newer changes are available.
            </p>
            <p className="text-amber-800 dark:text-amber-300/90 leading-relaxed">
              To protect everyone&rsquo;s work, your edits were not overwritten automatically. You can review the latest saved changes, compare both versions side by side, or keep your changes.
            </p>
          </div>
        </div>

        {/* Three Primary Choices */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setConfirmOverwrite(false);
              onReviewLatest?.(latestVersion);
            }}
            className="flex flex-col items-start justify-between rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 text-left hover:border-teal-500 hover:bg-teal-50/30 dark:hover:bg-teal-950/20 transition"
          >
            <div className="w-8 h-8 rounded-lg bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 flex items-center justify-center mb-2.5">
              <Eye className="w-4 h-4" />
            </div>
            <div>
              <p className="font-bold text-slate-900 dark:text-slate-100 text-xs">
                1. Review Latest Changes
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Load the latest saved version into the page (we will keep a copy of your draft text so you can still view or restore it).
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmOverwrite(true)}
            className={`flex flex-col items-start justify-between rounded-xl border p-4 text-left transition ${
              confirmOverwrite
                ? 'border-amber-500 bg-amber-50/50 dark:bg-amber-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-amber-500 hover:bg-amber-50/20'
            }`}
          >
            <div className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 flex items-center justify-center mb-2.5">
              <CheckCircle2 className="w-4 h-4" />
            </div>
            <div>
              <p className="font-bold text-slate-900 dark:text-slate-100 text-xs">
                2. Keep My Changes
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                Save your current edits as the newest draft version after confirming below.
              </p>
            </div>
          </button>

          <button
            type="button"
            disabled={busy}
            onClick={() => setShowCompare((prev) => !prev)}
            className={`flex flex-col items-start justify-between rounded-xl border p-4 text-left transition ${
              showCompare
                ? 'border-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30'
                : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-indigo-500 hover:bg-indigo-50/20'
            }`}
          >
            <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 flex items-center justify-center mb-2.5">
              <ArrowLeftRight className="w-4 h-4" />
            </div>
            <div>
              <p className="font-bold text-slate-900 dark:text-slate-100 text-xs">
                3. Compare Versions
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                {showCompare ? 'Hide side-by-side comparison' : `See side-by-side differences (${changedCount} section${changedCount === 1 ? '' : 's'} differ)`}
              </p>
            </div>
          </button>
        </div>

        {/* Explicit confirmation step for Keep My Changes */}
        {confirmOverwrite && (
          <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 p-4 space-y-3">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-amber-950 dark:text-amber-100">
                  Confirm saving your edits over the newer draft
                </p>
                <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                  Your current text on screen will be saved as the latest draft. The live phone assistant will not change until you publish.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmOverwrite(false)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 font-semibold text-slate-700 dark:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onKeepMyChanges?.(latestVersion)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white px-3.5 py-1.5 font-semibold shadow-sm disabled:opacity-50"
              >
                {busy ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                Yes, Keep My Changes
              </button>
            </div>
          </div>
        )}

        {/* Side-by-side comparison view */}
        {showCompare && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="bg-slate-100 dark:bg-slate-800/80 px-4 py-2.5 flex items-center justify-between border-b border-slate-200 dark:border-slate-800">
              <span className="font-bold text-slate-800 dark:text-slate-200">
                Side-by-Side Version Comparison
              </span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Showing {changedCount} changed section{changedCount === 1 ? '' : 's'}
              </span>
            </div>
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 bg-white dark:bg-slate-950">
              {diffs.map((row) => (
                <div key={row.key} className={`p-3.5 ${row.changed ? 'bg-amber-50/20 dark:bg-amber-950/10' : ''}`}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">{row.label}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        row.changed
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                      }`}
                    >
                      {row.changed ? 'Different' : 'Same'}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="rounded-lg border border-teal-200/80 dark:border-teal-900/50 bg-teal-50/30 dark:bg-teal-950/20 p-2.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-teal-800 dark:text-teal-300 mb-1">
                        My Unsaved Changes
                      </p>
                      <p className="text-[11px] text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words">
                        {row.mine}
                      </p>
                    </div>
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/60 p-2.5">
                      <p className="text-[10px] font-bold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-1">
                        Latest Saved Version
                      </p>
                      <p className="text-[11px] text-slate-700 dark:text-slate-300 whitespace-pre-wrap break-words">
                        {row.latest}
                      </p>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
