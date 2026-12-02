import { useMemo, useState } from 'react';
import { Check, Copy, Download, MessageSquareText, Search, X } from 'lucide-react';
import { Card, CardHeader, EmptyState, StatusNotice, StatusPill } from '../../components/UI.jsx';
import AuthenticatedAudioPlayer from './AuthenticatedAudioPlayer.jsx';

export function parseTranscriptTurns(raw = '', structuredTurns = []) {
  if (Array.isArray(structuredTurns) && structuredTurns.length > 0) {
    return structuredTurns
      .map((t, idx) => {
        const speakerRaw = String(t?.speaker || t?.role || '').toLowerCase();
        const isAi = ['ai', 'agent', 'assistant', 'bot'].includes(speakerRaw);
        return {
          id: idx,
          speaker: isAi ? 'AI Sales Agent' : 'Customer',
          isAi,
          text: String(t?.text || t?.message || '').trim(),
          timestamp: t?.timestamp || ''
        };
      })
      .filter((t) => Boolean(t.text));
  }

  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, idx) => {
      const m = line.match(/^(AI Agent|AI Assistant|AI|Agent|Assistant|User|Customer|Caller)\s*:\s*(.*)$/i);
      if (m) {
        const who = /^(AI Agent|AI Assistant|AI|Agent|Assistant)$/i.test(m[1]) ? 'ai' : 'customer';
        return { id: idx, speaker: who === 'ai' ? 'AI Sales Agent' : 'Customer', isAi: who === 'ai', text: m[2], timestamp: '' };
      }
      return { id: idx, speaker: idx % 2 === 0 ? 'AI Sales Agent' : 'Customer', isAi: idx % 2 === 0, text: line, timestamp: '' };
    });
}

function renderHighlightedText(text, query) {
  if (!query.trim()) return text;
  const escaped = query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = String(text).split(new RegExp(`(${escaped})`, 'gi'));
  return parts.map((part, i) =>
    part.toLowerCase() === query.trim().toLowerCase() ? (
      <mark key={i} className="bg-amber-200 dark:bg-amber-700/70 text-slate-900 dark:text-white px-0.5 rounded">
        {part}
      </mark>
    ) : (
      part
    )
  );
}

export default function CallTranscriptTab({
  call,
  callSummary,
  transcript,
  playbackUrl,
  recording
}) {
  const [searchQuery, setSearchQuery] = useState('');
  const [copied, setCopied] = useState(false);

  const rawText = useMemo(() => {
    if (transcript?.rawText) return transcript.rawText;
    if (callSummary?.transcript) return callSummary.transcript;
    if (call?.transcriptText) return call.transcriptText;
    return '';
  }, [transcript, callSummary, call]);

  const turns = useMemo(() => {
    const structured = callSummary?.transcriptTurns?.length
      ? callSummary.transcriptTurns
      : (call?.transcriptTurns || []);
    return parseTranscriptTurns(rawText, structured);
  }, [rawText, callSummary, call]);

  const plainTranscriptText = useMemo(() => {
    if (rawText.trim()) return rawText.trim();
    return turns.map((t) => `${t.speaker}: ${t.text}`).join('\n');
  }, [rawText, turns]);

  const matchingCount = useMemo(() => {
    if (!searchQuery.trim()) return turns.length;
    const lower = searchQuery.trim().toLowerCase();
    return turns.filter((t) => t.text.toLowerCase().includes(lower) || t.speaker.toLowerCase().includes(lower)).length;
  }, [turns, searchQuery]);

  const transcriptStatus = callSummary?.transcriptStatus
    || (turns.length === 0 ? 'unavailable' : 'available');

  const handleCopy = async () => {
    if (!plainTranscriptText) return;
    try {
      await navigator.clipboard.writeText(plainTranscriptText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked in non-HTTPS test contexts; ignore silently
    }
  };

  const handleDownload = () => {
    if (!plainTranscriptText) return;
    const blob = new Blob([plainTranscriptText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${call?.callId || 'call'}-transcript.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {playbackUrl && (
        <Card>
          <div className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              Recording Available ({recording?.recordingId}) — Listen alongside the written transcript
            </div>
            <AuthenticatedAudioPlayer url={playbackUrl} label="Listen to Call Recording" />
          </div>
        </Card>
      )}

      {transcriptStatus === 'partial' && (
        <StatusNotice type="warning">
          This is a partial conversation transcript (for example, audio cut off or caller disconnected early). Only captured turns are shown below.
        </StatusNotice>
      )}

      <Card>
        <CardHeader
          title={`Full Conversation Transcript (${turns.length} turn${turns.length === 1 ? '' : 's'})`}
          subtitle="Complete Hindi, Hinglish, or English dialogue between the M2W Realty AI Agent and Customer"
          action={
            turns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy Transcript'}
                </button>
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  <Download className="w-3.5 h-3.5" /> Download .txt
                </button>
              </div>
            )
          }
        />

        {turns.length > 0 && (
          <div className="px-5 py-3 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search keywords (e.g., budget, Bambora, weekend, Udaipur)..."
                className="w-full pl-9 pr-8 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 text-xs text-slate-500">
              {searchQuery.trim() && (
                <StatusPill tone={matchingCount > 0 ? 'amber' : 'slate'}>
                  {matchingCount} matching turn{matchingCount === 1 ? '' : 's'}
                </StatusPill>
              )}
              {transcript?.language && <StatusPill tone="slate">Language: {transcript.language}</StatusPill>}
            </div>
          </div>
        )}

        <div className="p-5">
          {turns.length === 0 ? (
            <EmptyState
              icon={MessageSquareText}
              title={transcriptStatus === 'pending_transcript' ? 'Waiting for final transcript' : 'Transcript Unavailable'}
              description={
                transcriptStatus === 'pending_transcript'
                  ? 'The call finished recently and the transcript is still syncing from Sarvam. Try Regenerate Summary on Tab 1 in a moment.'
                  : 'No spoken dialogue was recorded for this call (for example, unanswered call or quick disconnect).'
              }
            />
          ) : (
            <div className="space-y-3">
              {turns.map((t) => {
                const isMatch = searchQuery.trim()
                  && (t.text.toLowerCase().includes(searchQuery.trim().toLowerCase())
                    || t.speaker.toLowerCase().includes(searchQuery.trim().toLowerCase()));
                return (
                  <div key={t.id} className={`flex ${t.isAi ? 'justify-start' : 'justify-end'}`}>
                    <div
                      className={`max-w-2xl rounded-2xl px-4 py-2.5 text-xs leading-relaxed transition ${
                        isMatch ? 'ring-2 ring-amber-400 dark:ring-amber-500 ' : ''
                      }${
                        t.isAi
                          ? 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 rounded-tl-sm'
                          : 'bg-teal-50 dark:bg-teal-950/60 border border-teal-100 dark:border-teal-800 text-slate-900 dark:text-teal-50 rounded-tr-sm'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-3 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1">
                        <span>{t.speaker}</span>
                        {t.timestamp && <span className="font-mono font-normal">{t.timestamp}</span>}
                      </div>
                      <div className="whitespace-pre-wrap">{renderHighlightedText(t.text, searchQuery)}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
