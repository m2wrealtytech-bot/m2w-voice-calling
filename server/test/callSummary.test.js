import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import {
  generateAndPersistCallSummary,
  parseIndianBudgetRange,
  assessTranscriptCompleteness
} from '../src/services/callSummary.js';
import { migrateLocalJsonWithBackupAndVerify } from '../src/db/migrateLocalToMongo.js';

async function createTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-summary-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const config = {
    nodeEnv: 'test',
    isProd: false,
    host: '127.0.0.1',
    port: 0,
    clientOrigin: 'http://localhost:5173',
    sarvamApiKey: 'test-sarvam-key-never-logged',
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
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    samvaadWebhookSecret: 'test-samvaad-secret',
    samvaadApiKey: 'test-samvaad-api-key',
    sarvamOrgId: 'org-test',
    sarvamWorkspaceId: 'ws-test',
    sarvamAnalyticsApiKey: 'test-analytics-key',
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
    dataFilePath,
    tmpDir,
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

async function getAdminToken(baseUrl) {
  const res = await fetch(`${baseUrl}/api/auth/dev-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.token;
}

async function createRoleToken(baseUrl, adminToken, role = 'agent', email = `${role}@m2w.local`) {
  const password = 'TestPassword123!';
  await fetch(`${baseUrl}/api/auth/users`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `${role} user`, email, password, role })
  });
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(loginRes.status, 200);
  const data = await loginRes.json();
  return data.token;
}

function mockSarvamAnalysisResponse(jsonObj) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(jsonObj) } }]
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

test('All 10 synthetic transcript scenarios extract accurate non-hallucinated structured fields', async () => {
  const srv = await createTestServer();
  const originalFetch = globalThis.fetch;
  try {
    const scenarioDefinitions = [
      {
        id: 'scen-1-budget-range',
        transcript: 'AI Agent: Namaste! Bambora Farms mein kis tarah ki property dekh rahe hain?\nCustomer: Mera 45 se 50 lakh ka budget hai weekend farm plot ke liye.',
        aiJson: {
          customer_name: 'Rohan Sharma',
          customer_location: 'Jaipur',
          preferred_property_location: 'Bambora Farms',
          property_type: 'Farmhouse Plot',
          budget: '45 to 50 lakh',
          buying_purpose: 'weekend_home',
          interest_level: 'WARM',
          sentiment: 'Positive',
          summary: 'Caller Rohan from Jaipur shared a budget of ₹45–50 lakh for a weekend farmhouse plot at Bambora Farms.',
          next_actions: ['Share Bambora Farms weekend plot options within ₹45–50 lakh']
        },
        verify: (summary) => {
          const p = summary.structuredLeadData.property;
          assert.equal(summary.analysisStatus, 'Summary Ready');
          assert.equal(p.budgetMin, 4500000);
          assert.equal(p.budgetMax, 5000000);
          assert.equal(p.budgetCurrency, 'INR');
          assert.equal(p.rateQuoted, null);
        }
      },
      {
        id: 'scen-2-rate-vs-budget',
        transcript: 'Customer: Plot ka rate kya chal raha hai? Suna 6500 per sq yd hai kya? Mera budget abhi decide nahi hai.',
        aiJson: {
          customer_name: 'Deepak Jain',
          property_type: 'Farm Plot',
          budget: null,
          rate_quoted: '₹6,500',
          rate_unit: 'per sq yd',
          rate_source: 'Customer',
          interest_level: 'WARM',
          sentiment: 'Neutral',
          questions_asked: ['What is the current per sq yd rate at Bambora Farms?'],
          summary: 'Caller asked about a ₹6,500 per sq yd rate without stating an overall budget.',
          next_actions: ['Advisor callback with verified rate card']
        },
        verify: (summary) => {
          const p = summary.structuredLeadData.property;
          assert.equal(p.budgetMin, null);
          assert.equal(p.budgetMax, null);
          assert.equal(p.budgetText, null);
          assert.equal(p.rateQuoted, '₹6,500');
          assert.equal(p.rateUnit, 'per sq yd');
          assert.equal(p.rateSource, 'Customer');
        }
      },
      {
        id: 'scen-3-customer-city-vs-property-loc',
        transcript: 'Customer: Main Mumbai mein rehta hoon, lekin mujhe Udaipur ke paas Bambora Farms mein farmhouse chahiye.',
        aiJson: {
          customer_name: 'Neha Kapoor',
          customer_location: 'Mumbai',
          preferred_property_location: 'Udaipur / Bambora Farms',
          property_type: 'Farmhouse Plot',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Neha from Mumbai is looking for a farmhouse plot near Udaipur at Bambora Farms.'
        },
        verify: (summary) => {
          assert.equal(summary.structuredLeadData.customer.customerLocation, 'Mumbai');
          assert.equal(summary.structuredLeadData.property.preferredPropertyLocation, 'Udaipur / Bambora Farms');
        }
      },
      {
        id: 'scen-4-referral-vs-property-ref',
        transcript: 'Customer: Mere friend Verma ji ne mujhe Bambora Farms ke baare mein refer kiya tha.',
        aiJson: {
          customer_name: 'Amitabh Kulkarni',
          referred_by: 'Verma ji',
          referral_source: 'Friend',
          property_reference_id: 'Verma ji', // Test defensive dedup against hallucinating referral as ID
          interest_level: 'WARM',
          sentiment: 'Positive',
          summary: 'Caller reached out after being referred by his friend Verma ji.'
        },
        verify: (summary) => {
          assert.equal(summary.structuredLeadData.property.referredBy, 'Verma ji');
          assert.equal(summary.structuredLeadData.property.referralSource, 'Friend');
          assert.equal(summary.structuredLeadData.property.propertyReferenceId, null);
        }
      },
      {
        id: 'scen-5-type-size-timeline',
        transcript: 'Customer: Mujhe 2000 sq yd ka agricultural plot chahiye, agle 2 months mein kharidna hai.',
        aiJson: {
          customer_name: 'Suresh Patidar',
          property_type: 'Agricultural Plot',
          required_plot_size: '2000 sq yd',
          purchase_timeline: 'Within 2 months',
          buying_purpose: 'farming',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Caller needs a 2000 sq yd agricultural plot within 2 months.'
        },
        verify: (summary) => {
          const p = summary.structuredLeadData.property;
          assert.equal(p.propertyType, 'Agricultural Plot');
          assert.equal(p.requiredPlotSize, '2000 sq yd');
          assert.equal(p.purchaseTimeline, 'Within 2 months');
          assert.equal(p.buyingPurpose, 'farming');
        }
      },
      {
        id: 'scen-6-site-visit-unconfirmed',
        transcript: 'Customer: Kya hum Sunday subah 11 baje Bambora Farms site visit ke liye aa sakte hain?',
        aiJson: {
          customer_name: 'Pooja Malhotra',
          site_visit_requested: true,
          preferred_visit_time: 'Sunday 11:00 AM',
          site_visit_confirmed: true, // Upstream AI mistakenly returned true -> MUST be forced false
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Caller requested a site visit on Sunday 11 AM.'
        },
        verify: async (summary, callId) => {
          assert.equal(summary.structuredLeadData.sales.siteVisitRequested, true);
          assert.equal(summary.structuredLeadData.sales.siteVisitConfirmed, false);
          assert.match(summary.callOutcome, /Site Visit Requested/i);
          const appts = await srv.store.listAppointments();
          const created = appts.filter((a) => a.sourceCallId === callId);
          assert.equal(created.length, 1);
          assert.equal(created[0].siteVisitConfirmed, false);
          assert.equal(created[0].status, 'pending_verification');
        }
      },
      {
        id: 'scen-7-human-callback-followup',
        transcript: 'Customer: Legal documents ke baare mein kisi senior human executive se shaam 5 baje callback karwa dijiye.',
        aiJson: {
          customer_name: 'Harish Bansal',
          callback_requested: true,
          preferred_callback_time: '5:00 PM today',
          human_executive_requested: true,
          brochure_requested: true,
          whatsapp_consent: true,
          interest_level: 'NEEDS_HUMAN',
          sentiment: 'Concerned',
          objections: ['Needs legal/title verification before deciding'],
          summary: 'Caller requested a 5 PM callback from a senior advisor for legal details.'
        },
        verify: (summary) => {
          const s = summary.structuredLeadData.sales;
          assert.equal(s.callbackRequested, true);
          assert.equal(s.preferredCallbackDateTime, '5:00 PM today');
          assert.equal(s.humanExecutiveRequested, true);
          assert.equal(s.brochureRequested, true);
          assert.equal(s.whatsappConsent, true);
          assert.ok(summary.pendingTeamActions.some((a) => /callback/i.test(a)));
          assert.ok(summary.pendingTeamActions.some((a) => /senior advisor/i.test(a)));
          assert.ok(summary.pendingTeamActions.some((a) => /brochure/i.test(a)));
        }
      },
      {
        id: 'scen-8-no-budget-discussed',
        transcript: 'Customer: Sirf project ki location aur connectivity ke baare mein general jankari chahiye thi.',
        aiJson: {
          customer_name: 'Kiran Joshi',
          budget: 'not discussed',
          interest_level: 'COLD',
          sentiment: 'Neutral',
          summary: 'Caller asked general questions about location and road connectivity without sharing budget.'
        },
        verify: (summary) => {
          assert.equal(summary.structuredLeadData.property.budgetText, null);
          assert.equal(summary.structuredLeadData.property.budgetMin, null);
          assert.equal(summary.structuredLeadData.property.budgetMax, null);
        }
      },
      {
        id: 'scen-9-budget-revised-mid-call',
        transcript: 'Customer: Pehle 35 lakh socha tha, par ab family ke saath badi plot ke liye 60 lakh tak dekh rahe hain.',
        aiJson: {
          customer_name: 'Vikramaditya Singh',
          budget: '₹60 lakh (revised upward from ₹35 lakh)',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Caller initially considered ₹35 lakh and revised budget upward to ₹60 lakh for a larger family plot.'
        },
        verify: (summary) => {
          const p = summary.structuredLeadData.property;
          assert.equal(p.budgetText, '₹60 lakh (revised upward from ₹35 lakh)');
          assert.ok(p.budgetMax >= 6000000);
        }
      },
      {
        id: 'scen-10-incomplete-transcript',
        transcript: 'Customer: Hello? Awaaz nahi aa rahi...',
        aiJson: {
          customer_name: 'Should Not Use',
          budget: '90 lakh',
          sentiment: 'Positive',
          summary: 'Hallucinated'
        },
        verify: (summary) => {
          assert.equal(summary.analysisStatus, 'Transcript Unavailable');
          assert.equal(summary.sentiment, 'Unavailable');
          assert.equal(summary.interestLevel, 'UNKNOWN');
          assert.equal(summary.structuredLeadData.property.budgetText, null);
          assert.equal(summary.structuredLeadData.property.budgetMin, null);
          assert.equal(summary.structuredLeadData.sales.siteVisitRequested, false);
        }
      }
    ];

    for (let i = 0; i < scenarioDefinitions.length; i += 1) {
      const scen = scenarioDefinitions[i];
      const phone = `+9198200001${String(i).padStart(2, '0')}`;
      const { call } = await srv.store.recordOrUpdateCall({
        callId: scen.id,
        direction: 'inbound',
        channel: 'sarvam_samvaad',
        status: 'completed',
        userPhoneNumber: phone,
        durationSeconds: scen.id === 'scen-10-incomplete-transcript' ? 4 : 95,
        transcriptText: scen.transcript,
        startedAt: new Date().toISOString()
      });

      globalThis.fetch = async (url) => {
        if (String(url).includes('/v1/chat/completions')) {
          return mockSarvamAnalysisResponse(scen.aiJson);
        }
        throw new Error(`Unexpected fetch: ${url}`);
      };

      const res = await generateAndPersistCallSummary({
        config: srv.config,
        store: srv.store,
        call,
        transcriptText: scen.transcript,
        mode: 'direct',
        source: 'sarvam_direct'
      });

      assert.equal(res.ok, true, `Scenario ${scen.id} failed`);
      assert.ok(res.summary);
      await scen.verify(res.summary, call.callId);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('parseIndianBudgetRange handles single values, crore/lakh ranges, and non-budget phrases', () => {
  assert.deepEqual(parseIndianBudgetRange('45 to 50 lakh'), {
    budgetMin: 4500000,
    budgetMax: 5000000,
    budgetCurrency: 'INR',
    budgetText: '45 to 50 lakh'
  });
  const cr = parseIndianBudgetRange('1.2 crore');
  assert.equal(cr.budgetMin, 12000000);
  assert.equal(cr.budgetMax, 12000000);
  const empty = parseIndianBudgetRange('Not discussed');
  assert.equal(empty.budgetText, null);
  assert.equal(empty.budgetMin, null);

  assert.equal(assessTranscriptCompleteness({ transcriptText: '' }).defaultAnalysisStatus, 'Transcript Unavailable');
  assert.equal(
    assessTranscriptCompleteness({ transcriptText: '', expectAsyncTranscript: true, durationSeconds: 30 }).defaultAnalysisStatus,
    'Pending Transcript'
  );
});

test('POST /api/calls/:id/regenerate-summary is idempotent, fetches remote transcript if missing, and logs failures cleanly', async () => {
  const srv = await createTestServer();
  const originalFetch = globalThis.fetch;
  try {
    const adminToken = await getAdminToken(srv.baseUrl);
    const callId = 'call-regen-idempotent-1';
    await srv.store.recordOrUpdateCall({
      callId,
      interactionId: 'int-remote-fetch-1',
      direction: 'inbound',
      channel: 'sarvam_samvaad',
      status: 'completed',
      userPhoneNumber: '+919877665544',
      durationSeconds: 120,
      transcriptText: '' // Initially empty locally
    });

    // 1. Mock remote Sarvam transcript fetch + analysis failure first -> honest Analysis Failed
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(srv.baseUrl)) return originalFetch(url, init);
      if (String(url).includes('/transcripts/int-remote-fetch-1')) {
        return new Response(
          JSON.stringify({
            interaction_transcript: [
              { speaker: 'assistant', text: 'Namaste, Bambora Farms mein swagat hai.' },
              { speaker: 'user', text: 'Mujhe 70 lakh budget mein plot aur Sunday site visit chahiye.' }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (String(url).includes('/v1/chat/completions')) {
        return new Response('Upstream error', { status: 502 });
      }
      return originalFetch(url, init);
    };

    const failRes = await fetch(`${srv.baseUrl}/api/calls/${callId}/regenerate-summary`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'direct', fetchRemoteTranscript: true })
    });
    assert.equal(failRes.status, 502);
    const failJson = await failRes.json();
    assert.equal(failJson.ok, false);
    assert.equal(failJson.callSummary.analysisStatus, 'Analysis Failed');
    assert.equal(failJson.callSummary.retryCount, 1);

    // 2. Retry succeeds -> transitions to Summary Ready cleanly
    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(srv.baseUrl)) return originalFetch(url, init);
      if (String(url).includes('/v1/chat/completions')) {
        return mockSarvamAnalysisResponse({
          customer_name: 'Tarun Mehta',
          budget: '₹70 lakh',
          site_visit_requested: true,
          preferred_visit_time: 'Sunday morning',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Tarun is ready with ₹70 lakh budget and wants a Sunday morning site visit.'
        });
      }
      return originalFetch(url, init);
    };

    const ok1 = await fetch(`${srv.baseUrl}/api/calls/${callId}/regenerate-summary`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'direct', fetchRemoteTranscript: false })
    });
    assert.equal(ok1.status, 200);
    const ok1Json = await ok1.json();
    assert.equal(ok1Json.ok, true);
    assert.equal(ok1Json.callSummary.analysisStatus, 'Summary Ready');
    assert.equal(ok1Json.callSummary.retryCount, 2);

    // 3. Re-running regeneration again creates ZERO duplicate Leads, Calls, or Appointments
    const ok2 = await fetch(`${srv.baseUrl}/api/calls/${callId}/regenerate-summary`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'direct', fetchRemoteTranscript: false })
    });
    assert.equal(ok2.status, 200);

    const appts = await srv.store.listAppointments();
    assert.equal(appts.filter((a) => a.sourceCallId === callId).length, 1);
    const leads = await srv.store.listLeads({ q: '9877665544' });
    assert.equal(leads.length, 1);
    const summaries = await srv.store.listCallSummaries();
    assert.equal(summaries.filter((s) => s.callId === callId).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('PATCH /api/calls/:id/summary-corrections enforces Admin RBAC, preserves originalAiOutput, enforces DNC, and masks agent phones', async () => {
  const srv = await createTestServer();
  const originalFetch = globalThis.fetch;
  try {
    const adminToken = await getAdminToken(srv.baseUrl);
    const managerToken = await createRoleToken(srv.baseUrl, adminToken, 'manager');
    const agentToken = await createRoleToken(srv.baseUrl, adminToken, 'agent');

    const callId = 'call-admin-edit-1';
    const { call } = await srv.store.recordOrUpdateCall({
      callId,
      direction: 'inbound',
      channel: 'sarvam_samvaad',
      status: 'completed',
      userPhoneNumber: '+919911223344',
      durationSeconds: 110,
      transcriptText: 'Customer: Main Delhi se hoon aur Bambora Farms mein 85 lakh ke plot dekh raha hoon.'
    });

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(srv.baseUrl)) return originalFetch(url, init);
      if (String(url).includes('/v1/chat/completions')) {
        return mockSarvamAnalysisResponse({
          customer_name: 'Arvind Gupta',
          customer_location: 'Delhi',
          preferred_property_location: 'Bambora Farms',
          budget: '₹85 lakh',
          whatsapp_consent: true,
          interest_level: 'WARM',
          sentiment: 'Positive',
          summary: 'Original AI summary text.'
        });
      }
      return originalFetch(url, init);
    };

    await generateAndPersistCallSummary({
      config: srv.config,
      store: srv.store,
      call,
      transcriptText: call.transcriptText,
      mode: 'direct'
    });

    // Sales Executive & Manager must be blocked from editing corrections (403)
    const agentAttempt = await fetch(`${srv.baseUrl}/api/calls/${callId}/summary-corrections`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Unauthorized edit', summaryText: 'Tampered' })
    });
    assert.equal(agentAttempt.status, 403);

    const managerAttempt = await fetch(`${srv.baseUrl}/api/calls/${callId}/summary-corrections`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${managerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Manager edit', summaryText: 'Tampered' })
    });
    assert.equal(managerAttempt.status, 403);

    // Sales Executive receives masked phone number in Call Summary & Call Details API
    const agentDetailRes = await fetch(`${srv.baseUrl}/api/calls/${callId}`, {
      headers: { Authorization: `Bearer ${agentToken}` }
    });
    assert.equal(agentDetailRes.status, 200);
    const agentDetail = await agentDetailRes.json();
    assert.notEqual(agentDetail.callSummary.structuredLeadData.customer.phone, '+919911223344');
    assert.match(agentDetail.callSummary.structuredLeadData.customer.phone, /\*+/);

    // Admin updates budget + marks Do Not Call -> DNC forces whatsappConsent=false, preserves originalAiOutput
    const adminEditRes = await fetch(`${srv.baseUrl}/api/calls/${callId}/summary-corrections`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'Caller confirmed ₹95 lakh max and then requested no future calls',
        summaryText: 'Admin corrected summary: Arvind revised budget to ₹95 lakh and opted out (DNC).',
        property: { budgetText: '₹95 lakh' },
        sales: { doNotCall: true, whatsappConsent: true }
      })
    });
    assert.equal(adminEditRes.status, 200);
    const edited = await adminEditRes.json();

    assert.equal(edited.callSummary.adminEdited, true);
    assert.equal(edited.callSummary.summaryText, 'Admin corrected summary: Arvind revised budget to ₹95 lakh and opted out (DNC).');
    assert.equal(edited.callSummary.structuredLeadData.property.budgetMin, 9500000);
    assert.equal(edited.callSummary.structuredLeadData.sales.doNotCall, true);
    assert.equal(edited.callSummary.structuredLeadData.sales.whatsappConsent, false);
    assert.equal(edited.callSummary.interestLevel, 'DO_NOT_CALL');

    // Original AI output remains intact!
    assert.equal(edited.callSummary.originalAiOutput.summaryText, 'Original AI summary text.');
    assert.equal(edited.callSummary.originalAiOutput.structuredLeadData.property.budgetMin, 8500000);
    assert.equal(edited.callSummary.originalAiOutput.structuredLeadData.sales.doNotCall, false);
    assert.equal(edited.callSummary.correctionHistory.length, 1);
    assert.equal(edited.callSummary.correctionHistory[0].reason, 'Caller confirmed ₹95 lakh max and then requested no future calls');

    // Lead profile inherits DNC suppression & new budget
    const leadsRes = await fetch(`${srv.baseUrl}/api/leads/${edited.lead.leadId}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const leadsJson = await leadsRes.json();
    assert.equal(leadsJson.lead.doNotCall, true);
    assert.equal(leadsJson.lead.whatsappConsent, false);
    assert.equal(leadsJson.lead.budgetMax, 9500000);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('CallSummary records migrate cleanly into MongoDB models via migrateLocalJsonWithBackupAndVerify without duplicates', async () => {
  const srv = await createTestServer();
  const originalFetch = globalThis.fetch;
  try {
    const { call } = await srv.store.recordOrUpdateCall({
      callId: 'call-migrate-sum-1',
      direction: 'outbound',
      channel: 'sarvam_samvaad',
      status: 'completed',
      userPhoneNumber: '+919800112233',
      durationSeconds: 78,
      transcriptText: 'Customer: Interested in weekend villa plot at Bambora Farms with 1.1 crore budget.'
    });
    globalThis.fetch = async (url) => {
      if (String(url).includes('/v1/chat/completions')) {
        return mockSarvamAnalysisResponse({
          customer_name: 'Ritu Saxena',
          property_type: 'Villa Plot',
          budget: '₹1.1 crore',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Ritu expressed strong interest with a ₹1.1 crore budget.'
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    await generateAndPersistCallSummary({ config: srv.config, store: srv.store, call, mode: 'direct' });

    const buckets = new Map();
    const makeModel = (key) => {
      buckets.set(key, []);
      return {
        async countDocuments(filter = {}) {
          const rows = buckets.get(key);
          if (!Object.keys(filter).length) return rows.length;
          return rows.filter((r) => Object.entries(filter).every(([k, v]) => r[k] === v)).length;
        },
        findOne(filter = {}) {
          const rows = buckets.get(key);
          const match = rows.find((r) => {
            if (filter.$or) return filter.$or.some((b) => Object.entries(b).every(([k, v]) => r[k] === v));
            return Object.entries(filter).every(([k, v]) => r[k] === v);
          });
          return { lean: async () => (match ? { ...match } : null) };
        },
        async create(doc) {
          const arr = Array.isArray(doc) ? doc : [doc];
          buckets.get(key).push(...arr);
        },
        async updateOne(filter, update, opts) {
          const rows = buckets.get(key);
          const idx = rows.findIndex((r) => {
            if (filter.$or) return filter.$or.some((b) => Object.entries(b).every(([k, v]) => r[k] === v));
            return Object.entries(filter).every(([k, v]) => r[k] === v);
          });
          const nextData = update.$set || update;
          if (idx >= 0) {
            rows[idx] = { ...rows[idx], ...nextData };
          } else if (opts?.upsert) {
            rows.push({ ...nextData });
          }
        }
      };
    };

    const models = new Proxy({}, {
      get(target, prop) {
        if (!target[prop]) target[prop] = makeModel(String(prop));
        return target[prop];
      }
    });

    const firstMigration = await migrateLocalJsonWithBackupAndVerify({
      localFilePath: srv.dataFilePath,
      useExistingConnection: true,
      includeSample: false,
      dryRun: false,
      models,
      backupDir: path.join(srv.tmpDir, 'backups')
    });
    assert.equal(firstMigration.ok, true);
    assert.ok(buckets.get('CallSummary').some((s) => s.callId === 'call-migrate-sum-1'));
    const countAfterFirst = buckets.get('CallSummary').length;

    // Second run stays strictly idempotent (zero duplicate callSummaries)
    const secondMigration = await migrateLocalJsonWithBackupAndVerify({
      localFilePath: srv.dataFilePath,
      useExistingConnection: true,
      includeSample: false,
      dryRun: false,
      models,
      backupDir: path.join(srv.tmpDir, 'backups')
    });
    assert.equal(secondMigration.ok, true);
    assert.equal(buckets.get('CallSummary').length, countAfterFirst);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('POST /api/calls/end-session persists CallSummary, GET /api/calls enriches summaryStatus, and GET /api/leads/:id returns callSummaries', async () => {
  const srv = await createTestServer();
  const originalFetch = globalThis.fetch;
  try {
    const adminToken = await getAdminToken(srv.baseUrl);

    globalThis.fetch = async (url, init) => {
      if (String(url).startsWith(srv.baseUrl)) return originalFetch(url, init);
      if (String(url).includes('/v1/chat/completions')) {
        return mockSarvamAnalysisResponse({
          customer_name: 'Kavita Deshmukh',
          customer_location: 'Pune',
          preferred_property_location: 'Udaipur / Bambora Farms',
          property_type: 'Farmhouse Plot',
          budget: '₹55 lakh',
          required_plot_size: '1500 sq yd',
          site_visit_requested: true,
          preferred_visit_time: 'Next Saturday 10 AM',
          interest_level: 'HOT',
          sentiment: 'Positive',
          summary: 'Kavita from Pune seeks a 1500 sq yd farmhouse plot at Bambora Farms within ₹55 lakh.'
        });
      }
      return originalFetch(url, init);
    };

    const browserRes = await fetch(`${srv.baseUrl}/api/calls/browser-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ direction: 'inbound' })
    });
    assert.equal(browserRes.status, 201);
    const { call: sessionCall } = await browserRes.json();

    await srv.store.recordOrUpdateCall({
      callId: sessionCall.callId,
      userPhoneNumber: '+919822334455'
    });

    const endRes = await fetch(`${srv.baseUrl}/api/calls/end-session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callId: sessionCall.callId,
        direction: 'inbound',
        durationSeconds: 135,
        transcriptText: 'AI Agent: Namaste!\nCustomer: Main Pune se hoon, Udaipur Bambora Farms mein 1500 sq yd farmhouse plot dekh rahi hoon, 55 lakh budget hai aur Saturday 10 AM visit karna chahti hoon.'
      })
    });
    assert.equal(endRes.status, 200);
    const endJson = await endRes.json();
    assert.ok(endJson.call?.callId);
    assert.ok(endJson.callSummary?.summaryId);
    assert.equal(endJson.callSummary.analysisStatus, 'Summary Ready');
    assert.equal(endJson.callSummary.structuredLeadData.customer.customerLocation, 'Pune');
    assert.equal(endJson.callSummary.structuredLeadData.property.preferredPropertyLocation, 'Udaipur / Bambora Farms');
    assert.equal(endJson.callSummary.structuredLeadData.sales.siteVisitConfirmed, false);

    // GET /api/calls includes enriched summaryStatus & sentiment
    const listRes = await fetch(`${srv.baseUrl}/api/calls?q=9822334455`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    const row = listJson.calls.find((c) => c.callId === endJson.call.callId);
    assert.ok(row);
    assert.equal(row.summaryStatus, 'Summary Ready');
    assert.equal(row.sentiment, 'Positive');

    // GET /api/calls/:id/summary serves full CallSummary
    const sumRes = await fetch(`${srv.baseUrl}/api/calls/${endJson.call.callId}/summary`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(sumRes.status, 200);
    const sumJson = await sumRes.json();
    assert.equal(sumJson.callSummary.structuredLeadData.property.budgetMin, 5500000);

    // GET /api/leads/:id returns linked callSummaries & enriched summaryStatus on calls
    if (endJson.leadId) {
      const leadRes = await fetch(`${srv.baseUrl}/api/leads/${endJson.leadId}`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(leadRes.status, 200);
      const leadJson = await leadRes.json();
      assert.ok(Array.isArray(leadJson.callSummaries));
      assert.ok(leadJson.callSummaries.some((s) => s.callId === endJson.call.callId));
      assert.equal(leadJson.calls.find((c) => c.callId === endJson.call.callId)?.summaryStatus, 'Summary Ready');
    }
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});
