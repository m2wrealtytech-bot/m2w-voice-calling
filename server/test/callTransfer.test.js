import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { Models } from '../src/db/models.js';
import { migrateStateToModels } from '../src/db/migrateLocalToMongo.js';
import { assessCallTransferFromPayload, buildHumanTransferPromptBlock } from '../src/services/callTransfer.js';
import { syncHumanTransferWithSarvam } from '../src/services/scriptLifecycle.js';
import { ingestSamvaadInteraction, mapSarvamAnalyticsItem, normalizeSarvamForwardedCallsPayload } from '../src/services/samvaad.js';
import { buildNonDestructiveConfigureArgs, extractExistingAgentSummary, syncHumanTransferToSarvamViaMcp, verifySarvamDraftViaMcp } from '../src/services/sarvamMcp.js';

async function createTransferTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-transfer-test-'));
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
    businessHoursStart: '09:00',
    businessHoursEnd: '20:30',
    businessTimezone: 'Asia/Kolkata',
    dataFilePath,
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { app, httpServer } = createApp({ config, store, queueManager });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  async function req(method, urlPath, body = null, headers = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      },
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  }

  async function close() {
    await new Promise((resolve) => httpServer.close(resolve));
    await queueManager.close().catch(() => {});
    await store.close().catch(() => {});
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  return { baseUrl, config, store, req, close };
}

function samvaadHeaders(secret) {
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return {
    'X-Samvaad-Secret': secret,
    'X-Samvaad-Timestamp': ts,
    'X-Samvaad-Nonce': nonce
  };
}

test('CallTransfer assessor handles all 5 scenarios honestly without fabricating Connected', () => {
  // Scenario A: Explicit request -> CALL_TRANSFER without bridge confirmation => NOT Connected
  const scA = assessCallTransferFromPayload({
    payload: {
      interaction_id: 'int-a',
      ended_by: 'CALL_TRANSFER',
      failure_reason: 'NO_FAILURE_REASON'
    },
    turns: [
      { speaker: 'customer', text: 'Please connect me to a human advisor right now.' },
      { speaker: 'ai', text: 'Zaroor, main aapko executive se connect kar rahi hoon.' }
    ],
    fullText: 'customer: Please connect me to a human advisor right now.\nai: Zaroor, main aapko executive se connect kar rahi hoon.'
  });
  assert.equal(scA.transferRequested, true);
  assert.equal(scA.transferStatus, 'status_not_confirmed');
  assert.equal(scA.callbackRequired, true);
  assert.notEqual(scA.transferStatus, 'connected_to_executive');

  // Scenario B: Explicit executive connection confirmed in forwarded leg => Connected
  const scB = assessCallTransferFromPayload({
    payload: {
      interaction_id: 'int-b-fwd',
      parent_interaction_id: 'int-a',
      is_forwarded_call: true,
      status: 'completed',
      duration: 74,
      user_phone_number: '+919876500011'
    }
  });
  assert.equal(scB.transferRequested, true);
  assert.equal(scB.isForwardedLeg, true);
  assert.equal(scB.parentInteractionId, 'int-a');
  assert.equal(scB.transferStatus, 'connected_to_executive');
  assert.equal(scB.callbackRequired, false);

  // Scenario C: Unanswered / failed transfer
  const scC = assessCallTransferFromPayload({
    payload: {
      interaction_id: 'int-c',
      ended_by: 'CALL_TRANSFER',
      transfer_status: 'no_answer'
    }
  });
  assert.equal(scC.transferStatus, 'no_answer');
  assert.equal(scC.callbackRequired, true);

  // Scenario D: Normal Bambora Farms enquiry -> No unnecessary transfer
  const scD = assessCallTransferFromPayload({
    payload: {
      interaction_id: 'int-d',
      ended_by: 'USER_ENDS',
      failure_reason: 'NO_FAILURE_REASON'
    },
    fullText: 'customer: Bambora Farms Udaipur se kitni door hai?\nai: Bambora Farms Udaipur ke paas hai.'
  });
  assert.equal(scD.transferRequested, false);

  // Prompt block enforces `call tool:call_transfer` when active & never invents exact timing
  const promptOn = buildHumanTransferPromptBlock({
    humanTransferConfig: { enabled: true, triggers: ['explicit_request', 'pricing_legal_negotiation'] }
  });
  assert.match(promptOn, /call tool:call_transfer/);
  assert.match(promptOn, /never invent an exact callback time/i);

  const promptOff = buildHumanTransferPromptBlock({ humanTransferConfig: { enabled: false } });
  assert.match(promptOff, /NOT active|NOT enabled/i);
});

test('native transfer readiness requires an executable tool binding and the canonical Sarvam tool reference', () => {
  const remoteAgent = {
    id: 'existing-agent',
    config: { llm_config: { agent_config: { global_tool_names: ['call_transfer'] } } },
    call_handling: {
      call_transfer_config: {
        type: 'blind',
        destination: { type: 'phone', phone_number: { type: 'static', value: '+919876500011' } }
      }
    },
    system_prompt: 'Acknowledge briefly and immediately invoke call tool:call_transfer using the saved destination.',
    tools: [{ id: 'core:call_transfer', name: 'call_transfer', tool_kind: 'core', enabled: false }]
  };

  // Real successful Sarvam transfers can report registry enabled=false. The
  // executable global/state config is the native binding, not that registry flag.
  const linked = extractExistingAgentSummary(remoteAgent);
  assert.equal(linked.callTransfer.configured, true);
  assert.equal(linked.globalToolNames.includes('call_transfer'), true);
  assert.equal(linked.promptHasCallTransfer, true);
  assert.equal(linked.nativeCallTransferRegistryEnabled, false);
  assert.equal(linked.nativeCallTransferToolEnabled, true);
  assert.equal(linked.hasNativeCallTransferTool, true);

  const missing = extractExistingAgentSummary({ ...remoteAgent, config: {}, tools: [] });
  assert.equal(missing.nativeCallTransferToolEnabled, null);
  assert.equal(missing.hasNativeCallTransferTool, false);
  const disabled = extractExistingAgentSummary({
    ...remoteAgent,
    config: { llm_config: { agent_config: { global_tool_names: [] } } },
    tools: [{ ...remoteAgent.tools[0], enabled: true }]
  });
  assert.equal(disabled.hasNativeCallTransferTool, false);
  assert.equal(disabled.nativeCallTransferToolEnabled, false);

  const stateLinked = extractExistingAgentSummary({
    ...remoteAgent,
    config: { llm_config: { agent_config: { global_tool_names: [], states: { start: { tool_names: ['call_transfer'] } } } } }
  });
  assert.equal(stateLinked.hasNativeCallTransferTool, true);

  const customTool = extractExistingAgentSummary({
    ...remoteAgent,
    config: {},
    tools: [{ name: 'call_transfer', tool_kind: 'http', enabled: true }]
  });
  assert.equal(customTool.hasNativeCallTransferTool, false);
  for (const text of [
    'I will transfer you now.', '@call_transfer', 'call tool: call_transfer',
    'call tool:call_transfer_wrong', 'call tool:call_transfer)', 'call tool:call_transfer.'
  ]) {
    assert.equal(extractExistingAgentSummary({ ...remoteAgent, system_prompt: text }).promptHasCallTransfer, false);
  }
});

test('transfer-only prompt edits preserve sales sections after headings at every Markdown depth', () => {
  const transferBlock = '## LIVE HUMAN CALL TRANSFER RULES\nImmediately invoke call tool:call_transfer';
  for (let depth = 1; depth <= 6; depth += 1) {
    const salesSections = `${'#'.repeat(depth)} PROPERTY KNOWLEDGE UPDATES\nExisting approved property facts.\n\n### MAIN SALES SCRIPT\nComplete existing sales script.\n\n### BRAND PRONUNCIATION\nExisting pronunciation instructions.`;
    const originalPrompt = `Existing agent persona.\n\n## LIVE HUMAN CALL TRANSFER RULES\nOld transfer instructions.\n\n${salesSections}`;
    const { configureArgs } = buildNonDestructiveConfigureArgs({
      existingAgent: {
        id: 'existing-agent',
        system_prompt: originalPrompt,
        call_handling: { call_transfer_config: null }
      },
      configureTool: { inputSchema: { properties: { agent_id: {}, config: {}, prompt_edits: {} } } },
      authoringBundle: {
        humanTransferSyncOnly: true,
        humanTransferPromptBlock: transferBlock,
        mcpConfigureAgentArgs: { app_id: 'existing-agent' }
      }
    });
    assert.equal(configureArgs.prompt_edits.length, 1);
    const edit = configureArgs.prompt_edits[0];
    const nextPrompt = originalPrompt.replace(edit.old_text, edit.new_text);
    assert.equal(nextPrompt, `Existing agent persona.\n\n${transferBlock}\n\n${salesSections}`);
    assert.equal(configureArgs.config, undefined);
    assert.equal(configureArgs.tools, undefined);
  }
});

test('Sarvam MCP v2 verifies native transfer enablement and syncs safely without committing live or overwriting prompt', async () => {
  const mcpCalls = [];
  let draftPrompt = 'Existing Sarvam prompt section about Bambora Farms.';
  let draftTransferCfg = null;
  let forceNativeTransferUnlinked = false;

  const mockMcp = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mock-sess-1' });

    if (body.method === 'initialize') {
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05' } }));
    }
    if (body.method === 'tools/list') {
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'agents',
              inputSchema: {
                properties: {
                  operation: { enum: ['list', 'get', 'commit'] },
                  id: { type: 'string' },
                  params: { type: 'object' }
                }
              }
            },
            {
              name: 'configure_agent',
              inputSchema: {
                properties: {
                  agent_id: { type: 'string' },
                  config: { type: 'object' },
                  prompt_edits: { type: 'array' },
                  prompt_append: { type: 'string' },
                  prompt_scope: { type: 'string' },
                  expected_prompt_sha: { type: 'string' },
                  dry_run: { type: 'boolean' }
                }
              }
            }
          ]
        }
      }));
    }
    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params || {};
      mcpCalls.push({ name, args });

      if (name === 'agents' && args.operation === 'get') {
        assert.ok(!args.params?.include?.includes('tools'), 'Must NEVER request forbidden tools include');
        if (args.params?.app_version === 2) {
          return res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              structuredContent: {
                id: 'M2w-real-es-1ca006c2-df81',
                call_handling: { call_transfer_config: null },
                prompt_text: { initial_state_name: 'start', states: { start: { instructions: 'v2 prompt', prompt_sha: 'sha-v2' } } }
              }
            }
          }));
        }
        return res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            structuredContent: {
              id: 'M2w-real-es-1ca006c2-df81',
              call_handling: { call_transfer_config: draftTransferCfg },
              config: { llm_config: { agent_config: { global_tool_names: draftTransferCfg && !forceNativeTransferUnlinked ? ['call_transfer'] : [] } } },
              tools: [{ id: 'core:call_transfer', name: 'call_transfer', tool_kind: 'core', enabled: false }],
              versions: [
                { app_version: 3, status: 'draft' },
                { app_version: 2, status: 'committed' }
              ],
              prompt_text: {
                initial_state_name: 'start',
                states: {
                  start: {
                    instructions: draftPrompt,
                    prompt_sha: 'sha-v3-initial'
                  }
                }
              },
              actions_available: ['commit']
            }
          }
        }));
      }

      if (name === 'configure_agent') {
        if (args.config?.interaction_config && 'call_transfer_config' in args.config.interaction_config) {
          draftTransferCfg = args.config.interaction_config.call_transfer_config;
        }
        if (args.prompt_append) {
          draftPrompt = `${draftPrompt}\n\n${args.prompt_append}`;
        }
        return res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { structuredContent: { ok: true, id: args.agent_id } }
        }));
      }
    }
    return res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
  });

  await new Promise((resolve) => mockMcp.listen(0, '127.0.0.1', resolve));
  const mcpPort = mockMcp.address().port;
  const ctx = await createTransferTestServer({
    sarvamMcpUrl: `http://127.0.0.1:${mcpPort}/mcp`
  });

  try {
    await ctx.store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'sarvam_oauth_pkce',
        accessToken: 'mock-oauth-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      }
    });
    const agent = await ctx.store.getAgent();
    await ctx.store.updateAgent(agent.agentId, {
      sarvamAppId: 'previous-sarvam-agent',
      humanTransferConfig: {
        enabled: true,
        triggers: ['explicit_request', 'pricing_legal_negotiation'],
        destinationType: 'phone',
        executiveName: 'Rajesh Advisor',
        executivePhone: '+919876500011',
        availabilityHours: '09:30 - 19:00 IST (Mon-Sun)',
        unansweredBehavior: 'callback_task_and_notify',
        callbackOption: 'offer_human_callback',
        transferMode: 'blind',
        syncStatus: 'local_saved'
      }
    });

    const syncRes = await syncHumanTransferWithSarvam({
      store: ctx.store,
      config: ctx.config,
      agentId: agent.agentId,
      user: { role: 'admin', email: 'admin@m2w.local' }
    });

    assert.equal(syncRes.ok, true, syncRes.error || 'expected syncRes.ok === true');
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.state.config.syncStatus, 'synced_to_sarvam');
    assert.equal(syncRes.state.sarvamStatus.appId, ctx.config.samvaadExpectedAppId);
    assert.equal(mcpCalls.find((call) => call.name === 'configure_agent').args.agent_id, ctx.config.samvaadExpectedAppId);
    assert.equal(syncRes.state.sarvamStatus.draftConfigured, true);
    assert.equal(syncRes.state.sarvamStatus.draftDestination, '+919876500011');
    assert.equal(syncRes.state.sarvamStatus.draftPromptHasCallTransfer, true);
    assert.equal(syncRes.draftVerification.callTransferToolMatched, true);
    assert.equal(syncRes.draftVerification.callTransferPromptReferenceMatched, true);
    assert.equal(syncRes.draftVerification.nativeCallTransferToolEnabled, true);
    // Live v2 remains safely untouched until explicitly published
    assert.equal(syncRes.state.sarvamStatus.liveConfigured, false);
    assert.equal(syncRes.state.sarvamStatus.liveVersionNumber, 2);

    // Original prompt text preserved and NO silent commit invoked
    assert.ok(draftPrompt.includes('Existing Sarvam prompt section about Bambora Farms.'));
    assert.ok(draftPrompt.includes('call tool:call_transfer'));
    assert.equal(mcpCalls.some((c) => c.name === 'agents' && c.args.operation === 'commit'), false);

    // Keeping the first 80 characters and native binding must never hide lost
    // sales content in a readback. The entire saved prompt must match.
    const fullSavedPrompt = `${draftPrompt}\n\n### MAIN SALES SCRIPT\nComplete approved sales script tail.`;
    const verificationBundle = {
      sanitizedForStorage: { sarvamAppId: agent.sarvamAppId || ctx.config.samvaadExpectedAppId },
      mcpConfigureAgentArgs: { system_prompt: fullSavedPrompt }
    };
    const truncatedReadback = await verifySarvamDraftViaMcp({
      config: ctx.config,
      store: ctx.store,
      authoringBundle: verificationBundle
    });
    assert.equal(truncatedReadback.draftVerification.callTransferToolMatched, true);
    assert.equal(truncatedReadback.draftVerification.callTransferPromptReferenceMatched, true);
    assert.equal(truncatedReadback.draftVerification.promptMatched, false);
    assert.equal(truncatedReadback.draftVerification.verified, false);
    draftPrompt = fullSavedPrompt;
    const fullReadback = await verifySarvamDraftViaMcp({
      config: ctx.config,
      store: ctx.store,
      authoringBundle: verificationBundle
    });
    assert.equal(fullReadback.draftVerification.promptMatched, true);
    assert.equal(fullReadback.draftVerification.verified, true);

    // A destination and transfer instructions alone cannot imply native binding.
    forceNativeTransferUnlinked = true;
    const savedAgent = await ctx.store.getAgent(agent.agentId);
    const disabledReadback = await syncHumanTransferToSarvamViaMcp({
      config: ctx.config,
      store: ctx.store,
      agent: savedAgent,
      transferConfig: savedAgent.humanTransferConfig,
      humanTransferPromptBlock: buildHumanTransferPromptBlock(savedAgent)
    });
    assert.equal(disabledReadback.ok, true);
    assert.equal(disabledReadback.draftVerification.callTransferMatched, true);
    assert.equal(disabledReadback.draftVerification.promptHasCallTransfer, true);
    assert.equal(disabledReadback.draftVerification.callTransferToolMatched, false);
    assert.equal(disabledReadback.draftVerification.verified, false);
    assert.equal(mcpCalls.some((c) => c.name === 'agents' && c.args.operation === 'commit'), false);
    assert.equal(mcpCalls.some((c) => !['agents', 'configure_agent'].includes(c.name)), false);
  } finally {
    await ctx.close();
    await new Promise((resolve) => mockMcp.close(resolve));
  }
});

test('E2E RBAC destination control, safe readiness test, webhook + forwarded leg reconciliation, idempotency, analytics, and notifications', async () => {
  const n8nReceived = [];
  const mockN8n = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    n8nReceived.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => mockN8n.listen(0, '127.0.0.1', resolve));
  const n8nPort = mockN8n.address().port;

  const ctx = await createTransferTestServer({
    n8nFollowupWebhookUrl: `http://127.0.0.1:${n8nPort}/followup`
  });

  try {
    // 1. Setup Admin + Manager + Agent users
    const setupRes = await ctx.req('POST', '/api/auth/setup', {
      name: 'Owner Admin',
      email: 'admin@m2wrealty.in',
      password: 'Password123!'
    });
    assert.equal(setupRes.status, 201);
    const adminHeaders = { Authorization: `Bearer ${setupRes.json.token}` };

    await ctx.req('POST', '/api/auth/users', {
      name: 'Sales Manager',
      email: 'manager@m2wrealty.in',
      password: 'Password123!',
      role: 'manager'
    }, adminHeaders);
    const mgrLogin = await ctx.req('POST', '/api/auth/login', {
      email: 'manager@m2wrealty.in',
      password: 'Password123!'
    });
    const mgrHeaders = { Authorization: `Bearer ${mgrLogin.json.token}` };

    await ctx.req('POST', '/api/auth/users', {
      name: 'Sales Rep',
      email: 'agent@m2wrealty.in',
      password: 'Password123!',
      role: 'agent'
    }, adminHeaders);
    const agentLogin = await ctx.req('POST', '/api/auth/login', {
      email: 'agent@m2wrealty.in',
      password: 'Password123!'
    });
    const agentHeaders = { Authorization: `Bearer ${agentLogin.json.token}` };

    // 2. Admin saves invalid phone -> rejected; valid E.164 -> saved locally cleanly (not synced yet)
    const badSave = await ctx.req('PUT', '/api/agents/agent-bambora-sales/human-transfer', {
      enabled: true,
      executivePhone: '9876500011'
    }, adminHeaders);
    assert.equal(badSave.status, 400);

    const goodSave = await ctx.req('PUT', '/api/agents/agent-bambora-sales/human-transfer', {
      enabled: true,
      triggers: ['explicit_request', 'pricing_legal_negotiation', 'ready_site_visit'],
      executiveName: 'Senior Advisor Vikram',
      executivePhone: '+919876500011',
      availabilityHours: '09:30 - 19:00 IST (Mon-Sun)',
      unansweredBehavior: 'callback_task_and_notify'
    }, adminHeaders);
    assert.equal(goodSave.status, 200);
    assert.equal(goodSave.json.config.enabled, true);
    assert.equal(goodSave.json.config.executivePhone, '+919876500011');
    assert.equal(goodSave.json.config.syncStatus, 'local_saved');

    // 3. RBAC enforcement: Agent blocked on PUT (403); Manager blocked on destination phone (403) but can view masked phone
    const agentBlocked = await ctx.req('PUT', '/api/agents/agent-bambora-sales/human-transfer', {
      availabilityHours: '10:00 - 18:00'
    }, agentHeaders);
    assert.equal(agentBlocked.status, 403);

    const mgrPhoneBlocked = await ctx.req('PUT', '/api/agents/agent-bambora-sales/human-transfer', {
      executivePhone: '+919999999999'
    }, mgrHeaders);
    assert.equal(mgrPhoneBlocked.status, 403);

    const mgrLegacyBlocked = await ctx.req('PATCH', '/api/agents/agent-bambora-sales', {
      fallbackPhone: '+919999999999'
    }, mgrHeaders);
    assert.equal(mgrLegacyBlocked.status, 403);

    const agentView = await ctx.req('GET', '/api/agents/agent-bambora-sales/human-transfer', null, agentHeaders);
    assert.equal(agentView.status, 200);
    assert.ok(agentView.json.config.executivePhone.includes('*'), 'Executive phone must be masked for agent role');

    // 4. Safe non-calling Readiness Check
    const testRes = await ctx.req('POST', '/api/agents/agent-bambora-sales/human-transfer/test', {
      confirmLiveTestCall: false,
      scenario: 'explicit_human_request'
    }, adminHeaders);
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json.safeDryRunOnly, true);
    assert.ok(Array.isArray(testRes.json.checks) && testRes.json.checks.length >= 4);

    // 5. Webhook Scenario A + B: Main call ends with CALL_TRANSFER -> status_not_confirmed first, then forwarded leg confirms executive answered
    const w1 = await ctx.req('POST', '/api/webhooks/samvaad', {
      app_id: ctx.config.samvaadExpectedAppId,
      deployment_id: ctx.config.samvaadExpectedDeploymentId,
      interaction_id: 'int-live-tx-1',
      status: 'completed',
      ended_by: 'CALL_TRANSFER',
      failure_reason: 'NO_FAILURE_REASON',
      user_phone_number: '+919811112222',
      agent_phone_number: '+917971414478',
      duration: 95,
      direction: 'inbound',
      interaction_transcript: [
        { role: 'user', text: 'Please connect me to a senior real estate executive for verified pricing.' },
        { role: 'agent', text: 'Zaroor, main aapko humare senior advisor se connect kar rahi hoon.' }
      ],
      final_agent_variables: { customer_name: 'Rohan Mehta', budget: '90 Lakhs' }
    }, samvaadHeaders(ctx.config.samvaadWebhookSecret));
    assert.equal(w1.status, 200);
    assert.equal(w1.json.transfer?.transferStatus, 'status_not_confirmed');
    assert.equal(w1.json.transfer?.callbackRequired, true);

    // Forwarded executive leg confirms connected!
    const w1Fwd = await ctx.req('POST', '/api/webhooks/samvaad', {
      app_id: ctx.config.samvaadExpectedAppId,
      deployment_id: ctx.config.samvaadExpectedDeploymentId,
      interaction_id: 'int-live-tx-1-fwd',
      parent_interaction_id: 'int-live-tx-1',
      is_forwarded_call: true,
      status: 'completed',
      duration: 120,
      user_phone_number: '+919876500011',
      agent_phone_number: '+917971414478'
    }, samvaadHeaders(ctx.config.samvaadWebhookSecret));
    assert.equal(w1Fwd.status, 200);
    assert.equal(w1Fwd.json.forwardedLegReconciled, true);
    assert.equal(w1Fwd.json.transfer?.transferStatus, 'connected_to_executive');
    assert.equal(w1Fwd.json.transfer?.callbackRequired, false);
    assert.equal(w1Fwd.json.call?.userPhoneNumber, '+919811112222', 'Must never overwrite caller phone with executive phone');

    // 6. Webhook Scenario C + E: Outbound transfer unanswered -> notification + ONE n8n alert (no duplicate!)
    const w2 = await ctx.req('POST', '/api/webhooks/samvaad', {
      app_id: ctx.config.samvaadExpectedAppId,
      deployment_id: ctx.config.samvaadExpectedDeploymentId,
      interaction_id: 'int-out-tx-2',
      attempt_id: 'att-out-2',
      status: 'completed',
      ended_by: 'CALL_TRANSFER',
      transfer_status: 'no_answer',
      user_phone_number: '+919833334444',
      agent_phone_number: '+917971414478',
      duration: 68,
      direction: 'outbound',
      interaction_transcript: [
        { role: 'user', text: 'Site visit finalize karni hai, senior manager se baat karao.' },
        { role: 'agent', text: 'Main aapko abhi senior advisor se connect kar rahi hoon.' }
      ],
      final_agent_variables: { customer_name: 'Neha Verma' }
    }, samvaadHeaders(ctx.config.samvaadWebhookSecret));
    assert.equal(w2.status, 200);
    assert.equal(w2.json.transfer?.transferStatus, 'no_answer');
    assert.equal(w2.json.transfer?.callbackRequired, true);
    const n8nCountBeforeDup = n8nReceived.length;

    // Duplicate replay must not create a second transfer or re-dispatch n8n
    const w2Dup = await ctx.req('POST', '/api/webhooks/samvaad', {
      app_id: ctx.config.samvaadExpectedAppId,
      deployment_id: ctx.config.samvaadExpectedDeploymentId,
      interaction_id: 'int-out-tx-2',
      status: 'completed',
      ended_by: 'CALL_TRANSFER',
      transfer_status: 'no_answer',
      user_phone_number: '+919833334444',
      agent_phone_number: '+917971414478',
      duration: 68,
      direction: 'outbound'
    }, samvaadHeaders(ctx.config.samvaadWebhookSecret));
    assert.equal(w2Dup.json.duplicate, true);
    assert.equal(n8nReceived.length, n8nCountBeforeDup);

    // 7. Scenario D: Normal Bambora Farms enquiry -> No transfer
    const w3 = await ctx.req('POST', '/api/webhooks/samvaad', {
      app_id: ctx.config.samvaadExpectedAppId,
      deployment_id: ctx.config.samvaadExpectedDeploymentId,
      interaction_id: 'int-normal-3',
      status: 'completed',
      ended_by: 'USER_ENDS',
      failure_reason: 'NO_FAILURE_REASON',
      user_phone_number: '+919855556666',
      agent_phone_number: '+917971414478',
      duration: 54,
      direction: 'inbound',
      interaction_transcript: [
        { role: 'user', text: 'Bambora Farms Udaipur se kitni door hai?' },
        { role: 'agent', text: 'Bambora Farms Udaipur ke paas Bambora mein hai.' }
      ],
      final_agent_variables: { customer_name: 'Amit Joshi' }
    }, samvaadHeaders(ctx.config.samvaadWebhookSecret));
    assert.equal(w3.status, 200);
    assert.equal(w3.json.transfer || null, null);

    // Verify Call History filter `?transferredOnly=true`, Analytics Overview KPIs, Notifications, and Callback completion
    const filteredCalls = await ctx.req('GET', '/api/calls?transferredOnly=true', null, adminHeaders);
    assert.equal(filteredCalls.status, 200);
    assert.equal(filteredCalls.json.calls.length, 2);

    const overview = await ctx.req('GET', '/api/analytics/overview', null, adminHeaders);
    assert.equal(overview.json.combined.transferRequests, 2);
    assert.equal(overview.json.combined.successfulTransfers, 1);
    assert.equal(overview.json.combined.unansweredTransfers, 1);
    assert.equal(overview.json.combined.callbacksPendingFromTransfers, 1);

    const notifs = await ctx.req('GET', '/api/notifications', null, mgrHeaders);
    assert.ok(notifs.json.notifications.some((i) => i.category === 'human_transfer' && i.route.includes(w2.json.call.callId)));

    // Manager completes callback -> clears notification & updates KPI
    const trId = w2.json.transfer.transferId;
    const markDone = await ctx.req('PATCH', `/api/transfers/${trId}`, {
      callbackStatus: 'completed',
      callbackRequired: false
    }, mgrHeaders);
    assert.equal(markDone.status, 200);
    assert.equal(markDone.json.transfer.callbackStatus, 'completed');

    const overviewAfter = await ctx.req('GET', '/api/analytics/overview', null, adminHeaders);
    assert.equal(overviewAfter.json.combined.callbacksPendingFromTransfers, 0);

    // 8. Verify Mongoose CallTransfer validation + migrateStateToModels export
    const sampleTransfers = await ctx.store.listTransfers();
    assert.ok(sampleTransfers.length >= 2);
    const trDoc = new Models.CallTransfer(sampleTransfers[0]);
    await trDoc.validate();
    assert.equal(typeof migrateStateToModels, 'function');
  } finally {
    await ctx.close();
    await new Promise((resolve) => mockN8n.close(resolve));
  }
});

test('Sarvam forwarded_calls array normalizes cleanly and upgrades unconfirmed transfers to connected_to_executive', async () => {
  const sampleForwardedCalls = [
    {
      status: 'connected',
      transfer_type: 'blind',
      forwarded_to: { type: 'phone', value: '+919311906376' },
      duration_in_seconds: 24,
      initiated_at: '2026-11-15T16:47:45',
      started_at: '2026-11-15T16:47:52',
      ended_at: '2026-11-15T16:48:16',
      hangup_cause: 'Normal Hangup',
      hangup_source: 'caller',
      has_recording: true
    }
  ];

  const normalized = normalizeSarvamForwardedCallsPayload({ forwarded_calls: sampleForwardedCalls });
  assert.equal(normalized.forwardedCalls.length, 1);
  assert.equal(normalized.transferStatus, 'connected');
  assert.equal(normalized.forwardedCall?.connected, true);
  assert.equal(normalized.forwardedCall?.destination_phone, '+919311906376');
  assert.equal(normalized.forwardedCall?.duration_seconds, 24);
  assert.equal(normalized.forwardedCall?.initiated_at, '2026-11-15T16:47:45.000Z');

  const mapped = mapSarvamAnalyticsItem(
    {
      interaction_id: '20261115/30144248-22:17:44-aw1a1f00',
      user_identifier: '+919267970341',
      agent_phone_number: '+917971414478',
      interaction_end_reason: 'call_transfer',
      interaction_type: 'outbound',
      duration_in_seconds: 40,
      interaction_start_time: '2026-11-15T16:47:45',
      forwarded_calls: sampleForwardedCalls
    },
    { appId: 'M2w-real-es-1ca006c2-df81', expectedDeploymentId: 'M2W-Realty--9492d89e-2e05' }
  );
  assert.equal(mapped.payload.transfer_status, 'connected');
  assert.equal(mapped.payload.forwarded_call?.destination_phone, '+919311906376');
  assert.equal(mapped.payload.forwarded_calls?.length, 1);

  const ctx = await createTransferTestServer();
  try {
    // 1. Initial webhook arrives before Analytics exposes bridged leg -> recorded as status_not_confirmed
    const initialWebhook = await ctx.req(
      'POST',
      '/api/webhooks/samvaad',
      {
        app_id: ctx.config.samvaadExpectedAppId,
        deployment_id: ctx.config.samvaadExpectedDeploymentId,
        interaction_id: '20261115/30144248-22:17:44-aw1a1f00',
        status: 'completed',
        ended_by: 'CALL_TRANSFER',
        user_phone_number: '+919267970341',
        agent_phone_number: '+917971414478',
        duration: 40,
        direction: 'outbound',
        interaction_transcript: [
          { role: 'user', text: 'Senior se baat karao' },
          { role: 'assistant', text: 'Ji bilkul, main aapki call hamare senior executive se connect kar rahi hoon. Ek pal.' }
        ]
      },
      samvaadHeaders(ctx.config.samvaadWebhookSecret)
    );
    assert.equal(initialWebhook.status, 200);
    assert.equal(initialWebhook.json.call?.transferStatus, 'status_not_confirmed');
    assert.equal(initialWebhook.json.transfer?.transferStatus, 'status_not_confirmed');

    // 2. Subsequent analytics ingest brings Sarvam's forwarded_calls array -> upgrades in-place without duplicating
    const upgraded = await ingestSamvaadInteraction({
      config: ctx.config,
      store: ctx.store,
      payload: mapped.payload,
      source: 'sarvam_analytics_sync',
      triggerN8n: false,
      fetchRecordingIfPermitted: false
    });
    assert.equal(upgraded.duplicate, false);
    assert.equal(upgraded.transferUpdated, true);
    assert.equal(upgraded.call?.transferStatus, 'connected_to_executive');
    assert.equal(upgraded.transfer?.transferStatus, 'connected_to_executive');
    assert.equal(upgraded.transfer?.transferDestination, '+919311906376');
    assert.equal(upgraded.transfer?.metadata?.forwardedDuration, 24);
    assert.equal(upgraded.transfer?.callbackRequired, false);

    const callsAfter = await ctx.store.listCalls({ limit: 20 });
    assert.equal(callsAfter.filter((c) => c.interactionId === '20261115/30144248-22:17:44-aw1a1f00').length, 1);
    const transfersAfter = await ctx.store.listTransfers();
    assert.equal(transfersAfter.filter((t) => t.interactionId === '20261115/30144248-22:17:44-aw1a1f00').length, 1);
  } finally {
    await ctx.close();
  }
});
