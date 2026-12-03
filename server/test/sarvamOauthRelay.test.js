import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSarvamCallbackRelayTarget,
  SARVAM_OAUTH_RELAY_PATH,
  M2W_API_ORIGIN
} from '../../scripts/sarvam-oauth-loopback-relay.mjs';

test('Sarvam loopback relay forwards only the OAuth callback parameters to the fixed Railway API', () => {
  const target = buildSarvamCallbackRelayTarget(
    `${SARVAM_OAUTH_RELAY_PATH}?code=temporary-code&state=one-time-state&iss=https%3A%2F%2Fmcp.sarvam.ai%2Fvoice-agents&next=https%3A%2F%2Fevil.example`
  );
  const parsed = new URL(target);
  assert.equal(parsed.origin, M2W_API_ORIGIN);
  assert.equal(parsed.pathname, SARVAM_OAUTH_RELAY_PATH);
  assert.equal(parsed.searchParams.get('code'), 'temporary-code');
  assert.equal(parsed.searchParams.get('state'), 'one-time-state');
  assert.equal(parsed.searchParams.get('iss'), 'https://mcp.sarvam.ai/voice-agents');
  assert.equal(parsed.searchParams.has('next'), false);
});

test('Sarvam loopback relay rejects unrelated paths and callbacks without state or a result', () => {
  assert.equal(buildSarvamCallbackRelayTarget('/other?code=x&state=y'), null);
  assert.equal(buildSarvamCallbackRelayTarget(`${SARVAM_OAUTH_RELAY_PATH}?code=x`), null);
  assert.equal(buildSarvamCallbackRelayTarget(`${SARVAM_OAUTH_RELAY_PATH}?state=y`), null);
});
