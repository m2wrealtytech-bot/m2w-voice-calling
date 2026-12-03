import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupCustomerMemoryOnStart } from '../src/services/samvaad.js';
import { computeCanonicalScriptChecksum } from '../src/utils/scriptChecksum.js';

function liveVersion() {
  const editedConfig = {
    inboundGreeting: 'Namaste, M2W Realty mein swagat hai.',
    outboundGreeting: 'Namaste, M2W Realty se baat kar rahi hoon.',
    systemPrompt: 'Polite M2W Realty voice assistant for Bambora Farms. Keep turns short and ask one question at a time.',
    salesPitch: 'Polite M2W Realty voice assistant for Bambora Farms. Keep turns short and ask one question at a time.'
  };
  return {
    versionId: 'ver-live', agentId: 'agent-bambora-sales', versionNumber: 7, revision: 3,
    lifecycleStatus: 'live', editedConfig, approvedPropertyFacts: [],
    contentChecksum: computeCanonicalScriptChecksum(editedConfig, []),
    lastPublishResult: { verified: true, crmRuntimeConfigured: true }
  };
}

test('on_start still returns the published script quickly when CRM customer lookups are slow, and finds a live revision outside the newest-drafts list', async () => {
  const never = () => new Promise(() => {});
  const store = {
    // listScriptVersions deliberately returns only newer drafts (older live revision is capped out of that list)
    listScriptVersions: async () => [{ versionId: 'd1', versionNumber: 20, lifecycleStatus: 'local_draft' }],
    listLiveScriptVersions: async () => [liveVersion()],
    listKnowledge: async () => [],
    getCallByAttemptId: async () => null,
    getSettings: async () => ({}),
    findCustomerByPhone: never,
    findLeadByPhone: never
  };
  const startedAt = Date.now();
  const profile = await lookupCustomerMemoryOnStart({
    store,
    input: { phone_number: '+919267970341', direction: 'inbound' },
    config: { onStartEnrichmentTimeoutMs: 600 }
  });
  assert.ok(Date.now() - startedAt < 3000, 'must not wait for the slow lookups');
  assert.equal(profile.crm_script_available, true);
  assert.equal(profile.crm_script_sync_status, 'crm_revision_loaded');
  assert.equal(profile.crm_script_version_number, 7);
  assert.equal(profile.normalized_phone, '+919267970341');
  assert.match(profile.crm_script_context, /HUMAN TRANSFER \/ CALL FORWARDING TOOL RULE/);
  // The sales pitch duplicates the system prompt, so it must not be repeated in the runtime context.
  assert.equal(profile.crm_script_context.split('Keep turns short and ask one question at a time').length - 1, 1);
});
