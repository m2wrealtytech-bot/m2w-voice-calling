import { OFFICIAL_SARVAM_PHONE_NUMBER, verifySarvamVoiceAgentsSetup } from './samvaad.js';
import { resolveActiveCallingNumber, resolveCallingIsolationPolicy } from '../utils/callingNumberIsolation.js';

/**
 * Managed Sarvam Voice Agents (Samvaad + Vobiz) Adapter.
 * Strictly replaces third-party SIP/Twilio/Exotel/Asterisk integrations with Sarvam's
 * single active Vobiz number for both inbound and outbound calls.
 */
export function getTelephonyStatus(config, settings = {}) {
  const voiceStatus = settings?.sarvamVoiceStatus || {};
  const isolation = resolveCallingIsolationPolicy(config, settings);
  const activeNumber = resolveActiveCallingNumber(config, settings);
  const orgIdConfigured = Boolean(config.sarvamOrgId);
  const workspaceIdConfigured = Boolean(config.sarvamWorkspaceId);
  const apiKeyVar = config.samvaadApiKeyVar || 'SAMVAAD_API_KEY';
  const apiKeyConfigured = Boolean(config.samvaadApiKey);
  const appId = config.samvaadExpectedAppId || voiceStatus.appId || '';
  const deploymentId = config.samvaadExpectedDeploymentId || voiceStatus.deploymentId || '';
  const deploymentName = config.sarvamDeploymentName || voiceStatus.deploymentName || 'M2W-Bambora-Inbound';
  const agentName = config.sarvamAgentName || voiceStatus.agentName || 'Riya - M2W Realty';
  const identityMatches = Boolean(
    voiceStatus.orgId === config.sarvamOrgId &&
    voiceStatus.workspaceId === config.sarvamWorkspaceId &&
    voiceStatus.appId === config.samvaadExpectedAppId &&
    voiceStatus.deploymentId === config.samvaadExpectedDeploymentId &&
    (!config.sarvamConnectionId || voiceStatus.connectionId === config.sarvamConnectionId) &&
    (config.sarvamAppVersion === null || config.sarvamAppVersion === undefined ||
      Number(voiceStatus.appVersion) === Number(config.sarvamAppVersion)) &&
    voiceStatus.agentPhoneNumber === activeNumber
  );
  const appVersion = voiceStatus.verified && identityMatches && voiceStatus.appVersion !== undefined && voiceStatus.appVersion !== null
    ? voiceStatus.appVersion
    : (config.sarvamAppVersion ?? null);
  const connectionId = voiceStatus.verified && identityMatches
    ? (voiceStatus.connectionId || config.sarvamConnectionId || '')
    : (config.sarvamConnectionId || '');
  const lastHttpStatus = identityMatches ? (voiceStatus.lastHttpStatus ?? null) : null;

  const credentialsConfigured = Boolean(orgIdConfigured && workspaceIdConfigured && apiKeyConfigured && appId && deploymentId);
  // NEVER claim Ready/Active unless a live authenticated request to Sarvam Voice Agents succeeded
  const verified = Boolean(voiceStatus.verified && credentialsConfigured && identityMatches);
  const outboundReady = Boolean(verified && voiceStatus.outboundReady && connectionId && appVersion !== null);
  const inboundActive = Boolean(verified && voiceStatus.deploymentStatus === 'active' && voiceStatus.isPhoneMatched);

  const missingRequirements = [];
  if (!orgIdConfigured) missingRequirements.push('SARVAM_ORG_ID');
  if (!workspaceIdConfigured) missingRequirements.push('SARVAM_WORKSPACE_ID');
  if (!apiKeyConfigured) missingRequirements.push(`${apiKeyVar} (new Sarvam Voice Agents workspace key)`);
  if (!appId) missingRequirements.push('SARVAM_SAMVAAD_APP_ID');
  if (!deploymentId) missingRequirements.push('SARVAM_SAMVAAD_DEPLOYMENT_ID');
  if (verified && !connectionId) missingRequirements.push('Verified Sarvam connection_id for +917971414478');
  if (verified && appVersion === null) missingRequirements.push('Verified Sarvam app_version');

  const sarvamVoiceAuth = !apiKeyConfigured
    ? `Missing ${apiKeyVar}`
    : verified
      ? 'Authenticated'
      : lastHttpStatus === 401 || lastHttpStatus === 403
        ? `Rejected (HTTP ${lastHttpStatus})`
        : lastHttpStatus
          ? `Failed (HTTP ${lastHttpStatus})`
          : 'Unverified';

  return {
    provider: 'sarvam_samvaad',
    configured: credentialsConfigured,
    orgConfigured: orgIdConfigured,
    workspaceConfigured: workspaceIdConfigured,
    orgId: config.sarvamOrgId || '',
    workspaceId: config.sarvamWorkspaceId || '',
    apiKeyConfigured,
    apiKeyVar,
    sarvamVoiceAuth,
    verified,
    telephonyReady: outboundReady,
    outboundReady,
    inboundActive,
    isPhoneMatched: Boolean(identityMatches && voiceStatus.isPhoneMatched),
    mode: outboundReady ? 'sarvam_voice_agents_ready' : (credentialsConfigured ? 'sarvam_unverified' : 'sarvam_credentials_incomplete'),
    activeCallingNumber: activeNumber,
    activeCallingNumberActivatedAt: isolation.activatedAt,
    strictCallingNumberIsolation: isolation.strictIsolation,
    agentPhoneNumber: activeNumber,
    callerId: activeNumber,
    appId,
    agentName,
    appVersion,
    deploymentId,
    deploymentName,
    deploymentStatus: verified ? (voiceStatus.deploymentStatus || 'unknown') : 'unverified',
    connectionId,
    verifiedAt: identityMatches ? (voiceStatus.verifiedAt || '') : '',
    checkedAt: identityMatches ? (voiceStatus.checkedAt || '') : '',
    lastSyncedAt: identityMatches ? (voiceStatus.lastSyncedAt || '') : '',
    lastHttpStatus,
    lastError: identityMatches ? (voiceStatus.lastError || '') : '',
    missingRequirements,
    inboundRoutingMode: 'sarvam_vobiz_managed',
    callingHours: {
      start: config.callingHoursStart || '00:00',
      end: config.callingHoursEnd || '23:59',
      timezone: config.callingHoursTimezone || 'Asia/Kolkata'
    },
    ivrProviderNote: `Single active Sarvam-rented Vobiz number (${OFFICIAL_SARVAM_PHONE_NUMBER}) used for inbound & Instant Outbound.`,
    supportedProviders: [
      { id: 'sarvam_samvaad', label: `Sarvam Voice Agents Managed Vobiz (${OFFICIAL_SARVAM_PHONE_NUMBER})` }
    ]
  };
}

export async function testTelephonyConnection(config, settings = {}, store = null) {
  const result = await verifySarvamVoiceAgentsSetup({ config, store });
  const latestSettings = store ? await store.getSettings() : settings;
  const status = getTelephonyStatus(config, latestSettings);
  return {
    ok: Boolean(result.ok),
    telephonyReady: status.telephonyReady,
    outboundReady: status.outboundReady,
    inboundActive: status.inboundActive,
    status,
    verification: result,
    message: result.ok
      ? `Verified Sarvam deployment ${result.deploymentId} (app_version=${result.appVersion}, connection_id=${result.connectionId}, number=${OFFICIAL_SARVAM_PHONE_NUMBER}).`
      : (result.error || 'Sarvam Voice Agents verification failed.')
  };
}

export function createOutboundCallAttemptGuard(config, settings = {}) {
  const status = getTelephonyStatus(config, settings);
  if (!status.telephonyReady) {
    const missingText = status.missingRequirements.length
      ? ` Missing: ${status.missingRequirements.join(', ')}.`
      : ' Click "Verify Live Deployment" in Integrations to run an authenticated Sarvam deployment check first.';
    return {
      allowed: false,
      code: 'TELEPHONY_NOT_CONNECTED',
      error: status.lastError
        ? `Sarvam Outbound Calling is Not Ready (${status.lastError}).${missingText}`
        : `Sarvam Outbound Calling is Not Ready.${missingText}`
    };
  }
  return { allowed: true, status };
}
