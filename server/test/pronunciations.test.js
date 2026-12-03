import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import {
  DEFAULT_M2W_PRONUNCIATIONS,
  applyPronunciationsToSpeechText,
  mergePronunciations,
  normalizePronunciationsMap,
  resolveAgentPronunciations
} from '../src/utils/pronunciations.js';

async function createTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-pron-'));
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
    sarvamTtsModel: 'bulbul:v3',
    sarvamTtsSpeaker: 'priya',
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

  return {
    baseUrl,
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

async function setupAdmin(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Pronunciation Admin', email: 'admin@m2w.local', password: 'StrongTestPassword123!' })
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  return json.token;
}

test('Pronunciation normalization, defaults, and longest-key-first speech substitution', () => {
  const defaults = resolveAgentPronunciations(null);
  assert.deepEqual(defaults, {
    Hindi: {
      M2W: 'एम टू डब्ल्यू',
      'M2W Realty': 'एम टू डब्ल्यू रियल्टी',
      Bambora: 'बम्बोरा'
    },
    English: {
      M2W: 'M two W',
      'M2W Realty': 'M two W Realty'
    }
  });

  const { Bambora, ...seededHindiBeforeUpgrade } = defaults.Hindi;
  assert.deepEqual(
    resolveAgentPronunciations({ Hindi: seededHindiBeforeUpgrade, English: defaults.English }),
    defaults
  );

  // Explicit empty dictionary must not be overwritten with defaults
  assert.deepEqual(resolveAgentPronunciations({}), {});

  // Alias normalization & wrapper unwrapping
  const normalized = normalizePronunciationsMap({
    pronunciations: {
      'hi-IN': { ' Bambora ': ' बम्बोरा ', Empty: '   ' },
      'en-IN': { M2W: 'M two W' }
    }
  });
  assert.deepEqual(normalized, {
    Hindi: { Bambora: 'बम्बोरा' },
    English: { M2W: 'M two W' }
  });

  // Longest-key-first prevents "M2W" from partially clobbering "M2W Realty" or touching "XM2W2"
  const hiText = 'नमस्ते! M2W Realty और M2W की तरफ़ से Bambora Farms में आपका स्वागत है (XM2W2 untouched)।';
  const hiSpoken = applyPronunciationsToSpeechText(hiText, {
    languageCode: 'hi-IN',
    pronunciations: DEFAULT_M2W_PRONUNCIATIONS
  });
  assert.equal(
    hiSpoken,
    'नमस्ते! एम टू डब्ल्यू रियल्टी और एम टू डब्ल्यू की तरफ़ से बम्बोरा Farms में आपका स्वागत है (XM2W2 untouched)।'
  );

  // Single-pass ensures replacement tokens aren't double-substituted
  const enSpoken = applyPronunciationsToSpeechText('Welcome to M2W Realty from M2W.', {
    languageCode: 'en-IN',
    pronunciations: DEFAULT_M2W_PRONUNCIATIONS
  });
  assert.equal(enSpoken, 'Welcome to M two W Realty from M two W.');

  // Merge preserves unrelated remote languages & remote-only terms
  const merged = mergePronunciations(
    { Tamil: { Chennai: 'சென்னை' }, Hindi: { RemoteOnly: 'रिमोट' } },
    DEFAULT_M2W_PRONUNCIATIONS
  );
  assert.equal(merged.Tamil.Chennai, 'சென்னை');
  assert.equal(merged.Hindi.RemoteOnly, 'रिमोट');
  assert.equal(merged.Hindi['M2W Realty'], 'एम टू डब्ल्यू रियल्टी');
});

test('Agent pronunciation API persists locally, applies to REST TTS preview, and syncs merged tts.json via Sarvam MCP without committing', async () => {
  const srv = await createTestServer();
  const originalFetch = global.fetch;

  const remoteAgent = {
    id: 'M2w-real-es-1ca006c2-df81',
    name: 'Bambora Farms Sales Agent',
    intro: { audio: 'Namaste! Main M2W Realty ki AI assistant bol rahi hoon.' },
    languages: { initial_language_name: 'Hindi', supported_languages: ['Hindi', 'English'] },
    voice: { speaker: 'Priya', speech_settings: { pace: 1.0 } },
    prompt_text: { initial_state_name: 'start', states: { start: { instructions: 'Sarvam prompt', prompt_sha: 'sha-1' } } },
    versions: [{ app_version: 2, status: 'committed' }],
    knowledge_bases: [{ kb_id: 'kb-remote-1' }],
    tools: [{ name: 'call_transfer' }],
    variables: { customer_name: 'string' },
    tts: {
      pronunciations: {
        Tamil: { Udaipur: 'உதய்பூர்' },
        Hindi: { RemoteOnly: 'रिमोट' }
      }
    }
  };

  let lastTtsBody = null;
  let draftGetInclude = null;
  let lastUploadArgs = null;
  let commitCalled = false;

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith(srv.baseUrl)) {
      return originalFetch(url, init);
    }
    if (u === 'https://api.sarvam.ai/text-to-speech') {
      lastTtsBody = JSON.parse(init.body || '{}');
      return new Response(
        JSON.stringify({ request_id: 'req-tts-1', audios: [Buffer.from('fake-mp3').toString('base64')] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (u === 'https://mcp.sarvam.ai/voice-agents') {
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-pron-1' }
        });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'agents', inputSchema: { properties: { operation: { enum: ['list', 'get', 'list_voices', 'commit'] }, id: {}, params: {} } } },
                { name: 'upload_agent_code', inputSchema: { properties: { agent_id: {}, kind: { enum: ['tts'] }, content: {}, file_name: {} } } }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (rpc.method === 'tools/call') {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        if (name === 'agents' && args.operation === 'get') {
          if (!args.params?.app_version) {
            draftGetInclude = args.params?.include || [];
          }
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(remoteAgent) }] } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (name === 'agents' && args.operation === 'commit') {
          commitCalled = true;
        }
        if (name === 'upload_agent_code' && args.kind === 'tts') {
          lastUploadArgs = args;
          const parsed = JSON.parse(args.content || '{}');
          remoteAgent.tts.pronunciations = parsed.pronunciations || {};
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ id: remoteAgent.id, changed: ['tts'], validation: [] }) }]
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const token = await setupAdmin(srv.baseUrl);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // 1. Seeded M2W defaults returned initially
    const getRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/pronunciations`, { headers });
    const getJson = await getRes.json();
    assert.equal(getRes.status, 200);
    assert.equal(getJson.pronunciations.Hindi['M2W Realty'], 'एम टू डब्ल्यू रियल्टी');
    assert.equal(getJson.pronunciations.English.M2W, 'M two W');

    // 2. Save custom addition locally + update editable draft if present
    await srv.store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'sarvam_oauth_pkce',
        mcpUrl: 'https://mcp.sarvam.ai/voice-agents',
        accessToken: 'test-mcp-oauth-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      }
    });

    const putRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/pronunciations`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        pronunciations: {
          Hindi: {
            ...DEFAULT_M2W_PRONUNCIATIONS.Hindi,
            Bambora: 'बम्बोरा'
          },
          English: {
            ...DEFAULT_M2W_PRONUNCIATIONS.English
          }
        }
      })
    });
    const putJson = await putRes.json();
    assert.equal(putRes.status, 200);
    assert.equal(putJson.pronunciations.Hindi.Bambora, 'बम्बोरा');

    // 3. REST TTS preview applies agent's active pronunciations automatically before calling Bulbul
    const ttsRes = await fetch(`${srv.baseUrl}/api/calls/tts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        text: 'Namaste! Main M2W Realty ke Bambora Farms se bol rahi hoon.',
        languageCode: 'hi-IN',
        speaker: 'priya',
        model: 'bulbul:v3',
        agentId: 'agent-bambora-sales'
      })
    });
    const ttsJson = await ttsRes.json();
    assert.equal(ttsRes.status, 200);
    assert.equal(
      lastTtsBody.text,
      'Namaste! Main एम टू डब्ल्यू रियल्टी ke बम्बोरा Farms se bol rahi hoon.'
    );
    assert.equal(ttsJson.spokenText, lastTtsBody.text);

    // 4. Sync to Sarvam Draft reads include:['tts'], merges without losing remote Tamil/Hindi terms, uploads kind='tts', & verifies
    const syncRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/pronunciations/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    const syncJson = await syncRes.json();
    assert.equal(syncRes.status, 200);
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.synced, true);
    assert.equal(syncJson.verified, true);
    assert.ok(draftGetInclude.includes('tts'));
    assert.equal(lastUploadArgs.agent_id, 'M2w-real-es-1ca006c2-df81');
    assert.equal(lastUploadArgs.kind, 'tts');
    assert.equal(syncJson.mergedPronunciations.Tamil.Udaipur, 'உதய்பூர்');
    assert.equal(syncJson.mergedPronunciations.Hindi.RemoteOnly, 'रिमोट');
    assert.equal(syncJson.mergedPronunciations.Hindi.Bambora, 'बम्बोरा');
    assert.equal(syncJson.mergedPronunciations.Hindi['M2W Realty'], 'एम टू डब्ल्यू रियल्टी');
    assert.equal(commitCalled, false);

    // 5. Verify GET ?includeRemote=1 & compare-sarvam recognize the pronunciation dictionary state
    const remoteGetRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/pronunciations?includeRemote=1`, { headers });
    const remoteGetJson = await remoteGetRes.json();
    assert.equal(remoteGetRes.status, 200);
    assert.equal(remoteGetJson.remote.connected, true);
    assert.equal(remoteGetJson.remote.pronunciations.Hindi['M2W Realty'], 'एम टू डब्ल्यू रियल्टी');
    assert.equal(remoteGetJson.remote.inSyncWithLocal, false); // Remote preserves Tamil + Hindi.RemoteOnly cleanly

    const compareRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/ver-bambora-v2/compare-sarvam`, { headers });
    const compareJson = await compareRes.json();
    assert.equal(compareRes.status, 200);
    const pronDiffRow = compareJson.diffs.find((d) => d.key === 'pronunciations');
    assert.ok(pronDiffRow);
    assert.equal(pronDiffRow.status, 'changed');
  } finally {
    global.fetch = originalFetch;
    await srv.close();
  }
});
