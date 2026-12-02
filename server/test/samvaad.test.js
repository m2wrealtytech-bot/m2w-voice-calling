import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { Models } from '../src/db/models.js';
import { migrateStateToModels } from '../src/db/migrateLocalToMongo.js';
import { getTelephonyStatus } from '../src/services/telephony.js';
import { normalizePhoneNumber } from '../src/utils/phone.js';
import { computeCanonicalScriptChecksum } from '../src/utils/scriptChecksum.js';
import {
  buildPublishedCrmScriptRuntimeContext,
  getCrmPublishedScriptContext,
  resolveEffectiveCrmScriptRevision
} from '../src/services/samvaad.js';

async function createSamvaadTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-samvaad-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const recordingsDir = path.join(tmpDir, 'recordings');

  const config = {
    nodeEnv: 'test',
    isProd: false,
    host: '127.0.0.1',
    port: 0,
    clientOrigin: 'http://localhost:5173',
    sarvamApiKey: '',
    sarvamChatModel: 'sarvam-105b-conversations',
    sarvamAnalysisModel: 'sarvam-105b-conversations',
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
    n8nWebhookSecret: 'test-n8n-secret',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    samvaadWebhookSecret: 'test-samvaad-secret-token-32chars!!',
    crmLookupToken: 'test-crm-lookup-token-32chars!!',
    sarvamOrgId: 'org-test',
    sarvamWorkspaceId: 'ws-test',
    samvaadApiKey: 'test-analytics-key',
    sarvamAnalyticsApiKey: 'test-analytics-key',
    samvaadApiKeyVar: 'SAMVAAD_API_KEY',
    samvaadReplayWindowSeconds: 300,
    recordingsDir,
    skipSampleSeed: true,
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    sarvamAgentPhoneNumber: '+917971414478',
    sarvamAppVersion: null,
    sarvamConnectionId: '',
    publicWebhookBaseUrl: '',
    callingHoursStart: '09:30',
    callingHoursEnd: '19:00',
    callingHoursTimezone: 'Asia/Kolkata',
    dataRetentionDays: 90,
    recordingConsentRequired: true,
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true, skipSampleSeed: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    config,
    store,
    tmpDir,
    dataFilePath,
    recordingsDir,
    close: async ({ cleanup = true } = {}) => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      if (cleanup) {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  };
}

async function setupAdminJwt(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Sumit Admin', email: 'admin@m2w.test', password: 'StrongTestPassword123!' })
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  return json.token;
}

function buildRealisticSamvaadPayload(overrides = {}) {
  return {
    app_id: 'M2w-real-es-1ca006c2-df81',
    app_version: 2,
    deployment_id: 'M2W-Realty--9492d89e-2e05',
    interaction_id: '20261113/int-8448d531-001',
    user_phone_number: '9876543210',
    agent_phone_number: '+917971414478',
    duration: 184,
    start_datetime: '2026-11-13T09:00:00Z',
    end_datetime: '2026-11-13T09:03:04Z',
    interaction_transcript: [
      {
        role: 'agent',
        en_text: 'Namaste! I am M2W Realty AI assistant speaking about Bambora Farms.',
        indic_text: 'Namaste! Main M2W Realty ki AI assistant bol rahi hoon.'
      },
      {
        role: 'user',
        en_text: 'Hi, I am Rajeev Singh from Udaipur. My budget is around 85 lakhs for a weekend farmhouse plot.',
        indic_text: 'Hi, main Rajeev Singh bol raha hoon Udaipur se. Budget 85 lakh hai weekend farmhouse plot ke liye.'
      },
      {
        role: 'user',
        en_text: 'Please arrange a site visit this Sunday morning and share RERA approval details. Yes, send on WhatsApp.',
        indic_text: 'Sunday subah site visit dekhna chahta hoon, RERA approval aur road access bhi verify karna hai. Haan WhatsApp kar dijiye.'
      }
    ],
    final_agent_variables: {
      customer_name: 'Rajeev Singh',
      preferred_location: 'Near Udaipur',
      budget: '₹85 lakh',
      preferred_property: 'Weekend Farmhouse Plot',
      interest_level: 'HOT',
      site_visit_requested: true,
      preferred_visit_time: 'Sunday 10:30 AM IST',
      callback_requested: true,
      preferred_callback_time: 'Tomorrow 5:00 PM IST',
      whatsapp_consent: true,
      objections: ['Asked about RERA approval and road access']
    },
    output_agent_variables: {
      summary: 'Rajeev Singh from Udaipur looking for a weekend farmhouse plot with ₹85L budget; requested unconfirmed Sunday site visit.'
    },
    metadata: { direction: 'inbound', provider: 'vobiz' },
    ...overrides
  };
}

test('CRM on_start context preserves saved script sections and rejects a checksum mismatch', () => {
  const editedConfig = {
    inboundGreeting: 'Saved inbound greeting.',
    outboundGreeting: 'Saved outbound greeting.',
    systemPrompt: 'Saved Bambora Farms script and conversation instructions.',
    conversationRules: ['Ask the saved qualification questions.'],
    objectives: ['Qualify the customer using the saved CRM questions.'],
    salesPitch: 'Saved Bambora Farms sales script.',
    discoveryQuestions: ['What is the saved budget question?'],
    faqs: [{ question: 'Saved FAQ question?', answer: 'Saved FAQ answer.' }],
    objectionHandling: ['Saved objection response.'],
    handoffConditions: ['Saved site visit and follow-up instructions.'],
    siteVisitInstructions: 'Saved site visit instructions.',
    followUpInstructions: 'Saved follow-up instructions.',
    forwardingInstructions: 'Saved forwarding instructions.',
    closing: 'Saved call closing.',
    knowledgeNotes: 'Saved CRM project notes.'
  };
  const published = {
    versionId: 'crm-script-v10',
    versionNumber: 10,
    revision: 4,
    contentChecksum: computeCanonicalScriptChecksum(editedConfig, []),
    editedConfig,
    approvedPropertyFacts: []
  };
  const context = buildPublishedCrmScriptRuntimeContext({ published });
  for (const phrase of [
    editedConfig.inboundGreeting,
    editedConfig.outboundGreeting,
    editedConfig.conversationRules[0],
    editedConfig.objectives[0],
    editedConfig.salesPitch,
    editedConfig.discoveryQuestions[0],
    'Q: Saved FAQ question?\nA: Saved FAQ answer.',
    editedConfig.objectionHandling[0],
    editedConfig.handoffConditions[0],
    editedConfig.siteVisitInstructions,
    editedConfig.followUpInstructions,
    editedConfig.forwardingInstructions,
    editedConfig.closing,
    editedConfig.knowledgeNotes
  ]) assert.ok(context.crm_script_context.includes(phrase));
  assert.equal(context.crm_script_available, true);
  assert.equal(context.crm_script_sync_status, 'crm_revision_loaded');
  assert.equal(context.crm_script_version_id, 'crm-script-v10');
  assert.equal(context.crm_script_revision, 4);

  assert.throws(
    () => buildPublishedCrmScriptRuntimeContext({
      published: { ...published, editedConfig: { ...editedConfig, salesPitch: 'changed after publish' } }
    }),
    (err) => err.code === 'CRM_SCRIPT_CHECKSUM_MISMATCH'
  );
});

test('effective CRM revision is recognized only when Sarvam returns the approved on_start variables', () => {
  const returned = {
    crm_script_available: true,
    crm_script_sync_status: 'crm_revision_loaded',
    crm_script_version_id: 'crm-script-v12',
    crm_script_version_number: 12,
    crm_script_revision: 7,
    crm_script_content_checksum: 'abc123def4567890'
  };
  assert.deepEqual(resolveEffectiveCrmScriptRevision({ final_agent_variables: returned }), {
    verified: true,
    status: 'effective_revision_recorded',
    versionId: 'crm-script-v12',
    versionNumber: 12,
    revision: 7,
    checksum: 'abc123def4567890',
    syncStatus: 'crm_revision_loaded'
  });
  assert.equal(resolveEffectiveCrmScriptRevision({
    final_agent_variables: { ...returned, crm_script_sync_status: 'unavailable' }
  }).verified, false);
});

test('on_start selects a pending newly published CRM revision and never falls back on checksum failure', async () => {
  const editedConfig = {
    inboundGreeting: 'Saved current inbound greeting.',
    outboundGreeting: 'Saved current outbound greeting.',
    systemPrompt: 'Current published CRM Bambora Farms script content.'
  };
  const current = {
    versionId: 'crm-script-current',
    versionNumber: 11,
    revision: 2,
    lifecycleStatus: 'live',
    lastPublishResult: {
      status: 'crm_revision_verification_pending',
      verified: false,
      crmRuntimeConfigured: true
    },
    editedConfig,
    approvedPropertyFacts: [],
    contentChecksum: computeCanonicalScriptChecksum(editedConfig, [])
  };
  const prior = {
    ...current,
    versionId: 'crm-script-obsolete',
    versionNumber: 10,
    revision: 9,
    lastPublishResult: { status: 'live_crm_runtime_configured', verified: true, crmRuntimeConfigured: true }
  };
  const store = {
    listScriptVersions: async () => [prior, current],
    listKnowledge: async () => []
  };
  const loaded = await getCrmPublishedScriptContext({ store });
  assert.equal(loaded.crm_script_version_id, current.versionId);

  const corruptStore = {
    ...store,
    listScriptVersions: async () => [prior, { ...current, contentChecksum: 'corrupt-checksum' }]
  };
  await assert.rejects(
    () => getCrmPublishedScriptContext({ store: corruptStore }),
    (err) => err.code === 'CRM_SCRIPT_CHECKSUM_MISMATCH'
  );
});

test('normalizePhoneNumber normalizes Indian mobile and E.164 formats cleanly', () => {
  assert.equal(normalizePhoneNumber('+91 98765-43210'), '+919876543210');
  assert.equal(normalizePhoneNumber('09876543210'), '+919876543210');
  assert.equal(normalizePhoneNumber('9876543210'), '+919876543210');
  assert.equal(normalizePhoneNumber('919876543210'), '+919876543210');
  assert.equal(normalizePhoneNumber('+1 415 555 0100'), '+14155550100');
  assert.equal(normalizePhoneNumber(''), '');
});

test('Samvaad webhook enforces server secret, timestamp/nonce replay, deployment ID, and Zod schema', async () => {
  const srv = await createSamvaadTestServer();
  try {
    const payload = buildRealisticSamvaadPayload();

    // 1. Missing auth header -> 401 (body app_id/deployment_id cannot authenticate)
    const noAuth = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(noAuth.status, 401);

    // 2. Stale replay timestamp -> 401
    const staleTs = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Samvaad-Secret': srv.config.samvaadWebhookSecret,
        'X-Samvaad-Timestamp': String(Math.floor((Date.now() - 900_000) / 1000))
      },
      body: JSON.stringify(payload)
    });
    assert.equal(staleTs.status, 401);

    // 3. Mismatched deployment_id -> 403
    const badDep = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.config.samvaadWebhookSecret}`
      },
      body: JSON.stringify({ ...payload, deployment_id: 'wrong-deployment-id' })
    });
    assert.equal(badDep.status, 403);

    // 4. Malformed payload (missing interaction_id) -> 400
    const badBody = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Samvaad-Secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify({ app_id: payload.app_id, deployment_id: payload.deployment_id })
    });
    assert.equal(badBody.status, 400);

    // 5. Valid HMAC signature + nonce succeeds, second call with same nonce rejected (409)
    const raw = JSON.stringify(payload);
    const sig = `sha256=${crypto.createHmac('sha256', srv.config.samvaadWebhookSecret).update(raw).digest('hex')}`;
    const nonceHeaders = {
      'Content-Type': 'application/json',
      'X-Samvaad-Signature': sig,
      'X-Samvaad-Timestamp': new Date().toISOString(),
      'X-Samvaad-Nonce': 'nonce-unique-1'
    };
    const first = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, { method: 'POST', headers: nonceHeaders, body: raw });
    assert.equal(first.status, 200);
    const replay = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, { method: 'POST', headers: nonceHeaders, body: raw });
    assert.equal(replay.status, 409);
  } finally {
    await srv.close();
  }
});

test('Samvaad webhook syncs Customer, Lead, Call, Transcript, Memory, unconfirmed Appointment, tolerates offline n8n, deduplicates interaction_id, persists restart, and serves on_start lookup', async () => {
  // Dead localhost port simulates offline n8n without hanging external DNS
  const deadN8nUrl = 'http://127.0.0.1:59999/webhook/offline';
  let srv = await createSamvaadTestServer({ n8nFollowupWebhookUrl: deadN8nUrl });
  const persistedDir = srv.tmpDir;
  const persistedDbFile = srv.dataFilePath;

  try {
    const publishedEditedConfig = {
      name: 'Geetakshi',
      inboundGreeting: 'Hello , M2W Realty mein swagat hai.',
      outboundGreeting: 'Hello {{user_name}}, Geetakshi bol rahi hoon.',
      systemPrompt: 'Bambora Farms script. A countryside farmhouse destination in the Tijara–Kishangarh Bas region, where the project-reported private hill setting and natural lake views form the signature story.'
    };
    await srv.store.createScriptVersion({
      versionId: 'ver-crm-published-44',
      agentId: 'agent-bambora-sales',
      versionNumber: 44,
      revision: 3,
      label: 'v44',
      sarvamAppId: 'legacy-sarvam-app',
      sarvamAppVersion: 41,
      sarvamDeploymentId: 'legacy-deployment',
      lifecycleStatus: 'live',
      lastPublishResult: { status: 'live_crm_runtime_configured', verified: true, crmRuntimeConfigured: true },
      editedConfig: publishedEditedConfig,
      approvedPropertyFacts: [],
      contentChecksum: computeCanonicalScriptChecksum(publishedEditedConfig, [])
    });

    const token = await setupAdminJwt(srv.baseUrl);
    const agentsBefore = await srv.store.listAgents();
    const kbBefore = await srv.store.listKnowledge();

    const payload = buildRealisticSamvaadPayload();
    const ingestRes = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Samvaad-Secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify(payload)
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.ok, true);
    assert.equal(ingestJson.duplicate, false);
    assert.equal(ingestJson.interactionId, payload.interaction_id);
    assert.equal(ingestJson.n8nStatus, 'retry_pending');
    assert.equal(ingestJson.recordingStatus, 'blocked_no_consent');
    // Duplicate interaction_id delivery (without nonce) is ignored idempotently
    const dupRes = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Samvaad-Secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify(payload)
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.duplicate, true);
    assert.equal(dupJson.callId, ingestJson.callId);

    // Check CRM entities via API
    const custRes = await fetch(`${srv.baseUrl}/api/customers/${ingestJson.customerId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const custData = await custRes.json();
    assert.equal(custRes.status, 200);
    assert.equal(custData.customer.normalizedPhone, '+919876543210');
    assert.equal(custData.customer.totalCalls, 1); // Did NOT double count duplicate!
    assert.equal(custData.memory.budget, '₹85 lakh');
    assert.equal(custData.memory.propertyPreference, 'Weekend Farmhouse Plot');
    assert.ok(custData.memory.objections.some((o) => o.includes('RERA approval')));
    assert.equal(custData.appointments.length, 1);
    assert.equal(custData.appointments[0].siteVisitConfirmed, false);
    assert.equal(custData.appointments[0].status, 'pending_verification');

    // Check Call Details endpoint returns Transcript, Recording status, Customer, and n8n retry event
    const callRes = await fetch(`${srv.baseUrl}/api/calls/${ingestJson.callId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const callData = await callRes.json();
    assert.equal(callRes.status, 200);
    assert.equal(callData.call.channel, 'samvaad_inbound');
    assert.equal(callData.call.n8nExecutionStatus, 'retry_pending');
    assert.equal(callData.transcript.turns.length, 3);
    assert.equal(callData.recording.status, 'blocked_no_consent');
    assert.ok(callData.events.some((e) => e.eventType === 'n8n_dispatch' && e.status === 'retry_pending'));

    // Ensure agent prompt & KB facts were NOT mutated automatically
    const agentsAfter = await srv.store.listAgents();
    const kbAfter = await srv.store.listKnowledge();
    assert.equal(agentsAfter[0].systemPrompt, agentsBefore[0].systemPrompt);
    assert.deepEqual(kbAfter.map((k) => k.claim), kbBefore.map((k) => k.claim));

    // Close server WITHOUT deleting tmpDir, boot new server reading same persisted DB -> verify persistence across restart & on_start lookup
    await srv.close({ cleanup: false });
    srv = await createSamvaadTestServer({ skipSampleSeed: true });
    // Swap store via restarted instance pointing directly to persistedDbFile
    await srv.close();

    const restartedStore = await createDataStore(srv.config, { dataFilePath: persistedDbFile, forceLocalStore: true, skipSampleSeed: true });
    const restartedQueue = await createCampaignQueueManager(srv.config, restartedStore);
    const restartedApp = createApp({ config: srv.config, store: restartedStore, queueManager: restartedQueue });
    await new Promise((r) => restartedApp.httpServer.listen(0, '127.0.0.1', r));
    const restartedUrl = `http://127.0.0.1:${restartedApp.httpServer.address().port}`;

    try {
      // Unauthenticated on_start -> 401
      const noToken = await fetch(`${restartedUrl}/api/crm/on-start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ caller_phone: '09876543210' })
      });
      assert.equal(noToken.status, 401);

      // Authenticated on_start lookup using 0-prefixed format matches +919876543210
      const lookupRes = await fetch(`${restartedUrl}/api/crm/on-start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CRM-Lookup-Token': srv.config.crmLookupToken
        },
        body: JSON.stringify({ caller_phone: '09876543210' })
      });
      assert.equal(lookupRes.status, 200);
      const profile = await lookupRes.json();
      assert.equal(profile.found, true);
      assert.equal(profile.customer_name, 'Rajeev Singh');
      assert.equal(profile.budget, '₹85 lakh');
      assert.equal(profile.property_preference, 'Weekend Farmhouse Plot');
      assert.equal(profile.interaction_count, 1);
      assert.equal(profile.site_visit_confirmed, false);
      assert.ok(profile.previous_objections.length >= 1);
      assert.ok(profile.prompt_context.includes('Rajeev Singh'));
      assert.equal(profile.crm_script_available, true);
      assert.equal(profile.crm_script_version_number, 44);
      assert.equal(profile.crm_script_revision, 3);
      assert.equal(profile.crm_script_sync_status, 'crm_revision_loaded');
      assert.equal(profile.crm_script_inbound_greeting, publishedEditedConfig.inboundGreeting);
      assert.equal(profile.crm_script_outbound_greeting, publishedEditedConfig.outboundGreeting);
      assert.ok(profile.crm_script_context.includes('Bambora Farms script.'));
      assert.ok(profile.crm_script_context.includes('Geetakshi bol rahi hoon.'));
      assert.ok(profile.crm_script_context.includes('Tijara–Kishangarh Bas'));
      assert.ok(!profile.crm_script_context.includes('Riya'));
      assert.ok(!profile.crm_script_context.includes('Draft-only text'));

      // Unknown caller returns found=false cleanly
      const unknownRes = await fetch(`${restartedUrl}/api/crm/on-start?caller_phone=%2B919111122222`, {
        headers: { Authorization: `Bearer ${srv.config.crmLookupToken}` }
      });
      const unknownJson = await unknownRes.json();
      assert.equal(unknownRes.status, 200);
      assert.equal(unknownJson.found, false);
    } finally {
      await new Promise((r) => restartedApp.httpServer.close(r));
      await restartedQueue.close();
      await restartedStore.close();
    }
  } finally {
    await fs.rm(persistedDir, { recursive: true, force: true });
  }
});

test('Samvaad Analytics sync stores consented WAV recording safely, serves authenticated audio, and retries pending n8n events', async () => {
  // Spin up local mock n8n receiver to verify retry delivery
  const n8nReceived = [];
  const mockN8n = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      n8nReceived.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => mockN8n.listen(0, '127.0.0.1', r));
  const n8nUrl = `http://127.0.0.1:${mockN8n.address().port}/webhook/followup`;

  const srv = await createSamvaadTestServer({ n8nFollowupWebhookUrl: n8nUrl });
  const originalFetch = globalThis.fetch;

  try {
    const token = await setupAdminJwt(srv.baseUrl);
    const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii');
    const seenAnalyticsRequests = [];

    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith('https://apps.sarvam.ai/api/analytics/v1/')) {
        seenAnalyticsRequests.push({ target, headers: init?.headers });
        if (target.includes('/interactions')) {
          return new Response(JSON.stringify({
            interactions: [
              {
                interaction_id: '20261113/hist-rec-001',
                app_id: srv.config.samvaadExpectedAppId,
                deployment_id: srv.config.samvaadExpectedDeploymentId,
                user_phone_number: '+919988776655',
                duration: 95,
                recording_consent: true,
                interaction_transcript: [
                  { role: 'agent', en_text: 'Namaste from M2W Realty.' },
                  { role: 'user', en_text: 'Yes, recording is okay. Looking for 1 Cr farmhouse near Udaipur.' }
                ]
              }
            ]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (target.includes('/recordings/20261113%2Fhist-rec-001')) {
          return new Response(wavBytes, { status: 200, headers: { 'Content-Type': 'audio/wav' } });
        }
        return new Response('Not found', { status: 404 });
      }
      return originalFetch(url, init);
    };

    const syncRes = await originalFetch(`${srv.baseUrl}/api/integrations/samvaad/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ include_transcript: true, include_recordings: true })
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.imported, 1);
    assert.equal(seenAnalyticsRequests[0].headers['X-API-Key'], srv.config.sarvamAnalyticsApiKey);

    const recsRes = await originalFetch(`${srv.baseUrl}/api/recordings`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const recsJson = await recsRes.json();
    assert.equal(recsJson.recordings.length, 1);
    assert.equal(recsJson.recordings[0].status, 'stored');
    assert.equal(recsJson.recordings[0].consentGranted, true);

    // Playback requires auth JWT -> 401 unauthenticated, 200 + bytes with JWT
    const playbackPath = recsJson.recordings[0].playbackUrl;
    const unauthAudio = await originalFetch(`${srv.baseUrl}${playbackPath}`);
    assert.equal(unauthAudio.status, 401);

    const authAudio = await originalFetch(`${srv.baseUrl}${playbackPath}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(authAudio.status, 200);
    assert.ok(authAudio.headers.get('content-type').includes('audio/wav'));
    const downloadedBuf = Buffer.from(await authAudio.arrayBuffer());
    assert.deepEqual(downloadedBuf, wavBytes);

    // Simulate a retry_pending event and retry against mock n8n
    await srv.store.createCallEvent({
      callId: recsJson.recordings[0].callId,
      interactionId: '20261113/hist-rec-001',
      customerId: recsJson.recordings[0].customerId,
      eventType: 'n8n_dispatch',
      source: 'n8n',
      status: 'retry_pending',
      metadata: { targetUrl: n8nUrl, envelope: { interaction_id: '20261113/hist-rec-001', summary: 'Retry test' } }
    });

    const retryRes = await originalFetch(`${srv.baseUrl}/api/integrations/retry-events`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
    const retryJson = await retryRes.json();
    assert.equal(retryRes.status, 200);
    assert.equal(retryJson.retried, 1);
    assert.equal(n8nReceived.length, 1);
    assert.ok(n8nReceived[0].headers['x-m2w-signature'].startsWith('sha256='));
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
    await new Promise((r) => mockN8n.close(r));
  }
});

test('Mongoose schemas validate all required collections & migrateStateToModels imports idempotently', async () => {
  // Confirm Mongoose models validate required fields properly
  assert.ok(Models.Customer && Models.Lead && Models.CallRecord && Models.Transcript && Models.Recording && Models.Appointment && Models.AgentMemory && Models.CallEvent);
  const custDoc = new Models.Customer({ customerId: 'cust-1', normalizedPhone: '+919876543210', name: 'Test Customer' });
  await custDoc.validate();
  const badCall = new Models.CallRecord({});
  await assert.rejects(() => badCall.validate()); // missing callId & startedAt fails cleanly

  // Check unique interactionId index definition on CallRecord
  const indexes = Models.CallRecord.schema.indexes();
  assert.ok(indexes.some(([fields, opts]) => fields.interactionId === 1 && opts.unique && opts.sparse));

  // In-memory mock Mongoose collections to test migrateStateToModels idempotency
  const buckets = new Map();
  const makeMockModel = (key) => {
    buckets.set(key, []);
    return {
      findOne: (q) => ({
        lean: async () => {
          const rows = buckets.get(key);
          const match = (d, cond) => {
            if (cond.$or) return cond.$or.some((sub) => match(d, sub));
            return Object.entries(cond).every(([k, v]) => v !== undefined && d[k] === v);
          };
          return rows.find((r) => match(r, q)) || null;
        }
      }),
      create: async (doc) => {
        buckets.get(key).push(doc);
        return doc;
      }
    };
  };

  const mockModels = {
    User: makeMockModel('users'),
    Agent: makeMockModel('agents'),
    KnowledgeItem: makeMockModel('knowledge'),
    Customer: makeMockModel('customers'),
    Lead: makeMockModel('leads'),
    CallRecord: makeMockModel('calls'),
    Transcript: makeMockModel('transcripts'),
    Recording: makeMockModel('recordings'),
    Appointment: makeMockModel('appointments'),
    AgentMemory: makeMockModel('agentMemories'),
    CallEvent: makeMockModel('callEvents'),
    Campaign: makeMockModel('campaigns'),
    CampaignQueueItem: makeMockModel('campaignQueue'),
    PlatformSettings: makeMockModel('settings'),
    ActivityLog: makeMockModel('activities')
  };

  const sampleLocalState = {
    users: [{ userId: 'usr-ff4cf706', email: 'thakursumit498@gmail.com', name: 'Sumit Thakur', role: 'admin', passwordHash: 'bcrypt' }],
    leads: [
      { leadId: 'lead-sample-1', name: 'Sample', phone: '+919800000001', isSample: true },
      { leadId: 'lead-live-1', name: 'Live Lead', phone: '9876543210', isSample: false }
    ],
    calls: [
      { callId: 'call-1', interactionId: '20261113/id-1', startedAt: '2026-11-13T10:00:00Z', isSample: false }
    ]
  };

  const pass1 = await migrateStateToModels({ state: sampleLocalState, models: mockModels, includeSample: false });
  assert.equal(pass1.users.inserted, 1);
  assert.equal(pass1.leads.totalCandidate, 1); // excluded sample!
  assert.equal(pass1.leads.inserted, 1);
  assert.equal(pass1.calls.inserted, 1);
  assert.equal(buckets.get('leads')[0].normalizedPhone, '+919876543210');

  // Running migration a second time creates zero duplicates
  const pass2 = await migrateStateToModels({ state: sampleLocalState, models: mockModels, includeSample: false });
  assert.equal(pass2.users.inserted, 0);
  assert.equal(pass2.users.skippedExisting, 1);
  assert.equal(pass2.leads.inserted, 0);
  assert.equal(pass2.calls.inserted, 0);
});

test('Sarvam Voice Agents can verify while Instant Outbound fails closed without CRM on_start verification', async () => {
  // Compute a dynamic 1-minute calling window guaranteed NOT to include current UTC time
  const pastMinute = new Date(Date.now() - 120 * 60_000);
  const pad2 = (n) => String(n).padStart(2, '0');
  const blockedStart = `${pad2(pastMinute.getUTCHours())}:${pad2(pastMinute.getUTCMinutes())}`;
  const blockedEndMinute = new Date(pastMinute.getTime() + 60_000);
  const blockedEnd = `${pad2(blockedEndMinute.getUTCHours())}:${pad2(blockedEndMinute.getUTCMinutes())}`;

  const recordedOutboundRequests = [];
  const originalFetch = global.fetch;
  let deploymentDirection = 'inbound_outbound';
  let connectionPhoneNumber = '+917971414478';

  const srv = await createSamvaadTestServer({
    callingHoursStart: '00:00',
    callingHoursEnd: '23:59',
    callingHoursTimezone: 'UTC'
  });

  try {
    const token = await setupAdminJwt(srv.baseUrl);
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    };

    // 1. Before live verification, Integrations status MUST NOT falsely report Voice Agents/Outbound Ready
    const preStatusRes = await originalFetch(`${srv.baseUrl}/api/integrations/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(preStatusRes.status, 200);
    const preStatus = await preStatusRes.json();
    assert.equal(preStatus.statusSummary.sarvamVoiceAgentsApi, 'Not Connected');
    assert.equal(preStatus.statusSummary.sarvamNumber, '+917971414478');
    assert.equal(preStatus.statusSummary.inboundDeployment, 'Inactive');
    assert.equal(preStatus.statusSummary.outboundCalling, 'Not Ready');

    // Mock external apps.sarvam.ai endpoints cleanly while passing local server HTTP calls through
    global.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith('http://127.0.0.1:')) {
        return originalFetch(url, init);
      }

      assert.equal(init.headers?.['X-API-Key'], 'test-analytics-key');

      if (target === 'https://apps.sarvam.ai/api/app-authoring/v1/orgs/org-test/workspaces/ws-test/deployments') {
        return new Response(JSON.stringify({
          items: [
            {
              deployment_id: 'M2W-Realty--9492d89e-2e05',
              name: 'M2W Realty - Bambora Inbound AI',
              app_id: 'M2w-real-es-1ca006c2-df81',
              app_name: 'Bambora Farms Sales Agent',
              status: 'active',
              channel_direction: deploymentDirection,
              phone_numbers: ['+917971414478']
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (target.includes('/api/app-authoring/v1/orgs/org-test/workspaces/ws-test/deployments/M2W-Realty--9492d89e-2e05')) {
        return new Response(JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          name: 'M2W Realty - Bambora Inbound AI',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_name: 'Bambora Farms Sales Agent',
          app_version: 3,
          status: 'active',
          channel_direction: deploymentDirection,
          phone_numbers: ['+917971414478'],
          connection_configs: [
            {
              connection_id: 'conn-vobiz-856',
              phone_numbers: [connectionPhoneNumber],
              is_outbound_available: true
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (target === 'https://apps.sarvam.ai/api/outbounds/v1/orgs/org-test/workspaces/ws-test/outbounds') {
        const parsedBody = JSON.parse(String(init.body || '{}'));
        recordedOutboundRequests.push(parsedBody);
        const attemptNum = recordedOutboundRequests.length;
        return new Response(JSON.stringify({
          attempt_id: attemptNum === 1 ? 'att-sarvam-777' : `att-sarvam-${attemptNum}`
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }

      if (target.includes('/api/analytics/v1/org-test/ws-test/M2w-real-es-1ca006c2-df81/attempts')) {
        return new Response(JSON.stringify({
          items: [
            {
              attempt_id: 'att-sarvam-2',
              status: 'no_answer',
              user_phone_number: '+919829099988',
              agent_phone_number: '+917971414478',
              duration: 0,
              failure_reason: 'Customer did not answer'
            }
          ]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response('Not Found', { status: 404 });
    };

    // 2. Verify live deployment discovers app_version=3 and connection_id cleanly
    const verifyRes = await originalFetch(`${srv.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.connected, true);
    assert.equal(verifyJson.outboundReady, true);
    assert.equal(verifyJson.appVersion, 3);
    assert.equal(verifyJson.connectionId, 'conn-vobiz-856');
    assert.equal(verifyJson.agentPhoneNumber, '+917971414478');
    assert.equal(verifyJson.channelDirection, 'inbound_outbound');

    // A matching number on the deployment is not enough when the selected connection has another number.
    connectionPhoneNumber = '+919999999999';
    const wrongConnectionPhoneRes = await originalFetch(`${srv.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers
    });
    const wrongConnectionPhoneJson = await wrongConnectionPhoneRes.json();
    assert.equal(wrongConnectionPhoneJson.outboundReady, false);
    connectionPhoneNumber = '+917971414478';

    // An active inbound-only deployment does not establish Instant Outbound readiness.
    deploymentDirection = 'inbound';
    const inboundOnlyVerifyRes = await originalFetch(`${srv.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers
    });
    assert.equal(inboundOnlyVerifyRes.status, 200);
    const inboundOnlyVerifyJson = await inboundOnlyVerifyRes.json();
    assert.equal(inboundOnlyVerifyJson.telephony.deploymentStatus, 'active');
    assert.equal(inboundOnlyVerifyJson.outboundReady, false);
    assert.match(inboundOnlyVerifyJson.error, /inbound-only/);
    deploymentDirection = 'inbound_outbound';
    const restoredVerifyRes = await originalFetch(`${srv.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers
    });
    const restoredVerifyJson = await restoredVerifyRes.json();
    assert.equal(restoredVerifyJson.outboundReady, true);

    const outboundScriptConfig = {
      inboundGreeting: 'Namaste ji, M2W Realty mein aapka swagat hai.',
      outboundGreeting: 'Namaste ji, M2W Realty se baat kar rahi hoon.',
      systemPrompt: 'Published M2W Realty Bambora Farms script and conversation instructions.'
    };
    await srv.store.createScriptVersion({
      versionId: 'crm-live-script-v3',
      agentId: 'agent-bambora-sales',
      versionNumber: 3,
      revision: 1,
      label: 'CRM v3',
      sarvamAppId: 'M2w-real-es-1ca006c2-df81',
      sarvamAppVersion: 3,
      sarvamDeploymentId: 'M2W-Realty--9492d89e-2e05',
      lifecycleStatus: 'live',
      lastPublishResult: { status: 'live_crm_runtime_configured', verified: true, crmRuntimeConfigured: true },
      editedConfig: outboundScriptConfig,
      approvedPropertyFacts: [],
      contentChecksum: computeCanonicalScriptChecksum(outboundScriptConfig, [])
    });

    const postStatusRes = await originalFetch(`${srv.baseUrl}/api/integrations/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const postStatus = await postStatusRes.json();
    assert.equal(postStatus.statusSummary.sarvamVoiceAgentsApi, 'Connected');
    assert.equal(postStatus.statusSummary.inboundDeployment, 'Active');
    assert.equal(postStatus.statusSummary.outboundCalling, 'CRM Runtime Verification Required');

    // 3. Enforce auth, DNC, consent, phone validation, and calling hours before placing outbound call
    const unauthDial = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '+919829012345' })
    });
    assert.equal(unauthDial.status, 401);

    // Self-dial protection (+917971414478)
    const selfDial = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '+917971414478', consentConfirmed: true })
    });
    assert.equal(selfDial.status, 400);

    // DNC lead creation & enforcement
    const dncLeadRes = await originalFetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'DNC Buyer',
        phone: '+919829000011',
        classification: 'DO_NOT_CALL',
        doNotCall: true
      })
    });
    const { lead: dncLead } = await dncLeadRes.json();
    const dncDial = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: dncLead.leadId, consentConfirmed: true })
    });
    assert.equal(dncDial.status, 403);
    assert.equal((await dncDial.json()).code, 'DNC_BLOCKED');

    // Lead missing consent rejected cleanly
    const noConsentRes = await originalFetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Pending Consent Lead',
        phone: '+919829012345',
        consentBasis: 'pending_verification'
      })
    });
    const { lead: consentLead } = await noConsentRes.json();
    const noConsentDial = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: consentLead.leadId })
    });
    assert.equal(noConsentDial.status, 403);
    assert.equal((await noConsentDial.json()).code, 'CONSENT_REQUIRED');

    // Calling-hours enforcement when window does not match current time
    srv.config.callingHoursStart = blockedStart;
    srv.config.callingHoursEnd = blockedEnd;
    const hoursBlocked = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: consentLead.leadId, consentConfirmed: true })
    });
    assert.equal(hoursBlocked.status, 409);
    assert.equal((await hoursBlocked.json()).code, 'OUTSIDE_CALLING_HOURS');
    assert.equal(recordedOutboundRequests.length, 0);

    // Restore permitted hours. Missing public HTTPS CRM runtime configuration blocks before Sarvam Instant Outbound.
    srv.config.callingHoursStart = '00:00';
    srv.config.callingHoursEnd = '23:59';
    const blockedByCrmRuntime = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ leadId: consentLead.leadId, consentConfirmed: true })
    });
    assert.equal(blockedByCrmRuntime.status, 503);
    const blockedJson = await blockedByCrmRuntime.json();
    assert.equal(blockedJson.code, 'CRM_SCRIPT_RUNTIME_NOT_VERIFIED');
    assert.equal(blockedJson.crmScriptRuntime.status, 'configuration_required');
    assert.equal(blockedJson.crmScriptRuntime.lookupHttpStatus, null);
    assert.equal(recordedOutboundRequests.length, 0);
  } finally {
    global.fetch = originalFetch;
    await srv.close();
  }
});

test('cached Sarvam verification is invalidated when the configured account or connection changes', () => {
  const config = {
    sarvamOrgId: 'new-org',
    sarvamWorkspaceId: 'new-workspace',
    samvaadApiKey: 'workspace-key',
    samvaadApiKeyVar: 'SAMVAAD_API_KEY',
    samvaadExpectedAppId: 'new-agent',
    samvaadExpectedDeploymentId: 'new-deployment',
    sarvamAppVersion: 2,
    sarvamConnectionId: 'new-connection',
    sarvamAgentPhoneNumber: '+917971414478'
  };
  const verifiedSnapshot = {
    verified: true,
    outboundReady: true,
    orgId: 'old-org',
    workspaceId: 'old-workspace',
    appId: 'new-agent',
    deploymentId: 'new-deployment',
    appVersion: 2,
    connectionId: 'new-connection',
    agentPhoneNumber: '+917971414478',
    deploymentStatus: 'active',
    isPhoneMatched: true,
    lastHttpStatus: 401,
    lastError: 'old-account key rejected'
  };

  const staleStatus = getTelephonyStatus(config, { sarvamVoiceStatus: verifiedSnapshot });
  assert.equal(staleStatus.verified, false);
  assert.equal(staleStatus.outboundReady, false);
  assert.equal(staleStatus.isPhoneMatched, false);
  assert.equal(staleStatus.lastHttpStatus, null);
  assert.equal(staleStatus.lastError, '');

  const currentStatus = getTelephonyStatus(config, {
    sarvamVoiceStatus: {
      ...verifiedSnapshot,
      orgId: 'new-org',
      workspaceId: 'new-workspace',
      lastHttpStatus: 200,
      lastError: ''
    }
  });
  assert.equal(currentStatus.verified, true);
  assert.equal(currentStatus.outboundReady, true);
});

test('Sarvam Voice Agents never falls back to SARVAM_API_KEY and preserves upstream HTTP 401 diagnostics', async () => {
  const srvNoKey = await createSamvaadTestServer({
    sarvamApiKey: 'sk_model_only_key_should_not_be_used',
    samvaadApiKey: '',
    sarvamAnalyticsApiKey: '',
    samvaadApiKeyVar: 'SAMVAAD_API_KEY'
  });

  try {
    const token = await setupAdminJwt(srvNoKey.baseUrl);
    const statusRes = await fetch(`${srvNoKey.baseUrl}/api/telephony/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.apiKeyConfigured, false);
    assert.equal(statusJson.outboundReady, false);
    assert.equal(statusJson.sarvamVoiceAuth, 'Missing SAMVAAD_API_KEY');

    const verifyMissingRes = await fetch(`${srvNoKey.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(verifyMissingRes.status, 400);
    const verifyMissingJson = await verifyMissingRes.json();
    assert.equal(verifyMissingJson.connected, false);
    assert.ok(verifyMissingJson.missing.includes('SAMVAAD_API_KEY'));

    const blockedDialRes = await fetch(`${srvNoKey.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ phone: '+919829012345', consentConfirmed: true })
    });
    assert.equal(blockedDialRes.status, 503);
  } finally {
    await srvNoKey.close();
  }

  const originalFetch = global.fetch;
  const srvBadKey = await createSamvaadTestServer({
    samvaadApiKey: 'invalid-voice-key',
    sarvamAnalyticsApiKey: 'invalid-voice-key',
    samvaadApiKeyVar: 'SAMVAAD_API_KEY'
  });

  try {
    const token = await setupAdminJwt(srvBadKey.baseUrl);
    global.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, init);
      return new Response(JSON.stringify({
        error: { message: '(401) Unauthorized', type: 'unauthorized', code: 401, data: { details: 'Invalid API key format.' } }
      }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    };

    const verify401Res = await originalFetch(`${srvBadKey.baseUrl}/api/integrations/verify-sarvam-voice`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(verify401Res.status, 502);
    const verify401Json = await verify401Res.json();
    assert.equal(verify401Json.httpStatus, 401);
    assert.equal(verify401Json.connected, false);
    assert.equal(verify401Json.outboundReady, false);
    assert.equal(verify401Json.telephony.sarvamVoiceAuth, 'Rejected (HTTP 401)');
  } finally {
    global.fetch = originalFetch;
    await srvBadKey.close();
  }
});

test('Analytics sync sends start_datetime/end_datetime, cleans NO_JOB_ID/none sentinels, filters debug calls, and generates human-reviewed PromptProposals without mutating KB', async () => {
  const originalFetch = global.fetch;
  const srv = await createSamvaadTestServer({
    samvaadApiKey: 'sk_samvaad_test_analytics',
    sarvamAnalyticsApiKey: 'sk_samvaad_test_analytics'
  });

  const analyticsCalls = [];
  const sampleRows = [
    {
      interaction_id: '20261113/debug-item-1',
      attempt_id: 'NO_JOB_ID',
      failure_reason: 'NO_FAILURE_REASON',
      is_debug_call: 1,
      user_contact: '+910000000000',
      bot_contact_identifier: '+917971414478',
      duration_in_seconds: 15,
      channel_direction: 'inbound',
      original_transcript: [{ role: 'assistant', text: 'Debug test greeting' }],
      agent_variables: { lead_disposition: 'cold' }
    },
    {
      interaction_id: '20261113/vobiz-live-1',
      attempt_id: 'NO_JOB_ID',
      failure_reason: 'NO_FAILURE_REASON',
      is_debug_call: 0,
      deployment_id: srv.config.samvaadExpectedDeploymentId,
      user_contact: '+919829011223',
      bot_contact_identifier: '+917971414478',
      duration_in_seconds: 90,
      channel_direction: 'inbound',
      ended_by: 'USER_ENDS',
      average_agent_response_time_in_seconds: 2.8,
      original_transcript: [
        { role: 'assistant', text: 'Namaste! Bambora Farms M2W Realty se bol rahi hoon.' },
        { role: 'user', text: 'Can I speak with your senior about plot sizes?' }
      ],
      agent_variables: {
        user_name: 'Ramesh Ji',
        customer_city: 'Udaipur',
        budget_interest: 'none',
        lead_disposition: 'needs_human',
        customer_questions: 'Can I speak with your senior about plot sizes?',
        callback_requested: false
      }
    }
  ];

  try {
    const token = await setupAdminJwt(srv.baseUrl);
    const kbBefore = await srv.store.listKnowledge('Bambora Farms');
    const defaultAgentBefore = await srv.store.getAgent();

    global.fetch = async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith('http://127.0.0.1:')) return originalFetch(url, init);
      if (target.includes('/interactions')) {
        const parsed = new URL(target);
        analyticsCalls.push({
          hasStart: Boolean(parsed.searchParams.get('start_datetime')),
          hasEnd: Boolean(parsed.searchParams.get('end_datetime'))
        });
        return new Response(JSON.stringify({ total: 2, items: sampleRows }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (target.includes('/attempts')) {
        return new Response(JSON.stringify({
          total: 1,
          items: [{
            attempt_id: 'att-failed-no-id-1',
            interaction_id: 'NO_INTERACTION_ID',
            connectivity_status: 'failed',
            failure_reason: 'NO_FAILURE_REASON',
            duration_in_seconds: 0,
            user_contact_masked: '+91******9999',
            bot_contact_identifier: '+917971414478',
            channel_direction: 'outbound',
            is_debug_call: 0
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

    // 1. Default sync excludes debug calls, validates query window, cleans NO_JOB_ID / none
    const syncRes = await originalFetch(`${srv.baseUrl}/api/integrations/samvaad/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ include_transcript: true })
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.scanned, 2);
    assert.equal(syncJson.imported, 1);
    assert.equal(syncJson.skippedDebug, 1);
    assert.equal(analyticsCalls[0].hasStart, true);
    assert.equal(analyticsCalls[0].hasEnd, true);

    const callsRes = await originalFetch(`${srv.baseUrl}/api/calls`, { headers });
    const callsJson = await callsRes.json();
    const realCall = callsJson.calls.find((c) => c.interactionId === '20261113/vobiz-live-1');
    assert.ok(realCall);
    assert.ok(!realCall.attemptId);
    assert.equal(realCall.avgResponseLatencyMs, 2800);
    assert.equal(realCall.interestClassification, 'NEEDS_HUMAN');
    assert.equal(realCall.channelInfo.ended_by, 'USER_ENDS');

    const lead = await srv.store.getLead(realCall.leadId);
    assert.equal(lead.name, 'Ramesh Ji');
    assert.equal(lead.city, 'Udaipur');
    assert.equal(lead.budget, '');
    assert.equal(lead.classification, 'NEEDS_HUMAN');
    assert.equal(lead.followUpStatus, 'pending');

    // 2. Learning proposal generated in pending_review, and manual refresh + human approval creates INACTIVE local draft only
    const propsRes = await originalFetch(`${srv.baseUrl}/api/learning/proposals?callId=${encodeURIComponent(realCall.callId)}`, { headers });
    assert.equal(propsRes.status, 200);
    const propsJson = await propsRes.json();
    assert.equal(propsJson.proposals.length, 1);
    const proposal = propsJson.proposals[0];
    assert.equal(proposal.status, 'pending_review');
    assert.ok(proposal.qualityIssues.length > 0);
    assert.ok(proposal.unansweredQuestions.some((q) => q.includes('senior')));

    const approveRes = await originalFetch(`${srv.baseUrl}/api/learning/proposals/${proposal.proposalId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        status: 'approved_for_next_version',
        reviewNotes: 'Approved by QA lead for v3 local draft',
        createLocalDraftVersion: true
      })
    });
    assert.equal(approveRes.status, 200);
    const approveJson = await approveRes.json();
    assert.equal(approveJson.proposal.status, 'applied_to_local_draft');
    assert.equal(approveJson.draftAgent.active, false);
    assert.equal(approveJson.draftAgent.isDefault, false);

    // Verified KB & live default Agent prompt MUST remain completely untouched
    const kbAfter = await srv.store.listKnowledge('Bambora Farms');
    const defaultAgentAfter = await srv.store.getAgent(defaultAgentBefore.agentId);
    assert.deepEqual(kbAfter, kbBefore);
    assert.equal(defaultAgentAfter.systemPrompt, defaultAgentBefore.systemPrompt);

    // 3. Re-sync with include_debug=true imports the previously skipped debug item without duplicating realCall
    const syncDebugRes = await originalFetch(`${srv.baseUrl}/api/integrations/samvaad/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ include_transcript: true, include_debug: true })
    });
    assert.equal(syncDebugRes.status, 200);
    const syncDebugJson = await syncDebugRes.json();
    assert.equal(syncDebugJson.imported, 1);
    assert.equal(syncDebugJson.duplicates, 1);
    assert.equal(syncDebugJson.skippedDebug, 0);

    // 4. Attempts sync handles NO_INTERACTION_ID + connectivity_status="failed" without calling /transcripts or falsely marking completed
    const syncAttRes = await originalFetch(`${srv.baseUrl}/api/integrations/samvaad/sync-attempts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ include_transcript: true })
    });
    assert.equal(syncAttRes.status, 200);
    const syncAttJson = await syncAttRes.json();
    assert.equal(syncAttJson.errors.length, 0);
    assert.equal(syncAttJson.updated, 1);
    const failedAtt = await srv.store.getCallByAttemptId('att-failed-no-id-1');
    assert.equal(failedAtt.status, 'failed');
    assert.ok(!failedAtt.interactionId);
  } finally {
    global.fetch = originalFetch;
    await srv.close();
  }
});
