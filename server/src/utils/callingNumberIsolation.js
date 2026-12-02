import { normalizePhoneNumber, phonesMatch } from './phone.js';
import { normalizeUtcIsoTimestamp } from './dateResolution.js';

export const DEFAULT_ACTIVE_CALLING_NUMBER = '+917971414478';
export const DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT = '2026-11-20T08:27:18.089Z';

const SYNTHETIC_CALL_ID_PREFIXES = [
  'studio-',
  'm2w-voice-',
  'm2w-verified-',
  'local-samvaad-verify-',
  'atlas-samvaad-verify-'
];

const PLACEHOLDER_USER_PHONES = new Set(['+910000000000', '0000000000', '910000000000']);

export function resolveActiveCallingNumber(config = {}, settings = null) {
  const candidate =
    config?.activeCallingNumber ||
    settings?.sarvamVoiceStatus?.activeCallingNumber ||
    config?.samvaadPhoneNumber ||
    config?.sarvamAgentPhoneNumber ||
    DEFAULT_ACTIVE_CALLING_NUMBER;
  return normalizePhoneNumber(candidate) || DEFAULT_ACTIVE_CALLING_NUMBER;
}

export function resolveCallingIsolationPolicy(config = {}, settings = null) {
  const activeCallingNumber = resolveActiveCallingNumber(config, settings);
  const strictIsolation = Boolean(config?.strictCallingNumberIsolation);
  const rawActivatedAt =
    config?.activeCallingNumberActivatedAt ||
    settings?.sarvamVoiceStatus?.activeCallingNumberActivatedAt ||
    (strictIsolation ? DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT : '');
  const activatedAt = normalizeUtcIsoTimestamp(rawActivatedAt, '') || (strictIsolation ? DEFAULT_ACTIVE_CALLING_NUMBER_ACTIVATED_AT : '');
  const parsedActivatedMs = activatedAt ? Date.parse(activatedAt) : NaN;

  return {
    strictIsolation,
    activeCallingNumber,
    activatedAt,
    activatedAtMs: Number.isFinite(parsedActivatedMs) ? parsedActivatedMs : null,
    expectedAppId: String(config?.samvaadExpectedAppId || '').trim(),
    expectedDeploymentId: String(config?.samvaadExpectedDeploymentId || '').trim()
  };
}

export function extractCallAgentPhone(call = {}) {
  return String(
    call?.agentPhoneNumber ||
    call?.payload?.agent_phone_number ||
    call?.payload?.bot_contact_identifier ||
    call?.payload?.channel_info?.agent_phone_number ||
    call?.payload?.channel_info?.from_number ||
    ''
  ).trim();
}

export function extractCallTimestampMs(doc = {}, fallbackFields = ['startedAt', 'endedAt', 'createdAt', 'updatedAt']) {
  for (const field of fallbackFields) {
    const raw = doc?.[field];
    if (!raw) continue;
    const rawStr = raw instanceof Date ? raw.toISOString() : String(raw);
    const ms = Date.parse(normalizeUtcIsoTimestamp(rawStr, rawStr));
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

export function isSyntheticOrDemoCallRecord(call = {}) {
  if (!call || typeof call !== 'object') return true;
  if (call.archived || call.isSample) return true;

  const channel = String(call.channel || '').trim();
  const source = String(call.source || call.payload?.source || '').trim();
  const callId = String(call.callId || '').trim();
  const appId = String(call.appId || call.payload?.app_id || '').trim();
  const deploymentId = String(call.deploymentId || call.payload?.deployment_id || '').trim();
  const userPhone = normalizePhoneNumber(call.userPhoneNumber || call.normalizedPhone || '');

  if (channel === 'browser_mic' || channel === 'imported_transcript') return true;
  if (source === 'studio' || appId === 'studio' || deploymentId === 'studio' || deploymentId === 'studio_debug') return true;
  if (SYNTHETIC_CALL_ID_PREFIXES.some((prefix) => callId.startsWith(prefix))) return true;
  if (call.payload?.debug === 1 || call.payload?.debug === true) return true;
  if (userPhone && PLACEHOLDER_USER_PHONES.has(userPhone)) return true;
  return false;
}

export function isEligibleCallRecord(call, policy = resolveCallingIsolationPolicy()) {
  if (!call || typeof call !== 'object') return false;
  if (call.archived || call.isSample) return false;
  if (!policy.strictIsolation) return true;

  if (isSyntheticOrDemoCallRecord(call)) return false;

  const agentPhone = extractCallAgentPhone(call);
  if (!agentPhone || !phonesMatch(agentPhone, policy.activeCallingNumber)) {
    return false;
  }

  const appId = String(call.appId || call.payload?.app_id || '').trim();
  if (policy.expectedAppId && appId !== policy.expectedAppId) {
    return false;
  }

  const deploymentId = String(call.deploymentId || call.payload?.deployment_id || '').trim();
  if (policy.expectedDeploymentId && deploymentId !== policy.expectedDeploymentId) {
    return false;
  }

  if (policy.activatedAtMs !== null) {
    const ts = extractCallTimestampMs(call, ['startedAt', 'endedAt', 'createdAt']);
    if (!Number.isFinite(ts) || ts < policy.activatedAtMs) {
      return false;
    }
  }

  return true;
}

export function isEligibleSarvamSyncItem(
  item,
  { policy = resolveCallingIsolationPolicy(), linkedCall = null, isAttempt = false, requestedAppId = '' } = {}
) {
  if (!item || typeof item !== 'object') {
    return { ok: false, reason: 'invalid_item' };
  }

  const isDebug = Boolean(
    item.is_debug_call === 1 ||
    item.is_debug_call === true ||
    String(item.is_debug_call || '').toLowerCase() === 'true' ||
    item.debug === 1 ||
    item.debug === true ||
    item.deployment_id === 'studio_debug'
  );
  if (policy.strictIsolation && isDebug) {
    return { ok: false, reason: 'debug_call_excluded' };
  }

  const itemAppId = String(item.app_id || '').trim() || (requestedAppId && requestedAppId === policy.expectedAppId ? requestedAppId : '');
  if (policy.expectedAppId) {
    if (itemAppId && itemAppId !== policy.expectedAppId) {
      return { ok: false, reason: 'wrong_app_id' };
    }
    if (policy.strictIsolation && !itemAppId && !linkedCall) {
      return { ok: false, reason: 'missing_app_id' };
    }
  }

  const linkedEligible = Boolean(linkedCall && isEligibleCallRecord(linkedCall, policy));
  const rawAgentPhone = String(
    item.agent_phone_number ||
    item.bot_contact_identifier ||
    item.channel_info?.agent_phone_number ||
    item.channel_info?.from_number ||
    ''
  ).trim();

  if (rawAgentPhone && !phonesMatch(rawAgentPhone, policy.activeCallingNumber)) {
    return { ok: false, reason: 'wrong_calling_number' };
  }

  const effectiveAgentPhone = rawAgentPhone || extractCallAgentPhone(linkedCall);
  if (policy.strictIsolation) {
    if (!effectiveAgentPhone || !phonesMatch(effectiveAgentPhone, policy.activeCallingNumber)) {
      return { ok: false, reason: 'missing_or_mismatched_calling_number' };
    }
  }

  const itemDeploymentId = String(item.deployment_id || '').trim();
  if (policy.expectedDeploymentId) {
    if (itemDeploymentId && itemDeploymentId !== policy.expectedDeploymentId) {
      return { ok: false, reason: 'wrong_deployment_id' };
    }
    if (policy.strictIsolation && !itemDeploymentId) {
      const explicitAgentMatches = Boolean(rawAgentPhone && phonesMatch(rawAgentPhone, policy.activeCallingNumber));
      const allowedAttemptLink = linkedEligible || (explicitAgentMatches && (isAttempt || Boolean(item.attempt_id)));
      if (!allowedAttemptLink) {
        return { ok: false, reason: 'missing_deployment_id' };
      }
    }
  }

  if (policy.strictIsolation && policy.activatedAtMs !== null) {
    const rawTs =
      item.start_datetime ||
      item.interaction_start_time ||
      item.started_at ||
      item.attempted_at ||
      item.created_at ||
      item.end_datetime ||
      item.timestamp ||
      linkedCall?.startedAt ||
      '';
    const isoTs = normalizeUtcIsoTimestamp(rawTs, '');
    const ts = isoTs ? Date.parse(isoTs) : Date.parse(String(rawTs || ''));
    if (!Number.isFinite(ts) || ts < policy.activatedAtMs) {
      return { ok: false, reason: 'before_activation_cutoff' };
    }
  }

  return { ok: true, reason: 'eligible' };
}

export function buildEligibleCallLookupSets(eligibleCalls = []) {
  const callIds = new Set();
  const interactionIds = new Set();
  const attemptIds = new Set();
  const customerIds = new Set();
  const leadIds = new Set();
  const normalizedPhones = new Set();

  for (const call of eligibleCalls || []) {
    if (!call) continue;
    if (call.callId) callIds.add(call.callId);
    if (call.interactionId) interactionIds.add(call.interactionId);
    if (call.attemptId) attemptIds.add(call.attemptId);
    if (call.customerId) customerIds.add(call.customerId);
    if (call.leadId) leadIds.add(call.leadId);
    const phone = normalizePhoneNumber(call.normalizedPhone || call.userPhoneNumber || '');
    if (phone && !PLACEHOLDER_USER_PHONES.has(phone)) normalizedPhones.add(phone);
  }

  return { callIds, interactionIds, attemptIds, customerIds, leadIds, normalizedPhones };
}

export function isEligibleCustomerForPolicy(customer, sets, policy = resolveCallingIsolationPolicy()) {
  if (!customer || typeof customer !== 'object') return false;
  if (customer.archived || customer.isSample) return false;
  if (!policy.strictIsolation) return true;

  if (customer.customerId && sets?.customerIds?.has(customer.customerId)) return true;

  if (customer.activeCallingNumber && phonesMatch(customer.activeCallingNumber, policy.activeCallingNumber)) {
    const ts = extractCallTimestampMs(customer, ['lastCallAt', 'createdAt', 'updatedAt']);
    if (policy.activatedAtMs === null || (Number.isFinite(ts) && ts >= policy.activatedAtMs)) {
      return true;
    }
  }

  return false;
}

export function isEligibleLeadForPolicy(lead, sets, policy = resolveCallingIsolationPolicy()) {
  if (!lead || typeof lead !== 'object') return false;
  if (lead.archived || lead.isSample) return false;
  if (!policy.strictIsolation) return true;

  if (lead.leadId && sets?.leadIds?.has(lead.leadId)) return true;

  if (lead.activeCallingNumber && phonesMatch(lead.activeCallingNumber, policy.activeCallingNumber)) {
    const ts = extractCallTimestampMs(lead, ['createdAt', 'updatedAt']);
    if (policy.activatedAtMs === null || (Number.isFinite(ts) && ts >= policy.activatedAtMs)) {
      return true;
    }
  }

  return false;
}

export function isEligibleMemoryForPolicy(memory, sets, policy = resolveCallingIsolationPolicy()) {
  if (!memory || typeof memory !== 'object') return false;
  if (memory.archived) return false;
  if (!policy.strictIsolation) return true;

  if (memory.customerId && sets?.customerIds?.has(memory.customerId)) return true;

  if (memory.activeCallingNumber && phonesMatch(memory.activeCallingNumber, policy.activeCallingNumber)) {
    const ts = extractCallTimestampMs(memory, ['lastInteractionAt', 'createdAt', 'updatedAt']);
    if (policy.activatedAtMs === null || (Number.isFinite(ts) && ts >= policy.activatedAtMs)) {
      return true;
    }
  }

  return false;
}

export function isEligibleContactForPolicy(contact, sets, policy = resolveCallingIsolationPolicy()) {
  if (!contact || typeof contact !== 'object') return false;
  if (contact.archived || contact.isSample) return false;
  if (!policy.strictIsolation) return true;
  if ('leadId' in contact && !('totalCalls' in contact)) {
    return isEligibleLeadForPolicy(contact, sets, policy);
  }
  return isEligibleCustomerForPolicy(contact, sets, policy);
}

export function isEligibleAppointmentForPolicy(appt, sets, policy = resolveCallingIsolationPolicy()) {
  if (!appt || typeof appt !== 'object') return false;
  if (appt.archived || appt.isSample) return false;
  if (!policy.strictIsolation) return true;

  if (appt.sourceCallId) {
    return Boolean(sets?.callIds?.has(appt.sourceCallId));
  }
  if (appt.sourceInteractionId) {
    return Boolean(sets?.interactionIds?.has(appt.sourceInteractionId));
  }
  if (appt.callId) {
    return Boolean(sets?.callIds?.has(appt.callId));
  }

  const ts = extractCallTimestampMs(appt, ['createdAt', 'updatedAt']);
  if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) {
    return false;
  }

  return Boolean(
    (appt.customerId && sets?.customerIds?.has(appt.customerId)) ||
    (appt.leadId && sets?.leadIds?.has(appt.leadId)) ||
    (appt.activeCallingNumber && phonesMatch(appt.activeCallingNumber, policy.activeCallingNumber))
  );
}

export function isEligibleCallLinkedRecord(
  record,
  sets,
  policy = resolveCallingIsolationPolicy(),
  { allowSystemPostCutoff = false } = {}
) {
  if (!record || typeof record !== 'object') return false;
  if (record.archived || record.isSample) return false;
  if (!policy.strictIsolation) return true;

  const callId = String(record.callId || '').trim();
  const interactionId = String(record.interactionId || '').trim();
  const forwardedInteractionId = String(record.forwardedInteractionId || '').trim();
  const attemptId = String(record.attemptId || '').trim();

  if (callId || interactionId || forwardedInteractionId || attemptId) {
    if (callId && sets?.callIds?.has(callId)) return true;
    if (interactionId && sets?.interactionIds?.has(interactionId)) return true;
    if (forwardedInteractionId && sets?.interactionIds?.has(forwardedInteractionId)) return true;
    if (attemptId && sets?.attemptIds?.has(attemptId)) return true;
    return false;
  }

  if (allowSystemPostCutoff) {
    if (String(record.source || '').trim() === 'studio') return false;
    const ts = extractCallTimestampMs(record, ['createdAt', 'updatedAt']);
    if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) {
      return false;
    }
    return true;
  }

  return false;
}

export function isEligibleCampaignForPolicy(campaign, policy = resolveCallingIsolationPolicy()) {
  if (!campaign || typeof campaign !== 'object') return false;
  if (campaign.archived || campaign.isSample) return false;
  if (!policy.strictIsolation) return true;

  if (campaign.activeCallingNumber && !phonesMatch(campaign.activeCallingNumber, policy.activeCallingNumber)) {
    return false;
  }
  const ts = extractCallTimestampMs(campaign, ['createdAt', 'updatedAt']);
  if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) {
    return false;
  }
  return true;
}

export function filterSnapshotForPolicy(snapshot, policy = resolveCallingIsolationPolicy()) {
  if (!snapshot || typeof snapshot !== 'object' || !policy.strictIsolation) {
    return snapshot;
  }

  const eligibleCalls = (Array.isArray(snapshot.calls) ? snapshot.calls : []).filter((c) => isEligibleCallRecord(c, policy));
  const sets = buildEligibleCallLookupSets(eligibleCalls);

  const eligibleCustomers = (Array.isArray(snapshot.customers) ? snapshot.customers : []).filter((c) =>
    isEligibleCustomerForPolicy(c, sets, policy)
  );
  const eligibleLeads = (Array.isArray(snapshot.leads) ? snapshot.leads : []).filter((l) =>
    isEligibleLeadForPolicy(l, sets, policy)
  );
  for (const c of eligibleCustomers) {
    if (c.customerId) sets.customerIds.add(c.customerId);
    const p = normalizePhoneNumber(c.normalizedPhone || c.phone || '');
    if (p) sets.normalizedPhones.add(p);
  }
  for (const l of eligibleLeads) {
    if (l.leadId) sets.leadIds.add(l.leadId);
    const p = normalizePhoneNumber(l.normalizedPhone || l.phone || '');
    if (p) sets.normalizedPhones.add(p);
  }

  const eligibleCampaigns = (Array.isArray(snapshot.campaigns) ? snapshot.campaigns : []).filter((camp) =>
    isEligibleCampaignForPolicy(camp, policy)
  );
  const eligibleCampaignIds = new Set(eligibleCampaigns.map((c) => c.campaignId).filter(Boolean));

  const eligibleTranscripts = (Array.isArray(snapshot.transcripts) ? snapshot.transcripts : []).filter((t) =>
    isEligibleCallLinkedRecord(t, sets, policy)
  );
  const eligibleRecordings = (Array.isArray(snapshot.recordings) ? snapshot.recordings : []).filter((r) =>
    isEligibleCallLinkedRecord(r, sets, policy)
  );
  const eligibleSummaries = (Array.isArray(snapshot.callSummaries) ? snapshot.callSummaries : []).filter((s) =>
    isEligibleCallLinkedRecord(s, sets, policy)
  );
  const eligibleTransfers = (Array.isArray(snapshot.transfers) ? snapshot.transfers : []).filter((t) =>
    isEligibleCallLinkedRecord(t, sets, policy)
  );
  const eligibleProposals = (Array.isArray(snapshot.promptProposals) ? snapshot.promptProposals : []).filter((p) =>
    isEligibleCallLinkedRecord(p, sets, policy)
  );
  const eligibleAppointments = (Array.isArray(snapshot.appointments) ? snapshot.appointments : []).filter((a) =>
    isEligibleAppointmentForPolicy(a, sets, policy)
  );
  const eligibleTransferIds = new Set(eligibleTransfers.map((t) => t.transferId).filter(Boolean));
  const eligibleProposalIds = new Set(eligibleProposals.map((p) => p.proposalId).filter(Boolean));
  const eligibleAppointmentIds = new Set(eligibleAppointments.map((a) => a.appointmentId).filter(Boolean));

  return {
    ...snapshot,
    customers: eligibleCustomers,
    leads: eligibleLeads,
    calls: eligibleCalls,
    transcripts: eligibleTranscripts,
    recordings: eligibleRecordings,
    callSummaries: eligibleSummaries,
    transfers: eligibleTransfers,
    promptProposals: eligibleProposals,
    appointments: eligibleAppointments,
    agentMemories: (Array.isArray(snapshot.agentMemories) ? snapshot.agentMemories : []).filter((m) =>
      isEligibleMemoryForPolicy(m, sets, policy)
    ),
    callEvents: (Array.isArray(snapshot.callEvents) ? snapshot.callEvents : []).filter((e) =>
      isEligibleCallLinkedRecord(e, sets, policy, { allowSystemPostCutoff: true })
    ),
    campaigns: eligibleCampaigns,
    campaignQueue: (Array.isArray(snapshot.campaignQueue) ? snapshot.campaignQueue : []).filter(
      (q) => !q?.archived && eligibleCampaignIds.has(q.campaignId)
    ),
    activities: (Array.isArray(snapshot.activities) ? snapshot.activities : []).filter((a) => {
      if (!a || a.archived || a.isSample) return false;
      const ts = extractCallTimestampMs(a, ['createdAt']);
      if (policy.activatedAtMs !== null && (!Number.isFinite(ts) || ts < policy.activatedAtMs)) return false;
      if (a.type === 'call') return sets.callIds.has(a.entityId);
      if (a.type === 'lead') return sets.leadIds.has(a.entityId);
      if (a.type === 'customer') return sets.customerIds.has(a.entityId);
      if (a.type === 'call_transfer') return eligibleTransferIds.has(a.entityId) || sets.callIds.has(a.entityId);
      if (a.type === 'learning_proposal') return eligibleProposalIds.has(a.entityId);
      if (a.type === 'appointment') return eligibleAppointmentIds.has(a.entityId);
      return true;
    })
  };
}

