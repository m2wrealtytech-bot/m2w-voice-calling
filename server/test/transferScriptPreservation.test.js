import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSarvamAuthoringBundle } from '../src/services/scriptLifecycle.js';

const config = {
  samvaadExpectedAppId: 'existing-bambora-agent',
  samvaadExpectedDeploymentId: 'existing-inbound-deployment'
};
const destination = '+919876500123';
const knowledgeNotes = 'Project Name: Bambora Farms\nLocation: Use the approved project location only.';
const salesPitch = 'Describe the countryside setting, ask one relevant question, and share verified details only.';
const brandSection = '### BRAND PRONUNCIATION\nM2W Realty = एम टू डब्ल्यू रियल्टी (never say एम दो डब्ल्यू).';
const salesSections = [
  `### PROPERTY KNOWLEDGE UPDATES\n${knowledgeNotes}`,
  `### MAIN SALES SCRIPT\n${salesPitch}`,
  brandSection
].join('\n\n');
const prefix = 'You are the existing Bambora Farms Sales Agent. Keep all sales instructions.\n\n';
const oldTransferSection = '## LIVE HUMAN CALL TRANSFER RULES (call tool:call_transfer)\nUse the prior transfer instruction.';
const savedPrompt = `${prefix}${oldTransferSection}\n\n${salesSections}`;

function bundleFor({ transfer, remoteCallTransfer, explicitTransferDisable = false } = {}) {
  return buildSarvamAuthoringBundle({
    config,
    agent: { agentId: 'existing-agent', name: 'Bambora Farms Sales Agent' },
    versionDoc: {
      versionId: 'existing-saved-draft',
      editedConfig: {
        promptMode: 'exact_sarvam',
        systemPrompt: savedPrompt,
        knowledgeNotes,
        salesPitch,
        humanTransferConfig: transfer || {},
        explicitTransferDisable
      }
    },
    remoteCallTransfer
  });
}

function getSavedSalesSections(prompt) {
  const start = prompt.indexOf('### PROPERTY KNOWLEDGE UPDATES');
  const crmSyncAppendix = prompt.indexOf('\n\n## CRM-MANAGED CALLING SCRIPT', start);
  return prompt.slice(start, crmSyncAppendix === -1 ? undefined : crmSyncAppendix);
}

test('saved-script transfer replacement preserves following property, sales and pronunciation sections', (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('No provider calls allowed in this regression test.'); });
  const bundle = bundleFor({ transfer: { enabled: true, executivePhone: destination, triggers: ['explicit_request'] } });
  const prompt = bundle.mcpConfigureAgentArgs.system_prompt;

  assert.ok(prompt.startsWith(prefix));
  assert.equal(getSavedSalesSections(prompt), salesSections);
  assert.match(prompt, /M2W Realty CRM provides the current published Bambora Farms script/);
  assert.equal(prompt.match(/### MAIN SALES SCRIPT/g)?.length, 1);
  assert.match(prompt, /acknowledge briefly and immediately invoke call tool:call_transfer using the already configured destination/);
  assert.match(prompt, /Do not just announce a transfer\. Do not continue qualification\./);
  assert.match(prompt, /Do not invoke end_interaction to transfer a call\./);
  assert.equal(bundle.callTransferPayload.destination.phone_number.value, destination);
});

test('saved-script sync reapplies the existing remote transfer configuration without changing its destination or options', (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('No provider calls allowed in this regression test.'); });
  const rawConfig = {
    type: 'blind',
    method: null,
    destination: { type: 'phone', phone_number: { type: 'static', value: destination } },
    sip_headers: null,
    post_dial_digits: '123'
  };
  const before = structuredClone(rawConfig);
  const bundle = bundleFor({
    remoteCallTransfer: { configured: true, destinationPhone: destination, type: 'blind', rawConfig }
  });

  assert.deepEqual(bundle.callTransferPayload, before);
  assert.deepEqual(rawConfig, before);
  assert.match(bundle.mcpConfigureAgentArgs.system_prompt, /Immediately invoke: call tool:call_transfer/);
  assert.equal(getSavedSalesSections(bundle.mcpConfigureAgentArgs.system_prompt), salesSections);
});

test('explicitly disabling transfer does not re-enable an existing remote destination during saved-script sync', () => {
  const bundle = bundleFor({
    explicitTransferDisable: true,
    transfer: { enabled: false },
    remoteCallTransfer: {
      configured: true,
      destinationPhone: destination,
      rawConfig: { type: 'blind', destination: { type: 'phone', phone_number: { type: 'static', value: destination } } }
    }
  });

  assert.equal(bundle.callTransferPayload, null);
  assert.equal(bundle.explicitTransferDisable, true);
});
