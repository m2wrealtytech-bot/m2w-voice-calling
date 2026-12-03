import { useState } from 'react';
import {
  CheckCircle2,
  MessageSquare,
  Mic,
  Play,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  Volume2,
  XCircle
} from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import { FriendlyErrorNotice, Modal } from '../UI.jsx';
import VoicePlayground from '../VoicePlayground.jsx';

const QUICK_PROMPTS = [
  'Namaste Riya, Bambora Farms kahan par hai?',
  'M2W Realty kaun hai aur plot size kya milenge?',
  'Kya abhi exact plot price bata sakte ho?',
  'Mujhe is weekend site visit book karni hai',
  'Mujhe senior manager se baat karni hai'
];

export default function TestAssistantModal({
  open,
  onClose,
  agent,
  versionId,
  versionDoc,
  onEnsureSavedDraft,
  onVersionsReload
}) {
  const [activeTab, setActiveTab] = useState('chat'); // 'chat' | 'voice' | 'checks'
  const [chatMode, setChatMode] = useState('simulation'); // 'simulation' | 'sarvam_remote'
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [interactionId, setInteractionId] = useState('');
  const [sending, setSending] = useState(false);
  const [playingIdx, setPlayingIdx] = useState(null);
  const [runningChecks, setRunningChecks] = useState(false);
  const [checkReport, setCheckReport] = useState(versionDoc?.testReport?.results?.length ? versionDoc.testReport : null);
  const [error, setError] = useState(null);

  if (!open || !agent) return null;

  const sendMessage = async (textToSend) => {
    const text = String(textToSend ?? input).trim();
    if (!text || sending) return;
    setInput('');
    setError(null);
    setSending(true);

    const userMsg = { role: 'user', text, mode: chatMode };
    setMessages((prev) => [...prev, userMsg]);

    try {
      const activeVerId = (await onEnsureSavedDraft?.()) || versionId;
      if (chatMode === 'sarvam_remote' && activeVerId) {
        const preferredTarget =
          versionDoc?.lifecycleStatus === 'local_draft' ? 'live' : 'draft';
        const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${activeVerId}/test-sarvam-chat`, {
          method: 'POST',
          body: JSON.stringify({
            message: text,
            interactionId: interactionId || undefined,
            startInteraction: !interactionId,
            target: preferredTarget
          })
        });
        if (res.interactionId) setInteractionId(res.interactionId);
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: res.reply || 'No response returned from Sarvam agent.',
            mode: 'sarvam_remote',
            badge:
              preferredTarget === 'live'
                ? 'Official Sarvam Live Agent Test'
                : 'Official Sarvam Draft Test'
          }
        ]);
      } else {
        const res = await apiFetch(`/api/agents/${agent.agentId}/test-chat`, {
          method: 'POST',
          body: JSON.stringify({
            message: text,
            sessionId: sessionId || undefined,
            agentId: agent.agentId,
            scriptVersionId: activeVerId || undefined,
            direction: 'inbound'
          })
        });
        if (res.sessionId) setSessionId(res.sessionId);
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: res.reply || '',
            mode: 'simulation',
            badge: 'Simulation Preview'
          }
        ]);
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSending(false);
    }
  };

  const playVoiceReply = async (text, idx) => {
    if (!text || playingIdx !== null) return;
    setPlayingIdx(idx);
    setError(null);
    try {
      const res = await apiFetch('/api/calls/tts', {
        method: 'POST',
        body: JSON.stringify({
          text: String(text).slice(0, 2000),
          languageCode: versionDoc?.editedConfig?.primaryLanguage || agent.primaryLanguage || 'hi-IN',
          speaker: versionDoc?.editedConfig?.voice || agent.voice || 'simran_enhi_customer',
          model: versionDoc?.editedConfig?.ttsModel || agent.ttsModel || 'bulbul:v4-flash',
          pace: Number(versionDoc?.editedConfig?.voicePace || agent.voicePace || 1.03),
          agentId: agent.agentId,
          pronunciations: versionDoc?.editedConfig?.pronunciations ?? undefined
        })
      });
      if (res?.audioBase64) {
        const audio = new Audio(`data:${res.contentType || 'audio/wav'};base64,${res.audioBase64}`);
        audio.onended = () => setPlayingIdx(null);
        audio.onerror = () => setPlayingIdx(null);
        await audio.play();
      } else {
        setPlayingIdx(null);
      }
    } catch (err) {
      setPlayingIdx(null);
      setError(humanizeError(err));
    }
  };

  const runAutomatedChecks = async () => {
    setRunningChecks(true);
    setError(null);
    try {
      const activeVerId = (await onEnsureSavedDraft?.()) || versionId;
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${activeVerId}/test`, {
        method: 'POST',
        body: JSON.stringify({ includeSarvamEvals: false })
      });
      const report = res.testReport || res.version?.testReport || null;
      setCheckReport(report);
      await onVersionsReload?.();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setRunningChecks(false);
    }
  };

  return (
    <Modal
      open={open}
      title="Test Assistant — Riya (Bambora Farms)"
      subtitle="Practice conversations and verify script quality safely. Testing never places billable phone calls."
      onClose={onClose}
      maxWidth="max-w-3xl"
    >
      <div className="space-y-4 text-xs">
        {error && <FriendlyErrorNotice error={error} onDismiss={() => setError(null)} />}

        {/* Mode Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
          <div className="inline-flex rounded-xl bg-slate-100 dark:bg-slate-800 p-1 gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('chat')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                activeTab === 'chat'
                  ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
              }`}
            >
              <MessageSquare className="w-3.5 h-3.5" />
              Chat Preview
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('voice')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                activeTab === 'voice'
                  ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
              }`}
            >
              <Mic className="w-3.5 h-3.5" />
              Voice Practice (Mic)
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('checks')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                activeTab === 'checks'
                  ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
              }`}
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              Quality Checks (Pass / Fail)
            </button>
          </div>

          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/60 px-2.5 py-1 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
            <CheckCircle2 className="w-3.5 h-3.5" />
            Safe Test Mode — Zero Phone Charges
          </span>
        </div>

        {/* TAB 1: CHAT PREVIEW */}
        {activeTab === 'chat' && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 px-3.5 py-2.5">
              <div>
                <p className="font-semibold text-slate-800 dark:text-slate-200">
                  Test Engine
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {chatMode === 'sarvam_remote'
                    ? 'Official Sarvam Voice Agent Test — tests the remote Sarvam agent directly without dialing a phone.'
                    : 'Simulation Preview — instant preview of your current draft script and property facts.'}
                </p>
              </div>
              <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 p-0.5">
                <button
                  type="button"
                  onClick={() => setChatMode('simulation')}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${
                    chatMode === 'simulation'
                      ? 'bg-teal-600 text-white'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Simulation Preview
                </button>
                <button
                  type="button"
                  onClick={() => setChatMode('sarvam_remote')}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-semibold transition ${
                    chatMode === 'sarvam_remote'
                      ? 'bg-teal-600 text-white'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Official Sarvam Test
                </button>
              </div>
            </div>

            {/* Quick sample prompts */}
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  disabled={sending}
                  onClick={() => sendMessage(q)}
                  className="rounded-full border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-teal-500 px-2.5 py-1 text-[11px] text-slate-700 dark:text-slate-300 transition"
                >
                  {q}
                </button>
              ))}
            </div>

            {/* Conversation History */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/60 h-72 overflow-y-auto p-3.5 space-y-2.5">
              {messages.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center text-slate-400 dark:text-slate-500">
                  <Sparkles className="w-6 h-6 mb-2 text-teal-600/70" />
                  <p className="font-semibold text-slate-600 dark:text-slate-300">
                    Start a test conversation with Riya
                  </p>
                  <p className="text-[11px] max-w-md mt-0.5">
                    Click any sample question above or type a message below to hear how Riya answers in Hindi / Hinglish.
                  </p>
                </div>
              ) : (
                messages.map((m, idx) => (
                  <div
                    key={idx}
                    className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 ${
                        m.role === 'user'
                          ? 'bg-teal-600 text-white'
                          : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100'
                      }`}
                    >
                      {m.role === 'assistant' && m.badge && (
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="text-[10px] font-bold uppercase tracking-wider text-teal-700 dark:text-teal-400">
                            Riya • {m.badge}
                          </span>
                          <button
                            type="button"
                            onClick={() => playVoiceReply(m.text, idx)}
                            disabled={playingIdx !== null}
                            className="inline-flex items-center gap-1 rounded-md bg-teal-50 dark:bg-teal-950/60 px-2 py-0.5 text-[10px] font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-100"
                          >
                            <Volume2 className="w-3 h-3" />
                            {playingIdx === idx ? 'Playing...' : 'Listen'}
                          </button>
                        </div>
                      )}
                      <p className="text-xs leading-relaxed whitespace-pre-wrap">{m.text}</p>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Input */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendMessage();
              }}
              className="flex items-center gap-2"
            >
              <input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Ask Riya a question as a customer..."
                className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs focus:border-teal-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={sending || !input.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-500 text-white px-4 py-2.5 font-semibold shadow-sm disabled:opacity-50"
              >
                {sending ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                Send
              </button>
            </form>
          </div>
        )}

        {/* TAB 2: VOICE PRACTICE (BROWSER MIC & SPEAKER) */}
        {activeTab === 'voice' && (
          <div className="space-y-2">
            <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/60 dark:bg-indigo-950/20 px-3.5 py-2.5 flex items-center justify-between">
              <span className="font-semibold text-indigo-950 dark:text-indigo-200">
                Browser Voice Simulation — Speak with Riya using your microphone and speakers (no phone call placed).
              </span>
            </div>
            <VoicePlayground
              agent={agent}
              agents={agent ? [agent] : []}
              scriptVersionId={versionId}
              sarvamConfigured={true}
            />
          </div>
        )}

        {/* TAB 3: AUTOMATED QUALITY CHECKS (PASS / FAIL) */}
        {activeTab === 'checks' && (
          <div className="space-y-3">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="font-bold text-slate-900 dark:text-slate-100 text-sm">
                  Automated Assistant Quality Checks
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Verifies greetings, Bambora Farms property knowledge, M2W Realty Hindi pronunciation (&ldquo;एम टू डब्ल्यू रियल्टी&rdquo;), price safety, and site visit booking.
                </p>
              </div>
              <button
                type="button"
                disabled={runningChecks}
                onClick={runAutomatedChecks}
                className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-500 text-white px-4 py-2 font-semibold shadow-sm disabled:opacity-50"
              >
                {runningChecks ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                {runningChecks ? 'Running Checks...' : 'Run Quality Checks'}
              </button>
            </div>

            {checkReport && Array.isArray(checkReport.results) && checkReport.results.length > 0 ? (
              <div className="space-y-2.5">
                <div
                  className={`rounded-xl border p-3.5 flex items-center justify-between ${
                    checkReport.passed
                      ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/80 dark:bg-emerald-950/30 text-emerald-950 dark:text-emerald-200'
                      : 'border-rose-200 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/30 text-rose-950 dark:text-rose-200'
                  }`}
                >
                  <div className="flex items-center gap-2.5">
                    {checkReport.passed ? (
                      <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <XCircle className="w-5 h-5 text-rose-600 dark:text-rose-400" />
                    )}
                    <div>
                      <p className="font-bold text-sm">
                        {checkReport.passed ? 'All Quality Checks Passed' : 'Some Checks Need Attention'}
                      </p>
                      <p className="text-[11px] opacity-80">
                        {checkReport.passedCount} of {checkReport.total} checks passed
                      </p>
                    </div>
                  </div>
                  <span
                    className={`px-3 py-1 rounded-full text-xs font-bold uppercase ${
                      checkReport.passed
                        ? 'bg-emerald-600 text-white'
                        : 'bg-rose-600 text-white'
                    }`}
                  >
                    {checkReport.passed ? 'PASS' : 'FAIL'}
                  </span>
                </div>

                <div className="max-h-64 overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
                  {checkReport.results.map((r, i) => (
                    <div key={r.id || i} className="p-3 flex items-start justify-between gap-3">
                      <div className="space-y-0.5">
                        <p className="font-semibold text-slate-800 dark:text-slate-200">
                          {r.title || r.scenario || `Check ${i + 1}`}
                        </p>
                        {r.reason && (
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">{r.reason}</p>
                        )}
                      </div>
                      <span
                        className={`shrink-0 px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                          r.passed
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                            : 'bg-rose-100 text-rose-800 dark:bg-rose-950/70 dark:text-rose-300'
                        }`}
                      >
                        {r.passed ? 'PASS' : 'FAIL'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-800 p-6 text-center text-slate-500">
                Click <strong>Run Quality Checks</strong> above to test Riya&rsquo;s script and receive instant Pass / Fail feedback.
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
