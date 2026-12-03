import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { Models as DefaultModels } from './models.js';
import { createSeedData } from './seedData.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { computeCanonicalScriptChecksum } from '../utils/scriptChecksum.js';
import { normalizePronunciationsMap, resolveAgentPronunciations } from '../utils/pronunciations.js';
import {
  assessAppointmentDate,
  isIsoInIstRange,
  normalizeUtcIsoTimestamp,
  parseUtcEpochMs,
  resolveDateRangeWindow,
  toIstDateKey
} from '../utils/dateResolution.js';
import { classifyMongoError, parseMongoTargetSummary, pingMongoConnection } from './mongoHealth.js';
import { countMigrationTotalChanges, countMigrationTotalInserts, migrateLocalJsonWithBackupAndVerify } from './migrateLocalToMongo.js';
import {
  buildEligibleCallLookupSets,
  extractCallTimestampMs,
  filterSnapshotForPolicy,
  isEligibleAppointmentForPolicy,
  isEligibleCallLinkedRecord,
  isEligibleCallRecord,
  isEligibleCampaignForPolicy,
  isEligibleContactForPolicy,
  isEligibleCustomerForPolicy,
  isEligibleLeadForPolicy,
  isEligibleMemoryForPolicy,
  resolveCallingIsolationPolicy
} from '../utils/callingNumberIsolation.js';

const nowIso = () => new Date().toISOString();

const COLLECTION_TIMESTAMP_FIELDS = {
  calls: ['startedAt', 'endedAt', 'webhookReceivedAt', 'createdAt', 'updatedAt'],
  customers: ['lastCallAt', 'createdAt', 'updatedAt'],
  leads: ['createdAt', 'updatedAt'],
  transfers: ['transferAttemptedAt', 'transferConnectedAt', 'transferEndedAt', 'createdAt', 'updatedAt'],
  agentMemories: ['lastInteractionAt', 'createdAt', 'updatedAt'],
  recordings: ['fetchedAt', 'createdAt', 'updatedAt'],
  transcripts: ['createdAt', 'updatedAt'],
  callSummaries: ['createdAt', 'updatedAt'],
  appointments: ['createdAt', 'updatedAt'],
  activities: ['createdAt'],
  callEvents: ['nextRetryAt', 'createdAt', 'updatedAt']
};

function normalizeDocTimestamps(key, doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const fields = COLLECTION_TIMESTAMP_FIELDS[key] || ['createdAt', 'updatedAt'];
  let mutated = false;
  const copy = { ...doc };
  for (const field of fields) {
    const val = copy[field];
    if (typeof val === 'string' && val.trim()) {
      const normalized = normalizeUtcIsoTimestamp(val, val);
      if (normalized && normalized !== val) {
        copy[field] = normalized;
        mutated = true;
      }
    } else if (val instanceof Date && !Number.isNaN(val.getTime())) {
      copy[field] = val.toISOString();
      mutated = true;
    }
  }
  return mutated ? copy : doc;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function cleanOptionalInteractionId(doc) {
  const next = { ...doc };
  if (!next.interactionId || !String(next.interactionId).trim()) {
    delete next.interactionId;
  } else {
    next.interactionId = String(next.interactionId).trim();
  }
  if (!next.attemptId || !String(next.attemptId).trim()) {
    delete next.attemptId;
  } else {
    next.attemptId = String(next.attemptId).trim();
  }
  return next;
}

function stripMongoMeta(doc) {
  if (!doc) return null;
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  delete obj._id;
  delete obj.__v;
  return obj;
}

/**
 * Dual-mode repository supporting MongoDB (Mongoose) when MONGODB_URI is reachable,
 * or persistent local JSON storage when running without MongoDB in development/testing.
 */
export async function createDataStore(config, options = {}) {
  const Models = options.models || DefaultModels;
  const defaultFile = fileURLToPath(new URL('../../data/m2w-local-db.json', import.meta.url));
  const dataFilePath = options.dataFilePath || defaultFile;
  const targetSummary = parseMongoTargetSummary(config.mongodbUri);
  const mongoEnabled = Boolean(config.mongodbUri) && !options.forceLocalStore;
  const connectFn = options.connectFn || ((uri, opts) => mongoose.connect(uri, opts));
  const pingFn = options.pingFn || ((conn, opts) => pingMongoConnection(conn, opts));
  const readyStateFn = options.readyStateFn || (() => mongoose.connection?.readyState ?? 0);

  let mode = 'local-json';
  let mongoVerified = false;
  let mongoPingOk = false;
  let mongoError = '';
  let state = null;
  let writeLock = Promise.resolve();
  let closing = false;
  let connectPromise = null;
  let reconnectTimer = null;
  let mirrorTimer = null;
  let reconnectDelayMs = Math.max(2000, Number(options.reconnectIntervalMs || 15000));
  let lastLocalBackupAt = '';
  let lastMongoWriteAt = '';
  let lastPersistenceError = '';
  const productionPersistenceMessage = 'Production CRM writes require a verified MongoDB connection; the local backup is read-only.';
  let persistenceOverrideError = config.isProd ? productionPersistenceMessage : '';
  let mongoDiagnostics = {
    category: options.forceLocalStore ? 'forced_local' : (config.mongodbUri ? 'connecting' : (config.mongodbUriMisconfigured ? 'invalid_uri' : 'missing_uri')),
    summary: options.forceLocalStore
      ? 'Forced local JSON store mode.'
      : (config.mongodbUri
        ? 'Connecting to MongoDB...'
        : (config.mongodbUriMisconfigured
          ? 'Production MongoDB URI points to localhost; configure the cloud cluster URI.'
          : 'MongoDB URI is not configured in server/.env.')),
    actionHint: options.forceLocalStore
      ? ''
      : (config.mongodbUri
        ? ''
        : (config.mongodbUriMisconfigured
          ? 'Set MONGODB_ATLAS_URI to the active MongoDB Atlas connection string.'
          : 'Set MONGODB_ATLAS_URI (or MONGODB_URI) to enable production CRM storage.')),
    networkOrWhitelistLikely: false,
    detail: '',
    targetHost: targetSummary.host,
    databaseName: targetSummary.databaseName,
    lastAttemptAt: '',
    lastVerifiedAt: '',
    lastPingAt: '',
    lastPingLatencyMs: null,
    writeReadVerified: false,
    lastWriteReadAt: '',
    reconnectAttempts: 0,
    autoReconnectActive: false,
    migration: null
  };

  const canRunNativeWriteReadProbe = () =>
    Boolean(!options.connectFn && mongoose.connection?.readyState === 1 && typeof mongoose.connection?.db?.collection === 'function');

  const runSafeWriteReadProbe = async () => {
    const col = mongoose.connection.db.collection('_m2w_health_probes');
    const probeId = `m2w-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await col.insertOne({ probeId, checkedAt: nowIso() });
    const found = await col.findOne({ probeId });
    await col.deleteOne({ probeId }).catch(() => { });
    if (!found || found.probeId !== probeId) {
      throw new Error('MongoDB safe test read/write verification failed.');
    }
    return true;
  };

  const scriptBackupDir = path.join(path.dirname(dataFilePath), 'backups');

  const writeStateToLocalFile = async (targetState) => {
    if (!targetState) return;
    writeLock = writeLock.then(async () => {
      try {
        await fs.mkdir(path.dirname(dataFilePath), { recursive: true });
        const tmp = `${dataFilePath}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(targetState, null, 2), 'utf8');
        await fs.rename(tmp, dataFilePath);
        lastLocalBackupAt = nowIso();
        lastPersistenceError = '';
      } catch (err) {
        lastPersistenceError = err?.message || 'Unable to persist local JSON store.';
        throw err;
      }
    });
    await writeLock;
  };

  const persistLocal = async () => {
    if (mode !== 'local-json' || !state) return;
    if (persistenceOverrideError) {
      lastPersistenceError = persistenceOverrideError;
      const err = new Error(persistenceOverrideError);
      err.code = 'PERSISTENCE_UNAVAILABLE';
      err.statusCode = 503;
      throw err;
    }
    await writeStateToLocalFile(state);
  };

  const canMirrorMongoToLocal = () =>
    Boolean(
      !closing &&
      mode === 'mongodb' &&
      !options.models &&
      !options.connectFn &&
      !config.isTest &&
      readyStateFn() === 1
    );

  let snapshotInFlight = null;

  const exportMongoSnapshotToLocalBackup = async () => {
    if (!canMirrorMongoToLocal()) return { synced: false };
    if (snapshotInFlight) return snapshotInFlight;

    snapshotInFlight = (async () => {
      try {
        await ensureLocalStateLoaded();
        const [users, agents, knowledge, customers] = await Promise.all([
          Models.User.find({}).lean(),
          Models.Agent.find({}).lean(),
          Models.KnowledgeItem.find({}).lean(),
          Models.Customer.find({}).lean()
        ]);
        const [leads, calls, transcripts, recordings] = await Promise.all([
          Models.Lead.find({}).lean(),
          Models.CallRecord.find({}).lean(),
          Models.Transcript.find({}).lean(),
          Models.Recording.find({}).lean()
        ]);
        const [appointments, agentMemories, callEvents, campaigns] = await Promise.all([
          Models.Appointment.find({}).lean(),
          Models.AgentMemory.find({}).lean(),
          Models.CallEvent.find({}).sort({ createdAt: -1 }).limit(500).lean(),
          Models.Campaign.find({}).lean()
        ]);
        const [campaignQueue, activities, promptProposals, transfers] = await Promise.all([
          Models.CampaignQueueItem.find({}).lean(),
          Models.ActivityLog.find({}).sort({ createdAt: -1 }).limit(250).lean(),
          Models.PromptProposal ? Models.PromptProposal.find({}).lean() : Promise.resolve([]),
          Models.CallTransfer ? Models.CallTransfer.find({}).lean() : Promise.resolve([])
        ]);
        const [callSummaries, scriptVersions, scriptAudits, settingsDoc] = await Promise.all([
          Models.CallSummary ? Models.CallSummary.find({}).lean() : Promise.resolve([]),
          Models.AgentScriptVersion ? Models.AgentScriptVersion.find({}).sort({ versionNumber: -1 }).limit(12).select('-sarvamSyncMeta.authoringBundle -sourceImport.rawText').lean() : Promise.resolve([]),
          Models.ScriptAuditLog ? Models.ScriptAuditLog.find({}).sort({ timestamp: -1 }).limit(300).lean() : Promise.resolve([]),
          Models.PlatformSettings.findOne({ key: 'default' }).lean()
        ]);

        state = {
          ...(state || {}),
          users: users.map(stripMongoMeta),
          agents: agents.map(stripMongoMeta),
          knowledge: knowledge.map(stripMongoMeta),
          customers: customers.map((d) => normalizeDocTimestamps('customers', stripMongoMeta(d))),
          leads: leads.map((d) => normalizeDocTimestamps('leads', stripMongoMeta(d))),
          calls: calls
            .map((d) => normalizeDocTimestamps('calls', stripMongoMeta(d)))
            .sort((a, b) => parseUtcEpochMs(b.startedAt || b.createdAt, 0) - parseUtcEpochMs(a.startedAt || a.createdAt, 0)),
          transcripts: transcripts.map((d) => normalizeDocTimestamps('transcripts', stripMongoMeta(d))),
          recordings: recordings.map((d) => normalizeDocTimestamps('recordings', stripMongoMeta(d))),
          appointments: appointments.map((d) => normalizeDocTimestamps('appointments', stripMongoMeta(d))),
          agentMemories: agentMemories.map((d) => normalizeDocTimestamps('agentMemories', stripMongoMeta(d))),
          callEvents: callEvents.map((d) => normalizeDocTimestamps('callEvents', stripMongoMeta(d))),
          campaigns: campaigns.map(stripMongoMeta),
          campaignQueue: campaignQueue.map(stripMongoMeta),
          activities: activities.map((d) => normalizeDocTimestamps('activities', stripMongoMeta(d))),
          promptProposals: promptProposals.map(stripMongoMeta),
          transfers: transfers
            .map((d) => normalizeDocTimestamps('transfers', stripMongoMeta(d)))
            .sort((a, b) => parseUtcEpochMs(b.transferAttemptedAt || b.createdAt, 0) - parseUtcEpochMs(a.transferAttemptedAt || a.createdAt, 0)),
          callSummaries: callSummaries.map((d) => normalizeDocTimestamps('callSummaries', stripMongoMeta(d))),
          scriptVersions: scriptVersions.map(stripMongoMeta),
          scriptAudits: scriptAudits.map(stripMongoMeta),
          settings: settingsDoc ? stripMongoMeta(settingsDoc) : (state?.settings || {}),
          pendingMongoSyncIds: []
        };

        await writeStateToLocalFile(state);
  return {
          synced: true,
          backedUpAt: lastLocalBackupAt,
          callsCount: state.calls.length,
          leadsCount: state.leads.length,
          customersCount: state.customers.length,
          summariesCount: state.callSummaries.length
        };
      } catch {
  return { synced: false };
      } finally {
        snapshotInFlight = null;
      }
    })();

    return snapshotInFlight;
  };

  const scheduleLocalStateFlush = () => {
    if (!canMirrorMongoToLocal() || mirrorTimer) return;
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      if (state) {
        writeStateToLocalFile(state).catch(() => { });
      }
    }, 2000);
    if (typeof mirrorTimer.unref === 'function') {
      mirrorTimer.unref();
    }
  };

  const mirrorDocToLocalBackup = (key, idField, doc, action = 'upsert') => {
    if (!canMirrorMongoToLocal() || !state || !Array.isArray(state[key])) return;
    if (action === 'remove') {
      state[key] = state[key].filter((item) => item?.[idField] !== doc);
      scheduleLocalStateFlush();
      return;
    }
    if (!doc || !doc[idField]) return;
    const idx = state[key].findIndex((item) => item?.[idField] === doc[idField]);
    if (idx === -1) {
      state[key].unshift(doc);
    } else {
      state[key][idx] = { ...state[key][idx], ...doc };
    }
    scheduleLocalStateFlush();
  };

  const scheduleMirrorMongoToLocalBackup = () => {
    if (!canMirrorMongoToLocal()) return;
    exportMongoSnapshotToLocalBackup().catch(() => { });
  };

  const normalizeMongoTimestampsInDb = async () => {
    if (readyStateFn() !== 1 || options.models) return { updatedCalls: 0, updatedCustomers: 0, updatedTransfers: 0 };
    let updatedCalls = 0;
    let updatedCustomers = 0;
    let updatedTransfers = 0;
    try {
      const rawCalls = await Models.CallRecord.find({}, { callId: 1, startedAt: 1, endedAt: 1 }).lean();
      for (const c of rawCalls) {
        const normStart = c.startedAt ? normalizeUtcIsoTimestamp(c.startedAt, c.startedAt) : '';
        const normEnd = c.endedAt ? normalizeUtcIsoTimestamp(c.endedAt, c.endedAt) : '';
        if ((normStart && normStart !== c.startedAt) || (normEnd && normEnd !== c.endedAt)) {
          await Models.CallRecord.updateOne(
            { callId: c.callId },
            {
              $set: {
                ...(normStart ? { startedAt: normStart } : {}),
                ...(normEnd ? { endedAt: normEnd } : {})
              }
            }
          );
          updatedCalls += 1;
        }
      }
      const rawCusts = await Models.Customer.find({}, { customerId: 1, lastCallAt: 1 }).lean();
      for (const cust of rawCusts) {
        const normLast = cust.lastCallAt ? normalizeUtcIsoTimestamp(cust.lastCallAt, cust.lastCallAt) : '';
        if (normLast && normLast !== cust.lastCallAt) {
          await Models.Customer.updateOne({ customerId: cust.customerId }, { $set: { lastCallAt: normLast } });
          updatedCustomers += 1;
        }
      }
      if (Models.CallTransfer) {
        const rawTransfers = await Models.CallTransfer.find({}, { transferId: 1, transferAttemptedAt: 1, transferConnectedAt: 1, transferEndedAt: 1 }).lean();
        for (const tr of rawTransfers) {
          const normAtt = tr.transferAttemptedAt ? normalizeUtcIsoTimestamp(tr.transferAttemptedAt, tr.transferAttemptedAt) : '';
          const normConn = tr.transferConnectedAt ? normalizeUtcIsoTimestamp(tr.transferConnectedAt, tr.transferConnectedAt) : '';
          const normEnd = tr.transferEndedAt ? normalizeUtcIsoTimestamp(tr.transferEndedAt, tr.transferEndedAt) : '';
          if (
            (normAtt && normAtt !== tr.transferAttemptedAt) ||
            (normConn && normConn !== tr.transferConnectedAt) ||
            (normEnd && normEnd !== tr.transferEndedAt)
          ) {
            await Models.CallTransfer.updateOne(
              { transferId: tr.transferId },
              {
                $set: {
                  ...(normAtt ? { transferAttemptedAt: normAtt } : {}),
                  ...(normConn ? { transferConnectedAt: normConn } : {}),
                  ...(normEnd ? { transferEndedAt: normEnd } : {})
                }
              }
            );
            updatedTransfers += 1;
          }
        }
      }
    } catch {
      // non-fatal timestamp normalization
    }
  return { updatedCalls, updatedCustomers, updatedTransfers };
  };

  const writeScriptBackupSnapshot = async (reason = 'revision') => {
    if (!state) return null;
    try {
      await fs.mkdir(scriptBackupDir, { recursive: true });
      const snapshotPayload = {
        backedUpAt: nowIso(),
        reason,
        mode,
        pendingMongoSyncIds: Array.isArray(state.pendingMongoSyncIds) ? state.pendingMongoSyncIds : [],
        agents: (state.agents || []).map((a) => ({
          agentId: a.agentId,
          name: a.name,
          inboundGreeting: a.inboundGreeting,
          outboundGreeting: a.outboundGreeting,
          systemPrompt: a.systemPrompt,
          pronunciations: a.pronunciations || null,
          updatedAt: a.updatedAt
        })),
        scriptVersions: state.scriptVersions || [],
        scriptAudits: (state.scriptAudits || []).slice(0, 100)
      };
      const serialized = JSON.stringify(snapshotPayload, null, 2);
      const latestPath = path.join(scriptBackupDir, 'script-revisions-latest.json');
      const tmpLatest = `${latestPath}.${process.pid}.tmp`;
      await fs.writeFile(tmpLatest, serialized, 'utf8');
      await fs.rename(tmpLatest, latestPath);

      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const stampedPath = path.join(scriptBackupDir, `script-revisions-${stamp}.json`);
      await fs.writeFile(stampedPath, serialized, 'utf8');
      lastLocalBackupAt = snapshotPayload.backedUpAt;

      const entries = (await fs.readdir(scriptBackupDir))
        .filter((f) => f.startsWith('script-revisions-20') && f.endsWith('.json'))
        .sort();
      if (entries.length > 15) {
        await Promise.all(
          entries.slice(0, entries.length - 15).map((oldName) =>
            fs.unlink(path.join(scriptBackupDir, oldName)).catch(() => { })
          )
        );
      }
      return latestPath;
    } catch (err) {
      lastPersistenceError = err?.message || 'Script revision backup write failed.';
      return null;
    }
  };

  const ensureLocalStateLoaded = async () => {
    if (state) return state;
    try {
      const raw = await fs.readFile(dataFilePath, 'utf8');
      state = JSON.parse(raw);
    } catch {
      state = createSeedData(config);
      if (!persistenceOverrideError) await persistLocal();
    }
    const defaults = createSeedData(config);
    let schemaExtended = false;
    for (const key of Object.keys(defaults)) {
      if (state[key] === undefined) {
        state[key] = defaults[key];
        schemaExtended = true;
      }
    }
    if (!Array.isArray(state.scriptAudits)) {
      state.scriptAudits = [];
      schemaExtended = true;
    }
    if (!Array.isArray(state.pendingMongoSyncIds)) {
      state.pendingMongoSyncIds = [];
      schemaExtended = true;
    }
    if (schemaExtended && !persistenceOverrideError) await persistLocal();
    if (!lastLocalBackupAt) {
      try {
        const latestPath = path.join(scriptBackupDir, 'script-revisions-latest.json');
        const snapRaw = await fs.readFile(latestPath, 'utf8');
        const snap = JSON.parse(snapRaw);
        if (snap?.backedUpAt) lastLocalBackupAt = String(snap.backedUpAt);
      } catch {
        // Seed initial safety backup on cold start when script revisions already exist
        if (Array.isArray(state.scriptVersions) && state.scriptVersions.length > 0 && !persistenceOverrideError) {
          await writeScriptBackupSnapshot('startup_baseline');
        }
      }
    }
    return state;
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    mongoDiagnostics.autoReconnectActive = false;
  };

  const syncLocalAndSeedMongo = async () => {
    await writeLock;
    const hasDiskFile = await fileExists(dataFilePath);
    if (!options.skipLocalToMongoSync && (state || hasDiskFile)) {
      let snapshot = state;
      if (!snapshot && hasDiskFile) {
        try {
          snapshot = JSON.parse(await fs.readFile(dataFilePath, 'utf8'));
        } catch {
          snapshot = null;
        }
      }
      if (snapshot) {
        const policy = resolveCallingIsolationPolicy(config);
        const filteredSnapshot = policy.strictIsolation ? filterSnapshotForPolicy(snapshot, policy) : snapshot;
        const activeCountFilter = policy.strictIsolation
          ? { isSample: { $ne: true }, archived: { $ne: true } }
          : {};
        const [leadCount, callCount] = await Promise.all([
          Models.Lead.countDocuments(activeCountFilter),
          Models.CallRecord.countDocuments(activeCountFilter)
        ]);
        const mongoIsFresh = leadCount === 0 && callCount === 0;
        const isInMemoryTest = Boolean(options.models || options.connectFn || config.isTest);
        const localCallsLen = Array.isArray(filteredSnapshot.calls)
          ? filteredSnapshot.calls.filter((c) => !c.isSample && !c.archived).length
          : 0;
        const localLeadsLen = Array.isArray(filteredSnapshot.leads)
          ? filteredSnapshot.leads.filter((l) => !l.isSample && !l.archived).length
          : 0;
        const hasPendingSync = Array.isArray(snapshot.pendingMongoSyncIds) && snapshot.pendingMongoSyncIds.length > 0;
        const alreadySynchronized =
          !isInMemoryTest &&
          !mongoIsFresh &&
          !hasPendingSync &&
          callCount >= localCallsLen &&
          leadCount >= localLeadsLen;

        if (!alreadySynchronized) {
          await normalizeMongoTimestampsInDb();
          const mig = await migrateLocalJsonWithBackupAndVerify({
            localFilePath: dataFilePath,
            state: filteredSnapshot,
            useExistingConnection: true,
            includeSample: mongoIsFresh && !config.skipSampleSeed && !policy.strictIsolation,
            dryRun: false,
            models: Models
          });
          mongoDiagnostics.migration = {
            checkedAt: nowIso(),
            migrationNeeded: Boolean(mig.migrationNeeded),
            pendingInserts: mig.pendingInserts || 0,
            pendingChanges: mig.pendingChanges ?? mig.pendingInserts ?? 0,
            totalInserted: countMigrationTotalInserts(mig.report),
            totalChanged: countMigrationTotalChanges(mig.report),
            backupPath: mig.backup?.backupPath || '',
            verified: Boolean(mig.verification?.allVerified),
            counts: mig.verification?.counts || {}
          };
        } else {
          mongoDiagnostics.migration = {
            checkedAt: nowIso(),
            migrationNeeded: false,
            pendingInserts: 0,
            pendingChanges: 0,
            totalInserted: 0,
            totalChanged: 0,
            backupPath: '',
            verified: true,
            counts: { calls: callCount, leads: leadCount }
          };
        }
        if (state && Array.isArray(state.pendingMongoSyncIds)) {
          state.pendingMongoSyncIds = [];
        }
      }
    }

    const seed = createSeedData(config);
    const policy = resolveCallingIsolationPolicy(config);
    if ((await Models.Agent.countDocuments()) === 0) await Models.Agent.insertMany(seed.agents);
    if ((await Models.AgentScriptVersion.countDocuments()) === 0 && seed.scriptVersions?.length) {
      await Models.AgentScriptVersion.insertMany(seed.scriptVersions);
    }
    if ((await Models.KnowledgeItem.countDocuments()) === 0) await Models.KnowledgeItem.insertMany(seed.knowledge);
    if ((await Models.PlatformSettings.countDocuments()) === 0) await Models.PlatformSettings.create(seed.settings);
    if (
      (await Models.Lead.countDocuments()) === 0 &&
      !options.skipSampleSeed &&
      !config.skipSampleSeed &&
      !policy.strictIsolation &&
      seed.leads.length > 0
    ) {
      await Models.Lead.insertMany(seed.leads);
      if (seed.calls.length) await Models.CallRecord.insertMany(seed.calls);
      if (seed.appointments.length) await Models.Appointment.insertMany(seed.appointments);
      if (seed.campaigns.length) await Models.Campaign.insertMany(seed.campaigns);
      if (seed.activities.length) await Models.ActivityLog.insertMany(seed.activities);
    }
  };

  let scheduleReconnect = () => { };

  const connectAndVerifyMongo = async ({ reason = 'startup', timeoutMs } = {}) => {
    if (!mongoEnabled) {
  return { ok: false, mode: 'local-json' };
    }
    if (connectPromise) {
      return connectPromise;
    }

    connectPromise = (async () => {
      mongoDiagnostics.lastAttemptAt = nowIso();
      if (reason !== 'startup') {
        mongoDiagnostics.reconnectAttempts += 1;
      }
      try {
        if (readyStateFn() !== 1) {
          const selectionTimeout = Number(timeoutMs || options.serverSelectionTimeoutMS || 8000);
          await connectFn(config.mongodbUri, {
            serverSelectionTimeoutMS: selectionTimeout,
            connectTimeoutMS: selectionTimeout,
            socketTimeoutMS: 8000,
            heartbeatFrequencyMS: 10000,
            maxPoolSize: 8,
            family: 4
          });
        }

        const pingRes = await pingFn(mongoose.connection, {
          timeoutMs: 8000,
          readProbe: () => Models.PlatformSettings.countDocuments(),
          ...(canRunNativeWriteReadProbe() ? { writeReadProbe: runSafeWriteReadProbe } : {})
        });
        if (!pingRes?.ok) {
          throw pingRes?.error || new Error('MongoDB admin ping verification failed.');
        }

        // Once MongoDB has passed its live health check, allow migrations and writes.
        persistenceOverrideError = '';
        await syncLocalAndSeedMongo();

        const ts = nowIso();
        mode = 'mongodb';
        mongoVerified = true;
        mongoPingOk = true;
        mongoError = '';
        lastMongoWriteAt = lastMongoWriteAt || ts;
        reconnectDelayMs = Math.max(2000, Number(options.reconnectIntervalMs || 15000));
        mongoDiagnostics = {
          ...mongoDiagnostics,
          category: 'connected',
          summary: 'Connected to MongoDB and verified via live database ping and read/write probe.',
          actionHint: '',
          networkOrWhitelistLikely: false,
          detail: '',
          databaseName: pingRes.databaseName || targetSummary.databaseName,
          lastVerifiedAt: ts,
          lastPingAt: ts,
          lastPingLatencyMs: pingRes.latencyMs,
          writeReadVerified: Boolean(pingRes.writeReadOk || !canRunNativeWriteReadProbe()),
          lastWriteReadAt: pingRes.writeReadOk ? ts : mongoDiagnostics.lastWriteReadAt
        };
        clearReconnectTimer();
        lastLocalBackupAt = lastLocalBackupAt || ts;
        if (mongoDiagnostics.migration?.migrationNeeded) {
          scheduleMirrorMongoToLocalBackup();
        }
  return { ok: true, mode: 'mongodb', pingLatencyMs: pingRes.latencyMs };
      } catch (err) {
        const currentReady = readyStateFn();
        if (currentReady !== 0 && currentReady !== 1 && !options.connectFn) {
          await mongoose.disconnect().catch(() => { });
        }
        const classified = classifyMongoError(err, config.mongodbUri);
        mode = 'local-json';
        if (config.isProd) persistenceOverrideError = productionPersistenceMessage;
        mongoVerified = false;
        mongoPingOk = false;
        mongoError = classified.summary;
        mongoDiagnostics = {
          ...mongoDiagnostics,
          category: classified.category,
          summary: classified.summary,
          actionHint: classified.actionHint,
          networkOrWhitelistLikely: classified.networkOrWhitelistLikely,
          detail: classified.detail,
          writeReadVerified: false
        };
        await ensureLocalStateLoaded();
        if (reason === 'startup' || !mongoError) {
          console.warn(`MongoDB connection failed [${classified.category}] (${classified.summary}); using local JSON backup store.`);
        }
        scheduleReconnect();
  return { ok: false, mode: 'local-json', error: classified.summary, category: classified.category };
      } finally {
        connectPromise = null;
      }
    })();

    return connectPromise;
  };

  scheduleReconnect = () => {
    if (closing || !mongoEnabled || options.disableAutoReconnect || reconnectTimer) {
      return;
    }
    mongoDiagnostics.autoReconnectActive = true;
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      mongoDiagnostics.autoReconnectActive = false;
      if (closing || mode === 'mongodb') return;
      const res = await connectAndVerifyMongo({ reason: 'auto_reconnect', timeoutMs: 5000 });
      if (!res.ok) {
        reconnectDelayMs = Math.min(60000, Math.round(reconnectDelayMs * 1.5));
      }
    }, reconnectDelayMs);
    if (typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref();
    }
  };

  const onMongoDisconnected = () => {
    if (closing) return;
    mode = 'local-json';
    if (config.isProd) persistenceOverrideError = productionPersistenceMessage;
    mongoVerified = false;
    mongoPingOk = false;
    mongoError = mongoDiagnostics.summary && mongoDiagnostics.category !== 'connected'
      ? mongoDiagnostics.summary
      : 'MongoDB connection disconnected unexpectedly.';
    mongoDiagnostics = {
      ...mongoDiagnostics,
      category: mongoDiagnostics.category === 'connected' ? 'disconnected' : mongoDiagnostics.category,
      summary: mongoError,
      actionHint: mongoDiagnostics.actionHint || 'Checking automatic reconnection to MongoDB Atlas.'
    };
    ensureLocalStateLoaded().catch(() => { });
    scheduleReconnect();
  };

  const onMongoError = (err) => {
    if (closing) return;
    const classified = classifyMongoError(err, config.mongodbUri);
    mongoVerified = false;
    mongoPingOk = false;
    mongoError = classified.summary;
    mongoDiagnostics = {
      ...mongoDiagnostics,
      category: classified.category,
      summary: classified.summary,
      actionHint: classified.actionHint,
      networkOrWhitelistLikely: classified.networkOrWhitelistLikely,
      detail: classified.detail
    };
  };

  const onMongoReconnected = () => {
    if (closing) return;
    connectAndVerifyMongo({ reason: 'mongoose_reconnected' }).catch(() => { });
  };

  const seedInitialAdminIfNeeded = async () => {
    const adminEmail = String(config?.initialAdminEmail || '').trim().toLowerCase();
    const adminPassword = String(config?.initialAdminPassword || '');
    if (!adminEmail || adminPassword.length < 8) return { seeded: false };

    const adminName = String(config?.initialAdminName || '').trim() || 'M2W Realty Admin';
    if (config.isProd && mode !== 'mongodb') {
  return { seeded: false, mode: 'local-json', reason: 'Production admin seeding requires MongoDB.' };
    }
    if (mode === 'mongodb') {
      const count = await Models.User.countDocuments();
      if (count > 0) return { seeded: false };
      const existing = await Models.User.findOne({ email: adminEmail }).lean();
      if (existing) return { seeded: false };
      const ts = nowIso();
      const passwordHash = await bcrypt.hash(adminPassword, 10);
      await Models.User.create({
        userId: `usr-${randomUUID().slice(0, 8)}`,
        name: adminName,
        email: adminEmail,
        role: 'admin',
        passwordHash,
        createdAt: ts,
        updatedAt: ts
      });
  return { seeded: true, email: adminEmail, mode: 'mongodb' };
    }

    await ensureLocalStateLoaded();
    if ((state.users || []).length > 0) return { seeded: false };
    const ts = nowIso();
    const passwordHash = await bcrypt.hash(adminPassword, 10);
    state.users.push({
      userId: `usr-${randomUUID().slice(0, 8)}`,
      name: adminName,
      email: adminEmail,
      role: 'admin',
      passwordHash,
      createdAt: ts,
      updatedAt: ts
    });
    await persistLocal();
  return { seeded: true, email: adminEmail, mode: 'local-json' };
  };

  let initialConnectSettled = !mongoEnabled;
  let initialConnectPromise = Promise.resolve({ ok: false, mode: 'local-json' });

  if (mongoEnabled) {
    mongoose.connection.on('disconnected', onMongoDisconnected);
    mongoose.connection.on('error', onMongoError);
    mongoose.connection.on('reconnected', onMongoReconnected);
    if (options.deferInitialConnect) {
      await ensureLocalStateLoaded();
      const startupTimeoutMs = Number(options.startupTimeoutMs || (config.isProd ? 5000 : 2500));
      initialConnectPromise = connectAndVerifyMongo({ reason: 'startup', timeoutMs: startupTimeoutMs })
        .then(async (res) => {
          await seedInitialAdminIfNeeded().catch(() => { });
          return res;
        })
        .catch(() => ({ ok: false, mode }))
        .finally(() => {
          initialConnectSettled = true;
        });
    } else {
      await connectAndVerifyMongo({ reason: 'startup' });
      await seedInitialAdminIfNeeded();
      initialConnectSettled = true;
      initialConnectPromise = Promise.resolve({ ok: mode === 'mongodb', mode });
    }
  } else {
    await ensureLocalStateLoaded();
    await seedInitialAdminIfNeeded();
  }

  const logActivity = async ({ type, title, detail = '', entityId = '', isSample = false }) => {
    const entry = {
      activityId: `act-${randomUUID().slice(0, 8)}`,
      type,
      title,
      detail,
      entityId,
      isSample,
      createdAt: nowIso()
    };
    if (mode === 'mongodb') {
      await Models.ActivityLog.create(entry);
    } else {
      state.activities.unshift(entry);
      state.activities = state.activities.slice(0, 200);
      await persistLocal();
    }
    return entry;
  };

  // Helper to abstract simple CRUD across Mongo and local JSON store
  const sortItemsDesc = (items, sortField) => {
    return [...items].sort((a, b) => {
      const aVal = a?.[sortField] ?? a?.createdAt ?? '';
      const bVal = b?.[sortField] ?? b?.createdAt ?? '';
      const aEpoch = parseUtcEpochMs(aVal, NaN);
      const bEpoch = parseUtcEpochMs(bVal, NaN);
      if (Number.isFinite(aEpoch) && Number.isFinite(bEpoch) && aEpoch !== bEpoch) {
        return bEpoch - aEpoch;
      }
      return String(bVal || '').localeCompare(String(aVal || ''));
    });
  };

  const collectionReadCache = new Map();
  const collectionInFlight = new Map();
  const canUseReadCache = () =>
    Boolean(!options.models && !options.connectFn && !config.isTest && mode === 'mongodb' && readyStateFn() === 1);

  const invalidateCollectionCache = (key) => {
    for (const cacheKey of collectionReadCache.keys()) {
      if (cacheKey.startsWith(`${key}:`)) {
        collectionReadCache.delete(cacheKey);
      }
    }
    for (const flightKey of collectionInFlight.keys()) {
      if (flightKey.startsWith(`${key}:`)) {
        collectionInFlight.delete(flightKey);
      }
    }
  };

  const MAX_LIST_LIMITS = {
    callEvents: 250,
    activities: 250,
    scriptAudits: 250,
    scriptVersions: 40
  };

  const listFromLocalState = (key, filter = {}, sortField = 'createdAt') => {
    const filtered = (state?.[key] || [])
      .filter((item) => Object.entries(filter).every(([k, v]) => item[k] === v))
      .map((item) => normalizeDocTimestamps(key, item));
    return sortItemsDesc(filtered, sortField);
  };

  const col = (key, Model, idField) => ({
    async list(filter = {}, sortField = 'createdAt') {
      if (mode === 'mongodb') {
        const cacheKey = `${key}:${sortField}:${JSON.stringify(filter)}`;
        if (canUseReadCache()) {
          const cached = collectionReadCache.get(cacheKey);
          const ttlMs = (key === 'scriptVersions' || key === 'knowledge') ? 30_000 : 4000;
          if (cached && Date.now() - cached.at < ttlMs) {
            return cached.items;
          }
          if (collectionInFlight.has(cacheKey)) {
            return collectionInFlight.get(cacheKey);
          }
        }
        const fetchPromise = (async () => {
          try {
            let query = Model.find(filter).sort({ [sortField]: -1 });
            if (key === 'scriptVersions' && typeof query.select === 'function') {
              query = query.select('-sarvamSyncMeta.authoringBundle -sourceImport.rawText');
            }
            const maxLimit = MAX_LIST_LIMITS[key];
            if (maxLimit && typeof query.limit === 'function') {
              query = query.limit(maxLimit);
            }
            const docs = await query.lean();
            const normalized = docs.map((d) => normalizeDocTimestamps(key, stripMongoMeta(d)));
            const sorted = sortItemsDesc(normalized, sortField);
            if (canUseReadCache()) {
              collectionReadCache.set(cacheKey, { at: Date.now(), items: sorted });
            }
            return sorted;
          } catch (err) {
            if (!options.models && !options.connectFn && !config.isTest && state && Array.isArray(state[key])) {
              return listFromLocalState(key, filter, sortField);
            }
            throw err;
          }
        })().finally(() => {
          collectionInFlight.delete(cacheKey);
        });
        if (canUseReadCache()) {
          collectionInFlight.set(cacheKey, fetchPromise);
        }
        return fetchPromise;
      }
      return listFromLocalState(key, filter, sortField);
    },
    async get(id) {
      if (mode === 'mongodb') {
        try {
          return normalizeDocTimestamps(key, stripMongoMeta(await Model.findOne({ [idField]: id }).lean()));
        } catch (err) {
          if (!options.models && !options.connectFn && !config.isTest && state && Array.isArray(state[key])) {
            const found = (state[key] || []).find((item) => item[idField] === id) || null;
            return found ? normalizeDocTimestamps(key, found) : null;
          }
          throw err;
        }
      }
      const found = (state[key] || []).find((item) => item[idField] === id) || null;
      return found ? normalizeDocTimestamps(key, found) : null;
    },
    async create(payload) {
      const ts = nowIso();
      const doc = normalizeDocTimestamps(key, {
        ...payload,
        createdAt: payload.createdAt || ts,
        updatedAt: ts
      });
      if (mode === 'mongodb') {
        const created = normalizeDocTimestamps(key, stripMongoMeta(await Model.create(doc)));
        lastMongoWriteAt = ts;
        invalidateCollectionCache(key);
        mirrorDocToLocalBackup(key, idField, created, 'upsert');
        return created;
      }
      state[key].unshift(doc);
      await persistLocal();
      return doc;
    },
    async update(id, patch) {
      const ts = nowIso();
      const normalizedPatch = normalizeDocTimestamps(key, { ...patch, updatedAt: ts });
      if (mode === 'mongodb') {
        const updated = normalizeDocTimestamps(
          key,
          stripMongoMeta(await Model.findOneAndUpdate({ [idField]: id }, normalizedPatch, { returnDocument: 'after' }).lean())
        );
        lastMongoWriteAt = ts;
        invalidateCollectionCache(key);
        mirrorDocToLocalBackup(key, idField, updated, 'upsert');
        return updated;
      }
      const idx = state[key].findIndex((item) => item[idField] === id);
      if (idx === -1) return null;
      state[key][idx] = normalizeDocTimestamps(key, { ...state[key][idx], ...normalizedPatch });
      await persistLocal();
      return state[key][idx];
    },
    async remove(id) {
      if (mode === 'mongodb') {
        const res = await Model.deleteOne({ [idField]: id });
        if (res.deletedCount > 0) {
          lastMongoWriteAt = nowIso();
          invalidateCollectionCache(key);
          mirrorDocToLocalBackup(key, idField, id, 'remove');
        }
        return res.deletedCount > 0;
      }
      const before = state[key].length;
      state[key] = state[key].filter((item) => item[idField] !== id);
      if (state[key].length !== before) await persistLocal();
      return state[key].length !== before;
    }
  });

  const usersCol = col('users', Models.User, 'userId');
  const agentsCol = col('agents', Models.Agent, 'agentId');
  const kbCol = col('knowledge', Models.KnowledgeItem, 'itemId');
  const customersCol = col('customers', Models.Customer, 'customerId');
  const leadsCol = col('leads', Models.Lead, 'leadId');
  const callsCol = col('calls', Models.CallRecord, 'callId');
  const summariesCol = col('callSummaries', Models.CallSummary, 'summaryId');
  const transcriptsCol = col('transcripts', Models.Transcript, 'transcriptId');
  const recordingsCol = col('recordings', Models.Recording, 'recordingId');
  const apptsCol = col('appointments', Models.Appointment, 'appointmentId');
  const memoriesCol = col('agentMemories', Models.AgentMemory, 'memoryId');
  const eventsCol = col('callEvents', Models.CallEvent, 'eventId');
  const campaignsCol = col('campaigns', Models.Campaign, 'campaignId');
  const queueCol = col('campaignQueue', Models.CampaignQueueItem, 'itemId');
  const proposalsCol = col('promptProposals', Models.PromptProposal, 'proposalId');
  const scriptVersionsCol = col('scriptVersions', Models.AgentScriptVersion, 'versionId');
  const scriptAuditsCol = Models.ScriptAuditLog ? col('scriptAudits', Models.ScriptAuditLog, 'auditId') : null;
  const transfersCol = col('transfers', Models.CallTransfer, 'transferId');

  const cleanOptionalTransferKeys = (doc) => {
    const next = cleanOptionalInteractionId(doc);
    if (!next.idempotencyKey || !String(next.idempotencyKey).trim()) {
      delete next.idempotencyKey;
    } else {
      next.idempotencyKey = String(next.idempotencyKey).trim();
    }
    return next;
  };

  const buildModeSnapshot = () => {
    const connected =
      mode === 'mongodb' &&
      mongoVerified &&
      mongoPingOk &&
      Boolean(mongoDiagnostics.writeReadVerified) &&
      readyStateFn() === 1;
    const effectiveMode = connected ? 'mongodb' : 'local-json';
  return {
      mode: effectiveMode,
      verified: connected,
      pingOk: connected,
      mongoError: connected ? '' : mongoError,
      errorCategory: connected ? 'connected' : mongoDiagnostics.category,
      summary: connected ? 'Database: MongoDB Connected' : mongoDiagnostics.summary,
      actionHint: connected ? '' : mongoDiagnostics.actionHint,
      networkOrWhitelistLikely: connected ? false : Boolean(mongoDiagnostics.networkOrWhitelistLikely),
      detail: connected ? '' : mongoDiagnostics.detail,
      targetHost: mongoDiagnostics.targetHost,
      databaseName: mongoDiagnostics.databaseName,
      lastAttemptAt: mongoDiagnostics.lastAttemptAt,
      lastVerifiedAt: mongoDiagnostics.lastVerifiedAt,
      lastPingAt: mongoDiagnostics.lastPingAt,
      lastPingLatencyMs: mongoDiagnostics.lastPingLatencyMs,
      writeReadVerified: connected ? Boolean(mongoDiagnostics.writeReadVerified) : false,
      lastWriteReadAt: mongoDiagnostics.lastWriteReadAt || '',
      lastMongoWriteAt: lastMongoWriteAt || mongoDiagnostics.lastWriteReadAt || mongoDiagnostics.lastVerifiedAt || '',
      reconnectAttempts: mongoDiagnostics.reconnectAttempts,
      autoReconnectActive: mongoDiagnostics.autoReconnectActive,
      migration: mongoDiagnostics.migration,
      persistentToCloud: connected,
      lastLocalBackupAt,
      lastPersistenceError,
      pendingCloudSyncCount: Array.isArray(state?.pendingMongoSyncIds) ? state.pendingMongoSyncIds.length : 0,
      message: connected
        ? 'Connected to MongoDB Cloud Database'
        : `Using local backup storage (${mongoError || mongoDiagnostics.summary || 'MongoDB unavailable'})`
    };
  };

  const verifyPersistenceWritable = async () => {
    if (persistenceOverrideError) {
      lastPersistenceError = persistenceOverrideError;
  return { ok: false, error: persistenceOverrideError, code: 'PERSISTENCE_UNAVAILABLE' };
    }
    if (typeof options.persistenceHealthCheck === 'function') {
      const custom = await options.persistenceHealthCheck({ mode, dataFilePath });
      if (custom && custom.ok === false) {
        lastPersistenceError = custom.error || 'Storage health check failed.';
  return { ok: false, error: lastPersistenceError, code: 'PERSISTENCE_UNAVAILABLE' };
      }
    }
    if (mode === 'mongodb') {
      const pingRes = await pingFn(mongoose.connection, {
        timeoutMs: 3000,
        readProbe: () => Models.PlatformSettings.countDocuments()
      });
      if (!pingRes?.ok) {
        const msg = pingRes?.error?.message || 'MongoDB write readiness check failed.';
        lastPersistenceError = msg;
  return { ok: false, error: msg, code: 'PERSISTENCE_UNAVAILABLE' };
      }
      lastPersistenceError = '';
  return { ok: true, mode: 'mongodb' };
    }
    try {
      await ensureLocalStateLoaded();
      await fs.mkdir(path.dirname(dataFilePath), { recursive: true });
      const probePath = `${dataFilePath}.${process.pid}.writecheck`;
      await fs.writeFile(probePath, 'ok', 'utf8');
      await fs.unlink(probePath).catch(() => { });
      lastPersistenceError = '';
  return { ok: true, mode: 'local-json', backupDir: scriptBackupDir };
    } catch (err) {
      lastPersistenceError = err?.message || 'Local persistent storage is not writable.';
  return { ok: false, error: lastPersistenceError, code: 'PERSISTENCE_UNAVAILABLE' };
    }
  };
  const getIsolationPolicy = () => resolveCallingIsolationPolicy(config);
  const getIsolationContext = async () => {
    const policy = getIsolationPolicy();
    if (!policy.strictIsolation) {
      return { policy, sets: null, eligibleCalls: [] };
    }
    const allCalls = await callsCol.list({}, 'startedAt');
    const eligibleCalls = allCalls.filter((c) => isEligibleCallRecord(c, policy));
    return {
      policy,
      eligibleCalls,
      sets: buildEligibleCallLookupSets(eligibleCalls)
    };
  };
  const getExtendedIsolationSets = async () => {
    const { policy, sets, eligibleCalls } = await getIsolationContext();
    if (!policy.strictIsolation) return { policy, sets: null, eligibleCalls };
    const [rawCustomers, rawLeads] = await Promise.all([
      customersCol.list({}, 'updatedAt'),
      leadsCol.list({}, 'updatedAt')
    ]);
    for (const c of rawCustomers) {
      if (isEligibleCustomerForPolicy(c, sets, policy)) {
        if (c.customerId) sets.customerIds.add(c.customerId);
        const p = normalizePhoneNumber(c.normalizedPhone || c.phone || '');
        if (p) sets.normalizedPhones.add(p);
      }
    }
    for (const l of rawLeads) {
      if (isEligibleLeadForPolicy(l, sets, policy)) {
        if (l.leadId) sets.leadIds.add(l.leadId);
        const p = normalizePhoneNumber(l.normalizedPhone || l.phone || '');
        if (p) sets.normalizedPhones.add(p);
      }
    }
    return { policy, sets, eligibleCalls };
  };

  return {
    getMode: () => buildModeSnapshot(),
    verifyPersistenceWritable,
    setPersistenceFailureSimulation: (message = '') => {
      persistenceOverrideError = String(message || '').trim();
    },
    isInitialConnectSettled: () => initialConnectSettled,
    waitUntilReady: () => initialConnectPromise,

    async verifyHealth({ forcePing = false, attemptReconnect = false } = {}) {
      if ((attemptReconnect || readyStateFn() === 1) && mongoEnabled && (mode !== 'mongodb' || !mongoVerified || readyStateFn() !== 1)) {
        await connectAndVerifyMongo({ reason: 'manual_verify' });
        return buildModeSnapshot();
      }
      if (mode === 'mongodb' && mongoEnabled) {
        const recentPing = mongoPingOk && mongoDiagnostics.lastPingAt
          && (Date.now() - Date.parse(mongoDiagnostics.lastPingAt) < 20000);
        if (!forcePing && recentPing && readyStateFn() === 1) {
          return buildModeSnapshot();
        }
        let pingRes = await pingFn(mongoose.connection, {
          timeoutMs: 8000,
          readProbe: () => Models.PlatformSettings.countDocuments(),
          ...(forcePing && canRunNativeWriteReadProbe() ? { writeReadProbe: runSafeWriteReadProbe } : {})
        });
        if (!pingRes?.ok && !forcePing && readyStateFn() === 1) {
          pingRes = await pingFn(mongoose.connection, {
            timeoutMs: 8000,
            readProbe: () => Models.PlatformSettings.countDocuments()
          });
        }
        if (pingRes?.ok) {
          const ts = nowIso();
          mongoVerified = true;
          mongoPingOk = true;
          mongoError = '';
          mongoDiagnostics = {
            ...mongoDiagnostics,
            category: 'connected',
            summary: 'Connected to MongoDB and verified via live database ping and read/write probe.',
            actionHint: '',
            networkOrWhitelistLikely: false,
            detail: '',
            databaseName: pingRes.databaseName || mongoDiagnostics.databaseName,
            lastVerifiedAt: ts,
            lastPingAt: ts,
            lastPingLatencyMs: pingRes.latencyMs,
            writeReadVerified: pingRes.writeReadOk ? true : Boolean(mongoDiagnostics.writeReadVerified),
            lastWriteReadAt: pingRes.writeReadOk ? ts : mongoDiagnostics.lastWriteReadAt
          };
        } else {
          const classified = classifyMongoError(pingRes?.error, config.mongodbUri);
          mode = 'local-json';
          if (config.isProd) persistenceOverrideError = productionPersistenceMessage;
          mongoVerified = false;
          mongoPingOk = false;
          mongoError = classified.summary;
          mongoDiagnostics = {
            ...mongoDiagnostics,
            category: classified.category,
            summary: classified.summary,
            actionHint: classified.actionHint,
            networkOrWhitelistLikely: classified.networkOrWhitelistLikely,
            detail: classified.detail
          };
          await ensureLocalStateLoaded();
          scheduleReconnect();
        }
      }
      return buildModeSnapshot();
    },

    async reconnectMongo({ force = true } = {}) {
      if (!mongoEnabled) {
  return {
          ok: false,
          ...buildModeSnapshot()
        };
      }
      const res = await connectAndVerifyMongo({ reason: force ? 'manual_verify' : 'reconnect' });
  return {
        ok: Boolean(res.ok),
        ...buildModeSnapshot()
      };
    },

    exportMongoSnapshotToLocalBackup,

    async reconcileAndSyncStores() {
      if (mongoEnabled && (mode !== 'mongodb' || readyStateFn() !== 1)) {
        await connectAndVerifyMongo({ reason: 'reconcile', timeoutMs: 8000 });
      }
      if (mode === 'mongodb' && readyStateFn() === 1) {
        const tsNorm = await normalizeMongoTimestampsInDb();
        if (Array.isArray(state?.pendingMongoSyncIds) && state.pendingMongoSyncIds.length > 0) {
          await syncLocalAndSeedMongo();
        }
        const mirrorRes = await exportMongoSnapshotToLocalBackup();
  return {
          ok: true,
          mode: 'mongodb',
          timestampsNormalized: tsNorm,
          mirror: mirrorRes,
          migration: mongoDiagnostics.migration
        };
      }
      await ensureLocalStateLoaded();
      if (state) {
        for (const k of Object.keys(COLLECTION_TIMESTAMP_FIELDS)) {
          if (Array.isArray(state[k])) {
            state[k] = state[k].map((item) => normalizeDocTimestamps(k, item));
          }
        }
        await persistLocal();
      }
  return {
        ok: true,
        mode: 'local-json',
        lastLocalBackupAt
      };
    },

    async close() {
      closing = true;
      clearReconnectTimer();
      if (mirrorTimer) {
        clearTimeout(mirrorTimer);
        mirrorTimer = null;
      }
      await writeLock.catch(() => { });
      if (mongoEnabled) {
        mongoose.connection.off('disconnected', onMongoDisconnected);
        mongoose.connection.off('error', onMongoError);
        mongoose.connection.off('reconnected', onMongoReconnected);
        if (readyStateFn() !== 0 && !options.connectFn) {
          await mongoose.disconnect().catch(() => { });
        }
      }
    },

    // Users
    async countUsers() {
      if (mode === 'mongodb') return Models.User.countDocuments();
      return state.users.length;
    },
    async findUserByEmail(email) {
      const normalized = String(email || '').toLowerCase().trim();
      if (mode === 'mongodb') return stripMongoMeta(await Models.User.findOne({ email: normalized }).lean());
      return state.users.find((u) => u.email === normalized) || null;
    },
    async findUserById(userId) {
      return usersCol.get(userId);
    },
    async listUsers() {
      return usersCol.list({}, 'createdAt');
    },
    async createUser(user) {
      return usersCol.create({ ...user, email: user.email.toLowerCase().trim() });
    },
    async updateUser(userId, patch) {
      return usersCol.update(userId, patch);
    },
    async consumeAdminPasswordResetToken(tokenHash) {
      if (mode !== 'mongodb' || !tokenHash) return false;
      try {
        const consumed = await Models.AdminResetState.findOneAndUpdate(
          { key: 'admin-password-reset', consumedTokenHash: { $ne: tokenHash } },
          {
            $set: {
              key: 'admin-password-reset',
              consumedTokenHash: tokenHash,
              consumedAt: nowIso()
            }
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        ).lean();
        return Boolean(consumed);
      } catch (err) {
        if (err?.code === 11000) return false;
        throw err;
      }
    },

    // Agents
    async listAgents() {
      const list = await agentsCol.list({}, 'updatedAt');
      const hasDefault = list.some((agent) => Boolean(agent?.isDefault));
      return list.map((agent) => ({
        ...agent,
        isDefault: hasDefault ? Boolean(agent?.isDefault) : agent?.agentId === 'agent-bambora-sales',
        pronunciations: resolveAgentPronunciations(agent?.pronunciations)
      }));
    },
    async getAgent(agentId) {
      let agent = null;
      if (agentId) {
        const found = await agentsCol.get(agentId);
        if (found) agent = found;
      }
      if (!agent) {
        const all = await agentsCol.list({}, 'updatedAt');
        agent = all.find((a) => a.isDefault && a.active) || all.find((a) => a.active) || all[0] || null;
      }
      if (!agent) return null;
      let isDefault = Boolean(agent.isDefault);
      if (!isDefault && agent.agentId === 'agent-bambora-sales') {
        const all = await agentsCol.list({}, 'updatedAt');
        if (!all.some((a) => Boolean(a?.isDefault))) {
          isDefault = true;
        }
      }
      return { ...agent, isDefault, pronunciations: resolveAgentPronunciations(agent.pronunciations) };
    },
    async createAgent(input) {
      const agentId = input.agentId || `agent-${randomUUID().slice(0, 8)}`;
      const pronunciations = resolveAgentPronunciations(input.pronunciations);
      const created = await agentsCol.create({ ...input, pronunciations, agentId });
      await logActivity({ type: 'agent', title: `AI Agent created: ${created.name}`, entityId: agentId });
  return { ...created, pronunciations: resolveAgentPronunciations(created.pronunciations) };
    },
    async updateAgent(agentId, patch) {
      const nextPatch = { ...patch };
      if (Object.prototype.hasOwnProperty.call(patch, 'pronunciations')) {
        nextPatch.pronunciations = patch.pronunciations === null
          ? null
          : normalizePronunciationsMap(patch.pronunciations);
      }
      const updated = await agentsCol.update(agentId, nextPatch);
      if (updated) await logActivity({ type: 'agent', title: `AI Agent updated: ${updated.name}`, entityId: agentId });
      return updated
        ? { ...updated, pronunciations: resolveAgentPronunciations(updated.pronunciations) }
        : null;
    },
    async deleteAgent(agentId) {
      return agentsCol.remove(agentId);
    },

    // Knowledge Base
    async listKnowledge(project) {
      return kbCol.list(project ? { project } : {}, 'updatedAt');
    },
    async getKnowledge(itemId) {
      return kbCol.get(itemId);
    },
    async createKnowledge(input) {
      const itemId = input.itemId || `kb-${randomUUID().slice(0, 8)}`;
      return kbCol.create({ ...input, itemId });
    },
    async updateKnowledge(itemId, patch) {
      return kbCol.update(itemId, patch);
    },
    async deleteKnowledge(itemId) {
      return kbCol.remove(itemId);
    },

    // Customers
    async listCustomers(filters = {}) {
      const all = await customersCol.list({}, 'updatedAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((c) => {
        if (!filters.includeArchived && c.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCustomerForPolicy(c, sets, policy)) return false;
        if (filters.classification && c.classification !== filters.classification) return false;
        if (filters.q) {
          const needle = filters.q.toLowerCase();
          const hay = [c.name, c.phone, c.normalizedPhone, c.city, c.preferredLocation, c.budget, c.propertyInterest].join(' ').toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    },
    async getCustomer(customerId, opts = {}) {
      const doc = await customersCol.get(customerId);
      if (!doc) return null;
      if (!opts.includeArchived && doc.archived) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCustomerForPolicy(doc, sets, policy)) return null;
      return doc;
    },
    async findCustomerByPhone(phone, opts = {}) {
      const normalized = normalizePhoneNumber(phone);
      if (!normalized) return null;
      let found = null;
      if (mode === 'mongodb') {
        const query = opts.includeArchived
          ? { normalizedPhone: normalized }
          : { normalizedPhone: normalized, archived: { $ne: true } };
        const doc = await Models.Customer.findOne(query).lean();
        found = doc ? normalizeDocTimestamps('customers', stripMongoMeta(doc)) : null;
      } else {
        found = state.customers.find((c) => (opts.includeArchived || !c.archived) && (c.normalizedPhone === normalized || normalizePhoneNumber(c.phone) === normalized)) || null;
        if (found) found = normalizeDocTimestamps('customers', found);
      }
      if (!found) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCustomerForPolicy(found, sets, policy)) return null;
      return found;
    },
    async lookupOnStartCustomerContext(phone) {
      const normalized = normalizePhoneNumber(phone);
      if (!normalized) {
        return { customer: null, lead: null, memory: null, openAppointment: null };
      }
      const policy = getIsolationPolicy();
      if (mode !== 'mongodb') {
        const [customer, leadByPhone] = await Promise.all([
          this.findCustomerByPhone(normalized),
          this.findLeadByPhone(normalized)
        ]);
        if (!customer && !leadByPhone) {
          return { customer: null, lead: null, memory: null, openAppointment: null };
        }
        const [memory, lead, appointments] = await Promise.all([
          customer?.customerId ? this.getMemoryByCustomerId(customer.customerId) : Promise.resolve(null),
          customer?.leadId ? this.getLead(customer.leadId) : Promise.resolve(leadByPhone),
          this.listAppointments()
        ]);
        const resolvedLead = lead || leadByPhone || null;
        const openAppointment = appointments.find((a) =>
          ((customer && a.customerId === customer.customerId) || (resolvedLead && a.leadId === resolvedLead.leadId)) &&
          a.status !== 'cancelled'
        ) || null;
        return { customer, lead: resolvedLead, memory, openAppointment };
      }

      // Fast single-RTT parallel indexed lookup for real-time on_start (avoids full collection scans).
      const [rawCustomer, rawLeads, rawMemory, rawAppts, rawPhoneCalls] = await Promise.all([
        Models.Customer.findOne({ normalizedPhone: normalized, archived: { $ne: true } }).lean(),
        Models.Lead.find({ normalizedPhone: normalized, archived: { $ne: true } }).sort({ updatedAt: -1 }).limit(5).lean(),
        Models.AgentMemory.findOne({ normalizedPhone: normalized, archived: { $ne: true } }).lean(),
        Models.Appointment.find({ leadPhone: normalized, archived: { $ne: true }, status: { $ne: 'cancelled' } }).sort({ createdAt: -1 }).limit(5).lean(),
        policy.strictIsolation
          ? Models.CallRecord.find({ normalizedPhone: normalized, archived: { $ne: true } }).lean()
          : Promise.resolve([])
      ]);

      const eligibleCalls = policy.strictIsolation
        ? (rawPhoneCalls || []).map((c) => normalizeDocTimestamps('calls', stripMongoMeta(c))).filter((c) => isEligibleCallRecord(c, policy))
        : [];
      const sets = policy.strictIsolation ? buildEligibleCallLookupSets(eligibleCalls) : null;

      let customer = rawCustomer ? normalizeDocTimestamps('customers', stripMongoMeta(rawCustomer)) : null;
      if (customer && policy.strictIsolation && !isEligibleCustomerForPolicy(customer, sets, policy)) {
        customer = null;
      }
      if (customer && sets) {
        if (customer.customerId) sets.customerIds.add(customer.customerId);
        sets.normalizedPhones.add(normalized);
      }

      let lead = null;
      for (const rl of rawLeads || []) {
        const doc = normalizeDocTimestamps('leads', stripMongoMeta(rl));
        if (!policy.strictIsolation || isEligibleLeadForPolicy(doc, sets, policy)) {
          lead = doc;
          break;
        }
      }
      if (lead && sets) {
        if (lead.leadId) sets.leadIds.add(lead.leadId);
        sets.normalizedPhones.add(normalized);
      }

      let memory = rawMemory ? normalizeDocTimestamps('agentMemories', stripMongoMeta(rawMemory)) : null;
      if (memory && policy.strictIsolation && !isEligibleMemoryForPolicy(memory, sets, policy)) {
        memory = null;
      }

      let openAppointment = null;
      for (const ra of rawAppts || []) {
        const doc = normalizeDocTimestamps('appointments', stripMongoMeta(ra));
        if (!policy.strictIsolation || isEligibleAppointmentForPolicy(doc, sets, policy)) {
          openAppointment = doc;
          break;
        }
      }
      return { customer, lead, memory, openAppointment };
    },
    async upsertCustomerByPhone(phone, patch = {}) {
      const normalized = normalizePhoneNumber(phone || patch.normalizedPhone || '');
      if (!normalized) {
        throw new Error('Customer phone number is required.');
      }
      const policy = getIsolationPolicy();
      const existing = await this.findCustomerByPhone(normalized, { includeArchived: true });
      const mergeUniqueList = (prev = [], incoming = []) => {
        const items = [...(Array.isArray(prev) ? prev : []), ...(Array.isArray(incoming) ? incoming : [])]
          .map((x) => String(x || '').trim())
          .filter(Boolean);
        return [...new Set(items)];
      };
      if (existing) {
        const doNotCall = Boolean(patch.doNotCall ?? (patch.classification === 'DO_NOT_CALL' || existing.doNotCall));
        const nextName = patch.name && patch.name !== 'Unknown Caller' && patch.name !== 'Caller'
          ? patch.name
          : existing.name;
        const nextPayload = {
          ...patch,
          name: nextName,
          phone: patch.phone || existing.phone || normalized,
          normalizedPhone: normalized,
          budget: patch.budget && patch.budget !== 'Not shared' ? patch.budget : existing.budget,
          city: patch.city || existing.city,
          preferredLocation: patch.preferredLocation || existing.preferredLocation,
          propertyInterest: patch.propertyInterest || existing.propertyInterest,
          objections: mergeUniqueList(existing.objections, patch.objections),
          doNotCall,
          classification: doNotCall ? 'DO_NOT_CALL' : (patch.classification || existing.classification),
          whatsappConsent: doNotCall ? false : Boolean(patch.whatsappConsent ?? existing.whatsappConsent),
          activeCallingNumber: patch.activeCallingNumber || (policy.strictIsolation ? policy.activeCallingNumber : existing.activeCallingNumber || ''),
          archived: Boolean(patch.archived ?? false),
          totalCalls: patch.incrementCalls ? (existing.totalCalls || 0) + 1 : (patch.totalCalls ?? existing.totalCalls ?? 0)
        };
        delete nextPayload.incrementCalls;
        return customersCol.update(existing.customerId, nextPayload);
      }
      const customerId = patch.customerId || `cust-${randomUUID().slice(0, 8)}`;
      const doNotCall = Boolean(patch.doNotCall || patch.classification === 'DO_NOT_CALL');
      const createdPayload = {
        customerId,
        normalizedPhone: normalized,
        phone: patch.phone || normalized,
        name: patch.name || `Caller ${normalized.slice(-4)}`,
        email: patch.email || '',
        city: patch.city || '',
        preferredLocation: patch.preferredLocation || '',
        budget: patch.budget || '',
        propertyInterest: patch.propertyInterest || '',
        project: patch.project || 'Bambora Farms',
        objections: mergeUniqueList([], patch.objections),
        classification: doNotCall ? 'DO_NOT_CALL' : (patch.classification || 'WARM'),
        leadId: patch.leadId || '',
        whatsappConsent: doNotCall ? false : Boolean(patch.whatsappConsent),
        doNotCall,
        totalCalls: patch.incrementCalls ? 1 : (patch.totalCalls ?? 0),
        lastCallAt: patch.lastCallAt || '',
        lastInteractionId: patch.lastInteractionId || '',
        activeCallingNumber: patch.activeCallingNumber || (policy.strictIsolation ? policy.activeCallingNumber : ''),
        archived: false,
        isSample: Boolean(patch.isSample)
      };
      const created = await customersCol.create(createdPayload);
      await logActivity({
        type: 'customer',
        title: `Customer profile created: ${created.name}`,
        detail: `${created.normalizedPhone}`,
        entityId: customerId,
        isSample: Boolean(created.isSample)
      });
      return created;
    },

    // Leads
    async listLeads(filters = {}) {
      const all = await leadsCol.list({}, 'updatedAt');
      const { policy, sets } = await getIsolationContext();
      const hasDateFilter = Boolean(filters.preset && filters.preset !== 'all') || Boolean(filters.dateFrom) || Boolean(filters.dateTo);
      const range = hasDateFilter
        ? resolveDateRangeWindow({
          preset: filters.preset || 'custom',
          dateFrom: filters.dateFrom || '',
          dateTo: filters.dateTo || ''
        })
        : null;
      return all.filter((lead) => {
        if (!filters.includeArchived && lead.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleLeadForPolicy(lead, sets, policy)) return false;
        if (filters.classification && lead.classification !== filters.classification) return false;
        if (filters.campaignId && lead.campaignId !== filters.campaignId) return false;
        if (range && !isIsoInIstRange(lead.updatedAt || lead.createdAt, range)) return false;
        if (filters.q) {
          const needle = filters.q.toLowerCase();
          const hay = [lead.name, lead.phone, lead.email, lead.city, lead.budget, lead.requirementSummary].join(' ').toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    },
    async getLead(leadId, opts = {}) {
      const lead = await leadsCol.get(leadId);
      if (!lead) return null;
      if (!opts.includeArchived && lead.archived) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleLeadForPolicy(lead, sets, policy)) return null;
      return lead;
    },
    async findLeadByPhone(phone, opts = {}) {
      const normalized = normalizePhoneNumber(phone);
      if (!normalized) return null;
      const { policy, sets } = await getIsolationContext();
      if (mode === 'mongodb') {
        const query = opts.includeArchived
          ? { normalizedPhone: normalized }
          : { normalizedPhone: normalized, archived: { $ne: true } };
        const directDocs = await Models.Lead.find(query).sort({ updatedAt: -1 }).lean();
        for (const raw of directDocs || []) {
          const doc = normalizeDocTimestamps('leads', stripMongoMeta(raw));
          if (opts.includeArchived || !policy.strictIsolation || isEligibleLeadForPolicy(doc, sets, policy)) {
            return doc;
          }
        }
      }
      const all = await leadsCol.list({});
      return all.find((l) => {
        if (!opts.includeArchived && l.archived) return false;
        if (!opts.includeArchived && policy.strictIsolation && !isEligibleLeadForPolicy(l, sets, policy)) return false;
        if (l.normalizedPhone && l.normalizedPhone === normalized) return true;
        return normalizePhoneNumber(l.phone) === normalized;
      }) || null;
    },
    async createLead(input) {
      const policy = getIsolationPolicy();
      const leadId = input.leadId || `lead-${randomUUID().slice(0, 8)}`;
      const normalizedPhone = input.normalizedPhone || normalizePhoneNumber(input.phone);
      const doNotCall = Boolean(input.doNotCall || input.classification === 'DO_NOT_CALL');
      const classification = doNotCall ? 'DO_NOT_CALL' : (input.classification || 'WARM');
      const doc = await leadsCol.create({
        ...input,
        leadId,
        normalizedPhone,
        classification,
        doNotCall,
        whatsappConsent: doNotCall ? false : Boolean(input.whatsappConsent),
        siteVisitConfirmed: Boolean(input.siteVisitConfirmed && !doNotCall && input.siteVisitRequested !== false),
        activeCallingNumber: input.activeCallingNumber || (policy.strictIsolation ? policy.activeCallingNumber : ''),
        archived: Boolean(input.archived ?? false)
      });
      await logActivity({ type: 'lead', title: `Lead created: ${doc.name}`, detail: `Status: ${doc.classification}`, entityId: leadId, isSample: Boolean(doc.isSample) });
      return doc;
    },
    async updateLead(leadId, patch) {
      const existing = await this.getLead(leadId);
      if (!existing) return null;
      const next = { ...patch };
      if (next.phone !== undefined && !next.normalizedPhone) {
        next.normalizedPhone = normalizePhoneNumber(next.phone);
      }
      if (next.doNotCall === true || next.classification === 'DO_NOT_CALL') {
        next.doNotCall = true;
        next.classification = 'DO_NOT_CALL';
        next.whatsappConsent = false;
      }
      const updated = await leadsCol.update(leadId, next);
      if (updated) await logActivity({ type: 'lead', title: `Lead updated: ${updated.name}`, detail: `Status: ${updated.classification}`, entityId: leadId });
      return updated;
    },
    async addLeadNote(leadId, { text, author }) {
      const existing = await this.getLead(leadId);
      if (!existing) return null;
      const notes = [{ noteId: `note-${randomUUID().slice(0, 6)}`, text, author: author || 'Team', createdAt: nowIso() }, ...(existing.notes || [])];
      return leadsCol.update(leadId, { notes });
    },
    async deleteLead(leadId) {
      const existing = await this.getLead(leadId);
      if (!existing) return false;
      return leadsCol.remove(leadId);
    },

    // Calls (idempotent by interactionId and callId!)
    async listCalls(filters = {}) {
      const all = await callsCol.list({}, 'startedAt');
      const policy = getIsolationPolicy();
      const hasDateFilter = Boolean(filters.preset && filters.preset !== 'all') || Boolean(filters.dateFrom) || Boolean(filters.dateTo);
      const range = hasDateFilter
        ? resolveDateRangeWindow({
          preset: filters.preset || 'custom',
          dateFrom: filters.dateFrom || '',
          dateTo: filters.dateTo || ''
        })
        : null;
      return all.filter((c) => {
        if (!filters.includeArchived && c.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCallRecord(c, policy)) return false;
        if (filters.direction && c.direction !== filters.direction) return false;
        if (filters.status && c.status !== filters.status) return false;
        if (filters.transferredOnly && !c.transferRequested && !c.transferStatus) return false;
        if (filters.transferStatus && c.transferStatus !== filters.transferStatus) return false;
        if (filters.channel) {
          if (filters.channel === 'telecom') {
            if (c.channel !== 'samvaad_inbound' && c.channel !== 'samvaad_outbound') return false;
          } else if (c.channel !== filters.channel) {
            return false;
          }
        }
        if (filters.customerId && c.customerId !== filters.customerId) return false;
        if (filters.classification) {
          const cls = c.interestClassification || c.classification || 'UNKNOWN';
          if (cls !== filters.classification) return false;
        }
        if (range && !isIsoInIstRange(c.startedAt || c.createdAt, range)) return false;
        if (filters.q) {
          const needle = filters.q.toLowerCase();
          const hay = [
            c.callId, c.interactionId, c.attemptId,
            c.userPhoneNumber, c.agentPhoneNumber, c.callerNumber, c.calleeNumber,
            c.agentName, c.aiSummary, c.transcriptText
          ].join(' ').toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    },
    async getCall(callId, opts = {}) {
      const doc = await callsCol.get(callId);
      if (!doc) return null;
      if (!opts.includeArchived && doc.archived) return null;
      const policy = getIsolationPolicy();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallRecord(doc, policy)) return null;
      return doc;
    },
    async getCallByInteractionId(interactionId, opts = {}) {
      const key = String(interactionId || '').trim();
      if (!key) return null;
      let doc = null;
      if (mode === 'mongodb') {
        const raw = await Models.CallRecord.findOne({ interactionId: key }).lean();
        doc = raw ? normalizeDocTimestamps('calls', stripMongoMeta(raw)) : null;
      } else {
        const found = state.calls.find((c) => c.interactionId === key) || null;
        doc = found ? normalizeDocTimestamps('calls', found) : null;
      }
      if (!doc) return null;
      if (!opts.includeArchived && doc.archived) return null;
      const policy = getIsolationPolicy();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallRecord(doc, policy)) return null;
      return doc;
    },
    async getCallByAttemptId(attemptId, opts = {}) {
      const key = String(attemptId || '').trim();
      if (!key) return null;
      let doc = null;
      if (mode === 'mongodb') {
        const raw = await Models.CallRecord.findOne({ attemptId: key }).lean();
        doc = raw ? normalizeDocTimestamps('calls', stripMongoMeta(raw)) : null;
      } else {
        const found = state.calls.find((c) => c.attemptId === key) || null;
        doc = found ? normalizeDocTimestamps('calls', found) : null;
      }
      if (!doc) return null;
      if (!opts.includeArchived && doc.archived) return null;
      const policy = getIsolationPolicy();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallRecord(doc, policy)) return null;
      return doc;
    },
    async recordOrUpdateCall(callPayload, opts = {}) {
      const cleaned = cleanOptionalInteractionId(callPayload);
      const policy = getIsolationPolicy();
      if (cleaned.interactionId) {
        const byInteraction = await this.getCallByInteractionId(cleaned.interactionId);
        if (byInteraction) {
          if (opts.ignoreIfExists) {
            return { call: byInteraction, duplicate: true };
          }
          return { call: await callsCol.update(byInteraction.callId, cleaned), duplicate: true };
        }
      }
      if (cleaned.attemptId) {
        const byAttempt = await this.getCallByAttemptId(cleaned.attemptId);
        if (byAttempt) {
          if (opts.ignoreIfExists) {
            return { call: byAttempt, duplicate: true };
          }
          return { call: await callsCol.update(byAttempt.callId, cleaned), duplicate: true };
        }
      }
      const callId = cleaned.callId || `call-${randomUUID().slice(0, 10)}`;
      const existing = await this.getCall(callId);
      if (existing) {
        if (opts.ignoreIfExists) {
          return { call: existing, duplicate: true };
        }
        return { call: await callsCol.update(callId, cleaned), duplicate: true };
      }
      const candidateCall = {
        ...cleaned,
        callId,
        normalizedPhone: cleaned.normalizedPhone || normalizePhoneNumber(cleaned.userPhoneNumber),
        startedAt: cleaned.startedAt || nowIso(),
        activeCallingNumber: cleaned.activeCallingNumber || cleaned.agentPhoneNumber || '',
        archived: Boolean(cleaned.archived ?? false)
      };
      const isTelecomOrSarvam =
        candidateCall.channel === 'samvaad_inbound' ||
        candidateCall.channel === 'samvaad_outbound' ||
        Boolean(candidateCall.interactionId || candidateCall.attemptId);
      if (policy.strictIsolation && !opts.allowIneligible && isTelecomOrSarvam && !isEligibleCallRecord(candidateCall, policy)) {
        const err = new Error(`Call rejected by calling number isolation policy (${policy.activeCallingNumber}).`);
        err.statusCode = 403;
        throw err;
      }
      const created = await callsCol.create(candidateCall);
      await logActivity({
        type: 'call',
        title: `${created.direction === 'outbound' ? 'Outbound' : 'Inbound'} call (${created.channel})`,
        detail: `${created.status} · ${created.durationSeconds || 0}s · ${created.interestClassification || 'UNKNOWN'}`,
        entityId: callId,
        isSample: Boolean(created.isSample)
      });
  return { call: created, duplicate: false };
    },

    // Transcripts
    async listTranscripts(filters = {}) {
      const all = await transcriptsCol.list(filters, 'createdAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((t) => {
        if (t.archived) return false;
        if (policy.strictIsolation && !isEligibleCallLinkedRecord(t, sets, policy)) return false;
        return true;
      });
    },
    async getTranscript(transcriptId, opts = {}) {
      const doc = await transcriptsCol.get(transcriptId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy)) return null;
      return doc;
    },
    async getTranscriptByCallId(callId, opts = {}) {
      if (!callId) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.Transcript.findOne({ callId }).lean())
        : (state.transcripts.find((t) => t.callId === callId) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async getTranscriptByInteractionId(interactionId, opts = {}) {
      const key = String(interactionId || '').trim();
      if (!key) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.Transcript.findOne({ interactionId: key }).lean())
        : (state.transcripts.find((t) => t.interactionId === key) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async upsertTranscript(payload) {
      const cleaned = cleanOptionalInteractionId(payload);
      let existing = cleaned.interactionId ? await this.getTranscriptByInteractionId(cleaned.interactionId, { includeArchived: true }) : null;
      if (!existing && cleaned.callId) existing = await this.getTranscriptByCallId(cleaned.callId, { includeArchived: true });
      if (existing) {
        return transcriptsCol.update(existing.transcriptId, { ...cleaned, archived: Boolean(cleaned.archived ?? false) });
      }
      const transcriptId = cleaned.transcriptId || `tr-${randomUUID().slice(0, 8)}`;
      return transcriptsCol.create({ ...cleaned, transcriptId, archived: false });
    },

    // Call Summaries (structured AI summary + lead extraction + admin correction audit trail)
    async listCallSummaries(filters = {}) {
      const all = await summariesCol.list({}, 'updatedAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((s) => {
        if (!filters.includeArchived && s.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(s, sets, policy)) return false;
        if (filters.analysisStatus && s.analysisStatus !== filters.analysisStatus) return false;
        if (filters.customerId && s.customerId !== filters.customerId) return false;
        if (filters.leadId && s.leadId !== filters.leadId) return false;
        if (filters.interestLevel && s.interestLevel !== filters.interestLevel) return false;
        return true;
      });
    },
    async getCallSummary(summaryId, opts = {}) {
      const doc = await summariesCol.get(summaryId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy)) return null;
      return doc;
    },
    async getCallSummaryByCallId(callId, opts = {}) {
      const key = String(callId || '').trim();
      if (!key) return null;
      let raw = null;
      if (mode === 'mongodb') {
        raw = stripMongoMeta(await Models.CallSummary.findOne({ callId: key }).lean());
      } else {
        if (!Array.isArray(state.callSummaries)) state.callSummaries = [];
        raw = state.callSummaries.find((s) => s.callId === key) || null;
      }
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async upsertCallSummary(payload = {}) {
      const callId = String(payload.callId || '').trim();
      if (!callId) throw new Error('callId is required for CallSummary.');
      if (!Array.isArray(state?.callSummaries) && mode === 'local-json') state.callSummaries = [];
      const existing = await this.getCallSummaryByCallId(callId);
      if (existing) {
        const nextPayload = {
          ...payload,
          callId,
          summaryId: existing.summaryId,
          correctionHistory: Array.isArray(payload.correctionHistory)
            ? payload.correctionHistory
            : (existing.correctionHistory || []),
          originalAiOutput: payload.originalAiOutput !== undefined
            ? payload.originalAiOutput
            : (existing.originalAiOutput || null)
        };
        return summariesCol.update(existing.summaryId, nextPayload);
      }
      const summaryId = payload.summaryId || `sum-${randomUUID().slice(0, 8)}`;
      return summariesCol.create({
        ...payload,
        summaryId,
        callId,
        correctionHistory: Array.isArray(payload.correctionHistory) ? payload.correctionHistory : [],
        adminEdited: Boolean(payload.adminEdited)
      });
    },
    async applyCallSummaryAdminCorrection(callId, { patch = {}, editor = {}, reason = '' } = {}) {
      const existing = await this.getCallSummaryByCallId(callId);
      if (!existing) return null;
      const ts = nowIso();
      const baseOriginal = existing.originalAiOutput || {
        summaryText: existing.summaryText || '',
        interestLevel: existing.interestLevel || 'UNKNOWN',
        sentiment: existing.sentiment || 'Unavailable',
        callOutcome: existing.callOutcome || '',
        objections: existing.objections || [],
        nextActions: existing.nextActions || [],
        pendingTeamActions: existing.pendingTeamActions || [],
        structuredLeadData: existing.structuredLeadData ? structuredClone(existing.structuredLeadData) : null
      };

      const prevStructured = existing.structuredLeadData || { customer: {}, property: {}, sales: {} };
      const nextCustomer = { ...(prevStructured.customer || {}), ...(patch.customer || {}) };
      const nextProperty = { ...(prevStructured.property || {}), ...(patch.property || {}) };
      const nextSales = { ...(prevStructured.sales || {}), ...(patch.sales || {}) };
      const nextStructured = {
        customer: nextCustomer,
        property: nextProperty,
        sales: nextSales
      };

      const changedFields = [];
      const trackDiff = (label, before, after) => {
        if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
          changedFields.push({ field: label, before: before ?? null, after: after ?? null });
        }
      };

      for (const [k, v] of Object.entries(patch.customer || {})) {
        trackDiff(`customer.${k}`, prevStructured.customer?.[k], v);
      }
      for (const [k, v] of Object.entries(patch.property || {})) {
        trackDiff(`property.${k}`, prevStructured.property?.[k], v);
      }
      for (const [k, v] of Object.entries(patch.sales || {})) {
        trackDiff(`sales.${k}`, prevStructured.sales?.[k], v);
      }

      const nextSummaryText = patch.summaryText !== undefined ? String(patch.summaryText || '') : existing.summaryText;
      trackDiff('summaryText', existing.summaryText, nextSummaryText);

      const nextInterestLevel = nextSales.interestLevel || patch.interestLevel || existing.interestLevel || 'UNKNOWN';
      nextSales.interestLevel = nextInterestLevel;
      const nextSentiment = nextSales.sentiment || patch.sentiment || existing.sentiment || 'Unavailable';
      nextSales.sentiment = nextSentiment;
      const nextOutcome = nextSales.callOutcome !== undefined ? nextSales.callOutcome : existing.callOutcome;
      nextSales.callOutcome = nextOutcome;
      const nextObjections = Array.isArray(nextSales.objections) ? nextSales.objections : (existing.objections || []);
      const nextActions = Array.isArray(nextSales.nextActions) ? nextSales.nextActions : (existing.nextActions || []);
      const nextPending = Array.isArray(nextSales.pendingTeamActions) ? nextSales.pendingTeamActions : (existing.pendingTeamActions || []);

      const correctionEntry = {
        correctionId: `corr-${randomUUID().slice(0, 8)}`,
        editedBy: editor.name || 'Administrator',
        editedByUserId: editor.userId || '',
        editedByRole: editor.role || 'admin',
        editedAt: ts,
        reason: String(reason || '').trim(),
        changedFields
      };

      return summariesCol.update(existing.summaryId, {
        originalAiOutput: baseOriginal,
        structuredLeadData: nextStructured,
        summaryText: nextSummaryText,
        interestLevel: nextInterestLevel,
        sentiment: nextSentiment,
        callOutcome: nextOutcome,
        objections: nextObjections,
        nextActions,
        pendingTeamActions: nextPending,
        adminEdited: true,
        correctionHistory: [correctionEntry, ...(existing.correctionHistory || [])].slice(0, 50)
      });
    },

    // Recordings
    async listRecordings(filters = {}) {
      const all = await recordingsCol.list(filters, 'createdAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((r) => {
        if (r.archived) return false;
        if (policy.strictIsolation && !isEligibleCallLinkedRecord(r, sets, policy)) return false;
        return true;
      });
    },
    async getRecording(recordingId, opts = {}) {
      const doc = await recordingsCol.get(recordingId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy)) return null;
      return doc;
    },
    async getRecordingByCallId(callId, opts = {}) {
      if (!callId) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.Recording.findOne({ callId }).lean())
        : (state.recordings.find((r) => r.callId === callId) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async getRecordingByInteractionId(interactionId, opts = {}) {
      const key = String(interactionId || '').trim();
      if (!key) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.Recording.findOne({ interactionId: key }).lean())
        : (state.recordings.find((r) => r.interactionId === key) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async upsertRecording(payload) {
      const cleaned = cleanOptionalInteractionId(payload);
      let existing = cleaned.interactionId ? await this.getRecordingByInteractionId(cleaned.interactionId, { includeArchived: true }) : null;
      if (!existing && cleaned.callId) existing = await this.getRecordingByCallId(cleaned.callId, { includeArchived: true });
      if (existing) {
        return recordingsCol.update(existing.recordingId, { ...cleaned, archived: Boolean(cleaned.archived ?? false) });
      }
      const recordingId = cleaned.recordingId || `rec-${randomUUID().slice(0, 8)}`;
      return recordingsCol.create({ ...cleaned, recordingId, archived: false });
    },

    // Agent Memory (per-customer; NEVER mutates system prompts or verified project KB)
    async listMemories(filters = {}) {
      const all = await memoriesCol.list(filters, 'updatedAt');
      const { policy, sets } = await getExtendedIsolationSets();
      return all.filter((m) => !m.archived && (!policy.strictIsolation || isEligibleMemoryForPolicy(m, sets, policy)));
    },
    async getMemoryByCustomerId(customerId, opts = {}) {
      if (!customerId) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.AgentMemory.findOne({ customerId }).lean())
        : (state.agentMemories.find((m) => m.customerId === customerId) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getExtendedIsolationSets();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleMemoryForPolicy(raw, sets, policy)) return null;
      return raw;
    },
    async findMemoryByPhone(phone, opts = {}) {
      const normalized = normalizePhoneNumber(phone);
      if (!normalized) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.AgentMemory.findOne({ normalizedPhone: normalized, ...(opts.includeArchived ? {} : { archived: { $ne: true } }) }).lean())
        : (state.agentMemories.find((m) => (opts.includeArchived || !m.archived) && m.normalizedPhone === normalized) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getExtendedIsolationSets();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleMemoryForPolicy(raw, sets, policy)) return null;
      return raw;
    },
    async upsertMemoryByCustomerId(customerId, patch = {}) {
      if (!customerId) throw new Error('customerId is required for AgentMemory');
      const existing = await this.getMemoryByCustomerId(customerId);
      const uniq = (a = [], b = []) => [...new Set([...(a || []), ...(b || [])].map((x) => String(x || '').trim()).filter(Boolean))];
      if (existing) {
        const historyEntry = patch.appendHistory ? [patch.appendHistory] : [];
        const followUpHistory = [...historyEntry, ...(existing.followUpHistory || [])].slice(0, 20);
        const next = {
          normalizedPhone: patch.normalizedPhone || existing.normalizedPhone,
          customerName: patch.customerName || existing.customerName,
          previousSummary: patch.previousSummary || existing.previousSummary,
          budget: patch.budget && patch.budget !== 'Not shared' ? patch.budget : existing.budget,
          propertyPreference: patch.propertyPreference || existing.propertyPreference,
          preferredLocation: patch.preferredLocation || existing.preferredLocation,
          objections: uniq(existing.objections, patch.objections),
          previousRequests: uniq(existing.previousRequests, patch.previousRequests).slice(-10),
          followUpHistory,
          interactionCount: patch.incrementCount ? (existing.interactionCount || 0) + 1 : (patch.interactionCount ?? existing.interactionCount),
          lastInteractionId: patch.lastInteractionId || existing.lastInteractionId,
          lastInteractionAt: patch.lastInteractionAt || existing.lastInteractionAt,
          reviewedByHuman: patch.reviewedByHuman ?? existing.reviewedByHuman,
          doNotCall: patch.doNotCall ?? existing.doNotCall
        };
        return memoriesCol.update(existing.memoryId, next);
      }
      const memoryId = `mem-${randomUUID().slice(0, 8)}`;
      const followUpHistory = patch.appendHistory ? [patch.appendHistory] : (patch.followUpHistory || []);
      return memoriesCol.create({
        memoryId,
        customerId,
        normalizedPhone: patch.normalizedPhone || '',
        customerName: patch.customerName || '',
        previousSummary: patch.previousSummary || '',
        budget: patch.budget || '',
        propertyPreference: patch.propertyPreference || '',
        preferredLocation: patch.preferredLocation || '',
        objections: uniq([], patch.objections),
        previousRequests: uniq([], patch.previousRequests).slice(-10),
        followUpHistory,
        interactionCount: patch.incrementCount ? 1 : (patch.interactionCount ?? 0),
        lastInteractionId: patch.lastInteractionId || '',
        lastInteractionAt: patch.lastInteractionAt || nowIso(),
        reviewedByHuman: Boolean(patch.reviewedByHuman),
        doNotCall: Boolean(patch.doNotCall)
      });
    },

    // Call Events (audit trail, duplicate logs, n8n retry queue)
    async listCallEvents(filters = {}) {
      const all = await eventsCol.list({}, 'createdAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((e) => {
        if (!filters.includeArchived && e.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(e, sets, policy, { allowSystemPostCutoff: true })) return false;
        if (filters.status && e.status !== filters.status) return false;
        if (filters.eventType && e.eventType !== filters.eventType) return false;
        if (filters.interactionId && e.interactionId !== filters.interactionId) return false;
        if (filters.callId && e.callId !== filters.callId) return false;
        return true;
      });
    },
    async getCallEvent(eventId, opts = {}) {
      const doc = await eventsCol.get(eventId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy, { allowSystemPostCutoff: true })) return null;
      return doc;
    },
    async createCallEvent(input) {
      const eventId = input.eventId || `evt-${randomUUID().slice(0, 8)}`;
      return eventsCol.create({ ...input, eventId });
    },
    async updateCallEvent(eventId, patch) {
      return eventsCol.update(eventId, patch);
    },
    async listRetryPendingEvents() {
      return this.listCallEvents({ status: 'retry_pending' });
    },

    // Appointments (Site Visit requests — never auto-confirmed!)
    async listAppointments(filters = {}) {
      const all = await apptsCol.list({}, 'createdAt');
      const { policy, sets } = await getExtendedIsolationSets();
      return all.filter((a) => {
        if (!filters.includeArchived && a.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleAppointmentForPolicy(a, sets, policy)) return false;
        return true;
      });
    },
    async getAppointment(appointmentId, opts = {}) {
      const doc = await apptsCol.get(appointmentId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getExtendedIsolationSets();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleAppointmentForPolicy(doc, sets, policy)) return null;
      return doc;
    },
    async createAppointment(input) {
      const appointmentId = input.appointmentId || `appt-${randomUUID().slice(0, 8)}`;
      let refDateIso = input.referenceDateIso || '';
      if (!refDateIso && input.sourceCallId) {
        const sourceCall = await this.getCall(input.sourceCallId);
        refDateIso = sourceCall?.startedAt || sourceCall?.createdAt || '';
      }
      const assessment = assessAppointmentDate({
        requestedTime: input.requestedTime,
        referenceDateIso: refDateIso,
        confirmedDateIso: input.confirmedDateIso || '',
        confirmedTimeSlot: input.confirmedTimeSlot || input.confirmedTime || ''
      });
      const confirmed = input.status === 'confirmed' && Boolean(input.siteVisitConfirmed);
      const doc = await apptsCol.create({
        ...input,
        appointmentId,
        resolvedDateIso: input.resolvedDateIso ?? assessment.resolvedDateIso,
        dateNeedsConfirmation: confirmed ? false : (input.dateNeedsConfirmation ?? assessment.dateNeedsConfirmation),
        notificationSent: input.notificationSent ?? false,
        notificationChannel: input.notificationChannel || '',
        status: confirmed ? 'confirmed' : (input.status || 'requested'),
        siteVisitConfirmed: confirmed
      });
      await logActivity({ type: 'appointment', title: `Site visit ${confirmed ? 'confirmed' : 'request logged'}: ${doc.leadName}`, detail: doc.requestedTime, entityId: appointmentId, isSample: Boolean(doc.isSample) });
      return doc;
    },
    async updateAppointment(appointmentId, patch) {
      const existing = await this.getAppointment(appointmentId);
      if (!existing) return null;
      const next = { ...patch };
      const requestedTime = next.requestedTime ?? existing.requestedTime;
      const confirmedDateIso = next.confirmedDateIso ?? existing.confirmedDateIso ?? '';
      const confirmedTimeSlot = next.confirmedTimeSlot ?? next.confirmedTime ?? existing.confirmedTimeSlot ?? existing.confirmedTime ?? '';
      const assessment = assessAppointmentDate({
        requestedTime,
        referenceDateIso: existing.createdAt || '',
        confirmedDateIso,
        confirmedTimeSlot
      });
      if (next.status === 'confirmed') {
        next.siteVisitConfirmed = true;
        next.dateNeedsConfirmation = false;
        if (confirmedDateIso) next.resolvedDateIso = confirmedDateIso;
      } else if (next.status === 'cancelled' || next.status === 'completed' || next.status === 'requested' || next.status === 'needs_confirmation' || next.status === 'pending_verification') {
        if (next.status !== 'completed') next.siteVisitConfirmed = false;
        next.resolvedDateIso = next.resolvedDateIso ?? assessment.resolvedDateIso;
        next.dateNeedsConfirmation = assessment.dateNeedsConfirmation;
      }
      return apptsCol.update(appointmentId, next);
    },

    // Campaigns & Queue
    async listCampaigns(filters = {}) {
      const all = await campaignsCol.list({}, 'updatedAt');
      const policy = getIsolationPolicy();
      return all.filter((c) => {
        if (!filters.includeArchived && c.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCampaignForPolicy(c, policy)) return false;
        return true;
      });
    },
    async getCampaign(campaignId, opts = {}) {
      const doc = await campaignsCol.get(campaignId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const policy = getIsolationPolicy();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCampaignForPolicy(doc, policy)) return null;
      return doc;
    },
    async createCampaign(input) {
      const policy = getIsolationPolicy();
      const campaignId = input.campaignId || `camp-${randomUUID().slice(0, 8)}`;
      const created = await campaignsCol.create({
        ...input,
        campaignId,
        activeCallingNumber: input.activeCallingNumber || (policy.strictIsolation ? policy.activeCallingNumber : ''),
        archived: false,
        stats: input.stats || { total: (input.leadIds || []).length, queued: 0, completed: 0, failed: 0, hotLeads: 0, dncSkipped: 0 }
      });
      await logActivity({ type: 'campaign', title: `Campaign created: ${created.name}`, entityId: campaignId });
      return created;
    },
    async updateCampaign(campaignId, patch) {
      const existing = await this.getCampaign(campaignId);
      if (!existing) return null;
      return campaignsCol.update(campaignId, patch);
    },
    async listQueueItems(campaignId) {
      return queueCol.list(campaignId ? { campaignId } : {}, 'createdAt');
    },
    async replaceCampaignQueue(campaignId, items) {
      if (mode === 'mongodb') {
        await Models.CampaignQueueItem.deleteMany({ campaignId });
        if (items.length > 0) await Models.CampaignQueueItem.insertMany(items);
      } else {
        state.campaignQueue = [...items, ...state.campaignQueue.filter((q) => q.campaignId !== campaignId)];
        await persistLocal();
      }
      return items;
    },
    async updateCampaignQueueItem(itemId, patch) {
      return queueCol.update(itemId, patch);
    },
    async cancelCampaignQueue(campaignId) {
      const items = await this.listQueueItems(campaignId);
      const now = nowIso();
      if (mode === 'mongodb') {
        await Models.CampaignQueueItem.updateMany(
          { campaignId, status: { $in: ['queued', 'in_progress'] } },
          { $set: { status: 'cancelled', errorReason: 'Campaign cancelled by manager.', updatedAt: now } }
        );
      } else {
        state.campaignQueue = state.campaignQueue.map((item) => (
          item.campaignId === campaignId && (item.status === 'queued' || item.status === 'in_progress')
            ? { ...item, status: 'cancelled', errorReason: 'Campaign cancelled by manager.', updatedAt: now }
            : item
        ));
        await persistLocal();
      }
      return items.length;
    },

    // Settings
    async getSettings() {
      const defaults = createSeedData(config).settings;
      if (mode === 'mongodb') {
        const doc = stripMongoMeta(await Models.PlatformSettings.findOne({ key: 'default' }).lean());
        if (!doc) return defaults;
  return {
          ...defaults,
          ...doc,
          businessProfile: { ...(defaults.businessProfile || {}), ...(doc.businessProfile || {}) },
          callingHours: { ...(defaults.callingHours || {}), ...(doc.callingHours || {}) },
          automationPreferences: { ...(defaults.automationPreferences || {}), ...(doc.automationPreferences || {}) },
          notificationPreferences: { ...(defaults.notificationPreferences || {}), ...(doc.notificationPreferences || {}) },
          sarvamMcpAuth: { ...(defaults.sarvamMcpAuth || {}), ...(doc.sarvamMcpAuth || {}) }
        };
      }
  return {
        ...defaults,
        ...(state.settings || {}),
        businessProfile: { ...(defaults.businessProfile || {}), ...(state.settings?.businessProfile || {}) },
        callingHours: { ...(defaults.callingHours || {}), ...(state.settings?.callingHours || {}) },
        automationPreferences: { ...(defaults.automationPreferences || {}), ...(state.settings?.automationPreferences || {}) },
        notificationPreferences: { ...(defaults.notificationPreferences || {}), ...(state.settings?.notificationPreferences || {}) },
        sarvamMcpAuth: { ...(defaults.sarvamMcpAuth || {}), ...(state.settings?.sarvamMcpAuth || {}) }
      };
    },
    async updateSettings(patch) {
      const current = await this.getSettings();
      const { clearSarvamMcpAuth, ...cleanPatch } = patch || {};
      const nextSarvamMcpAuth = clearSarvamMcpAuth
        ? {
          ...(createSeedData(config).settings.sarvamMcpAuth || {}),
          oauthClients: current.sarvamMcpAuth?.oauthClients || {}
        }
        : {
          ...(current.sarvamMcpAuth || {}),
          ...(cleanPatch.sarvamMcpAuth || {}),
          oauthClients: {
            ...(current.sarvamMcpAuth?.oauthClients || {}),
            ...(cleanPatch.sarvamMcpAuth?.oauthClients || {})
          }
        };
      const merged = {
        ...current,
        ...cleanPatch,
        telephonyConfig: { ...(current.telephonyConfig || {}), ...(cleanPatch.telephonyConfig || {}) },
        sarvamVoiceStatus: { ...(current.sarvamVoiceStatus || {}), ...(cleanPatch.sarvamVoiceStatus || {}) },
        sarvamModelStatus: { ...(current.sarvamModelStatus || {}), ...(cleanPatch.sarvamModelStatus || {}) },
        sarvamMcpAuth: nextSarvamMcpAuth,
        n8nStatus: { ...(current.n8nStatus || {}), ...(cleanPatch.n8nStatus || {}) },
        businessProfile: { ...(current.businessProfile || {}), ...(cleanPatch.businessProfile || {}) },
        callingHours: { ...(current.callingHours || {}), ...(cleanPatch.callingHours || {}) },
        automationPreferences: { ...(current.automationPreferences || {}), ...(cleanPatch.automationPreferences || {}) },
        notificationPreferences: { ...(current.notificationPreferences || {}), ...(cleanPatch.notificationPreferences || {}) },
        updatedAt: nowIso()
      };
      // Never persist plaintext SIP password in settings doc if omitted/masked
      if (merged.telephonyConfig?.sipPassword === '••••••••') {
        merged.telephonyConfig.sipPassword = current.telephonyConfig?.sipPassword || '';
      }
      if (mode === 'mongodb') {
        return stripMongoMeta(await Models.PlatformSettings.findOneAndUpdate({ key: 'default' }, merged, { upsert: true, returnDocument: 'after' }).lean());
      }
      state.settings = merged;
      await persistLocal();
      return merged;
    },

    // Activities
    async listActivities(limit = 20) {
      const { policy, sets } = await getExtendedIsolationSets();
      const rawLimit = policy.strictIsolation ? Math.max(limit * 6, 120) : limit;
      let rawList = [];
      if (mode === 'mongodb') {
        const query = policy.strictIsolation ? { archived: { $ne: true }, isSample: { $ne: true } } : {};
        const docs = await Models.ActivityLog.find(query).sort({ createdAt: -1 }).limit(rawLimit).lean();
        rawList = docs.map((d) => normalizeDocTimestamps('activities', stripMongoMeta(d)));
      } else {
        rawList = state.activities.slice(0, rawLimit).map((a) => normalizeDocTimestamps('activities', a));
      }
      if (!policy.strictIsolation) return rawList.slice(0, limit);

      const [eligibleTransfers, eligibleProposals, eligibleAppointments] = await Promise.all([
        this.listTransfers(),
        this.listPromptProposals(),
        this.listAppointments()
      ]);
      const transferIds = new Set(eligibleTransfers.map((t) => t.transferId).filter(Boolean));
      const proposalIds = new Set(eligibleProposals.map((p) => p.proposalId).filter(Boolean));
      const appointmentIds = new Set(eligibleAppointments.map((a) => a.appointmentId).filter(Boolean));

      return rawList
        .filter((a) => {
          if (!a || a.archived || a.isSample) return false;
          const ts = extractCallTimestampMs(a, ['createdAt']);
          if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) return false;
          if (a.type === 'call') return sets.callIds.has(a.entityId);
          if (a.type === 'lead') return sets.leadIds.has(a.entityId);
          if (a.type === 'customer') return sets.customerIds.has(a.entityId);
          if (a.type === 'call_transfer') return transferIds.has(a.entityId) || sets.callIds.has(a.entityId);
          if (a.type === 'learning_proposal') return proposalIds.has(a.entityId);
          if (a.type === 'appointment') return appointmentIds.has(a.entityId);
          return true;
        })
        .slice(0, limit);
    },
    logActivity,

    // Prompt & Strategy Improvement Proposals (human-reviewed; NEVER auto-published)
    async listPromptProposals(filters = {}) {
      const q = {};
      if (filters.status) q.status = filters.status;
      if (filters.callId) q.callId = filters.callId;
      const all = await proposalsCol.list(q, 'createdAt');
      const { policy, sets } = await getIsolationContext();
      return all.filter((p) => {
        if (!filters.includeArchived && p.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(p, sets, policy)) return false;
        return true;
      });
    },
    async getPromptProposal(proposalId, opts = {}) {
      const doc = await proposalsCol.get(proposalId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy)) return null;
      return doc;
    },
    async getPromptProposalByCallId(callId, opts = {}) {
      if (!callId) return null;
      const raw = mode === 'mongodb'
        ? stripMongoMeta(await Models.PromptProposal.findOne({ callId }).lean())
        : (state.promptProposals.find((p) => p.callId === callId) || null);
      if (!raw || (!opts.includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async createPromptProposal(payload) {
      const proposalId = payload.proposalId || `prop-${randomUUID().slice(0, 8)}`;
      const created = await proposalsCol.create({ ...payload, proposalId });
      await logActivity({
        type: 'learning_proposal',
        title: `Improvement proposal logged (${created.callId})`,
        detail: created.improvementSummary.slice(0, 140),
        entityId: proposalId,
        isSample: Boolean(created.isSample)
      });
      return created;
    },
    async updatePromptProposal(proposalId, patch) {
      const existing = await this.getPromptProposal(proposalId);
      if (!existing) return null;
      return proposalsCol.update(proposalId, patch);
    },

    // Agent Script Versions (v2 live baseline, v3+ drafts, Sarvam sync/commit/deploy/rollback)
    async listScriptVersions(agentId) {
      const q = agentId ? { agentId } : {};
      const items = await scriptVersionsCol.list(q, 'versionNumber');
      return items.sort((a, b) => (Number(b.versionNumber) || 0) - (Number(a.versionNumber) || 0));
    },
    async listLiveScriptVersions(agentId) {
      const q = { lifecycleStatus: 'live', ...(agentId ? { agentId } : {}) };
      const items = await scriptVersionsCol.list(q, 'versionNumber');
      return items.sort((a, b) => (Number(b.versionNumber) || 0) - (Number(a.versionNumber) || 0));
    },
    async getScriptVersion(versionId) {
      return scriptVersionsCol.get(versionId);
    },
    async getScriptVersionBySarvamVersion(agentId, sarvamAppVersion) {
      const targetNum = Number(sarvamAppVersion);
      if (!Number.isInteger(targetNum) || targetNum < 1) return null;
      const list = await this.listScriptVersions(agentId);
      return list.find((v) => Number(v.sarvamAppVersion) === targetNum) || null;
    },
    async createScriptVersion(payload) {
      const existing = await this.listScriptVersions(payload.agentId);
      const maxVer = existing.reduce((acc, v) => Math.max(acc, Number(v.versionNumber) || 0), 2);
      const versionNumber = Number.isInteger(Number(payload.versionNumber))
        ? Number(payload.versionNumber)
        : maxVer + 1;
      const versionId = payload.versionId || `ver-${randomUUID().slice(0, 8)}`;
      const created = await scriptVersionsCol.create({
        ...payload,
        versionId,
        versionNumber,
        revision: Number(payload.revision || 1),
        label: payload.label || `v${versionNumber}`
      });
      if (mode === 'local-json' && state) {
        state.pendingMongoSyncIds = [...new Set([...(state.pendingMongoSyncIds || []), versionId])];
        await persistLocal();
        await writeScriptBackupSnapshot('version_created');
      }
      await logActivity({
        type: 'script_version',
        title: `Script version ${created.label} (${created.lifecycleStatus}) created`,
        detail: created.commitNotes || `Agent ${created.agentId}`,
        entityId: versionId
      });
      return created;
    },
    async updateScriptVersion(versionId, patch, concurrencyOptions = {}) {
      const checkConcurrency = (current) => {
        if (!current) return null;
        if (
          concurrencyOptions?.expectedRevision !== undefined &&
          concurrencyOptions?.expectedRevision !== null &&
          concurrencyOptions?.expectedRevision !== ''
        ) {
          const curRev = Number(current.revision || 1);
          if (curRev !== Number(concurrencyOptions.expectedRevision)) {
            const err = new Error(
              `Concurrent edit detected: this script version was updated by another session (expected revision ${concurrencyOptions.expectedRevision}, current revision ${curRev}). Reload the latest draft before saving.`
            );
            err.statusCode = 409;
            err.code = 'CONCURRENT_EDIT_CONFLICT';
            err.currentVersion = current;
            throw err;
          }
        }
        if (concurrencyOptions?.expectedUpdatedAt && current.updatedAt && current.updatedAt !== concurrencyOptions.expectedUpdatedAt) {
          const err = new Error(
            'Concurrent edit detected: this script version changed since you opened it. Reload the latest draft before saving.'
          );
          err.statusCode = 409;
          err.code = 'CONCURRENT_EDIT_CONFLICT';
          err.currentVersion = current;
          throw err;
        }
        return current;
      };

      const current = await scriptVersionsCol.get(versionId);
      if (!current) return null;
      checkConcurrency(current);

      const nextRevision = Number(current.revision || 1) + 1;
      const ts = nowIso();
      if (mode === 'mongodb') {
        const filter = { versionId };
        if (concurrencyOptions?.expectedRevision !== undefined && concurrencyOptions?.expectedRevision !== null && concurrencyOptions?.expectedRevision !== '') {
          filter.revision = Number(concurrencyOptions.expectedRevision);
        }
        let updatedDoc = stripMongoMeta(
          await Models.AgentScriptVersion.findOneAndUpdate(
            filter,
            { ...patch, revision: nextRevision, updatedAt: ts },
            { returnDocument: 'after' }
          ).lean()
        );
        if (!updatedDoc) {
          const latest = await scriptVersionsCol.get(versionId);
          checkConcurrency(latest);
          return null;
        }
        // Keep the content seal in step with the persisted content (sync/transfer/pronunciation
        // metadata updates change editedConfig after the draft was first saved).
        if (patch.editedConfig && patch.contentChecksum === undefined) {
          const resealed = computeCanonicalScriptChecksum(updatedDoc.editedConfig || {}, updatedDoc.approvedPropertyFacts || []);
          if (resealed !== updatedDoc.contentChecksum) {
            const fixed = stripMongoMeta(
              await Models.AgentScriptVersion.findOneAndUpdate(
                { versionId },
                { contentChecksum: resealed },
                { returnDocument: 'after' }
              ).lean()
            );
            if (fixed) updatedDoc = fixed;
          }
        }
        invalidateCollectionCache('scriptVersions');
        return updatedDoc;
      }

      const idx = state.scriptVersions.findIndex((item) => item.versionId === versionId);
      if (idx === -1) return null;
      checkConcurrency(state.scriptVersions[idx]);
      state.scriptVersions[idx] = {
        ...state.scriptVersions[idx],
        ...patch,
        revision: nextRevision,
        updatedAt: ts
      };
      if (patch.editedConfig && patch.contentChecksum === undefined) {
        state.scriptVersions[idx].contentChecksum = computeCanonicalScriptChecksum(
          state.scriptVersions[idx].editedConfig || {},
          state.scriptVersions[idx].approvedPropertyFacts || []
        );
      }
      state.pendingMongoSyncIds = [...new Set([...(state.pendingMongoSyncIds || []), versionId])];
      await persistLocal();
      await writeScriptBackupSnapshot('version_updated');
      return state.scriptVersions[idx];
    },
    async recordScriptAudit(entry) {
      const writeCheck = await verifyPersistenceWritable();
      if (!writeCheck.ok) {
        const err = new Error(writeCheck.error || 'Audit storage is currently unavailable.');
        err.statusCode = 503;
        err.code = 'PERSISTENCE_UNAVAILABLE';
        throw err;
      }
      const ts = entry?.timestamp || nowIso();
      const doc = {
        auditId: entry?.auditId || `aud-${randomUUID().slice(0, 10)}`,
        agentId: String(entry?.agentId || ''),
        versionId: String(entry?.versionId || ''),
        action: String(entry?.action || 'script_event'),
        editor: String(entry?.editor || 'Admin'),
        editorEmail: String(entry?.editorEmail || ''),
        editorRole: String(entry?.editorRole || ''),
        previousVersion: entry?.previousVersion ?? null,
        newVersion: entry?.newVersion ?? null,
        timestamp: ts,
        changes: entry?.changes ?? null,
        sarvamResponse: entry?.sarvamResponse ?? null,
        deploymentVerificationResult: entry?.deploymentVerificationResult ?? null,
        createdAt: ts,
        updatedAt: ts
      };
      if (mode === 'mongodb' && scriptAuditsCol) {
        return scriptAuditsCol.create(doc);
      }
      await ensureLocalStateLoaded();
      state.scriptAudits = [doc, ...(state.scriptAudits || [])].slice(0, 300);
      await persistLocal();
      await writeScriptBackupSnapshot(`audit_${doc.action}`);
      return doc;
    },
    async listScriptAudits(agentId = '', limit = 50) {
      if (mode === 'mongodb' && scriptAuditsCol) {
        const q = agentId ? { agentId } : {};
        const items = await scriptAuditsCol.list(q, 'timestamp');
        return items.slice(0, limit);
      }
      await ensureLocalStateLoaded();
      const all = Array.isArray(state.scriptAudits) ? state.scriptAudits : [];
      return all
        .filter((a) => (!agentId || a.agentId === agentId))
        .slice(0, limit);
    },
    async ensureBaselineScriptVersion(agent, sarvamStatus = null) {
      if (!agent?.agentId) return null;
      const versions = await this.listScriptVersions(agent.agentId);
      if (versions.length > 0) return versions;
      const liveAppVer = Number(sarvamStatus?.appVersion) || Number(config.sarvamAppVersion) || 2;
      const baseline = await this.createScriptVersion({
        versionId: `ver-${agent.agentId}-v${liveAppVer}`,
        agentId: agent.agentId,
        versionNumber: liveAppVer,
        label: `v${liveAppVer} (Sarvam Live Baseline)`,
        sarvamAppId: sarvamStatus?.appId || config.samvaadExpectedAppId || 'm2wRealtyag-7f5317ef-b9aa',
        sarvamAppVersion: liveAppVer,
        sarvamDeploymentId: sarvamStatus?.deploymentId || config.samvaadExpectedDeploymentId || 'M2W-Bambora-4b37214a-9912',
        lifecycleStatus: sarvamStatus?.verified ? 'live' : 'committed',
        editedConfig: {
          name: agent.name,
          role: agent.role || '',
          primaryLanguage: agent.primaryLanguage || 'hi-IN',
          ttsModel: agent.ttsModel || 'bulbul:v4-flash',
          voice: agent.voice || 'simran_enhi_customer',
          sarvamVoiceInternalId: agent.sarvamVoiceInternalId || '01a0cf17-12bd-7de3-9df0-f607db604d52',
          voicePace: Number(agent.voicePace) || 1.03,
          voicePitch: Number.isFinite(Number(agent.voicePitch)) ? Number(agent.voicePitch) : 0,
          voiceLoudness: Number.isFinite(Number(agent.voiceLoudness)) ? Number(agent.voiceLoudness) : 1.0,
          interruptionEnabled: agent.interruptionEnabled !== false,
          interruptionSensitivity: agent.interruptionSensitivity || 'medium',
          silenceDetectionMs: Number(agent.silenceDetectionMs) || 850,
          minSpeechDurationMs: Number(agent.minSpeechDurationMs) || 180,
          silenceNudgeMessages: Array.isArray(agent.silenceNudgeMessages) ? agent.silenceNudgeMessages : [],
          inboundGreeting: agent.inboundGreeting || '',
          outboundGreeting: agent.outboundGreeting || '',
          systemPrompt: agent.systemPrompt || '',
          objectives: agent.objectives || [],
          knowledgeNotes: agent.knowledgeNotes || '',
          onStartToolEnabled: true,
          onEndWebhookEnabled: true
        },
        commitNotes: 'Baseline snapshot from existing active agent.',
        createdBy: 'System'
      });
      return [baseline];
    },

    // Human Call Transfers (idempotent by transferId, idempotencyKey, interactionId, forwardedInteractionId, or callId)
    async listTransfers(filters = {}) {
      const all = await transfersCol.list({}, 'transferAttemptedAt');
      const { policy, sets } = await getIsolationContext();
      const hasDateFilter = Boolean(filters.preset && filters.preset !== 'all') || Boolean(filters.dateFrom) || Boolean(filters.dateTo);
      const range = hasDateFilter
        ? resolveDateRangeWindow({
          preset: filters.preset || 'custom',
          dateFrom: filters.dateFrom || '',
          dateTo: filters.dateTo || ''
        })
        : null;
      return all.filter((t) => {
        if (!filters.includeArchived && t.archived) return false;
        if (!filters.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(t, sets, policy)) return false;
        if (filters.status && t.transferStatus !== filters.status) return false;
        if (filters.callbackStatus && t.callbackStatus !== filters.callbackStatus) return false;
        if (filters.callbackRequired !== undefined && filters.callbackRequired !== '') {
          const want = filters.callbackRequired === true || filters.callbackRequired === 'true' || filters.callbackRequired === '1';
          if (Boolean(t.callbackRequired) !== want) return false;
        }
        if (filters.callId && t.callId !== filters.callId) return false;
        if (filters.leadId && t.leadId !== filters.leadId) return false;
        if (filters.customerId && t.customerId !== filters.customerId) return false;
        if (range && !isIsoInIstRange(t.transferAttemptedAt || t.createdAt, range)) return false;
        if (filters.q) {
          const needle = String(filters.q).toLowerCase();
          const hay = [
            t.transferId, t.callId, t.interactionId, t.forwardedInteractionId,
            t.customerName, t.customerPhone, t.executiveName, t.transferDestination,
            t.transferTriggerReason, t.transferStatus, t.failureReason
          ].join(' ').toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    },
    async getTransfer(transferId, opts = {}) {
      const doc = await transfersCol.get(transferId);
      if (!doc || (!opts.includeArchived && doc.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!opts.includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(doc, sets, policy)) return null;
      return doc;
    },
    async getTransferByCallOrInteraction({ transferId, idempotencyKey, callId, interactionId, forwardedInteractionId, includeArchived = false } = {}) {
      if (transferId) {
        const byId = await this.getTransfer(transferId, { includeArchived });
        if (byId) return byId;
      }
      const cleanKey = String(idempotencyKey || '').trim();
      const cleanInt = String(interactionId || '').trim();
      const cleanFwd = String(forwardedInteractionId || '').trim();
      const cleanCall = String(callId || '').trim();
      let raw = null;
      if (mode === 'mongodb') {
        const ors = [];
        if (cleanKey) ors.push({ idempotencyKey: cleanKey });
        if (cleanInt) ors.push({ interactionId: cleanInt }, { forwardedInteractionId: cleanInt });
        if (cleanFwd) ors.push({ forwardedInteractionId: cleanFwd }, { interactionId: cleanFwd });
        if (cleanCall) ors.push({ callId: cleanCall });
        if (!ors.length) return null;
        raw = stripMongoMeta(await Models.CallTransfer.findOne({ $or: ors }).lean());
      } else {
        const list = Array.isArray(state.transfers) ? state.transfers : [];
        raw = list.find((t) =>
          (cleanKey && t.idempotencyKey === cleanKey) ||
          (cleanInt && (t.interactionId === cleanInt || t.forwardedInteractionId === cleanInt)) ||
          (cleanFwd && (t.forwardedInteractionId === cleanFwd || t.interactionId === cleanFwd)) ||
          (cleanCall && t.callId === cleanCall)
        ) || null;
      }
      if (!raw || (!includeArchived && raw.archived)) return null;
      const { policy, sets } = await getIsolationContext();
      if (!includeArchived && policy.strictIsolation && !isEligibleCallLinkedRecord(raw, sets, policy)) return null;
      return raw;
    },
    async upsertTransfer(payload) {
      const cleaned = cleanOptionalTransferKeys(payload);
      const existing = await this.getTransferByCallOrInteraction(cleaned);
      if (existing) {
        // Never downgrade a confirmed executive connection or overwrite completed callback
        const nextStatus = existing.transferStatus === 'connected_to_executive' && cleaned.transferStatus === 'status_not_confirmed'
          ? 'connected_to_executive'
          : (cleaned.transferStatus || existing.transferStatus);
        const nextCallbackCompleted = existing.callbackStatus === 'completed';
        const merged = {
          ...cleaned,
          transferId: existing.transferId,
          idempotencyKey: existing.idempotencyKey || cleaned.idempotencyKey || undefined,
          callId: existing.callId || cleaned.callId,
          interactionId: existing.interactionId || cleaned.interactionId || undefined,
          forwardedInteractionId: cleaned.forwardedInteractionId || existing.forwardedInteractionId || '',
          transferStatus: nextStatus,
          callbackRequired: nextCallbackCompleted ? false : Boolean(cleaned.callbackRequired ?? existing.callbackRequired),
          callbackStatus: nextCallbackCompleted ? 'completed' : (cleaned.callbackStatus || existing.callbackStatus),
          n8nNotified: Boolean(existing.n8nNotified || cleaned.n8nNotified)
        };
        const updated = await transfersCol.update(existing.transferId, merged);
  return { transfer: updated, created: false };
      }
      const transferId = cleaned.transferId || `tr-${randomUUID().slice(0, 10)}`;
      const created = await transfersCol.create({
        ...cleaned,
        transferId,
        transferAttemptedAt: cleaned.transferAttemptedAt || nowIso()
      });
      await logActivity({
        type: 'call_transfer',
        title: `Human call transfer ${created.transferStatus === 'connected_to_executive' ? 'connected' : 'logged'} (${created.callDirection})`,
        detail: `${created.customerName || created.customerPhone || created.callId} · Status: ${created.transferStatus}`,
        entityId: created.callId || transferId
      });
  return { transfer: created, created: true };
    },
    async updateTransfer(transferId, patch) {
      const existing = await this.getTransfer(transferId);
      if (!existing) return null;
      const updated = await transfersCol.update(transferId, patch);
      if (updated) {
        await logActivity({
          type: 'call_transfer',
          title: `Updated human transfer follow-up (${updated.callbackStatus})`,
          detail: `${updated.customerName || updated.callId} · ${updated.executiveName || ''}`,
          entityId: updated.callId || transferId
        });
      }
      return updated;
    },

    // Clear clearly-marked sample records
    async clearSampleData() {
      if (mode === 'mongodb') {
        await Promise.all([
          Models.Customer.deleteMany({ isSample: true }),
          Models.Lead.deleteMany({ isSample: true }),
          Models.CallRecord.deleteMany({ isSample: true }),
          Models.Transcript.deleteMany({ isSample: true }),
          Models.Recording.deleteMany({ isSample: true }),
          Models.Appointment.deleteMany({ isSample: true }),
          Models.Campaign.deleteMany({ isSample: true }),
          Models.ActivityLog.deleteMany({ isSample: true }),
          Models.CallTransfer.deleteMany({ isSample: true })
        ]);
      } else {
        state.customers = state.customers.filter((x) => !x.isSample);
        state.leads = state.leads.filter((x) => !x.isSample);
        state.calls = state.calls.filter((x) => !x.isSample);
        state.transcripts = state.transcripts.filter((x) => !x.isSample);
        state.recordings = state.recordings.filter((x) => !x.isSample);
        state.appointments = state.appointments.filter((x) => !x.isSample);
        state.campaigns = state.campaigns.filter((x) => !x.isSample);
        state.activities = state.activities.filter((x) => !x.isSample);
        state.transfers = (state.transfers || []).filter((x) => !x.isSample);
        await persistLocal();
      }
      return this.getAnalyticsOverview();
    },

    // Analytics overview (clearly distinguishes live vs sample metrics, and real telecom vs simulation)
    async getAnalyticsOverview(filters = {}) {
      const range = resolveDateRangeWindow({
        preset: filters.preset || (filters.dateFrom || filters.dateTo ? 'custom' : 'all'),
        dateFrom: filters.dateFrom || '',
        dateTo: filters.dateTo || ''
      });

      const [customers, leads, rawCalls, recordings, events, appointments, campaigns, activities, rawTransfers] = await Promise.all([
        this.listCustomers(),
        this.listLeads(),
        this.listCalls(),
        this.listRecordings(),
        this.listCallEvents(),
        this.listAppointments(),
        this.listCampaigns(),
        this.listActivities(25),
        this.listTransfers()
      ]);

      // Deduplicate calls by interactionId when present, else callId
      const dedupedMap = new Map();
      for (const c of rawCalls) {
        const key = c.interactionId ? `int:${c.interactionId}` : `call:${c.callId}`;
        if (!dedupedMap.has(key)) dedupedMap.set(key, c);
      }
      const allDedupedCalls = [...dedupedMap.values()];

      const isTelecomCall = (c) => (
        c.channel === 'samvaad_inbound' ||
        c.channel === 'samvaad_outbound' ||
        (!c.channel && Boolean(c.userPhoneNumber || c.agentPhoneNumber))
      );

      const calls = range.preset === 'all'
        ? allDedupedCalls
        : allDedupedCalls.filter((c) => isIsoInIstRange(c.startedAt || c.createdAt, range));
      const scopedLeads = range.preset === 'all'
        ? leads
        : leads.filter((l) => isIsoInIstRange(l.createdAt || l.updatedAt, range));
      const scopedAppointments = range.preset === 'all'
        ? appointments
        : appointments.filter((a) => isIsoInIstRange(a.createdAt || a.updatedAt, range));
      const scopedTransfers = range.preset === 'all'
        ? rawTransfers
        : rawTransfers.filter((t) => isIsoInIstRange(t.transferAttemptedAt || t.createdAt, range));

      const liveCalls = calls.filter((c) => !c.isSample);
      const sampleCalls = calls.filter((c) => c.isSample);
      const liveLeads = scopedLeads.filter((l) => !l.isSample);
      const liveTransfers = scopedTransfers.filter((t) => !t.isSample);
      const liveCustomers = customers.filter((c) => !c.isSample);
      const retryPendingEvents = events.filter((e) => e.status === 'retry_pending').length;
      const samvaadCallsCount = liveCalls.filter((c) => c.channel === 'samvaad_inbound' || c.channel === 'samvaad_outbound').length;
      const storedRecordingsCount = recordings.filter((r) => r.status === 'stored').length;

      const summarize = (callSubset, leadSubset, apptSubset, transferSubset = []) => {
        const telecomSubset = callSubset.filter(isTelecomCall);
        const simulationSubset = callSubset.filter((c) => !isTelecomCall(c));
        const totalCalls = telecomSubset.length;
        const totalInbound = telecomSubset.filter((c) => c.direction === 'inbound').length;
        const totalOutbound = telecomSubset.filter((c) => c.direction === 'outbound').length;
        const answered = telecomSubset.filter((c) => c.status === 'completed' || c.status === 'active').length;
        const missed = telecomSubset.filter((c) => c.status === 'missed' || c.status === 'failed' || c.status === 'dropped').length;
        const completedAi = telecomSubset.filter((c) => c.status === 'completed').length;
        const nonZeroCalls = telecomSubset.filter((c) => Number(c.durationSeconds) > 0);
        const totalSec = telecomSubset.reduce((acc, c) => acc + (Number(c.durationSeconds) || 0), 0);
        const avgDurationSec = nonZeroCalls.length
          ? Math.round(nonZeroCalls.reduce((acc, c) => acc + Number(c.durationSeconds), 0) / nonZeroCalls.length)
          : 0;
        const totalCostUsd = Number(callSubset.reduce((acc, c) => acc + (Number(c.estimatedUsageCostUsd) || 0), 0).toFixed(4));
        const hotLeads = leadSubset.filter((l) => l.classification === 'HOT').length;
        const warmLeads = leadSubset.filter((l) => l.classification === 'WARM').length;
        const coldLeads = leadSubset.filter((l) => l.classification === 'COLD').length;
        const humanNeeded = leadSubset.filter((l) => l.classification === 'NEEDS_HUMAN').length;
        const doNotCallCount = leadSubset.filter((l) => l.doNotCall || l.classification === 'DO_NOT_CALL').length;
        const followupsNeeded = leadSubset.filter(
          (l) => !l.doNotCall && (l.followUpStatus === 'pending' || l.followUpStatus === 'in_progress' || l.classification === 'HOT' || l.classification === 'NEEDS_HUMAN')
        ).length;
        const followupsCompleted = leadSubset.filter((l) => l.followUpStatus === 'completed').length;
        const siteVisitRequests = apptSubset.filter((a) => a.status !== 'cancelled').length;
        const siteVisitsConfirmed = apptSubset.filter((a) => a.status === 'confirmed' || a.siteVisitConfirmed).length;
        const siteVisitsPending = apptSubset.filter((a) => a.status === 'requested' || a.status === 'needs_confirmation' || a.status === 'pending_verification').length;
        const successRatePct = telecomSubset.length ? Math.round((completedAi / telecomSubset.length) * 100) : 0;

        const transferRequests = transferSubset.length;
        const successfulTransfers = transferSubset.filter((t) => t.transferStatus === 'connected_to_executive').length;
        const unansweredTransfers = transferSubset.filter((t) => ['no_answer', 'failed', 'status_not_confirmed'].includes(t.transferStatus)).length;
        const callbacksPendingFromTransfers = transferSubset.filter(
          (t) => t.callbackRequired && t.callbackStatus !== 'completed'
        ).length;
  return {
          totalCalls,
          totalInboundCalls: totalInbound,
          totalOutboundCalls: totalOutbound,
          answeredCalls: answered,
          missedCalls: missed,
          aiConversationsCompleted: completedAi,
          answeredCallsWithDurationCount: nonZeroCalls.length,
          testSimulationCallsCount: simulationSubset.length,
          hotLeads,
          warmLeads,
          coldLeads,
          humanNeeded,
          doNotCallCount,
          followupsNeeded,
          followupsCompleted,
          siteVisitRequests,
          siteVisitsConfirmed,
          siteVisitsPending,
          avgCallDurationSeconds: avgDurationSec,
          totalCallMinutes: Number((totalSec / 60).toFixed(1)),
          estimatedApiUsageUsd: totalCostUsd,
          callSuccessRatePct: successRatePct,
          transferRequests,
          successfulTransfers,
          unansweredTransfers,
          callbacksPendingFromTransfers
        };
      };

      const dailyMap = new Map();
      for (const c of calls.filter(isTelecomCall)) {
        const day = toIstDateKey(c.startedAt || c.createdAt) || 'Unknown';
        const cur = dailyMap.get(day) || { date: day, inbound: 0, outbound: 0, completed: 0, sample: 0, live: 0 };
        if (c.direction === 'inbound') cur.inbound += 1;
        else cur.outbound += 1;
        if (c.status === 'completed') cur.completed += 1;
        if (c.isSample) cur.sample += 1;
        else cur.live += 1;
        dailyMap.set(day, cur);
      }
      const dailyCallVolume = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

      const leadBreakdown = ['HOT', 'WARM', 'COLD', 'UNKNOWN', 'NEEDS_HUMAN', 'NOT_INTERESTED', 'DO_NOT_CALL'].map((status) => ({
        name: status,
        value: scopedLeads.filter((l) => (l.classification || 'UNKNOWN') === status).length,
        live: liveLeads.filter((l) => (l.classification || 'UNKNOWN') === status).length
      })).filter((row) => row.value > 0);

      const campaignPerformance = campaigns.map((camp) => ({
        name: camp.name.replace(' (Sample)', ''),
        total: camp.stats?.total || camp.leadIds?.length || 0,
        completed: camp.stats?.completed || 0,
        hotLeads: camp.stats?.hotLeads || 0,
        failed: camp.stats?.failed || 0,
        isSample: Boolean(camp.isSample)
      }));

      const recentActivities = range.preset === 'all'
        ? activities
        : activities.filter((a) => isIsoInIstRange(a.createdAt, range));
  return {
        isProduction: Boolean(config.isProd),
        hasLiveData: liveCalls.length > 0 || liveLeads.length > 0 || liveCustomers.length > 0,
        hasSampleData: sampleCalls.length > 0 || scopedLeads.some((l) => l.isSample),
        customersCount: liveCustomers.length,
        samvaadCallsCount,
        storedRecordingsCount,
        retryPendingEventsCount: retryPendingEvents,
        combined: summarize(calls, scopedLeads, scopedAppointments, scopedTransfers),
        liveOnly: summarize(liveCalls, liveLeads, scopedAppointments.filter((a) => !a.isSample), liveTransfers),
        dailyCallVolume,
        leadClassification: leadBreakdown,
        campaignPerformance,
        recentActivities,
        meta: {
          dateRange: range,
          dbMode: mode,
          telecomOnlyForPhoneMetrics: true,
          avgDurationDenominator: 'completed_or_non_zero_telecom_calls',
          successRateFormula: 'completed_telecom_calls / total_telecom_calls'
        }
      };
    }
  };
}
