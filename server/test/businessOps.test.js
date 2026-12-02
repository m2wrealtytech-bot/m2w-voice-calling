import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { dispatchN8nWebhook } from '../src/services/n8n.js';
import { assessAppointmentDate, resolveDateRangeWindow } from '../src/utils/dateResolution.js';

async function createTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-biz-test-'));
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
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    sarvamOrgId: 'org-test',
    sarvamWorkspaceId: 'ws-test',
    samvaadApiKey: '',
    sarvamAnalyticsApiKey: '',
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
    queueManager,
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('dispatchN8nWebhook rejects HTTP 200 HTML / "n8n is starting up" and distinguishes JSON states', async () => {
  const originalFetch = globalThis.fetch;
  const config = { isProd: false, n8nWebhookSecret: 'secret' };
  const url = 'http://127.0.0.1:5678/webhook/test';
  try {
    globalThis.fetch = async () => new Response('<html><body>n8n is starting up. Please wait.</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' }
    });
    const startup = await dispatchN8nWebhook({ config, url, eventType: 'm2w.test', payload: { x: 1 } });
    assert.equal(startup.ok, false);
    assert.equal(startup.executionState, 'n8n_starting_up');
    assert.equal(startup.status, 'starting_up');

    globalThis.fetch = async () => new Response('<html><body>Hello page</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' }
    });
    const htmlRes = await dispatchN8nWebhook({ config, url, eventType: 'm2w.test', payload: {} });
    assert.equal(htmlRes.ok, false);
    assert.equal(htmlRes.executionState, 'result_unverified');

    globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Workflow was started' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    const started = await dispatchN8nWebhook({ config, url, eventType: 'm2w.test', payload: {} });
    assert.equal(started.ok, true);
    assert.equal(started.executionState, 'workflow_started');

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, executionId: 'exec-99' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    const done = await dispatchN8nWebhook({ config, url, eventType: 'm2w.test', payload: {} });
    assert.equal(done.ok, true);
    assert.equal(done.executionState, 'workflow_completed');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dateResolution never fabricates calendar dates from ambiguous weekdays and Appointments API requires exact date+slot to confirm', async () => {
  const sunday = assessAppointmentDate({ requestedTime: 'Sunday', referenceDateIso: '2026-11-14T08:00:00Z' });
  assert.equal(sunday.dateNeedsConfirmation, true);
  assert.equal(sunday.resolvedDateIso, '');

  const tomorrow = assessAppointmentDate({ requestedTime: 'tomorrow evening 5 PM', referenceDateIso: '2026-11-14T08:00:00Z' });
  assert.equal(tomorrow.dateNeedsConfirmation, true);
  assert.equal(tomorrow.resolvedDateIso, '2026-11-15');

  const srv = await createTestServer();
  try {
    const devRes = await fetch(`${srv.baseUrl}/api/auth/dev-session`, { method: 'POST' });
    const { token } = await devRes.json();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const createRes = await fetch(`${srv.baseUrl}/api/appointments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leadName: 'Ramesh Patel',
        leadPhone: '+919829011122',
        requestedTime: 'Sunday morning'
      })
    });
    assert.equal(createRes.status, 201);
    const { appointment } = await createRes.json();
    assert.equal(appointment.dateNeedsConfirmation, true);
    assert.equal(appointment.resolvedDateIso, '');
    assert.equal(appointment.siteVisitConfirmed, false);

    // Attempting to confirm without an exact calendar date must fail cleanly with 400
    const badConfirm = await fetch(`${srv.baseUrl}/api/appointments/${appointment.appointmentId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'confirmed' })
    });
    assert.equal(badConfirm.status, 400);

    // Confirming with explicit calendar date & slot succeeds cleanly and keeps notificationSent: false
    const okConfirm = await fetch(`${srv.baseUrl}/api/appointments/${appointment.appointmentId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        status: 'confirmed',
        confirmedDateIso: '2026-11-22',
        confirmedTimeSlot: '11:00 AM - 12:00 PM',
        assignedTo: 'Vikram Advisor'
      })
    });
    assert.equal(okConfirm.status, 200);
    const { appointment: updated } = await okConfirm.json();
    assert.equal(updated.status, 'confirmed');
    assert.equal(updated.siteVisitConfirmed, true);
    assert.equal(updated.confirmedDateIso, '2026-11-22');
    assert.equal(updated.dateNeedsConfirmation, false);
    assert.equal(updated.notificationSent, false);
  } finally {
    await srv.close();
  }
});

test('Campaign Queue blocks missing/invalid phones, deduplicates leads/phones, supports cancel/resume, and reports persistent queue mode', async () => {
  const srv = await createTestServer();
  try {
    const status = srv.queueManager.getStatus();
    assert.equal(status.mode, 'local-persistent');
    assert.equal(status.persistent, true);

    const noPhoneLead = await srv.store.createLead({
      name: 'No Phone Caller',
      phone: '',
      classification: 'WARM',
      consentBasis: 'Inbound enquiry'
    });
    const validLead = await srv.store.createLead({
      name: 'Valid Lead One',
      phone: '9829099887',
      classification: 'WARM',
      consentBasis: 'Web opt-in'
    });
    const dupPhoneLead = await srv.store.createLead({
      name: 'Duplicate Phone Entry',
      phone: '+91 98290-99887',
      classification: 'WARM',
      consentBasis: 'Web opt-in'
    });

    const camp = await srv.store.createCampaign({
      name: 'Safety & Dedupe Campaign',
      agentId: 'agent-bambora-sales',
      leadIds: [noPhoneLead.leadId, validLead.leadId, validLead.leadId, dupPhoneLead.leadId],
      requireExplicitConsent: true,
      respectDnd: true
    });

    const prep = await srv.queueManager.prepareCampaignExecution(camp.campaignId);
    assert.equal(prep.summary.invalidPhoneSkipped, 1);
    assert.equal(prep.summary.duplicateSkipped, 2);
    assert.equal(prep.queueItems.length, 2);
    assert.ok(prep.queueItems.some((i) => i.status === 'blocked_invalid_phone'));

    const cancelled = await srv.queueManager.cancelCampaign(camp.campaignId);
    assert.equal(cancelled.campaign.status, 'cancelled');

    await assert.rejects(() => srv.queueManager.resumeCampaign(camp.campaignId), /cannot be resumed/i);
  } finally {
    await srv.close();
  }
});

test('Analytics overview filters by date, excludes browser_mic/0s calls from telecom KPIs, and includes UNKNOWN leads', async () => {
  const srv = await createTestServer({ skipSampleSeed: true });
  try {
    await srv.store.recordOrUpdateCall({
      callId: 'tel-ok-1',
      direction: 'inbound',
      channel: 'samvaad_inbound',
      status: 'completed',
      durationSeconds: 120,
      userPhoneNumber: '+919829011001',
      startedAt: '2026-11-10T09:00:00.000Z',
      isSample: false
    });
    await srv.store.recordOrUpdateCall({
      callId: 'tel-fail-0',
      direction: 'outbound',
      channel: 'samvaad_outbound',
      status: 'failed',
      durationSeconds: 0,
      userPhoneNumber: '+919829011002',
      startedAt: '2026-11-10T10:00:00.000Z',
      isSample: false
    });
    await srv.store.recordOrUpdateCall({
      callId: 'mic-test-1',
      direction: 'inbound',
      channel: 'browser_mic',
      status: 'completed',
      durationSeconds: 600,
      startedAt: '2026-11-10T11:00:00.000Z',
      isSample: false
    });
    await srv.store.createLead({
      name: 'Unassessed Lead',
      phone: '+919829011003',
      classification: 'UNKNOWN',
      createdAt: '2026-11-10T09:30:00.000Z'
    });

    const allOverview = await srv.store.getAnalyticsOverview();
    assert.equal(allOverview.combined.totalCalls, 2);
    assert.equal(allOverview.combined.testSimulationCallsCount, 1);
    assert.equal(allOverview.combined.avgCallDurationSeconds, 120);
    assert.equal(allOverview.combined.callSuccessRatePct, 50);
    assert.equal(allOverview.dailyCallVolume.length, 1);
    assert.ok(allOverview.leadClassification.some((row) => row.name === 'UNKNOWN' && row.value === 1));

    const range = resolveDateRangeWindow({ preset: 'custom', dateFrom: '2026-11-11', dateTo: '2026-11-12' });
    assert.equal(range.preset, 'custom');
    const emptyOverview = await srv.store.getAnalyticsOverview({ preset: 'custom', dateFrom: '2026-11-11', dateTo: '2026-11-12' });
    assert.equal(emptyOverview.combined.totalCalls, 0);
  } finally {
    await srv.close();
  }
});

test('CSV lead import normalizes phones, skips duplicates/invalid numbers, and never auto-grants consent', async () => {
  const srv = await createTestServer();
  try {
    const devRes = await fetch(`${srv.baseUrl}/api/auth/dev-session`, { method: 'POST' });
    const { token } = await devRes.json();
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const res = await fetch(`${srv.baseUrl}/api/leads/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        leads: [
          { name: 'Lead A', phone: '9829055511', city: 'Jaipur' },
          { name: 'Lead A Dup', phone: '+91 98290 55511', city: 'Jaipur' },
          { name: 'Lead Bad', phone: '123', city: 'Jaipur' }
        ]
      })
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    assert.equal(json.count, 1);
    assert.equal(json.skippedDuplicatesCount, 1);
    assert.equal(json.invalidCount, 1);
    assert.equal(json.leads[0].normalizedPhone, '+919829055511');
    assert.equal(json.leads[0].consentBasis, 'pending_verification');
  } finally {
    await srv.close();
  }
});

test('RBAC enforces phone masking & route access across admin, manager, and agent roles + notifications & automation toggle gating', async () => {
  const originalFetch = globalThis.fetch;
  let webhookHits = 0;
  const srv = await createTestServer({
    n8nFollowupWebhookUrl: 'http://127.0.0.1:5678/webhook/followup'
  });

  try {
    // 1. Setup initial admin user
    const setupRes = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tech Admin', email: 'admin@m2w.test', password: 'Password123!' })
    });
    assert.equal(setupRes.status, 201);
    const { token: adminToken } = await setupRes.json();
    const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

    // 2. Create manager & sales executive users
    const mgrCreate = await fetch(`${srv.baseUrl}/api/auth/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Owner Manager', email: 'manager@m2w.test', password: 'Password123!', role: 'manager' })
    });
    assert.equal(mgrCreate.status, 201);

    const agentCreate = await fetch(`${srv.baseUrl}/api/auth/users`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Sales Exec', email: 'sales@m2w.test', password: 'Password123!', role: 'agent' })
    });
    assert.equal(agentCreate.status, 201);

    const mgrLogin = await (await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'manager@m2w.test', password: 'Password123!' })
    })).json();
    const agentLogin = await (await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sales@m2w.test', password: 'Password123!' })
    })).json();

    const mgrHeaders = { Authorization: `Bearer ${mgrLogin.token}`, 'Content-Type': 'application/json' };
    const agentHeaders = { Authorization: `Bearer ${agentLogin.token}`, 'Content-Type': 'application/json' };

    // 3. Create lead and check masking for agent vs manager
    const createdLead = await (await fetch(`${srv.baseUrl}/api/leads`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ name: 'Privacy Test Buyer', phone: '+919811122334', classification: 'HOT', followUpStatus: 'pending' })
    })).json();

    const agentLeads = await (await fetch(`${srv.baseUrl}/api/leads`, { headers: agentHeaders })).json();
    const agentView = agentLeads.leads.find((l) => l.leadId === createdLead.lead.leadId);
    assert.ok(agentView.phone.includes('*'));

    const mgrLeads = await (await fetch(`${srv.baseUrl}/api/leads`, { headers: mgrHeaders })).json();
    const mgrView = mgrLeads.leads.find((l) => l.leadId === createdLead.lead.leadId);
    assert.equal(mgrView.phone, '+919811122334');

    // 4. Route permissions: agent blocked from export/delete/campaigns/integrations/clear-sample
    assert.equal((await fetch(`${srv.baseUrl}/api/leads/export`, { headers: agentHeaders })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/leads/${createdLead.lead.leadId}`, { method: 'DELETE', headers: agentHeaders })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({ name: 'Blocked Camp', agentId: 'agent-bambora-sales' })
    })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/analytics/clear-sample`, { method: 'POST', headers: agentHeaders })).status, 403);

    // 4b. AI Assistant RBAC: Sales Executive (agent) can view & test, but CANNOT save drafts, edit scripts, or modify knowledge
    assert.equal((await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions`, { headers: agentHeaders })).status, 200);
    assert.equal((await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({
        commitNotes: 'Blocked agent draft save',
        editedConfig: { inboundGreeting: 'Namaste from blocked agent' }
      })
    })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales`, {
      method: 'PATCH',
      headers: agentHeaders,
      body: JSON.stringify({ voicePace: 1.05 })
    })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/knowledge`, {
      method: 'POST',
      headers: agentHeaders,
      body: JSON.stringify({ project: 'Bambora Farms', category: 'overview', title: 'Blocked', claim: 'Blocked claim detail' })
    })).status, 403);

    // Manager CAN save drafts and edit script/voice settings, but CANNOT publish/sync/commit/deploy to Sarvam
    const mgrDraftRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({
        commitNotes: 'Manager saved draft',
        editedConfig: {
          inboundGreeting: 'नमस्ते! मैं प्रिया बोल रही हूँ, एम टू डब्ल्यू रियल्टी से।',
          salesPitch: 'Manager updated Bambora Farms sales script.',
          pronunciationInstructions: 'Always pronounce M2W Realty as एम टू डब्ल्यू रियल्टी'
        }
      })
    });
    assert.equal(mgrDraftRes.status, 201);
    const mgrDraftJson = await mgrDraftRes.json();
    assert.equal(mgrDraftJson.ok, true);
    assert.equal(
      (await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${mgrDraftJson.version.versionId}/sync-sarvam`, {
        method: 'POST',
        headers: mgrHeaders,
        body: JSON.stringify({})
      })).status,
      403
    );
    assert.equal(
      (await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${mgrDraftJson.version.versionId}/deploy`, {
        method: 'POST',
        headers: mgrHeaders,
        body: JSON.stringify({ confirmDeploy: true })
      })).status,
      403
    );

    // Manager allowed for campaigns & business settings, blocked from admin-only user list & integrations verification
    assert.equal((await fetch(`${srv.baseUrl}/api/auth/users`, { headers: mgrHeaders })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/integrations/verify-sarvam-voice`, { method: 'POST', headers: mgrHeaders })).status, 403);
    assert.equal((await fetch(`${srv.baseUrl}/api/campaigns`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ name: 'Manager Camp', agentId: 'agent-bambora-sales' })
    })).status, 201);

    // 5. Notifications endpoint aggregates action items cleanly
    const notifRes = await fetch(`${srv.baseUrl}/api/notifications`, { headers: mgrHeaders });
    assert.equal(notifRes.status, 200);
    const notifJson = await notifRes.json();
    assert.ok(notifJson.unreadCount > 0);
    assert.ok(notifJson.notifications.some((n) => n.category === 'hot_lead'));

    // 6. Pausing qualifyInterestedLeads skips webhook dispatch
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('5678')) {
        webhookHits += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, init);
    };

    const pausePref = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: mgrHeaders,
      body: JSON.stringify({ automationPreferences: { qualifyInterestedLeads: false } })
    });
    assert.equal(pausePref.status, 200);

    const skippedFollowup = await fetch(`${srv.baseUrl}/api/n8n/events/followup`, {
      method: 'POST',
      headers: mgrHeaders,
      body: JSON.stringify({ test: true })
    });
    assert.equal(skippedFollowup.status, 200);
    const skippedJson = await skippedFollowup.json();
    assert.equal(skippedJson.skipped, true);
    assert.equal(skippedJson.status, 'paused');
    assert.equal(webhookHits, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

