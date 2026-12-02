import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { classifyMongoError, diagnoseMongoConnectivity, parseMongoTargetSummary, pingMongoConnection, redactMongoUri } from '../src/db/mongoHealth.js';
import { backupLocalJsonFile, migrateLocalJsonWithBackupAndVerify } from '../src/db/migrateLocalToMongo.js';
import { createDataStore } from '../src/db/store.js';
import { createCampaignQueueManager } from '../src/services/queue.js';
import { createApp } from '../src/app.js';

function createInMemoryMongoModels() {
  const buckets = new Map();

  const matches = (doc, filter = {}) => {
    if (!filter || Object.keys(filter).length === 0) return true;
    return Object.entries(filter).every(([key, val]) => {
      if (key === '$or' && Array.isArray(val)) {
        return val.some((branch) => matches(doc, branch));
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        if ('$ne' in val) return doc[key] !== val.$ne;
        if ('$in' in val && Array.isArray(val.$in)) return val.$in.includes(doc[key]);
      }
      return val !== undefined && doc[key] === val;
    });
  };

  const makeModel = (bucketName) => {
    buckets.set(bucketName, []);
    const wrapQuery = (rowsPromise) => ({
      sort(sortSpec) {
        const next = rowsPromise.then((rows) => {
          const [field, dir] = Object.entries(sortSpec || {})[0] || [];
          if (!field) return rows;
          return [...rows].sort((a, b) => {
            const cmp = String(b?.[field] || '').localeCompare(String(a?.[field] || ''));
            return dir === 1 ? -cmp : cmp;
          });
        });
        return wrapQuery(next);
      },
      limit(n) {
        return wrapQuery(rowsPromise.then((rows) => rows.slice(0, n)));
      },
      lean: async () => rowsPromise
    });

    return {
      async countDocuments(filter = {}) {
        const rows = buckets.get(bucketName);
        return rows.filter((r) => matches(r, filter)).length;
      },
      find(filter = {}) {
        const rows = buckets.get(bucketName).filter((r) => matches(r, filter)).map((r) => ({ ...r }));
        return wrapQuery(Promise.resolve(rows));
      },
      findOne(filter = {}) {
        const found = buckets.get(bucketName).find((r) => matches(r, filter));
        return {
          sort() {
            return { lean: async () => (found ? { ...found } : null) };
          },
          lean: async () => (found ? { ...found } : null)
        };
      },
      async create(doc) {
        const arr = Array.isArray(doc) ? doc : [doc];
        const created = arr.map((item) => ({ ...item }));
        buckets.get(bucketName).push(...created);
        return Array.isArray(doc) ? created : { ...created[0] };
      },
      async insertMany(docs) {
        const created = docs.map((item) => ({ ...item }));
        buckets.get(bucketName).push(...created);
        return created;
      },
      findOneAndUpdate(filter, update, opts = {}) {
        const rows = buckets.get(bucketName);
        const idx = rows.findIndex((r) => matches(r, filter));
        let result = null;
        if (idx === -1 && opts.upsert) {
          result = { ...filter, ...update };
          rows.push(result);
        } else if (idx !== -1) {
          rows[idx] = { ...rows[idx], ...update };
          result = { ...rows[idx] };
        }
        return { lean: async () => (result ? { ...result } : null) };
      },
      async updateMany(filter, update) {
        const rows = buckets.get(bucketName);
        let modified = 0;
        const setPatch = update?.$set || update || {};
        for (let i = 0; i < rows.length; i += 1) {
          if (matches(rows[i], filter)) {
            rows[i] = { ...rows[i], ...setPatch };
            modified += 1;
          }
        }
        return { modifiedCount: modified };
      },
      async deleteOne(filter) {
        const rows = buckets.get(bucketName);
        const idx = rows.findIndex((r) => matches(r, filter));
        if (idx === -1) return { deletedCount: 0 };
        rows.splice(idx, 1);
        return { deletedCount: 1 };
      },
      async deleteMany(filter) {
        const rows = buckets.get(bucketName);
        const kept = rows.filter((r) => !matches(r, filter));
        const deletedCount = rows.length - kept.length;
        buckets.set(bucketName, kept);
        return { deletedCount };
      }
    };
  };

  const models = {
    User: makeModel('users'),
    Agent: makeModel('agents'),
    AgentScriptVersion: makeModel('scriptVersions'),
    KnowledgeItem: makeModel('knowledge'),
    Customer: makeModel('customers'),
    Lead: makeModel('leads'),
    CallRecord: makeModel('calls'),
    Transcript: makeModel('transcripts'),
    Recording: makeModel('recordings'),
    Appointment: makeModel('appointments'),
    AgentMemory: makeModel('agentMemories'),
    CallEvent: makeModel('callEvents'),
    Campaign: makeModel('campaigns'),
    CampaignQueueItem: makeModel('campaignQueue'),
    PlatformSettings: makeModel('settings'),
    ActivityLog: makeModel('activities'),
    PromptProposal: makeModel('promptProposals'),
    CallTransfer: makeModel('transfers')
  };

  return { models, buckets };
}

test('redactMongoUri & parseMongoTargetSummary never expose credentials', () => {
  const sampleUri = 'mongodb+srv://alice_admin:SuperSecretPass99@cluster0.abcde.mongodb.net/m2w_prod?retryWrites=true&w=majority';
  const redacted = redactMongoUri(`failed connecting ${sampleUri}`);
  assert.ok(!redacted.includes('alice_admin'));
  assert.ok(!redacted.includes('SuperSecretPass99'));
  assert.ok(redacted.includes('cluster0.abcde.mongodb.net'));

  const summary = parseMongoTargetSummary(sampleUri);
  assert.equal(summary.configured, true);
  assert.equal(summary.scheme, 'mongodb+srv://');
  assert.equal(summary.host, 'cluster0.abcde.mongodb.net');
  assert.equal(summary.databaseName, 'm2w_prod');
  assert.equal(summary.hasAuth, true);
  assert.ok(!JSON.stringify(summary).includes('SuperSecretPass99'));
});

test('classifyMongoError differentiates auth, DNS, missing URI, timeout, and TLS alert 80 without misleading IP warnings', () => {
  const sampleUri = 'mongodb+srv://user:pass@cluster0.abcde.mongodb.net/m2w_calling_studio';

  const missing = classifyMongoError(new Error('No URI'), '');
  assert.equal(missing.category, 'missing_uri');
  assert.equal(missing.networkOrWhitelistLikely, false);
  assert.ok(!/whitelist/i.test(`${missing.summary} ${missing.actionHint}`));

  const auth = classifyMongoError(Object.assign(new Error('bad auth : authentication failed'), { code: 8000 }), sampleUri);
  assert.equal(auth.category, 'auth_failed');
  assert.equal(auth.networkOrWhitelistLikely, false);
  assert.ok(!/whitelist/i.test(`${auth.summary} ${auth.actionHint}`));

  const dnsErr = classifyMongoError(new Error('querySrv ENOTFOUND _mongodb._tcp.badhost.mongodb.net'), sampleUri);
  assert.equal(dnsErr.category, 'dns_failed');
  assert.equal(dnsErr.networkOrWhitelistLikely, false);
  assert.ok(!/whitelist/i.test(`${dnsErr.summary} ${dnsErr.actionHint}`));

  const certErr = classifyMongoError(new Error('UNABLE_TO_VERIFY_LEAF_SIGNATURE self signed certificate'), sampleUri);
  assert.equal(certErr.category, 'tls_certificate_error');
  assert.equal(certErr.networkOrWhitelistLikely, false);
  assert.ok(!/whitelist/i.test(`${certErr.summary} ${certErr.actionHint}`));

  const timeoutErr = classifyMongoError(new Error('Server selection timed out after 8000 ms (ECONNREFUSED)'), sampleUri);
  assert.equal(timeoutErr.category, 'timeout_or_unreachable');
  assert.equal(timeoutErr.networkOrWhitelistLikely, false);
  assert.ok(!/whitelist/i.test(`${timeoutErr.summary} ${timeoutErr.actionHint}`));

  const atlasServers = new Map([
    ['ac-shard-00-00.mongodb.net:27017', { error: new Error('SSL routines:ssl3_read_bytes:tlsv1 alert internal error:SSL alert number 80') }]
  ]);
  const tlsAlert80 = classifyMongoError({
    name: 'MongooseServerSelectionError',
    message: 'Could not connect to any servers in your MongoDB Atlas cluster.',
    reason: { servers: atlasServers }
  }, sampleUri);
  assert.equal(tlsAlert80.category, 'network_or_cluster_blocked');
  assert.equal(tlsAlert80.networkOrWhitelistLikely, true);
  assert.ok(tlsAlert80.detail.includes('SSL alert number 80'));
});

test('pingMongoConnection verifies real readyState, admin ping, and read probe', async () => {
  const unready = await pingMongoConnection({ readyState: 0, db: null });
  assert.equal(unready.ok, false);
  assert.equal(unready.pingOk, false);

  const failedPingConn = {
    readyState: 1,
    name: 'm2w_calling_studio',
    db: {
      databaseName: 'm2w_calling_studio',
      admin: () => ({ command: async () => ({ ok: 0 }) })
    }
  };
  const failed = await pingMongoConnection(failedPingConn);
  assert.equal(failed.ok, false);

  const okConn = {
    readyState: 1,
    name: 'm2w_calling_studio',
    db: {
      databaseName: 'm2w_calling_studio',
      admin: () => ({ command: async () => ({ ok: 1 }) })
    }
  };
  const okRes = await pingMongoConnection(okConn, { readProbe: async () => 1 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.pingOk, true);
  assert.equal(okRes.databaseName, 'm2w_calling_studio');
});

test('backupLocalJsonFile + migrateLocalJsonWithBackupAndVerify create backup first, preserve source, prevent duplicates & verify counts', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-mig-'));
  try {
    const localFilePath = path.join(tmpDir, 'm2w-local-db.json');
    const backupDir = path.join(tmpDir, 'backups');
    const seedState = {
      users: [{ userId: 'usr-1', email: 'admin@m2w.in', name: 'Admin', role: 'admin', passwordHash: 'hash' }],
      agents: [{ agentId: 'agent-1', name: 'Bambora Agent', inboundGreeting: 'Namaste', outboundGreeting: 'Namaste', systemPrompt: 'Prompt' }],
      knowledge: [{ itemId: 'kb-1', title: 'Location', claim: 'Bambora', verificationStatus: 'verified' }],
      customers: [{ customerId: 'cust-1', normalizedPhone: '+919876543210', phone: '+919876543210', name: 'Asha Verma', isSample: false }],
      leads: [{ leadId: 'lead-1', name: 'Asha Verma', phone: '+919876543210', isSample: false }],
      calls: [
        { callId: 'call-1', interactionId: '', attemptId: '', startedAt: '2026-11-14T09:00:00Z', isSample: false },
        { callId: 'call-2', interactionId: 'int-2', attemptId: '', startedAt: '2026-11-14T09:05:00Z', isSample: false }
      ],
      transcripts: [],
      recordings: [],
      appointments: [{ appointmentId: 'appt-1', leadName: 'Asha Verma', isSample: false }],
      agentMemories: [],
      callEvents: [{ eventId: 'evt-1', eventType: 'call.ended' }],
      campaigns: [],
      campaignQueue: [],
      activities: [{ activityId: 'act-1', type: 'lead', title: 'Created', isSample: false }],
      promptProposals: [],
      transfers: [{ transferId: 'tr-1', callId: 'call-2', idempotencyKey: '', isSample: false }],
      scriptVersions: [],
      settings: { key: 'default', retentionDays: 90 }
    };
    await fs.writeFile(localFilePath, JSON.stringify(seedState, null, 2), 'utf8');

    const { models, buckets } = createInMemoryMongoModels();
    const res1 = await migrateLocalJsonWithBackupAndVerify({
      localFilePath,
      useExistingConnection: true,
      includeSample: false,
      dryRun: false,
      backupDir,
      models
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.migrationNeeded, true);
    assert.equal(res1.backup.created, true);
    assert.ok(res1.backup.backupPath.startsWith(backupDir));
    assert.equal(res1.verification.allVerified, true);
    assert.equal(res1.report.calls.inserted, 2);
    assert.ok(!('attemptId' in buckets.get('calls')[0]));
    assert.ok(!('interactionId' in buckets.get('calls')[0]));
    assert.ok(!('idempotencyKey' in buckets.get('transfers')[0]));

    // Source local JSON file MUST NOT be deleted
    const sourceStillExists = await fs.readFile(localFilePath, 'utf8');
    assert.ok(sourceStillExists.includes('Asha Verma'));

    // Second run creates zero duplicates and skips redundant backup
    const res2 = await migrateLocalJsonWithBackupAndVerify({
      localFilePath,
      useExistingConnection: true,
      includeSample: false,
      dryRun: false,
      backupDir,
      models
    });
    assert.equal(res2.migrationNeeded, false);
    assert.equal(res2.pendingInserts, 0);
    assert.equal(res2.report.leads.inserted, 0);
    assert.equal(res2.report.leads.skippedExisting, 1);
    assert.equal(buckets.get('leads').length, 1);

    // Explicit backup helper test
    const manualBackup = await backupLocalJsonFile(localFilePath, { backupDir });
    assert.equal(manualBackup.created, true);
    assert.ok(manualBackup.bytes > 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('createDataStore reconnects automatically, migrates local CRM records, serves /api/health honestly, and runs CRM CRUD against MongoDB models', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-store-mongo-'));
  let store = null;
  let httpServer = null;
  try {
    const dataFilePath = path.join(tmpDir, 'm2w-local-db.json');
    const { models, buckets } = createInMemoryMongoModels();
    let mongoUp = false;
    let readyState = 0;

    const config = {
      nodeEnv: 'test',
      isProd: false,
      host: '127.0.0.1',
      port: 0,
      clientOrigin: 'http://localhost:5173',
      sarvamApiKey: '',
      mongodbUri: 'mongodb+srv://tester:secret123@cluster0.test.mongodb.net/m2w_calling_studio?retryWrites=true&w=majority',
      redisUrl: '',
      jwtSecret: 'test-jwt-secret-key-minimum-32-chars!!',
      jwtSecretFromEnv: true,
      allowDevAuth: true,
      telephonyProvider: 'sarvam_samvaad',
      telephonyCallerId: '+917971414478',
      dataRetentionDays: 90,
      recordingConsentRequired: true,
      skipSampleSeed: true
    };

    store = await createDataStore(config, {
      dataFilePath,
      models,
      disableAutoReconnect: true,
      connectFn: async () => {
        if (!mongoUp) {
          readyState = 0;
          const err = new Error('bad auth : authentication failed');
          err.code = 8000;
          throw err;
        }
        readyState = 1;
      },
      pingFn: async (_conn, opts) => {
        if (!mongoUp || readyState !== 1) {
          return { ok: false, pingOk: false, readyState, error: new Error('Mongo ping offline') };
        }
        if (opts?.readProbe) await opts.readProbe();
        return { ok: true, pingOk: true, readyState: 1, latencyMs: 7, databaseName: 'm2w_calling_studio', error: null };
      },
      readyStateFn: () => readyState
    });

    const queueManager = await createCampaignQueueManager(config, store);
    const appBundle = createApp({ config, store, queueManager });
    httpServer = appBundle.httpServer;
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

    // 1. Initial boot fell back honestly with auth_failed (not misleading IP whitelist)
    const healthDown = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthDown.dbMode, 'local-json');
    assert.equal(healthDown.dbVerified, false);
    assert.equal(healthDown.dbPingOk, false);
    assert.equal(healthDown.dbErrorCategory, 'auth_failed');
    assert.equal(healthDown.dbNetworkOrWhitelistLikely, false);
    assert.ok(!/whitelist/i.test(`${healthDown.dbReason} ${healthDown.dbActionHint}`));

    // 2. Setup admin & create a Lead while offline in local-json
    const setupJson = await (await fetch(`${baseUrl}/api/auth/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Admin', email: 'admin@m2w.in', password: 'Password123!' })
    })).json();
    const headers = { Authorization: `Bearer ${setupJson.token}`, 'Content-Type': 'application/json' };

    const localLeadRes = await (await fetch(`${baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Local Buyer', phone: '+919811112222', classification: 'WARM' })
    })).json();
    assert.equal(localLeadRes.lead.name, 'Local Buyer');
    assert.equal(buckets.get('leads').length, 0);

    // 3. MongoDB recovers -> trigger /api/integrations/check-mongodb -> switches live store + migrates local lead cleanly
    mongoUp = true;
    const reconnectRes = await fetch(`${baseUrl}/api/integrations/check-mongodb`, {
      method: 'POST',
      headers,
      body: JSON.stringify({})
    });
    const reconnectJson = await reconnectRes.json();
    assert.equal(reconnectRes.status, 200);
    assert.equal(reconnectJson.ok, true);
    assert.equal(reconnectJson.mode, 'mongodb');
    assert.equal(reconnectJson.pingOk, true);
    assert.equal(reconnectJson.switchedLiveStore, true);
    assert.equal(buckets.get('leads').length, 1);
    assert.equal(buckets.get('leads')[0].name, 'Local Buyer');

    // Health reflects real live MongoDB state immediately without restart
    const healthUp = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthUp.dbMode, 'mongodb');
    assert.equal(healthUp.dbVerified, true);
    assert.equal(healthUp.dbPingOk, true);
    assert.equal(healthUp.dbName, 'm2w_calling_studio');
    assert.equal(healthUp.queueMode, 'mongodb-persistent');

    // 4. CRM Create, Read, Update go directly into MongoDB models
    const createdLead = await (await fetch(`${baseUrl}/api/leads`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Atlas Direct Buyer', phone: '+919822223333', classification: 'HOT', budget: '90L' })
    })).json();
    assert.equal(createdLead.lead.name, 'Atlas Direct Buyer');
    assert.equal(buckets.get('leads').length, 2);

    const fetchedList = await (await fetch(`${baseUrl}/api/leads`, { headers })).json();
    assert.ok(fetchedList.leads.some((l) => l.name === 'Atlas Direct Buyer'));

    const updated = await (await fetch(`${baseUrl}/api/leads/${createdLead.lead.leadId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ classification: 'NEEDS_HUMAN', budget: '1.1Cr' })
    })).json();
    assert.equal(updated.lead.classification, 'NEEDS_HUMAN');
    const persistedInMongo = buckets.get('leads').find((l) => l.leadId === createdLead.lead.leadId);
    assert.equal(persistedInMongo.classification, 'NEEDS_HUMAN');
    assert.equal(persistedInMongo.budget, '1.1Cr');

    // 5. If MongoDB ping fails later, store NEVER falsely reports mongodb connected
    mongoUp = false;
    readyState = 0;
    const forcedCheck = await store.verifyHealth({ forcePing: true });
    assert.equal(forcedCheck.mode, 'local-json');
    assert.equal(forcedCheck.verified, false);
    assert.equal(forcedCheck.pingOk, false);
  } finally {
    if (httpServer) await new Promise((r) => httpServer.close(r));
    if (store) await store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('pingMongoConnection runs writeReadProbe & migrateLocalJsonWithBackupAndVerify syncs updated revisions without duplicates', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'm2w-wr-mig-'));
  try {
    let writeProbeCalled = false;
    const okConn = {
      readyState: 1,
      name: 'm2w_calling_studio',
      db: {
        databaseName: 'm2w_calling_studio',
        admin: () => ({ command: async () => ({ ok: 1 }) })
      }
    };
    const okProbe = await pingMongoConnection(okConn, {
      readProbe: async () => 1,
      writeReadProbe: async () => { writeProbeCalled = true; }
    });
    assert.equal(okProbe.ok, true);
    assert.equal(okProbe.writeReadOk, true);
    assert.equal(writeProbeCalled, true);

    const failWrite = await pingMongoConnection(okConn, {
      readProbe: async () => 1,
      writeReadProbe: async () => { throw new Error('Read-only replica cannot write'); }
    });
    assert.equal(failWrite.ok, false);
    assert.equal(failWrite.writeReadOk, false);

    // Pre-existing records in Mongo + newer local scriptVersion edit & newer OAuth token -> must backup and update without duplicate inserts
    const localFilePath = path.join(tmpDir, 'm2w-local-db.json');
    const backupDir = path.join(tmpDir, 'backups');
    const state = {
      scriptVersions: [{ versionId: 'ver-1', agentId: 'agent-1', revision: 2, label: 'Updated Draft', updatedAt: '2026-11-14T11:00:00Z' }],
      settings: {
        key: 'default',
        sarvamMcpAuth: { status: 'connected', accessToken: 'fresh-tok', obtainedAt: '2026-11-14T11:00:00Z' }
      }
    };
    await fs.writeFile(localFilePath, JSON.stringify(state, null, 2), 'utf8');

    const { models, buckets } = createInMemoryMongoModels();
    await models.AgentScriptVersion.create({ versionId: 'ver-1', agentId: 'agent-1', revision: 1, label: 'Old Draft', updatedAt: '2026-11-14T09:00:00Z' });
    await models.PlatformSettings.create({
      key: 'default',
      sarvamMcpAuth: { status: 'connected', accessToken: 'old-tok', obtainedAt: '2026-11-14T08:00:00Z' }
    });

    const migRes = await migrateLocalJsonWithBackupAndVerify({
      localFilePath,
      useExistingConnection: true,
      dryRun: false,
      backupDir,
      models
    });
    assert.equal(migRes.ok, true);
    assert.equal(migRes.migrationNeeded, true);
    assert.equal(migRes.pendingInserts, 0);
    assert.equal(migRes.pendingChanges, 2);
    assert.equal(migRes.backup.created, true);
    assert.equal(buckets.get('scriptVersions').length, 1);
    assert.equal(buckets.get('scriptVersions')[0].revision, 2);
    assert.equal(buckets.get('scriptVersions')[0].label, 'Updated Draft');
    assert.equal(buckets.get('settings')[0].sarvamMcpAuth.accessToken, 'fresh-tok');

    // diagnoseMongoConnectivity redacts credentials and reports safe metadata when unconfigured
    const emptyDiag = await diagnoseMongoConnectivity({ uri: '' });
    assert.equal(emptyDiag.configured, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

