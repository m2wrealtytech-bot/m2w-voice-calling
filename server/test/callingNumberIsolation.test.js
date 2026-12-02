import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import {
  filterSnapshotForPolicy,
  isEligibleCallRecord,
  isEligibleSarvamSyncItem,
  resolveCallingIsolationPolicy
} from '../src/utils/callingNumberIsolation.js';
import {
  mapSarvamAnalyticsItem,
  reconcileSarvamProviderData,
  syncSamvaadAnalyticsHistory,
  validateSamvaadIdentity
} from '../src/services/samvaad.js';

const ACTIVE_NUMBER = '+917971414478';
const ACTIVATED_AT = '2026-11-20T08:27:18.089Z';
const EXPECTED_APP_ID = 'm2wRealtyag-7f5317ef-b9aa';
const EXPECTED_DEPLOYMENT_ID = 'M2W-Bambora-4b37214a-9912';

function makeStrictConfig(overrides = {}) {
  return {
    nodeEnv: 'test',
    isTest: true,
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
    telephonyProvider: 'sarvam_samvaad',
    activeCallingNumber: ACTIVE_NUMBER,
    activeCallingNumberActivatedAt: ACTIVATED_AT,
    strictCallingNumberIsolation: true,
    samvaadPhoneNumber: ACTIVE_NUMBER,
    telephonyCallerId: ACTIVE_NUMBER,
    sarvamAgentPhoneNumber: ACTIVE_NUMBER,
    samvaadExpectedAppId: EXPECTED_APP_ID,
    samvaadExpectedDeploymentId: EXPECTED_DEPLOYMENT_ID,
    sarvamOrgId: '01a1c4d0-3365-755d-9468-a5c4df0439bd',
    sarvamWorkspaceId: '01a1c4d0-336d-750e-9d42-765c6c41e348',
    samvaadApiKey: 'test-samvaad-api-key',
    samvaadWebhookSecret: 'test-samvaad-webhook-secret',
    crmLookupToken: 'test-crm-lookup-token',
    samvaadReplayWindowSeconds: 300,
    skipSampleSeed: true,
    ...overrides
  };
}

async function createIsolatedServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-iso-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const recordingsDir = path.join(tmpDir, 'recordings');
  const config = makeStrictConfig({ recordingsDir, ...overrides });

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true, skipSampleSeed: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const loginRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Sumit Admin',
      email: 'admin@m2w.test',
      password: 'StrongTestPassword123!'
    })
  });
  const loginJson = await loginRes.json();

  return {
    config,
    store,
    baseUrl,
    dataFilePath,
    token: loginJson.token,
    authHeaders: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${loginJson.token}`
    },
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('validateSamvaadIdentity strictly accepts +917971414478 post-cutoff and rejects unrelated numbers, deployments, debug, and pre-cutoff calls', () => {
  const config = makeStrictConfig();

  // Valid normalized variants for +917971414478
  assert.equal(
    validateSamvaadIdentity(
      {
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: '917971414478',
        start_datetime: '2026-11-25T10:00:00Z'
      },
      config
    ).ok,
    true
  );

  // Reject old number
  const oldNumRes = validateSamvaadIdentity(
    {
      app_id: EXPECTED_APP_ID,
      deployment_id: EXPECTED_DEPLOYMENT_ID,
      agent_phone_number: '+917965860856',
      start_datetime: '2026-11-25T10:00:00Z'
    },
    config
  );
  assert.equal(oldNumRes.ok, false);
  assert.equal(oldNumRes.statusCode, 403);

  // Reject wrong app & deployment
  assert.equal(
    validateSamvaadIdentity(
      {
        app_id: 'M2w-real-es-1ca006c2-df81',
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: ACTIVE_NUMBER,
        start_datetime: '2026-11-25T10:00:00Z'
      },
      config
    ).ok,
    false
  );
  assert.equal(
    validateSamvaadIdentity(
      {
        app_id: EXPECTED_APP_ID,
        deployment_id: 'M2W-Realty--9492d89e-2e05',
        agent_phone_number: ACTIVE_NUMBER,
        start_datetime: '2026-11-25T10:00:00Z'
      },
      config
    ).ok,
    false
  );

  // Reject pre-cutoff even on same number/app/deployment
  const preCutoffRes = validateSamvaadIdentity(
    {
      app_id: EXPECTED_APP_ID,
      deployment_id: EXPECTED_DEPLOYMENT_ID,
      agent_phone_number: ACTIVE_NUMBER,
      start_datetime: '2026-11-15T10:00:00Z'
    },
    config
  );
  assert.equal(preCutoffRes.ok, false);
  assert.equal(preCutoffRes.code, 'BEFORE_ACTIVATION_CUTOFF');

  // Reject studio debug calls
  assert.equal(
    validateSamvaadIdentity(
      {
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: ACTIVE_NUMBER,
        is_debug_call: true,
        start_datetime: '2026-11-25T10:00:00Z'
      },
      config
    ).ok,
    false
  );
});

test('POST /api/webhooks/samvaad and /api/crm/on-start enforce calling number isolation and return 0/empty states initially', async () => {
  const srv = await createIsolatedServer();
  try {
    // 1. Fresh CRM has zero counts and empty states (no sample data!)
    const overviewRes = await fetch(`${srv.baseUrl}/api/analytics/overview`, { headers: srv.authHeaders });
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.hasSampleData, false);
    assert.equal(overview.combined.totalCalls, 0);
    assert.equal(overview.customersCount, 0);

    const leadsRes = await fetch(`${srv.baseUrl}/api/leads`, { headers: srv.authHeaders });
    const leadsJson = await leadsRes.json();
    assert.equal(leadsJson.leads.length, 0);

    // 2. Reject old-number webhook with 403
    const oldWebhookRes = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-samvaad-secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify({
        interaction_id: '20261113/old-call-1',
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: '+917965860856',
        user_phone_number: '+919899001122',
        direction: 'inbound',
        duration: 45,
        start_datetime: '2026-11-25T09:00:00Z'
      })
    });
    assert.equal(oldWebhookRes.status, 403);

    // 3. Reject pre-cutoff webhook with 403
    const preCutoffWebhook = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-samvaad-secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify({
        interaction_id: '20261119/pre-cutoff-call',
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: ACTIVE_NUMBER,
        user_phone_number: '+919899001122',
        direction: 'inbound',
        duration: 45,
        start_datetime: '2026-11-19T23:59:59Z'
      })
    });
    assert.equal(preCutoffWebhook.status, 403);

    // 4. Reject crm/on-start for mismatched calling number
    const badOnStartRes = await fetch(`${srv.baseUrl}/api/crm/on-start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-crm-lookup-token': srv.config.crmLookupToken
      },
      body: JSON.stringify({
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: '+917965860856',
        user_phone_number: '+919818482556'
      })
    });
    assert.equal(badOnStartRes.status, 403);

    // 5. Accept genuine +917971414478 post-cutoff webhook
    const goodWebhookRes = await fetch(`${srv.baseUrl}/api/webhooks/samvaad`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-samvaad-secret': srv.config.samvaadWebhookSecret
      },
      body: JSON.stringify({
        interaction_id: '20261202/live-call-ok-1',
        app_id: EXPECTED_APP_ID,
        deployment_id: EXPECTED_DEPLOYMENT_ID,
        agent_phone_number: ACTIVE_NUMBER,
        user_phone_number: '+919818482556',
        direction: 'inbound',
        status: 'completed',
        duration: 64,
        start_datetime: '2026-12-02T09:00:00Z',
        end_datetime: '2026-12-02T09:01:04Z',
        interaction_transcript: [
          { role: 'assistant', content: 'Namaste ji, Riya from M2W Realty.' },
          { role: 'user', content: 'Bambora Farms plot rate kya hai?' }
        ]
      })
    });
    assert.equal(goodWebhookRes.status, 200);

    // 6. Verify CRM now shows strictly 1 call and 1 customer/lead
    const afterOverview = await (await fetch(`${srv.baseUrl}/api/analytics/overview`, { headers: srv.authHeaders })).json();
    assert.equal(afterOverview.combined.totalCalls, 1);
    assert.equal(afterOverview.customersCount, 1);
  } finally {
    await srv.close();
  }
});

test('syncSamvaadAnalyticsHistory & reconcileSarvamProviderData drop old-number, wrong-deployment, debug, and pre-cutoff items', async () => {
  const srv = await createIsolatedServer();
  const origFetch = globalThis.fetch;
  try {
    let capturedInteractionsStart = '';
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith('https://apps.sarvam.ai/api/analytics/')) {
        if (target.includes('/interactions')) {
          const parsedUrl = new URL(target);
          capturedInteractionsStart = parsedUrl.searchParams.get('start_datetime') || '';
          return new Response(
            JSON.stringify({
              total: 5,
              interactions: [
                {
                  interaction_id: '20261110/debug-call',
                  app_id: EXPECTED_APP_ID,
                  deployment_id: EXPECTED_DEPLOYMENT_ID,
                  agent_phone_number: '+918045695363',
                  user_phone_number: '+919800000001',
                  is_debug_call: 1,
                  duration: 30,
                  start_datetime: '2026-11-10T10:00:00Z'
                },
                {
                  interaction_id: '20261125/old-num-call',
                  app_id: EXPECTED_APP_ID,
                  deployment_id: EXPECTED_DEPLOYMENT_ID,
                  agent_phone_number: '+917965860856',
                  user_phone_number: '+919800000002',
                  duration: 42,
                  start_datetime: '2026-11-25T10:00:00Z'
                },
                {
                  interaction_id: '20261125/wrong-deployment',
                  app_id: EXPECTED_APP_ID,
                  deployment_id: 'M2W-Realty--9492d89e-2e05',
                  agent_phone_number: ACTIVE_NUMBER,
                  user_phone_number: '+919800000003',
                  duration: 28,
                  start_datetime: '2026-11-25T10:00:00Z'
                },
                {
                  interaction_id: '20261118/pre-cutoff-same-num',
                  app_id: EXPECTED_APP_ID,
                  deployment_id: EXPECTED_DEPLOYMENT_ID,
                  agent_phone_number: ACTIVE_NUMBER,
                  user_phone_number: '+919800000004',
                  duration: 50,
                  start_datetime: '2026-11-18T10:00:00Z'
                },
                {
                  interaction_id: '20261201/eligible-sync-1',
                  app_id: EXPECTED_APP_ID,
                  deployment_id: EXPECTED_DEPLOYMENT_ID,
                  agent_phone_number: '07971414478',
                  user_phone_number: '+919267970341',
                  status: 'completed',
                  duration: 55,
                  start_datetime: '2026-12-01T11:00:00Z',
                  interaction_transcript: [
                    { role: 'assistant', content: 'Namaste from M2W Realty.' },
                    { role: 'user', content: 'Plot size aur site visit chahiye.' }
                  ]
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (target.includes('/attempts')) {
          return new Response(
            JSON.stringify({ total: 0, attempts: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return origFetch(url, init);
    };

    const syncRes = await syncSamvaadAnalyticsHistory({
      config: srv.config,
      store: srv.store,
      params: {
        start_datetime: '2026-11-01T00:00:00Z',
        include_debug: true
      }
    });

    // Clamped start_datetime to activation cutoff
    assert.equal(capturedInteractionsStart >= '2026-11-20T08:27:18', true);
    assert.equal(syncRes.imported, 1);
    assert.equal(syncRes.skippedIsolation, 4);

    // Ensure raw Analytics mapper in strict mode does not fabricate +917971414478 when missing
    const mappedMissingPhone = mapSarvamAnalyticsItem(
      { interaction_id: 'x', app_id: EXPECTED_APP_ID },
      { appId: EXPECTED_APP_ID, expectedDeploymentId: EXPECTED_DEPLOYMENT_ID, strictIsolation: true }
    );
    assert.equal(mappedMissingPhone.payload.agent_phone_number, '');

    const calls = await srv.store.listCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].interactionId, '20261201/eligible-sync-1');

    // Reconciliation run must keep count at 1 without reimporting skipped rows
    const recon = await reconcileSarvamProviderData({ config: srv.config, store: srv.store, includeDebug: true });
    assert.equal(recon.crmCallsAfter, 1);
    assert.equal(recon.isolationSkipped >= 4, true);
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
  }
});

test('filterSnapshotForPolicy & store isolation hide archived, studio, and old-number data across all CRM modules', async () => {
  const policy = resolveCallingIsolationPolicy(makeStrictConfig());

  const mixedSnapshot = {
    customers: [
      { customerId: 'c-old', normalizedPhone: '+919800000001', name: 'Old Customer', totalCalls: 3 },
      { customerId: 'c-ok', normalizedPhone: '+919818482556', name: 'Sumit', totalCalls: 1 }
    ],
    leads: [
      { leadId: 'l-old', customerId: 'c-old', normalizedPhone: '+919800000001', name: 'Old Lead' },
      { leadId: 'l-dup', customerId: 'c-ok', normalizedPhone: '+919818482556', name: 'Stale Dup Lead' },
      { leadId: 'l-ok', customerId: 'c-ok', normalizedPhone: '+919818482556', name: 'Sumit' },
      { leadId: 'l-new', normalizedPhone: '+919911223344', name: 'Brand New Lead', activeCallingNumber: ACTIVE_NUMBER, createdAt: '2026-12-02T09:00:00Z' }
    ],
    calls: [
      {
        callId: 'old-num-call',
        customerId: 'c-old',
        leadId: 'l-old',
        channel: 'samvaad_inbound',
        appId: EXPECTED_APP_ID,
        deploymentId: EXPECTED_DEPLOYMENT_ID,
        agentPhoneNumber: '+917965860856',
        userPhoneNumber: '+919800000001',
        startedAt: '2026-11-25T10:00:00Z'
      },
      {
        callId: 'studio-call',
        customerId: 'c-ok',
        leadId: 'l-ok',
        channel: 'browser_mic',
        source: 'studio',
        agentPhoneNumber: ACTIVE_NUMBER,
        startedAt: '2026-11-25T10:00:00Z'
      },
      {
        callId: 'pre-cutoff-call',
        customerId: 'c-ok',
        leadId: 'l-dup',
        channel: 'samvaad_inbound',
        appId: EXPECTED_APP_ID,
        deploymentId: EXPECTED_DEPLOYMENT_ID,
        agentPhoneNumber: ACTIVE_NUMBER,
        userPhoneNumber: '+919818482556',
        startedAt: '2026-11-15T10:00:00Z'
      },
      {
        callId: 'good-call',
        customerId: 'c-ok',
        leadId: 'l-ok',
        channel: 'samvaad_inbound',
        appId: EXPECTED_APP_ID,
        deploymentId: EXPECTED_DEPLOYMENT_ID,
        agentPhoneNumber: ACTIVE_NUMBER,
        userPhoneNumber: '+919818482556',
        startedAt: '2026-11-21T10:00:00Z'
      }
    ],
    recordings: [
      { recordingId: 'rec-old', callId: 'old-num-call', customerId: 'c-old', status: 'stored' },
      { recordingId: 'rec-pre', callId: 'pre-cutoff-call', customerId: 'c-ok', status: 'stored' },
      { recordingId: 'rec-ok', callId: 'good-call', customerId: 'c-ok', status: 'stored' }
    ],
    appointments: [
      { appointmentId: 'ap-old', leadName: 'Old', sourceCallId: 'old-num-call' },
      { appointmentId: 'ap-ok', leadName: 'Sumit', sourceCallId: 'good-call' }
    ],
    transfers: [
      { transferId: 'tr-old', callId: 'old-num-call', callbackRequired: true },
      { transferId: 'tr-ok', callId: 'good-call', callbackRequired: true }
    ]
  };

  assert.equal(isEligibleCallRecord(mixedSnapshot.calls[0], policy), false);
  assert.equal(isEligibleCallRecord(mixedSnapshot.calls[1], policy), false);
  assert.equal(isEligibleCallRecord(mixedSnapshot.calls[2], policy), false);
  assert.equal(isEligibleCallRecord(mixedSnapshot.calls[3], policy), true);
  assert.equal(isEligibleSarvamSyncItem({ interaction_id: 'a', app_id: EXPECTED_APP_ID, deployment_id: EXPECTED_DEPLOYMENT_ID, agent_phone_number: ACTIVE_NUMBER, start_datetime: '2026-11-21T10:00:00Z' }, { policy }).ok, true);

  const filtered = filterSnapshotForPolicy(mixedSnapshot, policy);
  assert.deepEqual(filtered.calls.map((c) => c.callId), ['good-call']);
  assert.deepEqual(filtered.customers.map((c) => c.customerId), ['c-ok']);
  assert.deepEqual(filtered.leads.map((l) => l.leadId), ['l-ok', 'l-new']);
  assert.deepEqual(filtered.recordings.map((r) => r.recordingId), ['rec-ok']);
  assert.deepEqual(filtered.appointments.map((a) => a.appointmentId), ['ap-ok']);
  assert.deepEqual(filtered.transfers.map((t) => t.transferId), ['tr-ok']);
});
