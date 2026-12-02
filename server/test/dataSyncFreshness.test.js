import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import {
  formatIstDateTime,
  isIsoInIstRange,
  normalizeUtcIsoTimestamp,
  parseUtcEpochMs,
  resolveDateRangeWindow,
  toIstDateKey
} from '../src/utils/dateResolution.js';
import {
  ingestSamvaadInteraction,
  reconcileSarvamProviderData,
  retryPendingN8nEvents,
  syncSamvaadAnalyticsHistory,
  syncSarvamAttempts
} from '../src/services/samvaad.js';

async function createSyncTestEnv(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-sync-freshness-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const recordingsDir = path.join(tmpDir, 'recordings');

  const config = {
    nodeEnv: 'test',
    isProd: false,
     isTest: true,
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
    sarvamOrgId: '019f7b9e-a1fc-7890-bb24-6e325f4482cb',
    sarvamWorkspaceId: '019f7b9e-a215-7483-87dd-c6f479206669',
    sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents',
    samvaadApiKey: 'test-samvaad-key',
    sarvamAnalyticsApiKey: 'test-samvaad-key',
    samvaadApiKeyVar: 'SAMVAAD_API_KEY',
    samvaadReplayWindowSeconds: 300,
    recordingsDir,
    skipSampleSeed: true,
    telephonyProvider: 'sarvam_samvaad',
    telephonyEnabled: false,
    recordingConsentRequired: true,
    businessHoursStart: '00:00',
    businessHoursEnd: '23:59',
    businessTimezone: 'Asia/Kolkata',
    dataFilePath,
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const adminToken = jwt.sign(
    { sub: 'admin-test-1', email: 'admin@m2w.ai', role: 'admin', name: 'M2W Admin' },
    config.jwtSecret,
    { expiresIn: '1h' }
  );

  return {
    config,
    store,
    queueManager,
    httpServer,
    baseUrl,
    adminToken,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`
    },
    cleanup: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('Scenarios 1-7: UTC timestamp normalization, IST display, Midnight boundary, and Today/Yesterday/All Time filters', async () => {
  // 1. Naive UTC timestamp from Sarvam after 2 PM UTC (e.g. 14:36:41 UTC = 8:06:41 PM IST)
  const naiveUtc = '2026-11-15T14:36:41';
  const normalized = normalizeUtcIsoTimestamp(naiveUtc);
  assert.equal(normalized, '2026-11-15T14:36:41.000Z');

  // 7. Already-qualified UTC and IST offset strings are not double-converted
  assert.equal(normalizeUtcIsoTimestamp('2026-11-15T14:36:41.000Z'), '2026-11-15T14:36:41.000Z');
  assert.equal(normalizeUtcIsoTimestamp('2026-11-15T20:06:41+05:30'), '2026-11-15T14:36:41.000Z');

  // IST display check (8:06 PM IST)
  const istFormatted = formatIstDateTime(naiveUtc);
  assert.match(istFormatted, /8:06\s*pm/i);
  assert.equal(toIstDateKey(naiveUtc), '2026-11-15');

  // 3. Call ending after midnight IST (2026-11-15T19:15:00 UTC = 2026-11-16 00:45:00 IST)
  const afterMidnightIstUtc = '2026-11-15T19:15:00';
  assert.equal(toIstDateKey(afterMidnightIstUtc), '2026-11-16');

  // 4, 5, 6. Today, Yesterday, and All Time filters anchored at 2026-11-15T15:00:00Z (8:30 PM IST)
  const nowAnchor = new Date('2026-11-15T15:00:00.000Z');
  const todayRange = resolveDateRangeWindow({ preset: 'today', now: nowAnchor });
  const yesterdayRange = resolveDateRangeWindow({ preset: 'yesterday', now: nowAnchor });
  const allRange = resolveDateRangeWindow({ preset: 'all', now: nowAnchor });

  // Call at 8:06 PM IST (14:36:41 UTC) must be inside Today (Nov 15 IST)
  assert.equal(isIsoInIstRange('2026-11-15T14:36:41', todayRange), true);
  // Call at 1:49 PM IST (08:19:00 UTC) must also be inside Today
  assert.equal(isIsoInIstRange('2026-11-15T08:19:00Z', todayRange), true);
  // Yesterday call (Nov 14 IST at 11:00 PM IST = 2026-11-14T17:30:00Z) must be in Yesterday, not Today
  assert.equal(isIsoInIstRange('2026-11-14T17:30:00Z', todayRange), false);
  assert.equal(isIsoInIstRange('2026-11-14T17:30:00Z', yesterdayRange), true);
  // All Time includes both
  assert.equal(isIsoInIstRange('2026-11-15T14:36:41', allRange), true);
  assert.equal(isIsoInIstRange('2026-11-14T17:30:00Z', allRange), true);
});

test('Scenarios 8, 9, 13, 15, 16, 17, 18: Inbound & Outbound post-2PM ingestion, late transcript enrichment, deduplication, sorting, n8n resilience, and CRM API consistency', async () => {
  const env = await createSyncTestEnv({
    // Simulate n8n returning 404 unregistered webhook so we verify CRM updates are never blocked
    n8nWebhookUrl: 'http://127.0.0.1:59999/webhook/non-existent'
  });

  try {
    // Seed an older 1:30 PM IST call (08:00:00.000Z)
    await ingestSamvaadInteraction({
      config: env.config,
      store: env.store,
      payload: {
        app_id: env.config.samvaadExpectedAppId,
        deployment_id: env.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/call-1330-ist',
        direction: 'inbound',
        status: 'completed',
        user_phone_number: '+919811112222',
        agent_phone_number: '+917971414478',
        duration: 42,
        start_datetime: '2026-11-15T08:00:00.000Z',
        end_datetime: '2026-11-15T08:00:42.000Z',
        interaction_transcript: [
          { speaker: 'agent', text: 'Namaste, main Priya baat kar rahi hoon M Two W Realty se.' },
          { speaker: 'user', text: 'Ji Bambora Farms ka rate bataiye.' }
        ]
      },
      source: 'samvaad_webhook',
      triggerN8n: false
    });

    // Scenario 2 & 9: Outbound call after 2 PM IST (7:44 PM IST = 14:14:31 naive UTC) first arrives via /attempts WITHOUT transcript
    const attemptIngest = await ingestSamvaadInteraction({
      config: env.config,
      store: env.store,
      payload: {
        app_id: env.config.samvaadExpectedAppId,
        deployment_id: env.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/call-1944-outbound',
        attempt_id: 'attempt-1944-outbound',
        direction: 'outbound',
        status: 'completed',
        user_phone_number: '+919833334444',
        agent_phone_number: '+917971414478',
        duration: 68,
        start_datetime: '2026-11-15T14:14:31',
        end_datetime: '2026-11-15T14:15:39',
        interaction_transcript: []
      },
      source: 'sarvam_attempts_sync',
      triggerN8n: false
    });
    assert.equal(attemptIngest.duplicate, false);
    assert.equal(attemptIngest.call.startedAt, '2026-11-15T14:14:31.000Z');
    assert.equal(attemptIngest.call.transcriptTurns.length, 0);

    // Scenario 9: Later, /interactions provides the full transcript for the SAME completed call
    const enrichedIngest = await ingestSamvaadInteraction({
      config: env.config,
      store: env.store,
      payload: {
        app_id: env.config.samvaadExpectedAppId,
        deployment_id: env.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/call-1944-outbound',
        attempt_id: 'attempt-1944-outbound',
        direction: 'outbound',
        status: 'completed',
        user_phone_number: '+919833334444',
        agent_phone_number: '+917971414478',
        duration: 68,
        start_datetime: '2026-11-15T14:14:31',
        end_datetime: '2026-11-15T14:15:39',
        interaction_transcript: [
          { speaker: 'agent', text: 'Namaste Rahul ji, M Two W Realty se Priya baat kar rahi hoon.' },
          { speaker: 'user', text: 'Haan ji Priya, main weekend farmhouse plot dekh raha hoon, budget 80 lakh hai.' }
        ],
        final_agent_variables: {
          customer_name: 'Rahul Verma',
          budget: '80 Lakh'
        }
      },
      source: 'samvaad_analytics_sync',
      triggerN8n: true
    });
    assert.equal(enrichedIngest.duplicate, false);
    assert.equal(enrichedIngest.call.callId, attemptIngest.call.callId);
    assert.equal(enrichedIngest.call.transcriptTurns.length, 2);

    // Verify customer totalCalls was NOT double-incremented during transcript enrichment
    const rahulCustomer = await env.store.findCustomerByPhone('+919833334444');
    assert.equal(rahulCustomer.totalCalls, 1);

    // Scenario 8: Sending the exact same completed call with transcript again is skipped as duplicate
    const duplicateIngest = await ingestSamvaadInteraction({
      config: env.config,
      store: env.store,
      payload: {
        app_id: env.config.samvaadExpectedAppId,
        deployment_id: env.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/call-1944-outbound',
        attempt_id: 'attempt-1944-outbound',
        direction: 'outbound',
        status: 'completed',
        user_phone_number: '+919833334444',
        agent_phone_number: '+917971414478',
        duration: 68,
        start_datetime: '2026-11-15T14:14:31',
        end_datetime: '2026-11-15T14:15:39',
        interaction_transcript: [
          { speaker: 'agent', text: 'Namaste Rahul ji, M Two W Realty se Priya baat kar rahi hoon.' },
          { speaker: 'user', text: 'Haan ji Priya, main weekend farmhouse plot dekh raha hoon, budget 80 lakh hai.' }
        ]
      },
      source: 'samvaad_webhook',
      triggerN8n: false
    });
    assert.equal(duplicateIngest.duplicate, true);

    // Scenario 1 & 18: New inbound call at 8:06 PM IST (14:36:41 naive UTC) with human transfer request
    await ingestSamvaadInteraction({
      config: env.config,
      store: env.store,
      payload: {
        app_id: env.config.samvaadExpectedAppId,
        deployment_id: env.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/c150e966-20:06:41-aw107b51',
        direction: 'inbound',
        status: 'completed',
        user_phone_number: '+919818482556',
        agent_phone_number: '+917971414478',
        duration: 54,
        start_datetime: '2026-11-15T14:36:41',
        end_datetime: '2026-11-15T14:37:35',
        transfer_status: 'connected_to_executive',
        transfer_connected: true,
        interaction_transcript: [
          { speaker: 'user', text: 'Mereko apne senior executive se baat karao abhi.' },
          { speaker: 'agent', text: 'Ji bilkul, main aapki call hamare senior executive se connect kar rahi hoon. Ek pal.' }
        ]
      },
      source: 'samvaad_webhook',
      triggerN8n: false
    });

    // Scenario 16: Verify /api/calls returns calls sorted newest-first (8:06 PM -> 7:44 PM -> 1:30 PM IST)
    const callsRes = await (await fetch(`${env.baseUrl}/api/calls`, { headers: env.headers })).json();
    assert.equal(callsRes.calls.length, 3);
    assert.equal(callsRes.calls[0].interactionId, '20261115/c150e966-20:06:41-aw107b51');
    assert.equal(callsRes.calls[0].startedAt, '2026-11-15T14:36:41.000Z');
    assert.equal(callsRes.calls[1].interactionId, '20261115/call-1944-outbound');
    assert.equal(callsRes.calls[1].startedAt, '2026-11-15T14:14:31.000Z');
    assert.equal(callsRes.calls[2].interactionId, '20261115/call-1330-ist');
    assert.equal(callsRes.calls[2].startedAt, '2026-11-15T08:00:00.000Z');

    // Scenario 15: Verify /api/analytics/overview reflects all 3 calls and transfer metrics
    const overviewRes = await (await fetch(`${env.baseUrl}/api/analytics/overview`, { headers: env.headers })).json();
    assert.equal(overviewRes.combined.totalCalls, 3);
    assert.equal(overviewRes.combined.totalInboundCalls, 2);
    assert.equal(overviewRes.combined.totalOutboundCalls, 1);
    assert.ok(overviewRes.combined.transferRequests >= 1);

    // Scenario 17: Verify /api/leads and /api/integrations/status -> dataSyncHealth
    const leadsRes = await (await fetch(`${env.baseUrl}/api/leads`, { headers: env.headers })).json();
    assert.equal(leadsRes.leads.length, 3);
    const statusRes = await (await fetch(`${env.baseUrl}/api/integrations/status`, { headers: env.headers })).json();
    assert.ok(statusRes.dataSyncHealth);
    assert.equal(statusRes.dataSyncHealth.latestCrmInteractionId, '20261115/c150e966-20:06:41-aw107b51');
    assert.equal(statusRes.dataSyncHealth.latestCrmCallAt, '2026-11-15T14:36:41.000Z');
    assert.equal(statusRes.dataSyncHealth.totalCallsCount, 3);
  } finally {
    await env.cleanup();
  }
});

test('Scenarios 10, 11, 12, 14: Multi-page provider pagination (/interactions & /attempts), store timestamp reconciliation, and stale n8n retry cleanup', async () => {
  const env = await createSyncTestEnv({
    n8nWebhookUrl: 'https://m2wrealty.app.n8n.cloud/webhook/m2w-realty-call-ended'
  });

  const originalFetch = global.fetch;
  try {
    // Mock multi-page Sarvam /interactions (page 1 has 2 items, page 2 has 1 post-2PM item, total=3)
    // and /attempts (page 1 has 1 item, page 2 has 1 item, total=2)
    // and n8n Cloud returning 404 "not registered" so stale loopback retry events are cleaned up
    global.fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith(env.baseUrl)) {
        return originalFetch(url, init);
      }
      if (urlStr.includes('/interactions?')) {
        const parsedUrl = new URL(urlStr);
        const offset = Number(parsedUrl.searchParams.get('offset') || 0);
        if (offset === 0) {
          return new Response(
            JSON.stringify({
              total: 3,
              interactions: [
                {
                  interaction_id: '20261115/page1-call-1',
                  app_id: env.config.samvaadExpectedAppId,
                  deployment_id: env.config.samvaadExpectedDeploymentId,
                  direction: 'inbound',
                  status: 'completed',
                  user_phone_number: '+919800000001',
                  agent_phone_number: '+917971414478',
                  duration: 25,
                  start_datetime: '2026-11-15T07:00:00',
                  end_datetime: '2026-11-15T07:00:25',
                  interaction_transcript: [{ speaker: 'agent', text: 'Hello 1' }]
                },
                {
                  interaction_id: '20261115/page1-call-2',
                  app_id: env.config.samvaadExpectedAppId,
                  deployment_id: env.config.samvaadExpectedDeploymentId,
                  direction: 'inbound',
                  status: 'completed',
                  user_phone_number: '+919800000002',
                  agent_phone_number: '+917971414478',
                  duration: 30,
                  start_datetime: '2026-11-15T08:00:00',
                  end_datetime: '2026-11-15T08:00:30',
                  interaction_transcript: [{ speaker: 'agent', text: 'Hello 2' }]
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            total: 3,
            interactions: [
              {
                interaction_id: '20261115/page2-call-after-2pm',
                app_id: env.config.samvaadExpectedAppId,
                deployment_id: env.config.samvaadExpectedDeploymentId,
                direction: 'inbound',
                status: 'completed',
                user_phone_number: '+919800000003',
                agent_phone_number: '+917971414478',
                duration: 45,
                start_datetime: '2026-11-15T14:40:00',
                end_datetime: '2026-11-15T14:40:45',
                interaction_transcript: [{ speaker: 'user', text: 'Post 2PM call on page 2' }]
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('/attempts?')) {
        return new Response(
          JSON.stringify({
            total: 1,
            attempts: [
              {
                attempt_id: 'attempt-page-1',
                interaction_id: '20261115/page2-call-after-2pm',
                app_id: env.config.samvaadExpectedAppId,
                deployment_id: env.config.samvaadExpectedDeploymentId,
                direction: 'inbound',
                status: 'completed',
                user_phone_number: '+919800000003',
                agent_phone_number: '+917971414478',
                duration: 45,
                start_datetime: '2026-11-15T14:40:00',
                end_datetime: '2026-11-15T14:40:45'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('m2wrealty.app.n8n.cloud')) {
        return new Response(
          JSON.stringify({ code: 404, message: 'The requested webhook is not registered.' }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // Scenario 10: Multi-page sync with limit=2 and paginate_all=true fetches page 1 AND page 2
    const syncReport = await syncSamvaadAnalyticsHistory({
      config: env.config,
      store: env.store,
      params: { limit: 2, offset: 0, paginate_all: true, include_transcript: true }
    });
    assert.equal(syncReport.scanned, 3);
    assert.equal(syncReport.imported, 3);

    const calls = await env.store.listCalls();
    assert.equal(calls.length, 3);
    assert.equal(calls[0].interactionId, '20261115/page2-call-after-2pm');
    assert.equal(calls[0].startedAt, '2026-11-15T14:40:00.000Z');

    // Scenario 14: Seed a stale retry_pending event pointing to 127.0.0.1:5678 and verify retryPendingN8nEvents cleans it up
    await env.store.createCallEvent({
      eventType: 'n8n_dispatch',
      source: 'samvaad_webhook',
      interactionId: '20261113/stale-event',
      callId: calls[0].callId,
      status: 'retry_pending',
      errorMessage: 'fetch failed',
      metadata: {
        targetUrl: 'http://127.0.0.1:5678/webhook/m2w-realty-call-ended',
        eventType: 'call.ended',
        payload: { call_id: calls[0].callId }
      }
    });

    const retryRes = await retryPendingN8nEvents({ config: env.config, store: env.store });
    assert.equal(retryRes.retried, 1);
    const remainingPending = await env.store.listCallEvents({ status: 'retry_pending' });
    assert.equal(remainingPending.length, 0);

    // Scenario 11 & 12: Verify /api/integrations/sync-missing-records endpoint
    const adminSyncRes = await (
      await originalFetch(`${env.baseUrl}/api/integrations/sync-missing-records`, {
        method: 'POST',
        headers: env.headers,
        body: JSON.stringify({})
      })
    ).json();
    assert.equal(adminSyncRes.ok, true);
    assert.equal(adminSyncRes.dataSyncHealth.pendingEventsCount, 0);
    assert.equal(adminSyncRes.dataSyncHealth.latestCrmInteractionId, '20261115/page2-call-after-2pm');
  } finally {
    global.fetch = originalFetch;
    await env.cleanup();
  }
});
