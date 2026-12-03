import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { createSeedData } from '../src/db/seedData.js';
import { migrateStateToModels } from '../src/db/migrateLocalToMongo.js';
import { computeSarvamPublishProgress } from '../../client/src/lib/friendlyErrors.js';
import {
  buildSarvamAuthoringBundle,
  computeCanonicalScriptChecksum,
  isCrmScriptOnlyChange,
  prepareCrmScriptPublication,
  publishCrmScriptRevision,
  runVersionConversationalTests,
  verifySarvamCrmScriptRuntime
} from '../src/services/scriptLifecycle.js';

test('draft authoring targets the current Sarvam deployment after an agent migration', () => {
  const bundle = buildSarvamAuthoringBundle({
    agent: { name: 'Bambora Farms Sales Agent' },
    versionDoc: {
      sarvamAppId: 'retired-agent',
      sarvamDeploymentId: 'retired-deployment',
      editedConfig: { systemPrompt: 'Use approved facts about Bambora Farms.' }
    },
    config: {
      samvaadExpectedAppId: 'current-agent',
      samvaadExpectedDeploymentId: 'current-deployment',
      publicWebhookBaseUrl: 'https://crm.example.test'
    },
    liveSummary: { appId: 'current-agent', deploymentId: 'current-deployment' }
  });

  assert.equal(bundle.mcpConfigureAgentArgs.app_id, 'current-agent');
  assert.equal(bundle.sanitizedForStorage.sarvamDeploymentId, 'current-deployment');
  assert.deepEqual(bundle.onStartHttpToolSpec.requestBodyExample, {
    app_id: 'current-agent',
    deployment_id: 'current-deployment'
  });
});

test('conversational checks exercise returning caller memory without writing test contacts to the CRM', async () => {
  const agent = { agentId: 'agent-bambora-sales', name: 'Riya' };
  const version = { versionId: 'crm-draft', agentId: agent.agentId, label: 'draft' };
  const store = {
    getAgent: async () => agent,
    getScriptVersion: async () => version,
    listKnowledge: async () => [],
    upsertCustomerByPhone: async () => assert.fail('The check wrote a practice customer to the CRM'),
    upsertMemoryByCustomerId: async () => assert.fail('The check wrote practice memory to the CRM'),
    updateScriptVersion: async (_id, patch) => ({ ...version, ...patch }),
    logActivity: async () => {}
  };

  const result = await runVersionConversationalTests({
    store,
    config: {},
    agentId: agent.agentId,
    versionId: version.versionId
  });

  assert.equal(result.onStartMemoryCheck.knownCustomer, true);
  assert.match(result.onStartMemoryCheck.summary, /75 Lakh/);
  assert.equal(result.testReport.total, 8);
});

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildMinimalZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, dataBuf);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildMinimalDocx(paragraphs) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const bodyXml = paragraphs.map((p) => `<w:p><w:r><w:t>${esc(p)}</w:t></w:r></w:p>`).join('');
  return buildMinimalZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    },
    {
      name: '_rels/.rels',
      data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`
    }
  ]);
}

function buildMinimalPdf(lines) {
  const escPdf = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const textCommands = lines
    .map((line, idx) => `${idx === 0 ? '72 740 Td' : '0 -18 Td'} (${escPdf(line)}) Tj`)
    .join('\n');
  const streamContent = `BT\n/F1 11 Tf\n${textCommands}\nET\n`;
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(streamContent, 'utf8')} >> stream\n${streamContent}endstream\nendobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

async function createLifecycleTestServer(overrides = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-script-lifecycle-'));
  const dataFilePath = path.join(tmpDir, 'db.json');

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
    n8nWebhookSecret: '',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    samvaadWebhookSecret: 'test-samvaad-secret-token-32chars!!',
    crmLookupToken: 'test-crm-lookup-token-32chars!!',
    publicWebhookBaseUrl: 'https://m2w.example.com',
    sarvamOrgId: '019f7b9e-a1fc-7890-bb24-6e325f4482cb',
    sarvamWorkspaceId: '019f7b9e-a215-7483-87dd-c6f479206669',
    samvaadApiKey: 'test-samvaad-key',
    sarvamAnalyticsApiKey: 'test-samvaad-key',
    sarvamMcpUrl: 'https://mcp.sarvam.ai/voice-agents',
    sarvamMcpAccessToken: '',
    samvaadReplayWindowSeconds: 300,
    recordingsDir: path.join(tmpDir, 'recordings'),
    skipSampleSeed: true,
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    sarvamAgentPhoneNumber: '+917971414478',
    callingHoursStart: '00:00',
    callingHoursEnd: '23:59',
    callingHoursTimezone: 'Asia/Kolkata',
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true, skipSampleSeed: true });
  const queueManager = await createCampaignQueueManager(config, store);
  const { app, httpServer } = createApp({ config, store, queueManager });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const tokenRes = await fetch(`${baseUrl}/api/auth/dev-session`, { method: 'POST' });
  const { token } = await tokenRes.json();

  return {
    baseUrl,
    token,
    store,
    config,
    dataFilePath,
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('local CRM publish setup explains the HTTPS tunnel requirement without falsely reporting a missing token', async () => {
  const result = await verifySarvamCrmScriptRuntime({
    config: {
      isProd: false,
      publicWebhookBaseUrl: '',
      crmLookupToken: 'configured'
    },
    store: {}
  });

  assert.equal(result.verified, false);
  assert.equal(result.status, 'configuration_required');
  assert.match(result.error, /Sarvam cloud cannot reach localhost/);
  assert.match(result.error, /temporary HTTPS tunnel URL/);
  assert.doesNotMatch(result.error, /Configure CRM_LOOKUP_TOKEN/);
  assert.match(result.error, /calls remain blocked/);
});

test('CRM-only script publication verifies the current runtime, reads the new revision back, and leaves the Sarvam deployment unchanged', async () => {
  const srv = await createLifecycleTestServer();
  try {
    const localGetMode = srv.store.getMode;
    srv.store.getMode = () => ({ ...localGetMode(), mode: 'mongodb' });
    const agentId = 'agent-bambora-sales';
    const versions = await srv.store.listScriptVersions(agentId);
    const live = versions.find((version) => version.lifecycleStatus === 'live');
    assert.ok(live);
    const knowledgeItems = await srv.store.listKnowledge('Bambora Farms');
    const approvedPropertyFacts = knowledgeItems
      .filter((item) => item.verificationStatus === 'verified' && item.allowedToStateOnCall)
      .map(({ itemId, category, title, claim }) => ({ itemId, category, title, claim }));
    const liveChecksum = computeCanonicalScriptChecksum(live.editedConfig, approvedPropertyFacts);
    await srv.store.updateScriptVersion(live.versionId, {
      approvedPropertyFacts,
      contentChecksum: liveChecksum,
      sarvamAppId: 'test-sarvam-app',
      sarvamDeploymentId: 'test-sarvam-deployment',
      sarvamAppVersion: 2,
      lastPublishResult: {
        status: 'live_verified',
        verified: true,
        crmRuntimeConfigured: true,
        crmRuntimeBehaviorVerified: false,
        observedVersion: 2
      }
    });

    const nextEditedConfig = {
      ...live.editedConfig,
      salesPitch: 'Saved CRM Bambora Farms script used in this local integration test.'
    };
    assert.equal(isCrmScriptOnlyChange(live.editedConfig, nextEditedConfig), true);
    assert.equal(isCrmScriptOnlyChange(live.editedConfig, { ...nextEditedConfig, voicePace: 1.2 }), false);
    const candidate = await srv.store.createScriptVersion({
      agentId,
      versionNumber: 3,
      versionId: 'ver-crm-runtime-test',
      label: 'CRM Runtime Test Draft',
      lifecycleStatus: 'local_draft',
      revision: 1,
      editedConfig: nextEditedConfig,
      approvedPropertyFacts,
      contentChecksum: computeCanonicalScriptChecksum(nextEditedConfig, approvedPropertyFacts),
      sarvamAppId: live.sarvamAppId,
      sarvamDeploymentId: live.sarvamDeploymentId
    });

    let runtimeChecks = 0;
    const crmRuntimeVerifier = async ({ store }) => {
      runtimeChecks += 1;
      const current = (await store.listScriptVersions(agentId))
        .filter((version) => version.lifecycleStatus === 'live' &&
          version.lastPublishResult?.crmRuntimeConfigured === true &&
          (version.lastPublishResult?.verified === true || version.lastPublishResult?.status === 'crm_revision_verification_pending'))
        .sort((a, b) => Number(b.versionNumber) - Number(a.versionNumber))[0];
      assert.ok(current);
      return {
        ok: true,
        verified: true,
        status: 'crm_runtime_configuration_verified',
        appId: 'test-sarvam-app',
        deploymentId: 'test-sarvam-deployment',
        appVersion: 2,
        crmScriptVersionId: current.versionId,
        crmScriptVersionNumber: Number(current.versionNumber),
        crmScriptRevision: Number(current.revision),
        crmScriptContentChecksum: current.contentChecksum
      };
    };

    const prepared = await prepareCrmScriptPublication({
      store: srv.store,
      config: srv.config,
      agentId,
      versionId: candidate.versionId,
      expectedRevision: 1,
      crmRuntimeVerifier
    });
    assert.equal(prepared.readyToPublish, true);
    assert.equal(prepared.currentPublishedVersionId, live.versionId);

    const published = await publishCrmScriptRevision({
      store: srv.store,
      config: srv.config,
      agentId,
      versionId: candidate.versionId,
      expectedRevision: 1,
      confirmPublish: true,
      actor: { role: 'admin', email: 'admin@test.local' },
      crmRuntimeVerifier
    });
    assert.equal(published.published, true);
    assert.equal(published.deployed, false);
    assert.equal(published.runtimeReadbackVerified, true);
    assert.equal(published.crmRuntimeBehaviorVerified, false);
    assert.equal(runtimeChecks, 4);

    const storedCandidate = await srv.store.getScriptVersion(candidate.versionId);
    const storedPrevious = await srv.store.getScriptVersion(live.versionId);
    assert.equal(storedCandidate.lifecycleStatus, 'live');
    assert.equal(storedCandidate.lastPublishResult.status, 'crm_revision_published_runtime_verified');
    assert.equal(storedCandidate.lastPublishResult.crmRuntimeBehaviorVerified, false);
    assert.equal(storedCandidate.sarvamAppVersion, 2);
    assert.equal(storedPrevious.lifecycleStatus, 'archived');
    assert.equal(storedCandidate.editedConfig.voice, live.editedConfig.voice);
    assert.equal(storedCandidate.editedConfig.voicePace, live.editedConfig.voicePace);
  } finally {
    await srv.close();
  }
});

test('CRM script draft validation preserves saved site visit, follow-up, and forwarding instructions', async () => {
  const srv = await createLifecycleTestServer();
  try {
    const live = (await srv.store.listScriptVersions('agent-bambora-sales'))
      .find((version) => version.lifecycleStatus === 'live');
    const editedConfig = {
      ...live.editedConfig,
      siteVisitInstructions: 'Use the CRM site visit scheduling instructions as saved.',
      followUpInstructions: ['Use the saved CRM follow-up sequence.', 'Do not promise a callback time until confirmed.'],
      forwardingInstructions: 'Follow the existing CRM forwarding instructions and tool flow.'
    };
    const response = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${srv.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ label: 'CRM instructions draft', editedConfig })
    });
    assert.equal(response.status, 201);
    const payload = await response.json();
    assert.equal(payload.version.editedConfig.siteVisitInstructions, editedConfig.siteVisitInstructions);
    assert.deepEqual(payload.version.editedConfig.followUpInstructions, editedConfig.followUpInstructions);
    assert.equal(payload.version.editedConfig.forwardingInstructions, editedConfig.forwardingInstructions);
  } finally {
    await srv.close();
  }
});

test('Sales Script Import supports pasted text, .txt, .docx, and .pdf while preserving source doc & keeping imported claims UNVERIFIED', async () => {
  const srv = await createLifecycleTestServer();
  const originalFetch = global.fetch;

  // Mock Sarvam live deployment inspection as v2
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/deployments/M2W-Realty--9492d89e-2e05')) {
      return new Response(JSON.stringify({
        deployment_id: 'M2W-Realty--9492d89e-2e05',
        app_id: 'M2w-real-es-1ca006c2-df81',
        app_version: 2,
        status: 'active',
        channel_direction: 'inbound_outbound',
        connection_configs: [{ connection_id: 'a7971842-48-58f2c77f-db32', phone_numbers: ['+917971414478'] }],
        inbound_config: { start_time: '00:00:00', end_time: '23:59:00', timezone: 'Asia/Kolkata' },
        webhook_config: null
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('mcp.sarvam.ai')) {
      return new Response(JSON.stringify({ detail: 'Unauthorized' }), {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.sarvam.ai/.well-known/oauth-protected-resource/voice-agents"' }
      });
    }
    return originalFetch(url, init);
  };

  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // 1. TXT Upload Import with unverified pricing & RERA claim (MUST NOT become verified!)
    const txtScript = [
      'Inbound Greeting: Namaste! M2W Realty Bambora Farms desk se bol rahi hoon, kaise madad karoon?',
      'Outbound Greeting: Namaste! Main M2W Realty ki AI assistant bol rahi hoon, kya aapke paas 2 minute hain?',
      'Sales Pitch: Bambora Farms near Udaipur mein eco-farmhouse plots explore kijiye.',
      'Discovery Questions:',
      '- Aap farmhouse weekend stay ya investment ke liye dekh rahe hain?',
      '- Aapka approximate budget aur visit timeline kya hai?',
      'Objection Handling:',
      '- Price puchne par senior advisor callback offer karein.',
      'FAQs:',
      'Q: Starting price aur RERA approval kya hai?',
      'A: Starting price ₹75 Lakh aur RERA RAJ-9999 verified claim in draft script.',
      'Handoff Conditions:',
      '- Customer asks for legal registry or exact per sq yd price.',
      'Closing: Dhanyavaad! M2W Realty team aapse jald sampark karegi.'
    ].join('\n');

    const txtRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/scripts/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'bambora-v3-script.txt',
        mimeType: 'text/plain',
        fileBase64: Buffer.from(txtScript, 'utf8').toString('base64'),
        addClaimsToKnowledgeAsUnverified: true,
        createDraftVersion: true,
        draftLabel: 'v3-txt-draft'
      })
    });
    assert.equal(txtRes.status, 201);
    const txtJson = await txtRes.json();
    assert.equal(txtJson.sourceImport.fileType, 'txt');
    assert.equal(txtJson.sourceImport.rawText, txtScript);
    assert.match(txtJson.extractedSections.inboundGreeting, /kaise madad karoon/i);
    assert.match(txtJson.extractedSections.outboundGreeting, /2 minute/i);
    assert.ok(txtJson.extractedSections.discoveryQuestions.length >= 2);
    assert.ok(txtJson.extractedSections.candidateClaims.length >= 1);
    for (const c of txtJson.extractedSections.candidateClaims) {
      assert.equal(c.verificationStatus, 'unverified');
      assert.equal(c.allowedToStateOnCall, false);
    }
    assert.equal(txtJson.draftVersion.lifecycleStatus, 'local_draft');
    assert.equal(txtJson.draftVersion.sarvamAppVersion, null);

    // Check Mongo/store KB entries added from TXT are strictly UNVERIFIED & disallowed
    const kbItems = await srv.store.listKnowledge('Bambora Farms');
    const importedKb = kbItems.filter((k) => String(k.sourceReference || '').includes('bambora-v3-script.txt'));
    assert.ok(importedKb.length >= 1);
    for (const item of importedKb) {
      assert.equal(item.verificationStatus, 'unverified');
      assert.equal(item.allowedToStateOnCall, false);
    }

    // 2. DOCX File Import (parsed via mammoth)
    const docxBuffer = buildMinimalDocx([
      'Inbound Greeting: Namaste, Bambora Farms inbound line par aapka swagat hai.',
      'Outbound Greeting: Namaste, M2W Realty se bol rahi hoon, kya aap 2 minute baat kar sakte hain?',
      'Sales Pitch: Peaceful farm plots near Udaipur Rajasthan.',
      'Closing: Shukriya!'
    ]);
    const docxRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/scripts/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'bambora-v3-script.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        fileBase64: `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${docxBuffer.toString('base64')}`,
        addClaimsToKnowledgeAsUnverified: false,
        createDraftVersion: true,
        draftLabel: 'v3-docx-draft'
      })
    });
    assert.equal(docxRes.status, 201);
    const docxJson = await docxRes.json();
    assert.equal(docxJson.sourceImport.fileType, 'docx');
    assert.equal(docxJson.sourceImport.parserUsed, 'mammoth_docx');
    assert.match(docxJson.sourceImport.rawText, /Peaceful farm plots near Udaipur Rajasthan/);

    // 3. PDF File Import (parsed via pdf-parse)
    const pdfBuffer = buildMinimalPdf([
      'Inbound Greeting: Namaste M2W Realty Udaipur Farmhouse desk.',
      'Outbound Greeting: Kya aapke paas 2 minute hain Bambora Farms ke liye?',
      'Closing: Dhanyavaad M2W Realty!'
    ]);
    const pdfRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/scripts/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'bambora-v3-script.pdf',
        mimeType: 'application/pdf',
        fileBase64: pdfBuffer.toString('base64'),
        addClaimsToKnowledgeAsUnverified: false,
        createDraftVersion: true,
        draftLabel: 'v3-pdf-draft'
      })
    });
    assert.equal(pdfRes.status, 201);
    const pdfJson = await pdfRes.json();
    assert.equal(pdfJson.sourceImport.fileType, 'pdf');
    assert.equal(pdfJson.sourceImport.parserUsed, 'pdf_parse');
    assert.match(pdfJson.sourceImport.rawText, /Udaipur Farmhouse desk/i);

    // Live Sarvam v2 baseline must STILL be untouched 'live' with app_version 2!
    const versions = await srv.store.listScriptVersions('agent-bambora-sales');
    const v2 = versions.find((v) => v.sarvamAppVersion === 2);
    assert.equal(v2.lifecycleStatus, 'live');
  } finally {
    global.fetch = originalFetch;
    await srv.close();
  }
});

test('Sarvam sync fails cleanly without faking when SSO token is absent, then succeeds with MCP + 8 tests + Deploy + Rollback + explicit Outbound app_version', async () => {
  let liveRemoteVersion = 2;
  let lastPatchPayload = null;
  let lastOutboundPayload = null;
  let evalSuiteCreated = false;
  let evalRunStarted = false;

  const originalFetch = global.fetch;
  const srv = await createLifecycleTestServer({
    sarvamMcpAccessToken: '' // Initially empty to test honest SSO requirement
  });

  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    if (u.endsWith('/deployments') && method === 'GET') {
      return new Response(JSON.stringify({
        deployments: [
          {
            deployment_id: 'M2W-Realty--9492d89e-2e05',
            app_id: 'M2w-real-es-1ca006c2-df81',
            app_version: liveRemoteVersion,
            status: 'active',
            connection_configs: [{ connection_id: 'a7971842-48-58f2c77f-db32', phone_numbers: ['+917971414478'] }]
          }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (u.includes('/deployments/M2W-Realty--9492d89e-2e05')) {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_version: liveRemoteVersion,
          status: 'active',
          name: 'M2W Realty - Bambora Inbound AI',
          description: 'Inbound & outbound Bambora agent',
          channel_direction: 'inbound_outbound',
          connection_configs: [{ connection_id: 'a7971842-48-58f2c77f-db32', phone_numbers: ['+917971414478'] }],
          inbound_config: { start_time: '00:00:00', end_time: '23:59:00', allowed_days: ['Monday'], timezone: 'Asia/Kolkata' },
          webhook_config: { callback_url: 'https://m2w.example.com/api/webhooks/samvaad' }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PATCH') {
        lastPatchPayload = JSON.parse(init.body);
        liveRemoteVersion = Number(lastPatchPayload.app_version);
        return new Response(JSON.stringify({ ok: true, app_version: liveRemoteVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    }

    if (u.includes('mcp.sarvam.ai')) {
      const authHeader = init.headers?.Authorization || init.headers?.authorization || '';
      if (!authHeader.includes('valid-sso-token')) {
        return new Response(JSON.stringify({ detail: 'Unauthorized' }), {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.sarvam.ai/.well-known/oauth-protected-resource/voice-agents"' }
        });
      }
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-test-1' }
        });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: [{ name: 'agents' }, { name: 'configure_agent' }, { name: 'create_http_tool' }] }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call') {
        if (rpc.params?.name === 'agents' && rpc.params?.arguments?.action === 'commit') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, app_version: 3 }) }] }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }

    if (u.endsWith('/test-suites')) {
      evalSuiteCreated = true;
      return new Response(JSON.stringify({ test_suite_id: 'suite-m2w-1' }), {
        status: 201,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (u.includes('/test-suites/suite-m2w-1/runs')) {
      evalRunStarted = true;
      return new Response(JSON.stringify({ run_id: 'run-m2w-1', status: 'queued' }), {
        status: 202,
        headers: { 'content-type': 'application/json' }
      });
    }

    if (u.includes('/api/outbounds/v1/')) {
      lastOutboundPayload = JSON.parse(init.body);
      return new Response(JSON.stringify({ attempt_id: 'att-v3-check' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }

    return originalFetch(url, init);
  };

  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // 1. Save a local v3 draft
    const draftRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'v3-sales-script',
        commitNotes: 'Refined Hindi/Hinglish objections',
        editedConfig: {
          inboundGreeting: 'Namaste! M2W Realty mein aapka swagat hai, Bambora Farms par kya madad karoon?',
          outboundGreeting: 'Namaste! Main M2W Realty ki AI assistant bol rahi hoon, kya aapke paas Bambora Farms ke liye 2 minute hain?',
          systemPrompt: 'Polite M2W Realty voice assistant for Bambora Farms.'
        }
      })
    });
    assert.equal(draftRes.status, 201);
    const { version: v3Draft } = await draftRes.json();
    assert.equal(v3Draft.lifecycleStatus, 'local_draft');
    assert.equal(liveRemoteVersion, 2); // Live MUST stay v2

    // 2. Attempting Sarvam sync WITHOUT SSO token MUST fail honestly (409) and keep status local_draft
    const failSyncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(failSyncRes.status, 409);
    const failSyncJson = await failSyncRes.json();
    assert.equal(failSyncJson.requiresSarvamSso, true);
    assert.equal(failSyncJson.version.lifecycleStatus, 'local_draft');
    assert.ok(failSyncJson.authoringBundle?.onStartHttpToolSpec?.endpointUrl.includes('/api/crm/on-start'));

    // 3. Attempting outbound dial with an unverified local draft MUST be blocked.
    const blockedDialRes = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phone: '+919876500001',
        customerName: 'Aarav',
        consentConfirmed: true,
        overrideCallingHours: true,
        scriptVersionId: v3Draft.versionId
      })
    });
    assert.equal(blockedDialRes.status, 409);
    const blockedDialJson = await blockedDialRes.json();
    assert.equal(blockedDialJson.code, 'CRM_SCRIPT_NOT_PUBLISHED');

    // 4. Sync with valid Sarvam SSO token -> synced_draft
    const syncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sarvamAccessToken: 'valid-sso-token' })
    });
    assert.equal(syncRes.status, 200, JSON.stringify(await syncRes.clone().json()));
    const syncJson = await syncRes.json();
    assert.equal(syncJson.version.lifecycleStatus, 'synced_draft');

    // 5. Attempting deploy BEFORE commit & test MUST fail (409)
    const preTestDeploy = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/deploy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmDeploy: true })
    });
    assert.equal(preTestDeploy.status, 409);

    // 6. Commit on Sarvam MCP MUST require explicit human approval (confirmCommit: true)
    const unapprovedCommitRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sarvamAccessToken: 'valid-sso-token', commitNotes: 'Should fail without approval' })
    });
    assert.equal(unapprovedCommitRes.status, 400);
    const unapprovedCommitJson = await unapprovedCommitRes.json();
    assert.equal(unapprovedCommitJson.requiresCommitApproval, true);
    assert.equal(unapprovedCommitJson.code, 'EXPLICIT_COMMIT_APPROVAL_REQUIRED');

    const commitRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sarvamAccessToken: 'valid-sso-token',
        confirmCommit: true,
        commitNotes: 'Commit v3'
      })
    });
    assert.equal(commitRes.status, 200);
    const commitJson = await commitRes.json();
    assert.equal(commitJson.committed, true);
    assert.equal(commitJson.version.lifecycleStatus, 'committed');
    assert.equal(commitJson.version.sarvamAppVersion, 3);
    assert.equal(liveRemoteVersion, 2); // Live STILL v2!

    // 7. Paid Sarvam Cloud Evals MUST require explicit credit approval (confirmPaidSarvamEvals: true)
    const unapprovedEvalRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ includeSarvamEvals: true })
    });
    assert.equal(unapprovedEvalRes.status, 400);
    const unapprovedEvalJson = await unapprovedEvalRes.json();
    assert.equal(unapprovedEvalJson.requiresPaidEvalApproval, true);
    assert.equal(unapprovedEvalJson.code, 'PAID_SARVAM_EVAL_APPROVAL_REQUIRED');

    // Run all 8 automated conversational checks (+ approved Sarvam Evals suite on committed v3)
    const testRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ includeSarvamEvals: true, confirmPaidSarvamEvals: true })
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.testReport.total, 8);
    assert.equal(testJson.testReport.passedCount, 8);
    assert.equal(testJson.testReport.passed, true);
    assert.equal(testJson.version.lifecycleStatus, 'tested');
    assert.equal(evalSuiteCreated, true);
    assert.equal(evalRunStarted, true);
    assert.equal(testJson.testReport.sarvamEvalSuiteId, 'suite-m2w-1');
    assert.equal(testJson.testReport.sarvamEvalRunId, 'run-m2w-1');

    // 8. A tested/committed script is still not call-ready until deployment verification succeeds.
    const unverifiedVersionDial = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phone: '+919876500001',
        customerName: 'Aarav',
        consentConfirmed: true,
        overrideCallingHours: true,
        scriptVersionId: v3Draft.versionId
      })
    });
    assert.equal(unverifiedVersionDial.status, 409);
    assert.equal((await unverifiedVersionDial.json()).code, 'CRM_SCRIPT_NOT_PUBLISHED');
    assert.equal(lastOutboundPayload, null);

    // 9. Deploy Approved Version (explicit confirmDeploy: true) -> PATCHes deployment preserving +917971414478, schedule, & webhook
    const deployRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3Draft.versionId}/deploy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmDeploy: true, commitNotes: 'Approved v3 launch' })
    });
    assert.equal(deployRes.status, 200);
    const deployJson = await deployRes.json();
    assert.equal(deployJson.afterSnapshot.appVersion, 3);
    assert.equal(lastPatchPayload.app_version, 3);
    assert.equal(lastPatchPayload.connection_configs[0].phone_numbers[0], '+917971414478');
    assert.equal(lastPatchPayload.inbound_config.timezone, 'Asia/Kolkata');
    assert.equal(lastPatchPayload.webhook_config.callback_url, 'https://m2w.example.com/api/webhooks/samvaad');

    // Once the tested CRM revision is the verified live deployment, the documented outbound API is used.
    const dialRes = await originalFetch(`${srv.baseUrl}/api/telephony/outbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phone: '+919876500001',
        customerName: 'Aarav',
        consentConfirmed: true,
        overrideCallingHours: true,
        scriptVersionId: v3Draft.versionId
      })
    });
    assert.equal(dialRes.status, 201);
    const dialJson = await dialRes.json();
    assert.equal(dialJson.appVersion, 3);
    assert.equal(lastOutboundPayload.app_config.app_version, 3);
    assert.equal(lastOutboundPayload.app_config.connection_config.agent_phone_number, '+917971414478');

    // 10. Roll Back to v2 -> PATCHes deployment back to v2 preserving phone & schedule
    const rollbackRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmRollback: true, targetAppVersion: 2, reason: 'Verify rollback safety' })
    });
    assert.equal(rollbackRes.status, 200);
    const rollbackJson = await rollbackRes.json();
    assert.equal(rollbackJson.afterSnapshot.appVersion, 2);
    assert.equal(lastPatchPayload.app_version, 2);
    assert.equal(lastPatchPayload.connection_configs[0].phone_numbers[0], '+917971414478');
  } finally {
    global.fetch = originalFetch;
    await srv.close();
  }
});

test('Approving PromptProposal connects directly to AgentScriptVersion draft management without mutating live v2 & migrates cleanly', async () => {
  const srv = await createLifecycleTestServer();
  try {
    const proposal = await srv.store.createPromptProposal({
      callId: 'call-prop-link-1',
      customerIntent: 'Weekend Farmhouse',
      improvementSummary: 'Clarify human callback promise for pricing queries.',
      suggestedPromptDelta: 'Always offer senior advisor callback instead of guessing plot rate.',
      suggestedSalesStrategy: 'Ask timeline early.'
    });

    const res = await fetch(`${srv.baseUrl}/api/learning/proposals/${proposal.proposalId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.token}`
      },
      body: JSON.stringify({
        status: 'approved_for_next_version',
        reviewNotes: 'Approved for v3 draft'
      })
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.ok(json.draftScriptVersion);
    assert.equal(json.draftScriptVersion.lifecycleStatus, 'local_draft');
    assert.ok(json.draftScriptVersion.linkedProposalIds.includes(proposal.proposalId));
    assert.match(json.draftScriptVersion.editedConfig.systemPrompt, /senior advisor callback/i);

    // Live v2 remains untouched
    const versions = await srv.store.listScriptVersions('agent-bambora-sales');
    const v2 = versions.find((v) => v.sarvamAppVersion === 2);
    assert.equal(v2.lifecycleStatus, 'live');
    assert.doesNotMatch(v2.editedConfig.systemPrompt, /senior advisor callback/i);

    // Dry-run migration includes scriptVersions collection
    const seed = createSeedData(srv.config);
    const fakeModel = (items = []) => ({
      findOne: () => ({ lean: async () => items[0] || null }),
      create: async (doc) => doc
    });
    const modelsMap = new Proxy({}, { get: () => fakeModel([]) });
    const mig = await migrateStateToModels({ state: seed, models: modelsMap, dryRun: true });
    assert.equal(mig.scriptVersions.totalCandidate, 1);
    assert.equal(mig.scriptVersions.inserted, 1);
  } finally {
    await srv.close();
  }
});

test('Technical n8n/workflow docs are quarantined instead of creating customer property facts, and legacy bad KB records auto-quarantine without deletion', async () => {
  const srv = await createLifecycleTestServer();
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // Seed legacy bad imported APPROVALS claim like the live N8N_SETUP.md bug
    const legacyBad = await srv.store.createKnowledge({
      project: 'Bambora Farms',
      category: 'approvals',
      title: 'Imported APPROVALS Claim (1)',
      claim: '| **B** | `workflows/M2W-Realty-Lead-Followup.json` | `/webhook/m2w-realty-lead-followup` | Evaluate DNC + `ready_for_approved_whatsapp_template` |',
      verificationStatus: 'unverified',
      sourceReference: 'Imported script: N8N_SETUP.md',
      allowedToStateOnCall: false
    });

    // GET /api/knowledge quarantines it in place without deleting
    const kbRes = await fetch(`${srv.baseUrl}/api/knowledge`, { headers });
    assert.equal(kbRes.status, 200);
    const kbJson = await kbRes.json();
    const quarantinedRow = kbJson.items.find((x) => x.itemId === legacyBad.itemId);
    assert.ok(quarantinedRow);
    assert.equal(quarantinedRow.verificationStatus, 'quarantined');
    assert.equal(quarantinedRow.allowedToStateOnCall, false);
    assert.ok(quarantinedRow.quarantineReason);

    // Attempting to approve a technical/workflow item for customer calls MUST be rejected (400)
    const verifyBadRes = await fetch(`${srv.baseUrl}/api/knowledge/${legacyBad.itemId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ verificationStatus: 'verified', allowedToStateOnCall: true })
    });
    assert.equal(verifyBadRes.status, 400);

    // Uploading N8N_SETUP.md emits warning and keeps technical lines quarantined, NOT in customer claims
    const mdRes = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/scripts/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filename: 'N8N_SETUP.md',
        mimeType: 'text/markdown',
        fileBase64: Buffer.from(
          '| **B** | `workflows/M2W-Realty-Lead-Followup.json` | `/webhook/m2w-realty-lead-followup` | `ready_for_approved_whatsapp_template` |\n',
          'utf8'
        ).toString('base64'),
        addClaimsToKnowledgeAsUnverified: true,
        createDraftVersion: true
      })
    });
    assert.equal(mdRes.status, 201);
    const mdJson = await mdRes.json();
    assert.equal(mdJson.looksTechnicalDocument, true);
    assert.ok(mdJson.qualityWarnings.length >= 1);
    assert.equal(mdJson.extractedSections.candidateClaims.length, 0);
    assert.equal(mdJson.knowledgeAddedAsUnverified, 0);
  } finally {
    await srv.close();
  }
});

test('Sarvam MCP OAuth 2.1 + PKCE flow verifies existing agent, syncs non-destructively, masks secrets, and handles refresh & expiry', async () => {
  const originalFetch = globalThis.fetch;
  let registeredClientId = '';
  let lastAuthorizeParams = null;
  let lastTokenExchangeBody = null;
  let lastConfigureArgs = null;
  let createdNewAgent = false;
  let simulateMissingAgent = false;
  let simulateToken401 = false;
  let rejectRefreshToken = false;
  let liveRemoteVersion = 2;

  const remoteAgentState = {
    app_id: 'M2w-real-es-1ca006c2-df81',
    agent_name: 'Bambora Farms Sales Agent',
    inbound_greeting: 'Old greeting v2',
    outbound_greeting: 'Old outbound v2',
    system_prompt: 'Old prompt v2',
    llm_temperature: 0.3,
    knowledge_bases: [{ id: 'kb-existing-1', name: 'Bambora Official KB' }],
    tools: [{ name: 'existing_sarvam_tool' }],
    user_variables: [{ name: 'caller_city' }]
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, init);
    }

    if (u.endsWith('/.well-known/oauth-protected-resource/voice-agents')) {
      return new Response(
        JSON.stringify({
          resource: 'https://mcp.sarvam.ai/voice-agents',
          authorization_servers: ['https://mcp.sarvam.ai/voice-agents']
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u.endsWith('/.well-known/oauth-authorization-server/voice-agents')) {
      return new Response(
        JSON.stringify({
          issuer: 'https://mcp.sarvam.ai/voice-agents',
          authorization_endpoint: 'https://mcp.sarvam.ai/voice-agents/authorize',
          token_endpoint: 'https://mcp.sarvam.ai/voice-agents/token',
          registration_endpoint: 'https://mcp.sarvam.ai/voice-agents/register',
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none']
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents/register') {
      registeredClientId = 'sarvam-dcr-client-01';
      return new Response(
        JSON.stringify({ client_id: registeredClientId, token_endpoint_auth_method: 'none' }),
        { status: 201, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents/token') {
      const form = new URLSearchParams(String(init.body || ''));
      lastTokenExchangeBody = Object.fromEntries(form.entries());
      if (lastTokenExchangeBody.grant_type === 'refresh_token') {
        if (rejectRefreshToken) {
          return new Response(
            JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token expired' }),
            { status: 400, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            access_token: 'oauth-token-refreshed-2',
            refresh_token: 'oauth-refresh-2',
            token_type: 'Bearer',
            expires_in: 86400
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      assert.equal(lastTokenExchangeBody.grant_type, 'authorization_code');
      assert.equal(lastTokenExchangeBody.client_id, registeredClientId);
      assert.ok(lastTokenExchangeBody.code_verifier && lastTokenExchangeBody.code_verifier.length >= 43);
      return new Response(
        JSON.stringify({
          access_token: 'oauth-token-secret-1',
          refresh_token: 'oauth-refresh-1',
          token_type: 'Bearer',
          expires_in: 86400
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u.includes('/deployments/M2W-Realty--9492d89e-2e05')) {
      return new Response(
        JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_version: liveRemoteVersion,
          status: 'active',
          name: 'M2W Realty - Bambora Inbound AI',
          connection_configs: [{ connection_id: 'a7971842-48-58f2c77f-db32', phone_numbers: ['+917971414478'] }]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents') {
      const authHeader = init.headers?.Authorization || init.headers?.authorization || '';
      const validTokens = ['oauth-token-secret-1', 'oauth-token-refreshed-2'];
      if (
        (simulateToken401 && authHeader.includes('oauth-token-secret-1')) ||
        !validTokens.some((tok) => authHeader.includes(tok))
      ) {
        return new Response(JSON.stringify({ detail: 'Token expired' }), {
          status: 401,
          headers: {
            'www-authenticate': 'Bearer error="invalid_token", resource_metadata="https://mcp.sarvam.ai/.well-known/oauth-protected-resource/voice-agents"'
          }
        });
      }

      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-oauth-1' }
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
                { name: 'agents', inputSchema: { properties: { action: { enum: ['get', 'list', 'commit'] }, app_id: {} } } },
                {
                  name: 'configure_agent',
                  inputSchema: {
                    properties: {
                      app_id: {},
                      agent_name: {},
                      inbound_greeting: {},
                      outbound_greeting: {},
                      system_prompt: {},
                      knowledge_bases: {},
                      tools: {},
                      user_variables: {}
                    }
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (rpc.method === 'tools/call') {
        const toolName = rpc.params?.name;
        const toolArgs = rpc.params?.arguments || {};
        if (toolName === 'create_agent' || toolArgs.action === 'create') {
          createdNewAgent = true;
        }
        if (toolName === 'agents' && toolArgs.action === 'get') {
          if (simulateMissingAgent) {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: rpc.id,
                result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'Agent not found' }) }] }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify(remoteAgentState) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (toolName === 'agents' && toolArgs.action === 'list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ agents: simulateMissingAgent ? [] : [remoteAgentState] }) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (toolName === 'configure_agent') {
          lastConfigureArgs = toolArgs;
          if (toolArgs.inbound_greeting) remoteAgentState.inbound_greeting = toolArgs.inbound_greeting;
          if (toolArgs.outbound_greeting) remoteAgentState.outbound_greeting = toolArgs.outbound_greeting;
          if (toolArgs.system_prompt) remoteAgentState.system_prompt = toolArgs.system_prompt;
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, agent: remoteAgentState }) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (toolName === 'agents' && toolArgs.action === 'commit') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, app_version: 3 }) }] }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
      }
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const srv = await createLifecycleTestServer();
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // 1. Start OAuth 2.1 + PKCE flow
    const startRes = await originalFetch(`${srv.baseUrl}/api/integrations/sarvam-oauth/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ redirectOrigin: 'http://localhost:5173', returnPath: '/agents' })
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.ok, true);
    const authUrl = new URL(startJson.authorizationUrl);
    lastAuthorizeParams = Object.fromEntries(authUrl.searchParams.entries());
    assert.equal(lastAuthorizeParams.code_challenge_method, 'S256');
    assert.equal(lastAuthorizeParams.response_type, 'code');
    assert.ok(lastAuthorizeParams.state);
    assert.equal(lastAuthorizeParams.client_id, 'sarvam-dcr-client-01');

    // 2. Simulate Sarvam SSO browser callback redirecting to backend callback endpoint
    const cbRes = await originalFetch(
      `${srv.baseUrl}/api/integrations/sarvam-oauth/callback?code=auth-code-pkce-99&state=${encodeURIComponent(lastAuthorizeParams.state)}&iss=${encodeURIComponent('https://mcp.sarvam.ai/voice-agents')}`,
      { redirect: 'manual' }
    );
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get('location'), 'http://localhost:5173/agents?sarvam_oauth=connected');

    // 3. Verify tokens are NEVER exposed in GET /settings, /integrations/status, or /integrations/sarvam-oauth/status
    const [settingsRes, intStatusRes, oauthStatusRes] = await Promise.all([
      originalFetch(`${srv.baseUrl}/api/settings`, { headers }),
      originalFetch(`${srv.baseUrl}/api/integrations/status`, { headers }),
      originalFetch(`${srv.baseUrl}/api/integrations/sarvam-oauth/status?probe=1`, { headers })
    ]);
    const [settingsRaw, intRaw, oauthStatusJson] = await Promise.all([
      settingsRes.text(),
      intStatusRes.text(),
      oauthStatusRes.json()
    ]);
    assert.equal(intStatusRes.status, 200);
    assert.doesNotMatch(settingsRaw, /oauth-token-secret-1/);
    assert.doesNotMatch(settingsRaw, /oauth-refresh-1/);
    assert.doesNotMatch(intRaw, /oauth-token-secret-1/);
    assert.doesNotMatch(intRaw, /oauth-refresh-1/);
    assert.equal(oauthStatusJson.mcpAuth.connected, true);
    assert.equal(oauthStatusJson.mcpAuth.hasRefreshToken, true);
    assert.equal(oauthStatusJson.workspaceVerification.agentFound, true);

    // 4. Create v3 local draft and sync using stored OAuth session (no manual token needed!)
    const draftRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'v3 OAuth Sync Test',
        editedConfig: {
          inboundGreeting: 'Namaste Bambora OAuth v3 inbound',
          outboundGreeting: 'Namaste Bambora OAuth v3 outbound',
          systemPrompt: 'Polite M2W Realty v3 instructions verified cleanly.'
        }
      })
    });
    assert.equal(draftRes.status, 201);
    const { version: v3 } = await draftRes.json();

    const syncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.synced, true);
    assert.equal(createdNewAgent, false);
    assert.equal(lastConfigureArgs.app_id, 'M2w-real-es-1ca006c2-df81');
    assert.equal(lastConfigureArgs.knowledge_bases, undefined);
    assert.equal(lastConfigureArgs.tools, undefined);
    assert.equal(lastConfigureArgs.user_variables, undefined);
    assert.equal(syncJson.preservedSummary.knowledgeBasesPreservedCount, 1);
    assert.equal(syncJson.preservedSummary.toolsPreservedCount, 1);
    assert.equal(syncJson.preservedSummary.variablesPreservedCount, 1);
    assert.equal(syncJson.draftVerification.verified, true);
    assert.equal(syncJson.draftVerification.inboundGreetingMatched, true);
    assert.equal(syncJson.draftVerification.promptMatched, true);

    // 5. Read-back endpoint returns matching draft verification before Commit
    const verifyDraftRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/verify-sarvam-draft`, {
      headers
    });
    assert.equal(verifyDraftRes.status, 200);
    const verifyDraftJson = await verifyDraftRes.json();
    assert.equal(verifyDraftJson.draftVerification.verified, true);
    assert.equal(verifyDraftJson.draftVerification.preserved.knowledgeBasesPreservedCount, 1);

    // 6. Auto-refresh recovers seamlessly when Sarvam returns 401 on the old token
    simulateToken401 = true;
    const refreshSyncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(refreshSyncRes.status, 200);
    const afterRefreshStatus = await (await originalFetch(`${srv.baseUrl}/api/integrations/sarvam-oauth/status`, { headers })).json();
    assert.equal(afterRefreshStatus.mcpAuth.connected, true);

    // 7. Missing existing agent MUST abort with workspaceMismatch instead of creating another agent
    simulateMissingAgent = true;
    const mismatchRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(mismatchRes.status, 409);
    const mismatchJson = await mismatchRes.json();
    assert.equal(mismatchJson.workspaceMismatch, true);
    assert.equal(createdNewAgent, false);
    simulateMissingAgent = false;

    // 8. Revoked refresh token surfaces clean expired state
    rejectRefreshToken = true;
    const expiredRefreshRes = await originalFetch(`${srv.baseUrl}/api/integrations/sarvam-oauth/refresh`, {
      method: 'POST',
      headers
    });
    assert.equal(expiredRefreshRes.status, 401);
    const expiredJson = await expiredRefreshRes.json();
    assert.equal(expiredJson.expired, true);
    assert.equal(expiredJson.requiresSarvamSso, true);

    // 9. Disconnect clears OAuth tokens without altering live v2
    const disconnectRes = await originalFetch(`${srv.baseUrl}/api/integrations/sarvam-oauth/disconnect`, {
      method: 'POST',
      headers
    });
    assert.equal(disconnectRes.status, 200);
    const disconnectJson = await disconnectRes.json();
    assert.equal(disconnectJson.mcpAuth.connected, false);
    assert.equal(liveRemoteVersion, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('Go Live progress unlocks after commit + post-commit 8/8 checks, preserves existing transfer tool on draft sync, and verifies committed version on Sarvam', async () => {
  // 1. Frontend progress helper regression assertions (exact pre-commit vs post-commit unlock behavior)
  const mcpConnected = { connected: true, isExpired: false };
  const preCommitPassProgress = computeSarvamPublishProgress({
    version: {
      lifecycleStatus: 'local_draft',
      sarvamAppVersion: null,
      testReport: { passed: true, passedCount: 8, total: 8, testedSarvamAppVersion: 0 }
    },
    mcpAuth: mcpConnected
  });
  assert.equal(preCommitPassProgress.committed, false);
  assert.equal(preCommitPassProgress.testedPostCommit, false);
  assert.equal(preCommitPassProgress.readyToPublish, false);
  assert.equal(preCommitPassProgress.blockingStep, 'upload');

  const postCommitPendingTest = computeSarvamPublishProgress({
    version: {
      lifecycleStatus: 'committed',
      sarvamAppVersion: 3,
      sarvamSyncMeta: { draftVerification: { verified: true } },
      testReport: { passed: true, passedCount: 8, total: 8, testedSarvamAppVersion: 0 }
    },
    mcpAuth: mcpConnected
  });
  assert.equal(postCommitPendingTest.committed, true);
  assert.equal(postCommitPendingTest.testedPostCommit, false);
  assert.equal(postCommitPendingTest.readyToPublish, false);
  assert.equal(postCommitPendingTest.blockingStep, 'test_post_commit');

  const readyToPublishProgress = computeSarvamPublishProgress({
    version: {
      lifecycleStatus: 'tested',
      sarvamAppVersion: 3,
      sarvamSyncMeta: { draftVerification: { verified: true } },
      testReport: { passed: true, passedCount: 8, total: 8, testedSarvamAppVersion: 3 }
    },
    mcpAuth: mcpConnected
  });
  assert.equal(readyToPublishProgress.committed, true);
  assert.equal(readyToPublishProgress.testedPostCommit, true);
  assert.equal(readyToPublishProgress.readyToPublish, true);
  assert.equal(readyToPublishProgress.blockingReason, '');

  // 2. End-to-end Modern MCP publishing verification against operation-based Sarvam MCP mock
  const originalFetch = globalThis.fetch;
  let liveDeploymentVersion = 2;
  let lastConfigureArgs = null;
  let lastPatchBody = null;
  let simulateReadbackPromptMismatch = false;
  let simulateCommitReadbackUnconfirmed = false;

  const remoteAgent = {
    id: 'M2w-real-es-1ca006c2-df81',
    name: 'Bambora Farms Sales Agent',
    config: { llm_config: { agent_config: { global_tool_names: [] } } },
    languages: { initial_language_name: 'Hindi', supported_languages: ['Hindi', 'English'] },
    voice: {
      internal_id: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1',
      config_version: '2.0',
      speech_settings: { pitch: null, pace: 1.0, volume: null }
    },
    intro: { audio: 'Old inbound v2' },
    prompt_text: {
      initial_state_name: 'start',
      states: {
        start: {
          instructions: 'Original Sarvam draft instructions',
          prompt_sha: 'sha-orig-1'
        }
      }
    },
    call_handling: {
      call_transfer_config: {
        type: 'blind',
        destination: { type: 'phone', phone_number: { type: 'static', value: '+919876500999' } }
      }
    },
    versions: [
      { app_version: 3, status: 'draft' },
      { app_version: 2, status: 'committed' }
    ]
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (u.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, init);
    }

    if (u.endsWith('/deployments/M2W-Realty--9492d89e-2e05')) {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_version: liveDeploymentVersion,
          status: 'active',
          name: 'M2W Realty - Bambora Inbound AI',
          connection_configs: [{ connection_id: 'a7971842-48-58f2c77f-db32', phone_numbers: ['+917971414478'] }],
          inbound_config: { start_time: '00:00:00', end_time: '23:59:00', timezone: 'Asia/Kolkata' },
          webhook_config: { callback_url: 'https://m2w.example.com/api/webhooks/samvaad' }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PATCH') {
        lastPatchBody = JSON.parse(init.body);
        liveDeploymentVersion = Number(lastPatchBody.app_version);
        return new Response(JSON.stringify({ app_version: liveDeploymentVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
    }

    if (u === 'https://mcp.sarvam.ai/voice-agents') {
      const rpc = JSON.parse(init.body || '{}');
      if (rpc.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-modern-1' }
        });
      }
      if (rpc.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      if (rpc.method === 'tools/list') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'agents', inputSchema: { properties: { operation: { enum: ['list', 'get', 'list_voices', 'commit'] }, id: {}, params: {} } } },
              { name: 'configure_agent', inputSchema: { properties: { agent_id: {}, config: {}, prompt_edits: {}, prompt_append: {}, prompt_scope: {}, expected_prompt_sha: {}, dry_run: {} } } }
            ]
          }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (rpc.method === 'tools/call') {
        const name = rpc.params?.name;
        const args = rpc.params?.arguments || {};
        if (name === 'agents' && args.operation === 'list_voices') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  voices: [{ internal_id: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1', name: 'Priya' }]
                })
              }]
            }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (name === 'agents' && args.operation === 'get') {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify(remoteAgent) }] }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (name === 'configure_agent') {
          lastConfigureArgs = args;
          if (args.config?.intro_message_config?.audio) {
            remoteAgent.intro.audio = args.config.intro_message_config.audio;
          }
          if (args.config?.interaction_config && 'call_transfer_config' in args.config.interaction_config) {
            remoteAgent.call_handling.call_transfer_config = args.config.interaction_config.call_transfer_config;
            remoteAgent.config.llm_config.agent_config.global_tool_names = args.config.interaction_config.call_transfer_config
              ? ['call_transfer']
              : [];
          }
          if (Array.isArray(args.prompt_edits) && args.prompt_edits[0]?.new_text) {
            remoteAgent.prompt_text.states.start.instructions = simulateReadbackPromptMismatch
              ? 'Completely wrong unrelated prompt'
              : args.prompt_edits[0].new_text;
            remoteAgent.prompt_text.states.start.prompt_sha = 'sha-updated-2';
          }
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, changed: ['intro_message_config', 'prompt_text'], not_applied: [] }) }] }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (name === 'agents' && args.operation === 'commit') {
          if (!simulateCommitReadbackUnconfirmed) {
            remoteAgent.versions = [
              { app_version: 3, status: 'committed', app_version_description: args.params?.app_version_description || '' },
              { app_version: 2, status: 'committed' }
            ];
          }
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, app_version: 3 }) }] }
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const srv = await createLifecycleTestServer({
    sarvamMcpAccessToken: 'valid-modern-sso'
  });
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    const draftRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'v3 Production Candidate',
        editedConfig: {
          inboundGreeting: 'Namaste! M2W Realty Bambora Farms desk se bol rahi hoon.',
          outboundGreeting: 'Namaste! M2W Realty se bol rahi hoon.',
          systemPrompt: 'Verified Bambora Farms v3 sales flow with polite pricing handoff.'
        }
      })
    });
    assert.equal(draftRes.status, 201);
    const { version: v3 } = await draftRes.json();

    // First test mismatch honesty on draftVerification
    simulateReadbackPromptMismatch = true;
    const mismatchSyncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(mismatchSyncRes.status, 200);
    const mismatchSyncJson = await mismatchSyncRes.json();
    assert.equal(mismatchSyncJson.draftVerification.verified, false);
    assert.equal(mismatchSyncJson.draftVerification.promptMatched, false);

    // Sync cleanly now — verify existing call_transfer_config on Sarvam was NOT erased!
    simulateReadbackPromptMismatch = false;
    const syncRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/sync-sarvam`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(lastConfigureArgs.config?.interaction_config?.call_transfer_config?.destination?.phone_number?.value, '+919876500999');
    assert.equal(lastConfigureArgs.config?.llm_config?.agent_config?.global_tool_names, undefined);
    assert.equal(lastConfigureArgs.config?.interaction_config?.vad_config?.primary_vad, 'basic-vad');
    assert.equal(lastConfigureArgs.config?.interaction_config?.allow_interrupt_during_playback, true);
    assert.equal(remoteAgent.call_handling.call_transfer_config.destination.phone_number.value, '+919876500999');
    assert.equal(syncJson.draftVerification.verified, true);
    assert.equal(syncJson.draftVerification.inboundGreetingMatched, true);
    assert.equal(syncJson.draftVerification.promptMatched, true);
    assert.equal(syncJson.draftVerification.callTransferToolMatched, true);
    assert.equal(syncJson.draftVerification.callTransferPromptReferenceMatched, true);

    // Commit MUST verify on read-back; fails cleanly if read-back leaves v3 as draft
    simulateCommitReadbackUnconfirmed = true;
    const failedCommitRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmCommit: true, commitNotes: 'Expect verify fail' })
    });
    assert.equal(failedCommitRes.status, 502);

    // Now read-back confirms v3 status === 'committed'
    simulateCommitReadbackUnconfirmed = false;
    const commitRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/commit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmCommit: true, commitNotes: 'Verified v3 commit' })
    });
    assert.equal(commitRes.status, 200);
    const commitJson = await commitRes.json();
    assert.equal(commitJson.committed, true);
    assert.equal(commitJson.verifiedOnSarvam, true);
    assert.equal(commitJson.version.sarvamAppVersion, 3);
    assert.equal(liveDeploymentVersion, 2);

    // Run post-commit 8/8 checks so testedSarvamAppVersion === 3 & Go Live unlocks
    const testRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.version.lifecycleStatus, 'tested');
    assert.equal(testJson.version.testReport.testedSarvamAppVersion, 3);

    // Explicit Go Live PATCHes existing deployment, verifies app_version === 3, and returns refreshed liveState
    const deployRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${v3.versionId}/deploy`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ confirmDeploy: true })
    });
    assert.equal(deployRes.status, 200);
    const deployJson = await deployRes.json();
    assert.equal(deployJson.deployed, true);
    assert.equal(deployJson.afterSnapshot.appVersion, 3);
    assert.equal(deployJson.liveState.summary.appVersion, 3);
    assert.equal(lastPatchBody.app_version, 3);
    assert.equal(lastPatchBody.connection_configs[0].phone_numbers[0], '+917971414478');
    assert.equal(lastPatchBody.inbound_config.timezone, 'Asia/Kolkata');
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});

test('TEST B & TEST R: forceKeepMyChanges resolves revision conflicts cleanly, and disputed/coaching/unreviewed KB claims are quarantined without deletion', async () => {
  const srv = await createLifecycleTestServer();
  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // 1. Create initial draft (rev 1)
    const d1 = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        editedConfig: {
          inboundGreeting: 'Namaste ji, एम टू डब्ल्यू रियल्टी से Priya bol rahi hoon.',
          outboundGreeting: 'Namaste ji, एम टू डब्ल्यू रियल्टी से Priya baat kar rahi hoon.'
        }
      })
    });
    assert.equal(d1.status, 201);
    const { version: v1 } = await d1.json();
    assert.equal(v1.revision, 1);

    // 2. Save again to advance to rev 2
    const d2 = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: v1.versionId,
        expectedRevision: 1,
        editedConfig: {
          inboundGreeting: 'Namaste ji, एम टू डब्ल्यू रियल्टी Bambora Farms desk se Priya bol rahi hoon.'
        }
      })
    });
    assert.equal(d2.status, 201);
    const { version: v2 } = await d2.json();
    assert.equal(v2.revision, 2);

    // 3. Stale expectedRevision=1 with forceKeepMyChanges=true succeeds cleanly without 409 self-conflict
    const d3 = await fetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: v1.versionId,
        expectedRevision: 1,
        forceKeepMyChanges: true,
        editedConfig: {
          inboundGreeting: 'Namaste! एम टू डब्ल्यू रियल्टी से Priya bol rahi hoon, Bambora Farms ke baare mein aapki kya madad karoon?'
        }
      })
    });
    assert.equal(d3.status, 201);
    const { version: v3 } = await d3.json();
    assert.equal(v3.revision, 3);

    // 4. Seed disputed Tijara/Bhiwadi item, coaching note item, and unreviewed Suggested Info item
    const badDisputed = await srv.store.createKnowledge({
      project: 'Bambora Farms',
      category: 'location',
      title: 'Suggested LOCATION Info (20)',
      claim: 'Bhiwadi/Kotkasim near Tijara airport got site clearance 18 Nov 2015.',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    });
    const badProximity = await srv.store.createKnowledge({
      project: 'Bambora Farms',
      category: 'location',
      title: 'Unverified Proximity Claim',
      claim: 'Bambora Farms is 10-15 minutes from Udaipur city center.',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    });
    const badCoaching = await srv.store.createKnowledge({
      project: 'Bambora Farms',
      category: 'pricing',
      title: 'Suggested PRICING Info (12)',
      claim: 'COACHING NOTE Do not mention price in the first 20–30 seconds.',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    });
    const badSuggested = await srv.store.createKnowledge({
      project: 'Bambora Farms',
      category: 'pricing',
      title: 'Suggested PRICING Info (11)',
      claim: 'Current working base-rate reference ₹12,000 per square yard.',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    });

    const kbRes = await fetch(`${srv.baseUrl}/api/agents/knowledge/items`, { headers });
    assert.equal(kbRes.status, 200);
    const kbJson = await kbRes.json();

    const rDisputed = kbJson.items.find((i) => i.itemId === badDisputed.itemId);
    const rProximity = kbJson.items.find((i) => i.itemId === badProximity.itemId);
    const rCoaching = kbJson.items.find((i) => i.itemId === badCoaching.itemId);
    const rSuggested = kbJson.items.find((i) => i.itemId === badSuggested.itemId);

    assert.equal(rDisputed.verificationStatus, 'disputed');
    assert.equal(rDisputed.allowedToStateOnCall, false);
    assert.equal(rProximity.verificationStatus, 'disputed');
    assert.equal(rProximity.allowedToStateOnCall, false);
    assert.equal(rCoaching.verificationStatus, 'quarantined');
    assert.equal(rCoaching.allowedToStateOnCall, false);
    assert.equal(rSuggested.verificationStatus, 'unverified');
    assert.equal(rSuggested.allowedToStateOnCall, false);

    // Attempting to approve a disputed claim for live customer calls is blocked (400)
    const approveDisputedRes = await fetch(`${srv.baseUrl}/api/agents/knowledge/items/${badDisputed.itemId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ verificationStatus: 'verified', allowedToStateOnCall: true })
    });
    assert.equal(approveDisputedRes.status, 400);
  } finally {
    await srv.close();
  }
});

test('Task 8 Regression Suite (Tests A-N): Simple/Advanced sync, Save+Refresh, Restart survival, Publish draft archiving, and zero "hi i am sumit" / "near Udaipur" resurgence', async () => {
  const originalFetch = globalThis.fetch;
  const srv = await createLifecycleTestServer({
    sarvamApiKey: '',
    samvaadApiKey: 'sv_live_samvaad_key',
    sarvamOrgId: 'org-m2w',
    sarvamWorkspaceId: 'ws-m2w',
    samvaadExpectedAppId: 'M2w-real-es-1ca006c2-df81',
    samvaadExpectedDeploymentId: 'M2W-Realty--9492d89e-2e05',
    sarvamAppVersion: 19,
    sarvamConnectionId: 'conn-vobiz-7965860856',
    sarvamMcpAccessToken: 'mcp_valid_oauth_token'
  });

  let remoteDraftPrompt = '';
  let remoteInboundGreeting = '';
  let remoteDraftVersion = 20;
  let remoteLiveVersion = 19;
  let remoteDeploymentVersion = 19;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/deployments/M2W-Realty--9492d89e-2e05') && (!init.method || init.method === 'GET')) {
      return new Response(
        JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_version: remoteDeploymentVersion,
          status: 'active',
          phone_numbers: ['+917971414478'],
          connection_id: 'conn-vobiz-7965860856',
          is_outbound_available: true
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/deployments/M2W-Realty--9492d89e-2e05') && ['PATCH', 'PUT', 'POST'].includes(init.method)) {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      if (body.app_version !== undefined) remoteDeploymentVersion = Number(body.app_version);
      return new Response(
        JSON.stringify({
          deployment_id: 'M2W-Realty--9492d89e-2e05',
          app_id: 'M2w-real-es-1ca006c2-df81',
          app_version: remoteDeploymentVersion,
          status: body.status || 'active',
          phone_numbers: ['+917971414478'],
          connection_id: 'conn-vobiz-7965860856',
          is_outbound_available: true
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('mcp.sarvam.ai') || u.startsWith('https://apps.sarvam.ai/api/mcp')) {
      const rpc = init.body ? JSON.parse(String(init.body)) : {};
      if (rpc.method === 'initialize') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {} } }),
          { status: 200, headers: { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-reg-an' } }
        );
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
                { name: 'agents' },
                { name: 'get_agent', inputSchema: { properties: { app_id: { type: 'string' } } } },
                {
                  name: 'configure_agent',
                  inputSchema: {
                    properties: {
                      app_id: { type: 'string' },
                      inbound_greeting: { type: 'string' },
                      outbound_greeting: { type: 'string' },
                      system_prompt: { type: 'string' }
                    }
                  }
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (rpc.method === 'tools/call') {
        const { name, arguments: args } = rpc.params || {};
        if (name === 'get_agent') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      app_id: 'M2w-real-es-1ca006c2-df81',
                      name: 'Bambora Farms Sales Agent',
                      inbound_greeting: remoteInboundGreeting,
                      system_prompt: remoteDraftPrompt,
                      draft_version: remoteDraftVersion,
                      live_version: remoteLiveVersion,
                      committed_versions: [3, 19, remoteLiveVersion]
                    })
                  }
                ]
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (name === 'configure_agent') {
          if (args.inbound_greeting) remoteInboundGreeting = args.inbound_greeting;
          if (args.system_prompt) remoteDraftPrompt = args.system_prompt;
          remoteDraftVersion += 1;
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, draft_version: remoteDraftVersion }) }] }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (name === 'commit_agent_version' || (name === 'agents' && (args?.action === 'commit' || args?.operation === 'commit'))) {
          remoteLiveVersion = remoteDraftVersion;
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      ok: true,
                      app_id: 'M2w-real-es-1ca006c2-df81',
                      app_version: remoteLiveVersion
                    })
                  }
                ]
              }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
    }
    return originalFetch(url, init);
  };

  try {
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.token}`
    };

    // Seed an older stale committed draft ("hi i am sumit" + legacy Udaipur pitch) to simulate the exact P0 bug scenario
    const staleSumitDraft = await srv.store.createScriptVersion({
      agentId: 'agent-bambora-sales',
      versionNumber: 17,
      label: 'v17-draft',
      sarvamAppVersion: 14,
      lifecycleStatus: 'committed',
      editedConfig: {
        name: 'Bambora Farms Sales Agent',
        inboundGreeting: 'hi i am sumit',
        outboundGreeting: 'hi i am sumit',
        salesPitch: 'Introduce yourself as Priya calling from M2W Realty regarding Bambora Farms.',
        systemPrompt: '## 4. INBOUND CALL GREETING\n"hi i am sumit"\n\n## 5. OUTBOUND CALL GREETING\n"hi i am sumit"\n\nएम टू डब्ल्यू रियल्टी'
      }
    });
    assert.equal(staleSumitDraft.lifecycleStatus, 'committed');

    // Test A, B, C, D: Create a newer draft and edit Inbound Greeting, Outbound Greeting, Main Sales Script, Speaking Rules & Objections in Simple Mode
    const masterBasePrompt = [
      '# M2W REALTY — BAMBORA FARMS',
      '## 1. AGENT IDENTITY',
      'You are Priya representing M2W Realty (एम टू डब्ल्यू रियल्टी) and Bambora Farms.',
      '## 3. NATURAL CONVERSATION RULES',
      '- Speak natural conversational Hindi and Hinglish.',
      '## 4. INBOUND CALL GREETING',
      '"Old inbound greeting"',
      '## 5. OUTBOUND CALL GREETING',
      '"Old outbound greeting"',
      '## 6. VERIFIED PROJECT INFORMATION',
      'Do not describe Bambora Farms as near Udaipur.',
      '## 7. MAIN SALES OBJECTIVE',
      "Your goal is to understand the customer's needs and help them take a suitable next step.",
      '## 11. OBJECTION HANDLING',
      'Always listen before responding.'
    ].join('\n\n');

    const saveRes1 = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        label: 'v24-master-draft',
        forceKeepMyChanges: true,
        editedConfig: {
          inboundGreeting: 'Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai. Bataiye, main aapki kaise help kar sakti hoon?',
          outboundGreeting: 'Namaste {{user_name}} ji, एम टू डब्ल्यू रियल्टी se Priya baat kar rahi hoon. Aapne farmhouse ke regarding enquiry ki thi. Kya abhi do minute baat kar sakte hain?',
          salesPitch: "Your goal is to understand the customer's needs and help them take a suitable next step.\n\nAap farmhouse personal use ke liye explore kar rahe hain ya investment ke purpose se?",
          conversationRules: [
            'Speak natural conversational Hindi and Hinglish.',
            'Keep replies short, generally one to three spoken sentences.'
          ],
          objectionHandling: [
            '"Price bahut zyada hai." -> "Ji, samajh sakti hoon. Aapka comfortable budget kya rahega?"'
          ],
          systemPrompt: masterBasePrompt,
          promptMode: 'exact_sarvam'
        }
      })
    });
    assert.equal(saveRes1.status, 201);
    const { version: savedV24 } = await saveRes1.json();

    // Refresh check (Tests A, B, C, D, E): GET /api/agents/:id/versions
    const refreshRes1 = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions`, { headers });
    assert.equal(refreshRes1.status, 200);
    const refreshData1 = await refreshRes1.json();
    assert.equal(refreshData1.statusSummary.activeVersionId, savedV24.versionId);
    const activeAfterSave = refreshData1.versions.find((v) => v.versionId === refreshData1.statusSummary.activeVersionId);
    assert.equal(
      activeAfterSave.editedConfig.inboundGreeting,
      'Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai. Bataiye, main aapki kaise help kar sakti hoon?'
    );
    assert.equal(
      activeAfterSave.editedConfig.outboundGreeting,
      'Namaste {{user_name}} ji, एम टू डब्ल्यू रियल्टी se Priya baat kar rahi hoon. Aapne farmhouse ke regarding enquiry ki thi. Kya abhi do minute baat kar sakte hain?'
    );
    assert.ok(!activeAfterSave.editedConfig.salesPitch.includes('near Udaipur'));
    assert.ok(activeAfterSave.editedConfig.conversationRules.includes('Keep replies short, generally one to three spoken sentences.'));
    assert.ok(activeAfterSave.editedConfig.objectionHandling.some((o) => o.includes('Price bahut zyada hai')));
    // Test E: Advanced systemPrompt reflects Simple Mode greetings and rules
    assert.ok(activeAfterSave.editedConfig.systemPrompt.includes('Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai.'));
    assert.ok(activeAfterSave.editedConfig.systemPrompt.includes('Namaste {{user_name}} ji, एम टू डब्ल्यू रियल्टी se Priya baat kar rahi hoon.'));

    // Test F: Edit Advanced systemPrompt directly, save, verify Simple Mode greetings update from Advanced prompt without stale overwrite
    const updatedAdvancedPrompt = activeAfterSave.editedConfig.systemPrompt.replace(
      'Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai. Bataiye, main aapki kaise help kar sakti hoon?',
      'Namaste ji, एम टू डब्ल्यू रियल्टी Bambora Farms desk mein aapka swagat hai. Main aapki kaise help kar sakti hoon?'
    );
    const saveRes2 = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions/draft`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        versionId: savedV24.versionId,
        expectedRevision: activeAfterSave.revision,
        editedConfig: {
          ...activeAfterSave.editedConfig,
          systemPrompt: updatedAdvancedPrompt
        }
      })
    });
    assert.equal(saveRes2.status, 201);
    const { version: afterAdvEdit } = await saveRes2.json();
    assert.equal(
      afterAdvEdit.editedConfig.inboundGreeting,
      'Namaste ji, एम टू डब्ल्यू रियल्टी Bambora Farms desk mein aapka swagat hai. Main aapki kaise help kar sakti hoon?'
    );

    // Test G: Reload persistent store from disk (simulating backend restart) and verify draft persists
    const reloadedStore = await createDataStore(srv.config, {
      dataFilePath: srv.dataFilePath,
      forceLocalStore: true,
      skipSampleSeed: true
    });
    const persistedAfterRestart = await reloadedStore.getScriptVersion(savedV24.versionId);
    assert.equal(
      persistedAfterRestart.editedConfig.inboundGreeting,
      'Namaste ji, एम टू डब्ल्यू रियल्टी Bambora Farms desk mein aapka swagat hai. Main aapki kaise help kar sakti hoon?'
    );

    // Test H: Sync draft to Sarvam remote draft and verify read-back match
    const syncRes = await originalFetch(
      `${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${savedV24.versionId}/sync-sarvam`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          expectedRevision: afterAdvEdit.revision,
          forceRemoteOverwrite: true
        })
      }
    );
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.synced, true);
    assert.equal(syncJson.version.lifecycleStatus, 'synced_draft');
    assert.equal(syncJson.draftVerification.inboundGreetingMatched, true);
    assert.equal(syncJson.draftVerification.promptMatched, true);

    // Test I: Commit Sarvam version and verify version number increments
    const commitRes = await originalFetch(
      `${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${savedV24.versionId}/commit`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          confirmCommit: true,
          expectedRevision: syncJson.version.revision,
          commitNotes: 'Commit Master Script regression test'
        })
      }
    );
    assert.equal(commitRes.status, 200);
    const commitJson = await commitRes.json();
    assert.equal(commitJson.committed, true);
    assert.equal(commitJson.version.lifecycleStatus, 'committed');
    assert.ok(commitJson.version.sarvamAppVersion > 19);

    // Test J: Run 8-point checks against committed draft
    const testRes = await originalFetch(
      `${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${savedV24.versionId}/test`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ includeSarvamEvals: false })
      }
    );
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.testReport.passed, true);
    assert.equal(testJson.testReport.passedCount, 8);
    assert.equal(testJson.testReport.total, 8);

    // Test K: Require explicit administrator approval before live deployment
    const unapprovedDeployRes = await originalFetch(
      `${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${savedV24.versionId}/deploy`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ confirmDeploy: false })
      }
    );
    assert.equal(unapprovedDeployRes.status, 400);

    // Test L, M, N: Approved deployment updates live deployment AND archives older uncommitted/committed drafts ("hi i am sumit") so they NEVER resurface after publish
    const approvedDeployRes = await originalFetch(
      `${srv.baseUrl}/api/agents/agent-bambora-sales/versions/${savedV24.versionId}/deploy`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          confirmDeploy: true,
          expectedRevision: testJson.version.revision,
          commitNotes: 'Approved Master Script deployment'
        })
      }
    );
    assert.equal(approvedDeployRes.status, 200);
    const deployJson = await approvedDeployRes.json();
    assert.equal(deployJson.deployed, true);
    assert.equal(deployJson.version.lifecycleStatus, 'live');

    // Reload CRM versions endpoint after publish (Tests L, M, N)
    const afterPublishRes = await originalFetch(`${srv.baseUrl}/api/agents/agent-bambora-sales/versions`, { headers });
    assert.equal(afterPublishRes.status, 200);
    const afterPublishData = await afterPublishRes.json();
    assert.equal(afterPublishData.statusSummary.activeVersionId, savedV24.versionId);
    assert.equal(afterPublishData.statusSummary.derivedStatusLabel, 'Live and Verified');

    const staleV17AfterPublish = afterPublishData.versions.find((v) => v.versionId === staleSumitDraft.versionId);
    assert.equal(staleV17AfterPublish.lifecycleStatus, 'archived');

    const activeVersionAfterPublish = afterPublishData.versions.find(
      (v) => v.versionId === afterPublishData.statusSummary.activeVersionId
    );
    assert.ok(!activeVersionAfterPublish.editedConfig.inboundGreeting.includes('sumit'));
    assert.ok(!activeVersionAfterPublish.editedConfig.outboundGreeting.includes('sumit'));
    assert.ok(!activeVersionAfterPublish.editedConfig.salesPitch.includes('near Udaipur'));
  } finally {
    globalThis.fetch = originalFetch;
    await srv.close();
  }
});


