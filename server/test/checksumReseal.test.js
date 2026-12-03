import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDataStore } from '../src/db/store.js';
import { saveLocalDraftVersion } from '../src/services/scriptLifecycle.js';
import { buildPublishedCrmScriptRuntimeContext } from '../src/services/samvaad.js';
import { computeCanonicalScriptChecksum } from '../src/utils/scriptChecksum.js';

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

test('sync/transfer metadata updates keep the CRM content checksum valid so publish never hits a checksum mismatch', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-reseal-'));
  const store = await createDataStore(TEST_CONFIG, {
    dataFilePath: path.join(tempDir, 'db.json'),
    forceLocalStore: true,
    skipSampleSeed: true
  });
  try {
    const draft = await saveLocalDraftVersion({
      store,
      config: TEST_CONFIG,
      agentId: 'agent-bambora-sales',
      input: {
        label: 'reseal regression',
        editedConfig: {
          inboundGreeting: 'Namaste, M2W Realty mein swagat hai.',
          outboundGreeting: 'Namaste, M2W Realty se baat kar rahi hoon.',
          systemPrompt: 'Polite M2W Realty voice assistant for Bambora Farms. Keep turns short and ask one question at a time.'
        }
      }
    });
    assert.equal(draft.contentChecksum, computeCanonicalScriptChecksum(draft.editedConfig, draft.approvedPropertyFacts));

    // Same shape of update that "Sync to Sarvam" performs after the draft is saved.
    const synced = await store.updateScriptVersion(draft.versionId, {
      lifecycleStatus: 'synced_draft',
      editedConfig: { ...draft.editedConfig, sarvamPromptSha: 'abc123def456' }
    });
    assert.equal(synced.editedConfig.sarvamPromptSha, 'abc123def456');
    assert.equal(synced.contentChecksum, computeCanonicalScriptChecksum(synced.editedConfig, synced.approvedPropertyFacts));

    assert.doesNotThrow(() => buildPublishedCrmScriptRuntimeContext({
      published: { ...synced, lifecycleStatus: 'live' },
      knowledgeItems: []
    }));
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
