import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AudioLines,
  Bot,
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  Send,
  Square,
  Volume2
} from 'lucide-react';
import { apiFetch, buildWsUrl, formatDuration, getToken } from '../lib/api.js';
import { Card, CardHeader, ClassificationBadge, StatusNotice } from './UI.jsx';

function downsampleToInt16(float32Buffer, inputSampleRate, targetSampleRate = 16000) {
  if (inputSampleRate === targetSampleRate) {
    const int16 = new Int16Array(float32Buffer.length);
    for (let i = 0; i < float32Buffer.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, float32Buffer[i]));
      int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    return int16;
  }
  const ratio = inputSampleRate / targetSampleRate;
  const newLength = Math.round(float32Buffer.length / ratio);
  const result = new Int16Array(newLength);
  for (let i = 0; i < newLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32Buffer.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += float32Buffer[j];
      count += 1;
    }
    const sample = count > 0 ? sum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    result[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return result;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatUint8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export default function VoicePlayground({
  direction = 'inbound',
  agent = null,
  agents = [],
  scriptVersionId = '',
  sarvamConfigured = undefined,
  selectedLead = null
}) {
  const [fallbackAgents, setFallbackAgents] = useState([]);
  const effectiveAgents =
    agents.length > 0 ? agents : agent ? [agent] : fallbackAgents;
  const [selectedAgentId, setSelectedAgentId] = useState(
    agent?.agentId || agents[0]?.agentId || 'agent-bambora-sales'
  );
  const [backendSarvamReady, setBackendSarvamReady] = useState(
    sarvamConfigured !== undefined ? Boolean(sarvamConfigured) : true
  );
  const isSarvamReady = Boolean(sarvamConfigured || backendSarvamReady);
  const [languageCode, setLanguageCode] = useState('auto');
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('idle'); // idle | connecting | listening | thinking | speaking
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [partialText, setPartialText] = useState('');
  const [streamingAi, setStreamingAi] = useState('');
  const [turns, setTurns] = useState([]);
  const [textDraft, setTextDraft] = useState('');
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [summaryResult, setSummaryResult] = useState(null);

  const wsRef = useRef(null);
  const micStreamRef = useRef(null);
  const audioCtxRef = useRef(null);
  const processorRef = useRef(null);
  const sourceNodeRef = useRef(null);
  const mutedRef = useRef(false);
  const timerRef = useRef(null);
  const bottomRef = useRef(null);

  // Playback refs
  const playbackCtxRef = useRef(null);
  const audioQueueRef = useRef([]);
  const activeSourceRef = useRef(null);
  const isPlayingRef = useRef(false);
  const pendingAudioBytesRef = useRef(new Uint8Array(0));

  useEffect(() => {
    if (effectiveAgents.length > 0 && !effectiveAgents.some((a) => a.agentId === selectedAgentId)) {
      setSelectedAgentId(effectiveAgents[0].agentId);
    }
  }, [effectiveAgents, selectedAgentId]);

  useEffect(() => {
    let cancelled = false;
    if (sarvamConfigured !== true) {
      apiFetch('/api/health')
        .then((h) => {
          if (!cancelled && h?.sarvamConfigured !== undefined) {
            setBackendSarvamReady(Boolean(h.sarvamConfigured));
          }
        })
        .catch(() => {});
    }
    if (agents.length === 0 && !agent) {
      apiFetch('/api/agents')
        .then((res) => {
          if (!cancelled && Array.isArray(res?.agents) && res.agents.length > 0) {
            setFallbackAgents(res.agents);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [sarvamConfigured, agents.length, agent]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turns, partialText, streamingAi]);

  const stopAudioPlayback = () => {
    audioQueueRef.current = [];
    pendingAudioBytesRef.current = new Uint8Array(0);
    if (activeSourceRef.current) {
      try { activeSourceRef.current.stop(); } catch { /* ignore */ }
      activeSourceRef.current = null;
    }
    isPlayingRef.current = false;
  };

  const pumpPlaybackQueue = () => {
    if (isPlayingRef.current || audioQueueRef.current.length === 0) return;
    const ctx = playbackCtxRef.current;
    if (!ctx) return;
    const buffer = audioQueueRef.current.shift();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    activeSourceRef.current = src;
    isPlayingRef.current = true;
    src.onended = () => {
      if (activeSourceRef.current === src) activeSourceRef.current = null;
      isPlayingRef.current = false;
      pumpPlaybackQueue();
    };
    src.start(0);
  };

  const enqueueAudioBase64 = async (base64Audio) => {
    try {
      if (!playbackCtxRef.current) {
        playbackCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
      }
      if (playbackCtxRef.current.state === 'suspended') {
        await playbackCtxRef.current.resume();
      }
      const chunkBytes = base64ToUint8Array(base64Audio);
      const combined = concatUint8(pendingAudioBytesRef.current, chunkBytes);
      try {
        const copy = combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
        const decoded = await playbackCtxRef.current.decodeAudioData(copy);
        pendingAudioBytesRef.current = new Uint8Array(0);
        audioQueueRef.current.push(decoded);
        pumpPlaybackQueue();
      } catch {
        // Accumulate until enough MP3 frames arrive for Web Audio decode
        pendingAudioBytesRef.current = combined;
      }
    } catch {
      // Non-fatal decode edge case
    }
  };

  const cleanupMedia = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    if (processorRef.current) {
      try { processorRef.current.disconnect(); } catch { /* ignore */ }
      processorRef.current = null;
    }
    if (sourceNodeRef.current) {
      try { sourceNodeRef.current.disconnect(); } catch { /* ignore */ }
      sourceNodeRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((t) => t.stop());
      micStreamRef.current = null;
    }
    if (audioCtxRef.current) {
      try { audioCtxRef.current.close(); } catch { /* ignore */ }
      audioCtxRef.current = null;
    }
    stopAudioPlayback();
    setMicLevel(0);
  };

  useEffect(() => () => {
    cleanupMedia();
    if (wsRef.current) {
      try { wsRef.current.close(); } catch { /* ignore */ }
    }
  }, []);

  const startConversation = async () => {
    setError('');
    setWarning('');
    setSummaryResult(null);
    setTurns([]);
    setPartialText('');
    setStreamingAi('');
    setElapsedSeconds(0);
    setMuted(false);

    if (!isSarvamReady) {
      setError('SARVAM_API_KEY is missing in server/.env. Real Sarvam STT, LLM, and Bulbul TTS require a valid Sarvam Model API key.');
      return;
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Microphone capture is not supported in this browser context.');
      return;
    }

    setStatus('connecting');

    let micStream;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
      micStreamRef.current = micStream;
    } catch (err) {
      setStatus('idle');
      setError(`Microphone permission denied or unavailable: ${err.message}`);
      return;
    }

    if (!playbackCtxRef.current) {
      playbackCtxRef.current = new (window.AudioContext || window.webkitAudioContext)();
    }
    await playbackCtxRef.current.resume().catch(() => {});

    const ws = new WebSocket(buildWsUrl('/ws/voice'));
    wsRef.current = ws;

    ws.onopen = () => {
      setActive(true);
      timerRef.current = setInterval(() => setElapsedSeconds((s) => s + 1), 1000);
      ws.send(JSON.stringify({
        type: 'start',
        token: getToken(),
        agentId: selectedAgentId,
        scriptVersionId: scriptVersionId || undefined,
        direction,
        languageCode,
        leadId: selectedLead?.leadId || '',
        callerPhone: selectedLead?.phone || ''
      }));

      // Start mic PCM 16kHz capture pipeline
      const micCtx = new (window.AudioContext || window.webkitAudioContext)();
      audioCtxRef.current = micCtx;
      const source = micCtx.createMediaStreamSource(micStream);
      sourceNodeRef.current = source;
      const processor = micCtx.createScriptProcessor(2048, 1, 1);
      processorRef.current = processor;
      const silentGain = micCtx.createGain();
      silentGain.gain.value = 0;

      processor.onaudioprocess = (event) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const input = event.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i += 1) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        setMicLevel(mutedRef.current ? 0 : Math.min(100, Math.round(rms * 380)));

        if (mutedRef.current) return;
        const int16 = downsampleToInt16(input, micCtx.sampleRate, 16000);
        const base64 = arrayBufferToBase64(int16.buffer);
        ws.send(JSON.stringify({ type: 'audio_chunk', audio: base64 }));
      };

      source.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(micCtx.destination);
    };

    ws.onmessage = (evt) => {
      let msg;
      try {
        msg = JSON.parse(evt.data);
      } catch {
        return;
      }

      if (msg.type === 'state') {
        setStatus(msg.state);
      } else if (msg.type === 'stt.partial') {
        setPartialText(msg.text || '');
      } else if (msg.type === 'stt.final') {
        setPartialText('');
        if (msg.text) {
          setTurns((prev) => [...prev, { speaker: 'user', text: msg.text, language: msg.language }]);
        }
      } else if (msg.type === 'ai.delta') {
        setStreamingAi((prev) => prev + (msg.delta || ''));
      } else if (msg.type === 'ai.text') {
        setStreamingAi('');
        setTurns((prev) => [...prev, { speaker: 'assistant', text: msg.text, latencyMs: msg.latencyMs }]);
      } else if (msg.type === 'tts.audio' && msg.audio) {
        void enqueueAudioBase64(msg.audio);
      } else if (msg.type === 'tts.cancel') {
        stopAudioPlayback();
        setStreamingAi('');
      } else if (msg.type === 'warning') {
        setWarning(msg.message);
      } else if (msg.type === 'error') {
        setError(msg.message || 'Voice pipeline error.');
      } else if (msg.type === 'session.ended') {
        setSummaryResult({ call: msg.call, analysis: msg.analysis });
        setActive(false);
        setStatus('idle');
        cleanupMedia();
      }
    };

    ws.onerror = () => {
      setError('WebSocket connection error while connecting to voice orchestrator.');
    };

    ws.onclose = () => {
      setActive(false);
      setStatus('idle');
      cleanupMedia();
    };
  };

  const stopConversation = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'stop' }));
    } else {
      setActive(false);
      setStatus('idle');
      cleanupMedia();
    }
  };

  const interruptAi = () => {
    stopAudioPlayback();
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    }
  };

  const sendTypedTurn = (e) => {
    e.preventDefault();
    const cleaned = textDraft.trim();
    if (!cleaned || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    setTurns((prev) => [...prev, { speaker: 'user', text: cleaned }]);
    wsRef.current.send(JSON.stringify({ type: 'user_text', text: cleaned }));
    setTextDraft('');
  };

  const statusMeta = {
    idle: { label: 'Ready', badge: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
    connecting: { label: 'Connecting...', badge: 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' },
    listening: { label: 'Listening', badge: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300' },
    thinking: { label: 'Thinking', badge: 'bg-sky-100 text-sky-800 dark:bg-sky-950/60 dark:text-sky-300' },
    speaking: { label: 'Speaking (Sarvam TTS)', badge: 'bg-teal-100 text-teal-800 dark:bg-teal-950/60 dark:text-teal-300' }
  }[status] || { label: status, badge: 'bg-slate-100 text-slate-700' };

  return (
    <Card>
      <CardHeader
        title={`Browser AI Voice Playground (${direction === 'outbound' ? 'Outbound Permission Mode' : 'Inbound Enquiry Mode'})`}
        subtitle="Real-time Mic → Sarvam Saaras STT → Sarvam 105B Conversations → Sarvam Bulbul TTS"
        action={
          <div className="flex items-center gap-2">
            <span className={`px-2.5 py-1 rounded-full text-xs font-semibold ${statusMeta.badge}`}>
              {statusMeta.label}
            </span>
            <span className="font-mono text-xs px-2.5 py-1 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200">
              {formatDuration(elapsedSeconds)}
            </span>
          </div>
        }
      />

      <div className="p-5 space-y-4">
        {!isSarvamReady && (
          <StatusNotice type="warning" title="Sarvam API Key Required">
            <code>SARVAM_API_KEY</code> is not set in <code>server/.env</code>. Real Sarvam Saaras STT and Bulbul TTS will stay disabled until configured—no fake voice responses are generated.
          </StatusNotice>
        )}

        {error && <StatusNotice type="error" title="Voice Call Error">{error}</StatusNotice>}
        {warning && <StatusNotice type="warning">{warning}</StatusNotice>}

        {/* Controls Bar */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5">
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">AI Agent</label>
            <select
              disabled={active}
              value={selectedAgentId}
              onChange={(e) => setSelectedAgentId(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-white"
            >
              {effectiveAgents.map((a) => (
                <option key={a.agentId} value={a.agentId}>
                  {a.name} ({a.voice})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">Speech Recognition Language</label>
            <select
              disabled={active}
              value={languageCode}
              onChange={(e) => setLanguageCode(e.target.value)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-white"
            >
              <option value="auto">Auto (Hindi / English / Hinglish)</option>
              <option value="hi-IN">Hindi (hi-IN)</option>
              <option value="en-IN">Indian English (en-IN)</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 mb-1">Microphone Activity</label>
            <div className="h-8 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-3 flex items-center gap-2">
              {muted ? <MicOff className="w-3.5 h-3.5 text-rose-500" /> : <Mic className="w-3.5 h-3.5 text-teal-600" />}
              <div className="flex-1 h-2 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-teal-500 transition-all duration-75"
                  style={{ width: `${micLevel}%` }}
                />
              </div>
              <span className="text-[10px] font-mono text-slate-500 w-7 text-right">{micLevel}%</span>
            </div>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2.5">
          {!active ? (
            <button
              type="button"
              onClick={startConversation}
              className="inline-flex items-center gap-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold px-4 py-2.5 shadow-xs transition"
            >
              <Mic className="w-4 h-4" />
              Start Conversation
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={stopConversation}
                className="inline-flex items-center gap-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold px-4 py-2.5 shadow-xs transition"
              >
                <PhoneOff className="w-4 h-4" />
                Stop Conversation
              </button>
              <button
                type="button"
                onClick={() => setMuted((m) => !m)}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-medium px-3.5 py-2.5"
              >
                {muted ? <MicOff className="w-4 h-4 text-rose-500" /> : <Mic className="w-4 h-4 text-teal-600" />}
                {muted ? 'Unmute Mic' : 'Mute Mic'}
              </button>
              {status === 'speaking' && (
                <button
                  type="button"
                  onClick={interruptAi}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 text-xs font-medium px-3.5 py-2.5"
                >
                  <Square className="w-3.5 h-3.5" />
                  Interrupt AI
                </button>
              )}
              <button
                type="button"
                onClick={() => wsRef.current?.send(JSON.stringify({ type: 'flush_stt' }))}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 text-xs px-3 py-2.5 hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <AudioLines className="w-3.5 h-3.5" />
                End Speech Turn
              </button>
            </>
          )}
        </div>

        {/* Live Transcript Feed */}
        <div className="border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/70 dark:bg-slate-950/60 h-72 overflow-y-auto p-4 space-y-3">
          {turns.length === 0 && !partialText && !streamingAi && (
            <div className="h-full flex flex-col items-center justify-center text-center text-slate-400">
              <Volume2 className="w-7 h-7 mb-2 text-teal-600/70" />
              <div className="text-xs font-medium text-slate-600 dark:text-slate-300">
                Click &ldquo;Start Conversation&rdquo; to speak with the Bambora Farms AI Assistant
              </div>
              <div className="text-[11px] mt-1 max-w-md">
                Audio is streamed directly to Sarvam Saaras STT and synthesized with Sarvam Bulbul female voice (no browser speechSynthesis).
              </div>
            </div>
          )}

          {turns.map((turn, idx) => (
            <div key={idx} className={`flex flex-col ${turn.speaker === 'user' ? 'items-end' : 'items-start'}`}>
              <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1 flex items-center gap-2">
                <span>{turn.speaker === 'assistant' ? 'M2W AI (Bulbul TTS)' : 'Customer (Mic STT)'}</span>
                {turn.latencyMs > 0 && <span className="text-teal-600 font-mono">{turn.latencyMs}ms</span>}
              </div>
              <div
                className={`max-w-[85%] rounded-xl px-3.5 py-2.5 text-xs leading-relaxed ${
                  turn.speaker === 'user'
                    ? 'bg-teal-600 text-white'
                    : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100'
                }`}
              >
                {turn.text}
              </div>
            </div>
          ))}

          {partialText && (
            <div className="flex flex-col items-end">
              <div className="text-[10px] font-semibold text-emerald-600 mb-1">Listening (partial)...</div>
              <div className="max-w-[85%] rounded-xl px-3.5 py-2 text-xs bg-teal-600/70 text-white italic">
                {partialText}
              </div>
            </div>
          )}

          {streamingAi && (
            <div className="flex flex-col items-start">
              <div className="text-[10px] font-semibold text-sky-600 mb-1 flex items-center gap-1">
                <Loader2 className="w-3 h-3 animate-spin" /> Generating...
              </div>
              <div className="max-w-[85%] rounded-xl px-3.5 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200">
                {streamingAi}
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Optional text fallback during active voice session */}
        {active && (
          <form onSubmit={sendTypedTurn} className="flex items-center gap-2">
            <input
              value={textDraft}
              onChange={(e) => setTextDraft(e.target.value)}
              placeholder="Or type a message into this active voice session..."
              className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-teal-500"
            />
            <button
              type="submit"
              disabled={!textDraft.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-teal-600 text-white text-xs font-medium px-3.5 py-2 disabled:opacity-40"
            >
              <Send className="w-3.5 h-3.5" />
              Send
            </button>
          </form>
        )}

        {/* End-of-session Summary */}
        {summaryResult?.call && (
          <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/30 p-4 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                Session Saved ({summaryResult.call.callId}) · {formatDuration(summaryResult.call.durationSeconds)}
              </div>
              <div className="flex items-center gap-2">
                <ClassificationBadge value={summaryResult.call.interestClassification} />
                <Link
                  to={`/calls/${summaryResult.call.callId}`}
                  className="text-xs font-semibold text-teal-700 dark:text-teal-300 underline"
                >
                  Open Call Record →
                </Link>
              </div>
            </div>
            <p className="text-xs text-slate-700 dark:text-slate-300">
              {summaryResult.analysis?.summary || summaryResult.call.aiSummary}
            </p>
            {summaryResult.analysis && (
              <div className="flex flex-wrap gap-3 text-[11px] text-slate-600 dark:text-slate-400 pt-1">
                <span>Budget: <strong>{summaryResult.analysis.budget || 'Not shared'}</strong></span>
                <span>Site visit requested: <strong>{summaryResult.analysis.site_visit_requested ? 'Yes (unconfirmed)' : 'No'}</strong></span>
                <span>WhatsApp consent: <strong>{summaryResult.analysis.whatsapp_consent ? 'Explicitly granted' : 'No'}</strong></span>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

