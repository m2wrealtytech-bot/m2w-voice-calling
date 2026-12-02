import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { buildVerifiedKnowledgeMarkdown, syncVerifiedKnowledgeBaseToSarvam } from '../src/services/sarvamMcp.js';
import {
  assessWebhookTarget,
  listN8nExecutions,
  listN8nWorkflows,
  normalizeN8nApiBaseUrl,
  provisionMissingN8nWorkflows,
  toggleN8nWorkflowState,
  verifySingleN8nWorkflow
} from '../src/services/n8n.js';

async function createTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-ctrl-'));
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
    sarvamTtsSpeaker: 'simran',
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
    body: JSON.stringify({ name: 'Dashboard Admin', email: 'admin@m2w.local', password: 'StrongTestPassword123!' })
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  return json.token;
}

test('Capability matrix, integrations status, compare-sarvam & mongodb check return honest structured state', async () => {
  const srv = await createTestServer();
  try {
    const token = await setupAdmin(srv.baseUrl);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const capRes = await fetch(`${srv.baseUrl}/api/integrations/capabilities`, { headers });
    const capJson = await capRes.json();
    assert.equal(capRes.status, 200);
    assert.equal(capJson.ok, true);
    assert.ok(Array.isArray(capJson.capabilities));
    assert.ok(capJson.capabilities.some((c) => c.id === 'sarvam_authoring'));
    assert.ok(capJson.capabilities.some((c) => c.id === 'sarvam_kb'));
    assert.ok(capJson.capabilities.some((c) => c.id === 'n8n_automation'));
    assert.ok(capJson.capabilities.some((c) => c.id === 'mongodb_atlas'));

    const statusRes = await fetch(`${srv.baseUrl}/api/integrations/status`, { headers });
    const statusJson = await statusRes.json();
    assert.equal(statusRes.status, 200);
    assert.equal(statusJson.n8n.apiConfigured, false);
    assert.ok(Array.isArray(statusJson.capabilities));

    const agentsRes = await fetch(`${srv.baseUrl}/api/agents`, { headers });
    const { agents } = await agentsRes.json();
    const primary = agents[0];
    const versRes = await fetch(`${srv.baseUrl}/api/agents/${primary.agentId}/versions`, { headers });
    const { versions } = await versRes.json();
    const targetVer = versions[0];

    const cmpRes = await fetch(`${srv.baseUrl}/api/agents/${primary.agentId}/versions/${targetVer.versionId}/compare-sarvam`, { headers });
    const cmpJson = await cmpRes.json();
    assert.equal(cmpRes.status, 200);
    assert.equal(cmpJson.connected, false);
    assert.equal(cmpJson.requiresSarvamSso, true);
    assert.ok(Array.isArray(cmpJson.diffs));
    assert.ok(cmpJson.diffs.some((d) => d.key === 'inboundGreeting'));

    const mongoRes = await fetch(`${srv.baseUrl}/api/integrations/check-mongodb`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    const mongoJson = await mongoRes.json();
    assert.equal(mongoRes.status, 400);
    assert.equal(mongoJson.ok, false);
  } finally {
    await srv.close();
  }
});

test('buildVerifiedKnowledgeMarkdown excludes unverified/disputed claims and syncVerifiedKnowledgeBaseToSarvam uploads approved facts only', async () => {
  const items = [
    {
      itemId: 'kb-1',
      category: 'location',
      title: 'Bambora Farms Location',
      claim: 'Located near Bambora towards Udaipur corridor.',
      sourceReference: 'Approved Brochure p.1',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    },
    {
      itemId: 'kb-2',
      category: 'pricing',
      title: 'Unverified Discount Rumor',
      claim: 'Rs 999 per sq yard special offer',
      verificationStatus: 'unverified',
      allowedToStateOnCall: false
    },
    {
      itemId: 'kb-3',
      category: 'legal',
      title: 'Quarantined Technical Snippet',
      claim: 'Webhook endpoint JSON status',
      verificationStatus: 'quarantined',
      allowedToStateOnCall: false
    }
  ];

  const doc = buildVerifiedKnowledgeMarkdown({ projectName: 'Bambora Farms', knowledgeItems: items });
  assert.equal(doc.verifiedCount, 1);
  assert.equal(doc.excludedCount, 2);
  assert.match(doc.markdown, /Bambora Farms Location/);
  assert.doesNotMatch(doc.markdown, /999 per sq yard/);
  assert.doesNotMatch(doc.markdown, /Webhook endpoint/);

  // Exercise full sync flow cleanly against mocked Sarvam MCP + presigned upload endpoint
  let uploadedBody = '';
  let attachedKbId = '';
  const fakeFetch = async (url, init = {}) => {
    if (String(url).startsWith('https://upload.example.test/')) {
      uploadedBody = Buffer.isBuffer(init.body) ? init.body.toString('utf8') : String(init.body || '');
      return { ok: true, status: 200, text: async () => '' };
    }
    const rpc = JSON.parse(init.body || '{}');
    if (rpc.method === 'initialize') {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json'], ['mcp-session-id', 'sess-kb-1']]),
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26' } })
      };
    }
    if (rpc.method === 'notifications/initialized') {
      return { ok: true, status: 202, headers: new Map(), text: async () => '' };
    }
    if (rpc.method === 'tools/list') {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        text: async () => JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'agents' },
              { name: 'knowledge_base' },
              { name: 'configure_kb' },
              { name: 'kb_file_upload_begin' },
              { name: 'kb_file_upload_commit' }
            ]
          }
        })
      };
    }
    const name = rpc.params?.name;
    const args = rpc.params?.arguments || {};
    let payload = {};
    if (name === 'agents' && args.operation === 'get') {
      payload = { app_id: 'M2w-real-es-1ca006c2-df81', agent_name: 'Bambora Farms Sales Agent', knowledge_bases: [] };
    } else if (name === 'knowledge_base' && args.operation === 'list') {
      payload = { items: [] };
    } else if (name === 'configure_kb') {
      payload = { kb_id: 'kb-sarvam-101', name: args.name };
    } else if (name === 'kb_file_upload_begin') {
      payload = {
        duplicate: false,
        file_id: 'file-sarvam-55',
        upload_url: 'https://upload.example.test/presigned',
        method: 'PUT',
        upload_token: 'tok-999'
      };
    } else if (name === 'kb_file_upload_commit') {
      payload = { file_id: 'file-sarvam-55', status: 'processing' };
    } else if (name === 'knowledge_base' && args.operation === 'get_file') {
      payload = { file_id: 'file-sarvam-55', status: 'ready' };
    } else if (name === 'knowledge_base' && args.operation === 'attach') {
      attachedKbId = args.params?.kb_id || '';
      payload = { attached: true, kb_id: attachedKbId };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      text: async () => JSON.stringify({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }] }
      })
    };
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  try {
    const syncRes = await syncVerifiedKnowledgeBaseToSarvam({
      config: { sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents', samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81' },
      accessToken: 'oauth-test-token-123',
      appId: 'M2w-real-es-1ca006c2-df81',
      knowledgeItems: items,
      attachToAgent: true,
      fetchFn: fakeFetch
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.kbId, 'kb-sarvam-101');
    assert.equal(syncRes.fileStatus, 'ready');
    assert.equal(syncRes.attached, true);
    assert.equal(attachedKbId, 'kb-sarvam-101');
    assert.match(uploadedBody, /Bambora Farms Location/);
    assert.doesNotMatch(uploadedBody, /999 per sq yard/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('n8n REST workflow listing, toggle & executions work accurately and report missing API creds honestly', async () => {
  const srv = await createTestServer();
  try {
    const token = await setupAdmin(srv.baseUrl);
    const res = await fetch(`${srv.baseUrl}/api/n8n/workflows`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.equal(json.ok, false);
    assert.equal(json.apiConfigured, false);
    assert.equal(json.code, 'N8N_API_NOT_CONFIGURED');
  } finally {
    await srv.close();
  }

  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method });
    if (String(url).includes('/api/v1/workflows?limit=50')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: 'wf-1', name: 'Call Ended CRM Sync', active: true }] })
      };
    }
    if (String(url).includes('/api/v1/workflows/wf-1/deactivate')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id: 'wf-1', name: 'Call Ended CRM Sync', active: false } })
      };
    }
    if (String(url).includes('/api/v1/executions?limit=15')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: [{ id: 'ex-10', workflowId: 'wf-1', status: 'success', startedAt: '2026-11-14T05:00:00Z' }] })
      };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const n8nConfig = { n8nApiUrl: 'http://localhost:5678/api/v1', n8nApiKey: 'n8n-secret-key' };
  const wfs = await listN8nWorkflows({ config: n8nConfig, fetchFn: mockFetch });
  assert.equal(wfs.ok, true);
  assert.equal(wfs.workflows[0].name, 'Call Ended CRM Sync');

  const toggled = await toggleN8nWorkflowState({ config: n8nConfig, workflowId: 'wf-1', active: false, fetchFn: mockFetch });
  assert.equal(toggled.ok, true);
  assert.equal(toggled.workflow.active, false);

  const execs = await listN8nExecutions({ config: n8nConfig, limit: 15, fetchFn: mockFetch });
  assert.equal(execs.ok, true);
  assert.equal(execs.executions[0].status, 'success');
  assert.ok(calls.some((c) => c.url.endsWith('/api/v1/workflows/wf-1/deactivate') && c.method === 'POST'));
});

test('normalizeN8nApiBaseUrl normalizes host-only and /api/v1 root URLs, and provisionMissingN8nWorkflows creates only missing workflows', async () => {
  assert.equal(normalizeN8nApiBaseUrl('https://m2wrealty.app.n8n.cloud'), 'https://m2wrealty.app.n8n.cloud');
  assert.equal(normalizeN8nApiBaseUrl('https://m2wrealty.app.n8n.cloud/'), 'https://m2wrealty.app.n8n.cloud');
  assert.equal(normalizeN8nApiBaseUrl('https://m2wrealty.app.n8n.cloud/api/v1'), 'https://m2wrealty.app.n8n.cloud');
  assert.equal(normalizeN8nApiBaseUrl('https://m2wrealty.app.n8n.cloud/api/v1/workflows'), 'https://m2wrealty.app.n8n.cloud');

  const createdWorkflows = [];
  const activatedIds = [];
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === 'https://m2wrealty.app.n8n.cloud/api/v1/workflows?limit=50' && init.method === 'GET') {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [
              {
                id: 'existing-call-wf',
                name: 'M2W Realty | Sarvam AI Call Transcript to Lead Analysis',
                active: true,
                nodes: [
                  {
                    type: 'n8n-nodes-base.webhook',
                    name: 'Call Completed Webhook',
                    parameters: { httpMethod: 'POST', path: 'm2w-realty-call-ended' }
                  }
                ]
              }
            ]
          })
      };
    }
    if (u === 'https://m2wrealty.app.n8n.cloud/api/v1/workflows' && init.method === 'POST') {
      const parsedBody = JSON.parse(init.body);
      const id = `new-wf-${createdWorkflows.length + 1}`;
      createdWorkflows.push({ id, name: parsedBody.name });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id, name: parsedBody.name, active: false } })
      };
    }
    if (u.includes('/activate') && init.method === 'POST') {
      const id = u.split('/workflows/')[1].split('/')[0];
      activatedIds.push(id);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ data: { id, active: true } })
      };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };

  const cfg = {
    n8nApiUrl: 'https://m2wrealty.app.n8n.cloud/api/v1',
    n8nApiKey: 'test-n8n-api-key'
  };
  const syncRes = await provisionMissingN8nWorkflows({ config: cfg, activate: true, fetchFn: mockFetch });
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.matched.length, 1);
  assert.equal(syncRes.matched[0].id, 'existing-call-wf');
  assert.equal(syncRes.created.length, 3);
  assert.equal(activatedIds.length, 3);

  // Verify runtime assessment flags HTTP 404 unregistered webhook as setup_required
  const inactiveAssessment = assessWebhookTarget(
    'https://m2wrealty.app.n8n.cloud/webhook/m2w-realty-lead-followup',
    true,
    'N8N_FOLLOWUP_WEBHOOK_URL',
    {
      verified: false,
      executionState: 'workflow_not_active',
      httpStatus: 404,
      checkedAt: '2026-11-15T00:00:00Z',
      lastError: 'The requested webhook "POST m2w-realty-lead-followup" is not registered.'
    }
  );
  assert.equal(inactiveAssessment.configured, true);
  assert.equal(inactiveAssessment.usable, false);
  assert.equal(inactiveAssessment.verified, false);
  assert.equal(inactiveAssessment.status, 'setup_required');

  const verifiedAssessment = assessWebhookTarget(
    'https://m2wrealty.app.n8n.cloud/webhook/m2w-realty-call-ended',
    true,
    'N8N_WEBHOOK_URL',
    {
      verified: true,
      executionState: 'workflow_completed',
      httpStatus: 200,
      checkedAt: '2026-11-15T00:00:00Z',
      responseSummary: 'Sarvam AI analysis verified'
    }
  );
  assert.equal(verifiedAssessment.usable, true);
  assert.equal(verifiedAssessment.verified, true);
  assert.equal(verifiedAssessment.status, 'verified');
});


