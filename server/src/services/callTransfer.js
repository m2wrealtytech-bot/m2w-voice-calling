import { randomUUID } from 'node:crypto';
import { maskPhoneForRole, maskPhoneNumber, normalizePhoneNumber } from '../utils/phone.js';
import { normalizeUtcIsoTimestamp } from '../utils/dateResolution.js';

export const TRANSFER_STATUSES = [
  'requested',
  'transfer_attempted',
  'connected_to_executive',
  'no_answer',
  'failed',
  'callback_required',
  'status_not_confirmed'
];

export const TRANSFER_STATUS_LABELS = {
  requested: 'Requested',
  transfer_attempted: 'Transfer Attempted',
  connected_to_executive: 'Connected to Executive',
  no_answer: 'No Answer',
  failed: 'Failed',
  callback_required: 'Callback Required',
  status_not_confirmed: 'Not Confirmed'
};

export const TRANSFER_TRIGGER_OPTIONS = [
  {
    id: 'explicit_request',
    label: 'Customer asks to speak to a human or senior executive',
    promptRule: 'Caller explicitly asks to speak with a human advisor, manager, or senior executive'
  },
  {
    id: 'pricing_legal_negotiation',
    label: 'Customer asks for exact pricing, discounts, or legal/RERA documents',
    promptRule: 'Caller asks for exact plot pricing, payment plans, discounts, negotiation, or RERA/legal approval documents'
  },
  {
    id: 'ready_site_visit',
    label: 'Customer is ready for site visit or urgent booking assistance',
    promptRule: 'Caller is ready to confirm an immediate site visit or asks for urgent booking assistance'
  },
  {
    id: 'ai_unable_to_answer',
    label: 'AI cannot answer confidently from verified knowledge',
    promptRule: 'Customer has a detailed or unverified project question you cannot answer accurately from verified facts'
  }
];

export const DEFAULT_HUMAN_TRANSFER_CONFIG = {
  enabled: false,
  triggers: [
    'explicit_request',
    'pricing_legal_negotiation',
    'ready_site_visit',
    'ai_unable_to_answer'
  ],
  destinationType: 'phone',
  executiveName: 'M2W Senior Sales Executive',
  executivePhone: '',
  availabilityHours: '00:00 - 23:59 IST (Mon-Sun)',
  unansweredBehavior: 'callback_task_and_notify',
  callbackOption: 'offer_human_callback',
  transferMode: 'blind',
  sarvamSyncStatus: 'not_synced',
  sarvamDraftVerified: false,
  sarvamLiveVerified: false,
  sarvamDraftDestination: '',
  sarvamLiveDestination: '',
  lastSyncedAt: '',
  lastVerifiedAt: '',
  updatedBy: '',
  updatedAt: ''
};

export function normalizeE164Phone(raw) {
  const normalized = normalizePhoneNumber(raw);
  if (!normalized) return '';
  return /^\+[1-9]\d{7,14}$/.test(normalized) ? normalized : '';
}

export function isStrictE164Phone(raw) {
  return /^\+[1-9]\d{7,14}$/.test(String(raw || '').trim());
}

export function normalizeHumanTransferConfig(rawConfig = {}, fallbackAgent = {}) {
  const src = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const validTriggerSet = new Set(TRANSFER_TRIGGER_OPTIONS.map((t) => t.id));
  const rawTriggers = Array.isArray(src.triggers)
    ? src.triggers.filter((t) => validTriggerSet.has(t))
    : DEFAULT_HUMAN_TRANSFER_CONFIG.triggers;
  const fallbackPhone = fallbackAgent?.fallbackPhone ? normalizeE164Phone(fallbackAgent.fallbackPhone) || fallbackAgent.fallbackPhone : '';
  const executivePhone = src.executivePhone !== undefined
    ? String(src.executivePhone || '').trim()
    : String(fallbackPhone || '').trim();

  return {
    ...DEFAULT_HUMAN_TRANSFER_CONFIG,
    ...src,
    enabled: Boolean(src.enabled),
    triggers: rawTriggers.length > 0 ? [...new Set(rawTriggers)] : DEFAULT_HUMAN_TRANSFER_CONFIG.triggers,
    destinationType: src.destinationType === 'sip_uri' || src.destinationType === 'dynamic' ? src.destinationType : 'phone',
    executiveName: String(src.executiveName || DEFAULT_HUMAN_TRANSFER_CONFIG.executiveName).trim(),
    executivePhone,
    availabilityHours: String(src.availabilityHours || DEFAULT_HUMAN_TRANSFER_CONFIG.availabilityHours).trim(),
    unansweredBehavior: ['callback_task_and_notify', 'log_preferred_slot', 'polite_close'].includes(src.unansweredBehavior)
      ? src.unansweredBehavior
      : 'callback_task_and_notify',
    callbackOption: ['offer_human_callback', 'collect_preferred_time', 'notify_team_immediately'].includes(src.callbackOption)
      ? src.callbackOption
      : 'offer_human_callback',
    transferMode: src.transferMode === 'warm' ? 'warm' : 'blind'
  };
}

export function maskHumanTransferConfigForRole(configObj = {}, role = 'agent') {
  const normalized = normalizeHumanTransferConfig(configObj);
  if (role === 'admin') {
    return normalized;
  }
  return {
    ...normalized,
    executivePhone: normalized.executivePhone ? maskPhoneNumber(normalized.executivePhone) : '',
    sarvamDraftDestination: normalized.sarvamDraftDestination ? maskPhoneNumber(normalized.sarvamDraftDestination) : '',
    sarvamLiveDestination: normalized.sarvamLiveDestination ? maskPhoneNumber(normalized.sarvamLiveDestination) : ''
  };
}

export function maskTransferRecordForRole(transfer, role = 'agent') {
  if (!transfer) return null;
  const isAdmin = role === 'admin';
  const copy = {
    ...transfer,
    transferDestination: transfer.transferDestination
      ? (isAdmin ? transfer.transferDestination : maskPhoneNumber(transfer.transferDestination))
      : '',
    customerPhone: transfer.customerPhone ? maskPhoneForRole(transfer.customerPhone, role) : ''
  };
  if (!isAdmin) {
    delete copy.metadata;
    delete copy.providerReference;
  }
  return copy;
}

/**
 * Generates Sarvam Voice Agents compatible prompt instructions for Human Call Transfer.
 * Uses Sarvam MCP's canonical serialization of the @ tool reference,
 * `call tool:call_transfer`; the native tool must also be enabled in agent config.
 * Never instructs
 * AI to fabricate executive availability or exact callback times.
 */
export function buildHumanTransferPromptBlock(agentOrConfig = {}) {
  const transferCfg = normalizeHumanTransferConfig(
    agentOrConfig.humanTransferConfig || agentOrConfig,
    agentOrConfig
  );

  if (!transferCfg.enabled) {
    const fallback = agentOrConfig.transferFallbackBehavior || 'schedule_callback';
    if (fallback === 'polite_close') {
      return `## HUMAN CALLBACK HANDLING (LIVE TRANSFER DISABLED)
- Live phone call transfer is NOT active on this assistant. Do not attempt to invoke call_transfer.
- If a caller asks for a senior advisor or verified pricing/legal details, apologize politely, note their name and convenient callback window, and reassure them that the M2W Realty team will call back.`;
    }
    return `## HUMAN ESCALATION & CALLBACKS (LIVE TRANSFER DISABLED)
- Live phone call transfer is NOT enabled yet. Never claim you are transferring the call right now.
- If a caller wants to speak to a human or asks unverified pricing/approval questions, confirm you will log a human callback request and note their preferred day/time (availability: ${transferCfg.availabilityHours}).`;
  }

  const enabledRules = TRANSFER_TRIGGER_OPTIONS
    .filter((t) => transferCfg.triggers.includes(t.id))
    .map((t) => `- ${t.promptRule}`);

  const unansweredLine = transferCfg.unansweredBehavior === 'log_preferred_slot'
    ? 'If the senior advisor is unavailable or the transfer cannot connect, apologize politely, ask for their convenient callback time, and confirm M2W Realty will call back.'
    : 'If the executive does not answer, is busy, or the transfer fails, never falsely claim the customer was connected and never invent an exact callback time (such as 10 minutes); tell the caller M2W Realty has logged a priority callback request.';

  return `## LIVE HUMAN CALL TRANSFER RULES
When the customer explicitly requests a senior executive, manager or human representative, acknowledge briefly and immediately invoke call tool:call_transfer using the already configured destination. Do not just announce a transfer. Do not continue qualification. Do not invoke end_interaction to transfer a call.
1. WHEN TO TRANSFER IMMEDIATELY:
${enabledRules.length > 0 ? enabledRules.map((r) => `  ${r}`).join('\n') : '  - Caller explicitly asks to speak to a human advisor or senior executive.'}
  - Immediate human transfer trigger phrases (or any equivalent in Hindi, Hinglish, or English):
    * Senior se baat karao.
    * Mujhe manager se baat karni hai.
    * Apne senior se connect karwao.
    * Kisi human se baat karwao.
    * Executive se baat kara do.
    * I want to speak to your senior.
    * Please transfer my call.
    * Can I talk to your manager?
    * Kisi senior executive se connect karo
    * Human agent se baat karni hai
    * Sales executive se connect karwao
    * I want to speak to a real person
    * Connect me to your senior
    * Mujhe apne senior se baat karao
    * Call forward karo.
    * मुझे सीनियर से बात करनी है।
    * मेरा कॉल मैनेजर से जोड़ दीजिए।
2. WHEN NOT TO TRANSFER:
   - Do NOT transfer normal initial enquiries (e.g., general Bambora Farms project overview, whether they want a weekend farmhouse/investment, preferred city, or general budget discovery) when you can converse naturally.
   - Only trigger call transfer when a condition above clearly applies.
3. HOW TO TRANSFER (NO QUALIFICATION LOOP):
   - When the caller asks to speak to a human or triggers transfer, do NOT continue the sales pitch and do NOT force budget, property requirements, qualification questions, or personal details before transferring.
   - For a Hindi or Hinglish caller, say: "जी, एक पल। मैं आपको हमारी sales team से जोड़ रही हूँ।" For an English caller, say: "Sure, I'll connect you with our sales team now."
   - Immediately invoke: call tool:call_transfer
4. ONLY IF TRANSFER FAILS AFTER ATTEMPTING call_transfer:
   - Never say the senior executive is unavailable before invoking call tool:call_transfer . Always invoke call tool:call_transfer first regardless of the time of day.
   - ${unansweredLine}
   - If control returns after an unanswered or failed transfer, offer a callback: "अभी बात नहीं हो पाई। क्या मैं आपकी callback request दर्ज कर दूँ?"`;
}

export function normalizeTransferStatus(raw) {
  const s = String(raw || '').toLowerCase().trim();
  if (!s) return 'status_not_confirmed';
  if (['connected', 'connected_to_executive', 'answered', 'bridged', 'completed_transfer'].includes(s)) {
    return 'connected_to_executive';
  }
  if (['no_answer', 'no-answer', 'no answer', 'unanswered', 'ring_timeout', 'timeout', 'missed'].includes(s)) {
    return 'no_answer';
  }
  if (['failed', 'error', 'busy', 'rejected', 'canceled', 'cancelled', 'disabled', 'unavailable', 'not_connected'].includes(s)) {
    return 'failed';
  }
  if (['callback_required', 'callback_scheduled', 'needs_callback'].includes(s)) {
    return 'callback_required';
  }
  if (['transfer_attempted', 'attempted', 'initiated', 'ringing', 'in_progress', 'forwarding'].includes(s)) {
    return 'transfer_attempted';
  }
  if (['requested', 'transfer_requested'].includes(s)) {
    return 'requested';
  }
  return 'status_not_confirmed';
}

export function isSarvamForwardedLegConnected(leg = {}) {
  const status = String(leg.status || leg.connectivity_status || '').trim().toLowerCase();
  const normalized = normalizeTransferStatus(status);
  if (normalized === 'no_answer' || normalized === 'failed') return false;
  return leg.connected === true || leg.answered === true || normalized === 'connected_to_executive' ||
    (['completed', 'success', 'successful', 'succeeded'].includes(status) &&
      Number(leg.duration_in_seconds ?? leg.duration_seconds ?? leg.duration ?? 0) > 0);
}

function cleanStr(val) {
  const s = String(val || '').trim();
  if (!s || ['NONE', 'NULL', 'UNKNOWN', 'NO_FAILURE_REASON', 'NO_END_REASON'].includes(s.toUpperCase())) return '';
  return s;
}

/**
 * Inspects Sarvam webhook payloads, Analytics interaction rows, forwarded leg metadata,
 * traces/tool calls, and conversation transcripts to build an honest transfer assessment.
 * CRITICAL RULE: Never returns `connected_to_executive` without explicit provider/telephony confirmation!
 */
export function assessCallTransferFromPayload({
  payload = {},
  turns = [],
  fullText = '',
  existingCall = null,
  existingTransfer = null,
  agent = null,
  extracted = null
} = {}) {
  const ch = payload.channel_info && typeof payload.channel_info === 'object' ? payload.channel_info : {};
  const meta = payload.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
  const vars = payload.final_agent_variables || payload.output_agent_variables || {};
  const rawForwardedList = [
    ...(Array.isArray(payload.forwarded_calls) ? payload.forwarded_calls : []),
    ...(Array.isArray(ch.forwarded_calls) ? ch.forwarded_calls : []),
    ...(Array.isArray(meta.forwarded_calls) ? meta.forwarded_calls : [])
  ].filter((entry) => entry && typeof entry === 'object');
  const primaryForwardedFromList =
    rawForwardedList.find(isSarvamForwardedLegConnected) ||
    rawForwardedList[0] ||
    null;
  const baseFwd = payload.forwarded_call || ch.forwarded_call || meta.forwarded_call || null;
  const fwd = baseFwd
    ? (primaryForwardedFromList ? { ...primaryForwardedFromList, ...baseFwd } : baseFwd)
    : (primaryForwardedFromList || {});

  const rawEndReason = cleanStr(payload.end_reason || ch.end_reason || meta.end_reason || payload.termination_reason);
  const rawEndedBy = cleanStr(payload.ended_by || ch.ended_by);
  const rawFailureReason = cleanStr(payload.failure_reason || ch.failure_reason || fwd.failure_reason);

  const isForwardedLeg = Boolean(
    payload.is_forwarded_call ||
    ch.is_forwarded_call ||
    payload.parent_interaction_id ||
    ch.parent_interaction_id ||
    payload.forwarded_from_interaction_id ||
    meta.parent_interaction_id
  );
  const parentInteractionId = cleanStr(
    payload.parent_interaction_id || ch.parent_interaction_id || payload.forwarded_from_interaction_id || meta.parent_interaction_id
  );
  const forwardedInteractionId = cleanStr(
    isForwardedLeg
      ? payload.interaction_id
      : (payload.forwarded_interaction_id || ch.forwarded_interaction_id || fwd.interaction_id || fwd.forwarded_interaction_id)
  );

  // Detect tool invocations if present in webhook/trace payloads
  const traceList = Array.isArray(payload.tool_calls)
    ? payload.tool_calls
    : (Array.isArray(payload.traces) ? payload.traces : (Array.isArray(meta.tool_calls) ? meta.tool_calls : []));
  const transferToolTrace = traceList.find((t) => /call_transfer|transfer/i.test(String(t?.name || t?.tool_name || t?.tool || '')));

  const endReasonIsTransfer = /call_transfer|transfer|forward/i.test(rawEndReason) || /call_transfer|transfer/i.test(rawEndedBy);
  const explicitTransferStatus = cleanStr(
    payload.transfer_status ||
    ch.transfer_status ||
    ch.forwarded_status ||
    fwd.status ||
    fwd.connectivity_status ||
    meta.transfer_status ||
    transferToolTrace?.status
  );

  const transcriptTransferPhrase = /(transfer|connect)\s+(?:you|me|my\s+call\s*)?(?:to|with)?\s*(?:a\s+|your\s+)?(?:senior\s+)?(?:executive|advisor|human|manager|real\s+person|team\s+member)|(?:abhi|senior\s+executive\s+se)\s+connect\s+kar\s+r(?:aha|ahi)\s+h(?:oon|u)|call\s+transfer\s+kar/i.test(fullText)
    || /speak\s+(?:to|with)\s+(?:a\s+)?(?:real\s+person|human|senior|executive|manager)|(?:insaan|senior|manager)\s+se\s+(?:baat|connect)|(?:senior|sales|human)\s+(?:executive|agent|advisor|manager)\s+se\s+(?:baat|connect)|please\s+transfer\s+my\s+call/i.test(fullText)
    || /call tool:call_transfer|@call_transfer|(?:सीनियर|वरिष्ठ|मैनेजर|इंसान|एग्जीक्यूटिव)\s+से\s+बात|कॉल\s+(?:फ़ॉरवर्ड|फॉरवर्ड|ट्रांसफर|ट्रांसफ़र)/i.test(fullText);

  const varTransferSignal = String(vars.lead_disposition || '').toLowerCase() === 'needs_human'
    || String(vars.transfer_requested || '').toLowerCase() === 'true';

  const transferRequested = Boolean(
    existingTransfer?.transferRequested ||
    existingCall?.transferRequested ||
    isForwardedLeg ||
    endReasonIsTransfer ||
    Boolean(transferToolTrace) ||
    Boolean(explicitTransferStatus) ||
    Boolean(forwardedInteractionId) ||
    transcriptTransferPhrase ||
    (extracted?.classification === 'NEEDS_HUMAN' && varTransferSignal)
  );

  if (!transferRequested) {
    return { transferRequested: false };
  }

  const forwardedDuration = Number(
    fwd.duration ?? fwd.duration_seconds ?? fwd.duration_in_seconds ?? (isForwardedLeg ? payload.duration : 0) ?? 0
  );
  const explicitConnectedFlag = payload.transfer_connected === true ||
    ch.transfer_connected === true ||
    isSarvamForwardedLegConnected(fwd) ||
    isSarvamForwardedLegConnected({ status: explicitTransferStatus, duration_seconds: forwardedDuration }) ||
    (isForwardedLeg && String(payload.status || ch.connectivity_status || '').toLowerCase() === 'completed' && Number(payload.duration || 0) > 0);

  let transferStatus = 'status_not_confirmed';
  if (explicitConnectedFlag) {
    transferStatus = 'connected_to_executive';
  } else if (explicitTransferStatus) {
    transferStatus = normalizeTransferStatus(explicitTransferStatus);
  } else if (rawFailureReason && /no_answer|busy|timeout|unavailable|unanswered/i.test(rawFailureReason)) {
    transferStatus = /no_answer|unanswered|timeout/i.test(rawFailureReason) ? 'no_answer' : 'failed';
  } else if (rawFailureReason && /fail|error|reject|disabled/i.test(rawFailureReason)) {
    transferStatus = 'failed';
  } else if (endReasonIsTransfer || transferToolTrace || isForwardedLeg) {
    // Provider tried/ended due to CALL_TRANSFER, but no confirmed downstream bridge/answer exists!
    // Never fabricate "Connected to Executive" — honestly mark Not Confirmed!
    transferStatus = 'status_not_confirmed';
  } else {
    transferStatus = 'requested';
  }

  // Respect non-downgrade when forwarded leg previously confirmed executive connection
  if (existingTransfer?.transferStatus === 'connected_to_executive' && transferStatus === 'status_not_confirmed') {
    transferStatus = 'connected_to_executive';
  }

  const transferCfg = normalizeHumanTransferConfig(agent?.humanTransferConfig, agent);
  const resolvedDestination = cleanStr(
    payload.transfer_destination ||
    ch.transfer_destination ||
    fwd.to_number ||
    fwd.destination_phone ||
    fwd.destination ||
    fwd.forwarded_to?.value ||
    (isForwardedLeg ? payload.user_phone_number : '') ||
    existingTransfer?.transferDestination ||
    transferCfg.sarvamLiveDestination ||
    transferCfg.sarvamDraftDestination ||
    transferCfg.executivePhone
  );

  const callbackRequired = ['no_answer', 'failed', 'callback_required', 'status_not_confirmed', 'requested'].includes(transferStatus);
  const existingCallbackCompleted = existingTransfer?.callbackStatus === 'completed';

  let triggerReason = existingTransfer?.transferTriggerReason || '';
  if (!triggerReason) {
    if (/(price|pricing|rate|budget|discount|rera|legal|approval|document|registry)/i.test(fullText)) {
      triggerReason = 'Customer asked for verified pricing, discounts, or legal/RERA details';
    } else if (/(visit|book|booking|plot|token)/i.test(fullText) && /(senior|manager|human|executive|baat|talk|speak|call)/i.test(fullText)) {
      triggerReason = 'Customer requested senior executive help for site visit / booking';
    } else if (endReasonIsTransfer || transferToolTrace || /human|senior|executive|manager|insaan/i.test(fullText)) {
      triggerReason = 'Customer asked to speak with a senior human executive';
    } else if (extracted?.analysis?.next_action) {
      triggerReason = extracted.analysis.next_action;
    } else {
      triggerReason = 'AI triggered live human transfer';
    }
  }

  const rawAttemptedAt = cleanStr(
    payload.transfer_attempted_at || ch.transfer_attempted_at || fwd.initiated_at || fwd.started_at || (isForwardedLeg ? payload.start_datetime : '') || payload.end_datetime || existingTransfer?.transferAttemptedAt
  );
  const attemptedAt = normalizeUtcIsoTimestamp(rawAttemptedAt, new Date().toISOString());

  const rawConnectedAt = cleanStr(payload.transfer_connected_at || fwd.connected_at || fwd.started_at || existingTransfer?.transferConnectedAt);
  const connectedAt = transferStatus === 'connected_to_executive'
    ? normalizeUtcIsoTimestamp(rawConnectedAt || attemptedAt, attemptedAt)
    : normalizeUtcIsoTimestamp(existingTransfer?.transferConnectedAt, '');

  const rawEndedAt = cleanStr(
    payload.transfer_ended_at || fwd.ended_at || (isForwardedLeg ? payload.end_datetime : '') || existingTransfer?.transferEndedAt
  );
  const endedAt = normalizeUtcIsoTimestamp(rawEndedAt, '');

  const isBusyStatus = explicitTransferStatus.toLowerCase() === 'busy' || /\bbusy\b/i.test(rawFailureReason);
  const failureReason = transferStatus === 'connected_to_executive'
    ? ''
    : (
        rawFailureReason ||
        (isBusyStatus
          ? 'Senior executive phone returned BUSY (line engaged, DND/spam-block auto-reject, or dual-SIM busy on the same handset).'
          : transferStatus === 'no_answer'
            ? 'Senior executive phone did not answer the forwarded call.'
            : transferStatus === 'failed'
              ? 'Forwarded call could not connect to the senior executive.'
              : transferStatus === 'status_not_confirmed'
                ? 'Sarvam ended AI conversation for transfer (CALL_TRANSFER), but downstream executive answer was not confirmed by telephony logs.'
                : 'Transfer requested; awaiting telephony transfer outcome.')
      );

  const forwardedRecordingUrl = cleanStr(
    payload.forwarded_recording_url || ch.forwarded_recording_url || fwd.recording_url || fwd.audio_url || existingTransfer?.forwardedRecordingUrl
  );

  return {
    transferRequested: true,
    isForwardedLeg,
    parentInteractionId,
    forwardedInteractionId,
    transferTriggerReason: triggerReason,
    transferDestination: resolvedDestination,
    executiveName: cleanStr(payload.executive_name || meta.executive_name || existingTransfer?.executiveName || transferCfg.executiveName) || 'M2W Senior Sales Executive',
    transferStatus,
    providerEndReason: rawEndReason || rawEndedBy || existingTransfer?.providerEndReason || '',
    providerStatus: explicitTransferStatus || cleanStr(payload.status || ch.connectivity_status) || existingTransfer?.providerStatus || '',
    transferAttemptedAt: attemptedAt,
    transferConnectedAt: connectedAt,
    transferEndedAt: endedAt,
    failureReason,
    callbackRequired: existingCallbackCompleted ? false : callbackRequired,
    callbackStatus: existingCallbackCompleted ? 'completed' : (callbackRequired ? (existingTransfer?.callbackStatus === 'scheduled' ? 'scheduled' : 'pending') : 'none'),
    providerReference: cleanStr(payload.provider_identifier || ch.provider_identifier || fwd.provider_identifier || transferToolTrace?.id || existingTransfer?.providerReference),
    forwardedRecordingUrl,
    idempotencyKey: parentInteractionId || cleanStr(payload.interaction_id) || existingCall?.interactionId || existingCall?.callId || `tr-${randomUUID().slice(0, 8)}`,
    metadata: {
      rawEndReason,
      rawEndedBy,
      explicitTransferStatus,
      forwardedDuration,
      isForwardedLeg,
      parentInteractionId,
      forwardedInteractionId,
      toolTraceMatched: Boolean(transferToolTrace),
      transcriptTransferSignal: Boolean(transcriptTransferPhrase),
      evaluatedAt: new Date().toISOString()
    }
  };
}

