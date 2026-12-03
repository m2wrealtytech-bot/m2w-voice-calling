import http from 'node:http';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, validateZod } from './middleware/auth.js';
import { testChatSchema } from './validation/schemas.js';
import { createAuthRouter } from './routes/auth.js';
import { createAgentsRouter } from './routes/agents.js';
import { createLeadsRouter } from './routes/leads.js';
import { createCallsRouter } from './routes/calls.js';
import { createAppointmentsRouter } from './routes/appointments.js';
import { createCampaignsRouter } from './routes/campaigns.js';
import { createIntegrationsRouter } from './routes/integrations.js';
import { createSamvaadRouter } from './routes/samvaad.js';
import { createLearningRouter } from './routes/learning.js';
import { createTransfersRouter } from './routes/transfers.js';
import { attachVoiceWebSocketServer } from './services/voiceOrchestrator.js';
import { getTelephonyStatus } from './services/telephony.js';

export function createApp({ config, store, queueManager }) {
  const app = express();
  app.set('trust proxy', config.isProd ? 1 : 'loopback');

  const allowedOrigins = new Set(
    (Array.isArray(config.clientOrigins) && config.clientOrigins.length > 0
      ? config.clientOrigins
      : String(config.clientOrigin || '').split(','))
      .map((s) => String(s || '').trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
  if (!config.isProd) {
    allowedOrigins.add('http://localhost:5173');
    allowedOrigins.add('http://127.0.0.1:5173');
  }

  app.disable('x-powered-by');
  app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  }));
  app.use(cors({
    origin: (origin, callback) => {
      const normalized = origin ? String(origin).trim().replace(/\/+$/, '') : '';
      if (!normalized || allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Admin-Setup-Token',
      'X-Admin-Password-Reset-Token',
      'X-M2W-Signature',
      'X-M2W-Event',
      'X-M2W-Timestamp',
      'X-Requested-With'
    ]
  }));
  const smallJson = express.json({
    limit: '512kb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    }
  });
  const importJson = express.json({
    limit: '8mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    }
  });
  app.use((req, res, next) => {
    if (req.path.endsWith('/scripts/import')) {
      return importJson(req, res, next);
    }
    return smallJson(req, res, next);
  });

  app.get('/', (_req, res) => {
    const snap = store.getMode();
    res.json({
      ok: true,
      status: 'live',
      service: 'M2W Realty AI Calling Studio — Backend API',
      mode: config.isProd ? 'production' : 'local-development',
      uptimeSeconds: Math.round(process.uptime()),
      dbMode: snap.mode,
      dbVerified: Boolean(snap.mode === 'mongodb' && snap.verified !== false),
      frontendUrl: 'http://localhost:5173',
      endpoints: {
        health: '/api/health',
        ready: '/ready',
        integrationsStatus: '/api/integrations/status',
        n8nWorkflows: '/api/n8n/workflows'
      }
    });
  });

  app.get('/health', (_req, res) => {
    const snap = store.getMode();
    res.json({
      ok: true,
      status: 'ok',
      service: 'm2w-realty-calling-studio',
      mode: config.isProd ? 'production' : 'local-development',
      uptimeSeconds: Math.round(process.uptime()),
      dbMode: snap.mode,
      dbVerified: Boolean(snap.mode === 'mongodb' && snap.verified !== false),
      dbInitializing: typeof store.isInitialConnectSettled === 'function' ? !store.isInitialConnectSettled() : false
    });
  });

  app.get('/ready', async (_req, res) => {
    if (typeof store.waitUntilReady === 'function') {
      await Promise.race([
        store.waitUntilReady().catch(() => null),
        new Promise((resolve) => setTimeout(resolve, config.isProd ? 5500 : 3000))
      ]);
    }
    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const dbVerified = Boolean(db.mode === 'mongodb' && db.verified !== false);
    const dbPingOk = Boolean(db.mode === 'mongodb' && db.pingOk !== false);
    const ready = !config.isProd || Boolean(config.mongodbUri && dbVerified && dbPingOk);
    res.status(ready ? 200 : 503).json({
      ok: ready,
      ready,
      mode: config.isProd ? 'production' : 'local-development',
      dbMode: db.mode,
      dbVerified,
      dbPingOk,
      storageFallbackActive: Boolean(config.mongodbUri) && db.mode !== 'mongodb',
      dbErrorCategory: db.errorCategory || (db.mode === 'mongodb' ? 'connected' : 'unavailable')
    });
  });

  app.get('/api/health', async (_req, res) => {
    const [settings, pendingEvents, failedEvents] = await Promise.all([
      store.getSettings(),
      store.listCallEvents ? store.listCallEvents({ status: 'retry_pending' }).catch(() => []) : Promise.resolve([]),
      store.listCallEvents ? store.listCallEvents({ status: 'failed' }).catch(() => []) : Promise.resolve([])
    ]);
    const db = store.verifyHealth ? await store.verifyHealth() : store.getMode();
    const queue = queueManager.getStatus();
    const telephony = getTelephonyStatus(config, settings);
    const rawDbErr = String(db.summary || db.mongoError || '').replace(/mongodb(?:\+srv)?:\/\/[^@\s]+@/gi, 'mongodb+srv://[redacted]@');
    const dbReason = db.mode === 'mongodb' && db.verified !== false
      ? ''
      : (rawDbErr || 'MongoDB connection unavailable; local JSON backup store active.').slice(0, 220);

    const lastProviderReconciliationAt =
      settings?.sarvamVoiceStatus?.lastProviderReconciliationAt ||
      settings?.sarvamVoiceStatus?.lastSyncedAt ||
      settings?.sarvamVoiceStatus?.lastAttemptsSyncedAt ||
      '';
    const analyticsConfigured = Boolean(
      (config.samvaadApiKey || config.sarvamAnalyticsApiKey) && config.sarvamOrgId && config.sarvamWorkspaceId
    );
    const reconciliationAgeMs = lastProviderReconciliationAt
      ? Math.max(0, Date.now() - new Date(lastProviderReconciliationAt).getTime())
      : Number.POSITIVE_INFINITY;
    const mongoExpectedButOffline = config.isProd
      ? !(db.mode === 'mongodb' && db.verified !== false && db.pingOk !== false)
      : Boolean(config.mongodbUri && (db.mode !== 'mongodb' || db.verified === false));
    const syncError = settings?.sarvamVoiceStatus?.lastSyncError || '';

    let dataSyncStatus = 'up_to_date';
    let dataSyncStatusLabel = 'Up to Date';
    if (mongoExpectedButOffline || failedEvents.length > 0 || Boolean(syncError)) {
      dataSyncStatus = 'needs_attention';
      dataSyncStatusLabel = 'Needs Attention';
    } else if (pendingEvents.length > 0) {
      dataSyncStatus = 'updating';
      dataSyncStatusLabel = 'Updating';
    } else if (analyticsConfigured && reconciliationAgeMs > 15 * 60_000) {
      dataSyncStatus = 'delayed';
      dataSyncStatusLabel = 'Delayed';
    }

    const dbReady = db.mode === 'mongodb' && db.verified !== false && db.pingOk !== false;
    const healthOk = !config.isProd || dbReady;
    const publicBase = String(config.publicWebhookBaseUrl || '').replace(/\/+$/, '');
    const publicHttpsConfigured = publicBase.startsWith('https://');
    const voiceStatus = settings?.sarvamVoiceStatus;
    const webhookSnapshot = voiceStatus?.publicWebhook || voiceStatus?.checks?.publicWebhook;
    const publicWebhookReady = Boolean(publicHttpsConfigured && webhookSnapshot?.ok === true && webhookSnapshot.baseUrl === publicBase);
    const crmRuntimeReady = Boolean(voiceStatus?.crmScriptRuntime?.configured);
    const webhookAuthReady = Boolean(config.samvaadWebhookSecret && config.crmLookupToken);
    res.status(healthOk ? 200 : 503).json({
      ok: healthOk,
      mode: config.isProd ? 'production' : 'local-development',
      sarvamConfigured: Boolean(config.sarvamApiKey),
      n8nConfigured: Boolean(config.n8nWebhookUrl),
      dbMode: db.mode,
      dbVerified: Boolean(db.mode === 'mongodb' && db.verified !== false),
      dbPingOk: Boolean(db.mode === 'mongodb' && db.pingOk !== false),
      dbWriteReadVerified: Boolean(db.mode === 'mongodb' && db.writeReadVerified),
      dbInitializing: typeof store.isInitialConnectSettled === 'function' ? !store.isInitialConnectSettled() : false,
      dbLatencyMs: db.lastPingLatencyMs ?? null,
      dbName: db.databaseName || '',
      dbTargetHost: db.targetHost || '',
      dbErrorCategory: db.errorCategory || (db.mode === 'mongodb' ? 'connected' : 'unavailable'),
      dbReason,
      dbActionHint: db.mode === 'mongodb' ? '' : (db.actionHint || ''),
      dbNetworkOrWhitelistLikely: Boolean(db.mode !== 'mongodb' && db.networkOrWhitelistLikely),
      dbLastPingAt: db.lastPingAt || '',
      dbLastWriteReadAt: db.lastWriteReadAt || '',
      dbLastMongoWriteAt: db.lastMongoWriteAt || db.lastWriteReadAt || '',
      dbLastLocalBackupAt: db.lastLocalBackupAt || '',
      dataSyncStatus,
      dataSyncStatusLabel,
      lastProviderReconciliationAt,
      pendingEventsCount: pendingEvents.length,
      failedEventsCount: failedEvents.length,
      queueMode: queue.mode,
      sarvamNumber: telephony.agentPhoneNumber,
      activeCallingNumber: telephony.activeCallingNumber || telephony.agentPhoneNumber,
      activeCallingNumberActivatedAt: telephony.activeCallingNumberActivatedAt || config.activeCallingNumberActivatedAt || '',
      strictCallingNumberIsolation: Boolean(config.strictCallingNumberIsolation),
      inboundActive: telephony.inboundActive,
      outboundReady: Boolean(healthOk && telephony.outboundReady && publicWebhookReady && crmRuntimeReady && webhookAuthReady),
      telephonyReady: telephony.telephonyReady,
      publicWebhookConfigured: publicHttpsConfigured,
      publicWebhookReady,
      crmRuntimeReady,
      webhookAuthReady
    });
  });

  app.use('/api', async (req, _res, next) => {
    if (req.path !== '/health' && typeof store.waitUntilReady === 'function' && !store.isInitialConnectSettled?.()) {
      await Promise.race([
        store.waitUntilReady().catch(() => null),
        new Promise((resolve) => setTimeout(resolve, config.isProd ? 5500 : 3000))
      ]);
    }
    next();
  });

  app.use('/api', (req, res, next) => {
    if (!config.isProd) return next();
    const db = store.getMode();
    const verified = db.mode === 'mongodb' && db.verified !== false && db.pingOk !== false;
    if (verified) return next();
    return res.status(503).json({
      error: 'Production CRM is read-only until MongoDB is connected and verified.',
      code: 'DATABASE_UNAVAILABLE',
      dbErrorCategory: db.errorCategory || 'unavailable',
      summary: db.summary || 'Configure and verify MongoDB Atlas before using CRM operations.',
      actionHint: db.actionHint || 'Set MONGODB_ATLAS_URI to a reachable Atlas cluster and allow this server IP in Atlas Network Access.'
    });
  });

  const agentLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: 'draft-8', legacyHeaders: false });
  const agentsModule = createAgentsRouter({ config, store });

  app.use('/api/auth', createAuthRouter({ config, store }));
  app.use('/api/agents', agentsModule.router);
  app.use('/api/knowledge', (req, res, next) => {
    req.url = `/knowledge/items${req.url === '/' ? '' : req.url}`;
    return agentsModule.router(req, res, next);
  });
  // Preserve starter /api/agent/chat endpoint with auth + Zod validation
  app.post('/api/agent/chat', requireAuth(config), agentLimiter, validateZod(testChatSchema), agentsModule.handleAgentTextChat);

  app.use('/api/leads', createLeadsRouter({ config, store }));
  app.use('/api/calls', createCallsRouter({ config, store }));
  app.use('/api/transfers', createTransfersRouter({ config, store }));
  app.use('/api/appointments', createAppointmentsRouter({ config, store }));
  app.use('/api/campaigns', createCampaignsRouter({ config, store, queueManager }));
  app.use('/api', createIntegrationsRouter({ config, store, queueManager }));
  app.use('/api', createSamvaadRouter({ config, store }));
  app.use('/api', createLearningRouter({ config, store }));

  app.use((err, _req, res, _next) => {
    console.error('API error:', err?.message || 'unknown');
    res.status(err?.statusCode || 400).json({
      error: err?.message || 'Invalid request.',
      ...(err?.code ? { code: err.code } : {})
    });
  });

  const httpServer = http.createServer(app);
  attachVoiceWebSocketServer({ httpServer, config, store });

  return { app, httpServer };
}

