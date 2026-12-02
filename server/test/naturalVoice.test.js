import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { SYSTEM_PROMPT, buildAgentSystemPrompt } from '../src/prompt.js';
import { composeSystemInstructionsFromSections } from '../src/services/scriptImport.js';
import { resolveSarvamVoiceMetadata, synthesizeSpeechRest } from '../src/services/sarvam.js';
import { buildSarvamAuthoringBundle } from '../src/services/scriptLifecycle.js';
import { syncAuthoringBundleViaSarvamMcp } from '../src/services/sarvamMcp.js';
import {
  DEFAULT_M2W_PRONUNCIATIONS,
  applyPronunciationsToSpeechText,
  sanitizeTextForSpeech
} from '../src/utils/pronunciations.js';

async function createIsolatedServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-voice-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const config = {
    nodeEnv: 'test',
    isProd: false,
    host: '127.0.0.1',
    port: 0,
    clientOrigin: 'http://localhost:5173',
    sarvamApiKey: 'test-sarvam-key',
    sarvamChatModel: 'sarvam-105b-conversations',
    sarvamAnalysisModel: 'sarvam-105b',
    sarvamSttModel: 'saaras:v3-realtime',
    sarvamTtsModel: 'bulbul:v4-flash',
    sarvamTtsSpeaker: 'simran_enhi_customer',
    mongodbUri: '',
    redisUrl: '',
    jwtSecret: 'test-jwt-secret-key-minimum-32-chars!!',
    jwtSecretFromEnv: true,
    allowDevAuth: true,
    n8nWebhookUrl: '',
    n8nWebhookTestUrl: '',
    n8nFollowupWebhookUrl: '',
    n8nSiteVisitWebhookUrl: '',
    n8nCampaignWebhookUrl: '',
    n8nWebhookSecret: 'test-webhook-secret',
    n8nApiUrl: '',
    n8nApiKey: '',
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents',
    dataRetentionDays: 90,
    recordingConsentRequired: true,
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const loginRes = await fetch(`${baseUrl}/api/auth/dev-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  });
  const loginJson = await loginRes.json();
  assert.equal(loginRes.status, 200);
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${loginJson.token}`
  };

  return {
    baseUrl,
    headers,
    config,
    store,
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('sanitizeTextForSpeech removes markdown, headings, and bullet markers cleanly', () => {
  const dirty = `## Bambora Farms Overview\n- Point one: **Udaipur** region\n* Point two: \`weekend stay\`\n1. Ask one question?`;
  const clean = sanitizeTextForSpeech(dirty);
  assert.ok(!clean.includes('##'));
  assert.ok(!clean.includes('**'));
  assert.ok(!clean.includes('`'));
  assert.ok(!clean.includes('- '));
  assert.ok(!clean.includes('1. '));
  assert.ok(clean.includes('Bambora Farms Overview'));
  assert.ok(clean.includes('Udaipur region'));

  const spokenHi = applyPronunciationsToSpeechText(
    sanitizeTextForSpeech('**Namaste**, M2W Realty mein aapka swagat hai!'),
    { languageCode: 'hi-IN', pronunciations: DEFAULT_M2W_PRONUNCIATIONS }
  );
  assert.ok(spokenHi.includes('एम टू डब्ल्यू रियल्टी'));
  assert.ok(!/M Do W/i.test(spokenHi));

  const spokenEn = applyPronunciationsToSpeechText(
    'Welcome to M2W Realty.',
    { languageCode: 'en-IN', pronunciations: DEFAULT_M2W_PRONUNCIATIONS }
  );
  assert.equal(spokenEn, 'Welcome to M two W Realty.');
});

test('Seeded agent defaults use Bulbul v4 natural Indian female voice, exact separate greetings, and zero greeting AI disclaimer', async () => {
  const srv = await createIsolatedServer();
  try {
    const agent = await srv.store.getAgent('agent-bambora-sales');
    assert.equal(agent.ttsModel, 'bulbul:v4-flash');
    assert.equal(agent.voice, 'simran_enhi_customer');
    assert.equal(agent.sarvamVoiceInternalId, '01a0cf17-12bd-7de3-9df0-f607db604d52');
    assert.equal(agent.voicePace, 1.03);
    assert.equal(agent.interruptionEnabled, true);
    assert.equal(agent.interruptionSensitivity, 'medium');
    assert.equal(agent.silenceDetectionMs, 850);
    assert.equal(agent.minSpeechDurationMs, 180);

    assert.equal(
      agent.inboundGreeting,
      'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?'
    );
    assert.equal(
      agent.outboundGreeting,
      'Namaste ji, M2W Realty se baat kar rahi hoon. Aapne Bambora Farms mein interest dikhaya tha. Kya abhi do minute baat kar sakte hain?'
    );
    assert.ok(!/AI assistant/i.test(agent.inboundGreeting));
    assert.ok(!/AI assistant/i.test(agent.outboundGreeting));
    assert.ok(!/DEVELOPMENT DEMO/i.test(SYSTEM_PROMPT));
    assert.ok(!/No CRM or messaging tools are connected/i.test(SYSTEM_PROMPT));

    const prompt = buildAgentSystemPrompt(agent, await srv.store.listKnowledge('Bambora Farms'), { direction: 'inbound' });
    assert.ok(prompt.includes('short (1-3 spoken sentences)'));
    assert.ok(prompt.includes('Do NOT add unsolicited'));
    assert.ok(prompt.includes('NEVER claim to be human'));

    const composed = composeSystemInstructionsFromSections({ baseAgent: agent, sections: { salesPitch: 'Warm pitch.' } });
    assert.ok(composed.includes('Never add an unsolicited "AI assistant" disclaimer'));
    assert.ok(!composed.includes('female Hindi/Hinglish AI real estate voice assistant'));
  } finally {
    await srv.close();
  }
});

test('Voice catalog, TTS REST capability handling (v4 vs v2), and agent voice/VAD persistence work end-to-end', async () => {
  const srv = await createIsolatedServer();
  const originalFetch = globalThis.fetch;
  const ttsPayloads = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'https://api.sarvam.ai/text-to-speech') {
      const parsed = JSON.parse(init.body || '{}');
      ttsPayloads.push(parsed);
      return new Response(JSON.stringify({ request_id: 'tts-req-1', audios: ['UklGRg=='] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(url, init);
  };

  try {
    const meta = resolveSarvamVoiceMetadata('bulbul:v4-flash', 'simran_enhi_customer');
    assert.equal(meta.internalId, '01a0cf17-12bd-7de3-9df0-f607db604d52');
    assert.equal(meta.capabilities.supportsPitch, false);

    const voicesRes = await originalFetch(`${srv.baseUrl}/api/agents/voices`, { headers: srv.headers });
    assert.equal(voicesRes.status, 200);
    const voicesJson = await voicesRes.json();
    const v4 = voicesJson.models.find((m) => m.model === 'bulbul:v4-flash');
    assert.ok(v4);
    assert.equal(v4.recommended, true);
    assert.equal(v4.capabilities.supportsPitch, false);

    // PATCH voice, interruption, silence detection
    const patchRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales`, {
      method: 'PATCH',
      headers: srv.headers,
      body: JSON.stringify({
        ttsModel: 'bulbul:v4-flash',
        voice: 'ritu_hi_sales',
        voicePace: 1.04,
        interruptionEnabled: true,
        interruptionSensitivity: 'high',
        silenceDetectionMs: 680,
        minSpeechDurationMs: 140
      })
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.agent.voice, 'ritu_hi_sales');
    assert.equal(patchJson.agent.sarvamVoiceInternalId, '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1');
    assert.equal(patchJson.agent.interruptionSensitivity, 'high');
    assert.equal(patchJson.agent.silenceDetectionMs, 680);

    // REST TTS on bulbul:v4-flash: ignores pitch/loudness with honest unsupported disclosure
    const v4TtsRes = await originalFetch(`${srv.baseUrl}/api/calls/tts`, {
      method: 'POST',
      headers: srv.headers,
      body: JSON.stringify({
        text: '**Namaste**, M2W Realty se bol rahi hoon.',
        model: 'bulbul:v4-flash',
        speaker: 'simran_enhi_customer',
        languageCode: 'hi-IN',
        pace: 1.03,
        pitch: 0.2,
        loudness: 1.3,
        agentId: 'agent-bambora-sales'
      })
    });
    assert.equal(v4TtsRes.status, 200);
    const v4TtsJson = await v4TtsRes.json();
    assert.equal(v4TtsJson.spokenText, 'Namaste, एम टू डब्ल्यू रियल्टी se bol rahi hoon.');
    assert.equal(ttsPayloads[0].pitch, undefined);
    assert.equal(ttsPayloads[0].loudness, undefined);
    assert.equal(ttsPayloads[0].temperature, 0.6);
    assert.ok(v4TtsJson.capabilitiesApplied.unsupported.length === 2);

    // REST TTS on legacy bulbul:v2: passes pitch & loudness
    const v2Tts = await synthesizeSpeechRest({
      apiKey: 'test-key',
      text: 'Hello M2W Realty.',
      model: 'bulbul:v2',
      speaker: 'anushka',
      languageCode: 'en-IN',
      pace: 1.0,
      pitch: 0.15,
      loudness: 1.2,
      pronunciations: DEFAULT_M2W_PRONUNCIATIONS
    });
    assert.equal(ttsPayloads[1].pitch, 0.15);
    assert.equal(ttsPayloads[1].loudness, 1.2);
    assert.equal(v2Tts.capabilitiesApplied.unsupported.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('Sarvam MCP non-destructive draft sync pushes Bulbul v4 UUID, pace 1.03x, valid quantized VAD, silence nudges, and preserves live transfer & v2', async () => {
  const srv = await createIsolatedServer();
  const originalFetch = globalThis.fetch;
  const mcpToolCalls = [];
  let remoteAgentState = {
    app_id: 'M2w-real-es-1ca006c2-df81',
    name: 'M2W Realty - Bambora',
    intro: { audio: 'Namaste! Main M2W Realty ki AI assistant bol rahi hoon.' },
    languages: { initial_language_name: 'Hindi', supported_languages: ['Hindi', 'English'] },
    voice: { internal_id: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1', speech_settings: { pace: 1.15 } },
    call_handling: {
      allow_interrupt_during_playback: false,
      call_transfer_config: { type: 'blind', destination: { type: 'phone', phone_number: { value: '+919311906376' } } }
    },
    config: {
      llm_config: {
        agent_config: {
          global_tool_names: ['call_transfer']
        }
      }
    },
    tools: [{ id: 'core:call_transfer', name: 'call_transfer', tool_kind: 'core', enabled: false }],
    prompt_text: { initial_state_name: 'start', states: { start: { prompt_sha: 'sha-1', instructions: 'Old instructions' } } },
    variables: [{ name: 'customer_name' }],
    versions: [
      { app_version: 2, status: 'committed' },
      { app_version: 3, status: 'draft' }
    ],
    tts: { pronunciations: {} }
  };

  await srv.store.updateSettings({
    sarvamMcpAuth: {
      status: 'connected',
      accessToken: 'mock-mcp-token',
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    }
  });

  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === srv.config.sarvamMcpUrl) {
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'mcp-sess-1' }
        });
      }
      if (rpc.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'agents', inputSchema: { properties: { operation: { type: 'string' }, id: { type: 'string' } } } },
              { name: 'configure_agent', inputSchema: { properties: { agent_id: { type: 'string' }, config: { type: 'object' }, dry_run: { type: 'boolean' } } } },
              { name: 'configure_silence_nudges', inputSchema: { properties: { agent_id: { type: 'string' }, nudges: { type: 'array' } } } },
              { name: 'upload_agent_code', inputSchema: { properties: { agent_id: { type: 'string' }, kind: { type: 'string' } } } }
            ]
          }
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (rpc.method === 'tools/call') {
        const { name, arguments: args } = rpc.params;
        mcpToolCalls.push({ name, args });
        if (name === 'agents' && args.operation === 'get') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(remoteAgentState) }] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (name === 'configure_agent') {
          if (!args.dry_run) {
            if (args.config?.intro_message_config?.audio) {
              remoteAgentState.intro.audio = args.config.intro_message_config.audio;
            }
            if (args.config?.text_to_speech_config) {
              remoteAgentState.voice.internal_id = args.config.text_to_speech_config.internal_id || remoteAgentState.voice.internal_id;
              remoteAgentState.voice.speech_settings = args.config.text_to_speech_config.speech_settings || remoteAgentState.voice.speech_settings;
            }
            if (args.config?.interaction_config) {
              if (typeof args.config.interaction_config.allow_interrupt_during_playback === 'boolean') {
                remoteAgentState.call_handling.allow_interrupt_during_playback = args.config.interaction_config.allow_interrupt_during_playback;
              }
              if (args.config.interaction_config.vad_config) {
                remoteAgentState.call_handling.vad_config = args.config.interaction_config.vad_config;
              }
            }
            if (args.prompt_edits?.[0]?.new_text) {
              remoteAgentState.prompt_text.states.start.instructions = args.prompt_edits[0].new_text;
            }
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ id: remoteAgentState.app_id, changed: ['intro_message_config.audio'], not_applied: [] }) }] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (name === 'configure_silence_nudges') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (name === 'upload_agent_code') {
          const parsedTts = JSON.parse(args.content || '{}');
          remoteAgentState.tts = { pronunciations: parsedTts.pronunciations || {} };
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, changed: ['tts'] }) }] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
      }
    }
    return originalFetch(url, init);
  };

  try {
    const agent = await srv.store.getAgent('agent-bambora-sales');
    const draftRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers: srv.headers,
      body: JSON.stringify({
        label: 'v3-natural-voice',
        editedConfig: {
          ttsModel: 'bulbul:v4-flash',
          voice: 'simran_enhi_customer',
          voicePace: 1.03,
          interruptionEnabled: true,
          interruptionSensitivity: 'medium',
          silenceDetectionMs: 850,
          inboundGreeting: agent.inboundGreeting,
          outboundGreeting: agent.outboundGreeting,
          systemPrompt: `${agent.systemPrompt}\n\nWhen a caller asks for a senior executive, immediately invoke call tool:call_transfer .`
        }
      })
    });
    const draftJson = await draftRes.json();

    const bundle = buildSarvamAuthoringBundle({
      agent,
      versionDoc: draftJson.version,
      knowledgeItems: await srv.store.listKnowledge('Bambora Farms'),
      config: srv.config
    });

    const syncRes = await syncAuthoringBundleViaSarvamMcp({
      config: srv.config,
      store: srv.store,
      authoringBundle: bundle
    });

    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.draftVerification.verified, true);
    assert.equal(syncRes.draftVerification.voiceMatched, true);
    assert.equal(syncRes.draftVerification.voicePaceMatched, true);
    assert.equal(syncRes.draftVerification.interruptionMatched, true);
    assert.equal(syncRes.draftVerification.pronunciationsMatched, true);
    assert.equal(syncRes.draftVerification.preserved.callTransferPreservedUntouched, true);
    assert.equal(syncRes.draftVerification.callTransfer.destinationPhone, '+919311906376');
    assert.ok(syncRes.draftVerification.unsupportedSarvamCapabilities.length >= 3);

    const cfgCall = mcpToolCalls.find((c) => c.name === 'configure_agent');
    assert.equal(cfgCall.args.config.interaction_config.vad_config.primary_vad, 'basic-vad');
    assert.equal(cfgCall.args.config.interaction_config.vad_config.speech_frame_config.silence_duration_frames, 9);
    assert.equal(cfgCall.args.config.interaction_config.vad_config.speech_frame_config.analysis_frame_size, 11);
    assert.equal(cfgCall.args.config.interaction_config.call_transfer_config, undefined);

    const nudgeCall = mcpToolCalls.find((c) => c.name === 'configure_silence_nudges');
    assert.ok(nudgeCall);
    assert.equal(nudgeCall.args.nudges.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('Multi-turn text simulation covers Hindi, Hinglish, English, interruption pivot, objections, transfer, and honest AI identity without greeting AI clutter', async () => {
  const srv = await createIsolatedServer();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === 'https://api.sarvam.ai/v1/chat/completions') {
      const payload = JSON.parse(init.body || '{}');
      const userMsg = String(payload.messages?.[payload.messages.length - 1]?.content || '');
      let reply = 'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?';
      if (/kya aap ai/i.test(userMsg)) {
        reply = 'Ji, main M2W Realty ki AI voice assistant hoon, aur aapki help karne ke liye yahin hoon. Aap chahein toh main abhi senior executive se bhi baat karva sakti hoon.';
      } else if (/english/i.test(userMsg)) {
        reply = 'Sure, Bambora Farms is presented by M2W Realty near Udaipur. Are you exploring a weekend farmhouse or an investment plot?';
      } else if (/ruko|wait|price|mehenga/i.test(userMsg)) {
        reply = 'Bilkul ji, main aapka point samajh gayi. Exact plot pricing aur sheet humari senior advisor team verify karke share karti hai — kya main aapke liye callback ya live transfer arrange kar doon?';
      } else if (/human|senior/i.test(userMsg)) {
        reply = 'Zaroor ji, main aapko abhi humare senior real estate executive se connect kar rahi hoon.';
      } else if (/hindi|farmhouse|udaipur/i.test(userMsg)) {
        reply = 'Ji bilkul, Bambora Farms Udaipur ke paas ek peaceful farmhouse option hai. Kya aap family weekend use ke liye dekh rahe hain ya investment ke liye?';
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return originalFetch(url, init);
  };

  try {
    const turns = [
      { msg: 'Mujhe Hindi mein Bambora Farms Udaipur ke baare mein batayein.', check: (r) => /Udaipur/i.test(r) && !/AI assistant/i.test(r) },
      { msg: 'Can you explain this in English please?', check: (r) => /M2W Realty/i.test(r) && /weekend farmhouse/i.test(r) },
      { msg: 'Ruko ruko ek second, price bahut mehenga lag raha hai, exact rate kya hai?', check: (r) => /senior advisor|callback|transfer/i.test(r) && !/₹\s*\d+/i.test(r) },
      { msg: 'Waise sach batao, kya aap AI bol rahi hain ya human?', check: (r) => /AI voice assistant/i.test(r) && !/I am human/i.test(r) },
      { msg: 'Theek hai, mujhe senior human executive se baat karni hai.', check: (r) => /senior.*executive|connect/i.test(r) }
    ];

    let sessionId;
    for (const t of turns) {
      const res = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/test-chat`, {
        method: 'POST',
        headers: srv.headers,
        body: JSON.stringify({ message: t.msg, sessionId, direction: 'inbound' })
      });
      assert.equal(res.status, 200);
      const json = await res.json();
      sessionId = json.sessionId;
      assert.equal(t.check(json.reply), true, `Turn failed on reply: ${json.reply}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

