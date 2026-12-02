import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDataStore } from '../src/db/store.js';
import {
  buildSarvamAuthoringBundle,
  pickAuthoritativeActiveVersion,
  saveLocalDraftVersion
} from '../src/services/scriptLifecycle.js';
import {
  chooseInitialAgentVersion,
  findCurrentAgentDraft,
  hasAffirmativeRejectedLocationClaim,
  sanitizeRejectedLocationClaims,
  verifySavedDraftReadback
} from '../../client/src/lib/agentDraftSelection.js';

const TEST_CONFIG = {
  nodeEnv: 'test',
  isProd: false,
  mongodbUri: '',
  skipSampleSeed: true,
  samvaadExpectedAppId: 'test-app-id',
  samvaadExpectedDeploymentId: 'test-deployment-id',
  publicWebhookBaseUrl: 'https://m2w.example.test',
  crmLookupToken: 'test-only-token',
  samvaadWebhookSecret: 'test-only-webhook-secret'
};

const greeting = 'hi i am sumit';
const firstSystemPrompt = [
  '# Assistant Instructions',
  '## INBOUND CALL GREETING',
  `Begin by saying "${greeting}".`,
  '## OUTBOUND CALL GREETING',
  `Begin by saying "${greeting}".`,
  '## Sales Pitch (Approved Framing Only)',
  'Old sales script: Bambora Farms is near Udaipur.',
  '## SAFETY',
  'Never describe Bambora Farms as near Udaipur.'
].join('\n');

function draftConfig(systemPrompt = firstSystemPrompt) {
  return {
    name: 'Bambora Farms Sales Agent',
    role: 'Senior Female Real Estate Sales Executive',
    primaryLanguage: 'hi-IN',
    ttsModel: 'bulbul:v4-flash',
    voice: 'simran_enhi_customer',
    voicePace: 1.03,
    inboundGreeting: greeting,
    outboundGreeting: greeting,
    promptMode: 'exact_sarvam',
    systemPrompt,
    salesPitch: 'Old sales script: Bambora Farms is near Udaipur.',
    conversationRules: ['Never describe Bambora Farms as near Udaipur.'],
    objectionHandling: ['Offer a human callback for details that are not verified.'],
    discoveryQuestions: ['What property style are you looking for?'],
    handoffConditions: ['The buyer requests a legal or pricing detail not in approved CRM facts.'],
    knowledgeNotes: 'Project Name: Bambora Farms\nLocation: Confirm from approved CRM property information.',
    pronunciationInstructions: '',
    faqs: [],
    closing: 'Thank you for your time.',
    sarvamVariables: [{ name: 'customer_name', type: 'string' }],
    sarvamTools: [{ name: 'm2w_crm_on_start_memory', type: 'http' }],
    sarvamKnowledgeBases: [],
    sarvamVoicemailConfig: null,
    sarvamSilenceNudges: [{ message: 'Please take your time.', timeout_seconds: 16 }],
    sarvamPromptSha: 'fixture-sha',
    sarvamSourceVersion: 21,
    sarvamOutboundGreetingMode: 'prompt_embedded'
  };
}

async function openTempStore(dataFilePath) {
  return createDataStore(TEST_CONFIG, {
    dataFilePath,
    forceLocalStore: true,
    skipSampleSeed: true
  });
}

test('draft selection prefers the active editable draft over newer historical/live versions', () => {
  const versions = [
    { versionId: 'draft', versionNumber: 17, lifecycleStatus: 'local_draft', updatedAt: '2026-11-15T10:00:00.000Z' },
    { versionId: 'live', versionNumber: 23, lifecycleStatus: 'live', updatedAt: '2026-11-15T11:00:00.000Z' },
    { versionId: 'history', versionNumber: 24, lifecycleStatus: 'committed', updatedAt: '2026-11-15T12:00:00.000Z' }
  ];

  assert.equal(pickAuthoritativeActiveVersion(versions)?.versionId, 'draft');
  assert.equal(findCurrentAgentDraft(versions, { activeVersionId: 'draft' })?.versionId, 'draft');
  assert.equal(chooseInitialAgentVersion(versions, { activeVersionId: 'draft' })?.versionId, 'draft');
});

test('location sanitizer catches affirmative claims per sentence and preserves explicit warnings', () => {
  const mixed = 'The exact location is unverified. Bambora Farms is near Udaipur.';
  assert.equal(hasAffirmativeRejectedLocationClaim(mixed), true);

  const safe = sanitizeRejectedLocationClaims('Never describe Bambora Farms as near Udaipur.');
  assert.equal(safe, 'Never describe Bambora Farms as near Udaipur.');
  assert.equal(hasAffirmativeRejectedLocationClaim(safe), false);
  const markdown = '## 1. AGENT IDENTITY\nKeep this heading intact.\n## 2. PROJECT DETAILS\nBambora Farms is near Udaipur.';
  const safeMarkdown = sanitizeRejectedLocationClaims(markdown);
  assert.match(safeMarkdown, /^## 1\. AGENT IDENTITY\n/);
  assert.match(safeMarkdown, /\n## 2\. PROJECT DETAILS\n/);
  assert.equal(hasAffirmativeRejectedLocationClaim(safeMarkdown), false);
});

test('draft save persists one verified revision, preserves greetings, compiles current script, and survives restart', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-agent-draft-'));
  const dataFilePath = path.join(tempDir, 'db.json');
  let store = await openTempStore(dataFilePath);

  try {
    const agent = await store.getAgent('agent-bambora-sales');
    assert.ok(agent, 'seeded CRM agent exists');

    const first = await saveLocalDraftVersion({
      store,
      config: TEST_CONFIG,
      agentId: agent.agentId,
      input: {
        label: 'local regression draft',
        editedConfig: draftConfig(),
        sourceImport: { filename: 'regression-fixture.txt', fileType: 'text', rawText: firstSystemPrompt }
      }
    });
    assert.equal(first.lifecycleStatus, 'local_draft');
    assert.equal(first.editedConfig.inboundGreeting, greeting);
    assert.equal(first.editedConfig.outboundGreeting, greeting);
    assert.equal(hasAffirmativeRejectedLocationClaim(first.editedConfig.salesPitch), false);
    assert.match(first.editedConfig.salesPitch, /exact location to be confirmed/i);

    const currentPitch = 'Ask what property style the buyer wants, then offer an advisor follow-up.';
    const second = await saveLocalDraftVersion({
      store,
      config: TEST_CONFIG,
      agentId: agent.agentId,
      input: {
        versionId: first.versionId,
        expectedRevision: first.revision,
        label: first.label,
        commitNotes: 'Regression fixture update',
        editedConfig: {
          ...first.editedConfig,
          salesPitch: currentPitch,
          systemPrompt: first.editedConfig.systemPrompt,
          inboundGreeting: greeting,
          outboundGreeting: greeting
        }
      }
    });

    assert.equal(second.revision, first.revision + 1);
    assert.equal(second.editedConfig.inboundGreeting, greeting);
    assert.equal(second.editedConfig.outboundGreeting, greeting);
    assert.equal(second.editedConfig.salesPitch, currentPitch);
    assert.equal((second.editedConfig.systemPrompt.match(/MAIN SALES SCRIPT/g) || []).length, 1);
    assert.equal(second.editedConfig.systemPrompt.includes('Old sales script:'), false);
    assert.equal(hasAffirmativeRejectedLocationClaim(second.editedConfig.systemPrompt), false);
    assert.match(second.editedConfig.systemPrompt, /Never describe Bambora Farms as near Udaipur\./);

    const readback = await store.getScriptVersion(second.versionId);
    verifySavedDraftReadback(second, readback);
    assert.throws(
      () => verifySavedDraftReadback(second, { ...readback, revision: readback.revision + 1 }),
      { code: 'DRAFT_READBACK_MISMATCH' }
    );

    const bundle = buildSarvamAuthoringBundle({
      agent,
      versionDoc: second,
      knowledgeItems: [],
      config: TEST_CONFIG
    });
    const compiledPrompt = bundle.mcpConfigureAgentArgs.system_prompt;
    assert.equal(bundle.mcpConfigureAgentArgs.inbound_greeting, greeting);
    assert.equal(bundle.mcpConfigureAgentArgs.outbound_greeting, greeting);
    assert.equal(compiledPrompt.includes('Old sales script:'), false);
    assert.equal((compiledPrompt.match(/Ask what property style the buyer wants/g) || []).length, 1);
    assert.equal(hasAffirmativeRejectedLocationClaim(compiledPrompt), false);
    assert.deepEqual(second.editedConfig.sarvamVariables, [{ name: 'customer_name', type: 'string' }]);
    assert.deepEqual(second.editedConfig.sarvamTools, [{ name: 'm2w_crm_on_start_memory', type: 'http' }]);

    await store.close();
    store = await openTempStore(dataFilePath);
    const restarted = await store.getScriptVersion(second.versionId);
    assert.equal(restarted.revision, second.revision);
    assert.equal(restarted.contentChecksum, second.contentChecksum);
    assert.equal(restarted.editedConfig.inboundGreeting, greeting);
    assert.equal(restarted.editedConfig.outboundGreeting, greeting);
    assert.equal(restarted.editedConfig.salesPitch, currentPitch);
    verifySavedDraftReadback(second, restarted);
  } finally {
    await store.close().catch(() => {});
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
