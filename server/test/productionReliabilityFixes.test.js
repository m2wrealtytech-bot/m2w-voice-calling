import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDataStore } from '../src/db/store.js';
import {
  buildPublishedCrmScriptRuntimeContext,
  lookupCustomerMemoryOnStart,
  normalizeSarvamForwardedCallsPayload
} from '../src/services/samvaad.js';
import { saveLocalDraftVersion } from '../src/services/scriptLifecycle.js';
import { assessCallTransferFromPayload } from '../src/services/callTransfer.js';
import { computeCanonicalScriptChecksum } from '../src/utils/scriptChecksum.js';

test('crm_script_context places customer context, verified facts, pronunciation, and call_transfer rules before long static systemPrompt', async () => {
  const longPrompt = 'Polite M2W Realty voice assistant for Bambora Farms.\n' + 'Additional sales details. '.repeat(220);
  const editedConfig = {
    inboundGreeting: 'Hello, एम टू डब्ल्यू रियल्टी mein aapka swagat hai.',
    outboundGreeting: 'Hello {{user_name}}, एम टू डब्ल्यू रियल्टी se Geetakshi baat kar rahi hoon.',
    systemPrompt: longPrompt
  };
  const published = {
    versionId: 'ver-order-test',
    agentId: 'agent-bambora-sales',
    versionNumber: 56,
    revision: 5,
    lifecycleStatus: 'live',
    editedConfig,
    approvedPropertyFacts: [],
    contentChecksum: computeCanonicalScriptChecksum(editedConfig, []),
    lastPublishResult: { verified: true, crmRuntimeConfigured: true }
  };

  let slowScanCalled = false;
  const store = {
    listLiveScriptVersions: async () => [published],
    listKnowledge: async () => [{
      itemId: 'kb-1',
      project: 'Bambora Farms',
      title: 'Verified Fact',
      claim: 'Bambora Farms enquiries are handled by M2W Realty.',
      verificationStatus: 'verified',
      allowedToStateOnCall: true
    }],
    getSettings: async () => ({}),
    lookupOnStartCustomerContext: async (phone) => ({
      customer: { customerId: 'cust-1', name: 'Sumit', normalizedPhone: phone, budget: '6-7 crore' },
      lead: { leadId: 'lead-1', name: 'Sumit', classification: 'HOT', normalizedPhone: phone },
      memory: { previousSummary: 'Interested in farmhouse investment.' },
      openAppointment: null
    }),
    findCustomerByPhone: async () => { slowScanCalled = true; return null; },
    findLeadByPhone: async () => { slowScanCalled = true; return null; },
    listAppointments: async () => { slowScanCalled = true; return []; }
  };

  const profile = await lookupCustomerMemoryOnStart({
    store,
    input: { caller_phone: '+919267970341', direction: 'outbound' }
  });

  assert.equal(slowScanCalled, false, 'fast indexed lookup should bypass full-collection scans');
  assert.equal(profile.found, true);
  assert.equal(profile.user_name, 'Sumit');
  const ctx = profile.crm_script_context;
  const idxCustomer = ctx.indexOf('CURRENT CUSTOMER & CALL CONTEXT (CRM on_start):');
  const idxFacts = ctx.indexOf('CURRENT VERIFIED BAMBORA FARMS FACTS:');
  const idxPron = ctx.indexOf('BRAND PRONUNCIATION:');
  const idxTransfer = ctx.indexOf('HUMAN TRANSFER / CALL FORWARDING TOOL RULE');
  const idxStaticPrompt = ctx.indexOf('BAMBORA FARMS SCRIPT / CONVERSATION INSTRUCTIONS:');
  assert.ok(idxCustomer > 0 && idxCustomer < 3500, 'customer context must stay well below Sarvam truncation cap');
  assert.ok(idxFacts > 0 && idxFacts < 3500, 'verified facts must stay well below Sarvam truncation cap');
  assert.ok(idxPron > 0 && idxPron < 3500, 'brand pronunciation must stay well below Sarvam truncation cap');
  assert.ok(idxTransfer > 0 && idxTransfer < 3500, 'transfer tool rule must stay well below Sarvam truncation cap');
  assert.ok(idxStaticPrompt > idxTransfer, 'verbose static prompt comes after high-priority runtime guardrails');

  const direct = buildPublishedCrmScriptRuntimeContext({ published, knowledgeItems: [] });
  assert.equal(direct.crm_script_available, true);
});

test('assessCallTransferFromPayload reports explicit BUSY diagnostic when provider returns status busy', () => {
  const result = assessCallTransferFromPayload({
    payload: {
      interaction_id: '20261203/test-busy',
      ended_by: 'CALL_TRANSFER',
      transfer_status: 'busy',
      forwarded_calls: [{ status: 'busy', forwarded_to: { value: '+919311906379' }, duration_in_seconds: 0 }]
    },
    fullText: 'senior se baat karao'
  });
  assert.equal(result.transferRequested, true);
  assert.equal(result.transferStatus, 'failed');
  assert.equal(result.providerStatus, 'busy');
  assert.match(result.failureReason, /BUSY/i);
});

test('a forwarded leg with no answer remains eligible for a callback', () => {
  const { forwardedCall, transferStatus } = normalizeSarvamForwardedCallsPayload({
    forwarded_calls: [{ status: 'no_answer', duration_in_seconds: 15 }]
  });
  assert.equal(forwardedCall.connected, false);
  const result = assessCallTransferFromPayload({
    payload: { ended_by: 'CALL_TRANSFER', forwarded_call: forwardedCall, transfer_status: transferStatus }
  });
  assert.equal(result.transferStatus, 'no_answer');
  assert.equal(result.callbackRequired, true);
});

test('store self-heals isDefault=true for agent-bambora-sales when no agent is marked default', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-default-agent-'));
  const store = await createDataStore(
    { nodeEnv: 'test', isProd: false, mongodbUri: '', skipSampleSeed: true },
    { dataFilePath: path.join(tempDir, 'db.json'), forceLocalStore: true, skipSampleSeed: true }
  );
  try {
    await store.updateAgent('agent-bambora-sales', { isDefault: false });
    const agents = await store.listAgents();
    const bambora = agents.find((a) => a.agentId === 'agent-bambora-sales');
    assert.equal(bambora?.isDefault, true);
    const direct = await store.getAgent('agent-bambora-sales');
    assert.equal(direct?.isDefault, true);
  } finally {
    await store.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('saving a systemPrompt with ## MAIN SALES SCRIPT preserves that section even when salesPitch is empty', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-keep-sales-script-'));
  const store = await createDataStore(
    { nodeEnv: 'test', isProd: false, mongodbUri: '', skipSampleSeed: true },
    { dataFilePath: path.join(tempDir, 'db.json'), forceLocalStore: true, skipSampleSeed: true }
  );
  try {
    const saved = await saveLocalDraftVersion({
      store,
      config: { nodeEnv: 'test', samvaadExpectedAppId: 'test-app', samvaadExpectedDeploymentId: 'test-dep' },
      agentId: 'agent-bambora-sales',
      input: {
        label: 'preserve-main-sales-script',
        editedConfig: {
          inboundGreeting: 'Hello, एम टू डब्ल्यू रियल्टी mein swagat hai.',
          outboundGreeting: 'Hello {{user_name}}, एम टू डब्ल्यू रियल्टी se baat kar rahi hoon.',
          salesPitch: '',
          systemPrompt: 'You are Geetakshi.\n\n## MAIN SALES SCRIPT\nAsk about Bambora Farms purpose and budget one question at a time.\n\n### BRAND PRONUNCIATION\nM2W Realty = एम टू डब्ल्यू रियल्टी.'
        }
      }
    });
    assert.match(saved.editedConfig.systemPrompt, /## MAIN SALES SCRIPT/);
    assert.match(saved.editedConfig.systemPrompt, /Ask about Bambora Farms purpose and budget/);
  } finally {
    await store.close();
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
