import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { WebSocketServer } from 'ws';
import { buildAgentSystemPrompt } from '../prompt.js';
import {
  analyzeTranscriptWithSarvam,
  createRealtimeSttSocket,
  createStreamingTtsSocket,
  streamChatCompletion,
  synthesizeSpeechRest
} from './sarvam.js';
import { applyCallAnalysisToCrm, dispatchN8nWebhook } from './n8n.js';
import { generateAndPersistCallSummary } from './callSummary.js';
import {
  applyPronunciationsToSpeechText,
  resolveAgentPronunciations,
  sanitizeTextForSpeech
} from '../utils/pronunciations.js';

const MAX_HISTORY = 16;

function sendWs(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function splitReadySentences(buffer) {
  const sentences = [];
  let remaining = buffer;
  // Split at sentence punctuation followed by whitespace (Hindi danda । or ASCII . ! ?)
  const pattern = /^([\s\S]{18,}?[.!?।\n])(?:\s+|$)/;
  while (true) {
    const match = remaining.match(pattern);
    if (!match) break;
    const chunk = match[1].trim();
    if (chunk) sentences.push(chunk);
    remaining = remaining.slice(match[0].length);
  }
  return { sentences, remaining };
}

export function attachVoiceWebSocketServer({ httpServer, config, store }) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/voice' });

  wss.on('connection', (clientWs, req) => {
    let session = null;
    let closed = false;

    const cleanupTimers = () => {
      if (!session) return;
      if (session.maxDurationTimer) clearTimeout(session.maxDurationTimer);
      if (session.silenceTimer) clearTimeout(session.silenceTimer);
    };

    const closeUpstreamSockets = () => {
      if (!session) return;
      if (session.activeTurnAbort) {
        session.activeTurnAbort.abort();
        session.activeTurnAbort = null;
      }
      if (session.ttsSocket) {
        try { session.ttsSocket.close(); } catch { /* ignore */ }
        session.ttsSocket = null;
      }
      if (session.sttSocket) {
        try {
          session.sttSocket.sendRealtimeEnd?.({ event: 'end' });
        } catch { /* ignore */ }
        try { session.sttSocket.close(); } catch { /* ignore */ }
        session.sttSocket = null;
      }
    };

    const setState = (nextState) => {
      if (!session || closed) return;
      session.state = nextState;
      sendWs(clientWs, { type: 'state', state: nextState });
    };

    const resetSilenceTimer = () => {
      if (!session || closed) return;
      if (session.silenceTimer) clearTimeout(session.silenceTimer);
      const timeoutMs = Math.max(5, Number(session.agent?.silenceTimeoutSeconds || 12)) * 1000;
      session.silenceTimer = setTimeout(() => {
        if (!session || closed || session.state !== 'listening') return;
        const maxPrompts = Number(session.agent?.maxSilencePrompts ?? 2);
        if (session.silencePromptsSent >= maxPrompts) {
          sendWs(clientWs, { type: 'info', message: 'Call ended after customer silence timeout.' });
          void finalizeSession('completed', 'silence_timeout');
          return;
        }
        session.silencePromptsSent += 1;
        const defaultNudges = [
          'Ji, kya aap meri aawaz sun pa rahe hain?',
          'Aap aaram se bataiye, main sun rahi hoon — kya Bambora Farms ke baare mein koi khaas sawaal hai?'
        ];
        const configuredNudges = Array.isArray(session.agent?.silenceNudgeMessages)
          ? session.agent.silenceNudgeMessages.filter((item) => typeof item === 'string' && item.trim())
          : [];
        const pool = configuredNudges.length > 0 ? configuredNudges : defaultNudges;
        const nudge = pool[(session.silencePromptsSent - 1) % pool.length] || defaultNudges[0];
        void speakTextOnly(nudge, session.agent?.primaryLanguage || 'hi-IN');
      }, timeoutMs);
    };

    const cancelActiveAiTurn = (reason = 'barge_in') => {
      if (!session) return;
      session.turnSeq += 1;
      if (session.activeTurnAbort) {
        session.activeTurnAbort.abort();
        session.activeTurnAbort = null;
      }
      if (session.ttsSocket) {
        try { session.ttsSocket.close(); } catch { /* ignore */ }
        session.ttsSocket = null;
      }
      sendWs(clientWs, { type: 'tts.cancel', reason, turnId: session.turnSeq });
    };

    const streamTtsForTurn = async (turnId, languageCode) => {
      const { socket, resolved, meta } = await createStreamingTtsSocket({
        apiKey: config.sarvamApiKey,
        model: session.agent?.ttsModel || config.sarvamTtsModel,
        languageCode,
        speaker: session.agent?.voice || config.sarvamTtsSpeaker,
        pace: session.agent?.voicePace || 1.03
      });

      session.ttsSocket = socket;
      let audioChunkCount = 0;

      const completionPromise = new Promise((resolveDone) => {
        let settled = false;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          resolveDone(err || null);
        };

        socket.on('message', (msg) => {
          if (closed || !session || session.turnSeq !== turnId) {
            finish();
            return;
          }
          if (msg?.type === 'audio' && msg?.data?.audio) {
            audioChunkCount += 1;
            if (audioChunkCount === 1 && session.state !== 'speaking') {
              setState('speaking');
            }
            sendWs(clientWs, {
              type: 'tts.audio',
              turnId,
              audio: msg.data.audio,
              contentType: msg.data.content_type || 'audio/mp3'
            });
          } else if (msg?.type === 'event' && msg?.data?.event_type === 'final') {
            finish();
          } else if (msg?.type === 'error') {
            finish(new Error(msg?.data?.message || 'Sarvam TTS streaming error.'));
          }
        });

        socket.on('error', (err) => finish(err));
        socket.on('close', () => finish());
      });

      await socket.waitForOpen();
      if (closed || !session || session.turnSeq !== turnId) {
        try { socket.close(); } catch { /* ignore */ }
        return null;
      }

      const streamConfig = {
        language_code: languageCode,
        speaker: resolved.speaker,
        pace: Number(session.agent?.voicePace || meta?.capabilities?.defaultPace || 1.03),
        speech_sample_rate: 22050,
        output_audio_codec: 'mp3',
        output_audio_bitrate: '128k',
        min_buffer_size: 35,
        max_chunk_length: 140
      };
      if (meta?.capabilities?.supportsTemperature) {
        streamConfig.temperature = meta.capabilities.defaultTemperature || 0.6;
      }
      if (meta?.capabilities?.supportsPitch && Number.isFinite(Number(session.agent?.voicePitch))) {
        streamConfig.pitch = Math.min(0.75, Math.max(-0.75, Number(session.agent.voicePitch)));
      }
      if (meta?.capabilities?.supportsLoudness && Number.isFinite(Number(session.agent?.voiceLoudness))) {
        streamConfig.loudness = Math.min(3.0, Math.max(0.3, Number(session.agent.voiceLoudness)));
      }

      socket.configureConnection({
        type: 'config',
        data: streamConfig
      });

      return {
        sendChunk: (text) => {
          if (!closed && session && session.turnSeq === turnId) {
            const cleaned = sanitizeTextForSpeech(text);
            if (!cleaned) return;
            const spokenText = applyPronunciationsToSpeechText(cleaned, {
              languageCode,
              pronunciations: resolveAgentPronunciations(session.agent?.pronunciations)
            });
            if (spokenText) socket.convert(spokenText);
          }
        },
        flushAndWait: async () => {
          if (!closed && session && session.turnSeq === turnId) {
            socket.flush();
          }
          await Promise.race([
            completionPromise,
            new Promise((r) => setTimeout(r, 15_000))
          ]);
          try { socket.close(); } catch { /* ignore */ }
          if (session && session.ttsSocket === socket) session.ttsSocket = null;
        },
        getAudioChunkCount: () => audioChunkCount
      };
    };

    const speakTextOnly = async (text, languageCode = 'hi-IN') => {
      if (!session || closed || !config.sarvamApiKey) return;
      const turnId = ++session.turnSeq;
      const turnStart = Date.now();
      session.turns.push({
        speaker: 'assistant',
        text,
        timestamp: new Date().toISOString(),
        latencyMs: 0,
        language: languageCode
      });
      session.history.push({ role: 'assistant', content: text });
      sendWs(clientWs, { type: 'ai.text', turnId, text, final: true, latencyMs: 0 });
      setState('speaking');

      try {
        const tts = await streamTtsForTurn(turnId, languageCode);
        if (tts) {
          tts.sendChunk(text);
          await tts.flushAndWait();
          if (tts.getAudioChunkCount() === 0 && !closed && session?.turnSeq === turnId) {
            // REST fallback if WS yielded no chunks
            const rest = await synthesizeSpeechRest({
              apiKey: config.sarvamApiKey,
              text,
              languageCode,
              speaker: session.agent?.voice || config.sarvamTtsSpeaker,
              model: session.agent?.ttsModel || config.sarvamTtsModel,
              pace: session.agent?.voicePace || 1.03,
              pitch: session.agent?.voicePitch,
              loudness: session.agent?.voiceLoudness,
              pronunciations: resolveAgentPronunciations(session.agent?.pronunciations)
            });
            if (rest.audioBase64) {
              sendWs(clientWs, { type: 'tts.audio', turnId, audio: rest.audioBase64, contentType: rest.contentType });
            }
          }
        }
      } catch (err) {
        sendWs(clientWs, { type: 'warning', message: `TTS playback warning: ${err.message}` });
      } finally {
        if (!closed && session && session.turnSeq === turnId) {
          sendWs(clientWs, { type: 'tts.done', turnId, durationMs: Date.now() - turnStart });
          setState('listening');
          resetSilenceTimer();
        }
      }
    };

    const handleUserTurn = async (userText, detectedLanguage = '') => {
      const cleaned = String(userText || '').trim();
      if (!cleaned || !session || closed) return;

      session.silencePromptsSent = 0;
      if (session.silenceTimer) clearTimeout(session.silenceTimer);

      // Cancel any stale AI generation before starting new turn
      cancelActiveAiTurn('new_user_turn');
      const turnId = session.turnSeq;
      const turnStart = Date.now();
      const abortController = new AbortController();
      session.activeTurnAbort = abortController;

      session.turns.push({
        speaker: 'user',
        text: cleaned,
        timestamp: new Date().toISOString(),
        latencyMs: null,
        language: detectedLanguage
      });
      session.history.push({ role: 'user', content: cleaned });
      if (session.history.length > MAX_HISTORY) {
        session.history = session.history.slice(-MAX_HISTORY);
      }

      setState('thinking');

      const ttsLang = detectedLanguage && ['hi-IN', 'en-IN', 'bn-IN', 'gu-IN', 'kn-IN', 'ml-IN', 'mr-IN', 'pa-IN', 'ta-IN', 'te-IN'].includes(detectedLanguage)
        ? detectedLanguage
        : (session.agent?.primaryLanguage || 'hi-IN');

      let ttsHandle = null;
      let ttsInitPromise = streamTtsForTurn(turnId, ttsLang).catch((err) => {
        sendWs(clientWs, { type: 'warning', message: `Streaming TTS init failed: ${err.message}` });
        return null;
      });

      let sentenceBuffer = '';
      let firstTokenAt = null;
      let streamedAnyTts = false;

      try {
        const llmRes = await streamChatCompletion({
          apiKey: config.sarvamApiKey,
          model: config.sarvamChatModel,
          messages: [
            { role: 'system', content: session.systemPrompt },
            ...session.history
          ],
          temperature: 0.5,
          maxTokens: 260,
          signal: abortController.signal,
          onDelta: async (delta) => {
            if (closed || !session || session.turnSeq !== turnId) return;
            if (!firstTokenAt) firstTokenAt = Date.now();
            sendWs(clientWs, { type: 'ai.delta', turnId, delta });
            sentenceBuffer += delta;
            const { sentences, remaining } = splitReadySentences(sentenceBuffer);
            if (sentences.length > 0) {
              sentenceBuffer = remaining;
              if (!ttsHandle) ttsHandle = await ttsInitPromise;
              if (ttsHandle && session.turnSeq === turnId) {
                for (const s of sentences) {
                  streamedAnyTts = true;
                  ttsHandle.sendChunk(s);
                }
              }
            }
          }
        });

        if (closed || !session || session.turnSeq !== turnId) return;

        const reply = llmRes.reply || sentenceBuffer.trim();
        const latencyMs = firstTokenAt ? firstTokenAt - turnStart : Date.now() - turnStart;
        session.latencies.push(latencyMs);

        session.history.push({ role: 'assistant', content: reply });
        session.turns.push({
          speaker: 'assistant',
          text: reply,
          timestamp: new Date().toISOString(),
          latencyMs,
          language: ttsLang
        });

        sendWs(clientWs, { type: 'ai.text', turnId, text: reply, final: true, latencyMs });

        if (!ttsHandle) ttsHandle = await ttsInitPromise;
        const tail = sentenceBuffer.trim();
        if (ttsHandle && session.turnSeq === turnId) {
          if (tail) {
            streamedAnyTts = true;
            ttsHandle.sendChunk(tail);
          } else if (!streamedAnyTts && reply) {
            streamedAnyTts = true;
            ttsHandle.sendChunk(reply);
          }
          await ttsHandle.flushAndWait();
        }

        // If streaming TTS returned zero audio chunks, synthesize cleanly via REST TTS
        if ((!ttsHandle || ttsHandle.getAudioChunkCount() === 0) && reply && session.turnSeq === turnId) {
          const rest = await synthesizeSpeechRest({
            apiKey: config.sarvamApiKey,
            text: reply,
            languageCode: ttsLang,
            speaker: session.agent?.voice || config.sarvamTtsSpeaker,
            model: session.agent?.ttsModel || config.sarvamTtsModel,
            pace: session.agent?.voicePace || 1.03,
            pitch: session.agent?.voicePitch,
            loudness: session.agent?.voiceLoudness,
            pronunciations: resolveAgentPronunciations(session.agent?.pronunciations)
          });
          if (rest.audioBase64 && session.turnSeq === turnId) {
            setState('speaking');
            sendWs(clientWs, { type: 'tts.audio', turnId, audio: rest.audioBase64, contentType: rest.contentType });
          }
        }
      } catch (err) {
        if (err?.name !== 'AbortError' && session?.turnSeq === turnId) {
          sendWs(clientWs, { type: 'error', code: 'VOICE_TURN_ERROR', message: err.message });
        }
      } finally {
        if (session && session.activeTurnAbort === abortController) {
          session.activeTurnAbort = null;
        }
        if (!closed && session && session.turnSeq === turnId) {
          sendWs(clientWs, { type: 'tts.done', turnId });
          setState('listening');
          resetSilenceTimer();
        }
      }
    };

    const finalizeSession = async (status = 'completed', failureReason = '') => {
      if (!session || session.finalized) return;
      session.finalized = true;
      cleanupTimers();
      closeUpstreamSockets();

      const endedAt = new Date().toISOString();
      const durationSeconds = Math.max(1, Math.round((Date.now() - session.startedMs) / 1000));
      const avgLatency = session.latencies.length
        ? Math.round(session.latencies.reduce((a, b) => a + b, 0) / session.latencies.length)
        : 0;
      const transcriptText = session.turns
        .map((t) => `${t.speaker === 'assistant' ? 'AI' : 'Customer'}: ${t.text}`)
        .join('\n');

      // Rough non-billing telemetry estimate based on call minutes
      const estimatedUsageCostUsd = Number(((durationSeconds / 60) * 0.012).toFixed(4));

      let analysis = null;
      let n8nDispatched = false;
      let n8nStatus = 'not_triggered';

      if (transcriptText.length >= 10 && session.turns.some((t) => t.speaker === 'user')) {
        if (config.n8nWebhookUrl) {
          const n8nRes = await dispatchN8nWebhook({
            config,
            url: config.n8nWebhookUrl,
            eventType: 'call.completed',
            payload: {
              call_id: session.callId,
              direction: session.direction,
              duration_seconds: durationSeconds,
              transcript: transcriptText,
              from_number: session.callerPhone || '',
              to_number: ''
            }
          });
          n8nDispatched = Boolean(n8nRes.dispatched);
          n8nStatus = n8nRes.status || 'attempted';
          if (n8nRes.ok && n8nRes.data && typeof n8nRes.data === 'object') {
            analysis = n8nRes.data;
          }
        }

        if (!analysis && config.sarvamApiKey) {
          try {
            analysis = await analyzeTranscriptWithSarvam({
              apiKey: config.sarvamApiKey,
              model: config.sarvamAnalysisModel,
              transcript: transcriptText,
              direction: session.direction,
              call_id: session.callId,
              duration_seconds: durationSeconds
            });
          } catch {
            // Keep raw transcript saved even if optional post-call analysis fails
          }
        }
      }

      const { call } = await store.recordOrUpdateCall({
        callId: session.callId,
        leadId: session.leadId || '',
        agentId: session.agent?.agentId || 'agent-bambora-sales',
        agentName: session.agent?.name || 'Bambora Farms Sales Agent',
        direction: session.direction,
        channel: 'browser_mic',
        status,
        startedAt: session.startedAt,
        endedAt,
        durationSeconds,
        transcriptTurns: session.turns,
        transcriptText,
        aiSummary: analysis?.summary || (session.turns.length ? 'Browser voice session completed.' : 'Ended before conversation.'),
        analysis,
        interestClassification: analysis?.interest_level || 'UNKNOWN',
        failureReason,
        estimatedUsageCostUsd,
        avgResponseLatencyMs: avgLatency,
        n8nDispatched,
        n8nExecutionStatus: n8nStatus,
        isSample: false
      });

      if (analysis) {
        await applyCallAnalysisToCrm({
          store,
          analysis,
          callMeta: {
            callId: session.callId,
            leadId: session.leadId,
            agentId: session.agent?.agentId,
            agentName: session.agent?.name,
            channel: 'browser_mic',
            transcript: transcriptText,
            fromNumber: session.callerPhone,
            n8nDispatched,
            n8nExecutionStatus: n8nStatus,
            isSample: false
          }
        });
      } else {
        await generateAndPersistCallSummary({
          config,
          store,
          call,
          transcriptText,
          turns: session.turns,
          precomputedAnalysis: null,
          mode: 'direct',
          source: 'voice_orchestrator'
        });
      }

      sendWs(clientWs, { type: 'session.ended', call, analysis });
      setState('idle');
    };

    const startSession = async (msg) => {
      if (session) return;

      // Authenticate WebSocket session
      if (!config.allowDevAuth || msg.token) {
        try {
          if (!msg.token) throw new Error('Authentication token required.');
          jwt.verify(msg.token, config.jwtSecret);
        } catch (err) {
          sendWs(clientWs, { type: 'error', code: 'UNAUTHORIZED', message: err.message || 'Invalid token.' });
          clientWs.close(4401, 'Unauthorized');
          return;
        }
      }

      if (!config.sarvamApiKey) {
        sendWs(clientWs, {
          type: 'error',
          code: 'SARVAM_KEY_MISSING',
          message: 'SARVAM_API_KEY is missing in server/.env. Configure your Sarvam Model API key to activate real-time Saaras STT, Sarvam 105B, and Bulbul TTS.'
        });
        return;
      }

      const baseAgent = await store.getAgent(msg.agentId);
      if (!baseAgent) {
        sendWs(clientWs, { type: 'error', code: 'AGENT_NOT_FOUND', message: 'No active AI agent configured.' });
        clientWs.close(1008, 'Agent not found');
        return;
      }
      const scriptVersionId = typeof msg.scriptVersionId === 'string' ? msg.scriptVersionId.trim() : '';
      const version = scriptVersionId ? await store.getScriptVersion(scriptVersionId) : null;
      if (scriptVersionId && version?.agentId !== baseAgent.agentId) {
        sendWs(clientWs, { type: 'error', code: 'SCRIPT_VERSION_NOT_FOUND', message: 'Selected script version was not found for this agent.' });
        clientWs.close(1008, 'Script version not found');
        return;
      }
      const versionConfig = version?.editedConfig;
      const agent = versionConfig
        ? { ...baseAgent, ...versionConfig, pronunciations: versionConfig.pronunciations ?? baseAgent.pronunciations }
        : baseAgent;
      const knowledge = await store.listKnowledge('Bambora Farms');
      const direction = msg.direction === 'outbound' ? 'outbound' : 'inbound';
      const callId = `m2w-voice-${randomUUID().slice(0, 10)}`;

      session = {
        callId,
        agent,
        direction,
        leadId: msg.leadId || '',
        callerPhone: msg.callerPhone || '',
        systemPrompt: buildAgentSystemPrompt(baseAgent, knowledge, { direction, versionConfig }),
        startedAt: new Date().toISOString(),
        startedMs: Date.now(),
        turns: [],
        history: [],
        latencies: [],
        turnSeq: 0,
        activeTurnAbort: null,
        ttsSocket: null,
        sttSocket: null,
        sttReady: false,
        pendingAudioFrames: [],
        silencePromptsSent: 0,
        state: 'connecting',
        finalized: false
      };

      const maxMs = Math.max(30, Number(agent?.maxDurationSeconds || 420)) * 1000;
      session.maxDurationTimer = setTimeout(() => {
        sendWs(clientWs, { type: 'info', message: 'Maximum configured call duration reached.' });
        void finalizeSession('completed', 'max_duration_reached');
      }, maxMs);

      sendWs(clientWs, {
        type: 'session.started',
        callId,
        agent: {
          agentId: agent?.agentId,
          name: agent?.name,
          voice: agent?.voice,
          ttsModel: agent?.ttsModel
        }
      });

      // Connect Sarvam Realtime STT socket
      try {
        const sttLang = msg.languageCode || (agent?.primaryLanguage === 'en-IN' ? 'en-IN' : 'auto');
        const sttSocket = await createRealtimeSttSocket({
          apiKey: config.sarvamApiKey,
          languageCode: sttLang,
          model: config.sarvamSttModel,
          mode: 'codemix',
          sampleRate: 16000,
          silenceDurationMs: Number(agent?.silenceDetectionMs) || 850,
          minSpeechDurationMs: Number(agent?.minSpeechDurationMs) || 180
        });
        session.sttSocket = sttSocket;

        const allowInterruption = agent?.interruptionEnabled !== false;
        const sensitivity = agent?.interruptionSensitivity || 'medium';
        const bargeInMinChars = sensitivity === 'high' ? 2 : sensitivity === 'low' ? 8 : 4;

        sttSocket.on('open', () => {
          if (!session || closed) return;
          session.sttReady = true;
          while (session.pendingAudioFrames.length > 0) {
            const audio = session.pendingAudioFrames.shift();
            try { sttSocket.sendRealtimeAudioInput({ event: 'audio_input', audio }); } catch { /* ignore */ }
          }
        });

        sttSocket.on('message', (event) => {
          if (!session || closed) return;
          if (event.event === 'vad.speech_start') {
            sendWs(clientWs, { type: 'vad', active: true });
            if (
              allowInterruption &&
              sensitivity !== 'low' &&
              (session.state === 'speaking' || session.state === 'thinking')
            ) {
              cancelActiveAiTurn('vad_barge_in');
              setState('listening');
            }
          } else if (event.event === 'vad.speech_end') {
            sendWs(clientWs, { type: 'vad', active: false });
          } else if (event.event === 'transcript.partial') {
            sendWs(clientWs, {
              type: 'stt.partial',
              text: event.text || '',
              language: event.language || '',
              utteranceIdx: event.utterance_idx
            });
            if (
              allowInterruption &&
              (event.text || '').trim().length >= bargeInMinChars &&
              session.state === 'speaking'
            ) {
              cancelActiveAiTurn('partial_barge_in');
              setState('listening');
            }
          } else if (event.event === 'transcript.final') {
            const text = (event.text || '').trim();
            sendWs(clientWs, {
              type: 'stt.final',
              text,
              language: event.language || '',
              utteranceIdx: event.utterance_idx
            });
            if (text) {
              void handleUserTurn(text, event.language || '');
            }
          } else if (event.event === 'error') {
            sendWs(clientWs, {
              type: 'error',
              code: event.code || 'SARVAM_STT_ERROR',
              message: event.message || 'Sarvam STT error'
            });
          }
        });

        sttSocket.on('error', (err) => {
          if (!closed) {
            sendWs(clientWs, { type: 'error', code: 'SARVAM_STT_SOCKET', message: err.message || 'STT stream failed.' });
          }
        });
      } catch (err) {
        sendWs(clientWs, { type: 'error', code: 'SARVAM_STT_CONNECT', message: err.message });
      }

      // Speak initial greeting immediately via Sarvam Bulbul TTS
      const greeting = direction === 'outbound'
        ? (agent?.outboundGreeting || agent?.inboundGreeting)
        : (agent?.inboundGreeting || 'Namaste! M2W Realty mein aapka swagat hai. Bambora Farms ke baare mein aapki kya help kar sakti hoon?');

      await speakTextOnly(greeting, agent?.primaryLanguage === 'en-IN' ? 'en-IN' : 'hi-IN');
    };

    clientWs.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (msg.type === 'start') {
        void startSession(msg).catch(() => {
          if (closed) return;
          sendWs(clientWs, { type: 'error', code: 'VOICE_SESSION_START_FAILED', message: 'Could not load the voice session. Please try again.' });
          clientWs.close(1011, 'Voice session start failed');
        });
      } else if (msg.type === 'audio_chunk' && session && !session.finalized) {
        if (typeof msg.audio !== 'string' || !msg.audio) return;
        if (session.sttSocket && session.sttReady) {
          try {
            session.sttSocket.sendRealtimeAudioInput({ event: 'audio_input', audio: msg.audio });
          } catch { /* ignore transient send after close */ }
        } else if (session.pendingAudioFrames.length < 40) {
          session.pendingAudioFrames.push(msg.audio);
        }
      } else if (msg.type === 'flush_stt' && session?.sttSocket && session.sttReady) {
        try { session.sttSocket.sendRealtimeFlush({ event: 'flush' }); } catch { /* ignore */ }
      } else if (msg.type === 'user_text' && session && !session.finalized) {
        void handleUserTurn(msg.text, msg.language || '');
      } else if (msg.type === 'interrupt' && session && !session.finalized) {
        cancelActiveAiTurn('manual_interrupt');
        setState('listening');
      } else if (msg.type === 'stop') {
        void finalizeSession('completed', '');
      }
    });

    clientWs.on('close', () => {
      closed = true;
      void finalizeSession('completed', session?.finalized ? '' : 'client_disconnected');
    });
  });

  return wss;
}

