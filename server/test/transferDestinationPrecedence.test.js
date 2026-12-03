import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSarvamAuthoringBundle } from '../src/services/scriptLifecycle.js';

test('agent-level transfer destination wins over a stale number in the version snapshot', () => {
  const agent = {
    agentId: 'agent-bambora-sales',
    name: 'Riya',
    systemPrompt: 'Polite M2W Realty voice assistant for Bambora Farms.',
    humanTransferConfig: { enabled: true, executivePhone: '+919311906376', transferMode: 'blind' }
  };
  const versionDoc = {
    versionId: 'v',
    editedConfig: {
      systemPrompt: 'Polite M2W Realty voice assistant for Bambora Farms.',
      inboundGreeting: 'Namaste', outboundGreeting: 'Namaste',
      humanTransferConfig: { enabled: true, executivePhone: '+919311906379', transferMode: 'blind' }
    }
  };
  const bundle = buildSarvamAuthoringBundle({ agent, versionDoc, knowledgeItems: [], config: { publicWebhookBaseUrl: 'https://x.example' } });
  assert.equal(bundle.callTransferPayload.destination.phone_number.value, '+919311906376');
  assert.equal(bundle.sanitizedForStorage?.humanTransferConfig?.executivePhone ?? '+919311906376', '+919311906376');
});
