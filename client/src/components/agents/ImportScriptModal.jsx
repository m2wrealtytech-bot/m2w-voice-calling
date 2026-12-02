import { useRef, useState } from 'react';
import {
  CheckCircle2,
  FileText,
  FileUp,
  RefreshCw,
  UploadCloud
} from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import { FriendlyErrorNotice, Modal } from '../UI.jsx';

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

export default function ImportScriptModal({
  open,
  onClose,
  agentId,
  onImported
}) {
  const fileInputRef = useRef(null);
  const [pastedText, setPastedText] = useState('');
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState(null);
  const [resultSummary, setResultSummary] = useState(null);

  if (!open) return null;

  const runImport = async ({ filename = 'pasted-script.txt', mimeType = 'text/plain', fileBase64 = '', rawText = '' }) => {
    setImporting(true);
    setError(null);
    setResultSummary(null);
    try {
      const res = await apiFetch(`/api/agents/${agentId}/scripts/import`, {
        method: 'POST',
        body: JSON.stringify({
          filename,
          mimeType,
          fileBase64,
          rawText,
          useSarvamAi: true,
          addClaimsToKnowledgeAsUnverified: true,
          createDraftVersion: true
        })
      });
      setResultSummary({
        filename: res.sourceImport?.filename || filename,
        claimsQueued: Number(res.knowledgeAddedAsUnverified || 0),
        warnings: res.qualityWarnings || []
      });
      await onImported?.(res);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setImporting(false);
    }
  };

  const handleFilePicked = async (file) => {
    if (!file) return;
    try {
      const fileBase64 = await readFileAsBase64(file);
      await runImport({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        fileBase64
      });
    } catch (err) {
      setError(humanizeError(err));
    }
  };

  return (
    <Modal
      open={open}
      title="Import Sales Script"
      subtitle="Upload a script document (.txt, .docx, .pdf) or paste your text. It will populate your draft sections without changing live calls."
      onClose={importing ? undefined : onClose}
      maxWidth="max-w-2xl"
    >
      <div className="space-y-4 text-xs">
        {error && <FriendlyErrorNotice error={error} onDismiss={() => setError(null)} />}

        {resultSummary && (
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/80 dark:bg-emerald-950/30 p-3.5 flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold text-emerald-950 dark:text-emerald-200">
                  Imported &ldquo;{resultSummary.filename}&rdquo; into your draft
                </p>
                <p className="text-[11px] text-emerald-800 dark:text-emerald-300 mt-0.5">
                  Greetings, sales script, speaking instructions, and objection answers have been filled into your editor.
                  {resultSummary.claimsQueued > 0
                    ? ` ${resultSummary.claimsQueued} property detail(s) were added to Property Information for review.`
                    : ''}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="shrink-0 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-1.5 font-semibold"
            >
              Done
            </button>
          </div>
        )}

        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const file = e.dataTransfer?.files?.[0];
            if (file) handleFilePicked(file);
          }}
          className={`rounded-xl border-2 border-dashed p-5 text-center transition ${
            dragging
              ? 'border-teal-500 bg-teal-50/40 dark:bg-teal-950/30'
              : 'border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-900/40'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.docx,.pdf"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleFilePicked(file);
              e.target.value = '';
            }}
          />
          <UploadCloud className="w-7 h-7 text-teal-600 dark:text-teal-400 mx-auto mb-2" />
          <p className="font-semibold text-slate-800 dark:text-slate-100">
            Drop a script document here, or choose a file
          </p>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
            Supports Word (.docx), PDF (.pdf), and Text (.txt)
          </p>
          <button
            type="button"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white px-3.5 py-2 font-semibold shadow-sm disabled:opacity-50"
          >
            {importing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />}
            Choose Document
          </button>
        </div>

        <div className="space-y-2">
          <label className="block font-semibold text-slate-800 dark:text-slate-200">
            Or paste script text directly
          </label>
          <textarea
            rows={5}
            value={pastedText}
            onChange={(e) => setPastedText(e.target.value)}
            placeholder="Paste your Hindi / Hinglish or English sales script here..."
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
          />
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={importing}
              onClick={onClose}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 font-semibold text-slate-600 dark:text-slate-300"
            >
              Close
            </button>
            <button
              type="button"
              disabled={importing || pastedText.trim().length < 15}
              onClick={() => runImport({ filename: 'pasted-script.txt', mimeType: 'text/plain', rawText: pastedText })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 px-3.5 py-1.5 font-semibold disabled:opacity-50"
            >
              {importing ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <FileText className="w-3.5 h-3.5" />}
              Import Pasted Script
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
