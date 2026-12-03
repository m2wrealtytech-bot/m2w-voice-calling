import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import {
  n8nCallbackPayloadSchema,
  n8nEventTriggerSchema,
  n8nServerConfigSchema,
  outboundCallSchema,
  sarvamMcpManualTokenSchema,
  sarvamOAuthStartSchema,
  updateSettingsSchema
} from '../validation/schemas.js';
import { testSarvamConnectivity } from '../services/sarvam.js';
import {
  applyCallAnalysisToCrm,
  assessWebhookTarget,
  classifyWebhookEndpoint,
  dispatchN8nWebhook,
  listN8nExecutions,
  listN8nWorkflows,
  loadLocalWorkflowTemplates,
  normalizeN8nApiBaseUrl,
  provisionMissingN8nWorkflows,
  toggleN8nWorkflowState,
  verifyAllN8nWorkflows,
  verifySingleN8nWorkflow,
  verifyWebhookSignature,
  verifyWebhookTimestamp,
  WORKFLOW_CATALOG
} from '../services/n8n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENV_PATH = path.resolve(__dirname, '../../.env');

function persistEnvUpdatesToServerEnv(updates = {}) {
  try {
    const existing = fs.existsSync(SERVER_ENV_PATH) ? fs.readFileSync(SERVER_ENV_PATH, 'utf8') : '';
    const lines = existing.split(/\r?\n/);
    const applied = new Set();
    const updatedLines = lines.map((line) => {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=/);
      if (!match) return line;
      const key = match[1];
      if (Object.prototype.hasOwnProperty.call(updates, key) && updates[key] !== undefined) {
        applied.add(key);
        return `${key}=${String(updates[key]).replace(/[\r\n]+/g, '').trim()}`;
      }
      return line;
    });
    for (const [key, val] of Object.entries(updates)) {
      if (val !== undefined && !applied.has(key)) {
        updatedLines.push(`${key}=${String(val).replace(/[\r\n]+/g, '').trim()}`);
      }
    }
    fs.writeFileSync(SERVER_ENV_PATH, `${updatedLines.join('\n').replace(/\n+$/, '')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}
import { migrateLocalJsonToMongo } from '../db/migrateLocalToMongo.js';
import { diagnoseMongoConnectivity } from '../db/mongoHealth.js';
import { getTelephonyStatus, testTelephonyConnection } from '../services/telephony.js';
import { verifySarvamCrmScriptRuntime } from '../services/scriptLifecycle.js';
import {
  OFFICIAL_SARVAM_PHONE_NUMBER,
  ensureSarvamWorkspaceWebhook,
  getCrmPublishedScriptContext,
  initiateSarvamOutboundCall,
  reconcileSarvamProviderData,
  syncSarvamDeploymentWebhookConfig
} from '../services/samvaad.js';
import {
  buildCapabilityMatrix,
  probePublicWebhookEndpoint,
  runGranularSarvamVerification
} from '../services/sarvamCapability.js';
import {
  buildPublicSarvamMcpAuthState,
  completeSarvamOAuthCallback,
  computeTokenExpiryIso,
  DEFAULT_SARVAM_MCP_URL,
  disconnectSarvamMcpAccount,
  normalizeSafeOrigin,
  refreshSarvamMcpAccessToken,
  startSarvamOAuthFlow
} from '../services/sarvamMcpOAuth.js';
import { verifySarvamMcpWorkspaceAndAgent } from '../services/sarvamMcp.js';
import { maskPhoneForRole } from '../utils/phone.js';

function createOAuthCallbackLimiter({ windowMs = 10 * 60 * 1000, maxHits = 30 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip || 'unknown';
    const entry = hits.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + windowMs;
    }
    entry.count += 1;
    hits.set(key, entry);
    if (entry.count > maxHits) {
      return res.status(429).json({
        error: 'Too many OAuth callback attempts. Please wait a few minutes and try again.',
        code: 'RATE_LIMITED'
      });
    }
    return next();
  };
}

function maskSettings(settings) {
  const safe = { ...settings };
  if (safe.telephonyConfig) {
    const { sipPassword: _removed, ...rest } = safe.telephonyConfig;
    safe.telephonyConfig = {
      ...rest,
      callerId: OFFICIAL_SARVAM_PHONE_NUMBER
    };
  }
  if (safe.sarvamMcpAuth) {
    const {
      accessToken: _access,
      refreshToken: _refresh,
      oauthClients: _clients,
      ...restAuth
    } = safe.sarvamMcpAuth;
    safe.sarvamMcpAuth = {
      ...restAuth,
      hasAccessToken: Boolean(_access),
      hasRefreshToken: Boolean(_refresh)
    };
  }
  if (safe.sarvamVoiceStatus) {
    const {
      sarvamWebhookSigningSecret: _whSecret,
      activeOutboundContexts: _ctx,
      ...restVoice
    } = safe.sarvamVoiceStatus;
    safe.sarvamVoiceStatus = {
      ...restVoice,
      hasWebhookSigningSecret: Boolean(_whSecret)
    };
  }
  return safe;
}

export function createIntegrationsRouter({ config, store, queueManager }) {
  const router = Router();
  const auth = requireAuth(config);
  const adminOnly = requireRole('admin');
  const managerOrAdmin = requireRole('admin', 'manager');

  let cachedPublicProbe = null;
  let cachedPublicProbeKey = '';
  let cachedPublicProbeAt = 0;

  async function getPublicWebhookSnapshot(settings = {}) {
    const baseUrl = String(config.publicWebhookBaseUrl || '').replace(/\/+$/, '');
    if (config.isTest) {
      return settings?.sarvamVoiceStatus?.publicWebhook || {
        ok: false,
        configured: Boolean(baseUrl),
        isHttps: baseUrl.startsWith('https://'),
        baseUrl,
        status: baseUrl.startsWith('https://') ? 'unverified' : 'missing_https_url',
        detail: baseUrl ? 'Public webhook configured.' : 'PUBLIC_WEBHOOK_BASE_URL is not configured.'
      };
    }
    const cacheKey = `${baseUrl}:${config.crmLookupToken ? '1' : '0'}`;
    if (cachedPublicProbe && cachedPublicProbeKey === cacheKey && Date.now() - cachedPublicProbeAt < 15_000) {
      return cachedPublicProbe;
    }
    const fresh = await probePublicWebhookEndpoint({ config, store });
    cachedPublicProbe = fresh;
    cachedPublicProbeKey = cacheKey;
    cachedPublicProbeAt = Date.now();
    if (store && settings?.sarvamVoiceStatus?.checks) {
      const nextChecks = {
        ...settings.sarvamVoiceStatus.checks,
        publicWebhook: fresh
      };
      if (!fresh.ok && nextChecks.outboundReady) {
        nextChecks.outboundReady = {
          ...nextChecks.outboundReady,
          ok: false,
          status: 'blocked',
          detail: fresh.detail
        };
      }
      store.updateSettings({
        sarvamVoiceStatus: {
          ...settings.sarvamVoiceStatus,
          publicWebhook: fresh,
          checks: nextChecks
        }
      }).catch(() => {});
    }
    return fresh;
  }

  // Analytics
  router.get('/analytics/overview', auth, async (req, res) => {
    const overview = await store.getAnalyticsOverview({
      preset: req.query.preset ? String(req.query.preset) : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom) : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo) : undefined
    });
    res.json(overview);
  });

  router.post('/analytics/clear-sample', auth, managerOrAdmin, async (_req, res) => {
    const overview = await store.clearSampleData();
    res.json({ ok: true, overview });
  });

  // Global Notifications & Action Centre
  router.get('/notifications', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const isAdmin = role === 'admin';
    const isManager = role === 'manager' || isAdmin;

    const [appointments, leads, proposals, events, settings, pendingTransfers] = await Promise.all([
      store.listAppointments(),
      store.listLeads(),
      store.listPromptProposals({ status: 'pending' }),
      store.listCallEvents({ status: 'retry_pending' }),
      store.getSettings(),
      store.listTransfers ? store.listTransfers({ callbackRequired: true }) : Promise.resolve([])
    ]);

    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const telephony = getTelephonyStatus(config, settings);
    const items = [];

    for (const tr of (pendingTransfers || []).filter((t) => t.callbackStatus !== 'completed').slice(0, 8)) {
      const isUrgent = ['no_answer', 'failed', 'callback_required'].includes(tr.transferStatus);
      const outcomeNote = tr.transferStatus === 'no_answer'
        ? 'Executive did not answer the forwarded call'
        : tr.transferStatus === 'failed'
          ? 'Forwarded transfer failed to connect'
          : 'Transfer outcome not confirmed yet';
      items.push({
        id: `transfer-${tr.transferId}`,
        category: 'human_transfer',
        severity: isUrgent ? 'urgent' : 'warning',
        title: `Callback needed after human transfer: ${tr.customerName || maskPhoneForRole(tr.customerPhone, role) || 'Prospect'}`,
        detail: `${outcomeNote}${tr.transferTriggerReason ? ` · ${tr.transferTriggerReason}` : ''}`,
        actionLabel: 'View Transfer',
        route: `/calls/${tr.callId}`,
        entityId: tr.callId || tr.transferId,
        createdAt: tr.transferAttemptedAt || tr.createdAt
      });
    }

    const pendingVisits = appointments.filter(
      (a) => !['cancelled', 'completed', 'confirmed'].includes(a.status) && !a.siteVisitConfirmed
    );
    for (const appt of pendingVisits.slice(0, 6)) {
      items.push({
        id: `visit-${appt.appointmentId}`,
        category: 'site_visit',
        severity: 'warning',
        title: `Confirm site visit: ${appt.leadName}`,
        detail: `${appt.requestedTime || 'Date needs confirmation'}${appt.leadPhone ? ` · ${maskPhoneForRole(appt.leadPhone, role)}` : ''}`,
        actionLabel: 'Review Visit',
        route: '/appointments',
        entityId: appt.appointmentId,
        createdAt: appt.createdAt
      });
    }

    const urgentLeads = leads.filter(
      (l) => !l.doNotCall && (l.classification === 'NEEDS_HUMAN' || (l.classification === 'HOT' && l.followUpStatus === 'pending'))
    );
    for (const lead of urgentLeads.slice(0, 6)) {
      const isHandoff = lead.classification === 'NEEDS_HUMAN';
      items.push({
        id: `lead-${lead.leadId}`,
        category: isHandoff ? 'human_handoff' : 'hot_lead',
        severity: isHandoff ? 'urgent' : 'warning',
        title: isHandoff ? `Human follow-up requested: ${lead.name}` : `High-interest customer waiting: ${lead.name}`,
        detail: `${maskPhoneForRole(lead.phone, role) || 'No phone'} · ${lead.requirementSummary || lead.project || 'Bambora Farms'}`,
        actionLabel: 'Open Customer',
        route: '/leads',
        entityId: lead.leadId,
        createdAt: lead.updatedAt || lead.createdAt
      });
    }

    if (isManager && proposals.length > 0) {
      items.push({
        id: 'proposals-pending',
        category: 'ai_improvement',
        severity: 'info',
        title: `${proposals.length} AI Script Improvement${proposals.length > 1 ? 's' : ''} awaiting review`,
        detail: 'Review suggested responses from recent conversations before applying.',
        actionLabel: 'Review Suggestions',
        route: '/agents',
        entityId: proposals[0]?.proposalId || '',
        createdAt: proposals[0]?.createdAt || ''
      });
    }

    if (events.length > 0) {
      items.push({
        id: 'events-retry',
        category: 'automation',
        severity: 'warning',
        title: `${events.length} follow-up sync${events.length > 1 ? 's' : ''} paused or retrying`,
        detail: isAdmin ? 'Open Automations or Integrations to inspect and retry failed webhook syncs.' : 'Your technical admin can retry pending automation syncs.',
        actionLabel: isAdmin ? 'Check Automations' : 'View Details',
        route: isAdmin ? '/automations' : '/settings',
        createdAt: events[0]?.createdAt || ''
      });
    }

    if (db.mode !== 'mongodb' || db.verified === false) {
      items.push({
        id: 'db-local-backup',
        category: 'storage',
        severity: 'info',
        title: 'Customer database running on local backup storage',
        detail: isAdmin
          ? [db.summary || db.mongoError || 'MongoDB cloud storage is not currently connected.', db.actionHint, 'Local backup storage is active.'].filter(Boolean).join(' ')
          : 'Records are stored safely in local backup storage right now while cloud database sync is offline.',
        actionLabel: isAdmin ? 'View Storage Status' : 'Settings',
        route: isAdmin ? '/integrations' : '/settings',
        createdAt: new Date().toISOString()
      });
    }

    if (!telephony.outboundReady) {
      items.push({
        id: 'telephony-outbound-blocked',
        category: 'calling',
        severity: 'warning',
        title: 'AI outbound calling needs connection verification',
        detail: isAdmin ? (telephony.lastError || 'Verify Sarvam Voice Agents for +917971414478.') : 'Ask your administrator to verify +917971414478 calling status.',
        actionLabel: isAdmin ? 'Verify Calling' : 'Calling Status',
        route: isAdmin ? '/integrations' : '/outbound',
        createdAt: new Date().toISOString()
      });
    }

    res.json({
      notifications: items,
      unreadCount: items.length,
      summary: {
        pendingVisits: pendingVisits.length,
        urgentLeads: urgentLeads.length,
        pendingProposals: isManager ? proposals.length : 0,
        retryPendingEvents: events.length
      }
    });
  });

  // Settings
  router.get('/settings', auth, async (_req, res) => {
    const settings = await store.getSettings();
    res.json({ settings: maskSettings(settings) });
  });

  router.patch('/settings', auth, managerOrAdmin, validateZod(updateSettingsSchema), async (req, res) => {
    const updated = await store.updateSettings(req.validated);
    res.json({ settings: maskSettings(updated) });
  });

  // Telephony
  router.get('/telephony/status', auth, async (_req, res) => {
    const settings = await store.getSettings();
    const baseStatus = getTelephonyStatus(config, settings);
    const publicWebhook = await getPublicWebhookSnapshot(settings);
    const crmRuntime = settings?.sarvamVoiceStatus?.crmScriptRuntime || null;
    res.json({
      ...baseStatus,
      publicWebhook,
      crmRuntime,
      webhookAuth: {
        webhookSecretConfigured: Boolean(config.samvaadWebhookSecret),
        crmLookupTokenConfigured: Boolean(config.crmLookupToken),
        sarvamWebhookIdConfigured: Boolean(settings?.sarvamVoiceStatus?.sarvamWebhookId),
        sarvamSigningSecretConfigured: Boolean(settings?.sarvamVoiceStatus?.sarvamWebhookSigningSecret)
      }
    });
  });

  router.patch('/telephony/config', auth, adminOnly, validateZod(updateSettingsSchema), async (req, res) => {
    const updated = await store.updateSettings({ telephonyConfig: req.validated.telephonyConfig || {} });
    res.json(getTelephonyStatus(config, updated));
  });

  router.post('/telephony/test', auth, adminOnly, async (_req, res) => {
    const settings = await store.getSettings();
    const result = await testTelephonyConnection(config, settings, store);
    res.status(result.ok ? 200 : 503).json(result);
  });

  router.post('/integrations/verify-sarvam-voice', auth, adminOnly, async (_req, res) => {
    cachedPublicProbeAt = 0;
    const verification = await runGranularSarvamVerification({ config, store });
    const latestSettings = await store.getSettings();
    const telephony = getTelephonyStatus(config, latestSettings);
    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const capabilityMatrix = buildCapabilityMatrix({
      config,
      settings: latestSettings,
      db,
      telephony,
      mcpAuth: verification.mcpAuth
    });
    const statusCode = verification.connected ? 200 : (verification.missing?.length ? 400 : 502);
    return res.status(statusCode).json({
      ...verification,
      telephony,
      capabilityMatrix
    });
  });

  router.post('/integrations/sync-sarvam-webhooks', auth, adminOnly, async (_req, res) => {
    const voiceKey = config.samvaadApiKey || config.sarvamAnalyticsApiKey;
    if (!voiceKey || !config.sarvamOrgId || !config.sarvamWorkspaceId || !config.samvaadExpectedDeploymentId) {
      return res.status(400).json({
        ok: false,
        error: 'Sarvam Voice Agents workspace credentials and deployment ID are required.'
      });
    }
    const probe = await probePublicWebhookEndpoint({ config, store });
    if (!probe.reachable) {
      return res.status(503).json({
        ok: false,
        code: probe.isTunnelDisconnected ? 'TUNNEL_DISCONNECTED' : 'PUBLIC_WEBHOOK_UNREACHABLE',
        error: probe.detail,
        actionHint: probe.actionHint,
        publicWebhook: probe
      });
    }
    try {
      const webhookUrl = `${probe.baseUrl}/api/webhooks/samvaad`;
      const webhookSync = await ensureSarvamWorkspaceWebhook({
        apiKey: voiceKey,
        orgId: config.sarvamOrgId,
        workspaceId: config.sarvamWorkspaceId,
        webhookUrl,
        webhookSecret: config.samvaadWebhookSecret,
        store
      });
      const deploymentSync = await syncSarvamDeploymentWebhookConfig({
        apiKey: voiceKey,
        orgId: config.sarvamOrgId,
        workspaceId: config.sarvamWorkspaceId,
        deploymentId: config.samvaadExpectedDeploymentId,
        webhookId: webhookSync.webhookId,
        metadata: {
          source: 'm2w_crm',
          app_id: config.samvaadExpectedAppId || ''
        }
      });
      const prevSettings = await store.getSettings().catch(() => ({}));
      const prevVoice = prevSettings?.sarvamVoiceStatus || {};
      await store.updateSettings({
        sarvamVoiceStatus: {
          ...prevVoice,
          sarvamWebhookId: webhookSync.webhookId,
          sarvamWebhookUrl: webhookUrl,
          sarvamWebhookSyncedAt: new Date().toISOString(),
          ...(webhookSync.signingSecret ? { sarvamWebhookSigningSecret: webhookSync.signingSecret } : {}),
          deploymentWebhookConfig: deploymentSync.afterWebhookConfig || null
        }
      });
      cachedPublicProbeAt = 0;
      const verification = await runGranularSarvamVerification({ config, store });
      return res.json({
        ok: true,
        webhookId: webhookSync.webhookId,
        webhookUrl,
        deploymentWebhookConfig: deploymentSync.afterWebhookConfig,
        verification
      });
    } catch (err) {
      return res.status(err?.httpStatus || 502).json({
        ok: false,
        error: err?.message || 'Failed to register or attach Sarvam workspace webhook.'
      });
    }
  });

  router.get('/integrations/capabilities', auth, managerOrAdmin, async (_req, res) => {
    const [settings, mcpAuth] = await Promise.all([
      store.getSettings(),
      buildPublicSarvamMcpAuthState({ config, store })
    ]);
    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const telephony = getTelephonyStatus(config, settings);
    return res.json({
      ok: true,
      checks: settings?.sarvamVoiceStatus?.checks || null,
      connectionHealth: settings?.sarvamVoiceStatus?.connectionHealth || (telephony.verified ? 'ready_for_calls' : 'unverified'),
      lastSuccessfulVerificationAt: settings?.sarvamVoiceStatus?.lastSuccessfulVerificationAt || telephony.verifiedAt || '',
      capabilities: buildCapabilityMatrix({ config, settings, db, telephony, mcpAuth })
    });
  });

  // Sarvam MCP OAuth 2.1 + PKCE Administrator Connection Routes
  const oauthCallbackLimiter = createOAuthCallbackLimiter();

  router.get('/integrations/sarvam-oauth/status', auth, adminOnly, async (req, res) => {
    const shouldProbe = req.query.probe === '1' || req.query.verify === '1' || req.query.probe === 'true';
    let workspaceVerification = null;

    if (shouldProbe) {
      workspaceVerification = await verifySarvamMcpWorkspaceAndAgent({ config, store });
      const currentSettings = await store.getSettings();
      if (currentSettings?.sarvamMcpAuth?.status === 'connected') {
        if (workspaceVerification.ok) {
          await store.updateSettings({
            sarvamMcpAuth: {
              verifiedWorkspace: workspaceVerification,
              lastVerifiedAt: new Date().toISOString(),
              lastError: ''
            }
          });
        } else if (workspaceVerification.error) {
          await store.updateSettings({
            sarvamMcpAuth: {
              lastError: workspaceVerification.error
            }
          });
        }
      }
    }

    const mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });
    return res.json({
      ok: true,
      connected: Boolean(mcpAuth?.connected),
      status: mcpAuth?.status || 'disconnected',
      expiresAt: mcpAuth?.expiresAt || '',
      mcpAuth,
      workspaceVerification
    });
  });

  router.post('/integrations/sarvam-oauth/start', auth, adminOnly, validateZod(sarvamOAuthStartSchema), async (req, res) => {
    try {
      const originHeader = req.get('origin') || (req.get('host') ? `${req.protocol}://${req.get('host')}` : '');
      const requestHostOrigin = req.get('host') ? `${req.protocol}://${req.get('host')}` : '';
      const loopbackRelay = Boolean(req.validated.loopbackRelay);
      const callbackOrigin = loopbackRelay
        ? 'http://127.0.0.1:4010'
        : (config.sarvamOAuthCallbackBaseUrl || (config.isProd
          ? (config.publicWebhookBaseUrl || requestHostOrigin)
          : requestHostOrigin));
      const result = await startSarvamOAuthFlow({
        config,
        store,
        redirectOrigin: req.validated.redirectOrigin || originHeader,
        callbackOrigin,
        allowLoopbackCallback: loopbackRelay,
        returnPath: req.validated.returnPath || '/agents',
        initiatedBy: req.user?.email || req.user?.name || 'Admin'
      });
      return res.json(result);
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        ok: false,
        error: err?.message || 'Unable to start Sarvam OAuth login flow.',
        code: err?.code || 'SARVAM_OAUTH_START_FAILED'
      });
    }
  });

  router.get('/integrations/sarvam-oauth/callback', oauthCallbackLimiter, async (req, res) => {
    const result = await completeSarvamOAuthCallback({
      config,
      store,
      code: typeof req.query.code === 'string' ? req.query.code : '',
      state: typeof req.query.state === 'string' ? req.query.state : '',
      error: typeof req.query.error === 'string' ? req.query.error : '',
      errorDescription: typeof req.query.error_description === 'string' ? req.query.error_description : '',
      iss: typeof req.query.iss === 'string' ? req.query.iss : '',
      verifyConnectionFn: async ({ accessToken }) => verifySarvamMcpWorkspaceAndAgent({ config, store, accessToken })
    });

    const safeOrigin = normalizeSafeOrigin(result.returnOrigin, config);
    const safePath = result.returnPath === '/integrations' ? '/integrations' : '/agents';
    const targetUrl = new URL(safePath, safeOrigin);
    if (result.ok) {
      targetUrl.searchParams.set('sarvam_oauth', 'connected');
    } else {
      targetUrl.searchParams.set('sarvam_oauth', 'error');
      targetUrl.searchParams.set('reason', result.error || 'Sarvam authorization failed.');
    }
    return res.redirect(302, targetUrl.toString());
  });

  router.post('/integrations/sarvam-oauth/refresh', auth, adminOnly, async (_req, res) => {
    const refreshed = await refreshSarvamMcpAccessToken({ config, store });
    const mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });
    if (!refreshed.ok) {
      return res.status(401).json({
        ok: false,
        expired: true,
        requiresSarvamSso: true,
        error: refreshed.error || 'Sarvam session expired. Click "Connect Sarvam Account" to sign in again.',
        mcpAuth
      });
    }
    const workspaceVerification = await verifySarvamMcpWorkspaceAndAgent({ config, store }).catch(() => null);
    return res.json({
      ok: true,
      refreshed: true,
      mcpAuth: await buildPublicSarvamMcpAuthState({ config, store }),
      workspaceVerification
    });
  });

  router.post('/integrations/sarvam-oauth/disconnect', auth, adminOnly, async (req, res) => {
    await disconnectSarvamMcpAccount({
      store,
      reason: `Disconnected by ${req.user?.email || req.user?.name || 'Admin'}.`
    });
    const mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });
    return res.json({ ok: true, mcpAuth });
  });

  router.post('/integrations/sarvam-oauth/token', auth, adminOnly, validateZod(sarvamMcpManualTokenSchema), async (req, res) => {
    const accessToken = req.validated.accessToken;
    const verification = await verifySarvamMcpWorkspaceAndAgent({
      config,
      store,
      accessToken
    });
    if (!verification.ok) {
      return res.status(verification.workspaceMismatch ? 409 : 401).json({
        ok: false,
        requiresSarvamSso: Boolean(verification.requiresSarvamSso),
        workspaceMismatch: Boolean(verification.workspaceMismatch),
        error: verification.error || 'Could not verify Bearer token against Sarvam workspace.',
        workspaceVerification: verification
      });
    }

    const nowIso = new Date().toISOString();
    const expiresAt = computeTokenExpiryIso({ access_token: accessToken });
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        authMethod: 'manual_bearer_token',
        mcpUrl: config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL,
        accessToken,
        refreshToken: '',
        tokenType: 'Bearer',
        obtainedAt: nowIso,
        expiresAt,
        lastVerifiedAt: nowIso,
        lastError: '',
        verifiedWorkspace: verification
      }
    });
    await store.logActivity({
      type: 'sarvam_oauth',
      title: 'Verified Sarvam publishing token',
      detail: `Verified workspace token for ${verification.appId || 'Bambora Farms Sales Agent'} (${req.user?.email || 'Admin'}).`,
      entityId: 'sarvam-mcp-auth'
    });

    const mcpAuth = await buildPublicSarvamMcpAuthState({ config, store });
    return res.json({
      ok: true,
      mcpAuth,
      workspaceVerification: verification
    });
  });

  router.post('/telephony/outbound', auth, validateZod(outboundCallSchema), async (req, res) => {
    const voiceApiKey = config.samvaadApiKey || config.sarvamAnalyticsApiKey;
    // Reject cleanly when Sarvam Voice Agents workspace credentials are not even configured
    if (!config.sarvamOrgId || !config.sarvamWorkspaceId || !voiceApiKey || !config.samvaadExpectedDeploymentId) {
      const settings = await store.getSettings();
      const status = getTelephonyStatus(config, settings);
      return res.status(503).json({
        error: `Sarvam Outbound Calling is Not Ready. Missing: ${status.missingRequirements.join(', ')}.`,
        code: 'TELEPHONY_NOT_CONNECTED',
        telephonyReady: false,
        telephony: status
      });
    }

    try {
      const result = await initiateSarvamOutboundCall({
        config,
        store,
        input: {
          ...req.validated,
          crmRuntimeVerifier: () => verifySarvamCrmScriptRuntime({ config, store })
        }
      });
      return res.status(201).json(result);
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        error: err?.message || 'Sarvam Instant Outbound request failed.',
        code: err?.code || 'SARVAM_OUTBOUND_FAILED',
        httpStatus: err?.httpStatus || null,
        crmScriptRuntime: err?.crmScriptRuntime || null,
        telephonyReady: err?.code !== 'TELEPHONY_NOT_CONNECTED'
      });
    }
  });

  async function buildDataSyncHealth({ settings, db, events, calls, leads, customers, summaries }) {
    const [resolvedCalls, resolvedLeads, resolvedCustomers, resolvedSummaries] = await Promise.all([
      calls ? Promise.resolve(calls) : store.listCalls(),
      leads ? Promise.resolve(leads) : store.listLeads(),
      customers ? Promise.resolve(customers) : store.listCustomers(),
      summaries ? Promise.resolve(summaries) : store.listCallSummaries()
    ]);

    const realCalls = (resolvedCalls || []).filter((c) => !c.isSample);
    const realLeads = (resolvedLeads || []).filter((l) => !l.isSample);
    const realCustomers = (resolvedCustomers || []).filter((c) => !c.isSample);
    const realSummaries = (resolvedSummaries || []).filter((s) => !s.isSample);

    const latestCall = realCalls[0] || null;
    const latestLead = realLeads[0] || null;
    const allEvents = events || [];
    const pendingEvents = allEvents.filter((e) => e.status === 'retry_pending');
    const failedEvents = allEvents.filter((e) => e.status === 'failed');
    const latestSarvamEvent = allEvents.find((e) => e.source === 'samvaad_webhook' || e.source === 'samvaad_analytics_sync' || e.source === 'sarvam_attempts_sync');
    const latestN8nProcessedEvent = allEvents.find((e) => e.eventType === 'n8n_dispatch' && e.status === 'processed');

    const lastSarvamEventAt =
      settings?.sarvamVoiceStatus?.lastSarvamEventAt ||
      latestSarvamEvent?.createdAt ||
      latestCall?.startedAt ||
      '';
    const lastProviderReconciliationAt =
      settings?.sarvamVoiceStatus?.lastProviderReconciliationAt ||
      settings?.sarvamVoiceStatus?.lastSyncedAt ||
      settings?.sarvamVoiceStatus?.lastAttemptsSyncedAt ||
      '';
    const lastMongoWriteAt =
      db?.lastMongoWriteAt ||
      db?.lastWriteReadAt ||
      latestCall?.createdAt ||
      '';
    const lastLocalBackupWriteAt =
      db?.lastLocalBackupAt ||
      latestCall?.createdAt ||
      '';
    const lastN8nWebhookSuccessAt =
      latestN8nProcessedEvent?.processedAt ||
      latestN8nProcessedEvent?.createdAt ||
      settings?.n8nStatus?.workflows?.saveCallDetails?.checkedAt ||
      settings?.n8nStatus?.checkedAt ||
      '';

    const analyticsConfigured = Boolean(
      (config.samvaadApiKey || config.sarvamAnalyticsApiKey) && config.sarvamOrgId && config.sarvamWorkspaceId
    );
    const reconciliationAgeMs = lastProviderReconciliationAt
      ? Math.max(0, Date.now() - new Date(lastProviderReconciliationAt).getTime())
      : Number.POSITIVE_INFINITY;
    const mongoExpectedButOffline = Boolean(config.mongodbUri && (db?.mode !== 'mongodb' || db?.verified === false));
    const syncError = settings?.sarvamVoiceStatus?.lastSyncError || '';

    let status = 'up_to_date';
    let statusLabel = 'Up to Date';
    let statusReason = 'Live CRM records, MongoDB, and local backup are synchronized.';

    if (mongoExpectedButOffline || failedEvents.length > 0 || Boolean(syncError)) {
      status = 'needs_attention';
      statusLabel = 'Needs Attention';
      statusReason = mongoExpectedButOffline
        ? 'MongoDB cloud connection needs attention; running on local backup.'
        : syncError
          ? `Provider sync reported an error: ${syncError}`
          : `${failedEvents.length} background event(s) failed and need review.`;
    } else if (pendingEvents.length > 0) {
      status = 'updating';
      statusLabel = 'Updating';
      statusReason = `${pendingEvents.length} background sync event(s) queued for delivery.`;
    } else if (analyticsConfigured && reconciliationAgeMs > 15 * 60_000) {
      status = 'delayed';
      statusLabel = 'Delayed';
      statusReason = 'Provider reconciliation has not completed within the last 15 minutes.';
    }

    return {
      status,
      statusLabel,
      statusReason,
      lastSarvamEventAt,
      lastProviderReconciliationAt,
      lastMongoWriteAt,
      lastLocalBackupWriteAt,
      lastN8nWebhookSuccessAt,
      latestCrmCallAt: latestCall?.startedAt || latestCall?.createdAt || '',
      latestCrmCallId: latestCall?.callId || '',
      latestCrmInteractionId: latestCall?.interactionId || latestCall?.attemptId || '',
      latestCrmCallDirection: latestCall?.direction || '',
      latestCrmLeadUpdatedAt: latestLead?.updatedAt || latestLead?.createdAt || '',
      totalCallsCount: realCalls.length,
      totalLeadsCount: realLeads.length,
      totalCustomersCount: realCustomers.length,
      totalSummariesCount: realSummaries.length,
      pendingEventsCount: pendingEvents.length,
      failedEventsCount: failedEvents.length,
      storageMode: db?.mode || 'json',
      mongoVerified: Boolean(db?.mode === 'mongodb' && db?.verified !== false),
      localBackupMirrored: Boolean(lastLocalBackupWriteAt),
      lastError: syncError || (mongoExpectedButOffline ? (db?.summary || db?.mongoError || '') : '')
    };
  }

  // Integrations Status & Live Tests
  router.get('/integrations/status', auth, async (_req, res) => {
    const [settings, events, recordings, mcpAuth, calls, leads, customers, summaries, publishedScriptCtx] = await Promise.all([
      store.getSettings(),
      store.listCallEvents(),
      store.listRecordings(),
      buildPublicSarvamMcpAuthState({ config, store }),
      store.listCalls(),
      store.listLeads(),
      store.listCustomers(),
      store.listCallSummaries(),
      getCrmPublishedScriptContext({ store }).then((ctx) => ({ ok: true, ...ctx })).catch((err) => ({ ok: false, error: err?.message || 'Not published' }))
    ]);
    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const queue = queueManager.getStatus();
    const telephony = getTelephonyStatus(config, settings);
    const publicWebhook = await getPublicWebhookSnapshot(settings);
    const dataSyncHealth = await buildDataSyncHealth({
      settings,
      db,
      events,
      calls,
      leads,
      customers,
      summaries
    });
    const modelVerified = Boolean(settings.sarvamModelStatus?.verified && config.sarvamApiKey);
    const wfChecks = settings.n8nStatus?.workflows || {};
    const callEndedAssessment = assessWebhookTarget(config.n8nWebhookUrl, config.isProd, 'N8N_WEBHOOK_URL', wfChecks.saveCallDetails);
    const followupAssessment = assessWebhookTarget(config.n8nFollowupWebhookUrl, config.isProd, 'N8N_FOLLOWUP_WEBHOOK_URL', wfChecks.qualifyInterestedLeads);
    const siteVisitAssessment = assessWebhookTarget(config.n8nSiteVisitWebhookUrl, config.isProd, 'N8N_SITE_VISIT_WEBHOOK_URL', wfChecks.notifyTeamOnSiteVisit);
    const campaignAssessment = assessWebhookTarget(config.n8nCampaignWebhookUrl, config.isProd, 'N8N_CAMPAIGN_WEBHOOK_URL', wfChecks.trackCampaignResults);
    const scheduleFollowupAssessment = assessWebhookTarget(config.n8nFollowupWebhookUrl, config.isProd, 'N8N_FOLLOWUP_WEBHOOK_URL', wfChecks.scheduleCustomerFollowups || wfChecks.qualifyInterestedLeads);
    const n8nConfigured = Boolean(callEndedAssessment.usable || followupAssessment.usable);
    const n8nVerified = Boolean((settings.n8nStatus?.verified || callEndedAssessment.verified) && n8nConfigured);
    const normalizedApiHost = normalizeN8nApiBaseUrl(config.n8nApiUrl);
    const crmRuntime = settings?.sarvamVoiceStatus?.crmScriptRuntime || null;
    const baseChecks = settings?.sarvamVoiceStatus?.checks || null;
    const mergedChecks = baseChecks
      ? {
          ...baseChecks,
          publicWebhook: publicWebhook || baseChecks.publicWebhook,
          ...(publicWebhook && !publicWebhook.ok && baseChecks.outboundReady
            ? {
                outboundReady: {
                  ...baseChecks.outboundReady,
                  ok: false,
                  status: 'blocked',
                  detail: publicWebhook.detail
                }
              }
            : {})
        }
      : null;
    const effectiveConnectionHealth =
      publicWebhook && config.publicWebhookBaseUrl?.startsWith('https://') && !publicWebhook.ok && settings?.sarvamVoiceStatus?.connectionHealth === 'healthy'
        ? 'degraded'
        : (settings?.sarvamVoiceStatus?.connectionHealth || (telephony.verified ? 'ready_for_calls' : 'unverified'));

    res.json({
      sarvam: {
        configured: Boolean(config.sarvamApiKey),
        verified: modelVerified,
        verifiedAt: settings.sarvamModelStatus?.checkedAt || '',
        lastError: settings.sarvamModelStatus?.lastError || '',
        chatModel: config.sarvamChatModel,
        analysisModel: config.sarvamAnalysisModel,
        sttModel: config.sarvamSttModel,
        ttsModel: config.sarvamTtsModel,
        ttsSpeaker: config.sarvamTtsSpeaker
      },
      samvaad: {
        expectedAppId: config.samvaadExpectedAppId || '',
        agentName: telephony.agentName,
        expectedDeploymentId: config.samvaadExpectedDeploymentId || '',
        deploymentName: telephony.deploymentName,
        agentPhoneNumber: telephony.agentPhoneNumber || config.activeCallingNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
        activeCallingNumber: telephony.activeCallingNumber || config.activeCallingNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
        activeCallingNumberActivatedAt: telephony.activeCallingNumberActivatedAt || config.activeCallingNumberActivatedAt || '',
        strictCallingNumberIsolation: Boolean(config.strictCallingNumberIsolation),
        orgId: config.sarvamOrgId || '',
        workspaceId: config.sarvamWorkspaceId || '',
        samvaadApiKeyVar: telephony.apiKeyVar,
        samvaadApiKeyConfigured: telephony.apiKeyConfigured,
        sarvamVoiceAuth: telephony.sarvamVoiceAuth,
        appVersion: telephony.appVersion,
        connectionId: telephony.connectionId,
        deploymentStatus: telephony.deploymentStatus,
        voiceAgentsVerified: telephony.verified,
        outboundReady: Boolean(telephony.outboundReady && publicWebhook?.ok !== false && crmRuntime?.configured),
        inboundActive: telephony.inboundActive,
        lastHttpStatus: telephony.lastHttpStatus,
        lastError: telephony.lastError,
        webhookSecretConfigured: Boolean(config.samvaadWebhookSecret),
        crmLookupTokenConfigured: Boolean(config.crmLookupToken),
        sarvamWebhookId: settings?.sarvamVoiceStatus?.sarvamWebhookId || '',
        hasWebhookSigningSecret: Boolean(settings?.sarvamVoiceStatus?.sarvamWebhookSigningSecret || config.sarvamWebhookSigningSecret),
        deploymentWebhookAttached: Boolean(settings?.sarvamVoiceStatus?.deploymentWebhookConfig?.webhook_id),
        publicWebhookBaseUrl: config.publicWebhookBaseUrl || '',
        publicWebhookReachable: Boolean(publicWebhook?.ok),
        analyticsConfigured: Boolean((config.samvaadApiKey || config.sarvamAnalyticsApiKey) && config.sarvamOrgId && config.sarvamWorkspaceId),
        orgIdConfigured: Boolean(config.sarvamOrgId),
        workspaceIdConfigured: Boolean(config.sarvamWorkspaceId),
        storedRecordingsCount: recordings.filter((r) => r.status === 'stored').length,
        retryPendingEventsCount: events.filter((e) => e.status === 'retry_pending').length
      },
      n8n: {
        productionUrlConfigured: callEndedAssessment.usable,
        rawUrlConfigured: Boolean(config.n8nWebhookUrl),
        testUrlConfigured: Boolean(config.n8nWebhookTestUrl),
        followupWebhookConfigured: followupAssessment.usable,
        siteVisitWebhookConfigured: siteVisitAssessment.usable,
        campaignWebhookConfigured: campaignAssessment.usable,
        webhookSecretConfigured: Boolean(config.n8nWebhookSecret),
        apiHostUrl: normalizedApiHost,
        apiUrlConfigured: Boolean(normalizedApiHost),
        apiKeyConfigured: Boolean(config.n8nApiKey),
        apiConfigured: Boolean(normalizedApiHost && config.n8nApiKey),
        endpointType: classifyWebhookEndpoint(config.n8nWebhookUrl || config.n8nFollowupWebhookUrl),
        setupRequired: !callEndedAssessment.usable || !followupAssessment.usable || !siteVisitAssessment.usable || !campaignAssessment.usable,
        workflows: {
          saveCallDetails: callEndedAssessment,
          qualifyInterestedLeads: followupAssessment,
          notifyTeamOnSiteVisit: siteVisitAssessment,
          scheduleCustomerFollowups: scheduleFollowupAssessment,
          trackCampaignResults: campaignAssessment
        },
        callEndedWebhook: callEndedAssessment,
        verified: n8nVerified,
        verifiedAt: settings.n8nStatus?.checkedAt || callEndedAssessment.lastTestedAt || '',
        lastError: settings.n8nStatus?.lastError || callEndedAssessment.reason || ''
      },
      database: db,
      queue,
      telephony,
      mcpAuth,
      publicWebhook,
      publishedScript: publishedScriptCtx?.ok
        ? {
            available: true,
            versionId: publishedScriptCtx.crm_script_version_id,
            versionNumber: publishedScriptCtx.crm_script_version_number,
            revision: publishedScriptCtx.crm_script_revision,
            checksum: publishedScriptCtx.crm_script_content_checksum
          }
        : { available: false, error: publishedScriptCtx?.error || 'No published CRM script.' },
      crmRuntime,
      dataSyncHealth,
      sarvamChecks: mergedChecks,
      connectionHealth: effectiveConnectionHealth,
      lastSuccessfulVerificationAt: settings?.sarvamVoiceStatus?.lastSuccessfulVerificationAt || telephony.verifiedAt || '',
      capabilities: buildCapabilityMatrix({ config, settings, db, telephony, mcpAuth }),
      statusSummary: {
        sarvamModelApi: modelVerified ? 'Connected' : 'Not Connected',
        sarvamVoiceAgentsApi: telephony.verified ? 'Connected' : 'Not Connected',
        sarvamPublishing: mcpAuth.workspaceMismatch
          ? 'Wrong Workspace'
          : mcpAuth.workspaceVerified
            ? 'Connected'
            : (mcpAuth.expired ? 'Session Expired' : mcpAuth.connected ? 'Verify Workspace' : 'Not Connected'),
        sarvamNumber: telephony.agentPhoneNumber || config.activeCallingNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
        activeCallingNumber: telephony.activeCallingNumber || config.activeCallingNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
        activeCallingNumberActivatedAt: telephony.activeCallingNumberActivatedAt || config.activeCallingNumberActivatedAt || '',
        strictCallingNumberIsolation: Boolean(config.strictCallingNumberIsolation),
        inboundDeployment: telephony.inboundActive ? 'Active' : 'Inactive',
        publicWebhook: publicWebhook?.isTunnelDisconnected
          ? 'Tunnel Disconnected'
          : publicWebhook?.ok
            ? 'Reachable'
            : 'Setup Required',
        outboundCalling: !telephony.outboundReady
          ? 'Not Ready'
          : publicWebhook?.isTunnelDisconnected
            ? 'HTTPS Tunnel Disconnected'
            : !crmRuntime?.configured
              ? 'CRM Runtime Verification Required'
              : publicWebhook && !publicWebhook.ok
                ? 'Public HTTPS Webhook Required'
                : crmRuntime.behaviorVerified
                  ? 'Ready (CRM Runtime Verified)'
                  : 'Ready (CRM Runtime Configured)',
        crmScriptRuntime: crmRuntime?.status || 'setup_required',
        mongodb: db.mode === 'mongodb' ? 'Connected' : 'Not Connected',
        n8n: n8nVerified ? 'Connected' : 'Not Connected',
        dataSync: dataSyncHealth.statusLabel
      }
    });
  });

  router.post('/integrations/sync-missing-records', auth, managerOrAdmin, async (req, res) => {
    try {
      const providerReconciliation = await reconcileSarvamProviderData({
        config,
        store,
        includeRecordings: Boolean(req.body?.include_recordings),
        includeDebug: Boolean(req.body?.include_debug),
        triggerN8n: Boolean(req.body?.trigger_n8n)
      });
      const finalStoreSync = store.reconcileAndSyncStores
        ? await store.reconcileAndSyncStores()
        : null;

      const [settings, events, calls, leads, customers, summaries] = await Promise.all([
        store.getSettings(),
        store.listCallEvents(),
        store.listCalls(),
        store.listLeads(),
        store.listCustomers(),
        store.listCallSummaries()
      ]);
      const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
      const dataSyncHealth = await buildDataSyncHealth({
        settings,
        db,
        events,
        calls,
        leads,
        customers,
        summaries
      });

      const totalUpdated =
        (providerReconciliation.importedInteractions || 0) +
        (providerReconciliation.updatedAttempts || 0) +
        (providerReconciliation.backfilledSummaries || 0);
      const summaryDetail = `Scanned ${providerReconciliation.providerInteractionsScanned || 0} interactions & ${providerReconciliation.providerAttemptsScanned || 0} attempts (${providerReconciliation.importedInteractions || 0} interactions synced, ${providerReconciliation.updatedAttempts || 0} attempts reconciled, ${providerReconciliation.backfilledSummaries || 0} summaries backfilled). Total CRM calls: ${dataSyncHealth.totalCallsCount}.`;

      await store.logActivity({
        type: 'provider_reconciliation',
        title: 'Synchronized Sarvam provider calls & CRM database',
        detail: summaryDetail,
        entityId: dataSyncHealth.latestCrmCallId || 'crm-sync'
      });

      return res.json({
        ok: true,
        message: totalUpdated > 0
          ? `Synchronized ${totalUpdated} missing/updated record(s). ${summaryDetail}`
          : `All ${dataSyncHealth.totalCallsCount} CRM calls and ${dataSyncHealth.totalLeadsCount} leads are up to date with Sarvam and MongoDB.`,
        reconciliation: providerReconciliation,
        storeReconciliation: finalStoreSync,
        dataSyncHealth
      });
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        ok: false,
        error: err?.message || 'Unable to synchronize missing records from Sarvam and database stores.'
      });
    }
  });

  router.post('/integrations/test-sarvam', auth, adminOnly, async (_req, res) => {
    const result = await testSarvamConnectivity(config);
    await store.updateSettings({
      sarvamModelStatus: {
        verified: Boolean(result.ok),
        checkedAt: new Date().toISOString(),
        lastError: result.ok ? '' : (result.error || 'Sarvam Model API connectivity failed.')
      }
    });
    res.status(result.ok ? 200 : result.configured ? 502 : 503).json(result);
  });

  router.post('/integrations/test-n8n', auth, managerOrAdmin, async (req, res) => {
    const requestedKey = String(req.body?.workflowKey || 'saveCallDetails').trim();
    const key = WORKFLOW_CATALOG[requestedKey] ? requestedKey : 'saveCallDetails';
    const target = req.body?.target === 'test' ? 'test' : 'production';
    const result = await verifySingleN8nWorkflow({ key, config, store, target });
    if (!result.dispatched) {
      return res.status(503).json(result);
    }
    return res.status(result.ok ? 200 : 502).json({
      ...result,
      message: result.ok
        ? (result.responseSummary || 'n8n workflow verified with synthetic payload.')
        : result.error
    });
  });

  router.post('/n8n/verify-all', auth, managerOrAdmin, async (_req, res) => {
    const summary = await verifyAllN8nWorkflows({ config, store });
    return res.json(summary);
  });

  router.get('/n8n/workflows', auth, managerOrAdmin, async (_req, res) => {
    const [wfRes, execRes, settings] = await Promise.all([
      listN8nWorkflows({ config }),
      listN8nExecutions({ config, limit: 15 }),
      store.getSettings()
    ]);
    const hostBase = normalizeN8nApiBaseUrl(config.n8nApiUrl);
    const localTemplates = loadLocalWorkflowTemplates(hostBase).map((t) => ({
      file: t.file,
      name: t.name,
      nodeCount: t.nodeCount,
      webhookPath: t.webhookPath,
      productionUrl: t.productionUrl,
      testUrl: t.testUrl,
      matchedCrmKeys: t.matchedCrmKeys
    }));
    const wfChecks = settings.n8nStatus?.workflows || {};
    return res.json({
      ok: Boolean(wfRes.ok),
      apiConfigured: Boolean(wfRes.apiConfigured),
      apiHostUrl: hostBase,
      apiUrlConfigured: Boolean(hostBase),
      apiKeyConfigured: Boolean(config.n8nApiKey),
      code: wfRes.code || '',
      error: wfRes.error || '',
      workflows: wfRes.workflows || [],
      executions: execRes.executions || [],
      localTemplates,
      configuredWebhooks: {
        saveCallDetails: assessWebhookTarget(config.n8nWebhookUrl, config.isProd, 'N8N_WEBHOOK_URL', wfChecks.saveCallDetails),
        qualifyInterestedLeads: assessWebhookTarget(config.n8nFollowupWebhookUrl, config.isProd, 'N8N_FOLLOWUP_WEBHOOK_URL', wfChecks.qualifyInterestedLeads),
        notifyTeamOnSiteVisit: assessWebhookTarget(config.n8nSiteVisitWebhookUrl, config.isProd, 'N8N_SITE_VISIT_WEBHOOK_URL', wfChecks.notifyTeamOnSiteVisit),
        scheduleCustomerFollowups: assessWebhookTarget(config.n8nFollowupWebhookUrl, config.isProd, 'N8N_FOLLOWUP_WEBHOOK_URL', wfChecks.scheduleCustomerFollowups || wfChecks.qualifyInterestedLeads),
        trackCampaignResults: assessWebhookTarget(config.n8nCampaignWebhookUrl, config.isProd, 'N8N_CAMPAIGN_WEBHOOK_URL', wfChecks.trackCampaignResults)
      }
    });
  });

  router.get('/n8n/workflow-templates/:key', auth, managerOrAdmin, async (req, res) => {
    const spec = WORKFLOW_CATALOG[req.params.key];
    if (!spec) {
      return res.status(404).json({ error: 'Unknown workflow template key.' });
    }
    const templates = loadLocalWorkflowTemplates(config.n8nApiUrl);
    const matched = templates.find((t) => t.file === spec.templateFile);
    if (!matched) {
      return res.status(404).json({ error: 'Workflow template file not found.' });
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="${matched.file}"`);
    return res.send(JSON.stringify(matched.definition, null, 2));
  });

  router.post('/n8n/config', auth, adminOnly, validateZod(n8nServerConfigSchema), async (req, res) => {
    const body = req.validated;
    const envUpdates = {};

    if (body.n8nApiUrl !== undefined) {
      const normalized = normalizeN8nApiBaseUrl(body.n8nApiUrl);
      config.n8nApiUrl = normalized;
      envUpdates.N8N_API_URL = normalized;
    }
    if (body.n8nApiKey !== undefined && String(body.n8nApiKey).trim()) {
      config.n8nApiKey = String(body.n8nApiKey).trim();
      envUpdates.N8N_API_KEY = config.n8nApiKey;
    }
    if (body.n8nWebhookUrl !== undefined) {
      config.n8nWebhookUrl = String(body.n8nWebhookUrl).trim();
      envUpdates.N8N_WEBHOOK_URL = config.n8nWebhookUrl;
    }
    if (body.n8nWebhookTestUrl !== undefined) {
      config.n8nWebhookTestUrl = String(body.n8nWebhookTestUrl).trim();
      envUpdates.N8N_WEBHOOK_TEST_URL = config.n8nWebhookTestUrl;
    }
    if (body.n8nFollowupWebhookUrl !== undefined) {
      config.n8nFollowupWebhookUrl = String(body.n8nFollowupWebhookUrl).trim();
      envUpdates.N8N_FOLLOWUP_WEBHOOK_URL = config.n8nFollowupWebhookUrl;
    }
    if (body.n8nSiteVisitWebhookUrl !== undefined) {
      config.n8nSiteVisitWebhookUrl = String(body.n8nSiteVisitWebhookUrl).trim();
      envUpdates.N8N_SITE_VISIT_WEBHOOK_URL = config.n8nSiteVisitWebhookUrl;
    }
    if (body.n8nCampaignWebhookUrl !== undefined) {
      config.n8nCampaignWebhookUrl = String(body.n8nCampaignWebhookUrl).trim();
      envUpdates.N8N_CAMPAIGN_WEBHOOK_URL = config.n8nCampaignWebhookUrl;
    }

    if (Object.keys(envUpdates).length > 0 && !config.isTest) {
      persistEnvUpdatesToServerEnv(envUpdates);
    }

    const wfRes = await listN8nWorkflows({ config });
    return res.json({
      ok: true,
      apiHostUrl: normalizeN8nApiBaseUrl(config.n8nApiUrl),
      apiUrlConfigured: Boolean(normalizeN8nApiBaseUrl(config.n8nApiUrl)),
      apiKeyConfigured: Boolean(config.n8nApiKey),
      apiConnected: Boolean(wfRes.ok),
      apiError: wfRes.ok ? '' : (wfRes.error || ''),
      workflows: wfRes.workflows || [],
      message: wfRes.ok
        ? `Connected to n8n REST API (${wfRes.workflows.length} workflow(s) discovered).`
        : 'Saved n8n configuration on server.'
    });
  });

  router.post('/n8n/sync-workflows', auth, adminOnly, async (req, res) => {
    const activate = req.body?.activate === true;
    const syncRes = await provisionMissingN8nWorkflows({ config, activate });
    if (!syncRes.ok && !syncRes.apiConfigured) {
      return res.status(400).json(syncRes);
    }
    const verifyRes = await verifyAllN8nWorkflows({ config, store });
    return res.status(syncRes.ok ? 200 : 502).json({
      ...syncRes,
      verification: verifyRes
    });
  });

  router.post('/n8n/workflows/:workflowId/toggle', auth, adminOnly, async (req, res) => {
    const active = Boolean(req.body?.active);
    const result = await toggleN8nWorkflowState({
      config,
      workflowId: req.params.workflowId,
      active
    });
    if (!result.ok) {
      return res.status(result.apiConfigured ? 502 : 400).json(result);
    }
    return res.json(result);
  });

  router.post('/integrations/check-mongodb', auth, adminOnly, async (_req, res) => {
    const current = store.getMode();
    if (!config.mongodbUri) {
      return res.status(400).json({
        ok: false,
        mode: current.mode,
        verified: false,
        pingOk: false,
        errorCategory: 'missing_uri',
        error: 'MONGODB_URI is not configured in server/.env.',
        actionHint: 'Add a valid MONGODB_URI in server/.env to enable MongoDB cloud storage.'
      });
    }

    const buildMongoUnreachablePayload = async (state, fallbackMessage) => {
      const networkDiag = await diagnoseMongoConnectivity({
        uri: config.mongodbUri,
        checkPublicIp: !config.isProd
      }).catch(() => null);
      const baseHint = state.actionHint || '';
      const enrichedHint =
        networkDiag?.outboundIpv4 && state.networkOrWhitelistLikely && !baseHint.includes(networkDiag.outboundIpv4)
          ? `${baseHint}${baseHint ? ' ' : ''}Current backend outbound IPv4: ${networkDiag.outboundIpv4}.`
          : baseHint;
      return {
        ok: false,
        mode: state.mode,
        verified: false,
        pingOk: false,
        writeReadVerified: false,
        errorCategory: state.errorCategory,
        error: state.summary || state.mongoError || fallbackMessage,
        actionHint: enrichedHint,
        networkOrWhitelistLikely: Boolean(state.networkOrWhitelistLikely),
        detail: state.detail || '',
        targetHost: state.targetHost || '',
        databaseName: state.databaseName || '',
        diagnostics: networkDiag,
        code: 'MONGODB_UNREACHABLE'
      };
    };

    if (current.mode === 'mongodb' && store.verifyHealth) {
      const checked = await store.verifyHealth({ forcePing: true });
      if (checked.mode === 'mongodb' && checked.verified) {
        return res.json({
          ok: true,
          mode: 'mongodb',
          verified: true,
          pingOk: true,
          writeReadVerified: Boolean(checked.writeReadVerified),
          pingLatencyMs: checked.lastPingLatencyMs,
          databaseName: checked.databaseName,
          targetHost: checked.targetHost,
          migration: checked.migration,
          message: 'Database: MongoDB Connected (verified via live ping and read/write probe).'
        });
      }
      return res.status(503).json(await buildMongoUnreachablePayload(checked, 'MongoDB ping failed.'));
    }

    if (store.reconnectMongo) {
      const result = await store.reconnectMongo({ force: true });
      if (result.ok && result.mode === 'mongodb') {
        return res.json({
          ok: true,
          mode: 'mongodb',
          verified: true,
          pingOk: true,
          writeReadVerified: Boolean(result.writeReadVerified),
          pingLatencyMs: result.lastPingLatencyMs,
          databaseName: result.databaseName,
          targetHost: result.targetHost,
          migrated: Boolean(result.migration?.migrationNeeded),
          migration: result.migration,
          switchedLiveStore: true,
          message: result.migration?.migrationNeeded
            ? `Database: MongoDB Connected. Backed up local records and synced ${result.migration.totalChanged ?? result.migration.totalInserted} records safely.`
            : 'Database: MongoDB Connected and verified via live ping and read/write probe.'
        });
      }
      return res.status(503).json(await buildMongoUnreachablePayload(result, 'Unable to connect to MongoDB.'));
    }

    try {
      const migrated = await migrateLocalJsonToMongo({
        mongodbUri: config.mongodbUri,
        includeSample: false,
        dryRun: false
      });
      return res.json({
        ok: true,
        mode: current.mode,
        migrated: true,
        report: migrated.report,
        backup: migrated.backup,
        message: 'MongoDB Atlas is reachable and local CRM/script records synced cleanly.'
      });
    } catch (err) {
      return res.status(503).json({
        ok: false,
        mode: current.mode,
        error: err?.message || 'Unable to connect to MongoDB.',
        code: 'MONGODB_UNREACHABLE'
      });
    }
  });

  async function recordWorkflowDispatchState(keys, url, result, summaryFallback = '') {
    const settings = await store.getSettings();
    const prevWorkflows = { ...(settings.n8nStatus?.workflows || {}) };
    const checkedAt = new Date().toISOString();
    for (const k of keys) {
      prevWorkflows[k] = {
        verified: Boolean(result.ok),
        executionState: result.executionState || (result.ok ? 'workflow_completed' : 'failed'),
        httpStatus: result.httpStatus ?? null,
        checkedAt,
        webhookUrl: url || '',
        lastError: result.ok ? '' : (result.error || 'n8n workflow dispatch failed.'),
        responseSummary: result.ok ? summaryFallback : ''
      };
    }
    await store.updateSettings({
      n8nStatus: {
        ...(settings.n8nStatus || {}),
        workflows: prevWorkflows
      }
    });
  }

  // Trigger Workflows B, C, D (gated by persisted Automation Preferences)
  router.post('/n8n/events/followup', auth, validateZod(n8nEventTriggerSchema), async (req, res) => {
    const settings = await store.getSettings();
    if (settings.automationPreferences?.qualifyInterestedLeads === false && !req.validated.test_mode) {
      return res.json({ ok: false, skipped: true, status: 'paused', error: 'Lead follow-up automation is currently paused in Settings.' });
    }
    const result = await dispatchN8nWebhook({
      config,
      url: config.n8nFollowupWebhookUrl,
      eventType: 'lead.followup',
      payload: req.validated || {}
    });
    await recordWorkflowDispatchState(
      ['qualifyInterestedLeads', 'scheduleCustomerFollowups'],
      config.n8nFollowupWebhookUrl,
      result,
      `Lead qualification & follow-up verified (${result.data?.classification || 'WARM'} -> ${result.data?.queueAction || 'queued'})`
    );
    res.status(result.ok ? 200 : result.dispatched ? 502 : 503).json(result);
  });

  router.post('/n8n/events/site-visit', auth, validateZod(n8nEventTriggerSchema), async (req, res) => {
    const settings = await store.getSettings();
    if (settings.automationPreferences?.notifyTeamOnSiteVisit === false && !req.validated.test_mode) {
      return res.json({ ok: false, skipped: true, status: 'paused', error: 'Site visit team notification automation is currently paused in Settings.' });
    }
    const result = await dispatchN8nWebhook({
      config,
      url: config.n8nSiteVisitWebhookUrl,
      eventType: 'appointment.site_visit_requested',
      payload: { ...(req.validated || {}), site_visit_confirmed: false }
    });
    await recordWorkflowDispatchState(
      ['notifyTeamOnSiteVisit'],
      config.n8nSiteVisitWebhookUrl,
      result,
      `Site visit coordinator alert verified (site_visit_confirmed: false)`
    );
    res.status(result.ok ? 200 : result.dispatched ? 502 : 503).json(result);
  });

  router.post('/n8n/events/campaign', auth, validateZod(n8nEventTriggerSchema), async (req, res) => {
    const settings = await store.getSettings();
    if (settings.automationPreferences?.trackCampaignResults === false && !req.validated.test_mode) {
      return res.json({ ok: false, skipped: true, status: 'paused', error: 'Campaign result tracking automation is currently paused in Settings.' });
    }
    const result = await dispatchN8nWebhook({
      config,
      url: config.n8nCampaignWebhookUrl,
      eventType: 'campaign.outcome',
      payload: req.validated || {}
    });
    await recordWorkflowDispatchState(
      ['trackCampaignResults'],
      config.n8nCampaignWebhookUrl,
      result,
      `Campaign outcome telemetry verified (${result.data?.outcome || 'logged'})`
    );
    res.status(result.ok ? 200 : result.dispatched ? 502 : 503).json(result);
  });

  // Authenticated inbound callback from n8n workflows
  router.post('/webhooks/n8n/callback', async (req, res) => {
    const sig = req.headers['x-m2w-signature'];
    const ts = req.headers['x-m2w-timestamp'];
    const rawBody = req.rawBody ?? JSON.stringify(req.body || {});
    if (config.n8nWebhookSecret && !verifyWebhookSignature(rawBody, sig, config.n8nWebhookSecret)) {
      return res.status(401).json({ error: 'Invalid n8n webhook signature.' });
    }
    if (ts && !verifyWebhookTimestamp(ts)) {
      return res.status(401).json({ error: 'Expired or invalid n8n webhook timestamp.' });
    }
    const parsed = n8nCallbackPayloadSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'call_id is required in n8n callback payload.', issues: parsed.error.issues });
    }
    const payload = parsed.data;
    const result = await applyCallAnalysisToCrm({
      store,
      analysis: {
        ...payload,
        site_visit_confirmed: false,
        whatsapp_consent: payload.interest_level === 'DO_NOT_CALL' ? false : Boolean(payload.whatsapp_consent)
      },
      callMeta: {
        callId: String(payload.call_id),
        transcript: typeof payload.transcript === 'string' ? payload.transcript : '',
        n8nDispatched: true,
        n8nExecutionStatus: 'callback_verified',
        analysisSource: 'n8n_sarvam',
        allowPrecomputedWithoutTranscript: true,
        isSample: false
      }
    });
    return res.json({
      ok: true,
      duplicate: result.duplicate,
      callId: result.call.callId,
      leadId: result.leadId || null,
      callSummaryId: result.callSummary?.summaryId || null
    });
  });

  return router;
}

