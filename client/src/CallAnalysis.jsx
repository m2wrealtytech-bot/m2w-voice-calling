import { useState } from 'react';
import { FileText, Play, Workflow } from 'lucide-react';
import { apiFetch } from './lib/api.js';
import { Card, CardHeader, ClassificationBadge, StatusNotice } from './components/UI.jsx';

const initialTranscript = `AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon. Kaise help kar sakti hoon?
Customer: Mujhe Bambora Farms family weekends ke liye explore karna hai, budget around 1.5 crore hai.
AI: Aapki main preference kya rahegi?
Customer: Privacy aur open greenery. Sunday site visit possible hai?
AI: Main site visit request note kar leti hoon, hamari sales team final timing confirm karegi. Kya aap WhatsApp par verified details receive karna chahenge?
Customer: Haan, WhatsApp par details aur location pin bhej dena.`;

export default function CallAnalysis() {
  const [transcript, setTranscript] = useState(initialTranscript);
  const [direction, setDirection] = useState('inbound');
  const [callId, setCallId] = useState(() => `m2w-sim-${Date.now().toString().slice(-6)}`);
  const [durationSeconds, setDurationSeconds] = useState(150);
  const [mode, setMode] = useState('auto');
  const [webhookTarget, setWebhookTarget] = useState('production');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  async function analyze(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const json = await apiFetch('/api/calls/analyze', {
        method: 'POST',
        body: JSON.stringify({
          transcript,
          direction,
          call_id: callId.trim() || `m2w-sim-${Date.now()}`,
          duration_seconds: Number(durationSeconds || 0),
          mode,
          webhookTarget
        })
      });
      setResult(json);
    } catch (err) {
      setError(err.message || 'Unknown error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
      <Card className="lg:col-span-8">
        <CardHeader
          title="Post-Call Transcript Analysis (Workflow A / Direct Sarvam)"
          subtitle="Send a completed transcript through n8n or Sarvam 105B to classify lead temperature, guard unconfirmed visits, and update CRM."
          action={<FileText className="w-4 h-4 text-teal-600" />}
        />
        <form onSubmit={analyze} className="p-5 space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Call Direction</label>
              <select
                value={direction}
                onChange={(e) => setDirection(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
              >
                <option value="inbound">Inbound</option>
                <option value="outbound">Outbound</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Pipeline Mode</label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
              >
                <option value="auto">Auto (n8n → Direct fallback)</option>
                <option value="n8n">Force n8n Webhook</option>
                <option value="direct">Force Direct Sarvam API</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">n8n Target URL</label>
              <select
                value={webhookTarget}
                onChange={(e) => setWebhookTarget(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
              >
                <option value="production">Production (/webhook/...)</option>
                <option value="test">Test (/webhook-test/...)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">Call ID (Idempotency)</label>
              <input
                value={callId}
                onChange={(e) => setCallId(e.target.value)}
                className="w-full px-3 py-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono"
              />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-xs font-medium text-slate-600 dark:text-slate-300">
                Completed Call Transcript
              </label>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <span>Duration (s):</span>
                <input
                  type="number"
                  min={0}
                  max={86400}
                  value={durationSeconds}
                  onChange={(e) => setDurationSeconds(e.target.value)}
                  className="w-20 px-2 py-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
              </div>
            </div>
            <textarea
              value={transcript}
              onChange={(e) => setTranscript(e.target.value)}
              rows={9}
              maxLength={20000}
              className="w-full px-3 py-2.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-mono leading-relaxed"
            />
          </div>

          <button
            type="submit"
            disabled={busy || transcript.trim().length < 10}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold hover:bg-teal-700 disabled:opacity-60"
          >
            <Play className="w-3.5 h-3.5" />
            {busy ? 'Analyzing transcript...' : 'Analyze Call & Update CRM'}
          </button>

          {error && <StatusNotice type="error" title="Analysis Failed">{error}</StatusNotice>}

          {result && (
            <div className="space-y-3 pt-2">
              {result.analysis && (
                <div className="p-3.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 flex flex-wrap items-center gap-3 text-xs">
                  <ClassificationBadge value={result.analysis.interest_level} />
                  <span>Budget: <strong>{result.analysis.budget || 'Not disclosed'}</strong></span>
                  <span>Visit Confirmed: <strong>{result.analysis.site_visit_confirmed ? 'Yes' : 'No (Request Only)'}</strong></span>
                  <span>WhatsApp Consent: <strong>{result.analysis.whatsapp_consent ? 'Yes' : 'No'}</strong></span>
                </div>
              )}
              <pre className="p-3.5 rounded-lg bg-slate-900 text-slate-100 text-[11px] overflow-x-auto max-h-80">
                {JSON.stringify(result, null, 2)}
              </pre>
            </div>
          )}
        </form>
      </Card>

      <Card className="lg:col-span-4 p-5 space-y-4">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
          <Workflow className="w-4 h-4 text-teal-600" /> Workflow A Contract
        </div>
        <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 text-xs space-y-1.5">
          <strong className="text-slate-900 dark:text-white">Import & Activate in n8n</strong>
          <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
            Import <code>workflows/M2W-Realty-Sarvam-Call-Analysis.json</code>, configure the Sarvam Header Auth credential (<code>api-subscription-key</code>), and toggle Active for the production webhook.
          </p>
        </div>
        <div className="p-3.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/70 text-xs space-y-1.5">
          <strong className="text-amber-900 dark:text-amber-200">Safety & Idempotency Guardrails</strong>
          <p className="text-amber-800 dark:text-amber-300 leading-relaxed">
            <code>site_visit_confirmed</code> stays <code>false</code> until a human coordinator confirms it in <strong>Appointments</strong>. Re-submitting the same <code>call_id</code> deduplicates CRM updates cleanly.
          </p>
        </div>
      </Card>
    </div>
  );
}
