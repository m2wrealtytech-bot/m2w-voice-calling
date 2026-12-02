import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { loadConfig } from '../config/env.js';
import { Models } from './models.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import {
  buildEligibleCallLookupSets,
  extractCallTimestampMs,
  isEligibleAppointmentForPolicy,
  isEligibleCallLinkedRecord,
  isEligibleCallRecord,
  isEligibleCampaignForPolicy,
  isEligibleCustomerForPolicy,
  isEligibleLeadForPolicy,
  isEligibleMemoryForPolicy,
  resolveCallingIsolationPolicy
} from '../utils/callingNumberIsolation.js';

function stripMongoIds(doc) {
  const copy = { ...doc };
  delete copy._id;
  delete copy.__v;
  return copy;
}

const ARCHIVE_TARGET_SPECS = [
  { key: 'calls', model: Models.CallRecord, archiveCol: 'archived_callrecords', idField: 'callId' },
  { key: 'customers', model: Models.Customer, archiveCol: 'archived_customers', idField: 'customerId' },
  { key: 'leads', model: Models.Lead, archiveCol: 'archived_leads', idField: 'leadId' },
  { key: 'transcripts', model: Models.Transcript, archiveCol: 'archived_transcripts', idField: 'transcriptId' },
  { key: 'recordings', model: Models.Recording, archiveCol: 'archived_recordings', idField: 'recordingId' },
  { key: 'callSummaries', model: Models.CallSummary, archiveCol: 'archived_callsummaries', idField: 'summaryId' },
  { key: 'transfers', model: Models.CallTransfer, archiveCol: 'archived_calltransfers', idField: 'transferId' },
  { key: 'appointments', model: Models.Appointment, archiveCol: 'archived_appointments', idField: 'appointmentId' },
  { key: 'agentMemories', model: Models.AgentMemory, archiveCol: 'archived_agentmemories', idField: 'memoryId' },
  { key: 'promptProposals', model: Models.PromptProposal, archiveCol: 'archived_promptproposals', idField: 'proposalId' },
  { key: 'callEvents', model: Models.CallEvent, archiveCol: 'archived_callevents', idField: 'eventId' },
  { key: 'campaigns', model: Models.Campaign, archiveCol: 'archived_campaigns', idField: 'campaignId' },
  { key: 'campaignQueue', model: Models.CampaignQueueItem, archiveCol: 'archived_campaignqueueitems', idField: 'itemId' },
  { key: 'activities', model: Models.ActivityLog, archiveCol: 'archived_activitylogs', idField: 'activityId' }
];

async function writeJsonAtomically(targetPath, data) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, targetPath);
}

export async function runCallingNumberIsolationCleanup({
  dryRun = false,
  localDbPath = fileURLToPath(new URL('../../data/m2w-local-db.json', import.meta.url)),
  backupDir = fileURLToPath(new URL('../../data/backups', import.meta.url))
} = {}) {
  const config = loadConfig();
  const policy = resolveCallingIsolationPolicy(config);
  if (!config.mongodbUri) {
    throw new Error('MONGODB_URI is required to run calling number isolation cleanup.');
  }

  let connectedHere = false;
  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(config.mongodbUri, { serverSelectionTimeoutMS: 8000 });
    connectedHere = true;
  }

  try {
    const db = mongoose.connection.db;
    const timestampTag = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = path.join(backupDir, `pre-isolation-${timestampTag}.json`);

    const [
      users,
      agents,
      scriptVersions,
      scriptAudits,
      knowledge,
      settingsDoc,
      rawCalls,
      rawCustomers,
      rawLeads,
      rawTranscripts,
      rawRecordings,
      rawSummaries,
      rawTransfers,
      rawAppointments,
      rawMemories,
      rawProposals,
      rawEvents,
      rawCampaigns,
      rawCampaignQueue,
      rawActivities
    ] = await Promise.all([
      Models.User.find({}).lean(),
      Models.Agent.find({}).lean(),
      Models.AgentScriptVersion.find({}).lean(),
      Models.ScriptAuditLog.find({}).lean(),
      Models.KnowledgeItem.find({}).lean(),
      Models.PlatformSettings.findOne({ key: 'default' }).lean(),
      Models.CallRecord.find({}).lean(),
      Models.Customer.find({}).lean(),
      Models.Lead.find({}).lean(),
      Models.Transcript.find({}).lean(),
      Models.Recording.find({}).lean(),
      Models.CallSummary.find({}).lean(),
      Models.CallTransfer.find({}).lean(),
      Models.Appointment.find({}).lean(),
      Models.AgentMemory.find({}).lean(),
      Models.PromptProposal.find({}).lean(),
      Models.CallEvent.find({}).lean(),
      Models.Campaign.find({}).lean(),
      Models.CampaignQueueItem.find({}).lean(),
      Models.ActivityLog.find({}).lean()
    ]);

    let localJsonSnapshot = null;
    try {
      localJsonSnapshot = JSON.parse(await fs.readFile(localDbPath, 'utf8'));
    } catch {
      localJsonSnapshot = null;
    }

    const fullBackupPayload = {
      backedUpAt: new Date().toISOString(),
      policy,
      mongodbCollections: {
        users: users.map(stripMongoIds),
        agents: agents.map(stripMongoIds),
        scriptVersions: scriptVersions.map(stripMongoIds),
        scriptAudits: scriptAudits.map(stripMongoIds),
        knowledge: knowledge.map(stripMongoIds),
        settings: settingsDoc ? stripMongoIds(settingsDoc) : null,
        calls: rawCalls.map(stripMongoIds),
        customers: rawCustomers.map(stripMongoIds),
        leads: rawLeads.map(stripMongoIds),
        transcripts: rawTranscripts.map(stripMongoIds),
        recordings: rawRecordings.map(stripMongoIds),
        callSummaries: rawSummaries.map(stripMongoIds),
        transfers: rawTransfers.map(stripMongoIds),
        appointments: rawAppointments.map(stripMongoIds),
        agentMemories: rawMemories.map(stripMongoIds),
        promptProposals: rawProposals.map(stripMongoIds),
        callEvents: rawEvents.map(stripMongoIds),
        campaigns: rawCampaigns.map(stripMongoIds),
        campaignQueue: rawCampaignQueue.map(stripMongoIds),
        activities: rawActivities.map(stripMongoIds)
      },
      localJsonSnapshot
    };

    if (!dryRun) {
      await writeJsonAtomically(backupPath, fullBackupPayload);
      const stat = await fs.stat(backupPath);
      if (!stat.size) {
        throw new Error('Full backup verification failed: empty backup file.');
      }
    }

    const eligibleCalls = rawCalls.filter((c) => isEligibleCallRecord(c, policy));
    const sets = buildEligibleCallLookupSets(eligibleCalls);

    const eligibleCustomers = rawCustomers.filter((c) => isEligibleCustomerForPolicy(c, sets, policy));
    const eligibleLeads = rawLeads.filter((l) => isEligibleLeadForPolicy(l, sets, policy));

    const eligibleCallIdSet = new Set(eligibleCalls.map((c) => c.callId));
    const eligibleCustomerIdSet = new Set(eligibleCustomers.map((c) => c.customerId));
    const eligibleLeadIdSet = new Set(eligibleLeads.map((l) => l.leadId));
    sets.customerIds = new Set([...sets.customerIds, ...eligibleCustomerIdSet]);
    sets.leadIds = new Set([...sets.leadIds, ...eligibleLeadIdSet]);

    const keepByKey = {
      calls: eligibleCalls,
      customers: eligibleCustomers,
      leads: eligibleLeads,
      transcripts: rawTranscripts.filter((t) => isEligibleCallLinkedRecord(t, sets, policy)),
      recordings: rawRecordings.filter((r) => isEligibleCallLinkedRecord(r, sets, policy)),
      callSummaries: rawSummaries.filter((s) => isEligibleCallLinkedRecord(s, sets, policy)),
      transfers: rawTransfers.filter((t) => isEligibleCallLinkedRecord(t, sets, policy)),
      appointments: rawAppointments.filter((a) => isEligibleAppointmentForPolicy(a, sets, policy)),
      agentMemories: rawMemories.filter((m) => isEligibleMemoryForPolicy(m, sets, policy)),
      promptProposals: rawProposals.filter((p) => isEligibleCallLinkedRecord(p, sets, policy)),
      callEvents: rawEvents.filter((e) => {
        if (!isEligibleCallLinkedRecord(e, sets, policy, { allowSystemPostCutoff: true })) return false;
        if (!e.callId && !e.interactionId && !e.attemptId && e.metadata?.leadId && !eligibleLeadIdSet.has(e.metadata.leadId)) {
          return false;
        }
        return true;
      }),
      campaigns: rawCampaigns.filter((c) => isEligibleCampaignForPolicy(c, policy))
    };

    const eligibleCampaignIds = new Set(keepByKey.campaigns.map((c) => c.campaignId));
    keepByKey.campaignQueue = rawCampaignQueue.filter((q) => !q.archived && eligibleCampaignIds.has(q.campaignId));

    const eligibleTransferIds = new Set(keepByKey.transfers.map((t) => t.transferId));
    const eligibleProposalIds = new Set(keepByKey.promptProposals.map((p) => p.proposalId));
    const eligibleApptIds = new Set(keepByKey.appointments.map((a) => a.appointmentId));

    keepByKey.activities = rawActivities.filter((a) => {
      if (!a || a.archived || a.isSample) return false;
      const ts = extractCallTimestampMs(a, ['createdAt']);
      if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) return false;
      if (a.type === 'call') return eligibleCallIdSet.has(a.entityId);
      if (a.type === 'lead') return eligibleLeadIdSet.has(a.entityId);
      if (a.type === 'customer') return eligibleCustomerIdSet.has(a.entityId);
      if (a.type === 'call_transfer') return eligibleTransferIds.has(a.entityId) || eligibleCallIdSet.has(a.entityId);
      if (a.type === 'learning_proposal') return eligibleProposalIds.has(a.entityId);
      if (a.type === 'appointment') return eligibleApptIds.has(a.entityId);
      return true;
    });

    const rawByKey = {
      calls: rawCalls,
      customers: rawCustomers,
      leads: rawLeads,
      transcripts: rawTranscripts,
      recordings: rawRecordings,
      callSummaries: rawSummaries,
      transfers: rawTransfers,
      appointments: rawAppointments,
      agentMemories: rawMemories,
      promptProposals: rawProposals,
      callEvents: rawEvents,
      campaigns: rawCampaigns,
      campaignQueue: rawCampaignQueue,
      activities: rawActivities
    };

    const report = {};
    const archivedAt = new Date().toISOString();

    for (const spec of ARCHIVE_TARGET_SPECS) {
      const allRows = rawByKey[spec.key] || [];
      const keptRows = keepByKey[spec.key] || [];
      const keptIds = new Set(keptRows.map((r) => String(r._id)));
      const droppedRows = allRows.filter((r) => !keptIds.has(String(r._id)));
      const realHistorical = droppedRows.filter((r) => !r.isSample);
      const demoSample = droppedRows.filter((r) => r.isSample);

      report[spec.key] = {
        totalBefore: allRows.length,
        kept: keptRows.length,
        archivedHistorical: realHistorical.length,
        removedDemoSample: demoSample.length
      };

      if (!dryRun && droppedRows.length > 0) {
        if (realHistorical.length > 0) {
          const archCol = db.collection(spec.archiveCol);
          const ops = realHistorical.map((doc) => {
            const clean = stripMongoIds(doc);
            const filterKey = doc[spec.idField] ? { [spec.idField]: doc[spec.idField] } : { _id: doc._id };
            return {
              updateOne: {
                filter: filterKey,
                update: {
                  $set: {
                    ...clean,
                    archived: true,
                    archivedAt,
                    archiveReason: `calling_number_isolation:${policy.activeCallingNumber}`
                  }
                },
                upsert: true
              }
            };
          });
          await archCol.bulkWrite(ops, { ordered: false });
        }

        const dropObjectIds = droppedRows.map((d) => d._id).filter(Boolean);
        if (dropObjectIds.length > 0) {
          await spec.model.deleteMany({ _id: { $in: dropObjectIds } });
        }
      }
    }

    // Recalculate active Customer, Lead & AgentMemory stats strictly from eligible calls
    const sortedEligibleCalls = [...eligibleCalls].sort((a, b) =>
      String(a.startedAt || a.createdAt || '').localeCompare(String(b.startedAt || b.createdAt || ''))
    );

    if (!dryRun) {
      if (eligibleCallIdSet.size > 0) {
        await Models.CallRecord.updateMany(
          { callId: { $in: [...eligibleCallIdSet] } },
          { $set: { activeCallingNumber: policy.activeCallingNumber, archived: false } }
        );
      }

      for (const customer of eligibleCustomers) {
        const custPhone = normalizePhoneNumber(customer.normalizedPhone || customer.phone || '');
        const matchingCalls = sortedEligibleCalls.filter(
          (c) => c.customerId === customer.customerId || (custPhone && normalizePhoneNumber(c.normalizedPhone || c.userPhoneNumber) === custPhone)
        );
        const latest = matchingCalls[matchingCalls.length - 1] || null;
        await Models.Customer.updateOne(
          { customerId: customer.customerId },
          {
            $set: {
              activeCallingNumber: policy.activeCallingNumber,
              archived: false,
              totalCalls: matchingCalls.length,
              ...(latest ? { lastCallAt: latest.startedAt || latest.createdAt || '', lastInteractionId: latest.interactionId || latest.attemptId || '' } : {})
            }
          }
        );

        const mem = keepByKey.agentMemories.find(
          (m) => m.customerId === customer.customerId || (custPhone && normalizePhoneNumber(m.normalizedPhone || '') === custPhone)
        );
        if (mem && matchingCalls.length > 0) {
          const cleanHistory = matchingCalls
            .slice(-20)
            .reverse()
            .map((c) => ({
              interactionId: c.interactionId || c.attemptId || c.callId,
              callId: c.callId,
              direction: c.direction,
              date: c.startedAt || c.createdAt || '',
              summary: c.aiSummary || '',
              outcome: c.callOutcome || c.interestClassification || ''
            }));
          const latestWithSummary = [...matchingCalls].reverse().find((c) => c.aiSummary) || latest;
          await Models.AgentMemory.updateOne(
            { memoryId: mem.memoryId },
            {
              $set: {
                archived: false,
                interactionCount: matchingCalls.length,
                lastInteractionId: latest?.interactionId || latest?.attemptId || '',
                lastInteractionAt: latest?.startedAt || latest?.createdAt || '',
                previousSummary: latestWithSummary?.aiSummary || mem.previousSummary || '',
                followUpHistory: cleanHistory
              }
            }
          );
        }
      }

      for (const lead of eligibleLeads) {
        const leadPhone = normalizePhoneNumber(lead.normalizedPhone || lead.phone || '');
        const matchingCalls = sortedEligibleCalls.filter(
          (c) => c.leadId === lead.leadId || (lead.customerId && c.customerId === lead.customerId) || (leadPhone && normalizePhoneNumber(c.normalizedPhone || c.userPhoneNumber) === leadPhone)
        );
        const latest = matchingCalls[matchingCalls.length - 1] || null;
        await Models.Lead.updateOne(
          { leadId: lead.leadId },
          {
            $set: {
              activeCallingNumber: policy.activeCallingNumber,
              archived: false,
              ...(leadPhone ? { normalizedPhone: leadPhone, phone: leadPhone } : {}),
              ...(latest
                ? {
                    lastInteractionId: latest.interactionId || latest.attemptId || '',
                    lastCallDurationSeconds: Number(latest.durationSeconds || 0),
                    ...(latest.transcriptText ? { lastCallTranscript: latest.transcriptText } : {})
                  }
                : {})
            }
          }
        );
      }

      // Persist activeCallingNumber & activation cutoff in PlatformSettings
      await Models.PlatformSettings.updateOne(
        { key: 'default' },
        {
          $set: {
            'businessProfile.supportPhone': policy.activeCallingNumber,
            'sarvamVoiceStatus.activeCallingNumber': policy.activeCallingNumber,
            'sarvamVoiceStatus.activeCallingNumberActivatedAt': policy.activatedAt,
            'sarvamVoiceStatus.strictCallingNumberIsolation': true,
            'sarvamVoiceStatus.agentPhoneNumber': policy.activeCallingNumber,
            updatedAt: new Date().toISOString()
          }
        },
        { upsert: true }
      );

      // Re-export clean local JSON mirror so syncLocalAndSeedMongo can NEVER reintroduce old records
      const [
        cleanUsers,
        cleanAgents,
        cleanKnowledge,
        cleanSettings,
        cleanScriptVersions,
        cleanScriptAudits,
        cleanCustomers,
        cleanLeads,
        cleanCalls,
        cleanTranscripts,
        cleanRecordings,
        cleanSummaries,
        cleanTransfers,
        cleanAppointments,
        cleanMemories,
        cleanProposals,
        cleanEvents,
        cleanCampaigns,
        cleanQueue,
        cleanActivities
      ] = await Promise.all([
        Models.User.find({}).lean(),
        Models.Agent.find({}).lean(),
        Models.KnowledgeItem.find({}).lean(),
        Models.PlatformSettings.findOne({ key: 'default' }).lean(),
        Models.AgentScriptVersion.find({}).lean(),
        Models.ScriptAuditLog.find({}).lean(),
        Models.Customer.find({}).lean(),
        Models.Lead.find({}).lean(),
        Models.CallRecord.find({}).lean(),
        Models.Transcript.find({}).lean(),
        Models.Recording.find({}).lean(),
        Models.CallSummary.find({}).lean(),
        Models.CallTransfer.find({}).lean(),
        Models.Appointment.find({}).lean(),
        Models.AgentMemory.find({}).lean(),
        Models.PromptProposal.find({}).lean(),
        Models.CallEvent.find({}).lean(),
        Models.Campaign.find({}).lean(),
        Models.CampaignQueueItem.find({}).lean(),
        Models.ActivityLog.find({}).lean()
      ]);

      const cleanLocalSnapshot = {
        users: cleanUsers.map(stripMongoIds),
        agents: cleanAgents.map(stripMongoIds),
        knowledge: cleanKnowledge.map(stripMongoIds),
        settings: cleanSettings ? stripMongoIds(cleanSettings) : {},
        scriptVersions: cleanScriptVersions.map(stripMongoIds),
        scriptAudits: cleanScriptAudits.map(stripMongoIds),
        customers: cleanCustomers.map(stripMongoIds),
        leads: cleanLeads.map(stripMongoIds),
        calls: cleanCalls.map(stripMongoIds),
        transcripts: cleanTranscripts.map(stripMongoIds),
        recordings: cleanRecordings.map(stripMongoIds),
        callSummaries: cleanSummaries.map(stripMongoIds),
        transfers: cleanTransfers.map(stripMongoIds),
        appointments: cleanAppointments.map(stripMongoIds),
        agentMemories: cleanMemories.map(stripMongoIds),
        promptProposals: cleanProposals.map(stripMongoIds),
        callEvents: cleanEvents.map(stripMongoIds),
        campaigns: cleanCampaigns.map(stripMongoIds),
        campaignQueue: cleanQueue.map(stripMongoIds),
        activities: cleanActivities.map(stripMongoIds),
        pendingMongoSyncIds: []
      };

      await writeJsonAtomically(localDbPath, cleanLocalSnapshot);
    }

    return {
      ok: true,
      dryRun,
      policy,
      backupPath: dryRun ? '(dry-run, no backup written)' : backupPath,
      keptSummary: {
        calls: keepByKey.calls.map((c) => ({
          callId: c.callId,
          direction: c.direction,
          userPhoneNumber: c.userPhoneNumber,
          agentPhoneNumber: c.agentPhoneNumber,
          startedAt: c.startedAt
        })),
        customers: keepByKey.customers.map((c) => ({ customerId: c.customerId, name: c.name, phone: c.normalizedPhone })),
        leads: keepByKey.leads.map((l) => ({ leadId: l.leadId, name: l.name, phone: l.normalizedPhone })),
        appointments: keepByKey.appointments.map((a) => ({ appointmentId: a.appointmentId, leadName: a.leadName, sourceCallId: a.sourceCallId }))
      },
      report
    };
  } finally {
    if (connectedHere) {
      await mongoose.disconnect().catch(() => {});
    }
  }
}

const isCli = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isCli) {
  const dryRun = process.argv.includes('--dry-run');
  runCallingNumberIsolationCleanup({ dryRun })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
