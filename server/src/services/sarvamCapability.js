import {
  OFFICIAL_SARVAM_PHONE_NUMBER,
  fetchSarvamDeployments,
  fetchSarvamWorkspaceWebhooks,
  getCrmPublishedScriptContext,
  verifySarvamVoiceAgentsSetup
} from './samvaad.js';
import { callSarvamMcpTool, verifySarvamMcpWorkspaceAndAgent } from './sarvamMcp.js';
import { buildPublicSarvamMcpAuthState } from './sarvamMcpOAuth.js';
import { getTelephonyStatus } from './telephony.js';
import { assessWebhookTarget, classifyWebhookEndpoint } from './n8n.js';

export async function probePublicWebhookEndpoint({ config, store = null }) {
  const checkedAt = new Date().toISOString();
  const baseUrl = String(config?.publicWebhookBaseUrl || '').replace(/\/+$/, '');
  const isHttps = baseUrl.startsWith('https://');
  const isTemporaryTunnel = /trycloudflare\.com|ngrok|loca\.lt/i.test(baseUrl);

  if (!baseUrl || !isHttps) {
    return {
      ok: false,
      configured: Boolean(baseUrl),
      isHttps: false,
      isTemporaryTunnel: false,
      isTunnelDisconnected: false,
      reachable: false,
      httpStatus: null,
      lookupHttpStatus: null,
      baseUrl,
      status: 'missing_https_url',
      detail: 'PUBLIC_WEBHOOK_BASE_URL is not configured with an https:// origin.',
      actionHint: config?.isProd
        ? 'Configure PUBLIC_WEBHOOK_BASE_URL=https://... on your production backend.'
        : 'Start cloudflared tunnel --url http://127.0.0.1:4000, set PUBLIC_WEBHOOK_BASE_URL=https://... in server/.env, and restart the backend.',
      checkedAt
    };
  }

  let healthHttpStatus = null;
  let healthOk = false;
  let tunnelDisconnected = false;
  let healthDetail = '';

  try {
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(4500)
    });
    healthHttpStatus = healthRes.status;
    const rawBody = await healthRes.text().catch(() => '');
    let parsedHealth = null;
    try {
      parsedHealth = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedHealth = null;
    }
    if (healthHttpStatus === 530 || /1033|argo tunnel|origin is unreachable|tunnel unavailable/i.test(rawBody)) {
      tunnelDisconnected = true;
      healthDetail = `HTTPS tunnel disconnected or expired (HTTP ${healthHttpStatus}).`;
    } else if (!healthRes.ok || !parsedHealth?.dbMode) {
      healthDetail = `Public webhook health endpoint returned HTTP ${healthHttpStatus}.`;
    } else {
      healthOk = true;
    }
  } catch (err) {
    tunnelDisconnected = isTemporaryTunnel;
    healthDetail = err?.message || 'Unable to reach public HTTPS webhook URL.';
  }

  let lookupHttpStatus = null;
  let lookupUnauthStatus = null;
  let lookupVerified = false;
  let lookupDetail = '';

  if (healthOk) {
    try {
      const unauthRes = await fetch(`${baseUrl}/api/crm/on-start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(4000)
      });
      lookupUnauthStatus = unauthRes.status;
    } catch {
      lookupUnauthStatus = null;
    }

    if (config?.crmLookupToken) {
      try {
        const lookupRes = await fetch(`${baseUrl}/api/crm/on-start`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-crm-lookup-token': config.crmLookupToken
          },
          body: JSON.stringify({
            app_id: config.samvaadExpectedAppId || '',
            deployment_id: config.samvaadExpectedDeploymentId || ''
          }),
          signal: AbortSignal.timeout(5000)
        });
        lookupHttpStatus = lookupRes.status;
        if (lookupRes.ok) {
          const json = await lookupRes.json().catch(() => null);
          lookupVerified = Boolean(
            json?.ok === true &&
            json?.crm_script_available === true &&
            json?.crm_script_sync_status === 'crm_revision_loaded'
          );
          if (!lookupVerified) {
            lookupDetail = 'Public on_start responded HTTP 200 but did not confirm crm_script_available=true.';
          }
        } else {
          const errJson = await lookupRes.json().catch(() => null);
          lookupDetail = errJson?.error || `Public CRM on_start returned HTTP ${lookupHttpStatus}.`;
        }
      } catch (err) {
        lookupDetail = err?.message || 'Public CRM on_start probe failed.';
      }
    } else {
      lookupDetail = 'CRM_LOOKUP_TOKEN is not configured.';
    }
  }

  const ok = Boolean(healthOk && lookupVerified);
  const actionHint = ok
    ? (isTemporaryTunnel
      ? 'Temporary Cloudflare quick tunnel active for local testing. Configure a stable HTTPS domain in PUBLIC_WEBHOOK_BASE_URL for production.'
      : '')
    : tunnelDisconnected
      ? 'Restart cloudflared tunnel --url http://127.0.0.1:4000, update PUBLIC_WEBHOOK_BASE_URL in server/.env, restart backend, and re-sync Sarvam webhooks.'
      : !healthOk
        ? 'Ensure backend port 4000 is running and PUBLIC_WEBHOOK_BASE_URL resolves publicly over HTTPS.'
        : 'Publish an approved CRM assistant revision in AI Assistant -> Test & Publish and verify CRM_LOOKUP_TOKEN.';

  return {
    ok,
    configured: true,
    isHttps: true,
    isTemporaryTunnel,
    isTunnelDisconnected: tunnelDisconnected,
    reachable: healthOk,
    authEnforced: lookupUnauthStatus === 401,
    httpStatus: healthHttpStatus,
    lookupHttpStatus,
    baseUrl,
    webhookUrl: `${baseUrl}/api/webhooks/samvaad`,
    onStartUrl: `${baseUrl}/api/crm/on-start`,
    status: tunnelDisconnected
      ? 'tunnel_disconnected'
      : !healthOk
        ? 'unreachable'
        : lookupVerified
          ? 'reachable'
          : 'crm_on_start_not_ready',
    detail: ok
      ? `Public HTTPS reachable (${baseUrl}); on_start verified (HTTP ${lookupHttpStatus})${isTemporaryTunnel ? ' [dev tunnel]' : ''}`
      : (healthDetail || lookupDetail || 'Public HTTPS webhook verification failed.'),
    actionHint,
    checkedAt
  };
}

function extractEndpointsFromConnectionResult(res) {
  const result = res?.result || {};
  const list =
    result.endpoints ||
    result.connection?.endpoints ||
    result.phone_numbers ||
    result.connection?.phone_numbers ||
    result.items ||
    [];
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      if (typeof item === 'string') return item;
      return item?.phone_number || item?.number || item?.endpoint || '';
    })
    .filter(Boolean);
}

/**
 * Granular server-side Sarvam Voice Agents + MCP Workspace verification.
 * Never invents success: tests actual X-API-Key REST endpoints and (when OAuth connected)
 * read-only MCP workspace/agent/telephony endpoints without modifying live deployments.
 */
export async function runGranularSarvamVerification({ config, store }) {
  const checkedAt = new Date().toISOString();
  const prevSettings = store ? await store.getSettings() : {};
  const prevLastSuccess =
    prevSettings?.sarvamVoiceStatus?.lastSuccessfulVerificationAt ||
    prevSettings?.sarvamVoiceStatus?.verifiedAt ||
    '';

  const verification = await verifySarvamVoiceAgentsSetup({ config, store });
  const latestSettings = store ? await store.getSettings() : prevSettings;
  const telephony = getTelephonyStatus(config, latestSettings);
  let mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });

  // Independently check REST API key reachability when deployments list succeeds or detail check passed
  let apiKeyCheckOk = Boolean(telephony.apiKeyConfigured && (verification.connected || verification.httpStatus === 200));
  let apiKeyHttpStatus = verification.httpStatus || null;
  let apiKeyDetail = '';

  if (telephony.apiKeyConfigured && !apiKeyCheckOk && config.sarvamOrgId && config.sarvamWorkspaceId) {
    try {
      await fetchSarvamDeployments({
        apiKey: config.samvaadApiKey || config.sarvamAnalyticsApiKey,
        orgId: config.sarvamOrgId,
        workspaceId: config.sarvamWorkspaceId
      });
      apiKeyCheckOk = true;
      apiKeyHttpStatus = 200;
    } catch (err) {
      apiKeyHttpStatus = err?.httpStatus || null;
      apiKeyDetail = err?.message || 'Sarvam API key check failed.';
    }
  }

  // Safe read-only MCP verification for Agent + Phone Endpoint (when Admin SSO OAuth is connected)
  let mcpAgentCheck = null;
  let mcpPhoneFound = null;
  let mcpConnectionEndpoints = [];
  if (mcpAuth.connected) {
    try {
      mcpAgentCheck = await verifySarvamMcpWorkspaceAndAgent({
        config,
        store,
        appId: telephony.appId || config.samvaadExpectedAppId
      });
      const connId = telephony.connectionId || config.sarvamConnectionId;
      if (connId) {
        const connRes = await callSarvamMcpTool({
          config,
          store,
          toolName: 'telephony',
          args: {
            operation: 'get_connection',
            id: connId,
            params: { include: ['endpoints'] }
          }
        }).catch(() => null);
        if (connRes?.ok) {
          mcpConnectionEndpoints = extractEndpointsFromConnectionResult(connRes);
          mcpPhoneFound = mcpConnectionEndpoints.includes(OFFICIAL_SARVAM_PHONE_NUMBER);
        }
      }
    } catch {
      mcpAgentCheck = null;
    }
  }

  // Workspace verification updates saved auth metadata; use the fresh result in health reporting.
  mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });

  const [publicWebhookProbe, workspaceWebhooks, publishedScriptSummary] = await Promise.all([
    probePublicWebhookEndpoint({ config, store }),
    apiKeyCheckOk && config.sarvamOrgId && config.sarvamWorkspaceId
      ? fetchSarvamWorkspaceWebhooks({
          apiKey: config.samvaadApiKey || config.sarvamAnalyticsApiKey,
          orgId: config.sarvamOrgId,
          workspaceId: config.sarvamWorkspaceId
        }).catch(() => [])
      : Promise.resolve([]),
    store
      ? getCrmPublishedScriptContext({ store }).then((ctx) => ({ ok: true, ...ctx })).catch((err) => ({ ok: false, error: err?.message || 'No published CRM revision available.' }))
      : Promise.resolve({ ok: false, error: 'Store unavailable.' })
  ]);

  const webhookTargetUrl = publicWebhookProbe.baseUrl ? `${publicWebhookProbe.baseUrl}/api/webhooks/samvaad` : '';
  const workspaceWebhooksFetched = apiKeyCheckOk && Array.isArray(workspaceWebhooks) && workspaceWebhooks.length > 0;
  const matchingWorkspaceWebhook = (workspaceWebhooks || []).find((w) =>
    webhookTargetUrl && String(w?.url || '').replace(/\/+$/, '') === webhookTargetUrl.replace(/\/+$/, '')
  ) || null;
  const mismatchedWorkspaceWebhook = !matchingWorkspaceWebhook && workspaceWebhooksFetched
    ? (workspaceWebhooks.find((w) => String(w?.url || '').includes('/api/webhooks/samvaad')) || workspaceWebhooks[0] || null)
    : null;
  const matchingWorkspaceWebhookId = String(matchingWorkspaceWebhook?.webhook_id || matchingWorkspaceWebhook?.id || '').trim();
  const deploymentWebhookId = verification.deploymentWebhookConfig?.webhook_id || latestSettings?.sarvamVoiceStatus?.sarvamWebhookId || '';
  const deploymentWebhookAttached = Boolean(
    verification.deploymentWebhookConfig &&
    (!matchingWorkspaceWebhookId || !deploymentWebhookId || deploymentWebhookId === verification.deploymentWebhookConfig.webhook_id)
  );
  const webhookSecretsConfigured = Boolean(config.samvaadWebhookSecret && config.crmLookupToken);
  // Do NOT trust a cached sarvamWebhookId when live Sarvam workspace webhooks show a mismatched URL (e.g. an old tunnel).
  const webhookUrlVerifiedOnSarvam = workspaceWebhooksFetched
    ? Boolean(matchingWorkspaceWebhook)
    : Boolean(matchingWorkspaceWebhook || latestSettings?.sarvamVoiceStatus?.sarvamWebhookId);
  const webhookAuthOk = Boolean(
    webhookSecretsConfigured &&
    webhookUrlVerifiedOnSarvam &&
    deploymentWebhookAttached
  );

  const cachedRuntime = latestSettings?.sarvamVoiceStatus?.crmScriptRuntime || null;
  const publishedRevisionMatchesRuntime = Boolean(
    publishedScriptSummary?.ok &&
    cachedRuntime?.configured &&
    Number(cachedRuntime?.versionNumber) === Number(publishedScriptSummary?.crm_script_version_number) &&
    Number(cachedRuntime?.revision) === Number(publishedScriptSummary?.crm_script_revision)
  );
  const crmRuntimeOk = Boolean(
    publishedScriptSummary?.ok &&
    publicWebhookProbe.ok &&
    (cachedRuntime?.configured || cachedRuntime?.status === 'configuration_verified_call_readback_pending' || cachedRuntime?.status === 'configuration_ready_call_readback_pending')
  );
  const fullOutboundReady = Boolean(
    verification.outboundReady &&
    publicWebhookProbe.ok &&
    webhookSecretsConfigured &&
    crmRuntimeOk
  );

  const agentVerified = Boolean(mcpAgentCheck?.ok || (verification.connected && Boolean(telephony.appId)));
  const phoneVerified = Boolean(telephony.isPhoneMatched && (mcpPhoneFound === null || mcpPhoneFound));
  const deploymentVerified = Boolean(verification.connected && telephony.deploymentStatus === 'active');
  const oauthVerified = Boolean(mcpAuth.connected && (mcpAgentCheck ? mcpAgentCheck.ok : true));

  const checks = {
    apiConnection: {
      ok: apiKeyCheckOk,
      status: !telephony.apiKeyConfigured ? 'missing' : apiKeyCheckOk ? 'verified' : 'failed',
      label: 'API Connection (X-API-Key)',
      httpStatus: apiKeyHttpStatus,
      detail: apiKeyCheckOk
        ? `Authenticated against Org ${config.sarvamOrgId} · Workspace ${config.sarvamWorkspaceId}`
        : (apiKeyDetail || verification.error || `Missing or rejected ${telephony.apiKeyVar}`),
      checkedAt
    },
    agent: {
      ok: agentVerified,
      status: mcpAgentCheck?.ok
        ? 'verified'
        : (verification.connected && telephony.appId)
          ? 'verified_deployment_only'
          : 'unverified',
      label: 'Existing Voice Agent',
      appId: telephony.appId || config.samvaadExpectedAppId || '',
      agentName: mcpAgentCheck?.existingSummary?.name || telephony.agentName || 'Bambora Farms Sales Agent',
      draftVersionNumber: mcpAgentCheck?.liveState?.draftVersionNumber ?? null,
      liveVersionNumber: telephony.appVersion ?? mcpAgentCheck?.liveState?.liveVersionNumber ?? null,
      detail: mcpAgentCheck?.ok
        ? `Verified "${mcpAgentCheck.existingSummary?.name || telephony.agentName}" (${telephony.appId}) via Sarvam Workspace`
        : verification.connected && telephony.appId
          ? `Linked on active deployment (${telephony.appId}). Connect Admin SSO to inspect full script draft.`
          : (mcpAgentCheck?.error || verification.error || 'Could not confirm Bambora Farms Sales Agent.'),
      checkedAt
    },
    phoneNumber: {
      ok: phoneVerified,
      status: phoneVerified ? 'verified' : 'mismatch',
      label: `Existing Phone Number (${OFFICIAL_SARVAM_PHONE_NUMBER})`,
      phoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
      connectionId: telephony.connectionId || config.sarvamConnectionId || '',
      provider: 'vobiz',
      endpointVerifiedViaMcp: mcpPhoneFound,
      detail: phoneVerified
        ? `${OFFICIAL_SARVAM_PHONE_NUMBER} active on Vobiz connection ${telephony.connectionId || 'verified'}`
        : `Deployment does not currently report active Vobiz number ${OFFICIAL_SARVAM_PHONE_NUMBER}.`,
      checkedAt
    },
    deployment: {
      ok: deploymentVerified,
      status: deploymentVerified ? 'active' : (telephony.deploymentStatus || 'unverified'),
      label: 'Live Deployment',
      deploymentId: telephony.deploymentId || config.samvaadExpectedDeploymentId || '',
      deploymentName: telephony.deploymentName || 'M2W Realty - Bambora Inbound AI',
      deploymentStatus: telephony.deploymentStatus || 'unverified',
      appVersion: telephony.appVersion ?? null,
      detail: deploymentVerified
        ? `${telephony.deploymentName} (${telephony.deploymentId}) active at v${telephony.appVersion ?? '?'}`
        : (verification.error || `Deployment status is ${telephony.deploymentStatus || 'unverified'}.`),
      checkedAt
    },
    publicWebhook: {
      ok: publicWebhookProbe.ok,
      status: publicWebhookProbe.status,
      label: 'Public HTTPS Webhook',
      isTemporaryTunnel: publicWebhookProbe.isTemporaryTunnel,
      isTunnelDisconnected: publicWebhookProbe.isTunnelDisconnected,
      baseUrl: publicWebhookProbe.baseUrl,
      httpStatus: publicWebhookProbe.httpStatus,
      lookupHttpStatus: publicWebhookProbe.lookupHttpStatus,
      detail: publicWebhookProbe.detail,
      actionHint: publicWebhookProbe.actionHint,
      checkedAt
    },
    webhookAuth: {
      ok: webhookAuthOk,
      status: !webhookSecretsConfigured ? 'missing_secrets' : webhookAuthOk ? 'verified' : 'webhook_sync_required',
      label: 'Webhook Authentication & Delivery',
      webhookSecretConfigured: Boolean(config.samvaadWebhookSecret),
      crmLookupTokenConfigured: Boolean(config.crmLookupToken),
      sarvamWebhookConfigured: Boolean(matchingWorkspaceWebhook || latestSettings?.sarvamVoiceStatus?.sarvamWebhookId),
      deploymentWebhookAttached,
      detail: !webhookSecretsConfigured
        ? 'Missing SAMVAAD_WEBHOOK_SECRET or CRM_LOOKUP_TOKEN in backend configuration.'
        : webhookAuthOk
          ? `Authenticated lookup + signed Sarvam webhook active (${matchingWorkspaceWebhookId || deploymentWebhookId || 'verified'})`
          : mismatchedWorkspaceWebhook
            ? `Sarvam workspace webhook points to ${mismatchedWorkspaceWebhook.url} instead of ${webhookTargetUrl}. Click Sync Sarvam Webhook.`
            : 'Backend secrets set; register/attach Sarvam deployment webhook to match PUBLIC_WEBHOOK_BASE_URL.',
      checkedAt
    },
    publishedRevision: {
      ok: Boolean(publishedScriptSummary?.ok),
      status: publishedScriptSummary?.ok ? 'published' : 'not_published',
      label: 'Published Assistant Revision',
      versionId: publishedScriptSummary?.crm_script_version_id || '',
      versionNumber: publishedScriptSummary?.crm_script_version_number ?? null,
      revision: publishedScriptSummary?.crm_script_revision ?? null,
      detail: publishedScriptSummary?.ok
        ? `Published CRM v${publishedScriptSummary.crm_script_version_number} rev ${publishedScriptSummary.crm_script_revision} (${publishedScriptSummary.crm_script_content_checksum.slice(0, 12)})`
        : (publishedScriptSummary?.error || 'Publish an approved AI Assistant revision before placing calls.'),
      checkedAt
    },
    crmRuntime: {
      ok: crmRuntimeOk,
      status: crmRuntimeOk ? (cachedRuntime?.behaviorVerified ? 'behavior_verified' : 'configured') : 'setup_required',
      label: 'CRM on_start Runtime Readiness',
      behaviorVerified: Boolean(cachedRuntime?.behaviorVerified),
      matchesPublishedRevision: publishedRevisionMatchesRuntime,
      detail: crmRuntimeOk
        ? `Sarvam on_start returns published CRM rev ${publishedScriptSummary.crm_script_revision}${cachedRuntime?.behaviorVerified ? ' (call readback verified)' : ''}`
        : !publicWebhookProbe.ok
          ? publicWebhookProbe.detail
          : 'Commit & deploy Sarvam draft with m2w_crm_on_start_memory pointing to current PUBLIC_WEBHOOK_BASE_URL.',
      checkedAt
    },
    outboundReady: {
      ok: fullOutboundReady,
      status: fullOutboundReady ? 'ready' : 'blocked',
      label: 'Outbound Calling Readiness',
      detail: fullOutboundReady
        ? `Ready to place consented outbound calls from ${OFFICIAL_SARVAM_PHONE_NUMBER} (Sarvam v${telephony.appVersion ?? '?'})`
        : (!verification.outboundReady
          ? (verification.error || 'Deployment/line not ready for outbound calling.')
          : !publicWebhookProbe.ok
            ? publicWebhookProbe.detail
            : !crmRuntimeOk
              ? 'CRM on_start runtime must be verified before placing calls.'
              : 'Configure webhook authentication before placing calls.'),
      checkedAt
    },
    oauthAuthoring: {
      ok: oauthVerified,
      status: mcpAuth.connected
        ? (mcpAgentCheck && !mcpAgentCheck.ok ? 'attention' : 'connected')
        : (mcpAuth.expired ? 'expired' : 'not_connected'),
      label: 'Admin Script Publishing (Sarvam OAuth)',
      expiresAt: mcpAuth.expiresAt || '',
      requiresSarvamSso: !mcpAuth.connected,
      detail: mcpAuth.connected
        ? (mcpAgentCheck && !mcpAgentCheck.ok
          ? `OAuth session is valid, but the configured agent is not verified in this workspace: ${mcpAgentCheck.error || 'workspace mismatch'}`
          : `OAuth 2.1 session connected${mcpAuth.expiresAt ? ` (valid until ${mcpAuth.expiresAt})` : ''}`)
        : mcpAuth.expired
          ? 'Sarvam SSO session expired. Click Reconnect Sarvam Account.'
          : 'Not connected yet. Required only when syncing scripts, KB or committing new versions.',
      checkedAt
    }
  };

  const allCoreHealthy = Boolean(
    checks.apiConnection.ok &&
    checks.agent.ok &&
    checks.phoneNumber.ok &&
    checks.deployment.ok
  );
  const runtimeAndWebhookHealthy = Boolean(
    checks.publicWebhook.ok &&
    checks.webhookAuth.webhookSecretConfigured &&
    checks.webhookAuth.crmLookupTokenConfigured &&
    checks.crmRuntime.ok
  );

  const connectionHealth = allCoreHealthy && runtimeAndWebhookHealthy && checks.oauthAuthoring.ok
    ? 'healthy'
    : allCoreHealthy && runtimeAndWebhookHealthy
      ? 'ready_for_calls'
      : allCoreHealthy || checks.apiConnection.ok
        ? 'degraded'
        : 'disconnected';

  const lastSuccessfulVerificationAt = allCoreHealthy ? checkedAt : prevLastSuccess;

  if (store) {
    const refreshed = await store.getSettings();
    await store.updateSettings({
      sarvamVoiceStatus: {
        ...(refreshed?.sarvamVoiceStatus || {}),
        checks,
        publicWebhook: publicWebhookProbe,
        connectionHealth,
        lastSuccessfulVerificationAt,
        lastSyncError: checks.apiConnection.ok
          ? ''
          : (checks.apiConnection.httpStatus
            ? `Sarvam Voice Agents API authentication failed (HTTP ${checks.apiConnection.httpStatus}); update SAMVAAD_API_KEY for the configured workspace before syncing provider data.`
            : `Sarvam Voice Agents API verification failed; ${checks.apiConnection.detail || 'check the configured workspace credentials before syncing provider data.'}`)
      }
    });
  }

  return {
    ...verification,
    checks,
    publicWebhook: publicWebhookProbe,
    connectionHealth,
    lastSuccessfulVerificationAt,
    checkedAt,
    mcpAuth
  };
}

/**
 * Dynamic, honest capability matrix reflecting real verified API/MCP endpoints and external constraints.
 */
export function buildCapabilityMatrix({
  config,
  settings = {},
  db = {},
  telephony = {},
  mcpAuth = {}
}) {
  const voiceStatus = settings?.sarvamVoiceStatus || {};
  const apiKeyReady = Boolean(config.samvaadApiKey);
  const voiceApiVerified = voiceStatus.checks?.apiConnection?.ok === true;
  const voiceApiRejected = Number(voiceStatus.checks?.apiConnection?.httpStatus || voiceStatus.lastHttpStatus) >= 400;
  const mcpWorkspaceReady = Boolean(mcpAuth.connected && mcpAuth.verifiedWorkspace?.agentFound === true);
  const webhookUrlToCheck = config.n8nWebhookUrl || config.n8nFollowupWebhookUrl;
  const webhookAssessment = assessWebhookTarget(webhookUrlToCheck, config.isProd);
  const n8nWebhookReady = Boolean(webhookAssessment.usable);
  const n8nApiReady = Boolean(config.n8nApiUrl && config.n8nApiKey);

  return [
    {
      id: 'sarvam_deployments',
      category: 'Sarvam Voice Agents',
      feature: 'Deployment Verification, Version Switch & Rollback',
      endpointOrTool: 'GET / PATCH .../deployments/{deployment_id}',
      auth: 'X-API-Key',
      supported: true,
      implemented: true,
      ready: Boolean(apiKeyReady && telephony.verified),
      status: telephony.verified ? 'Ready' : voiceApiRejected ? 'Key Rejected' : apiKeyReady ? 'Needs Verify' : 'Missing Key',
      limitation: ''
    },
    {
      id: 'sarvam_outbound',
      category: 'Sarvam Voice Agents',
      feature: 'Single Customer Outbound Call (+917971414478)',
      endpointOrTool: 'POST /api/outbounds/v1/orgs/{org_id}/workspaces/{workspace_id}/outbounds',
      auth: 'X-API-Key',
      supported: true,
      implemented: true,
      ready: Boolean(telephony.outboundReady && voiceStatus.checks?.crmRuntime?.ok !== false && voiceStatus.checks?.publicWebhook?.ok !== false),
      status: telephony.outboundReady
        ? (voiceStatus.checks?.publicWebhook?.ok === false
          ? 'Public HTTPS Needed'
          : voiceStatus.checks?.crmRuntime?.ok === false
            ? 'CRM Runtime Needed'
            : 'Ready')
        : 'Not Verified',
      limitation: voiceStatus.checks?.outboundReady?.ok === false ? (voiceStatus.checks?.outboundReady?.detail || '') : ''
    },
    {
      id: 'sarvam_webhooks_runtime',
      category: 'Sarvam Voice Agents',
      feature: 'Public HTTPS Webhooks & Live CRM on_start Context',
      endpointOrTool: 'POST /api/crm/on-start + POST /api/webhooks/samvaad',
      auth: 'X-CRM-Lookup-Token + Sarvam-Signature / X-Samvaad-Secret',
      supported: true,
      implemented: true,
      ready: Boolean(voiceStatus.checks?.publicWebhook?.ok && voiceStatus.checks?.crmRuntime?.ok),
      status: voiceStatus.checks?.publicWebhook?.isTunnelDisconnected
        ? 'Tunnel Disconnected'
        : voiceStatus.checks?.publicWebhook?.ok && voiceStatus.checks?.crmRuntime?.ok
          ? (voiceStatus.checks?.publicWebhook?.isTemporaryTunnel ? 'Ready (Dev Tunnel)' : 'Ready')
          : 'Setup Required',
      limitation: voiceStatus.checks?.publicWebhook?.actionHint || voiceStatus.checks?.crmRuntime?.detail || ''
    },
    {
      id: 'sarvam_analytics',
      category: 'Sarvam Voice Agents',
      feature: 'Call History, Attempts, Transcripts, Recordings & Traces',
      endpointOrTool: 'GET .../analytics/interactions, /attempts, /transcript, /recording',
      auth: 'X-API-Key',
      supported: true,
      implemented: true,
      ready: Boolean(voiceApiVerified && config.sarvamOrgId && config.sarvamWorkspaceId),
      status: !apiKeyReady ? 'Missing Key' : voiceApiRejected ? 'Key Rejected' : voiceApiVerified ? 'Ready' : 'Needs Verify',
      limitation: ''
    },
    {
      id: 'sarvam_authoring',
      category: 'Sarvam MCP OAuth',
      feature: 'Script Authoring, Diff Inspection, Commit & Voice/Language Sync',
      endpointOrTool: 'MCP tools: agents, configure_agent, configure_voicemail, agents:commit',
      auth: 'MCP OAuth 2.1 PKCE',
      supported: true,
      implemented: true,
      ready: mcpWorkspaceReady,
      status: mcpAuth.workspaceMismatch ? 'Wrong Workspace' : mcpWorkspaceReady ? 'Ready' : mcpAuth.connected ? 'Verify Workspace' : 'Needs Admin SSO',
      limitation: 'REST GET/PATCH .../apps/{app_id} returns HTTP 404 upstream; handled via official MCP OAuth.'
    },
    {
      id: 'sarvam_transfer',
      category: 'Sarvam MCP OAuth',
      feature: 'Human Call Transfer Config & Destination Sync',
      endpointOrTool: 'MCP configure_agent (call_transfer_config) + Sarvam Call Webhooks',
      auth: 'MCP OAuth + Webhook',
      supported: true,
      implemented: true,
      ready: mcpWorkspaceReady,
      status: mcpAuth.workspaceMismatch ? 'Wrong Workspace' : mcpWorkspaceReady ? 'Ready' : mcpAuth.connected ? 'Verify Workspace' : 'Needs Admin SSO',
      limitation: 'Blind/warm call forwarding must also remain enabled on your Sarvam app telephony settings.'
    },
    {
      id: 'sarvam_kb',
      category: 'Sarvam MCP OAuth',
      feature: 'Verified Knowledge Base Sync to Sarvam',
      endpointOrTool: 'MCP tools: knowledge_base, configure_kb, kb_file_upload_begin, kb_file_upload_commit',
      auth: 'MCP OAuth 2.1 PKCE',
      supported: true,
      implemented: true,
      ready: mcpWorkspaceReady,
      status: mcpAuth.workspaceMismatch ? 'Wrong Workspace' : mcpWorkspaceReady ? 'Ready' : mcpAuth.connected ? 'Verify Workspace' : 'Needs Admin SSO',
      limitation: 'Only Manager-approved Verified facts are synced; unverified claims stay blocked locally.'
    },
    {
      id: 'sarvam_evals',
      category: 'Sarvam Evals',
      feature: 'AI Quality Scenarios & Live Eval Suite Execution',
      endpointOrTool: 'POST /eval/test-suites/... + MCP tool: evals',
      auth: 'X-API-Key + MCP OAuth',
      supported: true,
      implemented: true,
      ready: Boolean(apiKeyReady),
      status: apiKeyReady ? 'On Demand' : 'Missing Key',
      limitation: 'Uses paid Sarvam evaluation credits — runs only when explicitly triggered by Admin.'
    },
    {
      id: 'sarvam_telephony_campaigns',
      category: 'Sarvam Telephony & Campaigns',
      feature: 'Workspace Connections, Deployments & DND Inspection + Local Campaign Queue',
      endpointOrTool: 'MCP tools: telephony, campaigns, dnd + M2W Queue Engine',
      auth: 'MCP OAuth 2.1 PKCE',
      supported: true,
      implemented: true,
      ready: Boolean(mcpWorkspaceReady && telephony.outboundReady),
      status: mcpAuth.workspaceMismatch ? 'Wrong Workspace' : mcpWorkspaceReady && telephony.outboundReady ? 'Ready' : 'Local Queue Only',
      limitation: 'Live campaign dialing enforces M2W consent, DND & calling hours safeguards.'
    },
    {
      id: 'mongodb_atlas',
      category: 'Storage',
      feature: 'MongoDB Atlas Primary Cloud Persistence',
      endpointOrTool: 'MONGODB_URI TLS Driver + Local JSON Failover',
      auth: 'Atlas Credentials & Network Access',
      supported: true,
      implemented: true,
      ready: db.mode === 'mongodb' && db.verified !== false,
      status: db.mode === 'mongodb' && db.verified !== false ? 'Connected' : 'Local Backup Active',
      limitation: db.mode === 'mongodb' && db.verified !== false
        ? ''
        : [db.summary || db.mongoError || 'MongoDB connection is not verified.', db.actionHint].filter(Boolean).join(' ')
    },
    {
      id: 'n8n_automation',
      category: 'Automations',
      feature: 'n8n Follow-Up Workflows & Execution Control',
      endpointOrTool: n8nApiReady
        ? 'Webhook Dispatch + n8n REST API (/api/v1/workflows, /executions)'
        : `Webhook Dispatch (${classifyWebhookEndpoint(webhookUrlToCheck)})`,
      auth: n8nApiReady ? 'HMAC Secret + X-N8N-API-KEY' : 'HMAC Webhook Secret',
      supported: true,
      implemented: true,
      ready: n8nApiReady || n8nWebhookReady,
      status: n8nApiReady
        ? 'Full API Control'
        : (n8nWebhookReady ? 'Webhook Mode' : (webhookAssessment.configured ? 'Setup Required' : 'Unconfigured')),
      limitation: !n8nApiReady
        ? (webhookAssessment.reason || 'Set N8N_API_URL & N8N_API_KEY in server env to inspect/toggle workflows directly.')
        : ''
    }
  ];
}

