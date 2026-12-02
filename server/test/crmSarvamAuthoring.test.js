import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { computeDetailedScriptStatus } from '../../client/src/lib/friendlyErrors.js';

function makeAuthHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };
}

async function setupAdminCookieAndToken(baseUrl, dataDir, email = 'admin@m2wrealty.test') {
  const bootstrapRes = await fetch(`${baseUrl}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'M2W Admin', email, password: 'StrongPassword123!' })
  });
  if (bootstrapRes.status === 201) {
    const data = await bootstrapRes.json();
    return data.token;
  }
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!' })
  });
  const loginData = await loginRes.json();
  return loginData.token;
}

function buildRealisticRemotePrompt() {
  return [
    '# Bambora Farms Sales Agent Instructions',
    'You are Priya, senior sales advisor at M2W Realty.',
    '',
    '### SPEAKING STYLE & SAFETY',
    '- Keep turns concise (1-3 spoken sentences), warm, and polite.',
    '- Ask one question at a time and listen carefully.',
    '',
    '### OUTBOUND GREETING STRATEGY',
    '- Start outbound calls with: "Namaste ji, एम टू डब्ल्यू रियल्टी se Priya bol rahi hoon. Aapne Bambora Farms mein interest dikhaya tha. Kya abhi do minute baat kar sakte hain?"',
    '',
    '### PROJECT KNOWLEDGE',
    '- Bambora Farms is a gated farmhouse community near Udaipur.',
    '- Only share verified facts and offer a human executive callback for unverified plot availability.',
    '',
    '### PRONUNCIATION',
    '- M2W Realty = एम टू डब्ल्यू रियल्टी',
    '- Never say "एम दो डब्ल्यू", "M Do W" or "M two double".',
    '',
    '### HUMAN TRANSFER',
    '- Transfer to human executive when buyer requests negotiation or legal paperwork.',
    '',
    '### CLOSING',
    '- Thank the customer warmly and confirm WhatsApp follow-up only after consent.',
    '\n'.repeat(10),
    'Additional curated sales playbook details: '.padEnd(2800, 'Bambora Farms Udaipur farmhouse buyer discovery and polite Hinglish handling. ')
  ].join('\n');
}

test('End-to-end 12 Acceptance Tests: Import, Edit 1 Line, Save, Sync+Readback, Sarvam Chat Test, Commit, Deploy+Verify, Restart Survival, Expired Auth, Rollback', async () => {
  const originalFetch = globalThis.fetch;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-sarvam-e2e-'));
  const dataFile = path.join(tmpDir, 'crm-db.json');

  const initialPrompt = buildRealisticRemotePrompt();
  let liveDeploymentVersion = 3;
  let paidCallAttemptCount = 0;
  let mcpToolCalls = [];
  let forceTokenRefreshFail = false;

  const remoteState = {
    id: 'M2w-real-es-1ca006c2-df81',
    name: 'Bambora Farms Sales Agent',
    languages: { initial_language_name: 'Hindi', supported_languages: ['Hindi', 'English'] },
    voice: {
      internal_id: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1',
      config_version: '2.0',
      speech_settings: { pace: 1.03, pitch: null, volume: null }
    },
    intro: { audio: 'Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai.' },
    prompt_text: {
      initial_state_name: 'start',
      states: {
        start: {
          instructions: initialPrompt,
          prompt_sha: 'sha-remote-v4-init'
        }
      }
    },
    call_handling: {
      call_transfer_config: {
        type: 'blind',
        destination: { type: 'phone', phone_number: { type: 'static', value: '+919311906376' } }
      },
      silence_nudges: [
        { message: 'Hello, can you hear me clearly?', timeout_seconds: 12 },
        { message: 'Please take your time.', timeout_seconds: 16 }
      ],
      voicemail_config: { enabled: true }
    },
    variables: [
      { name: 'user_name' },
      { name: 'budget_interest' },
      { name: 'callback_requested' },
      { name: 'whatsapp_consent' }
    ],
    config: {
      llm_config: { agent_config: { global_tool_names: [] } },
      tools: [
        { name: 'm2w_crm_on_start_memory', type: 'http' },
        { name: 'transfer_call', type: 'call_transfer' }
      ]
    },
    tts: {
      pronunciations: {
        Hindi: { M2W: 'एम टू डब्ल्यू', 'M2W Realty': 'एम टू डब्ल्यू रियल्टी' },
        English: { M2W: 'M two W', 'M2W Realty': 'M two W Realty' }
      }
    },
    versions: [
      { app_version: 4, status: 'draft' },
      { app_version: 3, status: 'committed' },
      { app_version: 2, status: 'committed' },
      { app_version: 1, status: 'committed' }
    ],
    committedPrompts: {
      3: initialPrompt,
      2: 'Legacy Bambora Farms v2 prompt',
      1: 'Initial v1 prompt'
    }
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, init);
    }

    if (u.endsWith('/deployments/M2W-Realty--9492d89e-2e05')) {
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            deployment_id: 'M2W-Realty--9492d89e-2e05',
            app_id: 'M2w-real-es-1ca006c2-df81',
            app_version: liveDeploymentVersion,
            status: 'active',
            name: 'M2W Realty - Bambora Inbound AI',
            channel_direction: 'inbound_outbound',
            connection_configs: [{ connection_id: 'conn-1', phone_numbers: ['+917971414478'] }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (method === 'PATCH') {
        const body = JSON.parse(init.body || '{}');
        liveDeploymentVersion = Number(body.app_version);
        return new Response(JSON.stringify({ app_version: liveDeploymentVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    }

    if (u.includes('/oauth/token')) {
      if (forceTokenRefreshFail) {
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token expired' }), {
          status: 400,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(
        JSON.stringify({ access_token: 'refreshed-mcp-token', expires_in: 3600 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents') {
      if (forceTokenRefreshFail) {
        return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 });
      }
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-e2e-1' }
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
                { name: 'configure_agent', inputSchema: { properties: { agent_id: {}, config: {}, prompt_edits: {}, expected_prompt_sha: {}, dry_run: {} } } },
                { name: 'send_chat', inputSchema: { properties: { app_id: {}, app_version: {}, text: {}, save_logs: {} } } }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (rpc.method === 'tools/call') {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        mcpToolCalls.push({ name, args });

        if (name === 'place_test_call') {
          paidCallAttemptCount += 1;
        }
        if (name === 'agents' && args.operation === 'list_voices') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ voices: [{ internal_id: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1', name: 'Priya' }] }) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (name === 'agents' && args.operation === 'get') {
          const reqVer = args.params?.app_version;
          const payload = reqVer && remoteState.committedPrompts[reqVer]
            ? {
                ...remoteState,
                prompt_text: {
                  initial_state_name: 'start',
                  states: { start: { instructions: remoteState.committedPrompts[reqVer], prompt_sha: `sha-v${reqVer}` } }
                }
              }
            : remoteState;
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (name === 'configure_agent') {
          assert.equal(args.config?.llm_config?.agent_config?.global_tool_names, undefined, 'Sarvam manages native binding from call_transfer_config');
          if (args.config?.interaction_config && 'call_transfer_config' in args.config.interaction_config) {
            remoteState.call_handling.call_transfer_config = args.config.interaction_config.call_transfer_config;
            remoteState.config.llm_config.agent_config.global_tool_names = args.config.interaction_config.call_transfer_config
              ? ['call_transfer']
              : [];
          }
          if (args.config?.intro_message_config?.audio) {
            remoteState.intro.audio = args.config.intro_message_config.audio;
          }
          if (Array.isArray(args.prompt_edits) && args.prompt_edits[0]?.new_text) {
            remoteState.prompt_text.states.start.instructions = args.prompt_edits[0].new_text;
            remoteState.prompt_text.states.start.prompt_sha = 'sha-remote-updated-v4';
          }
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, prompt_sha: remoteState.prompt_text.states.start.prompt_sha }) }] } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (name === 'send_chat') {
          assert.equal(args.save_logs, false, 'send_chat test must keep save_logs=false');
          const verTested = args.app_version ?? remoteState.versions.find((v) => v.status === 'draft')?.app_version;
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      interaction_id: 'inter-sarvam-chat-1',
                      response: `Namaste ji! Bambora Farms (Sarvam v${verTested}) ki taraf se reply: Yeh Udaipur ke paas gated farmhouse community hai.`,
                      app_version: verTested
                    })
                  }
                ]
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (name === 'agents' && args.operation === 'commit') {
          const nextCommitted = 4;
          remoteState.committedPrompts[nextCommitted] = remoteState.prompt_text.states.start.instructions;
          remoteState.versions = [
            { app_version: 5, status: 'draft' },
            { app_version: 4, status: 'committed' },
            { app_version: 3, status: 'committed' },
            { app_version: 2, status: 'committed' },
            { app_version: 1, status: 'committed' }
          ];
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ committed_version: 4, draft_version: 5 }) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
    }

    return new Response(JSON.stringify({ error: `Unmocked external call: ${u}` }), { status: 404 });
  };

  let store = null;
  let server = null;
  let baseUrl = '';

  const baseConfig = {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    allowDevAuth: false,
    jwtSecret: 'test-jwt-secret-must-be-32-characters-long',
    dataFilePath: dataFile,
    mongodbUri: '',
    sarvamApiKey: '',
    sarvamChatModel: 'sarvam-105b-conversations',
    sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents',
    sarvamMcpAccessToken: '',
    sarvamOrgId: 'org-test',
    sarvamWorkspaceId: 'ws-test',
    samvaadApiKey: 'test-samvaad-key',
    sarvamAnalyticsApiKey: 'test-samvaad-key',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    sarvamAppVersion: 3,
    publicWebhookBaseUrl: 'https://m2w.example.com',
    crmLookupToken: 'lookup-token'
  };

  try {
    store = await createDataStore(baseConfig, { dataFilePath: dataFile, forceLocalStore: true });
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'oauth_pkce',
        accessToken: 'valid-mcp-token-123456',
        refreshToken: 'valid-refresh-123456',
        tokenEndpoint: 'https://mcp.sarvam.ai/oauth/token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        lastVerifiedAt: new Date().toISOString()
      }
    });
    const queueManager = await createCampaignQueueManager(baseConfig, store);
    const { app } = createApp({ store, queueManager, config: baseConfig });
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const token = await setupAdminCookieAndToken(baseUrl, dataDirSafe(tmpDir));
    const headers = makeAuthHeaders(token);

    // AT 1: Preview + Comparison + Overwrite Guard + Full Import from Sarvam
    const previewRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam/preview?source=draft`, { headers });
    assert.equal(previewRes.status, 200);
    const preview = await previewRes.json();
    assert.equal(preview.sourceAppVersion, 4);
    assert.equal(preview.remoteDraft.systemPrompt.length, initialPrompt.length);
    assert.equal(preview.comparison.preservedCapabilities.variablesCount, 4);
    assert.equal(preview.comparison.preservedCapabilities.toolsCount, 2);
    assert.equal(preview.comparison.preservedCapabilities.callTransferConfigured, true);
    assert.equal(preview.comparison.preservedCapabilities.destinationPhone, '+919311906376');

    const importRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'draft', overwriteMode: 'new_draft', confirmOverwrite: false })
    });
    assert.equal(importRes.status, 201);
    const imported = await importRes.json();

    // Once a CRM draft exists, overwrite_draft without confirmation must be blocked with 409
    const overwriteUnconfirmed = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'draft', overwriteMode: 'overwrite_draft', confirmOverwrite: false })
    });
    assert.equal(overwriteUnconfirmed.status, 409);
    const overwriteJson = await overwriteUnconfirmed.json();
    assert.equal(overwriteJson.code, 'OVERWRITE_CONFIRMATION_REQUIRED');

    const overwriteConfirmed = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source: 'draft',
        overwriteMode: 'overwrite_draft',
        versionId: imported.version.versionId,
        confirmOverwrite: true
      })
    });
    assert.equal(overwriteConfirmed.status, 201);
    const importedFinal = await overwriteConfirmed.json();
    assert.equal(importedFinal.version.versionId, imported.version.versionId);
    assert.equal(importedFinal.version.editedConfig.promptMode, 'exact_sarvam');
    assert.equal(importedFinal.version.editedConfig.systemPrompt, initialPrompt);
    assert.equal(importedFinal.version.editedConfig.sarvamVariables.length, 4);
    assert.equal(importedFinal.version.editedConfig.sarvamTools.length, 2);
    assert.equal(importedFinal.version.editedConfig.humanTransferConfig.executivePhone, '+919311906376');
    assert.equal(importedFinal.version.editedConfig.outboundGreeting.includes('एम टू डब्ल्यू रियल्टी'), true);

    // Reject affirmative forbidden pronunciation "एम दो डब्ल्यू"
    const badPronRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: importedFinal.version.versionId,
        expectedRevision: importedFinal.version.revision,
        editedConfig: {
          ...importedFinal.version.editedConfig,
          systemPrompt: `${initialPrompt}\nAlways greet callers as एम दो डब्ल्यू रियल्टी.`
        }
      })
    });
    assert.equal(badPronRes.status, 400);
    const badPronJson = await badPronRes.json();
    assert.equal(badPronJson.code, 'PRONUNCIATION_RULE_VIOLATION', `Unexpected 400 payload: ${JSON.stringify(badPronJson)}`);

    // AT 2 & 3: Edit 1 line cleanly + Save Draft + Verify Persistence & Revision Increment + Concurrency Check
    const editedOneLine = 'Edited line: Bambora Farms site visits are open Saturday & Sunday 9 AM to 6 PM IST.';
    const editedPrompt = `${initialPrompt}\n${editedOneLine}`;
    const saveRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: importedFinal.version.versionId,
        expectedRevision: importedFinal.version.revision,
        commitNotes: 'Added weekend site visit timing line',
        editedConfig: {
          ...importedFinal.version.editedConfig,
          systemPrompt: editedPrompt
        }
      })
    });
    assert.equal(saveRes.status, 201);
    const saved = await saveRes.json();
    assert.equal(saved.version.revision, (importedFinal.version.revision || 1) + 1);
    assert.equal(saved.version.lifecycleStatus, 'local_draft');
    assert.ok(saved.version.editedConfig.systemPrompt.endsWith(editedOneLine));

    // Concurrent stale revision must fail with 409 CONCURRENT_EDIT_CONFLICT
    const staleRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: imported.version.versionId,
        expectedRevision: imported.version.revision,
        editedConfig: { ...imported.version.editedConfig, systemPrompt: `${editedPrompt}\nStale edit` }
      })
    });
    assert.equal(staleRes.status, 409);
    assert.equal((await staleRes.json()).code, 'CONCURRENT_EDIT_CONFLICT');

    // AT 4: Live Sarvam version remains v3 untouched + Sarvam Agent Test blocked for unsynced local_draft
    const listRes1 = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions`, { headers });
    assert.equal(listRes1.status, 200);
    const list1 = await listRes1.json();
    assert.equal(list1.liveState.summary.appVersion, 3);
    assert.equal(list1.statusSummary.actualLiveDeploymentVersion, 3);
    assert.equal(list1.statusSummary.derivedStatusLabel, 'Saved Locally');

    const unsyncedChatRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${saved.version.versionId}/test-sarvam-chat`,
      { method: 'POST', headers, body: JSON.stringify({ message: 'Bambora Farms timings?', target: 'draft' }) }
    );
    assert.equal(unsyncedChatRes.status, 409);
    assert.equal((await unsyncedChatRes.json()).code, 'DRAFT_NOT_SYNCED_TO_SARVAM');

    // Unsaved changes block sync
    const unsavedSyncBlock = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${saved.version.versionId}/sync-sarvam`,
      { method: 'POST', headers, body: JSON.stringify({ hasUnsavedChanges: true }) }
    );
    assert.equal(unsavedSyncBlock.status, 409);
    assert.equal((await unsavedSyncBlock.json()).code, 'UNSAVED_CHANGES_BLOCK_SYNC');

    // AT 5: Sync to Sarvam, preserve the destination, and verify its native binding.
    const syncRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${saved.version.versionId}/sync-sarvam`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          expectedRevision: saved.version.revision,
          hasUnsavedChanges: false
        })
      }
    );
    assert.equal(syncRes.status, 200);
    const synced = await syncRes.json();
    assert.equal(synced.synced, true);
    assert.equal(synced.draftVerification.verified, true);
    assert.equal(synced.draftVerification.promptMatched, true);
    assert.equal(synced.draftVerification.callTransferToolMatched, true);
    assert.equal(synced.draftVerification.callTransferPromptReferenceMatched, true);
    assert.equal(synced.version.lifecycleStatus, 'synced_draft');
    assert.ok(
      remoteState.prompt_text.states.start.instructions.includes(editedOneLine),
      'The saved sales script edit must survive the transfer instruction sync'
    );
    assert.equal(remoteState.call_handling.call_transfer_config.destination.phone_number.value, '+919311906376');

    // AT 6: Run Supported Sarvam Agent Test (`send_chat`, no paid phone calls!) + CRM 8-case suite
    const sarvamChatRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${synced.version.versionId}/test-sarvam-chat`,
      { method: 'POST', headers, body: JSON.stringify({ message: 'Bambora Farms kahan hai?', target: 'draft' }) }
    );
    assert.equal(sarvamChatRes.status, 200);
    const sarvamChat = await sarvamChatRes.json();
    assert.equal(sarvamChat.testMode, 'sarvam_mcp_send_chat');
    assert.equal(sarvamChat.noPaidPhoneCall, true);
    assert.equal(sarvamChat.appVersionTested, 4);
    assert.equal(paidCallAttemptCount, 0);

    // AT 7: Commit new version v4 with explicit approval + run 8 checks post-commit
    const commitRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${synced.version.versionId}/commit`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          confirmCommit: true,
          commitNotes: 'Approved v4 weekend visit edit',
          hasUnsavedChanges: false,
          expectedRevision: synced.version.revision
        })
      }
    );
    assert.equal(commitRes.status, 200);
    const committed = await commitRes.json();
    assert.equal(committed.committed, true);
    assert.equal(committed.version.sarvamAppVersion, 4);
    assert.equal(committed.version.lifecycleStatus, 'committed');
    assert.equal(liveDeploymentVersion, 3, 'Commit alone must NOT alter live deployment');

    const postCommitTestRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${committed.version.versionId}/test`,
      { method: 'POST', headers, body: JSON.stringify({ includeSarvamEvals: false }) }
    );
    assert.equal(postCommitTestRes.status, 200);
    const postCommitTest = await postCommitTestRes.json();
    assert.equal(postCommitTest.testReport.passed, true);
    assert.equal(postCommitTest.version.lifecycleStatus, 'tested');

    // AT 8 & 9: Block unsaved deploy, then deploy v4 with explicit approval & verify read-back v4 Live and Verified
    const unsavedDeployBlock = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${postCommitTest.version.versionId}/deploy`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirmDeploy: true, hasUnsavedChanges: true })
      }
    );
    assert.equal(unsavedDeployBlock.status, 409);
    assert.equal((await unsavedDeployBlock.json()).code, 'UNSAVED_CHANGES_BLOCK_PUBLISH');

    const deployRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/versions/${postCommitTest.version.versionId}/deploy`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          confirmDeploy: true,
          hasUnsavedChanges: false,
          expectedRevision: postCommitTest.version.revision,
          commitNotes: 'Publish v4 to live'
        })
      }
    );
    assert.equal(deployRes.status, 200);
    const deployed = await deployRes.json();
    assert.equal(deployed.deployed, true);
    assert.equal(deployed.verifiedLive, true);
    assert.equal(deployed.afterSnapshot.appVersion, 4);
    assert.equal(deployed.version.lifecycleStatus, 'live');
    assert.equal(deployed.version.actualLiveDeploymentVersion, 4);

    // Verify audit trail recorded complete history + deployment verification
    const auditRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/audit`, { headers });
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json();
    const actions = auditJson.audits.map((a) => a.action);
    assert.ok(actions.includes('import_sarvam'));
    assert.ok(actions.includes('save_draft'));
    assert.ok(actions.includes('sync_sarvam'));
    assert.ok(actions.includes('commit_sarvam'));
    assert.ok(actions.includes('deploy_live'));
    const deployAudit = auditJson.audits.find((a) => a.action === 'deploy_live');
    assert.equal(deployAudit.deploymentVerificationResult.verified, true);
    assert.equal(deployAudit.deploymentVerificationResult.appVersion, 4);

    // AT 10: Simulate backend restart (shutdown server + store, cold start new store & app from persisted dataFile)
    await new Promise((r) => server.close(r));
    await store.close();

    store = await createDataStore(baseConfig, { dataFilePath: dataFile, forceLocalStore: true });
    const queueManager2 = await createCampaignQueueManager(baseConfig, store);
    const { app: app2 } = createApp({ store, queueManager: queueManager2, config: baseConfig });
    server = app2.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    const token2 = await setupAdminCookieAndToken(baseUrl, dataDirSafe(tmpDir));
    const headers2 = makeAuthHeaders(token2);

    const postRestartRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions`, { headers: headers2 });
    assert.equal(postRestartRes.status, 200);
    const postRestart = await postRestartRes.json();
    assert.equal(postRestart.statusSummary.actualLiveDeploymentVersion, 4);
    assert.equal(postRestart.statusSummary.derivedStatusLabel, 'Live and Verified');
    assert.ok(postRestart.versions.some((v) => v.editedConfig?.systemPrompt?.endsWith(editedOneLine)));
    assert.ok(postRestart.persistence.lastLocalBackupAt);

    // AT 11: Simulate expired OAuth token + failed refresh -> honest Reconnect Required state
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'oauth_pkce',
        accessToken: 'expired-token-123456',
        refreshToken: 'expired-refresh-123456',
        tokenEndpoint: 'https://mcp.sarvam.ai/oauth/token',
        expiresAt: new Date(Date.now() - 3600_000).toISOString()
      }
    });
    forceTokenRefreshFail = true;

    const expiredVersionsRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions`, { headers: headers2 });
    assert.equal(expiredVersionsRes.status, 200);
    const expiredVersions = await expiredVersionsRes.json();
    assert.equal(expiredVersions.liveState.mcpAuth.expired, true);
    assert.equal(expiredVersions.statusSummary.sarvamConnectionStatus, 'expired');

    const expiredPreviewRes = await originalFetch(
      `${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam/preview`,
      { headers: headers2 }
    );
    assert.equal(expiredPreviewRes.status, 409);
    const expiredPreview = await expiredPreviewRes.json();
    assert.equal(expiredPreview.requiresSarvamSso, true);
    assert.equal(expiredPreview.expired, true);

    // Restore valid OAuth for Rollback test
    forceTokenRefreshFail = false;
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'oauth_pkce',
        accessToken: 'valid-mcp-token-after-reconnect',
        refreshToken: 'valid-refresh-123456',
        tokenEndpoint: 'https://mcp.sarvam.ai/oauth/token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      }
    });

    // AT 12: Roll back to committed v3 without losing v4 version history
    const rollbackRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions/rollback`, {
      method: 'POST',
      headers: headers2,
      body: JSON.stringify({
        confirmRollback: true,
        targetAppVersion: 3,
        reason: 'Acceptance test rollback to v3 baseline'
      })
    });
    assert.equal(rollbackRes.status, 200);
    const rolledBack = await rollbackRes.json();
    assert.equal(rolledBack.rolledBack, true);
    assert.equal(rolledBack.afterSnapshot.appVersion, 3);

    const postRollbackVersions = await (
      await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions`, { headers: headers2 })
    ).json();
    assert.equal(postRollbackVersions.statusSummary.actualLiveDeploymentVersion, 3);
    assert.ok(
      postRollbackVersions.versions.some((v) => Number(v.sarvamAppVersion) === 4),
      'v4 must remain preserved in version history after rollback to v3'
    );
    assert.ok(postRollbackVersions.audits.some((a) => a.action === 'rollback_live'));
    assert.equal(paidCallAttemptCount, 0, 'Automated tests must never place paid phone calls');
  } finally {
    globalThis.fetch = originalFetch;
    if (server) await new Promise((r) => server.close(r));
    if (store) await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

function dataDirSafe(p) {
  return p;
}

test('DB Reliability block, Unsupported Operation reporting, and Client Status State Machine never fake Live or Synced', async () => {
  const originalFetch = globalThis.fetch;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-sarvam-err-'));
  const dataFile = path.join(tmpDir, 'crm-db.json');

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, init);

    if (u.endsWith('/deployments/M2W-Realty--9492d89e-2e05')) {
      return new Response(
        JSON.stringify({ deployment_id: 'M2W-Realty--9492d89e-2e05', app_id: 'M2w-real-es-1ca006c2-df81', app_version: 3, status: 'active' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents') {
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-err' }
        });
      }
      if (rpc.method === 'notifications/initialized') return new Response('', { status: 202 });
      if (rpc.method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'agents' }] } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (rpc.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              isError: true,
              content: [{ type: 'text', text: JSON.stringify({ error: 'forbidden: Tools file access is not enabled for this org' }) }]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
    }
    return new Response('{}', { status: 404 });
  };

  let store = null;
  let server = null;
  const config = {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    allowDevAuth: false,
    jwtSecret: 'test-jwt-secret-must-be-32-characters-long',
    dataFilePath: dataFile,
    mongodbUri: '',
    sarvamApiKey: '',
    sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents',
    sarvamOrgId: 'org-test',
    sarvamWorkspaceId: 'ws-test',
    samvaadApiKey: 'test-samvaad-key',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    sarvamAppVersion: 3
  };

  try {
    store = await createDataStore(config, { dataFilePath: dataFile, forceLocalStore: true });
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'oauth_pkce',
        accessToken: 'valid-mcp-token-123456',
        expiresAt: new Date(Date.now() + 3600_000).toISOString()
      }
    });
    const queueManager = await createCampaignQueueManager(config, store);
    const { app } = createApp({ store, queueManager, config });
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const token = await setupAdminCookieAndToken(baseUrl, tmpDir, 'ops-admin@m2wrealty.test');
    const headers = makeAuthHeaders(token);

    // 1. Storage write failure must block script draft save with 503 PERSISTENCE_UNAVAILABLE
    store.setPersistenceFailureSimulation(true, 'Simulated read-only disk failure');
    const blockedSave = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'Blocked Draft',
        editedConfig: { inboundGreeting: 'Namaste ji', systemPrompt: 'Long enough valid system prompt text for test.' }
      })
    });
    assert.equal(blockedSave.status, 503);
    assert.equal((await blockedSave.json()).code, 'PERSISTENCE_UNAVAILABLE');
    store.setPersistenceFailureSimulation(false);

    // 2. Unsupported Sarvam operation reports 501 SARVAM_UNSUPPORTED_OPERATION honestly
    const unsupportedRes = await originalFetch(`${baseUrl}/api/agents/agent-bambora-sales/scripts/import-sarvam/preview`, {
      headers
    });
    assert.equal(unsupportedRes.status, 501);
    const unsupportedJson = await unsupportedRes.json();
    assert.equal(unsupportedJson.code, 'SARVAM_UNSUPPORTED_OPERATION');
    assert.equal(unsupportedJson.unsupportedOperation, true);

    // 3. Client status helper covers all required exact labels & refuses to say Live when liveState is unverified
    assert.equal(computeDetailedScriptStatus({ isDirty: true }).label, 'Unsaved Changes');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'local_draft' } }).label, 'Saved Locally');
    assert.equal(computeDetailedScriptStatus({ syncing: true }).label, 'Syncing');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'synced_draft' } }).label, 'Synced to Sarvam Draft');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'local_draft', sarvamSyncMeta: { lastError: 'OAuth expired' } } }).label, 'Sync Failed');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'committed' } }).label, 'Ready for Test');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'tested', testReport: { passed: true } } }).label, 'Ready to Publish');
    assert.equal(computeDetailedScriptStatus({ publishing: true }).label, 'Publishing');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'live' }, liveState: { ok: true, summary: { appVersion: 3 } } }).label, 'Live and Verified');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'live' }, liveState: { ok: false } }).label, 'Live Unverified (Check Sarvam)');
    assert.equal(computeDetailedScriptStatus({ version: { lifecycleStatus: 'tested', lastPublishResult: { status: 'failed' } } }).label, 'Publish Failed');
  } finally {
    globalThis.fetch = originalFetch;
    if (server) await new Promise((r) => server.close(r));
    if (store) await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
