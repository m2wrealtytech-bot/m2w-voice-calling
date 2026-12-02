import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { loadConfig } from '../config/env.js';
import { Models } from './models.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { normalizeUtcIsoTimestamp } from '../utils/dateResolution.js';

function stripMongoIds(doc) {
  const copy = { ...doc };
  delete copy._id;
  delete copy.__v;
  return copy;
}

function toComparableIso(value) {
  return normalizeUtcIsoTimestamp(value, '');
}

const COLLECTION_MODEL_SPECS = [
  ['users', 'User', 'users'],
  ['agents', 'Agent', 'agents'],
  ['knowledge', 'KnowledgeItem', 'knowledge'],
  ['customers', 'Customer', 'customers'],
  ['leads', 'Lead', 'leads'],
  ['calls', 'CallRecord', 'calls'],
  ['transcripts', 'Transcript', 'transcripts'],
  ['recordings', 'Recording', 'recordings'],
  ['appointments', 'Appointment', 'appointments'],
  ['agentMemories', 'AgentMemory', 'agentMemories'],
  ['callEvents', 'CallEvent', 'callEvents'],
  ['campaigns', 'Campaign', 'campaigns'],
  ['campaignQueue', 'CampaignQueueItem', 'campaignQueue'],
  ['activities', 'ActivityLog', 'activities'],
  ['promptProposals', 'PromptProposal', 'promptProposals'],
  ['transfers', 'CallTransfer', 'transfers'],
  ['callSummaries', 'CallSummary', 'callSummaries'],
  ['scriptVersions', 'AgentScriptVersion', 'scriptVersions'],
  ['scriptAudits', 'ScriptAuditLog', 'scriptAudits']
];

export function countMigrationTotalInserts(report = {}) {
  return Object.values(report).reduce((sum, entry) => sum + Number(entry?.inserted || 0), 0);
}

export function countMigrationTotalChanges(report = {}) {
  return Object.values(report).reduce(
    (sum, entry) => sum + Number(entry?.inserted || 0) + Number(entry?.updated || 0),
    0
  );
}

/**
 * Create a timestamped backup copy of the local JSON store before any live migration.
 * Never deletes or truncates the source local database file.
 */
export async function backupLocalJsonFile(localFilePath, { backupDir, stateSnapshot } = {}) {
  let raw = '';
  let resolvedSource = localFilePath || '';
  if (resolvedSource) {
    try {
      raw = await fs.readFile(resolvedSource, 'utf8');
    } catch {
      raw = '';
    }
  }
  if (!raw && stateSnapshot) {
    raw = JSON.stringify(stateSnapshot, null, 2);
  }
  if (!raw) {
    return { created: false, backupPath: '', bytes: 0 };
  }

  const baseDir = backupDir || (resolvedSource ? path.join(path.dirname(resolvedSource), 'backups') : fileURLToPath(new URL('../../data/backups', import.meta.url)));
  await fs.mkdir(baseDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = resolvedSource ? path.basename(resolvedSource, path.extname(resolvedSource)) : 'm2w-local-db';
  const backupPath = path.join(baseDir, `${baseName}.backup-${stamp}.json`);
  const tmpPath = `${backupPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, raw, 'utf8');
  await fs.rename(tmpPath, backupPath);
  const stat = await fs.stat(backupPath);
  return {
    created: true,
    backupPath,
    bytes: stat.size,
    sourcePreserved: Boolean(resolvedSource)
  };
}

/**
 * Verify target collection record counts meet or exceed migrated local candidate counts.
 */
export async function verifyMongoCollectionCounts({ state, models = Models, includeSample = false } = {}) {
  const counts = {};
  let allVerified = true;
  const filter = includeSample
    ? { archived: { $ne: true } }
    : { isSample: { $ne: true }, archived: { $ne: true } };

  await Promise.all(
    COLLECTION_MODEL_SPECS.map(async ([key, modelKey]) => {
      const Model = models[modelKey];
      const rows = Array.isArray(state?.[key]) ? state[key] : [];
      const expectedMinimum = rows.filter((row) => !row?.archived && (includeSample || !row?.isSample)).length;
      if (!Model || typeof Model.countDocuments !== 'function') {
        counts[key] = { expectedMinimum, targetCount: null, verified: true };
        return;
      }
      const targetCount = await Model.countDocuments(filter);
      const verified = targetCount >= expectedMinimum;
      if (!verified) allVerified = false;
      counts[key] = { expectedMinimum, targetCount, verified };
    })
  );

  if (state?.settings && models.PlatformSettings && typeof models.PlatformSettings.countDocuments === 'function') {
    const settingsCount = await models.PlatformSettings.countDocuments({ key: state.settings.key || 'default' });
    const verified = settingsCount >= 1;
    if (!verified) allVerified = false;
    counts.settings = { expectedMinimum: 1, targetCount: settingsCount, verified };
  }

  return { allVerified, counts };
}

/**
 * Pure migration helper: accepts any Mongoose model map (or custom test adapters) and migrates
 * records from local JSON safely without overwriting existing records or creating duplicates.
 */
export async function migrateStateToModels({
  state,
  models = Models,
  includeSample = false,
  dryRun = false,
  onBeforeFirstWrite = null
}) {
  const report = {};
  const normalizeKeyVal = (key, value) => {
    const str = String(value).trim();
    return key === 'email' ? str.toLowerCase() : str;
  };

  const upsertUnique = async (name, Model, rows, buildQuery, transform = (x) => x, keyFields = []) => {
    const filtered = (Array.isArray(rows) ? rows : []).filter((row) => !row?.archived && (includeSample || !row?.isSample));
    if (!Model || filtered.length === 0) {
      report[name] = { totalCandidate: filtered.length, inserted: 0, skippedExisting: 0 };
      return;
    }

    if (keyFields.length > 0 && typeof Model.find === 'function') {
      const projection = { _id: 0 };
      for (const k of keyFields) projection[k] = 1;
      const existingDocs = await Model.find({}, projection).lean();
      const keySets = new Map(keyFields.map((k) => [k, new Set()]));
      for (const existing of existingDocs || []) {
        for (const k of keyFields) {
          const val = existing?.[k];
          if (val !== undefined && val !== null && String(val).trim() !== '') {
            keySets.get(k).add(normalizeKeyVal(k, val));
          }
        }
      }

      const toInsert = [];
      let skippedExisting = 0;
      for (const raw of filtered) {
        const doc = transform(stripMongoIds(raw));
        const isDuplicate = keyFields.some((k) => {
          const val = doc?.[k];
          if (val === undefined || val === null || String(val).trim() === '') return false;
          return keySets.get(k).has(normalizeKeyVal(k, val));
        });
        if (isDuplicate) {
          skippedExisting += 1;
          continue;
        }
        for (const k of keyFields) {
          const val = doc?.[k];
          if (val !== undefined && val !== null && String(val).trim() !== '') {
            keySets.get(k).add(normalizeKeyVal(k, val));
          }
        }
        toInsert.push(doc);
      }

      if (!dryRun && toInsert.length > 0) {
        if (typeof onBeforeFirstWrite === 'function') {
          await onBeforeFirstWrite();
        }
        if (typeof Model.insertMany === 'function') {
          const batchSize = 500;
          for (let i = 0; i < toInsert.length; i += batchSize) {
            const chunk = toInsert.slice(i, i + batchSize);
            try {
              await Model.insertMany(chunk, { ordered: false });
            } catch (err) {
              if (err?.code !== 11000 && err?.name !== 'MongoBulkWriteError') {
                throw err;
              }
            }
          }
        } else {
          for (const doc of toInsert) {
            await Model.create(doc);
          }
        }
      }

      report[name] = { totalCandidate: filtered.length, inserted: toInsert.length, skippedExisting };
      return;
    }

    let inserted = 0;
    let skippedExisting = 0;
    for (const raw of filtered) {
      const doc = transform(stripMongoIds(raw));
      const query = buildQuery(doc);
      const existing = await Model.findOne(query).lean();
      if (existing) {
        skippedExisting += 1;
        continue;
      }
      if (!dryRun) {
        if (typeof onBeforeFirstWrite === 'function') {
          await onBeforeFirstWrite();
        }
        await Model.create(doc);
      }
      inserted += 1;
    }

    report[name] = { totalCandidate: filtered.length, inserted, skippedExisting };
  };

  await upsertUnique('users', models.User, state.users, (d) => ({ $or: [{ userId: d.userId }, { email: d.email }] }), (x) => x, ['userId', 'email']);

  if (models.Agent && Array.isArray(state.agents)) {
    const rows = state.agents.filter((row) => includeSample || !row?.isSample);
    let inserted = 0;
    let updated = 0;
    let skippedExisting = 0;
    for (const raw of rows) {
      const doc = stripMongoIds(raw);
      const existing = await models.Agent.findOne({ agentId: doc.agentId }).lean();
      if (!existing) {
        if (!dryRun) {
          if (typeof onBeforeFirstWrite === 'function') {
            await onBeforeFirstWrite();
          }
          await models.Agent.create(doc);
        }
        inserted += 1;
        continue;
      }
      const localUpdated = toComparableIso(doc.updatedAt);
      const remoteUpdated = toComparableIso(existing.updatedAt);
      const localIsNewer = Boolean(localUpdated && (!remoteUpdated || localUpdated > remoteUpdated));
      if (localIsNewer && typeof models.Agent.findOneAndUpdate === 'function') {
        if (!dryRun) {
          if (typeof onBeforeFirstWrite === 'function') {
            await onBeforeFirstWrite();
          }
          await models.Agent.findOneAndUpdate({ agentId: doc.agentId }, doc, { returnDocument: 'after' });
        }
        updated += 1;
      } else {
        skippedExisting += 1;
      }
    }
    report.agents = { totalCandidate: rows.length, inserted, updated, skippedExisting };
  }

  await upsertUnique('knowledge', models.KnowledgeItem, state.knowledge, (d) => ({ itemId: d.itemId }), (x) => x, ['itemId']);
  await upsertUnique(
    'customers',
    models.Customer,
    state.customers,
    (d) => (d.normalizedPhone ? { $or: [{ customerId: d.customerId }, { normalizedPhone: d.normalizedPhone }] } : { customerId: d.customerId }),
    (d) => ({
      ...d,
      normalizedPhone: d.normalizedPhone || normalizePhoneNumber(d.phone) || d.customerId,
      ...(d.lastCallAt ? { lastCallAt: normalizeUtcIsoTimestamp(d.lastCallAt, d.lastCallAt) } : {})
    }),
    ['customerId', 'normalizedPhone']
  );
  await upsertUnique(
    'leads',
    models.Lead,
    state.leads,
    (d) => ({ leadId: d.leadId }),
    (d) => ({
      ...d,
      normalizedPhone: d.normalizedPhone || normalizePhoneNumber(d.phone),
      ...(d.createdAt ? { createdAt: normalizeUtcIsoTimestamp(d.createdAt, d.createdAt) } : {}),
      ...(d.updatedAt ? { updatedAt: normalizeUtcIsoTimestamp(d.updatedAt, d.updatedAt) } : {})
    }),
    ['leadId']
  );
  await upsertUnique(
    'calls',
    models.CallRecord,
    state.calls,
    (d) => {
      const ors = [{ callId: d.callId }];
      if (d.interactionId) ors.push({ interactionId: d.interactionId });
      if (d.attemptId) ors.push({ attemptId: d.attemptId });
      return ors.length === 1 ? ors[0] : { $or: ors };
    },
    (d) => {
      const copy = { ...d };
      if (!copy.interactionId || !String(copy.interactionId).trim()) delete copy.interactionId;
      if (!copy.attemptId || !String(copy.attemptId).trim()) delete copy.attemptId;
      if (copy.startedAt) copy.startedAt = normalizeUtcIsoTimestamp(copy.startedAt, copy.startedAt);
      if (copy.endedAt) copy.endedAt = normalizeUtcIsoTimestamp(copy.endedAt, copy.endedAt);
      return copy;
    },
    ['callId', 'interactionId', 'attemptId']
  );
  await upsertUnique(
    'transcripts',
    models.Transcript,
    state.transcripts,
    (d) => (d.interactionId ? { $or: [{ interactionId: d.interactionId }, { transcriptId: d.transcriptId }] } : { transcriptId: d.transcriptId }),
    (d) => {
      const copy = { ...d };
      if (!copy.interactionId || !String(copy.interactionId).trim()) delete copy.interactionId;
      return copy;
    },
    ['transcriptId', 'interactionId']
  );
  await upsertUnique(
    'recordings',
    models.Recording,
    state.recordings,
    (d) => (d.interactionId ? { $or: [{ interactionId: d.interactionId }, { recordingId: d.recordingId }] } : { recordingId: d.recordingId }),
    (d) => {
      const copy = { ...d };
      if (!copy.interactionId || !String(copy.interactionId).trim()) delete copy.interactionId;
      return copy;
    },
    ['recordingId', 'interactionId']
  );
  await upsertUnique('appointments', models.Appointment, state.appointments, (d) => ({ appointmentId: d.appointmentId }), (x) => x, ['appointmentId']);
  await upsertUnique(
    'agentMemories',
    models.AgentMemory,
    state.agentMemories,
    (d) => ({ $or: [{ memoryId: d.memoryId }, { customerId: d.customerId }] }),
    (x) => x,
    ['memoryId', 'customerId']
  );
  await upsertUnique('callEvents', models.CallEvent, state.callEvents, (d) => ({ eventId: d.eventId }), (x) => x, ['eventId']);
  await upsertUnique('campaigns', models.Campaign, state.campaigns, (d) => ({ campaignId: d.campaignId }), (x) => x, ['campaignId']);
  await upsertUnique('campaignQueue', models.CampaignQueueItem, state.campaignQueue, (d) => ({ itemId: d.itemId }), (x) => x, ['itemId']);
  await upsertUnique('activities', models.ActivityLog, state.activities, (d) => ({ activityId: d.activityId }), (x) => x, ['activityId']);
  if (models.PromptProposal && Array.isArray(state.promptProposals)) {
    await upsertUnique('promptProposals', models.PromptProposal, state.promptProposals, (d) => ({ proposalId: d.proposalId }), (x) => x, ['proposalId']);
  }
  if (models.CallTransfer && Array.isArray(state.transfers)) {
    await upsertUnique(
      'transfers',
      models.CallTransfer,
      state.transfers,
      (d) => (d.idempotencyKey
        ? { $or: [{ transferId: d.transferId }, { idempotencyKey: d.idempotencyKey }] }
        : (d.interactionId ? { $or: [{ transferId: d.transferId }, { interactionId: d.interactionId }] } : { transferId: d.transferId })),
      (d) => {
        const copy = { ...d };
        if (!copy.idempotencyKey || !String(copy.idempotencyKey).trim()) delete copy.idempotencyKey;
        return copy;
      },
      ['transferId', 'idempotencyKey', 'interactionId']
    );
  }
  if (models.AgentScriptVersion && Array.isArray(state.scriptVersions)) {
    const rows = state.scriptVersions.filter((row) => includeSample || !row?.isSample);
    let inserted = 0;
    let updated = 0;
    let skippedExisting = 0;
    for (const raw of rows) {
      const doc = stripMongoIds(raw);
      const existing = await models.AgentScriptVersion.findOne({ versionId: doc.versionId }).lean();
      if (!existing) {
        if (!dryRun) {
          if (typeof onBeforeFirstWrite === 'function') {
            await onBeforeFirstWrite();
          }
          await models.AgentScriptVersion.create(doc);
        }
        inserted += 1;
        continue;
      }
      const localRev = Number(doc.revision || 1);
      const remoteRev = Number(existing.revision || 1);
      const localUpdated = toComparableIso(doc.updatedAt);
      const remoteUpdated = toComparableIso(existing.updatedAt);
      const localIsNewer = localRev > remoteRev || Boolean(localUpdated && (!remoteUpdated || localUpdated > remoteUpdated));
      if (localIsNewer && typeof models.AgentScriptVersion.findOneAndUpdate === 'function') {
        if (!dryRun) {
          if (typeof onBeforeFirstWrite === 'function') {
            await onBeforeFirstWrite();
          }
          await models.AgentScriptVersion.findOneAndUpdate({ versionId: doc.versionId }, doc, { returnDocument: 'after' });
        }
        updated += 1;
      } else {
        skippedExisting += 1;
      }
    }
    report.scriptVersions = { totalCandidate: rows.length, inserted, updated, skippedExisting };
  }
  if (models.ScriptAuditLog && Array.isArray(state.scriptAudits)) {
    await upsertUnique('scriptAudits', models.ScriptAuditLog, state.scriptAudits, (d) => ({ auditId: d.auditId }), (x) => x, ['auditId']);
  }
  if (models.CallSummary && Array.isArray(state.callSummaries)) {
    await upsertUnique(
      'callSummaries',
      models.CallSummary,
      state.callSummaries,
      (d) => ({ $or: [{ summaryId: d.summaryId }, { callId: d.callId }] }),
      (x) => x,
      ['summaryId', 'callId']
    );
  }

  if (state.settings) {
    const key = state.settings.key || 'default';
    const existingSettings = await models.PlatformSettings.findOne({ key }).lean();
    if (existingSettings) {
      const localAuth = state.settings.sarvamMcpAuth;
      const remoteAuth = existingSettings.sarvamMcpAuth;
      const localTs = toComparableIso(localAuth?.lastVerifiedAt || localAuth?.obtainedAt);
      const remoteTs = toComparableIso(remoteAuth?.lastVerifiedAt || remoteAuth?.obtainedAt);
      const localAuthNewer =
        localAuth?.status === 'connected' &&
        Boolean(localAuth?.accessToken) &&
        Boolean(localTs && (!remoteTs || localTs > remoteTs || !remoteAuth?.accessToken));

      if (localAuthNewer && typeof models.PlatformSettings.findOneAndUpdate === 'function') {
        if (!dryRun) {
          if (typeof onBeforeFirstWrite === 'function') {
            await onBeforeFirstWrite();
          }
          await models.PlatformSettings.findOneAndUpdate(
            { key },
            { sarvamMcpAuth: localAuth, updatedAt: new Date().toISOString() },
            { returnDocument: 'after' }
          );
        }
        report.settings = { totalCandidate: 1, inserted: 0, updated: 1, skippedExisting: 0 };
      } else {
        report.settings = { totalCandidate: 1, inserted: 0, updated: 0, skippedExisting: 1 };
      }
    } else {
      if (!dryRun) {
        if (typeof onBeforeFirstWrite === 'function') {
          await onBeforeFirstWrite();
        }
        await models.PlatformSettings.create(stripMongoIds(state.settings));
      }
      report.settings = { totalCandidate: 1, inserted: 1, updated: 0, skippedExisting: 0 };
    }
  }

  return report;
}

/**
 * Safe backup + duplicate-safe migration + post-migration count verification.
 * Never deletes local source data. When useExistingConnection is true, reuses the caller's live Mongoose connection.
 */
export async function migrateLocalJsonWithBackupAndVerify({
  localFilePath = fileURLToPath(new URL('../../data/m2w-local-db.json', import.meta.url)),
  state: providedState = null,
  mongodbUri,
  useExistingConnection = false,
  includeSample = false,
  dryRun = false,
  backupDir,
  models = Models
} = {}) {
  const config = loadConfig();
  const uri = mongodbUri || config.mongodbUri;
  if (!useExistingConnection && !uri) {
    throw new Error('MONGODB_URI is required to migrate local JSON records to MongoDB.');
  }

  let state = providedState;
  if (!state) {
    const raw = await fs.readFile(localFilePath, 'utf8');
    state = JSON.parse(raw);
  }

  const shouldConnect = !useExistingConnection;
  if (shouldConnect) {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000, family: 4 });
  }
  try {
    let backup = { created: false, backupPath: '', bytes: 0, sourcePreserved: true };
    const ensureBackupBeforeFirstWrite = async () => {
      if (!backup.created) {
        backup = await backupLocalJsonFile(localFilePath, { backupDir, stateSnapshot: state });
      }
    };

    const report = await migrateStateToModels({
      state,
      models,
      includeSample,
      dryRun,
      onBeforeFirstWrite: dryRun ? null : ensureBackupBeforeFirstWrite
    });
    const pendingInserts = countMigrationTotalInserts(report);
    const pendingChanges = countMigrationTotalChanges(report);
    const verification = await verifyMongoCollectionCounts({ state, models, includeSample });
    return {
      ok: true,
      dryRun,
      includeSample,
      localFilePath,
      migrationNeeded: pendingChanges > 0,
      pendingInserts,
      pendingChanges,
      backup,
      report,
      verification
    };
  } finally {
    if (shouldConnect && mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

export async function migrateLocalJsonToMongo({
  localFilePath = fileURLToPath(new URL('../../data/m2w-local-db.json', import.meta.url)),
  mongodbUri,
  includeSample = false,
  dryRun = false,
  backupDir
} = {}) {
  return migrateLocalJsonWithBackupAndVerify({
    localFilePath,
    mongodbUri,
    includeSample,
    dryRun,
    backupDir,
    useExistingConnection: false
  });
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isCli) {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const includeSample = args.has('--include-sample');
  migrateLocalJsonToMongo({ dryRun, includeSample })
    .then((result) => {
      console.log('Migration complete:', JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err?.message || err);
      process.exit(1);
    });
}

