import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { parseM2WLeadAnalysis, resolveValidSpeaker } from '../src/services/sarvam.js';
import { signWebhookPayload, verifyWebhookSignature } from '../src/services/n8n.js';
import { normalizeVoiceModelsCatalog } from '../../client/src/lib/friendlyErrors.js';

async function createTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const config = {
    nodeEnv: 'test',
    isProd: false,
    host: '127.0.0.1',
    port: 0,
    clientOrigin: 'http://localhost:5173',
    sarvamApiKey: '',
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
    telephonyProvider: 'none',
    sipServer: '',
    sipUsername: '',
    sipPassword: '',
    telephonyCallerId: '',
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

async function getAuthToken(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Admin', email: 'admin@m2w.test', password: 'StrongTestPassword123!' })
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  return json.token;
}

test('parseM2WLeadAnalysis strips fences and enforces site_visit_confirmed=false and DO_NOT_CALL safety', () => {
  const raw = '```json\n{"customer_name":"Rohan","interest_level":"DO_NOT_CALL","site_visit_requested":true,"site_visit_confirmed":true,"whatsapp_consent":true,"summary":"Stop calling me"}\n```';
  const parsed = parseM2WLeadAnalysis(raw, { call_id: 'call-99', direction: 'outbound', duration_seconds: 42 });
  assert.equal(parsed.customer_name, 'Rohan');
  assert.equal(parsed.interest_level, 'DO_NOT_CALL');
  assert.equal(parsed.site_visit_confirmed, false);
  assert.equal(parsed.whatsapp_consent, false);
  assert.equal(parsed.call_id, 'call-99');

  assert.throws(() => parseM2WLeadAnalysis('not json at all'));
  assert.throws(() => parseM2WLeadAnalysis(''));
});

test('resolveValidSpeaker validates speaker compatibility per Bulbul model', () => {
  assert.deepEqual(resolveValidSpeaker('bulbul:v3', 'priya'), { model: 'bulbul:v3', speaker: 'priya' });
  assert.deepEqual(resolveValidSpeaker('bulbul:v4-flash', 'priya'), { model: 'bulbul:v4-flash', speaker: 'simran_enhi_customer' });
  assert.deepEqual(resolveValidSpeaker('bulbul:v4-flash', 'simran_en_sales'), { model: 'bulbul:v4-flash', speaker: 'simran_en_sales' });
});

test('HMAC webhook signature sign & verify work with constant-time check', () => {
  const payload = JSON.stringify({ call_id: 'abc', interest_level: 'HOT' });
  const sig = signWebhookPayload(payload, 'secret-1');
  assert.equal(verifyWebhookSignature(payload, sig, 'secret-1'), true);
  assert.equal(verifyWebhookSignature(payload, 'sha256=deadbeef', 'secret-1'), false);
  assert.equal(verifyWebhookSignature(payload, '', 'secret-1'), false);
});

test('Auth enforces JWT on private endpoints and supports setup + login', async () => {
  const srv = await createTestServer();
  try {
    const unauth = await fetch(`${srv.baseUrl}/api/leads`);
    assert.equal(unauth.status, 401);

    const token = await getAuthToken(srv.baseUrl);
    const me = await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(me.status, 200);
    const meJson = await me.json();
    assert.equal(meJson.user.email, 'admin@m2w.test');

    // Second setup attempt must return 409
    const dupSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacker', email: 'x@y.com', password: 'Password123!' })
    });
    assert.equal(dupSetup.status, 409);

    const loginOk = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@m2w.test', password: 'StrongTestPassword123!' })
    });
    assert.equal(loginOk.status, 200);

    const loginBad = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@m2w.test', password: 'WrongPassword' })
    });
    assert.equal(loginBad.status, 401);
  } finally {
    await srv.close();
  }
});

test('Missing Sarvam API key fails explicitly (503) without fake AI responses', async () => {
  const srv = await createTestServer({ sarvamApiKey: '' });
  try {
    const token = await getAuthToken(srv.baseUrl);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const chatRes = await fetch(`${srv.baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Bambora Farms ke baare mein batao' })
    });
    assert.equal(chatRes.status, 503);
    const chatJson = await chatRes.json();
    assert.match(chatJson.error, /SARVAM_API_KEY/);

    const ttsRes = await fetch(`${srv.baseUrl}/api/calls/tts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Namaste' })
    });
    assert.equal(ttsRes.status, 503);

    const analyzeRes = await fetch(`${srv.baseUrl}/api/calls/analyze`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ transcript: 'AI: Hello\nCustomer: Need info on Bambora Farms.' })
    });
    assert.equal(analyzeRes.status, 503);
  } finally {
    await srv.close();
  }
});

test('Lead validation, DNC suppression, campaign gating, and disabled telephony work properly', async () => {
  const srv = await createTestServer();
  try {
    const token = await getAuthToken(srv.baseUrl);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    // Invalid classification should return 400
    const badLead = await fetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Bad', classification: 'SUPER_HOT' })
    });
    assert.equal(badLead.status, 400);

    // DNC lead creation forces whatsappConsent=false
    const dncLeadRes = await fetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'DNC Prospect',
        phone: '+91-99999-11111',
        classification: 'DO_NOT_CALL',
        whatsappConsent: true,
        doNotCall: true
      })
    });
    assert.equal(dncLeadRes.status, 201);
    const { lead: dncLead } = await dncLeadRes.json();
    assert.equal(dncLead.whatsappConsent, false);
    assert.equal(dncLead.doNotCall, true);

    // Consenting lead
    const okLeadRes = await fetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Consented Prospect',
        phone: '+91-99999-22222',
        classification: 'WARM',
        consentBasis: 'Web enquiry form opt-in'
      })
    });
    assert.equal(okLeadRes.status, 201);
    const { lead: okLead } = await okLeadRes.json();

    // Campaign creation & start blocks DNC and blocks real dialing without telephony
    const campRes = await fetch(`${srv.baseUrl}/api/campaigns`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'Test Compliance Campaign',
        agentId: 'agent-bambora-sales',
        leadIds: [dncLead.leadId, okLead.leadId]
      })
    });
    assert.equal(campRes.status, 201);
    const { campaign } = await campRes.json();

    const startRes = await fetch(`${srv.baseUrl}/api/campaigns/${campaign.campaignId}/start`, {
      method: 'POST',
      headers
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.telephonyReady, false);
    assert.equal(startJson.summary.dncSkipped, 1);
    assert.equal(startJson.summary.telephonyBlocked, 1);

    // Direct outbound telephony endpoint rejects cleanly
    const dialRes = await fetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '+91-99999-22222' })
    });
    assert.equal(dialRes.status, 503);
    const dialJson = await dialRes.json();
    assert.equal(dialJson.code, 'TELEPHONY_NOT_CONNECTED');
  } finally {
    await srv.close();
  }
});

test('Webhook signature verification and duplicate call_id idempotency work end-to-end', async () => {
  const srv = await createTestServer();
  try {
    const token = await getAuthToken(srv.baseUrl);
    const payloadObj = {
      call_id: 'call-idempotent-101',
      direction: 'inbound',
      duration_seconds: 145,
      customer_name: 'Karan Singh',
      interest_level: 'HOT',
      budget: '₹1.2 crore',
      site_visit_requested: true,
      site_visit_confirmed: true, // Should be forced false!
      preferred_visit_time: 'Saturday 11 AM',
      whatsapp_consent: true,
      summary: 'Interested in Bambora Farms weekend plot.',
      next_action: 'Advisor callback'
    };
    const rawBody = JSON.stringify(payloadObj);

    // Invalid signature -> 401
    const badSig = await fetch(`${srv.baseUrl}/api/webhooks/n8n/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M2W-Signature': 'sha256=invalid' },
      body: rawBody
    });
    assert.equal(badSig.status, 401);

    // Valid signature -> 200
    const sig = signWebhookPayload(rawBody, srv.config.n8nWebhookSecret);
    const first = await fetch(`${srv.baseUrl}/api/webhooks/n8n/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M2W-Signature': sig },
      body: rawBody
    });
    assert.equal(first.status, 200);
    const firstJson = await first.json();
    assert.equal(firstJson.duplicate, false);

    // Duplicate call_id -> duplicate: true, and appointment stays singular and unconfirmed
    const second = await fetch(`${srv.baseUrl}/api/webhooks/n8n/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-M2W-Signature': sig },
      body: rawBody
    });
    assert.equal(second.status, 200);
    const secondJson = await second.json();
    assert.equal(secondJson.duplicate, true);

    const apptsRes = await fetch(`${srv.baseUrl}/api/appointments`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const { appointments } = await apptsRes.json();
    const matching = appointments.filter((a) => a.sourceCallId === 'call-idempotent-101');
    assert.equal(matching.length, 1);
    assert.equal(matching[0].siteVisitConfirmed, false);
  } finally {
    await srv.close();
  }
});

test('Sarvam AI chat and call analysis handle upstream responses & errors safely', async () => {
  const srv = await createTestServer({ sarvamApiKey: 'test-key-never-logged' });
  const originalFetch = globalThis.fetch;
  try {
    const token = await getAuthToken(srv.baseUrl);

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.sarvam.ai/v1/chat/completions')) {
        const body = JSON.parse(init.body);
        const sysPrompt = body.messages[0].content;
        if (sysPrompt.includes('You analyze completed inbound/outbound')) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  customer_name: 'Meera Nair',
                  customer_location: 'Mumbai',
                  intent: 'site_visit',
                  purpose: 'family_weekend',
                  budget: '₹95 lakh',
                  preferred_property: 'Farmhouse plot',
                  interest_level: 'HOT',
                  site_visit_requested: true,
                  site_visit_confirmed: false,
                  preferred_visit_time: 'Next Sunday',
                  callback_requested: true,
                  preferred_callback_time: 'Tomorrow 5 PM',
                  whatsapp_consent: true,
                  human_followup_required: true,
                  summary: 'Customer wants weekend farmhouse details near Udaipur.',
                  next_action: 'Advisor callback to verify site pin and timing.'
                })
              }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          model: 'sarvam-105b-conversations',
          choices: [{ message: { content: 'Namaste! Main M2W Realty ki AI assistant hoon. Bambora Farms ke baare mein aap kya jaanna chahenge?' } }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, init);
    };

    const chatRes = await originalFetch(`${srv.baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Bambora Farms ke baare mein bataiye' })
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.match(chatJson.reply, /M2W Realty/);
    assert.ok(chatJson.sessionId);

    const analyzeRes = await originalFetch(`${srv.baseUrl}/api/calls/analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        call_id: 'call-sarvam-direct-1',
        direction: 'inbound',
        duration_seconds: 120,
        mode: 'direct',
        transcript: 'AI: Hello\nCustomer: Main Meera hoon Mumbai se, 95 lakh budget hai, next Sunday visit karna hai.'
      })
    });
    assert.equal(analyzeRes.status, 200);
    const analyzeJson = await analyzeRes.json();
    assert.equal(analyzeJson.customer_name, 'Meera Nair');
    assert.equal(analyzeJson.site_visit_confirmed, false);
    assert.equal(analyzeJson.analysis_source, 'sarvam_direct');
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('GET /api/agents/voices returns array models and normalizeVoiceModelsCatalog supports both array and map shapes', async () => {
  const srv = await createTestServer();
  try {
    const token = await getAuthToken(srv.baseUrl);
    const res = await fetch(`${srv.baseUrl}/api/agents/voices`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(Array.isArray(json.models), 'voices models must be an array');
    const v3 = json.models.find((m) => m.model === 'bulbul:v3');
    assert.ok(v3 && Array.isArray(v3.speakers) && v3.speakers.some((s) => s.id === 'priya'));

    const normalizedFromApi = normalizeVoiceModelsCatalog(json);
    assert.ok(normalizedFromApi.find((m) => m.model === 'bulbul:v3'));

    const normalizedFromLegacyMap = normalizeVoiceModelsCatalog({
      models: { 'bulbul:v3': [{ id: 'priya', label: 'Priya' }] }
    });
    assert.equal(normalizedFromLegacyMap.length, 1);
    assert.equal(normalizedFromLegacyMap[0].model, 'bulbul:v3');
    assert.equal(normalizedFromLegacyMap[0].speakers[0].id, 'priya');

    assert.deepEqual(normalizeVoiceModelsCatalog({ models: null }), []);
  } finally {
    await srv.close();
  }
});

