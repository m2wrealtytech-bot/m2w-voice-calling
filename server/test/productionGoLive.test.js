import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { loadConfig, validateEnvironment } from '../src/config/env.js';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';
import { assessWebhookTarget, isAllowedWebhookUrl } from '../src/services/n8n.js';
import { buildAgentSystemPrompt } from '../src/prompt.js';
import { normalizeCallbackOrigin, normalizeSafeOrigin } from '../src/services/sarvamMcpOAuth.js';
import { buildApiUrl, buildWsUrl, normalizeApiBaseUrl } from '../../client/src/lib/api.js';

function withTempEnv(pairs, fn) {
  const previous = {};
  for (const [k, v] of Object.entries(pairs)) {
    previous[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function createTestServer(overrides = {}, storeOptions = {}) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-prod-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const config = {
    nodeEnv: 'production',
    isProd: true,
    host: '0.0.0.0',
    port: 0,
    clientOrigin: 'https://m2w-studio.vercel.app,https://m2w-preview.vercel.app/',
    clientOrigins: ['https://m2w-studio.vercel.app', 'https://m2w-preview.vercel.app'],
    sarvamApiKey: 'test-sarvam-key',
    sarvamChatModel: 'sarvam-105b-conversations',
    sarvamAnalysisModel: 'sarvam-105b-conversations',
    sarvamSttModel: 'saaras:v3-realtime',
    sarvamTtsModel: 'bulbul:v3',
    sarvamTtsSpeaker: 'priya',
    mongodbUri: '',
    redisUrl: '',
    jwtSecret: 'prod-jwt-secret-key-at-least-32-characters-long!',
    jwtSecretFromEnv: true,
    allowDevAuth: false,
    n8nWebhookUrl: 'http://127.0.0.1:5678/webhook/m2w-realty-call-ended',
    n8nWebhookTestUrl: '',
    n8nFollowupWebhookUrl: '',
    n8nSiteVisitWebhookUrl: '',
    n8nCampaignWebhookUrl: '',
    n8nWebhookSecret: 'prod-n8n-secret',
    telephonyProvider: 'sarvam_samvaad',
    telephonyCallerId: '+917971414478',
    dataRetentionDays: 90,
    recordingConsentRequired: true,
    skipSampleSeed: true,
    ...overrides
  };

  const store = await createDataStore(config, { dataFilePath, forceLocalStore: true, ...storeOptions });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    config,
    store,
    close: async () => {
      await new Promise((resolve) => httpServer.close(resolve));
      await queueManager.close();
      await store.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  };
}

test('loadConfig & validateEnvironment enforce production host 0.0.0.0, allowDevAuth=false, and loopback warnings', () => {
  const report = withTempEnv(
    {
      NODE_ENV: 'production',
      HOST: undefined,
      JWT_SECRET: 'super-secret-production-signing-key-32chars',
      ALLOW_DEV_AUTH: 'true',
      CLIENT_ORIGIN: 'https://m2w-studio.vercel.app/',
      N8N_WEBHOOK_URL: 'http://127.0.0.1:5678/webhook/m2w-realty-call-ended'
    },
    () => {
      const cfg = loadConfig();
      const envCheck = validateEnvironment(cfg);
      return { cfg, envCheck };
    }
  );

  assert.equal(report.cfg.isProd, true);
  assert.equal(report.cfg.host, '0.0.0.0');
  assert.equal(report.cfg.allowDevAuth, false);
  assert.deepEqual(report.cfg.clientOrigins, ['https://m2w-studio.vercel.app']);
  assert.equal(report.envCheck.valid, true);
  assert.ok(report.envCheck.warnings.some((w) => w.includes('Loopback n8n webhook URL')));

  const missingJwt = withTempEnv(
    { NODE_ENV: 'production', JWT_SECRET: undefined },
    () => validateEnvironment(loadConfig())
  );
  assert.equal(missingJwt.valid, false);
  assert.ok(missingJwt.errors.some((e) => e.includes('JWT_SECRET')));
});

test('production auth seeds INITIAL_ADMIN_* cleanly, blocks /dev-session, and gates setup tokens', async () => {
  const srv = await createTestServer({
    initialAdminName: 'Owner Admin',
    initialAdminEmail: 'owner@m2wrealty.in',
    initialAdminPassword: 'VeryStrongProdPassword123!'
  });

  try {
    const statusRes = await fetch(`${srv.baseUrl}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.hasUsers, true);
    assert.equal(statusJson.allowDevAuth, false);

    // /dev-session strictly disabled in production
    const devRes = await fetch(`${srv.baseUrl}/api/auth/dev-session`, { method: 'POST' });
    assert.equal(devRes.status, 403);

    // Seeded admin logs in cleanly
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@m2wrealty.in', password: 'VeryStrongProdPassword123!' })
    });
    assert.equal(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.ok(loginJson.token);
    assert.equal(loginJson.user.role, 'admin');

    // Public setup rejected because initial admin exists
    const dupSetup = await fetch(`${srv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacker', email: 'hack@evil.com', password: 'Password123!' })
    });
    assert.equal(dupSetup.status, 409);
  } finally {
    await srv.close();
  }

  // Verify ADMIN_SETUP_TOKEN gate when users=0
  const tokenSrv = await createTestServer({ adminSetupToken: 'm2w-prod-bootstrap-token-99' });
  try {
    const noTokenRes = await fetch(`${tokenSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Admin', email: 'admin@m2w.in', password: 'StrongPassword123!' })
    });
    assert.equal(noTokenRes.status, 403);
    const noTokenBody = await noTokenRes.json();
    assert.equal(noTokenBody.code, 'SETUP_TOKEN_REQUIRED');

    const withTokenRes = await fetch(`${tokenSrv.baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Setup-Token': 'm2w-prod-bootstrap-token-99'
      },
      body: JSON.stringify({ name: 'Admin', email: 'admin@m2w.in', password: 'StrongPassword123!' })
    });
    assert.equal(withTokenRes.status, 201);
  } finally {
    await tokenSrv.close();
  }
});

test('CORS allows configured Vercel origins (normalizing trailing slashes) and blocks unlisted origins', async () => {
  const srv = await createTestServer();
  try {
    const allowedRes = await fetch(`${srv.baseUrl}/health`, {
      headers: { Origin: 'https://m2w-studio.vercel.app' }
    });
    assert.equal(allowedRes.status, 200);
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'https://m2w-studio.vercel.app');

    const secondAllowed = await fetch(`${srv.baseUrl}/health`, {
      headers: { Origin: 'https://m2w-preview.vercel.app' }
    });
    assert.equal(secondAllowed.status, 200);
    assert.equal(secondAllowed.headers.get('access-control-allow-origin'), 'https://m2w-preview.vercel.app');

    const blockedOrigin = await fetch(`${srv.baseUrl}/health`, {
      headers: { Origin: 'https://untrusted-site.example' }
    });
    assert.equal(blockedOrigin.status, 200);
    assert.equal(blockedOrigin.headers.get('access-control-allow-origin'), null);
  } finally {
    await srv.close();
  }
});

test('/health returns fast 200 while /ready reports 503 if production MongoDB URI is unverified', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-ready-test-'));
  const dataFilePath = path.join(tmpDir, 'db.json');
  const config = {
    nodeEnv: 'production',
    isProd: true,
    host: '0.0.0.0',
    port: 0,
    clientOrigin: 'https://m2w-studio.vercel.app',
    clientOrigins: ['https://m2w-studio.vercel.app'],
    mongodbUri: 'mongodb+srv://example.invalid/m2w',
    jwtSecret: 'prod-jwt-secret-key-at-least-32-characters-long!',
    allowDevAuth: false
  };
  const store = await createDataStore(config, {
    dataFilePath,
    deferInitialConnect: true,
    startupTimeoutMs: 500,
    disableAutoReconnect: true,
    connectFn: async () => {
      throw new Error('SSL alert 80');
    }
  });
  const queueManager = await createCampaignQueueManager(config, store);
  const { httpServer } = createApp({ config, store, queueManager });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);

    const readyRes = await fetch(`${baseUrl}/ready`);
    assert.equal(readyRes.status, 503);
    const readyBody = await readyRes.json();
    assert.equal(readyBody.ready, false);
    assert.equal(readyBody.storageFallbackActive, true);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    await queueManager.close();
    await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('frontend URL helpers resolve relative dev paths and split Railway HTTPS + WSS origins cleanly', () => {
  assert.equal(normalizeApiBaseUrl('https://m2w-api.up.railway.app/api/'), 'https://m2w-api.up.railway.app');
  assert.equal(buildApiUrl('/api/leads', 'https://m2w-api.up.railway.app/'), 'https://m2w-api.up.railway.app/api/leads');
  assert.equal(buildApiUrl('/api/leads', ''), '/api/leads');
  assert.equal(buildWsUrl('/ws/voice', 'https://m2w-api.up.railway.app'), 'wss://m2w-api.up.railway.app/ws/voice');
  assert.equal(buildWsUrl('/ws/voice', 'http://127.0.0.1:4000'), 'ws://127.0.0.1:4000/ws/voice');
  assert.equal(
    buildWsUrl('/ws/voice', '', { protocol: 'http:', host: '127.0.0.1:5173' }),
    'ws://127.0.0.1:5173/ws/voice'
  );
});

test('n8n Cloud assessment flags loopback URLs in production as setup_required and accepts HTTPS cloud webhooks', async () => {
  assert.equal(isAllowedWebhookUrl('http://127.0.0.1:5678/webhook/test', false), true);
  assert.equal(isAllowedWebhookUrl('http://127.0.0.1:5678/webhook/test', true), false);
  assert.equal(isAllowedWebhookUrl('https://m2w.app.n8n.cloud/webhook/m2w-realty-lead-followup', true), true);

  const loopbackProd = assessWebhookTarget('http://127.0.0.1:5678/webhook/x', true, 'N8N_FOLLOWUP_WEBHOOK_URL');
  assert.equal(loopbackProd.usable, false);
  assert.equal(loopbackProd.status, 'setup_required');

  const cloudProd = assessWebhookTarget('https://m2w.app.n8n.cloud/webhook/followup', true, 'N8N_FOLLOWUP_WEBHOOK_URL');
  assert.equal(cloudProd.usable, true);
  assert.equal(cloudProd.status, 'ready');

  const srv = await createTestServer({
    initialAdminEmail: 'admin@m2w.in',
    initialAdminPassword: 'StrongPassword123!'
  });
  try {
    const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@m2w.in', password: 'StrongPassword123!' })
    });
    const { token } = await loginRes.json();
    const statusRes = await fetch(`${srv.baseUrl}/api/integrations/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.n8n.setupRequired, true);
    assert.equal(statusJson.n8n.workflows.qualifyInterestedLeads.status, 'setup_required');
  } finally {
    await srv.close();
  }
});

test('Sarvam OAuth split-origin helpers keep frontend return origin separate from HTTPS Railway callback origin', () => {
  const cfg = {
    isProd: true,
    clientOrigin: 'https://m2w-studio.vercel.app',
    publicWebhookBaseUrl: 'https://m2w-api.up.railway.app'
  };
  assert.equal(normalizeSafeOrigin('https://m2w-studio.vercel.app/', cfg), 'https://m2w-studio.vercel.app');
  assert.equal(normalizeCallbackOrigin('http://localhost:4000', cfg), 'https://m2w-api.up.railway.app');
  assert.equal(normalizeSafeOrigin('http://localhost:5174', { isProd: false }), 'http://localhost:5174');
});

test('Sarvam OAuth prefers the local backend callback over a temporary HTTPS webhook tunnel in development', () => {
  const cfg = {
    isProd: false,
    clientOrigin: 'http://localhost:5173',
    publicWebhookBaseUrl: 'https://temporary-tunnel.example'
  };
  assert.equal(normalizeCallbackOrigin('http://127.0.0.1:4000', cfg), 'http://127.0.0.1:4000');
  assert.equal(normalizeCallbackOrigin('https://temporary-tunnel.example', cfg), '');
});

test('Sarvam production OAuth permits only an explicitly enabled loopback relay callback', () => {
  const cfg = {
    isProd: true,
    clientOrigin: 'https://m2w-studio.vercel.app',
    publicWebhookBaseUrl: 'https://m2w-api.up.railway.app'
  };
  assert.equal(normalizeCallbackOrigin('http://127.0.0.1:4010', cfg), 'https://m2w-api.up.railway.app');
  assert.equal(
    normalizeCallbackOrigin('http://127.0.0.1:4010', cfg, { allowLoopbackCallback: true }),
    'http://127.0.0.1:4010'
  );
  assert.equal(
    normalizeCallbackOrigin('http://attacker.example:4010', cfg, { allowLoopbackCallback: true }),
    ''
  );
});

test('buildAgentSystemPrompt does not inject unsolicited AI assistant intro policy while prohibiting false human claims', () => {
  const prompt = buildAgentSystemPrompt(
    {
      name: 'Bambora Agent',
      inboundGreeting: 'Namaste! M2W Realty mein aapka swagat hai.',
      outboundGreeting: 'Namaste! M2W Realty se baat kar rahi hoon, kya aapke paas 2 minute hain?'
    },
    [],
    { direction: 'inbound' }
  );
  assert.ok(!prompt.includes('introduce yourself as an AI assistant'));
  assert.ok(prompt.includes('never falsely claim to be human') || prompt.includes('never claim to be human'));
});

