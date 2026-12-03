import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { normalizePhoneNumber } from '../utils/phone.js';
import { normalizeUtcIsoTimestamp } from '../utils/dateResolution.js';
import {
  DEFAULT_ACTIVE_CALLING_NUMBER,
  DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT
} from '../utils/callingNumberIsolation.js';

dotenv.config({ path: fileURLToPath(new URL('../../.env', import.meta.url)) });

const trim = (value) => (typeof value === 'string' ? value.trim() : '');

export function normalizeOriginUrl(value = '') {
  return trim(value).replace(/\/+$/, '');
}

export function parseAllowedOrigins(rawOrigin = '', isProd = false) {
  const parsed = String(rawOrigin || '')
    .split(',')
    .map((entry) => normalizeOriginUrl(entry))
    .filter(Boolean);
  if (parsed.length === 0 && !isProd) {
    return ['http://localhost:5173'];
  }
  return [...new Set(parsed)];
}

export function isLoopbackUrl(value = '') {
  const clean = trim(value);
  if (!clean) return false;
  try {
    const parsed = new URL(clean);
    return ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) || parsed.hostname.endsWith('.local');
  } catch {
    return false;
  }
}

const runtimeDevJwtSecret = crypto.randomBytes(32).toString('hex');

export function loadConfig() {
  const nodeEnv = trim(process.env.NODE_ENV) || 'development';
  const isProd = nodeEnv === 'production';
  const jwtSecret = trim(process.env.JWT_SECRET);
  const clientOriginRaw = [process.env.CLIENT_ORIGIN, process.env.FRONTEND_URL, process.env.CLIENT_URL, process.env.CORS_ORIGIN]
    .map(trim).filter(Boolean).join(',') || (isProd ? '' : 'http://localhost:5173');
  const clientOrigins = parseAllowedOrigins(clientOriginRaw, isProd);
  const atlasMongoUri = trim(process.env.MONGODB_ATLAS_URI);
  const configuredMongoUri = trim(process.env.MONGODB_URI);
  const mongodbUriCandidate = isProd
    ? (atlasMongoUri || configuredMongoUri)
    : (configuredMongoUri || atlasMongoUri);
  const mongodbUriMisconfigured = Boolean(isProd && isLoopbackUrl(mongodbUriCandidate));
  const mongodbUri = mongodbUriMisconfigured ? '' : mongodbUriCandidate;

  const configuredActiveCallingNumber = normalizePhoneNumber(
    trim(process.env.ACTIVE_CALLING_NUMBER) ||
    trim(process.env.SAMVAAD_PHONE_NUMBER) ||
    trim(process.env.SARVAM_AGENT_PHONE_NUMBER) ||
    DEFAULT_ACTIVE_CALLING_NUMBER
  ) || DEFAULT_ACTIVE_CALLING_NUMBER;
  const strictCallingNumberIsolation = trim(process.env.STRICT_CALLING_NUMBER_ISOLATION) !== 'false';
  const activeCallingNumberActivatedAt = normalizeUtcIsoTimestamp(
    trim(process.env.ACTIVE_CALLING_NUMBER_ACTIVATED_AT) || DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT,
    DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT
  );
  const skipSampleSeed = strictCallingNumberIsolation || trim(process.env.SKIP_SAMPLE_SEED) === 'true' || isProd;

  const config = {
    nodeEnv,
    isProd,
    host: trim(process.env.HOST) || (isProd ? '0.0.0.0' : '127.0.0.1'),
    port: Number(process.env.PORT || 4000),
    clientOrigin: clientOriginRaw,
    clientOrigins,
    sarvamApiKey: trim(process.env.SARVAM_API_KEY),
    sarvamChatModel: trim(process.env.SARVAM_CHAT_MODEL) || trim(process.env.SARVAM_MODEL) || 'sarvam-105b-conversations',
    sarvamAnalysisModel: trim(process.env.SARVAM_ANALYSIS_MODEL) || 'sarvam-105b-conversations',
    sarvamSttModel: trim(process.env.SARVAM_STT_MODEL) || 'saaras:v3-realtime',
    sarvamTtsModel: trim(process.env.SARVAM_TTS_MODEL) || 'bulbul:v3',
    sarvamTtsSpeaker: trim(process.env.SARVAM_TTS_SPEAKER) || 'priya',
    mongodbUri,
    mongodbUriMisconfigured,
    mongodbUriSource: mongodbUri
      ? (mongodbUri === atlasMongoUri ? 'MONGODB_ATLAS_URI' : 'MONGODB_URI')
      : '',
    redisUrl: trim(process.env.REDIS_URL),
    jwtSecret: jwtSecret || (isProd ? '' : runtimeDevJwtSecret),
    jwtSecretFromEnv: Boolean(jwtSecret),
    allowDevAuth: !isProd && trim(process.env.ALLOW_DEV_AUTH) !== 'false',
    n8nWebhookUrl: trim(process.env.N8N_WEBHOOK_URL),
    n8nWebhookTestUrl: trim(process.env.N8N_WEBHOOK_TEST_URL),
    n8nFollowupWebhookUrl: trim(process.env.N8N_FOLLOWUP_WEBHOOK_URL),
    n8nSiteVisitWebhookUrl: trim(process.env.N8N_SITE_VISIT_WEBHOOK_URL),
    n8nCampaignWebhookUrl: trim(process.env.N8N_CAMPAIGN_WEBHOOK_URL),
    n8nWebhookSecret: trim(process.env.N8N_WEBHOOK_SECRET),
    n8nApiUrl: trim(process.env.N8N_API_URL),
    n8nApiKey: trim(process.env.N8N_API_KEY),
    telephonyProvider: 'sarvam_samvaad',
    activeCallingNumber: configuredActiveCallingNumber,
    activeCallingNumberActivatedAt,
    strictCallingNumberIsolation,
    samvaadPhoneNumber: configuredActiveCallingNumber,
    telephonyCallerId: configuredActiveCallingNumber,
    sarvamAgentPhoneNumber: configuredActiveCallingNumber,
    dataRetentionDays: Math.max(1, Number(process.env.DATA_RETENTION_DAYS || 90)),
    recordingConsentRequired: trim(process.env.RECORDING_CONSENT_REQUIRED) !== 'false',
    initialAdminName: trim(process.env.INITIAL_ADMIN_NAME) || 'M2W Realty Admin',
    initialAdminEmail: trim(process.env.INITIAL_ADMIN_EMAIL),
    initialAdminPassword: trim(process.env.INITIAL_ADMIN_PASSWORD),
    adminSetupToken: trim(process.env.ADMIN_SETUP_TOKEN),
    disablePublicSetup: trim(process.env.DISABLE_PUBLIC_SETUP) === 'true',
    adminPasswordResetToken: trim(process.env.ADMIN_PASSWORD_RESET_TOKEN),
    adminPasswordResetExpiresAt: trim(process.env.ADMIN_PASSWORD_RESET_EXPIRES_AT),
    samvaadExpectedAppId: trim(process.env.SARVAM_SAMVAAD_APP_ID) || trim(process.env.SAMVAAD_APP_ID),
    samvaadExpectedDeploymentId: trim(process.env.SARVAM_SAMVAAD_DEPLOYMENT_ID) || trim(process.env.SAMVAAD_DEPLOYMENT_ID),
    sarvamAppVersion: (() => {
      const v = trim(process.env.SARVAM_SAMVAAD_APP_VERSION) || trim(process.env.SAMVAAD_APP_VERSION);
      return v ? Number(v) : null;
    })(),
    sarvamAgentName: trim(process.env.SARVAM_AGENT_NAME) || 'Riya - M2W Realty',
    sarvamDeploymentName: trim(process.env.SARVAM_DEPLOYMENT_NAME) || 'M2W-Bambora-Inbound',
    sarvamConnectionId: trim(process.env.SARVAM_CONNECTION_ID) || trim(process.env.SAMVAAD_CONNECTION_ID),
    samvaadAutoSyncEnabled: trim(process.env.SAMVAAD_AUTO_SYNC_ENABLED) !== 'false',
    samvaadSyncIntervalSeconds: Math.max(30, Number(process.env.SAMVAAD_SYNC_INTERVAL_SECONDS || 60)),
    samvaadWebhookSecret: trim(process.env.SAMVAAD_WEBHOOK_SECRET),
    crmLookupToken: trim(process.env.CRM_LOOKUP_TOKEN),
    sarvamOrgId: trim(process.env.SARVAM_ORG_ID),
    sarvamWorkspaceId: trim(process.env.SARVAM_WORKSPACE_ID),
    samvaadApiKey: trim(process.env.SAMVAAD_API_KEY),
    sarvamAnalyticsApiKey: trim(process.env.SAMVAAD_API_KEY) || trim(process.env.SARVAM_ANALYTICS_API_KEY),
    sarvamMcpUrl: trim(process.env.SARVAM_MCP_URL) || 'https://mcp.sarvam.ai/voice-agents',
    sarvamMcpAccessToken: trim(process.env.SARVAM_MCP_ACCESS_TOKEN),
    sarvamOAuthCallbackBaseUrl: trim(process.env.SARVAM_OAUTH_CALLBACK_BASE_URL).replace(/\/+$/, ''),
    samvaadApiKeyVar: 'SAMVAAD_API_KEY',
    sarvamVoiceApiKeyFromEnv: Boolean(trim(process.env.SAMVAAD_API_KEY)),
    publicWebhookBaseUrl: trim(process.env.PUBLIC_WEBHOOK_BASE_URL).replace(/\/+$/, ''),
    callingHoursStart: trim(process.env.CALLING_HOURS_START) || '00:00',
    callingHoursEnd: trim(process.env.CALLING_HOURS_END) || '23:59',
    callingHoursTimezone: trim(process.env.CALLING_HOURS_TIMEZONE) || 'Asia/Kolkata',
    samvaadReplayWindowSeconds: Math.max(30, Number(process.env.SAMVAAD_REPLAY_WINDOW_SECONDS || 300)),
    recordingsDir: trim(process.env.RECORDINGS_DIR) || fileURLToPath(new URL('../../data/recordings', import.meta.url)),
    skipSampleSeed
  };

  const configuredPhones = [
    trim(process.env.SAMVAAD_PHONE_NUMBER),
    trim(process.env.SARVAM_AGENT_PHONE_NUMBER)
  ].filter(Boolean);
  const mismatchedPhone = configuredPhones.find(
    (phone) => normalizePhoneNumber(phone) !== config.activeCallingNumber
  );
  if (mismatchedPhone) {
    config.sarvamConfiguredPhoneMismatch = mismatchedPhone;
  }

  return config;
}

export function validateEnvironment(config) {
  const warnings = [];
  const errors = [];

  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    errors.push('PORT must be a valid TCP port (1-65535).');
  }
  if (!config.sarvamApiKey) {
    warnings.push('SARVAM_API_KEY is not set in server/.env. Live Sarvam Chat, STT, and TTS calls will fail cleanly until configured.');
  }
  if (!config.jwtSecret) {
    errors.push('JWT_SECRET is required in production mode.');
  } else if (!config.jwtSecretFromEnv) {
    warnings.push('JWT_SECRET is not set in server/.env; using ephemeral per-boot dev secret.');
  }
  if (!config.mongodbUri) {
    warnings.push(
      config.isProd
        ? 'MONGODB_ATLAS_URI (or MONGODB_URI) is not set in production mode; CRM writes will remain disabled until a cloud database is configured.'
        : 'MONGODB_URI is not set; using local JSON store fallback (server/data/m2w-local-db.json) for development.'
    );
  }
  if (config.mongodbUriMisconfigured) {
    warnings.push('A loopback MongoDB URI was rejected in production; configure MONGODB_ATLAS_URI with the reachable cloud cluster URI.');
  }
  if (!config.redisUrl) {
    warnings.push('REDIS_URL is not set; using in-process campaign queue fallback for development.');
  }
  if (config.isProd && (!config.clientOrigins || config.clientOrigins.length === 0)) {
    warnings.push('CLIENT_ORIGIN is unset in production mode; configure your Vercel URL so browser CORS requests are permitted.');
  }
  if (config.initialAdminEmail && (!config.initialAdminPassword || config.initialAdminPassword.length < 8)) {
    warnings.push('INITIAL_ADMIN_EMAIL is set but INITIAL_ADMIN_PASSWORD is missing or shorter than 8 characters; automatic admin seeding skipped.');
  }
  if (config.isProd && config.n8nWebhookUrl && !config.n8nWebhookSecret) {
    warnings.push('N8N_WEBHOOK_SECRET is empty while N8N_WEBHOOK_URL is configured.');
  }
  const loopbackWebhooks = [
    ['N8N_WEBHOOK_URL', config.n8nWebhookUrl],
    ['N8N_FOLLOWUP_WEBHOOK_URL', config.n8nFollowupWebhookUrl],
    ['N8N_SITE_VISIT_WEBHOOK_URL', config.n8nSiteVisitWebhookUrl],
    ['N8N_CAMPAIGN_WEBHOOK_URL', config.n8nCampaignWebhookUrl]
  ].filter(([, url]) => isLoopbackUrl(url));
  if (config.isProd && loopbackWebhooks.length > 0) {
    warnings.push(
      `Loopback n8n webhook URL(s) detected in production (${loopbackWebhooks.map(([k]) => k).join(', ')}). Replace 127.0.0.1/localhost URLs with your n8n Cloud HTTPS webhook URLs.`
    );
  }
  if (!config.samvaadWebhookSecret) {
    warnings.push('SAMVAAD_WEBHOOK_SECRET is unset; POST /api/webhooks/samvaad rejects unauthenticated webhooks until configured.');
  }
  if (!config.crmLookupToken) {
    warnings.push('CRM_LOOKUP_TOKEN is unset; /api/crm/on-start rejects external Sarvam tool lookups until configured.');
  }
  if (config.sarvamConfiguredPhoneMismatch) {
    warnings.push(`Configured Sarvam phone number (${config.sarvamConfiguredPhoneMismatch}) ignored; platform is locked to the sole active Sarvam number ${config.activeCallingNumber}.`);
  }
  if (!config.sarvamOrgId || !config.sarvamWorkspaceId || !config.samvaadApiKey) {
    warnings.push('Sarvam Voice Agents Workspace credentials (SARVAM_ORG_ID, SARVAM_WORKSPACE_ID, SAMVAAD_API_KEY) are incomplete; Instant Outbound & live deployment verification stay Not Ready until verified.');
  }

  return { valid: errors.length === 0, errors, warnings };
}
