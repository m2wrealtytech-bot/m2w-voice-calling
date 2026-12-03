import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizePhoneNumber, phonesMatch } from '../utils/phone.js';
import { normalizeUtcIsoTimestamp, parseUtcEpochMs } from '../utils/dateResolution.js';
import { analyzeTranscriptWithSarvam } from './sarvam.js';
import { dispatchN8nWebhook } from './n8n.js';
import { isWithinCallingHours } from './queue.js';
import { generateCallImprovementProposal } from './learning.js';
import { TRANSFER_STATUS_LABELS, assessCallTransferFromPayload } from './callTransfer.js';
import { generateAndPersistCallSummary } from './callSummary.js';
import { computeCanonicalScriptChecksum } from '../utils/scriptChecksum.js';
import {
  isEligibleSarvamSyncItem,
  resolveActiveCallingNumber,
  resolveCallingIsolationPolicy
} from '../utils/callingNumberIsolation.js';

export const OFFICIAL_SARVAM_PHONE_NUMBER = '+917971414478';
const SARVAM_APP_AUTHORING_BASE = 'https://apps.sarvam.ai/api/app-authoring/v1';
const SARVAM_OUTBOUNDS_BASE = 'https://apps.sarvam.ai/api/outbounds/v1';
const SARVAM_ANALYTICS_BASE = 'https://apps.sarvam.ai/api/analytics/v1';
const SARVAM_SCHEDULING_BASE = 'https://apps.sarvam.ai/api/scheduling/v1';

// In-flight single-customer outbound dial locks & short-lived outbound on_start contexts
const inFlightOutboundDials = new Set();
const activeOutboundContexts = new Map();
const OUTBOUND_CONTEXT_TTL_MS = 15 * 60 * 1000;

function pruneOutboundContexts(contextsObj = null) {
  const cutoff = Date.now() - OUTBOUND_CONTEXT_TTL_MS;
  for (const [key, entry] of activeOutboundContexts.entries()) {
    if (!entry?.createdAtMs || entry.createdAtMs < cutoff) {
      activeOutboundContexts.delete(key);
    }
  }
  const clean = {};
  if (contextsObj && typeof contextsObj === 'object') {
    for (const [k, v] of Object.entries(contextsObj)) {
      if (v && Number(v.createdAtMs || 0) >= cutoff) {
        clean[k] = v;
      }
    }
  }
  return clean;
}

// In-memory replay nonce guard scoped per process within SAMVAAD_REPLAY_WINDOW_SECONDS
const seenWebhookNonces = new Map();

function pruneReplayNonces(windowMs) {
  const now = Date.now();
  if (seenWebhookNonces.size < 200) return;
  for (const [key, exp] of seenWebhookNonces.entries()) {
    if (exp <= now) seenWebhookNonces.delete(key);
  }
}

export function constantTimeMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected.trim(), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function verifyHmacSignature(rawBody, providedSignature, secret) {
  if (typeof providedSignature !== 'string' || !providedSignature.trim() || !secret) return false;
  const hexDigest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const candidate = providedSignature.trim().toLowerCase();
  return (
    constantTimeMatch(candidate, `sha256=${hexDigest}`) ||
    constantTimeMatch(candidate, hexDigest)
  );
}

export function verifySarvamTimestampedSignature(rawBody, providedSignature, timestampHeader, signingSecret) {
  if (!providedSignature || !timestampHeader || !signingSecret) return false;
  const signedPayload = `${String(timestampHeader).trim()}.${rawBody}`;
  return verifyHmacSignature(signedPayload, providedSignature, signingSecret);
}

/**
 * Authenticates inbound Samvaad webhooks exclusively via server headers / HMAC secret.
 * Never trusts client-supplied body fields to authenticate requests.
 */
export function authenticateSamvaadWebhook(req, config, extraOptions = {}) {
  const secret = config.samvaadWebhookSecret;
  const sarvamSigningSecret = String(
    extraOptions?.sarvamSigningSecret ||
    config.sarvamWebhookSigningSecret ||
    ''
  ).trim();
  if (!secret && !sarvamSigningSecret) {
    return {
      ok: false,
      statusCode: 503,
      error: 'SAMVAAD_WEBHOOK_SECRET is not configured on the server.'
    };
  }

  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const headerToken = String(
    req.headers['x-samvaad-secret'] ||
    req.headers['x-webhook-secret'] ||
    req.headers['x-api-key'] ||
    bearerToken ||
    ''
  ).trim();

  const sigHeader = String(req.headers['x-samvaad-signature'] || req.headers['x-webhook-signature'] || '').trim();
  const sarvamSigHeader = String(req.headers['sarvam-signature'] || '').trim();
  const sarvamTsHeader = String(req.headers['sarvam-timestamp'] || '').trim();
  const rawBody = req.rawBody ?? JSON.stringify(req.body || {});

  let authMatched = false;
  if (secret && headerToken && constantTimeMatch(headerToken, secret)) {
    authMatched = true;
  } else if (secret && sigHeader && verifyHmacSignature(rawBody, sigHeader, secret)) {
    authMatched = true;
  } else if (sarvamSigningSecret && sarvamSigHeader && sarvamTsHeader && verifySarvamTimestampedSignature(rawBody, sarvamSigHeader, sarvamTsHeader, sarvamSigningSecret)) {
    authMatched = true;
  }

  if (!authMatched) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Unauthorized Samvaad webhook request.'
    };
  }

  // Optional timestamp & nonce replay check when signed/timestamped headers are sent
  const tsHeader = String(
    req.headers['x-samvaad-timestamp'] ||
    req.headers['x-webhook-timestamp'] ||
    (sarvamSigHeader ? sarvamTsHeader : '') ||
    ''
  ).trim();
  const windowMs = (config.samvaadReplayWindowSeconds || 300) * 1000;
  if (tsHeader) {
    const parsedMs = /^\d+$/.test(tsHeader)
      ? (tsHeader.length <= 10 ? Number(tsHeader) * 1000 : Number(tsHeader))
      : Date.parse(tsHeader);
    if (!Number.isFinite(parsedMs)) {
      return { ok: false, statusCode: 401, error: 'Invalid webhook replay timestamp header.' };
    }
    const ageMs = Date.now() - parsedMs;
    if (ageMs > windowMs || ageMs < -60_000) {
      return { ok: false, statusCode: 401, error: 'Stale or expired Samvaad webhook timestamp.' };
    }
  }

  const nonceHeader = String(req.headers['x-samvaad-nonce'] || req.headers['x-webhook-nonce'] || '').trim();
  if (nonceHeader) {
    pruneReplayNonces(windowMs);
    if (seenWebhookNonces.has(nonceHeader)) {
      return { ok: false, statusCode: 409, error: 'Replayed Samvaad webhook nonce.' };
    }
    seenWebhookNonces.set(nonceHeader, Date.now() + windowMs);
  }

  return { ok: true };
}

export function validateSamvaadIdentity(payload, config, { linkedCall = null } = {}) {
  const policy = resolveCallingIsolationPolicy(config);
  if (payload.app_id && config.samvaadExpectedAppId && payload.app_id !== config.samvaadExpectedAppId) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SARVAM_APP_MISMATCH',
      error: `Unexpected app_id (${payload.app_id}). Expected configured Sarvam Samvaad App ID.`
    };
  }
  if (policy.strictIsolation && policy.expectedAppId && !payload.app_id && !linkedCall) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SARVAM_APP_MISSING',
      error: `Missing app_id in strict calling number isolation mode (${policy.activeCallingNumber}).`
    };
  }
  if (payload.deployment_id && config.samvaadExpectedDeploymentId && payload.deployment_id !== config.samvaadExpectedDeploymentId) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SARVAM_DEPLOYMENT_MISMATCH',
      error: `Unexpected deployment_id (${payload.deployment_id}). Expected configured Sarvam Samvaad Deployment ID.`
    };
  }
  const agentPhone = String(
    payload.agent_phone_number ||
    payload.bot_contact_identifier ||
    payload.channel_info?.agent_phone_number ||
    payload.channel_info?.from_number ||
    ''
  ).trim();
  if (agentPhone && !phonesMatch(agentPhone, policy.activeCallingNumber)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'SARVAM_NUMBER_MISMATCH',
      error: `Unexpected agent_phone_number (${agentPhone}). Only ${policy.activeCallingNumber} is authorized.`
    };
  }
  if (policy.strictIsolation) {
    const isDebugPayload = Boolean(
      payload.is_debug_call === 1 ||
      payload.is_debug_call === true ||
      payload.channel_info?.is_debug_call === true ||
      payload.deployment_id === 'studio_debug'
    );
    if (isDebugPayload) {
      return {
        ok: false,
        statusCode: 403,
        code: 'DEBUG_CALL_EXCLUDED',
        error: `Studio/debug call excluded by calling number isolation policy (${policy.activeCallingNumber}).`
      };
    }
    const effectivePhone = agentPhone || String(linkedCall?.agentPhoneNumber || '').trim();
    if (!effectivePhone || !phonesMatch(effectivePhone, policy.activeCallingNumber)) {
      return {
        ok: false,
        statusCode: 403,
        code: 'SARVAM_NUMBER_REQUIRED',
        error: `Missing or unmatched calling number. Only ${policy.activeCallingNumber} is authorized.`
      };
    }
    if (policy.expectedDeploymentId && !payload.deployment_id) {
      const linkedDeplOk = Boolean(linkedCall && linkedCall.deploymentId === policy.expectedDeploymentId);
      if (!linkedDeplOk) {
        return {
          ok: false,
          statusCode: 403,
          code: 'SARVAM_DEPLOYMENT_REQUIRED',
          error: `Missing deployment_id in strict calling number isolation mode (${policy.activeCallingNumber}).`
        };
      }
    }
    if (policy.activatedAtMs !== null) {
      const rawTs = payload.start_datetime || payload.timestamp || payload.end_datetime || linkedCall?.startedAt || '';
      if (rawTs) {
        const tsMs = Date.parse(normalizeUtcIsoTimestamp(rawTs, String(rawTs)));
        if (Number.isFinite(tsMs) && tsMs < policy.activatedAtMs) {
          return {
            ok: false,
            statusCode: 403,
            code: 'BEFORE_ACTIVATION_CUTOFF',
            error: `Interaction predates active calling number cutoff (${policy.activatedAt}) for ${policy.activeCallingNumber}.`
          };
        }
      }
    }
  }
  return { ok: true };
}

export function authenticateCrmLookup(req, config) {
  const expected = config.crmLookupToken;
  if (!expected) {
    return {
      ok: false,
      statusCode: 503,
      error: 'CRM_LOOKUP_TOKEN is not configured on the server.'
    };
  }
  const authHeader = String(req.headers.authorization || '').trim();
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  const apiKey = String(
    req.headers['x-api-key'] ||
    req.headers['x-crm-lookup-token'] ||
    req.headers['x-crm-token'] ||
    bearerToken ||
    ''
  ).trim();

  if (!apiKey || !constantTimeMatch(apiKey, expected)) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Unauthorized CRM lookup request.'
    };
  }
  return { ok: true };
}

export function normalizeSamvaadTranscript(rawTranscript, defaultTimestamp = '') {
  const ts = normalizeUtcIsoTimestamp(defaultTimestamp, new Date().toISOString());
  if (typeof rawTranscript === 'string') {
    const trimmed = rawTranscript.trim();
    if (!trimmed) return { turns: [], rawTurns: [], fullText: '' };
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const turns = lines.map((line) => {
      const lower = line.toLowerCase();
      const speaker = lower.startsWith('ai') || lower.startsWith('agent') || lower.startsWith('assistant')
        ? 'assistant'
        : lower.startsWith('system')
          ? 'system'
          : 'user';
      return { speaker, text: line.replace(/^(ai agent|assistant|agent|customer|caller|user|system)\s*:\s*/i, ''), timestamp: ts, language: '' };
    });
    return { turns, rawTurns: turns, fullText: trimmed };
  }

  if (!Array.isArray(rawTranscript)) {
    return { turns: [], rawTurns: [], fullText: '' };
  }

  const turns = [];
  const rawTurns = [];

  for (const entry of rawTranscript) {
    if (!entry || typeof entry !== 'object') continue;
    const rawRole = String(entry.role || entry.speaker || 'user').toLowerCase();
    const speaker = rawRole === 'agent' || rawRole === 'assistant' || rawRole === 'bot' || rawRole === 'ai'
      ? 'assistant'
      : rawRole === 'system'
        ? 'system'
        : 'user';

    const text = String(entry.indic_text || entry.en_text || entry.text || entry.content || '').trim();
    if (!text) continue;

    const timestamp = normalizeUtcIsoTimestamp(entry.timestamp, ts) || String(entry.timestamp || ts);
    turns.push({
      speaker,
      text,
      timestamp,
      language: entry.indic_text ? 'indic' : ''
    });
    rawTurns.push({
      role: rawRole,
      speaker,
      text,
      en_text: typeof entry.en_text === 'string' ? entry.en_text.trim() : '',
      indic_text: typeof entry.indic_text === 'string' ? entry.indic_text.trim() : '',
      timestamp
    });
  }

  const fullText = turns
    .map((t) => `${t.speaker === 'assistant' ? 'AI Agent' : t.speaker === 'system' ? 'System' : 'Customer'}: ${t.text}`)
    .join('\n');

  return { turns, rawTurns, fullText };
}

const IGNORED_VAR_VALUES = new Set(['none', 'n/a', 'na', 'null', 'undefined', '-', 'nil']);

const DEFAULT_SARVAM_SENTINELS = new Set([
  'NO_JOB_ID',
  'NO_INTERACTION_ID',
  'NO_FAILURE_REASON',
  'NO_USER_ID',
  'NO_END_REASON',
  'NO_CAMPAIGN_ID',
  'NO_COHORT_ID',
  'NONE',
  'NULL'
]);

function cleanSarvamSentinel(value, extraSentinels = []) {
  const str = String(value ?? '').trim();
  if (!str) return '';
  const upper = str.toUpperCase();
  if (DEFAULT_SARVAM_SENTINELS.has(upper) || extraSentinels.includes(upper)) return '';
  return str;
}

function readVarString(vars, keys) {
  for (const key of keys) {
    const val = vars?.[key];
    if (typeof val === 'string' && val.trim() && !IGNORED_VAR_VALUES.has(val.trim().toLowerCase())) {
      return val.trim();
    }
  }
  return '';
}

function readVarBool(vars, keys) {
  for (const key of keys) {
    const val = vars?.[key];
    const norm = typeof val === 'string' ? val.trim().toLowerCase() : val;
    if (norm === true || norm === 'true' || norm === 'yes' || norm === '1') return true;
    if (norm === false || norm === 'false' || norm === 'no' || norm === '0') return false;
  }
  return undefined;
}

function readVarArray(vars, keys) {
  for (const key of keys) {
    const val = vars?.[key];
    if (Array.isArray(val)) {
      return val
        .map((x) => String(x || '').trim())
        .filter((x) => x && !IGNORED_VAR_VALUES.has(x.toLowerCase()));
    }
    if (typeof val === 'string' && val.trim()) {
      return val
        .split(/[;|,]/)
        .map((x) => x.trim())
        .filter((x) => x && !IGNORED_VAR_VALUES.has(x.toLowerCase()));
    }
  }
  return [];
}

export function resolveEffectiveCrmScriptRevision(payload = {}) {
  const variables = {
    ...(payload.output_agent_variables || {}),
    ...(payload.final_agent_variables || {})
  };
  const versionId = readVarString(variables, ['crm_script_version_id']);
  const checksum = readVarString(variables, ['crm_script_content_checksum']);
  const versionNumber = Number(variables.crm_script_version_number);
  const revision = Number(variables.crm_script_revision);
  const available = readVarBool(variables, ['crm_script_available']) === true;
  const syncStatus = readVarString(variables, ['crm_script_sync_status']);
  const verified = Boolean(
    available && versionId && checksum && Number.isInteger(versionNumber) && versionNumber > 0 &&
    Number.isInteger(revision) && revision > 0 && syncStatus === 'crm_revision_loaded'
  );
  return {
    verified,
    status: verified ? 'effective_revision_recorded' : 'runtime_revision_not_returned',
    versionId,
    versionNumber: Number.isInteger(versionNumber) ? versionNumber : null,
    revision: Number.isInteger(revision) ? revision : null,
    checksum,
    syncStatus
  };
}

function parseClassification(raw) {
  const upper = String(raw || '').trim().toUpperCase().replace(/\s+/g, '_');
  const allowed = ['HOT', 'WARM', 'COLD', 'NOT_INTERESTED', 'DO_NOT_CALL', 'NEEDS_HUMAN', 'UNKNOWN'];
  return allowed.includes(upper) ? upper : 'UNKNOWN';
}

function heuristicTranscriptSignals(fullText = '') {
  const lower = fullText.toLowerCase();
  const doNotCall = /(do not call|don't call|mat call|number hatao|remove my number|stop calling)/.test(lower);
  const siteVisitRequested = /(site visit|visit karna|farm dekhna|dekhne aana|weekend visit|visit schedule)/.test(lower);
  const callbackRequested = /(call back|callback|baad mein call|wapas call|evening mein call)/.test(lower);
  const whatsappConsent = /(whatsapp.*(?:bhej|send|kar)|haan whatsapp|yes.*whatsapp)/.test(lower);
  const recordingConsent = /(recording.*(?:theek|ok|yes|haan)|consent.*record)/.test(lower);

  const objections = [];
  if (/(rera|approval|title|registry|paper|legal)/.test(lower)) objections.push('Asked about legal title / approvals verification');
  if (/(mahanga|expensive|budget se zyada|price high|costly)/.test(lower)) objections.push('Price / budget concern');
  if (/(door hai|distance|location|kahan hai|udaipur se kitna)/.test(lower)) objections.push('Location / distance question');

  let classification = 'WARM';
  if (doNotCall) classification = 'DO_NOT_CALL';
  else if (siteVisitRequested) classification = 'HOT';

  return {
    doNotCall,
    siteVisitRequested,
    callbackRequested,
    whatsappConsent: doNotCall ? false : whatsappConsent,
    recordingConsent,
    objections,
    classification
  };
}

export async function extractSamvaadInsights({ config, payload, fullText, callId }) {
  const vars = {
    ...(payload.output_agent_variables || {}),
    ...(payload.final_agent_variables || {})
  };
  const direction = payload.direction ||
    (String(vars.call_direction || payload.metadata?.direction || '').toLowerCase() === 'outbound' ? 'outbound' : 'inbound');

  const heuristic = heuristicTranscriptSignals(fullText);

  let aiAnalysis = null;
  if (fullText && fullText.length >= 12 && config.sarvamApiKey) {
    try {
      aiAnalysis = await analyzeTranscriptWithSarvam({
        apiKey: config.sarvamApiKey,
        model: config.sarvamAnalysisModel,
        transcript: fullText,
        direction,
        call_id: callId,
        duration_seconds: Number(payload.duration) || 0,
        from_number: payload.user_phone_number,
        to_number: payload.agent_phone_number || ''
      });
    } catch {
      // Never lose live Samvaad webhook data if Sarvam Chat analysis temporarily errors
    }
  }

  const varName = readVarString(vars, ['customer_name', 'caller_name', 'user_name', 'name', 'lead_name']);
  const varBudget = readVarString(vars, ['budget', 'budget_range', 'budget_interest', 'price_budget']);
  const varCustomerCity = readVarString(vars, ['customer_location', 'customer_city', 'caller_city', 'city']);
  const varPropertyLocation = readVarString(vars, ['preferred_property_location', 'preferred_location', 'property_location']);
  const varProperty = readVarString(vars, ['property_type', 'preferred_property', 'property_interest', 'purpose']);
  const varPlotSize = readVarString(vars, ['required_plot_size', 'plot_size', 'area_required']);
  const varBuyingPurpose = readVarString(vars, ['buying_purpose', 'purpose']);
  const varRateQuoted = readVarString(vars, ['rate_quoted', 'quoted_rate']);
  const varRateUnit = readVarString(vars, ['rate_unit']);
  const varPurchaseTimeline = readVarString(vars, ['purchase_timeline', 'timeline']);
  const varReferralSource = readVarString(vars, ['referral_source', 'lead_source_detail']);
  const varReferredBy = readVarString(vars, ['referred_by', 'referrer_name']);
  const varPropertyRefId = readVarString(vars, ['property_reference_id', 'plot_code', 'listing_ref']);
  const varSummary = readVarString(vars, ['summary', 'call_summary', 'notes']);
  const varNextAction = readVarString(vars, ['next_action', 'followup_action']);
  const varClassification = parseClassification(readVarString(vars, ['lead_disposition', 'interest_level', 'classification', 'lead_status', 'lead_temperature']));
  const varVisitTime = readVarString(vars, ['preferred_visit_time', 'visit_time', 'site_visit_time']);
  const varCallbackTime = readVarString(vars, ['preferred_callback_time', 'callback_time']);
  const varObjections = readVarArray(vars, ['objections', 'concerns']);
  const varRequests = readVarArray(vars, ['requests', 'previous_requests', 'customer_requests', 'customer_questions']);

  const varDnc = readVarBool(vars, ['do_not_call', 'dnc', 'opt_out']);
  const varVisitReq = readVarBool(vars, ['site_visit_requested', 'wants_site_visit']);
  const varCallbackReq = readVarBool(vars, ['callback_requested', 'wants_callback']);
  const varBrochureReq = readVarBool(vars, ['brochure_requested', 'wants_brochure']);
  const varWhatsapp = readVarBool(vars, ['whatsapp_consent', 'whatsapp_opt_in']);
  const varRecordingConsent = payload.recording_consent ?? readVarBool(vars, ['recording_consent', 'call_recording_consent']);

  const classification = varDnc === true || aiAnalysis?.interest_level === 'DO_NOT_CALL' || heuristic.doNotCall
    ? 'DO_NOT_CALL'
    : (varClassification !== 'UNKNOWN'
        ? varClassification
        : (aiAnalysis?.interest_level && aiAnalysis.interest_level !== 'UNKNOWN'
            ? aiAnalysis.interest_level
            : heuristic.classification));

  const doNotCall = classification === 'DO_NOT_CALL';
  const siteVisitRequested = Boolean((varVisitReq ?? aiAnalysis?.site_visit_requested ?? heuristic.siteVisitRequested) && !doNotCall);
  const callbackRequested = Boolean(((varCallbackReq ?? aiAnalysis?.callback_requested ?? heuristic.callbackRequested) || classification === 'NEEDS_HUMAN') && !doNotCall);
  const brochureRequested = Boolean((varBrochureReq ?? aiAnalysis?.brochure_requested) && !doNotCall);
  const whatsappConsent = doNotCall ? false : Boolean(varWhatsapp ?? aiAnalysis?.whatsapp_consent ?? heuristic.whatsappConsent);
  const recordingConsent = Boolean(varRecordingConsent ?? aiAnalysis?.recording_consent ?? heuristic.recordingConsent);

  const mergedObjections = [...new Set([
    ...varObjections,
    ...(aiAnalysis?.objections || []),
    ...(aiAnalysis ? [] : heuristic.objections)
  ])];

  const mergedRequests = [...new Set([
    ...varRequests,
    ...(aiAnalysis?.previous_requests || []),
    ...(siteVisitRequested ? [`Site visit requested${varVisitTime || aiAnalysis?.preferred_visit_time ? ` (${varVisitTime || aiAnalysis?.preferred_visit_time})` : ''}`] : []),
    ...(callbackRequested ? [`Callback requested${varCallbackTime || aiAnalysis?.preferred_callback_time ? ` (${varCallbackTime || aiAnalysis?.preferred_callback_time})` : ''}`] : [])
  ])];

  const resolvedPropertyLocation = aiAnalysis?.preferred_property_location || aiAnalysis?.preferred_location || varPropertyLocation || null;

  const mergedAnalysis = {
    business: 'M2W Realty',
    project: 'Bambora Farms',
    call_id: callId,
    interaction_id: payload.interaction_id,
    direction,
    from_number: payload.user_phone_number,
    to_number: payload.agent_phone_number || '',
    duration_seconds: Math.max(0, Number(payload.duration) || 0),
    customer_name: aiAnalysis?.customer_name || varName || null,
    customer_location: aiAnalysis?.customer_location || varCustomerCity || null,
    preferred_location: resolvedPropertyLocation,
    preferred_property_location: resolvedPropertyLocation,
    existing_or_new_customer: aiAnalysis?.existing_or_new_customer || 'unknown',
    preferred_language: aiAnalysis?.preferred_language || null,
    intent: aiAnalysis?.intent || (siteVisitRequested ? 'site_visit' : 'general'),
    purpose: aiAnalysis?.purpose || 'unknown',
    buying_purpose: aiAnalysis?.buying_purpose || varBuyingPurpose || 'not_discussed',
    budget: aiAnalysis?.budget || varBudget || null,
    rate_quoted: aiAnalysis?.rate_quoted || varRateQuoted || null,
    rate_unit: aiAnalysis?.rate_unit || varRateUnit || null,
    rate_source: aiAnalysis?.rate_source || null,
    preferred_property: aiAnalysis?.preferred_property || varProperty || null,
    property_type: aiAnalysis?.property_type || aiAnalysis?.preferred_property || varProperty || null,
    required_plot_size: aiAnalysis?.required_plot_size || varPlotSize || null,
    purchase_timeline: aiAnalysis?.purchase_timeline || varPurchaseTimeline || null,
    referral_source: aiAnalysis?.referral_source || varReferralSource || null,
    referred_by: aiAnalysis?.referred_by || varReferredBy || null,
    property_reference_id: aiAnalysis?.property_reference_id || varPropertyRefId || null,
    amenities_requested: aiAnalysis?.amenities_requested || [],
    questions_asked: aiAnalysis?.questions_asked || [],
    objections: mergedObjections,
    previous_requests: mergedRequests,
    interest_level: classification,
    sentiment: aiAnalysis?.sentiment || 'Unavailable',
    call_outcome: aiAnalysis?.call_outcome || null,
    site_visit_requested: siteVisitRequested,
    // Always false: AI/webhook NEVER confirms a site visit booking without human coordination
    site_visit_confirmed: false,
    preferred_visit_time: varVisitTime || aiAnalysis?.preferred_visit_time || null,
    callback_requested: callbackRequested,
    preferred_callback_time: varCallbackTime || aiAnalysis?.preferred_callback_time || null,
    whatsapp_consent: whatsappConsent,
    recording_consent: recordingConsent,
    brochure_requested: brochureRequested,
    human_followup_required: Boolean(aiAnalysis?.human_followup_required || callbackRequested || siteVisitRequested || brochureRequested || mergedObjections.length > 0),
    do_not_call: doNotCall,
    summary: aiAnalysis?.summary || varSummary || (fullText ? `Samvaad ${direction} call captured (${Math.round(Number(payload.duration) || 0)}s).` : 'Samvaad call webhook captured with no transcript turns.'),
    next_action: aiAnalysis?.next_action || varNextAction || (siteVisitRequested ? 'Human coordinator verify site visit request & confirm schedule' : 'Human review and follow-up'),
    next_actions: aiAnalysis?.next_actions || [],
    pending_team_actions: aiAnalysis?.pending_team_actions || [],
    status: aiAnalysis ? 'samvaad_ai_extracted' : 'samvaad_variables_extracted',
    created_at: new Date().toISOString()
  };

  return {
    direction,
    classification,
    doNotCall,
    whatsappConsent,
    recordingConsent,
    siteVisitRequested,
    callbackRequested,
    objections: mergedObjections,
    requests: mergedRequests,
    analysis: mergedAnalysis
  };
}

function safeRecordingFilename(interactionId, callId) {
  const safeBase = String(interactionId || callId)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  return `${safeBase || callId}.wav`;
}

export async function storeRecordingAudio({ config, store, callId, interactionId, customerId, consentGranted, audioBuffer, mimeType = 'audio/wav', durationSeconds = 0, source = 'sarvam_analytics' }) {
  if (!audioBuffer || !audioBuffer.byteLength) {
    return store.upsertRecording({
      callId,
      interactionId,
      customerId,
      source,
      mimeType,
      sizeBytes: 0,
      durationSeconds,
      consentGranted: Boolean(consentGranted),
      consentBasis: consentGranted ? 'Verified recording consent' : 'Awaiting recording consent',
      status: 'unavailable',
      fetchedAt: new Date().toISOString(),
      isSample: false
    });
  }

  const dir = path.resolve(config.recordingsDir);
  await fs.mkdir(dir, { recursive: true });
  const filename = safeRecordingFilename(interactionId, callId);
  const fullPath = path.join(dir, path.basename(filename));
  await fs.writeFile(fullPath, Buffer.from(audioBuffer));

  return store.upsertRecording({
    callId,
    interactionId,
    customerId,
    source,
    storagePath: path.basename(filename),
    mimeType,
    sizeBytes: audioBuffer.byteLength,
    durationSeconds,
    consentGranted: Boolean(consentGranted),
    consentBasis: consentGranted ? 'Explicit consent or compliance setting enabled' : 'Stored under policy',
    status: 'stored',
    lastError: '',
    fetchedAt: new Date().toISOString(),
    isSample: false
  });
}

function getAnalyticsUrl({ orgId, workspaceId, appId, suffix }) {
  return `${SARVAM_ANALYTICS_BASE}/${encodeURIComponent(orgId)}/${encodeURIComponent(workspaceId)}/${encodeURIComponent(appId)}${suffix}`;
}

export function resolveAnalyticsWindow(startDatetime, endDatetime, daysBack = 30) {
  const endMs = endDatetime ? Date.parse(endDatetime) : Date.now();
  const safeEnd = Number.isFinite(endMs) ? new Date(endMs) : new Date();
  const startMs = startDatetime ? Date.parse(startDatetime) : (safeEnd.getTime() - daysBack * 86_400_000);
  const safeStart = Number.isFinite(startMs) ? new Date(startMs) : new Date(safeEnd.getTime() - daysBack * 86_400_000);
  return {
    startIso: safeStart.toISOString(),
    endIso: safeEnd.toISOString()
  };
}

export function normalizeSarvamForwardedCallsPayload(source = {}) {
  const rawList = Array.isArray(source.forwarded_calls)
    ? source.forwarded_calls.filter((entry) => entry && typeof entry === 'object')
    : [];
  const primaryFwd = rawList.find((entry) => /connect|answer|bridge|success|completed/i.test(String(entry?.status || '')))
    || rawList[0]
    || null;
  const existingFwdObj = source.forwarded_call && typeof source.forwarded_call === 'object'
    ? source.forwarded_call
    : null;

  const synthesizedFwd = primaryFwd
    ? {
        ...primaryFwd,
        status: cleanSarvamSentinel(primaryFwd.status) || '',
        connected: /connect|answer|bridge|success|completed/i.test(String(primaryFwd.status || '')),
        transfer_type: cleanSarvamSentinel(primaryFwd.transfer_type) || 'blind',
        destination_phone: String(primaryFwd.forwarded_to?.value || primaryFwd.destination_phone || primaryFwd.phone_number || '').trim(),
        duration_seconds: Number(primaryFwd.duration_in_seconds ?? primaryFwd.duration_seconds ?? 0) || 0,
        initiated_at: primaryFwd.initiated_at ? normalizeUtcIsoTimestamp(primaryFwd.initiated_at, '') : '',
        started_at: primaryFwd.started_at ? normalizeUtcIsoTimestamp(primaryFwd.started_at, '') : '',
        ended_at: primaryFwd.ended_at ? normalizeUtcIsoTimestamp(primaryFwd.ended_at, '') : '',
        hangup_cause: cleanSarvamSentinel(primaryFwd.hangup_cause) || '',
        hangup_source: cleanSarvamSentinel(primaryFwd.hangup_source) || '',
        has_recording: Boolean(primaryFwd.has_recording),
        recording_url: cleanSarvamSentinel(primaryFwd.recording_url) || ''
      }
    : null;

  const normalizedFwd = existingFwdObj
    ? (synthesizedFwd ? { ...synthesizedFwd, ...existingFwdObj } : existingFwdObj)
    : synthesizedFwd;

  const resolvedTransferStatus =
    cleanSarvamSentinel(source.transfer_status) ||
    cleanSarvamSentinel(normalizedFwd?.status) ||
    cleanSarvamSentinel(primaryFwd?.status) ||
    undefined;

  return {
    forwardedCalls: rawList,
    forwardedCall: normalizedFwd || undefined,
    transferStatus: resolvedTransferStatus
  };
}

export function mapSarvamAnalyticsItem(
  item = {},
  {
    appId = '',
    expectedDeploymentId = '',
    fallbackDirection = 'inbound',
    isAttempt = false,
    strictIsolation = false,
    activeCallingNumber = OFFICIAL_SARVAM_PHONE_NUMBER,
    linkedCall = null
  } = {}
) {
  const rawInteractionId = isAttempt ? item.interaction_id : (item.interaction_id || item.id);
  const interactionId = cleanSarvamSentinel(rawInteractionId);
  const attemptId = cleanSarvamSentinel(item.attempt_id) ||
    cleanSarvamSentinel(item.job_id) ||
    (isAttempt ? cleanSarvamSentinel(item.id) : '') ||
    undefined;
  const failureReason = cleanSarvamSentinel(item.failure_reason);
  const vars = item.final_agent_variables || item.agent_variables || null;
  const outputVars = item.output_agent_variables || item.agent_variables || null;
  const rawTranscript = item.interaction_transcript || item.original_transcript || item.transcript || item.messages || null;
  const rawDirection = String(item.direction || item.channel_direction || fallbackDirection || 'inbound').toLowerCase();
  const direction = rawDirection.includes('outbound') ? 'outbound' : 'inbound';
  const isDebugCall = item.is_debug_call === 1 || item.is_debug_call === true || String(item.is_debug_call || '').toLowerCase() === 'true';

  const channelInfo = {
    ...(item.channel_info && typeof item.channel_info === 'object' ? item.channel_info : {}),
    ...(cleanSarvamSentinel(item.connectivity_status, ['NONE', 'NULL', 'UNKNOWN']) ? { connectivity_status: item.connectivity_status } : {}),
    ...(cleanSarvamSentinel(item.ended_by) ? { ended_by: item.ended_by } : {}),
    ...(cleanSarvamSentinel(item.channel_provider) ? { channel_provider: item.channel_provider } : {}),
    ...(cleanSarvamSentinel(item.language_name, ['NONE', 'NULL', 'UNKNOWN']) ? { language_name: item.language_name } : {}),
    ...(item.user_contact_masked ? { user_contact_masked: item.user_contact_masked } : {}),
    ...(item.average_agent_response_time_in_seconds !== undefined && item.average_agent_response_time_in_seconds !== null
      ? { avg_agent_response_time_s: Number(item.average_agent_response_time_in_seconds) }
      : {}),
    is_debug_call: isDebugCall
  };

  const resolvedStatus = cleanSarvamSentinel(item.status, ['NONE', 'NULL', 'UNKNOWN']) ||
    cleanSarvamSentinel(item.connectivity_status, ['NONE', 'NULL', 'UNKNOWN']);
  const rawAudioUrl = String(item.recording_url || item.audio_url || '').trim();
  const safeAudioUrl = rawAudioUrl && !rawAudioUrl.includes('NO_INTERACTION_ID') && interactionId ? rawAudioUrl : '';
  const rawUserPhone = cleanSarvamSentinel(
    item.user_phone_number || item.user_contact || item.to_phone_number || item.caller_phone || item.phone_number
  );

  const parentInteractionId = cleanSarvamSentinel(
    item.parent_interaction_id || item.forwarded_from_interaction_id || item.source_interaction_id
  );
  const isForwardedCall = Boolean(
    item.is_forwarded_call ||
    item.forwarded_call === true ||
    parentInteractionId ||
    String(item.interaction_type || '').toLowerCase() === 'forwarded'
  );
  const resolvedEndedBy = cleanSarvamSentinel(item.ended_by);
  const resolvedEndReason = cleanSarvamSentinel(item.end_reason || item.termination_reason);
  const normalizedForwarding = normalizeSarvamForwardedCallsPayload(item);

  const explicitAgentPhone = String(
    item.agent_phone_number ||
    item.bot_contact_identifier ||
    item.channel_info?.agent_phone_number ||
    item.channel_info?.from_number ||
    ''
  ).trim();
  const resolvedAgentPhone = strictIsolation
    ? (explicitAgentPhone || linkedCall?.agentPhoneNumber || '')
    : (explicitAgentPhone || activeCallingNumber || OFFICIAL_SARVAM_PHONE_NUMBER);
  const resolvedDeploymentId = strictIsolation
    ? (item.deployment_id || linkedCall?.deploymentId || (isAttempt && phonesMatch(resolvedAgentPhone, activeCallingNumber) ? expectedDeploymentId : ''))
    : (item.deployment_id || expectedDeploymentId || (isDebugCall ? 'studio_debug' : 'analytics_sync'));

  return {
    interactionId,
    attemptId,
    isDebugCall,
    isForwardedCall,
    parentInteractionId,
    rawTranscript,
    payload: {
      app_id: item.app_id || appId,
      app_version: item.app_version,
      deployment_id: resolvedDeploymentId,
      interaction_id: interactionId || undefined,
      parent_interaction_id: parentInteractionId || undefined,
      is_forwarded_call: isForwardedCall || undefined,
      attempt_id: attemptId,
      status: resolvedStatus,
      ended_by: resolvedEndedBy || undefined,
      end_reason: resolvedEndReason || undefined,
      failure_reason: failureReason || null,
      transfer_status: normalizedForwarding.transferStatus,
      forwarded_call: normalizedForwarding.forwardedCall || (item.forwarded_call === true ? true : undefined),
      forwarded_calls: normalizedForwarding.forwardedCalls.length ? normalizedForwarding.forwardedCalls : undefined,
      user_phone_number: rawUserPhone || (isAttempt ? '' : '+910000000000'),
      agent_phone_number: resolvedAgentPhone,
      duration: Number(item.duration ?? item.duration_in_seconds ?? item.duration_seconds ?? 0),
      interaction_transcript: rawTranscript || [],
      final_agent_variables: vars,
      output_agent_variables: outputVars,
      channel_info: channelInfo,
      recording_url: safeAudioUrl,
      start_datetime: normalizeUtcIsoTimestamp(item.start_datetime || item.attempted_at || item.created_at, new Date().toISOString()),
      end_datetime: normalizeUtcIsoTimestamp(item.end_datetime || item.updated_at || item.start_datetime || item.attempted_at, new Date().toISOString()),
      direction,
      recording_consent: typeof item.recording_consent === 'boolean' ? item.recording_consent : undefined,
      metadata: item.metadata || null
    }
  };
}

export async function fetchSamvaadInteractions({
  apiKey,
  orgId,
  workspaceId,
  appId,
  startDatetime,
  endDatetime,
  limit = 25,
  offset = 0,
  includeTranscript = true,
  includeForwardedCalls = true,
  forwardedOnly = false
}) {
  const { startIso, endIso } = resolveAnalyticsWindow(startDatetime, endDatetime, 30);
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    include_transcript: String(Boolean(includeTranscript)),
    include_forwarded_calls: String(Boolean(includeForwardedCalls)),
    start_datetime: startIso,
    end_datetime: endIso
  });
  if (forwardedOnly) {
    params.set('forwarded_only', 'true');
  }

  const url = `${getAnalyticsUrl({ orgId, workspaceId, appId, suffix: '/interactions' })}?${params.toString()}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(25_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Analytics interactions request failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    err.statusCode = 502;
    throw err;
  }
  return res.json();
}

export async function fetchSamvaadTranscript({ apiKey, orgId, workspaceId, appId, interactionId }) {
  const url = getAnalyticsUrl({
    orgId,
    workspaceId,
    appId,
    suffix: `/transcripts/${encodeURIComponent(interactionId)}`
  });
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(20_000)
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Analytics transcript failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

async function fetchAnalyticsAudioBlob(url, apiKey, label = 'Sarvam Analytics recording') {
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(45_000)
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`${label} failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  const arrayBuf = await res.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuf),
    mimeType: res.headers.get('content-type') || 'audio/wav'
  };
}

export async function fetchSamvaadRecording({ apiKey, orgId, workspaceId, appId, interactionId }) {
  const url = getAnalyticsUrl({
    orgId,
    workspaceId,
    appId,
    suffix: `/recordings/${encodeURIComponent(interactionId)}`
  });
  return fetchAnalyticsAudioBlob(url, apiKey, 'Sarvam Analytics recording');
}

export async function fetchSamvaadForwardedRecording({ apiKey, orgId, workspaceId, appId, interactionId }) {
  const url = getAnalyticsUrl({
    orgId,
    workspaceId,
    appId,
    suffix: `/recordings/${encodeURIComponent(interactionId)}/forwarded`
  });
  return fetchAnalyticsAudioBlob(url, apiKey, 'Sarvam Analytics forwarded recording');
}

export async function fetchSamvaadAttempts({ apiKey, orgId, workspaceId, appId, startDatetime, endDatetime, limit = 25, offset = 0 }) {
  const { startIso, endIso } = resolveAnalyticsWindow(startDatetime, endDatetime, 30);
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    start_datetime: startIso,
    end_datetime: endIso
  });
  const url = `${getAnalyticsUrl({ orgId, workspaceId, appId, suffix: '/attempts' })}?${params.toString()}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(20_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Analytics attempts failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    err.statusCode = 502;
    throw err;
  }
  return res.json();
}

export async function fetchSamvaadTraces({ apiKey, orgId, workspaceId, appId, interactionId }) {
  const url = getAnalyticsUrl({
    orgId,
    workspaceId,
    appId,
    suffix: `/traces/${encodeURIComponent(interactionId)}`
  });
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(20_000)
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Analytics traces failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

export async function fetchSarvamDeployments({ apiKey, orgId, workspaceId }) {
  const url = `${SARVAM_APP_AUTHORING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/deployments`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(20_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Voice Agents list deployments failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

export async function fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId }) {
  const url = `${SARVAM_APP_AUTHORING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/deployments/${encodeURIComponent(deploymentId)}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(20_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 240);
    const err = new Error(`Sarvam Voice Agents deployment lookup failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

export async function updateSarvamDeploymentVersion({
  apiKey,
  orgId,
  workspaceId,
  deploymentId,
  targetAppVersion,
  currentDeployment = null
}) {
  const versionNum = Number(targetAppVersion);
  if (!Number.isInteger(versionNum) || versionNum < 1) {
    const err = new Error('Target Sarvam app_version must be a positive integer.');
    err.statusCode = 400;
    throw err;
  }

  const before = currentDeployment || await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  const connData = collectDeploymentConnectionData(before, { sarvamConnectionId: '' });
  if (!connData.isPhoneMatched) {
    const err = new Error(`Safety abort: live Sarvam deployment does not match expected phone number ${OFFICIAL_SARVAM_PHONE_NUMBER}.`);
    err.statusCode = 409;
    throw err;
  }

  // Preserve name, description, phone/connection bindings, schedule, and webhook config identically
  const patchBody = {
    ...(before.name ? { name: before.name } : {}),
    ...(before.description !== undefined && before.description !== null ? { description: before.description } : {}),
    app_version: versionNum,
    ...(Array.isArray(before.connection_configs) ? { connection_configs: before.connection_configs } : {}),
    ...(before.inbound_config !== undefined ? { inbound_config: before.inbound_config } : {}),
    ...(before.webhook_config !== undefined ? { webhook_config: before.webhook_config } : {})
  };

  const url = `${SARVAM_APP_AUTHORING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/deployments/${encodeURIComponent(deploymentId)}`;
  const statusUrl = `${url}/status`;
  const headers = {
    'Content-Type': 'application/json',
    'X-API-Key': apiKey
  };

  let res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(patchBody),
    signal: AbortSignal.timeout(25_000)
  });

  if (!res.ok) {
    const firstErrText = (await res.text().catch(() => '')).slice(0, 300);
    const requiresPauseToEdit =
      res.status === 422 && /paused|active/i.test(firstErrText);

    if (!requiresPauseToEdit) {
      const err = new Error(`Sarvam deployment update failed (HTTP ${res.status})${firstErrText ? `: ${firstErrText}` : ''}`);
      err.httpStatus = res.status;
      err.statusCode = res.status >= 400 && res.status < 500 ? res.status : 502;
      throw err;
    }

    const pauseRes = await fetch(statusUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ action: 'pause' }),
      signal: AbortSignal.timeout(20_000)
    });
    if (!pauseRes.ok) {
      const pauseErr = (await pauseRes.text().catch(() => '')).slice(0, 300);
      const err = new Error(`Could not pause Sarvam deployment before version switch (HTTP ${pauseRes.status})${pauseErr ? `: ${pauseErr}` : ''}`);
      err.httpStatus = pauseRes.status;
      err.statusCode = 502;
      throw err;
    }

    try {
      res = await fetch(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(patchBody),
        signal: AbortSignal.timeout(25_000)
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 300);
        const err = new Error(`Sarvam deployment update failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
        err.httpStatus = res.status;
        err.statusCode = res.status >= 400 && res.status < 500 ? res.status : 502;
        throw err;
      }
    } finally {
      await fetch(statusUrl, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ action: 'resume' }),
        signal: AbortSignal.timeout(20_000)
      }).catch(() => {});
    }
  }

  const patchResponse = await res.json().catch(() => ({}));
  let after = await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  if (String(after?.status || '').toLowerCase() === 'paused' && String(before?.status || '').toLowerCase() === 'active') {
    await fetch(statusUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ action: 'resume' }),
      signal: AbortSignal.timeout(20_000)
    }).catch(() => {});
    after = await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  }

  return {
    before,
    patchResponse,
    after,
    verifiedAppVersion: Number(after?.app_version)
  };
}

export async function fetchSarvamWorkspaceWebhooks({ apiKey, orgId, workspaceId }) {
  const url = `${SARVAM_SCHEDULING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/webhooks`;
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey },
    signal: AbortSignal.timeout(15_000)
  });
  const text = await res.text().catch(() => '');
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const err = new Error(`Sarvam workspace webhooks lookup failed (HTTP ${res.status})${parsed?.detail ? `: ${parsed.detail}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.webhooks) ? parsed.webhooks : []));
}

export async function ensureSarvamWorkspaceWebhook({
  apiKey,
  orgId,
  workspaceId,
  webhookUrl,
  webhookSecret = '',
  webhookName = 'm2w-crm-samvaad-webhook',
  store = null
}) {
  if (!apiKey || !orgId || !workspaceId || !webhookUrl || !webhookUrl.startsWith('https://')) {
    return { ok: false, error: 'HTTPS webhookUrl and Sarvam workspace credentials are required.' };
  }
  const customHeaders = webhookSecret ? { 'X-Samvaad-Secret': webhookSecret } : {};
  const existingList = await fetchSarvamWorkspaceWebhooks({ apiKey, orgId, workspaceId });
  const existing = existingList.find((w) =>
    String(w?.name || '') === webhookName ||
    String(w?.url || '').includes('/api/webhooks/samvaad')
  ) || null;

  let savedWebhook = existing;
  let signingSecret = '';
  let updated = false;
  let created = false;
  const baseUrl = `${SARVAM_SCHEDULING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/webhooks`;

  if (existing && (existing.id || existing.webhook_id)) {
    const webhookId = existing.id || existing.webhook_id;
    const needsUpdate = String(existing.url || '').replace(/\/+$/, '') !== webhookUrl.replace(/\/+$/, '');
    if (needsUpdate || webhookSecret) {
      const patchUrl = `${baseUrl}/${encodeURIComponent(webhookId)}`;
      const patchRes = await fetch(patchUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
        body: JSON.stringify({
          name: webhookName,
          url: webhookUrl,
          custom_headers: customHeaders
        }),
        signal: AbortSignal.timeout(15_000)
      });
      if (patchRes.ok) {
        savedWebhook = await patchRes.json().catch(() => existing);
        updated = true;
      } else {
        const errText = (await patchRes.text().catch(() => '')).slice(0, 240);
        throw new Error(`Sarvam workspace webhook update failed (HTTP ${patchRes.status})${errText ? `: ${errText}` : ''}`);
      }
    }
  } else {
    const createRes = await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify({
        name: webhookName,
        url: webhookUrl,
        custom_headers: customHeaders
      }),
      signal: AbortSignal.timeout(15_000)
    });
    const createText = await createRes.text().catch(() => '');
    let createJson = null;
    try {
      createJson = createText ? JSON.parse(createText) : null;
    } catch {
      createJson = null;
    }
    if (!createRes.ok) {
      throw new Error(`Sarvam workspace webhook creation failed (HTTP ${createRes.status})${createJson?.detail ? `: ${createJson.detail}` : ''}`);
    }
    savedWebhook = createJson;
    signingSecret = String(createJson?.signing_secret || '').trim();
    created = true;
  }

  const resolvedWebhookId = String(savedWebhook?.id || savedWebhook?.webhook_id || existing?.id || '').trim();
  const resolvedUrl = String(savedWebhook?.url || webhookUrl).trim();
  if (store && resolvedWebhookId) {
    const currentSettings = await store.getSettings().catch(() => ({}));
    await store.updateSettings({
      sarvamVoiceStatus: {
        ...(currentSettings?.sarvamVoiceStatus || {}),
        sarvamWebhookId: resolvedWebhookId,
        sarvamWebhookUrl: resolvedUrl,
        ...(signingSecret ? { sarvamWebhookSigningSecret: signingSecret } : {}),
        sarvamWebhookUpdatedAt: new Date().toISOString()
      }
    }).catch(() => {});
  }

  return {
    ok: Boolean(resolvedWebhookId),
    webhookId: resolvedWebhookId,
    url: resolvedUrl,
    hasSigningSecret: Boolean(signingSecret),
    created,
    updated
  };
}

export async function syncSarvamDeploymentWebhookConfig({
  apiKey,
  orgId,
  workspaceId,
  deploymentId,
  webhookId = '',
  webhookUrl = '',
  metadata = null
}) {
  const before = await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  const connData = collectDeploymentConnectionData(before, { sarvamConnectionId: '' });
  if (!connData.isPhoneMatched) {
    throw new Error(`Safety abort: live Sarvam deployment does not match expected phone number ${OFFICIAL_SARVAM_PHONE_NUMBER}.`);
  }
  const desiredWebhookConfig = webhookId
    ? { webhook_id: webhookId, ...(metadata ? { metadata } : {}) }
    : { url: webhookUrl, ...(metadata ? { metadata } : {}) };

  const patchBody = {
    ...(before.name ? { name: before.name } : {}),
    ...(before.description !== undefined && before.description !== null ? { description: before.description } : {}),
    app_version: Number(before.app_version),
    ...(Array.isArray(before.connection_configs) ? { connection_configs: before.connection_configs } : {}),
    ...(before.inbound_config !== undefined ? { inbound_config: before.inbound_config } : {}),
    webhook_config: desiredWebhookConfig
  };

  const url = `${SARVAM_APP_AUTHORING_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/deployments/${encodeURIComponent(deploymentId)}`;
  const statusUrl = `${url}/status`;
  const headers = { 'Content-Type': 'application/json', 'X-API-Key': apiKey };

  let res = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(patchBody),
    signal: AbortSignal.timeout(25_000)
  });

  if (!res.ok) {
    const firstErrText = (await res.text().catch(() => '')).slice(0, 300);
    const requiresPauseToEdit = res.status === 422 && /paused|active/i.test(firstErrText);
    if (!requiresPauseToEdit) {
      throw new Error(`Sarvam deployment webhook patch failed (HTTP ${res.status})${firstErrText ? `: ${firstErrText}` : ''}`);
    }
    const pauseRes = await fetch(statusUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ action: 'pause' }),
      signal: AbortSignal.timeout(20_000)
    });
    if (!pauseRes.ok) {
      throw new Error(`Could not pause Sarvam deployment before webhook update (HTTP ${pauseRes.status}).`);
    }
    try {
      res = await fetch(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify(patchBody),
        signal: AbortSignal.timeout(25_000)
      });
      if (!res.ok) {
        const errText = (await res.text().catch(() => '')).slice(0, 300);
        throw new Error(`Sarvam deployment webhook patch failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
      }
    } finally {
      await fetch(statusUrl, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ action: 'resume' }),
        signal: AbortSignal.timeout(20_000)
      }).catch(() => {});
    }
  }

  let after = await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  if (String(after?.status || '').toLowerCase() === 'paused' && String(before?.status || '').toLowerCase() === 'active') {
    await fetch(statusUrl, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ action: 'resume' }),
      signal: AbortSignal.timeout(20_000)
    }).catch(() => {});
    after = await fetchSarvamDeploymentDetails({ apiKey, orgId, workspaceId, deploymentId });
  }
  return {
    ok: true,
    before,
    after,
    webhookConfig: after?.webhook_config || desiredWebhookConfig
  };
}

const SARVAM_EVALS_BASE = 'https://apps.sarvam.ai/api/evals/v1';

export async function createSarvamEvalTestSuite({ apiKey, orgId, workspaceId, name, description, scenarios }) {
  const url = `${SARVAM_EVALS_BASE}/${encodeURIComponent(orgId)}/${encodeURIComponent(workspaceId)}/test-suites`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey
    },
    body: JSON.stringify({
      name,
      description,
      max_turns: 6,
      scenarios
    }),
    signal: AbortSignal.timeout(25_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 300);
    const err = new Error(`Sarvam Evals test suite creation failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

export async function runSarvamEvalSuite({ apiKey, orgId, workspaceId, testSuiteId, appId, appVersion, runName }) {
  const url = `${SARVAM_EVALS_BASE}/${encodeURIComponent(orgId)}/${encodeURIComponent(workspaceId)}/test-suites/${encodeURIComponent(testSuiteId)}/runs`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey
    },
    body: JSON.stringify({
      app_id: appId,
      app_version: Number(appVersion),
      frequency: 1,
      run_name: runName || `m2w-v${appVersion}-${Date.now()}`,
      on_end_eval: true
    }),
    signal: AbortSignal.timeout(25_000)
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => '')).slice(0, 300);
    const err = new Error(`Sarvam Evals run failed (HTTP ${res.status})${errText ? `: ${errText}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  return res.json();
}

export async function fetchSarvamEvalRunStatus({ apiKey, orgId, workspaceId, testSuiteId, runId }) {
  const base = `${SARVAM_EVALS_BASE}/${encodeURIComponent(orgId)}/${encodeURIComponent(workspaceId)}/test-suites/${encodeURIComponent(testSuiteId)}/runs/${encodeURIComponent(runId)}`;
  const [statusRes, resultsRes] = await Promise.all([
    fetch(base, { method: 'GET', headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(15_000) }),
    fetch(`${base}/results`, { method: 'GET', headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(15_000) }).catch(() => null)
  ]);
  const run = statusRes.ok ? await statusRes.json().catch(() => null) : null;
  const results = resultsRes && resultsRes.ok ? await resultsRes.json().catch(() => null) : null;
  return { run, results };
}

function collectDeploymentConnectionData(deployment = {}, config = {}) {
  const connectionConfigs = Array.isArray(deployment.connection_configs)
    ? deployment.connection_configs
    : Array.isArray(deployment.connection_config)
      ? deployment.connection_config
      : Array.isArray(deployment.connections)
        ? deployment.connections
        : (deployment.connection_config && typeof deployment.connection_config === 'object')
          ? [deployment.connection_config]
          : [];

  const topPhones = Array.isArray(deployment.phone_numbers) ? deployment.phone_numbers : [];
  const connPhones = connectionConfigs.flatMap((c) => {
    const arr = Array.isArray(c?.phone_numbers) ? c.phone_numbers : [];
    const one = c?.phone_number || c?.agent_phone_number ? [c.phone_number || c.agent_phone_number] : [];
    return [...arr, ...one];
  });
  const singlePhone = deployment.phone_number || deployment.agent_phone_number
    ? [deployment.phone_number || deployment.agent_phone_number]
    : [];
  const phoneNumbers = [...new Set([...topPhones, ...connPhones, ...singlePhone].filter(Boolean))];
  const matchedConn =
    connectionConfigs.find((c) =>
      config.sarvamConnectionId && c?.connection_id === config.sarvamConnectionId
    ) ||
    connectionConfigs.find((c) =>
      (Array.isArray(c?.phone_numbers) && c.phone_numbers.some((p) => phonesMatch(p, OFFICIAL_SARVAM_PHONE_NUMBER))) ||
      phonesMatch(c?.phone_number || c?.agent_phone_number || '', OFFICIAL_SARVAM_PHONE_NUMBER)
    ) ||
    (!config.sarvamConnectionId ? connectionConfigs[0] : null) ||
    null;

  const connectionId = matchedConn?.connection_id || deployment.connection_id || '';
  const selectedConnectionPhones = matchedConn
    ? [
        ...(Array.isArray(matchedConn.phone_numbers) ? matchedConn.phone_numbers : []),
        matchedConn.phone_number || matchedConn.agent_phone_number || ''
      ].filter(Boolean)
    : [];
  const isPhoneMatched = selectedConnectionPhones.some((p) => phonesMatch(p, OFFICIAL_SARVAM_PHONE_NUMBER));
  const appId = deployment.app_id || '';
  const rawVersion = deployment.app_version ?? null;
  const appVersion = rawVersion !== null && rawVersion !== undefined && rawVersion !== '' ? Number(rawVersion) : null;
  const deploymentStatus = String(deployment.status || 'unknown').toLowerCase();
  const channelDirection = String(deployment.channel_direction || '').toLowerCase();
  const isOutboundAvailable = channelDirection
    ? ['outbound', 'inbound_outbound'].includes(channelDirection)
    : matchedConn?.is_outbound_available === true;
  const deploymentName = deployment.name || deployment.deployment_name || deployment.display_name || '';
  const agentName = deployment.app_name || deployment.agent_name || '';

  return {
    appId,
    appVersion: Number.isFinite(appVersion) ? appVersion : null,
    deploymentId: deployment.deployment_id || '',
    deploymentName,
    agentName,
    deploymentStatus,
    channelDirection,
    phoneNumbers,
    connectionId,
    isPhoneMatched,
    isOutboundAvailable
  };
}

function findMatchingDeployment(items = [], { expectedDeploymentId, expectedAppId, config }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    items.find((d) => expectedDeploymentId && d?.deployment_id === expectedDeploymentId) ||
    items.find((d) => String(d?.name || d?.deployment_name || '').toLowerCase().includes('bambora')) ||
    items.find((d) => expectedAppId && d?.app_id === expectedAppId) ||
    items.find((d) => collectDeploymentConnectionData(d, config).isPhoneMatched) ||
    null
  );
}

/**
 * Verifies live Sarvam Voice Agents connectivity & deployment metadata using authenticated X-API-Key requests.
 * Runs the documented two-step discovery flow (GET .../deployments -> GET .../deployments/{deployment_id}).
 * Never claims Connected or Ready unless a real HTTP 200 response from apps.sarvam.ai succeeds.
 */
export async function verifySarvamVoiceAgentsSetup({ config, store = null }) {
  const checkedAt = new Date().toISOString();
  const orgId = config.sarvamOrgId;
  const workspaceId = config.sarvamWorkspaceId;
  const apiKey = config.samvaadApiKey;
  const apiKeyVar = config.samvaadApiKeyVar || 'SAMVAAD_API_KEY';
  const expectedDeploymentId = config.samvaadExpectedDeploymentId;
  const expectedAppId = config.samvaadExpectedAppId;

  const missing = [];
  if (!orgId) missing.push('SARVAM_ORG_ID');
  if (!workspaceId) missing.push('SARVAM_WORKSPACE_ID');
  if (!apiKey) missing.push(apiKeyVar);
  if (!expectedDeploymentId) missing.push('SARVAM_SAMVAAD_DEPLOYMENT_ID');

  if (missing.length) {
    const error = `Missing required Sarvam Voice Agents configuration: ${missing.join(', ')}.`;
    const unverifiedSnapshot = {
      verified: false,
      checkedAt,
      appId: expectedAppId || '',
      agentName: 'Bambora Farms Sales Agent',
      deploymentId: expectedDeploymentId || '',
      deploymentName: 'M2W Realty - Bambora Inbound AI',
      appVersion: config.sarvamAppVersion ?? null,
      connectionId: config.sarvamConnectionId || '',
      orgId,
      workspaceId,
      agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
      deploymentStatus: 'unverified',
      isPhoneMatched: false,
      outboundReady: false,
      lastHttpStatus: null,
      lastError: error
    };
    if (store) await store.updateSettings({ sarvamVoiceStatus: unverifiedSnapshot });
    return { ok: false, connected: false, outboundReady: false, missing, error };
  }

  try {
    let listMatched = null;
    try {
      const listRes = await fetchSarvamDeployments({ apiKey, orgId, workspaceId });
      const items = Array.isArray(listRes?.items)
        ? listRes.items
        : Array.isArray(listRes?.deployments)
          ? listRes.deployments
          : Array.isArray(listRes?.data)
            ? listRes.data
            : (Array.isArray(listRes) ? listRes : []);
      listMatched = findMatchingDeployment(items, { expectedDeploymentId, expectedAppId, config });
    } catch (listErr) {
      // Only allow fallback to single deployment lookup if list route returns 404/405; preserve 401/403/etc.
      if (listErr?.httpStatus !== 404 && listErr?.httpStatus !== 405) {
        throw listErr;
      }
    }

    const targetDeploymentId = listMatched?.deployment_id || expectedDeploymentId;
    let detailDeployment = null;
    try {
      const detail = await fetchSarvamDeploymentDetails({
        apiKey,
        orgId,
        workspaceId,
        deploymentId: targetDeploymentId
      });
      detailDeployment = detail?.deployment || detail;
    } catch (detailErr) {
      if (listMatched && detailErr?.httpStatus === 404) {
        detailDeployment = listMatched;
      } else {
        throw detailErr;
      }
    }

    const rawDeployment = { ...(listMatched || {}), ...(detailDeployment || {}) };
    const extracted = collectDeploymentConnectionData(rawDeployment, config);

    if (expectedDeploymentId && extracted.deploymentId !== expectedDeploymentId) {
      throw new Error(`Sarvam returned deployment ${extracted.deploymentId || '(missing)'}, expected configured deployment ${expectedDeploymentId}.`);
    }
    if (expectedAppId && extracted.appId !== expectedAppId) {
      throw new Error(`Deployment ${extracted.deploymentId} points to unexpected app_id ${extracted.appId} (expected ${expectedAppId}).`);
    }
    if (Number.isInteger(config.sarvamAppVersion) && Number.isInteger(extracted.appVersion) && extracted.appVersion !== config.sarvamAppVersion) {
      // The live Sarvam deployment is authoritative. A pinned SARVAM_SAMVAAD_APP_VERSION env value goes stale after every
      // publish/redeploy and used to point calls at an old version, so adopt the version Sarvam reports.
      console.warn(JSON.stringify({
        event: 'sarvam_app_version_env_stale',
        configured: config.sarvamAppVersion,
        observed: extracted.appVersion,
        deploymentId: extracted.deploymentId
      }));
      config.sarvamAppVersion = extracted.appVersion;
    }
    if (config.sarvamConnectionId && extracted.connectionId !== config.sarvamConnectionId) {
      throw new Error(`Deployment ${extracted.deploymentId} uses connection_id ${extracted.connectionId || '(missing)'}, expected configured connection ${config.sarvamConnectionId}.`);
    }

    const outboundReady = Boolean(
      extracted.appId &&
      Number.isFinite(extracted.appVersion) &&
      extracted.connectionId &&
      extracted.isPhoneMatched &&
      extracted.isOutboundAvailable
    );

    let lastError = '';
    if (!extracted.isPhoneMatched) {
      lastError = `Deployment does not include required active Vobiz number ${OFFICIAL_SARVAM_PHONE_NUMBER}.`;
    } else if (!extracted.connectionId) {
      lastError = `No verified connection_id found for ${OFFICIAL_SARVAM_PHONE_NUMBER} on deployment ${extracted.deploymentId}.`;
    } else if (!Number.isFinite(extracted.appVersion)) {
      lastError = `Deployment ${extracted.deploymentId} did not return a numeric app_version.`;
    } else if (!extracted.isOutboundAvailable) {
      lastError = extracted.channelDirection === 'inbound'
        ? `Deployment ${extracted.deploymentId} is inbound-only; outbound readiness requires channel_direction "outbound" or "inbound_outbound".`
        : `Sarvam did not confirm outbound availability for connection ${extracted.connectionId}.`;
    }

    const prevSettings = store ? await store.getSettings().catch(() => ({})) : {};
    const prevVoiceStatus = prevSettings?.sarvamVoiceStatus || {};
    const verifiedSnapshot = {
      ...prevVoiceStatus,
      verified: true,
      verifiedAt: checkedAt,
      checkedAt,
      appId: extracted.appId,
      agentName: extracted.agentName || 'Bambora Farms Sales Agent',
      appVersion: extracted.appVersion,
      deploymentId: extracted.deploymentId,
      deploymentName: extracted.deploymentName || 'M2W Realty - Bambora Inbound AI',
      deploymentStatus: extracted.deploymentStatus,
      channelDirection: extracted.channelDirection,
      phoneNumbers: extracted.phoneNumbers,
      agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
      connectionId: extracted.connectionId,
      orgId,
      workspaceId,
      isPhoneMatched: extracted.isPhoneMatched,
      isOutboundAvailable: extracted.isOutboundAvailable,
      deploymentWebhookConfig: rawDeployment?.webhook_config || null,
      outboundReady,
      lastHttpStatus: 200,
      lastError
    };

    if (store) await store.updateSettings({ sarvamVoiceStatus: verifiedSnapshot });

    return {
      ok: outboundReady,
      connected: true,
      outboundReady,
      ...verifiedSnapshot,
      error: lastError
    };
  } catch (err) {
    const error = err?.message || 'Sarvam Voice Agents verification failed.';
    const prevSettings = store ? await store.getSettings().catch(() => ({})) : {};
    const prevVoiceStatus = prevSettings?.sarvamVoiceStatus || {};
    const failedSnapshot = {
      ...prevVoiceStatus,
      verified: false,
      checkedAt,
      appId: expectedAppId || '',
      agentName: 'Bambora Farms Sales Agent',
      deploymentId: expectedDeploymentId || '',
      deploymentName: 'M2W Realty - Bambora Inbound AI',
      orgId,
      workspaceId,
      appVersion: config.sarvamAppVersion ?? null,
      connectionId: config.sarvamConnectionId || '',
      agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
      deploymentStatus: 'error',
      isPhoneMatched: false,
      outboundReady: false,
      lastHttpStatus: err?.httpStatus || 502,
      lastError: error
    };
    if (store) await store.updateSettings({ sarvamVoiceStatus: failedSnapshot });
    return {
      ok: false,
      connected: false,
      outboundReady: false,
      error,
      httpStatus: err?.httpStatus || 502
    };
  }
}

const PLACEHOLDER_CUSTOMER_NAMES = new Set([
  'prospective customer',
  'prospective',
  'pending',
  'pending consent lead',
  'unknown',
  'unknown caller',
  'unknown customer',
  'caller',
  'customer',
  'lead',
  'new lead',
  'guest',
  'user',
  'test',
  'sir',
  'maam',
  'madam',
  'ji',
  'na',
  'n/a',
  'none',
  'null',
  'undefined'
]);

export function resolveVerifiedOutboundCustomerName({
  inputName = '',
  leadName = '',
  customerName = '',
  memoryName = ''
} = {}) {
  const candidates = [inputName, leadName, customerName, memoryName];
  for (const raw of candidates) {
    const cleaned = String(raw || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 2) continue;
    const lower = cleaned.toLowerCase();
    if (PLACEHOLDER_CUSTOMER_NAMES.has(lower)) continue;
    if (/^(?:caller|customer|lead|unknown|prospective|visitor|enquiry|inquiry)\b/i.test(cleaned)) continue;
    if (/[\d+@]/.test(cleaned)) continue;
    const withoutHonorifics = cleaned
      .replace(/^(?:mr\.?|mrs\.?|ms\.?|dr\.?|shri|smt\.?)\s+/i, '')
      .replace(/\s+ji$/i, '')
      .trim();
    const firstToken = withoutHonorifics.split(/\s+/)[0] || '';
    if (firstToken.length >= 2 && !PLACEHOLDER_CUSTOMER_NAMES.has(firstToken.toLowerCase())) {
      return {
        fullName: withoutHonorifics,
        firstName: firstToken
      };
    }
  }
  return {
    fullName: '',
    firstName: ''
  };
}

export function renderOutboundGreetingTemplate(rawTemplate = '', verifiedFirstName = '') {
  const fallbackOutbound =
    'Namaste ji, एम टू डब्ल्यू रियल्टी se Riya baat kar rahi hoon. Aapne farmhouse ke regarding enquiry ki thi. Kya abhi do minute baat kar sakte hain?';
  const base = String(rawTemplate || '').trim() || fallbackOutbound;
  const cleanFirst = String(verifiedFirstName || '').trim();

  if (cleanFirst) {
    return base
      .replace(/\{\{\s*(?:user_name|customer_name|name|first_name)\s*\}\}/gi, cleanFirst)
      .replace(/\{(?:user_name|customer_name|name|first_name)\}/gi, cleanFirst)
      .replace(/\bji\s+ji\b/gi, 'ji')
      .replace(/\s+,/g, ',')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  return base
    .replace(/\b(Namaste|Hello|Pranam|Hi)\s+\{\{\s*(?:user_name|customer_name|name|first_name)\s*\}\}\s+ji\b/gi, '$1 ji')
    .replace(/\b(Namaste|Hello|Pranam|Hi)\s+\{(?:user_name|customer_name|name|first_name)\}\s+ji\b/gi, '$1 ji')
    .replace(/\{\{\s*(?:user_name|customer_name|name|first_name)\s*\}\}\s+ji\b/gi, 'ji')
    .replace(/\{(?:user_name|customer_name|name|first_name)\}\s+ji\b/gi, 'ji')
    .replace(/\{\{\s*[^}]+\s*\}\}/g, '')
    .replace(/\{(?:user_name|customer_name|name|first_name)\}/gi, '')
    .replace(/\b(Namaste|Hello|Pranam)\s*,\s*ji\b/gi, '$1 ji')
    .replace(/\bji\s+ji\b/gi, 'ji')
    .replace(/\s+,/g, ',')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function buildOutboundCallGreetingAndVariables({
  agent = null,
  scriptVersion = null,
  liveScriptVersion = null,
  lead = null,
  customer = null,
  memory = null,
  input = {}
} = {}) {
  const rawOutboundGreeting =
    scriptVersion?.editedConfig?.outboundGreeting ||
    liveScriptVersion?.editedConfig?.outboundGreeting ||
    agent?.outboundGreeting ||
    'Namaste {{user_name}} ji, एम टू डब्ल्यू रियल्टी se Riya baat kar rahi hoon. Aapne farmhouse ke regarding enquiry ki thi. Kya abhi do minute baat kar sakte hain?';

  const { fullName, firstName } = resolveVerifiedOutboundCustomerName({
    inputName: input?.customerName,
    leadName: lead?.name,
    customerName: customer?.name,
    memoryName: memory?.customerName
  });

  const initialBotMessage = renderOutboundGreetingTemplate(rawOutboundGreeting, firstName);
  const customerCity = String(
    lead?.city ||
    customer?.city ||
    memory?.preferredLocation ||
    lead?.preferredLocation ||
    customer?.preferredLocation ||
    ''
  ).trim();
  const budgetInterest = String(
    lead?.budget ||
    customer?.budget ||
    memory?.budget ||
    lead?.propertyInterest ||
    customer?.propertyInterest ||
    memory?.propertyPreference ||
    ''
  ).trim();
  const hasPriorEnquiry = Boolean(
    lead ||
    customer ||
    (memory && Number(memory.interactionCount) > 0) ||
    input?.consentConfirmed
  );

  const agentVariables = {
    user_name: firstName || '',
    initial_greeting: initialBotMessage,
    customer_city: customerCity,
    budget_interest: budgetInterest,
    prior_enquiry: hasPriorEnquiry ? 'true' : 'false'
  };

  const appOverrides = {
    initial_bot_message: initialBotMessage
  };

  return {
    rawOutboundGreeting,
    initialBotMessage,
    verifiedCustomerName: fullName,
    verifiedFirstName: firstName,
    agentVariables,
    appOverrides
  };
}

export async function createSarvamOutboundCallRequest({
  apiKey,
  orgId,
  workspaceId,
  appId,
  appVersion,
  connectionId,
  userPhoneNumber,
  agentPhoneNumber = OFFICIAL_SARVAM_PHONE_NUMBER,
  webhookConfig = null
}) {
  const url = `${SARVAM_OUTBOUNDS_BASE}/orgs/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}/outbounds`;
  const payload = {
    app_config: {
      app_id: appId,
      app_version: Number(appVersion),
      connection_config: {
        connection_id: connectionId,
        agent_phone_number: agentPhoneNumber
      }
    },
    user_config: {
      user_phone_number: userPhoneNumber
    },
    ...(webhookConfig && typeof webhookConfig === 'object' ? { webhook_config: webhookConfig } : {})
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': apiKey
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000)
  });

  const text = await res.text().catch(() => '');
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!res.ok) {
    const rawDetail =
      parsed?.error?.data?.details ||
      parsed?.error?.message ||
      parsed?.detail ||
      parsed?.message ||
      parsed?.error ||
      text.slice(0, 300);
    const detail = typeof rawDetail === 'string' ? rawDetail : JSON.stringify(rawDetail);
    const err = new Error(`Sarvam Instant Outbound failed (HTTP ${res.status})${detail ? `: ${detail}` : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  if (!parsed?.attempt_id) {
    throw new Error('Sarvam Instant Outbound succeeded without returning an attempt_id.');
  }
  return parsed;
}

/**
 * Initiates a verified outbound call via Sarvam Instant Outbound API using ONLY +917971414478.
 * Enforces: E.164 phone format, duplicate dial guard, DNC check, consent verification, calling hours,
 * and live deployment verification. Stores attempt_id with status="initiated" and NEVER claims answered.
 */
export async function initiateSarvamOutboundCall({ config, store, input }) {
  let lead = input.leadId ? await store.getLead(input.leadId) : null;
  if (input.leadId && !lead) {
    const err = new Error(`Lead ${input.leadId} not found.`);
    err.statusCode = 404;
    err.code = 'LEAD_NOT_FOUND';
    throw err;
  }

  const activeCallingNumber = resolveActiveCallingNumber(config);
  const rawPhone = input.phone || lead?.phone || '';
  const e164Phone = normalizePhoneNumber(rawPhone);
  if (!/^\+[1-9]\d{7,14}$/.test(e164Phone)) {
    const err = new Error('Valid customer phone number in E.164 or 10-digit Indian mobile format (e.g. +919876543210) is required.');
    err.statusCode = 400;
    err.code = 'INVALID_PHONE_NUMBER';
    throw err;
  }
  if (phonesMatch(e164Phone, activeCallingNumber)) {
    const err = new Error(`Cannot initiate an outbound call to our own Sarvam Vobiz number (${activeCallingNumber}).`);
    err.statusCode = 400;
    err.code = 'SELF_DIAL_BLOCKED';
    throw err;
  }

  if (inFlightOutboundDials.has(e164Phone)) {
    const err = new Error(`An outbound call to ${e164Phone} is already being initiated. Please wait before retrying.`);
    err.statusCode = 409;
    err.code = 'DUPLICATE_OUTBOUND_CALL_PREVENTED';
    throw err;
  }
  const existingCalls = await store.listCalls().catch(() => []);
  const activeRecentCall = existingCalls.find((c) => {
    if (c?.direction !== 'outbound') return false;
    const status = String(c.status || '').toLowerCase();
    if (!['initiated', 'queued', 'connected', 'ringing', 'in_progress'].includes(status)) return false;
    if (!phonesMatch(c.normalizedPhone || c.userPhoneNumber, e164Phone)) return false;
    const ageMs = Date.now() - parseUtcEpochMs(c.startedAt);
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 90_000;
  });
  if (activeRecentCall) {
    const err = new Error(
      `Duplicate outbound call prevented: an outbound call (${activeRecentCall.attemptId || activeRecentCall.callId}) to ${e164Phone} is already ${activeRecentCall.status}.`
    );
    err.statusCode = 409;
    err.code = 'DUPLICATE_OUTBOUND_CALL_PREVENTED';
    throw err;
  }

  inFlightOutboundDials.add(e164Phone);
  try {
    return await executeInitiatedOutboundCall({ config, store, input, e164Phone, initialLead: lead });
  } finally {
    inFlightOutboundDials.delete(e164Phone);
  }
}

async function executeInitiatedOutboundCall({ config, store, input, e164Phone, initialLead = null }) {
  let lead = initialLead;

  if (!lead) lead = await store.findLeadByPhone(e164Phone);
  const existingCustomer = await store.findCustomerByPhone(e164Phone);
  const existingMemory = existingCustomer ? await store.getMemoryByCustomerId(existingCustomer.customerId) : null;

  // Enforce global Do-Not-Call / opt-out across Lead, Customer & AgentMemory
  const isDnc = Boolean(
    lead?.doNotCall ||
    lead?.classification === 'DO_NOT_CALL' ||
    existingCustomer?.doNotCall ||
    existingCustomer?.classification === 'DO_NOT_CALL' ||
    existingMemory?.doNotCall
  );
  if (isDnc) {
    const err = new Error('Outbound call blocked: customer/lead is marked Do-Not-Call (DNC).');
    err.statusCode = 403;
    err.code = 'DNC_BLOCKED';
    throw err;
  }

  // Enforce explicit/documented calling consent
  const documentedConsent = Boolean(
    lead?.consentBasis &&
    lead.consentBasis !== 'pending_verification' &&
    lead.consentBasis !== 'Customer opted out'
  );
  if (!documentedConsent && !input.consentConfirmed) {
    const err = new Error('Outbound call blocked: documented lead consent or explicit confirmation is required before calling.');
    err.statusCode = 403;
    err.code = 'CONSENT_REQUIRED';
    throw err;
  }

  // Enforce permitted India calling hours
  const hoursOk = isWithinCallingHours(config.callingHoursStart, config.callingHoursEnd, config.callingHoursTimezone);
  if (!hoursOk && !input.overrideCallingHours) {
    const err = new Error(
      `Outbound call blocked outside permitted calling hours (${config.callingHoursStart}–${config.callingHoursEnd} ${config.callingHoursTimezone}).`
    );
    err.statusCode = 409;
    err.code = 'OUTSIDE_CALLING_HOURS';
    throw err;
  }

  // CRM script revisions identify the approved CRM source. They do not select a remote
  // Sarvam version: only the authenticated active deployment may choose that version.
  let requestedAppVersion = Number.isInteger(Number(input.appVersion)) && Number(input.appVersion) >= 1
    ? Number(input.appVersion)
    : null;
  let targetScriptVersion = null;
  if (input.scriptVersionId) {
    targetScriptVersion = await store.getScriptVersion(input.scriptVersionId);
    if (!targetScriptVersion) {
      const err = new Error(`Script version ${input.scriptVersionId} was not found.`);
      err.statusCode = 404;
      err.code = 'SCRIPT_VERSION_NOT_FOUND';
      throw err;
    }
    const isPublishedCrmSource = targetScriptVersion.lifecycleStatus === 'live' &&
      targetScriptVersion.lastPublishResult?.verified === true &&
      targetScriptVersion.lastPublishResult?.crmRuntimeConfigured === true;
    if (!isPublishedCrmSource) {
      const err = new Error(
        `Blocked outbound call: CRM script "${targetScriptVersion.label}" is not the verified published CRM revision.`
      );
      err.statusCode = 409;
      err.code = 'CRM_SCRIPT_NOT_PUBLISHED';
      throw err;
    }
  }

  if (input.crmRuntimeVerified !== true && typeof input.crmRuntimeVerifier === 'function') {
    const crmRuntime = await input.crmRuntimeVerifier();
    if (!crmRuntime?.verified) {
      const err = new Error(crmRuntime?.error || 'CRM script runtime is not verified. No outbound call was started.');
      err.statusCode = 503;
      err.code = 'CRM_SCRIPT_RUNTIME_NOT_VERIFIED';
      err.crmScriptRuntime = {
        status: crmRuntime?.status || 'unverified',
        appId: crmRuntime?.appId || '',
        deploymentId: crmRuntime?.deploymentId || '',
        appVersion: crmRuntime?.appVersion ?? null,
        lookupHttpStatus: crmRuntime?.lookupHttpStatus ?? null,
        crmScriptVersionId: crmRuntime?.crmScriptVersionId || '',
        crmScriptVersionNumber: crmRuntime?.crmScriptVersionNumber ?? null,
        crmScriptRevision: crmRuntime?.crmScriptRevision ?? null,
        crmScriptContentChecksum: crmRuntime?.crmScriptContentChecksum || '',
        checks: crmRuntime?.runtime || null
      };
      throw err;
    }
    input.crmRuntimeVerified = true;
    input.crmRuntimeAppId = crmRuntime.appId;
    input.crmRuntimeDeploymentId = crmRuntime.deploymentId;
    input.crmRuntimeAppVersion = crmRuntime.appVersion;
  }

  if (input.crmRuntimeVerified !== true) {
    const err = new Error('Blocked outbound call: the committed Sarvam CRM on_start runtime has not been verified. No call was started.');
    err.statusCode = 503;
    err.code = 'CRM_SCRIPT_RUNTIME_NOT_VERIFIED';
    throw err;
  }

  // Confirm Sarvam Voice Agents credentials & verify live deployment version/connection before dialing
  const verification = await verifySarvamVoiceAgentsSetup({ config, store });
  if (!verification.ok || !verification.outboundReady) {
    const err = new Error(verification.error || 'Sarvam Voice Agents Outbound Calling is Not Ready.');
    err.statusCode = 503;
    err.code = 'TELEPHONY_NOT_CONNECTED';
    throw err;
  }

  const targetAppVersion = verification.appVersion;
  if (
    input.crmRuntimeAppId !== verification.appId ||
    input.crmRuntimeDeploymentId !== verification.deploymentId ||
    Number(input.crmRuntimeAppVersion) !== Number(targetAppVersion)
  ) {
    const err = new Error('Blocked outbound call: the verified CRM script runtime no longer matches the active Sarvam deployment. Verify the integration again before calling.');
    err.statusCode = 503;
    err.code = 'CRM_SCRIPT_RUNTIME_STALE';
    throw err;
  }
  if (requestedAppVersion && requestedAppVersion !== targetAppVersion) {
    const err = new Error(`Requested Sarvam version ${requestedAppVersion} does not match the verified active deployment version ${targetAppVersion}.`);
    err.statusCode = 409;
    err.code = 'APP_VERSION_NOT_ACTIVE';
    throw err;
  }
  const currentCrmRuntime = await getCrmPublishedScriptContext({ store });
  const liveScriptVersion = await store.getScriptVersion(currentCrmRuntime.crm_script_version_id);
  if (!liveScriptVersion) {
    const err = new Error('Blocked outbound call: the current published CRM script disappeared before the call could start.');
    err.statusCode = 503;
    err.code = 'CRM_SCRIPT_READ_FAILED';
    throw err;
  }
  if (targetScriptVersion && targetScriptVersion.versionId !== currentCrmRuntime.crm_script_version_id) {
    const err = new Error(`Blocked outbound call: ${targetScriptVersion.label} is not the current CRM published script (${liveScriptVersion.label}).`);
    err.statusCode = 409;
    err.code = 'CRM_SCRIPT_NOT_CURRENT';
    throw err;
  }
  const scriptMatchesActiveAgentAndDeployment = Boolean(
    liveScriptVersion.sarvamAppId === verification.appId &&
    liveScriptVersion.sarvamDeploymentId === verification.deploymentId &&
    liveScriptVersion.lastPublishResult?.verified === true &&
    liveScriptVersion.lastPublishResult?.crmRuntimeConfigured === true &&
    Number(liveScriptVersion.versionNumber) === Number(currentCrmRuntime.crm_script_version_number) &&
    Number(liveScriptVersion.revision) === Number(currentCrmRuntime.crm_script_revision) &&
    liveScriptVersion.contentChecksum === currentCrmRuntime.crm_script_content_checksum
  );
  if (!scriptMatchesActiveAgentAndDeployment) {
    const err = new Error(`Blocked outbound call: CRM script ${liveScriptVersion.label} does not match its verified published revision for the active Sarvam app/deployment.`);
    err.statusCode = 503;
    err.code = 'CRM_SCRIPT_REVISION_INVALID';
    throw err;
  }
  const crmScriptVersion = liveScriptVersion;
  const defaultAgent = await store.getAgent(crmScriptVersion.agentId || targetScriptVersion?.agentId || undefined);

  const outboundGreetingContext = buildOutboundCallGreetingAndVariables({
    agent: defaultAgent,
    scriptVersion: crmScriptVersion,
    liveScriptVersion,
    lead,
    customer: existingCustomer,
    memory: existingMemory,
    input
  });

  const callPurpose = String(input.callPurpose || input.purpose || '').trim();
  const currentSettings = await store.getSettings().catch(() => ({}));
  const currentVoiceStatus = currentSettings?.sarvamVoiceStatus || {};
  const preDialContext = {
    phone: e164Phone,
    leadId: lead?.leadId || '',
    customerId: existingCustomer?.customerId || '',
    customerName: outboundGreetingContext.verifiedCustomerName || lead?.name || existingCustomer?.name || '',
    verifiedFirstName: outboundGreetingContext.verifiedFirstName || '',
    callPurpose,
    initialBotMessage: outboundGreetingContext.initialBotMessage,
    crmScriptVersionId: crmScriptVersion.versionId,
    crmScriptRevision: Number(crmScriptVersion.revision),
    createdAtMs: Date.now()
  };
  activeOutboundContexts.set(`phone:${e164Phone}`, preDialContext);
  const prunedStoredContexts = pruneOutboundContexts(currentVoiceStatus?.activeOutboundContexts);
  prunedStoredContexts[`phone:${e164Phone}`] = preDialContext;
  await store.updateSettings({
    sarvamVoiceStatus: {
      ...currentVoiceStatus,
      activeOutboundContexts: prunedStoredContexts
    }
  }).catch(() => {});

  const publicWebhookBase = String(config?.publicWebhookBaseUrl || '').replace(/\/+$/, '');
  const expectedWebhookUrl = publicWebhookBase.startsWith('https://')
    ? `${publicWebhookBase}/api/webhooks/samvaad`
    : '';
  const storedWebhookId = String(currentVoiceStatus?.sarvamWebhookId || '').trim();
  const storedWebhookUrl = String(currentVoiceStatus?.sarvamWebhookUrl || '').replace(/\/+$/, '');
  const useRegisteredWebhookId = Boolean(
    expectedWebhookUrl &&
    storedWebhookId &&
    (!storedWebhookUrl || storedWebhookUrl === expectedWebhookUrl)
  );
  const webhookMetadata = {
    source: 'm2w_crm_outbound',
    call_purpose: callPurpose,
    crm_script_version_id: crmScriptVersion.versionId,
    crm_script_revision: Number(crmScriptVersion.revision)
  };
  // Prefer the registered workspace webhook_id so Sarvam attaches its configured X-Samvaad-Secret header
  // and signing secret; inline url+custom_headers can be stripped by Sarvam Instant Outbound (causing HTTP 401).
  const webhookConfig = expectedWebhookUrl
    ? (useRegisteredWebhookId
      ? { webhook_id: storedWebhookId, metadata: webhookMetadata }
      : {
          url: expectedWebhookUrl,
          ...(config.samvaadWebhookSecret ? { custom_headers: { 'X-Samvaad-Secret': config.samvaadWebhookSecret } } : {}),
          metadata: webhookMetadata
        })
    : null;

  let sarvamResp = null;
  try {
    sarvamResp = await createSarvamOutboundCallRequest({
      apiKey: config.samvaadApiKey,
      orgId: config.sarvamOrgId,
      workspaceId: config.sarvamWorkspaceId,
      appId: verification.appId,
      appVersion: targetAppVersion,
      connectionId: verification.connectionId,
      userPhoneNumber: e164Phone,
      agentPhoneNumber: config.sarvamAgentPhoneNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
      webhookConfig
    });
  } catch (dialErr) {
    activeOutboundContexts.delete(`phone:${e164Phone}`);
    await store.createCallEvent({
      callId: '',
      eventType: 'outbound_initiate_failed',
      source: 'sarvam_instant_outbound',
      status: 'failed',
      lastError: dialErr?.message || 'Instant Outbound request failed',
      metadata: {
        userPhoneNumber: e164Phone,
        agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
        deploymentId: verification.deploymentId,
        callPurpose,
        httpStatus: dialErr?.httpStatus || null
      }
    });
    const err = new Error(dialErr?.message || 'Sarvam Instant Outbound request failed.');
    err.statusCode = 502;
    err.httpStatus = dialErr?.httpStatus || 502;
    err.code = 'SARVAM_OUTBOUND_FAILED';
    throw err;
  }

  const attemptId = String(sarvamResp.attempt_id).trim();
  const startedAt = new Date().toISOString();
  const recordedContext = { ...preDialContext, attemptId };
  activeOutboundContexts.set(`attempt:${attemptId}`, recordedContext);
  prunedStoredContexts[`attempt:${attemptId}`] = recordedContext;

  // Link/create Customer & update Lead consent basis if manually confirmed
  const customer = await store.upsertCustomerByPhone(e164Phone, {
    phone: e164Phone,
    name: outboundGreetingContext.verifiedCustomerName || lead?.name || undefined,
    leadId: lead?.leadId || undefined,
    isSample: false
  });
  if (lead && !documentedConsent && input.consentConfirmed) {
    lead = await store.updateLead(lead.leadId, {
      customerId: customer.customerId,
      consentBasis: 'Explicit manual outbound confirmation in M2W CRM'
    });
  }
  await store.updateSettings({
    sarvamVoiceStatus: {
      ...currentVoiceStatus,
      activeOutboundContexts: {
        ...prunedStoredContexts,
        [`phone:${e164Phone}`]: { ...recordedContext, customerId: customer.customerId },
        [`attempt:${attemptId}`]: { ...recordedContext, customerId: customer.customerId }
      }
    }
  }).catch(() => {});

  const outboundRecordingConsent = Boolean(documentedConsent || input.consentConfirmed);

  const { call } = await store.recordOrUpdateCall({
    callId: `out-${randomUUID().slice(0, 10)}`,
    attemptId,
    connectionId: verification.connectionId,
    customerId: customer.customerId,
    leadId: lead?.leadId || '',
    agentId: defaultAgent?.agentId || 'agent-bambora-sales',
    agentName: defaultAgent?.name || 'Bambora Farms Sales Agent',
    direction: 'outbound',
    channel: 'samvaad_outbound',
    status: 'initiated',
    source: 'sarvam_instant_outbound',
    appId: verification.appId,
    appVersion: String(targetAppVersion),
    deploymentId: verification.deploymentId,
    scriptVersionId: crmScriptVersion?.versionId || '',
    callPurpose,
    // The Instant Outbound API does not accept agent variables. These values are
    // recorded as the preflight CRM source; the Sarvam on_start response is
    // recorded as effective only after it returns through the interaction webhook.
    outputAgentVariables: null,
    channelInfo: {
      callPurpose,
      initialBotMessage: outboundGreetingContext.initialBotMessage
    },
    recordingConsent: outboundRecordingConsent,
    userPhoneNumber: e164Phone,
    agentPhoneNumber: resolveActiveCallingNumber(config),
    activeCallingNumber: resolveActiveCallingNumber(config),
    normalizedPhone: e164Phone,
    startedAt,
    aiSummary: `Outbound call initiated via Sarvam Voice Agents (${resolveActiveCallingNumber(config)}). Customer has not answered yet; awaiting webhook or attempt sync.`,
    n8nDispatched: false,
    n8nExecutionStatus: 'awaiting_completion',
    isSample: false
  });

  await store.createCallEvent({
    callId: call.callId,
    attemptId,
    customerId: customer.customerId,
    eventType: 'outbound_initiated',
    source: 'sarvam_instant_outbound',
    status: 'processed',
    metadata: {
      attemptId,
      userPhoneNumber: e164Phone,
      agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
      appId: verification.appId,
      appVersion: targetAppVersion,
      connectionId: verification.connectionId,
      callPurpose,
      scriptVersionId: crmScriptVersion.versionId,
      scriptVersionNumber: Number(crmScriptVersion.versionNumber),
      requestedCrmScriptRevision: Number(crmScriptVersion.revision),
      requestedCrmScriptContentChecksum: crmScriptVersion.contentChecksum,
      crmScriptSyncStatus: 'on_start_hook_verified_pending_effective_revision_readback',
      crmRuntimeAppVersion: targetAppVersion
    }
  });

  return {
    ok: true,
    attemptId,
    callId: call.callId,
    status: 'initiated',
    answered: false,
    agentPhoneNumber: OFFICIAL_SARVAM_PHONE_NUMBER,
    userPhoneNumber: e164Phone,
    appId: verification.appId,
    appVersion: targetAppVersion,
    callPurpose,
    scriptVersionId: crmScriptVersion.versionId,
    scriptVersionNumber: Number(crmScriptVersion.versionNumber),
    scriptRevision: Number(crmScriptVersion.revision),
    scriptContentChecksum: crmScriptVersion.contentChecksum,
    scriptSyncStatus: 'on_start_hook_verified_pending_effective_revision_readback',
    connectionId: verification.connectionId,
    initialBotMessagePreview: outboundGreetingContext.initialBotMessage,
    call
  };
}

function buildN8nEventEnvelope({ call, customer, lead, appointment, extracted = null, payload = {}, transfer = null }) {
  const analysis = extracted?.analysis || {};
  return {
    source: 'sarvam_samvaad',
    idempotency_key: transfer ? `transfer:${transfer.transferId}` : `call:${call.callId}`,
    call_id: call.callId,
    interaction_id: call.interactionId || '',
    attempt_id: call.attemptId || '',
    call_status: call.status || 'completed',
    direction: call.direction || extracted?.direction || 'inbound',
    app_id: payload.app_id || call.appId || '',
    deployment_id: payload.deployment_id || call.deploymentId || '',
    customer_id: customer?.customerId || call.customerId || '',
    lead_id: lead?.leadId || call.leadId || '',
    appointment_id: appointment?.appointmentId || null,
    user_phone_number: payload.user_phone_number || call.userPhoneNumber || '',
    agent_phone_number: payload.agent_phone_number || call.agentPhoneNumber || OFFICIAL_SARVAM_PHONE_NUMBER,
    customer_name: analysis.customer_name || customer?.name || '',
    customer_location: analysis.preferred_location || customer?.city || '',
    budget: analysis.budget || customer?.budget || '',
    preferred_property: analysis.preferred_property || customer?.propertyInterest || '',
    objections: extracted?.objections || call.objections || [],
    interest_level: extracted?.classification || lead?.classification || 'UNKNOWN',
    callback_requested: Boolean(extracted?.callbackRequested || transfer?.callbackRequired),
    preferred_callback_time: analysis.preferred_callback_time || lead?.callbackTime || '',
    site_visit_requested: Boolean(extracted?.siteVisitRequested),
    site_visit_confirmed: false,
    preferred_visit_time: analysis.preferred_visit_time || lead?.preferredVisitTime || '',
    whatsapp_consent: Boolean(extracted?.whatsappConsent ?? lead?.whatsappConsent),
    do_not_call: Boolean(extracted?.doNotCall ?? lead?.doNotCall),
    summary: analysis.summary || call.aiSummary || '',
    next_action: analysis.next_action || '',
    duration_seconds: call.durationSeconds || 0,
    transcript: call.transcriptText || '',
    started_at: call.startedAt,
    ended_at: call.endedAt,
    transfer_requested: Boolean(transfer || call.transferRequested),
    transfer_status: transfer?.transferStatus || call.transferStatus || '',
    transfer_callback_required: Boolean(transfer?.callbackRequired ?? call.callbackRequired),
    human_transfer: transfer
      ? {
          transfer_id: transfer.transferId,
          requested: true,
          status: transfer.transferStatus,
          status_label: TRANSFER_STATUS_LABELS[transfer.transferStatus] || transfer.transferStatus,
          trigger_reason: transfer.transferTriggerReason || '',
          executive_name: transfer.executiveName || '',
          transfer_destination: transfer.transferDestination || '',
          callback_required: Boolean(transfer.callbackRequired),
          callback_status: transfer.callbackStatus,
          provider_end_reason: transfer.providerEndReason || '',
          failure_reason: transfer.failureReason || ''
        }
      : null
  };
}

async function persistTransferOutcome({
  config,
  store,
  call,
  customer,
  lead,
  agent,
  assessment,
  source = 'samvaad_webhook',
  payload = {},
  consentOk = false,
  fetchRecordingIfPermitted = true
}) {
  if (!assessment?.transferRequested) return null;

  let forwardedRecordingPath = '';
  let forwardedRecordingStatus = assessment.forwardedRecordingUrl ? 'available_remote' : 'unavailable';

  const targetFwdRecInteractionId = assessment.parentInteractionId || call.interactionId || assessment.forwardedInteractionId;
  if (
    consentOk &&
    fetchRecordingIfPermitted &&
    targetFwdRecInteractionId &&
    (config.samvaadApiKey || config.sarvamAnalyticsApiKey) &&
    config.sarvamOrgId &&
    config.sarvamWorkspaceId &&
    (call.appId || config.samvaadExpectedAppId)
  ) {
    try {
      const fwdAudio = await fetchSamvaadForwardedRecording({
        apiKey: config.samvaadApiKey || config.sarvamAnalyticsApiKey,
        orgId: config.sarvamOrgId,
        workspaceId: config.sarvamWorkspaceId,
        appId: call.appId || config.samvaadExpectedAppId,
        interactionId: targetFwdRecInteractionId
      });
      if (fwdAudio?.buffer?.byteLength) {
        const dir = path.resolve(config.recordingsDir);
        await fs.mkdir(dir, { recursive: true });
        const filename = `forwarded-${safeRecordingFilename(targetFwdRecInteractionId, call.callId)}`;
        await fs.writeFile(path.join(dir, path.basename(filename)), Buffer.from(fwdAudio.buffer));
        forwardedRecordingPath = path.basename(filename);
        forwardedRecordingStatus = 'stored';
      }
    } catch {
      // Forwarded recording is optional and often 404 when no executive bridge occurred
    }
  }

  const { transfer, created } = await store.upsertTransfer({
    idempotencyKey: assessment.idempotencyKey,
    callId: call.callId,
    interactionId: call.interactionId || assessment.parentInteractionId || undefined,
    forwardedInteractionId: assessment.forwardedInteractionId || undefined,
    attemptId: call.attemptId || payload.attempt_id || undefined,
    forwardedAttemptId: assessment.isForwardedLeg ? (payload.attempt_id || '') : '',
    customerId: customer?.customerId || call.customerId || '',
    customerName: customer?.name || lead?.name || '',
    customerPhone: call.userPhoneNumber || customer?.phone || '',
    leadId: lead?.leadId || call.leadId || '',
    agentId: agent?.agentId || call.agentId || 'agent-bambora-sales',
    agentName: agent?.name || call.agentName || 'Bambora Farms Sales Agent',
    callDirection: call.direction || 'inbound',
    transferRequested: true,
    transferTriggerReason: assessment.transferTriggerReason,
    transferDestination: assessment.transferDestination,
    executiveName: assessment.executiveName,
    transferStatus: assessment.transferStatus,
    providerEndReason: assessment.providerEndReason,
    providerStatus: assessment.providerStatus,
    transferAttemptedAt: assessment.transferAttemptedAt,
    transferConnectedAt: assessment.transferConnectedAt,
    transferEndedAt: assessment.transferEndedAt,
    failureReason: assessment.failureReason,
    callbackRequired: assessment.callbackRequired,
    callbackStatus: assessment.callbackStatus,
    providerReference: assessment.providerReference,
    forwardedRecordingUrl: assessment.forwardedRecordingUrl,
    ...(forwardedRecordingPath ? { forwardedRecordingPath } : {}),
    forwardedRecordingStatus,
    source,
    metadata: assessment.metadata,
    isSample: false
  });

  await store.recordOrUpdateCall({
    callId: call.callId,
    transferId: transfer.transferId,
    transferRequested: true,
    transferTriggerReason: transfer.transferTriggerReason,
    transferDestination: transfer.transferDestination,
    transferStatus: transfer.transferStatus,
    providerEndReason: transfer.providerEndReason,
    forwardedInteractionId: transfer.forwardedInteractionId || '',
    forwardedRecordingAvailable: Boolean(transfer.forwardedRecordingPath || transfer.forwardedRecordingUrl),
    callbackRequired: Boolean(transfer.callbackRequired),
    callbackStatus: transfer.callbackStatus
  });

  if (lead?.leadId && transfer.callbackRequired) {
    const nextClass = ['UNKNOWN', 'COLD'].includes(lead.classification) ? 'NEEDS_HUMAN' : lead.classification;
    await store.updateLead(lead.leadId, {
      followUpStatus: 'pending',
      classification: lead.doNotCall ? 'DO_NOT_CALL' : nextClass
    });
  }

  return { transfer, created };
}

async function maybeDispatchTransferCallbackN8n({
  config,
  store,
  triggerN8n,
  transfer,
  call,
  customer,
  lead,
  payload
}) {
  const targetUrl = config.n8nFollowupWebhookUrl || config.n8nWebhookUrl;
  if (!triggerN8n || !transfer?.callbackRequired || transfer.n8nNotified || !targetUrl) {
    return { status: transfer?.n8nNotified ? 'already_notified' : 'unchanged', ok: true };
  }
  const envelope = buildN8nEventEnvelope({
    call,
    customer,
    lead,
    appointment: null,
    extracted: null,
    payload,
    transfer
  });
  const dispatchRes = await dispatchN8nWebhook({
    config,
    url: targetUrl,
    eventType: 'samvaad.human_transfer_callback_required',
    payload: envelope
  });
  if (dispatchRes.ok) {
    await store.updateTransfer(transfer.transferId, { n8nNotified: true, n8nExecutionStatus: 'succeeded' });
    return { status: 'succeeded', ok: true };
  }
  return { status: 'retry_pending', ok: false, error: dispatchRes.error || dispatchRes.status };
}

/**
 * Full Phase 3 CRM Ingestion Pipeline for live Sarvam Samvaad Inbound & Instant Outbound webhooks
 * and Analytics API backfill.
 * Stores all local/MongoDB records BEFORE dispatching n8n so offline n8n never drops a call.
 */
export async function ingestSamvaadInteraction({
  config,
  store,
  payload,
  source = 'samvaad_webhook',
  triggerN8n = true,
  fetchRecordingIfPermitted = true
}) {
  const interactionId = cleanSarvamSentinel(payload.interaction_id);
  const attemptId = cleanSarvamSentinel(payload.attempt_id);
  const parentInteractionIdEarly = cleanSarvamSentinel(
    payload.parent_interaction_id ||
    payload.channel_info?.parent_interaction_id ||
    payload.forwarded_from_interaction_id ||
    payload.metadata?.parent_interaction_id
  );
  const policy = resolveCallingIsolationPolicy(config);
  if (policy.strictIsolation) {
    const linkedCall =
      (attemptId ? await store.getCallByAttemptId(attemptId).catch(() => null) : null) ||
      (interactionId ? await store.getCallByInteractionId(interactionId).catch(() => null) : null) ||
      (parentInteractionIdEarly ? await store.getCallByInteractionId(parentInteractionIdEarly).catch(() => null) : null);
    const identityCheck = validateSamvaadIdentity(payload, config, { linkedCall });
    if (!identityCheck.ok) {
      const err = new Error(identityCheck.error || `Rejected interaction under calling number isolation (${policy.activeCallingNumber}).`);
      err.statusCode = identityCheck.statusCode || 403;
      err.code = identityCheck.code || 'CALLING_NUMBER_ISOLATION_REJECTED';
      throw err;
    }
  }
  const rawConnectivityStatus = String(payload.connectivity_status || '').trim().toLowerCase();
  const rawCompletionStatus = String(payload.completion_status || '').trim().toLowerCase();
  const rawStatus = String(
    payload.status ||
    (['no_answer', 'busy', 'failed', 'missed', 'dropped'].includes(rawConnectivityStatus) ? rawConnectivityStatus : '') ||
    (rawCompletionStatus === 'failed' ? 'failed' : '') ||
    rawConnectivityStatus ||
    rawCompletionStatus ||
    ''
  ).trim().toLowerCase();
  const resolvedCallPurpose = String(
    cleanSarvamSentinel(payload.call_purpose || payload.metadata?.call_purpose) ||
    ''
  ).trim();
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24);

  // Case 0: Separate forwarded call leg arriving with parent_interaction_id reconciles existing transfer cleanly
  const parentInteractionId = cleanSarvamSentinel(
    payload.parent_interaction_id ||
    payload.channel_info?.parent_interaction_id ||
    payload.forwarded_from_interaction_id ||
    payload.metadata?.parent_interaction_id
  );
  const isForwardedLeg = Boolean(
    payload.is_forwarded_call ||
    payload.channel_info?.is_forwarded_call ||
    parentInteractionId
  );

  if (isForwardedLeg && parentInteractionId) {
    const parentCall = await store.getCallByInteractionId(parentInteractionId);
    if (parentCall) {
      const existingTransfer = await store.getTransferByCallOrInteraction({
        callId: parentCall.callId,
        interactionId: parentInteractionId,
        forwardedInteractionId: interactionId
      });
      const agent = await store.getAgent(parentCall.agentId);
      const customer = parentCall.customerId ? await store.getCustomer(parentCall.customerId) : null;
      const lead = parentCall.leadId ? await store.getLead(parentCall.leadId) : null;
      const assessment = assessCallTransferFromPayload({
        payload: { ...payload, parent_interaction_id: parentInteractionId, is_forwarded_call: true },
        turns: [],
        fullText: '',
        existingCall: parentCall,
        existingTransfer,
        agent
      });
      if (
        existingTransfer &&
        existingTransfer.forwardedInteractionId === (interactionId || existingTransfer.forwardedInteractionId) &&
        existingTransfer.transferStatus === assessment.transferStatus &&
        existingTransfer.transferStatus !== 'status_not_confirmed'
      ) {
        return {
          duplicate: true,
          forwardedLegReconciled: true,
          call: parentCall,
          transfer: existingTransfer,
          customerId: parentCall.customerId || '',
          leadId: parentCall.leadId || '',
          recordingStatus: parentCall.recordingId ? 'linked' : 'unchanged'
        };
      }
      const settings = await store.getSettings();
      const requireConsent = settings.requireExplicitRecordingConsent ?? config.recordingConsentRequired;
      const consentOk = !requireConsent || Boolean(parentCall.recordingConsent);
      const outcome = await persistTransferOutcome({
        config,
        store,
        call: parentCall,
        customer,
        lead,
        agent,
        assessment,
        source,
        payload,
        consentOk,
        fetchRecordingIfPermitted
      });
      const updatedCall = await store.getCall(parentCall.callId);
      const n8nResult = await maybeDispatchTransferCallbackN8n({
        config,
        store,
        triggerN8n,
        transfer: outcome?.transfer,
        call: updatedCall || parentCall,
        customer,
        lead,
        payload
      });
      return {
        duplicate: false,
        forwardedLegReconciled: true,
        call: updatedCall,
        transfer: outcome?.transfer || null,
        customerId: updatedCall?.customerId || '',
        leadId: updatedCall?.leadId || '',
        recordingStatus: updatedCall?.recordingId ? 'linked' : 'unchanged',
        n8n: n8nResult
      };
    }
  }

  const byInteraction = interactionId ? await store.getCallByInteractionId(interactionId) : null;
  const byAttempt = attemptId ? await store.getCallByAttemptId(attemptId) : null;
  const existingCall = byInteraction || byAttempt || null;

  const previewTranscript = normalizeSamvaadTranscript(
    payload.interaction_transcript,
    payload.start_datetime || existingCall?.startedAt
  );
  const existingHasTranscript = Boolean(
    existingCall &&
    ((typeof existingCall.transcriptText === 'string' && existingCall.transcriptText.trim().length > 0) ||
      (Array.isArray(existingCall.transcriptTurns) && existingCall.transcriptTurns.length > 0))
  );
  const incomingHasTranscript = Boolean(previewTranscript.turns.length > 0 || previewTranscript.fullText.length > 0);
  const incomingHasAgentVars = Boolean(
    (payload.final_agent_variables && Object.keys(payload.final_agent_variables).length > 0) ||
    (payload.output_agent_variables && Object.keys(payload.output_agent_variables).length > 0)
  );
  const existingHasAgentVars = Boolean(
    existingCall &&
    ((existingCall.finalAgentVariables && Object.keys(existingCall.finalAgentVariables).length > 0) ||
      (existingCall.outputAgentVariables && Object.keys(existingCall.outputAgentVariables).length > 0))
  );
  const needsTranscriptOrVarEnrichment = Boolean(
    existingCall &&
    ((!existingHasTranscript && incomingHasTranscript) || (!existingHasAgentVars && incomingHasAgentVars))
  );

  const terminalStatuses = new Set(['completed', 'no_answer', 'busy', 'failed', 'missed', 'dropped']);
  const isDuplicateInteraction = Boolean(
    byInteraction &&
    byInteraction.status === 'completed' &&
    !needsTranscriptOrVarEnrichment
  );
  const isDuplicateAttempt = Boolean(
    !interactionId &&
    byAttempt &&
    terminalStatuses.has(byAttempt.status) &&
    (!rawStatus || byAttempt.status === rawStatus) &&
    !needsTranscriptOrVarEnrichment
  );

  if (isDuplicateInteraction || isDuplicateAttempt) {
    // Ensure any legacy unnormalized timestamp on existingCall is normalized in-place
    if (
      existingCall?.callId &&
      existingCall.startedAt &&
      !String(existingCall.startedAt).endsWith('Z')
    ) {
      await store.recordOrUpdateCall({
        callId: existingCall.callId,
        startedAt: normalizeUtcIsoTimestamp(existingCall.startedAt, existingCall.startedAt),
        endedAt: normalizeUtcIsoTimestamp(existingCall.endedAt || existingCall.startedAt, existingCall.endedAt || existingCall.startedAt)
      });
    }

    const forwardedNormalization = normalizeSarvamForwardedCallsPayload(payload);
    const hasTransferSignal = Boolean(
      forwardedNormalization.forwardedCall ||
      forwardedNormalization.forwardedCalls.length > 0 ||
      forwardedNormalization.transferStatus ||
      payload.transfer_connected !== undefined ||
      /transfer/i.test(String(payload.end_reason || payload.ended_by || payload.channel_info?.end_reason || ''))
    );
    const existingTransfer = existingCall
      ? await store.getTransferByCallOrInteraction({ callId: existingCall.callId, interactionId })
      : null;

    if (
      isDuplicateInteraction &&
      hasTransferSignal &&
      (!existingTransfer ||
        ['status_not_confirmed', 'requested'].includes(existingTransfer.transferStatus) ||
        ['status_not_confirmed', 'requested', ''].includes(existingCall?.transferStatus || ''))
    ) {
      const normalizedTransferPayload = {
        ...payload,
        ...(forwardedNormalization.forwardedCall ? { forwarded_call: forwardedNormalization.forwardedCall } : {}),
        ...(forwardedNormalization.forwardedCalls.length ? { forwarded_calls: forwardedNormalization.forwardedCalls } : {}),
        ...(forwardedNormalization.transferStatus ? { transfer_status: forwardedNormalization.transferStatus } : {})
      };
      const agent = await store.getAgent(existingCall.agentId);
      const customer = existingCall.customerId ? await store.getCustomer(existingCall.customerId) : null;
      const lead = existingCall.leadId ? await store.getLead(existingCall.leadId) : null;
      const assessment = assessCallTransferFromPayload({
        payload: normalizedTransferPayload,
        turns: existingCall.transcriptTurns || [],
        fullText: existingCall.transcriptText || '',
        existingCall,
        existingTransfer,
        agent
      });
      const settings = await store.getSettings();
      const requireConsent = settings.requireExplicitRecordingConsent ?? config.recordingConsentRequired;
      const consentOk = !requireConsent || Boolean(existingCall.recordingConsent);
      const outcome = await persistTransferOutcome({
        config,
        store,
        call: existingCall,
        customer,
        lead,
        agent,
        assessment,
        source,
        payload: normalizedTransferPayload,
        consentOk,
        fetchRecordingIfPermitted
      });
      const updatedCall = await store.getCall(existingCall.callId);
      const n8nResult = await maybeDispatchTransferCallbackN8n({
        config,
        store,
        triggerN8n,
        transfer: outcome?.transfer,
        call: updatedCall || existingCall,
        customer,
        lead,
        payload
      });
      return {
        duplicate: false,
        transferUpdated: true,
        call: updatedCall,
        transfer: outcome?.transfer || null,
        customerId: existingCall.customerId || '',
        leadId: existingCall.leadId || '',
        recordingStatus: existingCall.recordingId ? 'linked' : 'unchanged',
        n8n: n8nResult
      };
    }

    await store.createCallEvent({
      callId: existingCall.callId,
      interactionId,
      attemptId,
      customerId: existingCall.customerId || '',
      eventType: 'samvaad_webhook_duplicate',
      source,
      payloadHash,
      status: 'duplicate_ignored'
    });
    return {
      duplicate: true,
      call: existingCall,
      customerId: existingCall.customerId || '',
      leadId: existingCall.leadId || '',
      recordingStatus: existingCall.recordingId ? 'linked' : 'unchanged'
    };
  }

  const resolvedUserPhone = String(
    payload.user_phone_number ||
    payload.channel_info?.user_phone_number ||
    payload.channel_info?.to_number ||
    existingCall?.userPhoneNumber ||
    payload.channel_info?.user_contact_masked ||
    ''
  ).trim();
  if (!resolvedUserPhone) {
    const err = new Error('user_phone_number is required (missing from webhook payload and no matching outbound attempt found).');
    err.statusCode = 400;
    throw err;
  }

  const resolvedAgentPhone = String(
    payload.agent_phone_number ||
    payload.channel_info?.agent_phone_number ||
    existingCall?.agentPhoneNumber ||
    OFFICIAL_SARVAM_PHONE_NUMBER
  ).trim();
  const resolvedAppId = payload.app_id || existingCall?.appId || config.samvaadExpectedAppId || '';
  const resolvedDeploymentId = payload.deployment_id || existingCall?.deploymentId || config.samvaadExpectedDeploymentId || '';
  const resolvedDirection = payload.direction ||
    (attemptId || existingCall?.direction === 'outbound' ? 'outbound' : 'inbound');
  const normalizedPhone = normalizePhoneNumber(resolvedUserPhone);

  const callPurpose = resolvedCallPurpose || existingCall?.callPurpose || existingCall?.channelInfo?.callPurpose || '';

  const startedAt = normalizeUtcIsoTimestamp(payload.start_datetime || payload.executed_at || existingCall?.startedAt, new Date().toISOString());
  const endedAt = normalizeUtcIsoTimestamp(payload.end_datetime || existingCall?.endedAt || startedAt, new Date().toISOString());
  const { turns, rawTurns, fullText } = normalizeSamvaadTranscript(payload.interaction_transcript, startedAt);
  const callId = existingCall?.callId || (resolvedDirection === 'outbound' ? `out-${randomUUID().slice(0, 10)}` : `samvaad-${randomUUID().slice(0, 10)}`);
  const durationSeconds = Math.max(0, Number(payload.duration) || Number(existingCall?.durationSeconds) || 0);
  const webhookReceivedAt = new Date().toISOString();

  // Case A: Unanswered / Busy / Failed outbound attempt (never falsely claim customer answered or create fake transcript)
  const unansweredStatuses = new Set(['no_answer', 'busy', 'failed', 'missed', 'dropped']);
  if (unansweredStatuses.has(rawStatus) && (!fullText || durationSeconds === 0)) {
    activeOutboundContexts.delete(`phone:${normalizedPhone}`);
    if (attemptId) activeOutboundContexts.delete(`attempt:${attemptId}`);
    const customer = await store.upsertCustomerByPhone(resolvedUserPhone, {
      phone: resolvedUserPhone,
      lastCallAt: existingCall?.startedAt || startedAt,
      isSample: false
    });
    let lead = existingCall?.leadId ? await store.getLead(existingCall.leadId) : null;
    if (!lead && customer.leadId) lead = await store.getLead(customer.leadId);
    if (!lead) lead = await store.findLeadByPhone(resolvedUserPhone);
    if (lead) {
      lead = await store.updateLead(lead.leadId, {
        customerId: customer.customerId,
        normalizedPhone,
        callDirection: resolvedDirection,
        followUpStatus: 'pending'
      });
    }

    const rawFailureReason = cleanSarvamSentinel(payload.failure_reason);
    const failureReason = String(rawFailureReason || existingCall?.failureReason || `Outbound attempt ended with status "${rawStatus}".`).trim();
    const { call } = await store.recordOrUpdateCall({
      callId,
      attemptId: attemptId || existingCall?.attemptId || undefined,
      interactionId: interactionId || existingCall?.interactionId || undefined,
      connectionId: existingCall?.connectionId || config.sarvamConnectionId || '',
      customerId: customer.customerId,
      leadId: lead?.leadId || '',
      agentId: existingCall?.agentId || 'agent-bambora-sales',
      agentName: existingCall?.agentName || 'Bambora Farms Sales Agent',
      direction: resolvedDirection,
      channel: resolvedDirection === 'outbound' ? 'samvaad_outbound' : 'samvaad_inbound',
      status: rawStatus,
      source,
      appId: resolvedAppId,
      appVersion: payload.app_version !== undefined && payload.app_version !== null
        ? String(payload.app_version)
        : (existingCall?.appVersion || ''),
      deploymentId: resolvedDeploymentId,
      callPurpose,
      userPhoneNumber: resolvedUserPhone,
      agentPhoneNumber: resolvedAgentPhone,
      normalizedPhone,
      startedAt,
      endedAt,
      webhookReceivedAt,
      durationSeconds,
      failureReason,
      channelInfo: payload.channel_info || existingCall?.channelInfo || null,
      aiSummary: failureReason,
      n8nDispatched: false,
      n8nExecutionStatus: 'skipped_unanswered',
      isSample: false
    });

    await store.createCallEvent({
      callId: call.callId,
      attemptId: call.attemptId || '',
      interactionId: call.interactionId || '',
      customerId: customer.customerId,
      eventType: 'outbound_attempt_update',
      source,
      payloadHash,
      status: 'processed',
      metadata: {
        outcome: rawStatus,
        failureReason,
        userPhoneNumber: resolvedUserPhone,
        agentPhoneNumber: resolvedAgentPhone
      }
    });

    const summaryRes = await generateAndPersistCallSummary({
      config,
      store,
      call,
      customer,
      lead,
      transcriptText: '',
      turns: [],
      precomputedAnalysis: null,
      source
    });

    return {
      duplicate: false,
      call: await store.getCall(call.callId),
      callSummary: summaryRes.summary || null,
      customer,
      lead,
      recordingStatus: 'unavailable',
      n8n: { status: 'skipped_unanswered', ok: true }
    };
  }

  // Case B: Mid-call connected or in-progress attempt ping before transcript/end arrives
  const inProgressStatuses = new Set(['connected', 'initiated', 'queued', 'ringing', 'in_progress', 'calling', 'pending']);
  if (inProgressStatuses.has(rawStatus) && !turns.length && durationSeconds === 0 && !interactionId) {
    const mappedInProgressStatus = rawStatus === 'connected' ? 'connected' : (rawStatus === 'queued' ? 'queued' : 'initiated');
    const customer = await store.upsertCustomerByPhone(resolvedUserPhone, {
      phone: resolvedUserPhone,
      lastCallAt: startedAt,
      lastInteractionId: interactionId || undefined,
      isSample: false
    });
    const { call } = await store.recordOrUpdateCall({
      callId,
      attemptId: attemptId || existingCall?.attemptId || undefined,
      interactionId: interactionId || existingCall?.interactionId || undefined,
      connectionId: existingCall?.connectionId || config.sarvamConnectionId || '',
      customerId: customer.customerId,
      leadId: existingCall?.leadId || customer.leadId || '',
      agentId: existingCall?.agentId || 'agent-bambora-sales',
      agentName: existingCall?.agentName || 'Bambora Farms Sales Agent',
      direction: resolvedDirection,
      channel: resolvedDirection === 'outbound' ? 'samvaad_outbound' : 'samvaad_inbound',
      status: mappedInProgressStatus,
      source,
      appId: resolvedAppId,
      appVersion: payload.app_version !== undefined && payload.app_version !== null
        ? String(payload.app_version)
        : (existingCall?.appVersion || ''),
      deploymentId: resolvedDeploymentId,
      userPhoneNumber: resolvedUserPhone,
      agentPhoneNumber: resolvedAgentPhone,
      normalizedPhone,
      startedAt,
      webhookReceivedAt,
      channelInfo: payload.channel_info || existingCall?.channelInfo || null,
      aiSummary: mappedInProgressStatus === 'connected'
        ? `Outbound call connected via ${resolvedAgentPhone}. Conversation in progress.`
        : `Outbound call ${mappedInProgressStatus} via ${resolvedAgentPhone}. Awaiting answer or completion.`,
      isSample: false
    });
    await store.createCallEvent({
      callId: call.callId,
      attemptId: call.attemptId || '',
      interactionId: call.interactionId || '',
      customerId: customer.customerId,
      eventType: mappedInProgressStatus === 'connected' ? 'outbound_connected' : 'outbound_attempt_update',
      source,
      payloadHash,
      status: 'processed'
    });
    return {
      duplicate: false,
      call,
      customer,
      leadId: call.leadId || '',
      recordingStatus: 'unavailable',
      n8n: { status: 'awaiting_completion', ok: true }
    };
  }

  const forwardedForNewCall = normalizeSarvamForwardedCallsPayload(payload);
  const normalizedPayload = {
    ...payload,
    ...(forwardedForNewCall.forwardedCall ? { forwarded_call: forwardedForNewCall.forwardedCall } : {}),
    ...(forwardedForNewCall.forwardedCalls.length ? { forwarded_calls: forwardedForNewCall.forwardedCalls } : {}),
    ...(forwardedForNewCall.transferStatus ? { transfer_status: forwardedForNewCall.transferStatus } : {}),
    app_id: resolvedAppId,
    deployment_id: resolvedDeploymentId,
    user_phone_number: resolvedUserPhone,
    agent_phone_number: resolvedAgentPhone,
    direction: resolvedDirection
  };

  const extracted = await extractSamvaadInsights({ config, payload: normalizedPayload, fullText, callId });

  // 1. Find or create Customer by normalized phone
  const customer = await store.upsertCustomerByPhone(resolvedUserPhone, {
    phone: resolvedUserPhone,
    name: extracted.analysis.customer_name || undefined,
    city: extracted.analysis.customer_location || undefined,
    preferredLocation: extracted.analysis.preferred_location || undefined,
    budget: extracted.analysis.budget || undefined,
    propertyInterest: extracted.analysis.preferred_property || undefined,
    objections: extracted.objections,
    classification: extracted.classification === 'UNKNOWN' ? 'WARM' : extracted.classification,
    whatsappConsent: extracted.whatsappConsent,
    doNotCall: extracted.doNotCall,
    incrementCalls: existingCall?.status !== 'completed',
    lastCallAt: startedAt,
    lastInteractionId: interactionId || existingCall?.interactionId || '',
    isSample: false
  });

  // 2. Find or create/update Lead linked to Customer
  let lead = existingCall?.leadId ? await store.getLead(existingCall.leadId) : null;
  if (!lead) lead = customer.leadId ? await store.getLead(customer.leadId) : null;
  if (!lead) lead = await store.findLeadByPhone(resolvedUserPhone);

  const leadClassification = extracted.classification === 'UNKNOWN' ? (lead?.classification || 'WARM') : extracted.classification;
  if (lead) {
    lead = await store.updateLead(lead.leadId, {
      customerId: customer.customerId,
      normalizedPhone,
      name: extracted.analysis.customer_name || lead.name,
      city: extracted.analysis.customer_location || lead.city,
      preferredLocation: extracted.analysis.preferred_location || lead.preferredLocation,
      propertyInterest: extracted.analysis.preferred_property || lead.propertyInterest,
      budget: extracted.analysis.budget || lead.budget,
      requirementSummary: extracted.analysis.summary || lead.requirementSummary,
      objections: [...new Set([...(lead.objections || []), ...extracted.objections])],
      classification: lead.doNotCall ? 'DO_NOT_CALL' : leadClassification,
      callDirection: extracted.direction,
      lastCallDurationSeconds: durationSeconds,
      lastCallTranscript: fullText || lead.lastCallTranscript,
      lastInteractionId: interactionId || lead.lastInteractionId,
      followUpStatus: extracted.callbackRequested || extracted.siteVisitRequested || extracted.analysis.human_followup_required ? 'pending' : lead.followUpStatus,
      callbackTime: extracted.analysis.preferred_callback_time || lead.callbackTime,
      siteVisitRequested: Boolean(lead.siteVisitRequested || extracted.siteVisitRequested),
      siteVisitConfirmed: false,
      preferredVisitTime: extracted.analysis.preferred_visit_time || lead.preferredVisitTime,
      whatsappConsent: extracted.doNotCall ? false : Boolean(lead.whatsappConsent || extracted.whatsappConsent),
      doNotCall: lead.doNotCall || extracted.doNotCall
    });
  } else {
    lead = await store.createLead({
      customerId: customer.customerId,
      normalizedPhone,
      name: extracted.analysis.customer_name || customer.name,
      phone: resolvedUserPhone,
      city: extracted.analysis.customer_location || '',
      preferredLocation: extracted.analysis.preferred_location || '',
      propertyInterest: extracted.analysis.preferred_property || 'Bambora Farms',
      project: 'Bambora Farms',
      budget: extracted.analysis.budget || '',
      propertyType: extracted.analysis.preferred_property || '',
      requirementSummary: extracted.analysis.summary,
      objections: extracted.objections,
      leadSource: source,
      classification: leadClassification,
      callDirection: extracted.direction,
      lastCallDurationSeconds: durationSeconds,
      lastCallTranscript: fullText,
      lastInteractionId: interactionId || '',
      followUpStatus: extracted.callbackRequested || extracted.siteVisitRequested || extracted.analysis.human_followup_required ? 'pending' : 'none',
      callbackTime: extracted.analysis.preferred_callback_time || '',
      siteVisitRequested: extracted.siteVisitRequested,
      siteVisitConfirmed: false,
      preferredVisitTime: extracted.analysis.preferred_visit_time || '',
      whatsappConsent: extracted.whatsappConsent,
      doNotCall: extracted.doNotCall,
      consentBasis: extracted.doNotCall ? 'Customer opted out' : 'Samvaad call interaction',
      isSample: false
    });
  }

  if (lead?.leadId && customer.leadId !== lead.leadId) {
    await store.upsertCustomerByPhone(resolvedUserPhone, { leadId: lead.leadId });
  }

  // 3. Persist CallRecord cleanly BEFORE external webhooks
  activeOutboundContexts.delete(`phone:${normalizedPhone}`);
  if (attemptId) activeOutboundContexts.delete(`attempt:${attemptId}`);
  const defaultAgent = await store.getAgent();
  const effectiveCrmScriptRevision = resolveEffectiveCrmScriptRevision(payload);
  const channel = extracted.direction === 'outbound' ? 'samvaad_outbound' : 'samvaad_inbound';
  const effectiveRecordingConsent = extracted.doNotCall
    ? false
    : Boolean(
        extracted.recordingConsent ||
        (existingCall?.source === 'sarvam_instant_outbound' && existingCall?.recordingConsent && payload.recording_consent === undefined)
      );
  const rawAvgResponseSec = Number(payload.channel_info?.avg_agent_response_time_s ?? payload.average_agent_response_time_in_seconds);
  const avgResponseLatencyMs = Number.isFinite(rawAvgResponseSec) && rawAvgResponseSec > 0
    ? Math.round(rawAvgResponseSec * 1000)
    : (existingCall?.avgResponseLatencyMs || 0);
  const finalCallStatus = rawCompletionStatus === 'failed' || rawStatus === 'failed' ? 'failed' : 'completed';
  const finalFailureReason = finalCallStatus === 'failed'
    ? String(cleanSarvamSentinel(payload.failure_reason) || existingCall?.failureReason || 'Call ended with failure status.').trim()
    : '';
  const { call } = await store.recordOrUpdateCall({
    callId,
    interactionId: interactionId || undefined,
    attemptId: attemptId || existingCall?.attemptId || undefined,
    connectionId: existingCall?.connectionId || config.sarvamConnectionId || '',
    customerId: customer.customerId,
    leadId: lead.leadId,
    agentId: defaultAgent?.agentId || 'agent-bambora-sales',
    agentName: defaultAgent?.name || 'Bambora Farms Sales Agent',
    direction: extracted.direction,
    channel,
    status: finalCallStatus,
    source,
    appId: resolvedAppId,
    appVersion: payload.app_version !== undefined && payload.app_version !== null
      ? String(payload.app_version)
      : (existingCall?.appVersion || ''),
    deploymentId: resolvedDeploymentId,
    callPurpose,
    userPhoneNumber: resolvedUserPhone,
    agentPhoneNumber: resolvedAgentPhone,
    normalizedPhone,
    startedAt,
    endedAt,
    webhookReceivedAt,
    durationSeconds,
    transcriptTurns: turns,
    transcriptText: fullText,
    aiSummary: extracted.analysis.summary,
    objections: extracted.objections,
    analysis: extracted.analysis,
    finalAgentVariables: payload.final_agent_variables || null,
    outputAgentVariables: payload.output_agent_variables || null,
    channelInfo: payload.channel_info || existingCall?.channelInfo || null,
    interestClassification: extracted.classification,
    recordingReference: existingCall?.recordingReference || payload.recording_url || '',
    recordingConsent: effectiveRecordingConsent,
    avgResponseLatencyMs,
    failureReason: finalFailureReason,
    n8nDispatched: false,
    n8nExecutionStatus: triggerN8n ? 'pending_dispatch' : 'skipped',
    isSample: false
  });

  // 4. Persist structured Transcript record
  const transcriptDoc = await store.upsertTranscript({
    callId: call.callId,
    interactionId: interactionId || undefined,
    customerId: customer.customerId,
    source,
    language: defaultAgent?.primaryLanguage || 'hi-IN',
    turns: rawTurns,
    fullText,
    rawPayload: payload.interaction_transcript || null,
    isSample: false
  });

  // 5. Log unconfirmed Site Visit appointment request if requested
  let appointment = null;
  if (extracted.siteVisitRequested && !extracted.doNotCall) {
    const existingAppointments = await store.listAppointments();
    appointment = existingAppointments.find(
      (a) => (interactionId && a.sourceInteractionId === interactionId) || a.sourceCallId === call.callId
    ) || null;
    if (!appointment) {
      appointment = await store.createAppointment({
        customerId: customer.customerId,
        leadId: lead.leadId,
        leadName: lead.name,
        leadPhone: resolvedUserPhone,
        project: 'Bambora Farms',
        requestedTime: extracted.analysis.preferred_visit_time || 'Time to be confirmed by sales coordinator',
        confirmedTime: '',
        status: 'pending_verification',
        siteVisitConfirmed: false,
        sourceCallId: call.callId,
        sourceInteractionId: interactionId || '',
        notes: 'Logged from Sarvam Samvaad call. Pending human review & confirmation.',
        isSample: false
      });
    }
  }

  // 6. Enforce Recording Consent & optionally fetch Recording binary from Analytics API
  const settings = await store.getSettings();
  const requireConsent = settings.requireExplicitRecordingConsent ?? config.recordingConsentRequired;
  const consentOk = !requireConsent || effectiveRecordingConsent;
  let recordingDoc = null;

  if (!consentOk) {
    recordingDoc = await store.upsertRecording({
      callId: call.callId,
      interactionId: interactionId || undefined,
      customerId: customer.customerId,
      source: 'samvaad_webhook',
      mimeType: 'audio/wav',
      durationSeconds: call.durationSeconds,
      consentGranted: false,
      consentBasis: 'Blocked by recording consent requirement (explicit caller consent not recorded)',
      status: 'blocked_no_consent',
      fetchedAt: new Date().toISOString(),
      isSample: false
    });
  } else if (
    interactionId &&
    fetchRecordingIfPermitted &&
    (config.samvaadApiKey || config.sarvamAnalyticsApiKey) &&
    config.sarvamOrgId &&
    config.sarvamWorkspaceId &&
    resolvedAppId
  ) {
    try {
      const recRes = await fetchSamvaadRecording({
        apiKey: config.samvaadApiKey || config.sarvamAnalyticsApiKey,
        orgId: config.sarvamOrgId,
        workspaceId: config.sarvamWorkspaceId,
        appId: resolvedAppId,
        interactionId
      });
      recordingDoc = await storeRecordingAudio({
        config,
        store,
        callId: call.callId,
        interactionId,
        customerId: customer.customerId,
        consentGranted: effectiveRecordingConsent,
        audioBuffer: recRes?.buffer || null,
        mimeType: recRes?.mimeType || 'audio/wav',
        durationSeconds: call.durationSeconds,
        source: 'sarvam_analytics'
      });
    } catch (err) {
      recordingDoc = await store.upsertRecording({
        callId: call.callId,
        interactionId,
        customerId: customer.customerId,
        source: 'sarvam_analytics',
        mimeType: 'audio/wav',
        durationSeconds: call.durationSeconds,
        consentGranted: effectiveRecordingConsent,
        status: 'error',
        lastError: err?.message || 'Analytics recording fetch error',
        fetchedAt: new Date().toISOString(),
        isSample: false
      });
    }
  } else {
    recordingDoc = await store.upsertRecording({
      callId: call.callId,
      interactionId: interactionId || undefined,
      customerId: customer.customerId,
      source: 'samvaad_webhook',
      mimeType: 'audio/wav',
      durationSeconds: call.durationSeconds,
      consentGranted: effectiveRecordingConsent,
      consentBasis: effectiveRecordingConsent ? 'Consent granted; Analytics API sync pending' : 'Consent optional policy',
      status: 'unavailable',
      fetchedAt: new Date().toISOString(),
      isSample: false
    });
  }

  await store.recordOrUpdateCall({
    callId: call.callId,
    transcriptId: transcriptDoc.transcriptId,
    recordingId: recordingDoc?.recordingId || '',
    recordingReference: recordingDoc?.status === 'stored'
      ? `/api/recordings/${recordingDoc.recordingId}/audio`
      : (cleanSarvamSentinel(payload.recording_url) || existingCall?.recordingReference || '')
  });

  // 6b. Evaluate & persist honest Human Call Transfer outcome (NEVER fabricate executive connection)
  const transferAssessment = assessCallTransferFromPayload({
    payload: normalizedPayload,
    turns,
    fullText,
    existingCall,
    agent: defaultAgent,
    extracted
  });
  let transferDoc = null;
  if (transferAssessment.transferRequested) {
    const transferOutcome = await persistTransferOutcome({
      config,
      store,
      call,
      customer,
      lead,
      agent: defaultAgent,
      assessment: transferAssessment,
      source,
      payload: normalizedPayload,
      consentOk,
      fetchRecordingIfPermitted
    });
    transferDoc = transferOutcome?.transfer || null;
  }

  // 7. Update Persistent Customer Memory (NEVER modifies Agent prompts or verified KB)
  const memory = await store.upsertMemoryByCustomerId(customer.customerId, {
    normalizedPhone,
    customerName: customer.name,
    previousSummary: extracted.analysis.summary,
    budget: extracted.analysis.budget || customer.budget,
    propertyPreference: extracted.analysis.preferred_property || customer.propertyInterest,
    preferredLocation: extracted.analysis.preferred_location || customer.preferredLocation || '',
    objections: extracted.objections,
    previousRequests: extracted.requests,
    appendHistory: {
      date: endedAt,
      callId: call.callId,
      interactionId: interactionId || attemptId,
      summary: extracted.analysis.summary,
      nextAction: extracted.analysis.next_action,
      classification: extracted.classification,
      source
    },
    incrementCount: true,
    lastInteractionId: interactionId || attemptId,
    lastInteractionAt: endedAt,
    doNotCall: customer.doNotCall || extracted.doNotCall
  });

  // 7b. Persist structured CallSummary record & run safe CRM follow-up sync
  const summaryRes = await generateAndPersistCallSummary({
    config,
    store,
    call,
    customer,
    lead,
    transcriptText: fullText,
    turns,
    precomputedAnalysis: fullText ? extracted.analysis : null,
    mode: 'direct',
    source: extracted.analysis?.status || source,
    expectAsyncTranscript: Boolean(interactionId && durationSeconds > 5 && !fullText)
  });

  // 8. Record core CRM sync event
  if (effectiveCrmScriptRevision.verified && settings?.sarvamVoiceStatus?.crmScriptRuntime) {
    const runtime = settings.sarvamVoiceStatus.crmScriptRuntime;
    const expectedRuntimeRev = Number(runtime.crmScriptRevision ?? runtime.revision);
    const revisionMatches = !expectedRuntimeRev ||
      expectedRuntimeRev === Number(effectiveCrmScriptRevision.revision);
    if (revisionMatches) {
      await store.updateSettings({
        sarvamVoiceStatus: {
          ...settings.sarvamVoiceStatus,
          crmScriptRuntime: {
            ...runtime,
            behaviorVerified: true,
            lastRuntimeCallId: call.callId,
            lastRuntimeInteractionId: interactionId || '',
            lastRuntimeVerifiedAt: endedAt,
            effectiveRevision: effectiveCrmScriptRevision.revision
          }
        }
      }).catch(() => {});

      // Also mark the matching live AgentScriptVersion as behavior-verified so the AI Assistant header
      // reflects the confirmed readback instead of staying permanently "unverified or mismatched".
      if (effectiveCrmScriptRevision.versionId && typeof store.getScriptVersion === 'function' && typeof store.updateScriptVersion === 'function') {
        const liveVer = await store.getScriptVersion(effectiveCrmScriptRevision.versionId).catch(() => null);
        if (
          liveVer &&
          liveVer.lifecycleStatus === 'live' &&
          liveVer.lastPublishResult?.crmRuntimeConfigured === true &&
          liveVer.lastPublishResult?.crmRuntimeBehaviorVerified !== true
        ) {
          await store.updateScriptVersion(liveVer.versionId, {
            lastPublishResult: {
              ...liveVer.lastPublishResult,
              status: 'live_verified',
              verified: true,
              crmRuntimeConfigured: true,
              crmRuntimeBehaviorVerified: true,
              lastRuntimeCallId: call.callId,
              lastRuntimeInteractionId: interactionId || '',
              lastRuntimeVerifiedAt: endedAt,
              message: `Verified live on Sarvam v${liveVer.lastPublishResult?.observedVersion ?? liveVer.sarvamAppVersion ?? '?'}; CRM on_start revision ${effectiveCrmScriptRevision.revision} confirmed by live call readback.`
            }
          }).catch(() => {});
        }
      }
    }
  }

  await store.createCallEvent({
    callId: call.callId,
    interactionId,
    attemptId: call.attemptId || '',
    customerId: customer.customerId,
    eventType: 'crm_synced',
    source,
    payloadHash,
    status: 'processed',
    metadata: {
      leadId: lead.leadId,
      transcriptId: transcriptDoc.transcriptId,
      recordingStatus: recordingDoc?.status || 'unavailable',
      memoryId: memory.memoryId,
      effectiveCrmScript: effectiveCrmScriptRevision
    }
  });

  // 9. Dispatch authenticated event to n8n safely without losing local call record
  let n8nResult = { status: 'skipped', ok: true, error: '' };
  if (triggerN8n) {
    const targetUrl = (extracted.siteVisitRequested && config.n8nSiteVisitWebhookUrl) ||
      config.n8nFollowupWebhookUrl ||
      config.n8nWebhookUrl;
    const updatedCallForN8n = await store.getCall(call.callId);
    const envelope = buildN8nEventEnvelope({
      call: updatedCallForN8n || call,
      customer,
      lead,
      appointment,
      extracted,
      payload: normalizedPayload,
      transfer: transferDoc
    });

    if (!targetUrl) {
      await store.recordOrUpdateCall({ callId: call.callId, n8nDispatched: false, n8nExecutionStatus: 'not_configured' });
      await store.createCallEvent({
        callId: call.callId,
        interactionId,
        attemptId: call.attemptId || '',
        customerId: customer.customerId,
        eventType: 'n8n_dispatch',
        source: 'n8n',
        status: 'skipped',
        lastError: 'N8N follow-up webhook URL not configured.',
        metadata: { envelope }
      });
      n8nResult = { status: 'not_configured', ok: false, error: 'N8N follow-up webhook URL not configured.' };
    } else if (transferDoc?.n8nNotified) {
      n8nResult = { status: 'already_notified', ok: true };
    } else {
      const dispatchRes = await dispatchN8nWebhook({
        config,
        url: targetUrl,
        eventType: resolvedDirection === 'outbound' ? 'samvaad.outbound_completed' : 'samvaad.call_completed',
        payload: envelope
      });
      if (dispatchRes.ok) {
        await store.recordOrUpdateCall({ callId: call.callId, n8nDispatched: true, n8nExecutionStatus: 'succeeded' });
        if (transferDoc?.transferId) {
          transferDoc = await store.updateTransfer(transferDoc.transferId, {
            n8nNotified: true,
            n8nExecutionStatus: 'succeeded'
          });
        }
        await store.createCallEvent({
          callId: call.callId,
          interactionId,
          attemptId: call.attemptId || '',
          customerId: customer.customerId,
          eventType: 'n8n_dispatch',
          source: 'n8n',
          status: 'processed',
          metadata: { targetUrl, httpStatus: dispatchRes.httpStatus, transferId: transferDoc?.transferId || '' }
        });
        n8nResult = { status: 'succeeded', ok: true };
      } else {
        await store.recordOrUpdateCall({ callId: call.callId, n8nDispatched: false, n8nExecutionStatus: 'retry_pending' });
        await store.createCallEvent({
          callId: call.callId,
          interactionId,
          attemptId: call.attemptId || '',
          customerId: customer.customerId,
          eventType: 'n8n_dispatch',
          source: 'n8n',
          status: 'retry_pending',
          retryCount: 0,
          nextRetryAt: new Date(Date.now() + 60_000).toISOString(),
          lastError: dispatchRes.error || dispatchRes.status,
          metadata: {
            targetUrl,
            eventType: resolvedDirection === 'outbound' ? 'samvaad.outbound_completed' : 'samvaad.call_completed',
            envelope
          }
        });
        n8nResult = { status: 'retry_pending', ok: false, error: dispatchRes.error || dispatchRes.status };
      }
    }
  }

  const finalCall = await store.getCall(call.callId);

  // 10. Generate a human-reviewable Call Learning / Prompt Proposal safely (NEVER auto-publishes)
  if (finalCall && !finalCall.isSample) {
    try {
      await generateCallImprovementProposal({ config, store, call: finalCall, force: false });
    } catch {
      // Never block or lose a live call sync if optional QA proposal generation fails
    }
  }

  return {
    duplicate: false,
    call: finalCall,
    callSummary: summaryRes?.summary || null,
    transfer: transferDoc,
    customer: summaryRes?.customer || customer,
    lead: summaryRes?.lead || lead,
    transcript: transcriptDoc,
    recording: recordingDoc,
    appointment: summaryRes?.appointment || appointment,
    memory,
    n8n: n8nResult
  };
}

export async function retryPendingN8nEvents({ config, store }) {
  const pending = await store.listRetryPendingEvents();
  const results = [];

  for (const evt of pending) {
    if (evt.eventType !== 'n8n_dispatch') continue;
    const envelope = evt.metadata?.envelope;
    const storedUrl = String(evt.metadata?.targetUrl || '').trim();
    const configuredUrl = String(config.n8nFollowupWebhookUrl || config.n8nWebhookUrl || '').trim();
    const isStaleLocalUrl = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(storedUrl) && Boolean(configuredUrl) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(configuredUrl);
    const targetUrl = isStaleLocalUrl ? configuredUrl : (storedUrl || configuredUrl);

    if (!envelope || !targetUrl) {
      await store.updateCallEvent(evt.eventId, { status: 'skipped', lastError: 'Missing webhook URL or stored envelope for retry.' });
      results.push({ eventId: evt.eventId, status: 'skipped' });
      continue;
    }

    const res = await dispatchN8nWebhook({
      config,
      url: targetUrl,
      eventType: evt.metadata?.eventType || 'samvaad.call_completed',
      payload: envelope
    });

    if (res.ok) {
      await store.updateCallEvent(evt.eventId, {
        status: 'processed',
        retryCount: (evt.retryCount || 0) + 1,
        lastError: ''
      });
      if (evt.callId) {
        await store.recordOrUpdateCall({ callId: evt.callId, n8nDispatched: true, n8nExecutionStatus: 'succeeded_on_retry' });
      }
      results.push({ eventId: evt.eventId, status: 'processed' });
    } else if (res.executionState === 'workflow_not_active' || res.status === 'not_configured') {
      // External n8n workflow is not active/registered in n8n Cloud; CRM record is already persisted directly
      await store.updateCallEvent(evt.eventId, {
        status: 'skipped',
        retryCount: (evt.retryCount || 0) + 1,
        lastError: res.error || 'n8n workflow not active in n8n Cloud; CRM record saved directly by backend.'
      });
      if (evt.callId) {
        await store.recordOrUpdateCall({
          callId: evt.callId,
          n8nDispatched: false,
          n8nExecutionStatus: 'direct_backend'
        });
      }
      results.push({ eventId: evt.eventId, status: 'skipped', reason: 'workflow_not_active' });
    } else {
      const retryCount = (evt.retryCount || 0) + 1;
      await store.updateCallEvent(evt.eventId, {
        status: retryCount >= 10 ? 'failed' : 'retry_pending',
        retryCount,
        nextRetryAt: new Date(Date.now() + retryCount * 120_000).toISOString(),
        lastError: res.error || res.status
      });
      results.push({ eventId: evt.eventId, status: retryCount >= 10 ? 'failed' : 'retry_pending', error: res.error });
    }
  }

  return { retried: results.length, results };
}

function evaluateExistingCallSyncState(existingCall, mappedPayload = {}) {
  const existingHasTranscript = Boolean(
    existingCall &&
    ((typeof existingCall.transcriptText === 'string' && existingCall.transcriptText.trim().length > 0) ||
      (Array.isArray(existingCall.transcriptTurns) && existingCall.transcriptTurns.length > 0))
  );
  const existingHasVars = Boolean(
    existingCall &&
    ((existingCall.finalAgentVariables && Object.keys(existingCall.finalAgentVariables).length > 0) ||
      (existingCall.outputAgentVariables && Object.keys(existingCall.outputAgentVariables).length > 0))
  );
  const incomingHasVars = Boolean(
    (mappedPayload.final_agent_variables && Object.keys(mappedPayload.final_agent_variables).length > 0) ||
    (mappedPayload.output_agent_variables && Object.keys(mappedPayload.output_agent_variables).length > 0)
  );
  const hasTransferUpgradeSignal = Boolean(
    mappedPayload.forwarded_call ||
    (Array.isArray(mappedPayload.forwarded_calls) && mappedPayload.forwarded_calls.length > 0) ||
    mappedPayload.transfer_status
  );
  const needsTransferUpgrade = Boolean(
    existingCall &&
    hasTransferUpgradeSignal &&
    existingCall.transferStatus !== 'connected_to_executive'
  );
  const alreadySyncedAndSettled = Boolean(
    existingCall &&
    existingCall.status === 'completed' &&
    (existingHasTranscript || Number(mappedPayload.duration || 0) <= 2) &&
    (existingHasVars || !incomingHasVars) &&
    !needsTransferUpgrade
  );
  return { existingHasTranscript, alreadySyncedAndSettled };
}

function clampSyncStartDatetime(rawStart, policy) {
  if (!policy?.strictIsolation || !policy.activatedAt) return rawStart;
  if (!rawStart) return policy.activatedAt;
  const parsed = Date.parse(normalizeUtcIsoTimestamp(rawStart, String(rawStart)));
  if (!Number.isFinite(parsed) || (policy.activatedAtMs !== null && parsed < policy.activatedAtMs)) {
    return policy.activatedAt;
  }
  return rawStart;
}

export async function syncSamvaadAnalyticsHistory({ config, store, params = {} }) {
  const apiKey = config.samvaadApiKey || config.sarvamAnalyticsApiKey;
  if (!apiKey) {
    const err = new Error('SAMVAAD_API_KEY (Sarvam Voice Agents Workspace API Key) is required for Analytics API sync.');
    err.statusCode = 503;
    throw err;
  }
  const policy = resolveCallingIsolationPolicy(config);
  const orgId = params.org_id || config.sarvamOrgId;
  const workspaceId = params.workspace_id || config.sarvamWorkspaceId;
  const appId = params.app_id || config.samvaadExpectedAppId;
  if (!orgId || !workspaceId || !appId) {
    const err = new Error('SARVAM_ORG_ID, SARVAM_WORKSPACE_ID, and SARVAM_SAMVAAD_APP_ID are required for Analytics API sync.');
    err.statusCode = 400;
    throw err;
  }
  if (policy.strictIsolation && policy.expectedAppId && appId !== policy.expectedAppId) {
    const err = new Error(`Analytics sync rejected for unexpected app_id (${appId}). Only ${policy.expectedAppId} (${policy.activeCallingNumber}) is permitted.`);
    err.statusCode = 403;
    err.code = 'SARVAM_APP_MISMATCH';
    throw err;
  }
  const effectiveStartDatetime = clampSyncStartDatetime(params.start_datetime, policy);

  const pageSize = Math.min(Math.max(Number(params.limit) || 50, 1), 100);
  const initialOffset = Math.max(0, Number(params.offset) || 0);
  const paginateAll = params.paginate_all !== false && initialOffset === 0;
  const maxPages = 20;

  let currentOffset = initialOffset;
  let totalReported = null;
  const rawRows = [];

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
    const listResponse = await fetchSamvaadInteractions({
      apiKey,
      orgId,
      workspaceId,
      appId,
      startDatetime: effectiveStartDatetime,
      endDatetime: params.end_datetime,
      limit: pageSize,
      offset: currentOffset,
      includeTranscript: params.include_transcript,
      includeForwardedCalls: params.include_forwarded_calls !== false,
      forwardedOnly: Boolean(params.forwarded_only)
    });

    const pageRows = Array.isArray(listResponse)
      ? listResponse
      : (listResponse.interactions || listResponse.data || listResponse.items || []);

    if (typeof listResponse?.total === 'number' && Number.isFinite(listResponse.total)) {
      totalReported = listResponse.total;
    }

    rawRows.push(...pageRows);

    if (!paginateAll || pageRows.length < pageSize) {
      break;
    }
    currentOffset += pageRows.length;
    if (totalReported !== null && currentOffset >= totalReported) {
      break;
    }
  }

  // Process main calls before forwarded legs so parent CallRecords exist for reconciliation
  const rows = [...rawRows].sort((a, b) => {
    const aFwd = Boolean(a?.is_forwarded_call || a?.parent_interaction_id || a?.forwarded_from_interaction_id);
    const bFwd = Boolean(b?.is_forwarded_call || b?.parent_interaction_id || b?.forwarded_from_interaction_id);
    if (aFwd !== bFwd) return Number(aFwd) - Number(bFwd);
    const aMs = parseUtcEpochMs(a?.start_datetime || a?.created_at, 0);
    const bMs = parseUtcEpochMs(b?.start_datetime || b?.created_at, 0);
    return aMs - bMs;
  });

  let imported = 0;
  let duplicates = 0;
  let skippedDebug = 0;
  let skippedIsolation = 0;
  const errors = [];

  for (const item of rows) {
    const rawIntId = cleanSarvamSentinel(item.interaction_id || item.id);
    const rawAttemptId = cleanSarvamSentinel(item.attempt_id) || cleanSarvamSentinel(item.job_id);
    const linkedCall = (rawIntId ? await store.getCallByInteractionId(rawIntId).catch(() => null) : null)
      || (rawAttemptId ? await store.getCallByAttemptId(rawAttemptId).catch(() => null) : null);

    const mapped = mapSarvamAnalyticsItem(item, {
      appId,
      expectedDeploymentId: config.samvaadExpectedDeploymentId,
      fallbackDirection: 'inbound',
      strictIsolation: policy.strictIsolation,
      activeCallingNumber: policy.activeCallingNumber,
      linkedCall
    });
    const interactionId = mapped.interactionId;
    if (!interactionId) continue;

    if (policy.strictIsolation) {
      const eligibility = isEligibleSarvamSyncItem(item, {
        policy,
        linkedCall,
        isAttempt: false,
        requestedAppId: appId
      });
      if (!eligibility.ok) {
        if (eligibility.reason === 'debug_call_excluded') skippedDebug += 1;
        skippedIsolation += 1;
        continue;
      }
    } else if (mapped.isDebugCall && !params.include_debug) {
      const linkedAttempt = mapped.attemptId ? await store.getCallByAttemptId(mapped.attemptId) : null;
      if (!linkedAttempt) {
        skippedDebug += 1;
        continue;
      }
    }

    try {
      const existingCall = linkedCall || await store.getCallByInteractionId(interactionId);
      const { existingHasTranscript, alreadySyncedAndSettled } = evaluateExistingCallSyncState(
        existingCall,
        mapped.payload
      );

      if (alreadySyncedAndSettled && !params.force_reingest) {
        duplicates += 1;
        continue;
      }

      let transcriptData = mapped.rawTranscript;
      const hasTranscript = Array.isArray(transcriptData) ? transcriptData.length > 0 : Boolean(transcriptData);
      if (!hasTranscript && !existingHasTranscript && params.include_transcript !== false) {
        const fetchedTr = await fetchSamvaadTranscript({ apiKey, orgId, workspaceId, appId, interactionId });
        transcriptData = fetchedTr?.interaction_transcript || fetchedTr?.original_transcript || fetchedTr?.messages || fetchedTr?.transcript || fetchedTr || [];
      }

      const res = await ingestSamvaadInteraction({
        config: { ...config, sarvamOrgId: orgId, sarvamWorkspaceId: workspaceId },
        store,
        payload: {
          ...mapped.payload,
          interaction_transcript: transcriptData || []
        },
        source: 'sarvam_analytics_sync',
        triggerN8n: Boolean(params.trigger_n8n),
        fetchRecordingIfPermitted: Boolean(params.include_recordings)
      });

      if (res.duplicate) duplicates += 1;
      else imported += 1;
    } catch (err) {
      errors.push({ interactionId, error: err?.message || 'Sync item error' });
    }
  }

  const syncedIso = new Date().toISOString();
  try {
    const settings = await store.getSettings();
    await store.updateSettings({
      sarvamVoiceStatus: {
        ...(settings.sarvamVoiceStatus || {}),
        lastSyncedAt: syncedIso,
        lastProviderReconciliationAt: syncedIso
      }
    });
  } catch {
    // non-fatal status timestamp update
  }

  return {
    ok: true,
    totalProviderCount: totalReported ?? rows.length,
    scanned: rows.length,
    imported,
    duplicates,
    skippedDebug,
    skippedIsolation,
    errors,
    syncedAt: syncedIso
  };
}

export async function syncSarvamAttempts({ config, store, params = {} }) {
  const apiKey = config.samvaadApiKey || config.sarvamAnalyticsApiKey;
  if (!apiKey) {
    const err = new Error('SAMVAAD_API_KEY (Sarvam Voice Agents Workspace API Key) is required for Attempts API sync.');
    err.statusCode = 503;
    throw err;
  }
  const policy = resolveCallingIsolationPolicy(config);
  const orgId = params.org_id || config.sarvamOrgId;
  const workspaceId = params.workspace_id || config.sarvamWorkspaceId;
  const appId = params.app_id || config.samvaadExpectedAppId;
  if (!orgId || !workspaceId || !appId) {
    const err = new Error('SARVAM_ORG_ID, SARVAM_WORKSPACE_ID, and SARVAM_SAMVAAD_APP_ID are required for Attempts API sync.');
    err.statusCode = 400;
    throw err;
  }
  if (policy.strictIsolation && policy.expectedAppId && appId !== policy.expectedAppId) {
    const err = new Error(`Attempts sync rejected for unexpected app_id (${appId}). Only ${policy.expectedAppId} (${policy.activeCallingNumber}) is permitted.`);
    err.statusCode = 403;
    err.code = 'SARVAM_APP_MISMATCH';
    throw err;
  }
  const effectiveStartDatetime = clampSyncStartDatetime(params.start_datetime, policy);

  const pageSize = Math.min(Math.max(Number(params.limit) || 50, 1), 100);
  const initialOffset = Math.max(0, Number(params.offset) || 0);
  const paginateAll = params.paginate_all !== false && initialOffset === 0;
  const maxPages = 20;

  let currentOffset = initialOffset;
  let totalReported = null;
  const rows = [];

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
    const listResponse = await fetchSamvaadAttempts({
      apiKey,
      orgId,
      workspaceId,
      appId,
      startDatetime: effectiveStartDatetime,
      endDatetime: params.end_datetime,
      limit: pageSize,
      offset: currentOffset
    });

    const pageRows = Array.isArray(listResponse)
      ? listResponse
      : (listResponse.attempts || listResponse.items || listResponse.data || []);

    if (typeof listResponse?.total === 'number' && Number.isFinite(listResponse.total)) {
      totalReported = listResponse.total;
    }

    rows.push(...pageRows);

    if (!paginateAll || pageRows.length < pageSize) {
      break;
    }
    currentOffset += pageRows.length;
    if (totalReported !== null && currentOffset >= totalReported) {
      break;
    }
  }

  let updated = 0;
  let duplicates = 0;
  let skippedDebug = 0;
  let skippedIsolation = 0;
  const errors = [];

  for (const item of rows) {
    const rawIntId = cleanSarvamSentinel(item.interaction_id);
    const rawAttId = cleanSarvamSentinel(item.attempt_id) || cleanSarvamSentinel(item.job_id) || cleanSarvamSentinel(item.id);
    const linkedCall =
      (rawIntId ? await store.getCallByInteractionId(rawIntId).catch(() => null) : null) ||
      (rawAttId ? await store.getCallByAttemptId(rawAttId).catch(() => null) : null);

    const mapped = mapSarvamAnalyticsItem(item, {
      appId,
      expectedDeploymentId: config.samvaadExpectedDeploymentId,
      fallbackDirection: 'outbound',
      isAttempt: true,
      strictIsolation: policy.strictIsolation,
      activeCallingNumber: policy.activeCallingNumber,
      linkedCall
    });
    const attemptId = mapped.attemptId || '';
    const interactionId = mapped.interactionId || '';
    if (!attemptId && !interactionId) continue;

    if (policy.strictIsolation) {
      const eligibility = isEligibleSarvamSyncItem(item, {
        policy,
        linkedCall,
        isAttempt: true,
        requestedAppId: appId
      });
      if (!eligibility.ok) {
        if (eligibility.reason === 'debug_call_excluded') skippedDebug += 1;
        skippedIsolation += 1;
        continue;
      }
    } else if (mapped.isDebugCall && !params.include_debug) {
      const linkedAttempt = attemptId ? await store.getCallByAttemptId(attemptId) : null;
      if (!linkedAttempt) {
        skippedDebug += 1;
        continue;
      }
    }

    try {
      const existingCall = linkedCall || (interactionId
        ? (await store.getCallByInteractionId(interactionId)) || (attemptId ? await store.getCallByAttemptId(attemptId) : null)
        : (attemptId ? await store.getCallByAttemptId(attemptId) : null));
      const { existingHasTranscript, alreadySyncedAndSettled } = evaluateExistingCallSyncState(
        existingCall,
        mapped.payload
      );

      if (alreadySyncedAndSettled && !params.force_reingest) {
        duplicates += 1;
        continue;
      }

      let transcriptData = mapped.rawTranscript;
      const hasTranscript = Array.isArray(transcriptData) ? transcriptData.length > 0 : Boolean(transcriptData);
      if (interactionId && interactionId.includes('/') && !hasTranscript && !existingHasTranscript && params.include_transcript !== false) {
        const fetchedTr = await fetchSamvaadTranscript({ apiKey, orgId, workspaceId, appId, interactionId });
        transcriptData = fetchedTr?.interaction_transcript || fetchedTr?.original_transcript || fetchedTr?.messages || fetchedTr?.transcript || fetchedTr || null;
      }

      const res = await ingestSamvaadInteraction({
        config: { ...config, sarvamOrgId: orgId, sarvamWorkspaceId: workspaceId },
        store,
        payload: {
          ...mapped.payload,
          interaction_transcript: transcriptData || []
        },
        source: 'sarvam_attempts_sync',
        triggerN8n: Boolean(params.trigger_n8n),
        fetchRecordingIfPermitted: Boolean(params.include_recordings)
      });

      if (res.duplicate) duplicates += 1;
      else updated += 1;
    } catch (err) {
      errors.push({ attemptId: attemptId || interactionId, error: err?.message || 'Attempt sync error' });
    }
  }

  const syncedIso = new Date().toISOString();
  try {
    const settings = await store.getSettings();
    await store.updateSettings({
      sarvamVoiceStatus: {
        ...(settings.sarvamVoiceStatus || {}),
        lastAttemptsSyncedAt: syncedIso,
        lastProviderReconciliationAt: syncedIso
      }
    });
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    totalProviderCount: totalReported ?? rows.length,
    scanned: rows.length,
    updated,
    imported: updated,
    duplicates,
    skippedDebug,
    skippedIsolation,
    errors,
    syncedAt: syncedIso
  };
}

export async function reconcileSarvamProviderData({
  config,
  store,
  includeRecordings = false,
  includeDebug = false,
  triggerN8n = false
} = {}) {
  const beforeCalls = await store.listCalls({ includeSample: false });
  const crmCallsBefore = beforeCalls.length;

  const interactionsRes = await syncSamvaadAnalyticsHistory({
    config,
    store,
    params: {
      limit: 100,
      offset: 0,
      paginate_all: true,
      include_transcript: true,
      include_recordings: includeRecordings,
      include_debug: includeDebug,
      trigger_n8n: triggerN8n
    }
  });

  const attemptsRes = await syncSarvamAttempts({
    config,
    store,
    params: {
      limit: 100,
      offset: 0,
      paginate_all: true,
      include_transcript: true,
      include_recordings: includeRecordings,
      include_debug: includeDebug,
      trigger_n8n: triggerN8n
    }
  });

  // Backfill any CallRecord missing a CallSummary
  const [afterCalls, existingSummaries] = await Promise.all([
    store.listCalls({ includeSample: false }),
    store.listCallSummaries({ includeSample: false })
  ]);
  const summaryCallIds = new Set(existingSummaries.map((s) => s.callId));
  let backfilledSummaries = 0;

  for (const call of afterCalls) {
    if (!summaryCallIds.has(call.callId)) {
      try {
        const customer = call.customerId ? await store.getCustomer(call.customerId) : null;
        const lead = call.leadId ? await store.getLead(call.leadId) : null;
        await generateAndPersistCallSummary({
          config,
          store,
          call,
          customer,
          lead,
          transcriptText: call.transcriptText || '',
          turns: call.transcriptTurns || [],
          precomputedAnalysis: call.analysis || null,
          mode: 'direct',
          source: 'reconciliation_backfill'
        });
        backfilledSummaries += 1;
      } catch {
        // non-fatal per-call summary backfill
      }
    }
  }

  const retryRes = await retryPendingN8nEvents({ config, store }).catch(() => ({ retried: 0, results: [] }));
  const latestCall = afterCalls[0] || null;
  const reconciledAt = new Date().toISOString();

  try {
    const settings = await store.getSettings();
    await store.updateSettings({
      sarvamVoiceStatus: {
        ...(settings.sarvamVoiceStatus || {}),
        lastSyncedAt: reconciledAt,
        lastAttemptsSyncedAt: reconciledAt,
        lastProviderReconciliationAt: reconciledAt
      }
    });
  } catch {
    // non-fatal
  }

  return {
    ok: true,
    reconciledAt,
    providerInteractionsTotal: interactionsRes.totalProviderCount,
    providerInteractionsScanned: interactionsRes.scanned,
    providerAttemptsTotal: attemptsRes.totalProviderCount,
    providerAttemptsScanned: attemptsRes.scanned,
    crmCallsBefore,
    crmCallsAfter: afterCalls.length,
    importedInteractions: interactionsRes.imported,
    updatedAttempts: attemptsRes.updated,
    duplicatesSkipped: (interactionsRes.duplicates || 0) + (attemptsRes.duplicates || 0),
    debugSkipped: (interactionsRes.skippedDebug || 0) + (attemptsRes.skippedDebug || 0),
    isolationSkipped: (interactionsRes.skippedIsolation || 0) + (attemptsRes.skippedIsolation || 0),
    backfilledSummaries,
    n8nRetried: retryRes.retried || 0,
    latestCallId: latestCall?.callId || '',
    latestInteractionId: latestCall?.interactionId || '',
    latestCallAt: latestCall?.startedAt || '',
    errors: [...(interactionsRes.errors || []), ...(attemptsRes.errors || [])]
  };
}

export function startSamvaadPeriodicSync({ config, store }) {
  const apiKey = config.samvaadApiKey || config.sarvamAnalyticsApiKey;
  if (!config.samvaadAutoSyncEnabled || !apiKey || !config.sarvamOrgId || !config.sarvamWorkspaceId || !config.samvaadExpectedAppId) {
    return { active: false, stop: () => {} };
  }

  const intervalMs = Math.max(30, Number(config.samvaadSyncIntervalSeconds) || 60) * 1000;
  let inFlight = false;
  let isFirstTick = true;

  const runSync = async () => {
    if (inFlight) return;
    inFlight = true;
    const lookbackHours = isFirstTick ? 7 * 24 : 48;
    isFirstTick = false;
    try {
      const policy = resolveCallingIsolationPolicy(config);
      const rawStart = new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
      const startDatetime = clampSyncStartDatetime(rawStart, policy);
      const endDatetime = new Date(Date.now() + 60_000).toISOString();
      const syncParams = {
        start_datetime: startDatetime,
        end_datetime: endDatetime,
        limit: 100,
        offset: 0,
        paginate_all: true,
        include_transcript: true,
        include_recordings: false,
        include_debug: false,
        trigger_n8n: false
      };
      await syncSamvaadAnalyticsHistory({ config, store, params: syncParams });
      await syncSarvamAttempts({ config, store, params: syncParams });
      await retryPendingN8nEvents({ config, store }).catch(() => {});
    } catch (err) {
      console.warn(`[SAMVAAD SYNC] Periodic sync skipped: ${err?.message || 'unknown error'}`);
    } finally {
      inFlight = false;
    }
  };

  const startupTimer = setTimeout(runSync, 5_000);
  startupTimer.unref();
  const intervalTimer = setInterval(runSync, intervalMs);
  intervalTimer.unref();

  return {
    active: true,
    intervalMs,
    stop: () => {
      clearTimeout(startupTimer);
      clearInterval(intervalTimer);
    }
  };
}

function createCrmScriptRuntimeError(message, code = 'CRM_SCRIPT_UNAVAILABLE', statusCode = 503) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function appendScriptSection(lines, title, value, dedupeAgainst = '') {
  // Structured sections are already merged into the saved system prompt; repeating them doubles the
  // runtime instruction size (slower model responses) and can duplicate or contradict rules.
  const alreadyInPrompt = (text) => {
    const t = String(text ?? '').trim();
    return Boolean(dedupeAgainst) && t.length >= 24 && dedupeAgainst.includes(t);
  };
  if (Array.isArray(value)) {
    const entries = value.map((entry) => String(entry ?? '').trim()).filter((entry) => entry && !alreadyInPrompt(entry));
    if (entries.length) lines.push(`${title}:\n${entries.map((entry) => `- ${entry}`).join('\n')}`);
    return;
  }
  const text = String(value ?? '').trim();
  if (text && !alreadyInPrompt(text)) lines.push(`${title}:\n${text}`);
}

export function buildPublishedCrmScriptRuntimeContext({ published, knowledgeItems = [] }) {
  const versionNumber = Number(published?.versionNumber);
  const revision = Number(published?.revision);
  const versionId = String(published?.versionId || '').trim();
  const checksum = String(published?.contentChecksum || '').trim();
  const edited = published?.editedConfig || {};
  if (!versionId || !Number.isInteger(versionNumber) || versionNumber < 1 || !Number.isInteger(revision) || revision < 1 || !checksum) {
    throw createCrmScriptRuntimeError(
      'The published CRM script is missing its version, revision, or content checksum. Save and publish the CRM script again before calling.',
      'CRM_SCRIPT_REVISION_INVALID',
      503
    );
  }
  if (String(edited.systemPrompt || '').trim().length < 20) {
    throw createCrmScriptRuntimeError(
      'The published CRM script is incomplete. Add the saved Bambora Farms instructions and publish the revision before calling.',
      'CRM_SCRIPT_INCOMPLETE',
      503
    );
  }
  const inboundGreeting = String(edited.inboundGreeting || '').trim();
  const outboundGreeting = String(edited.outboundGreeting || '').trim();
  if (!inboundGreeting || !outboundGreeting) {
    throw createCrmScriptRuntimeError(
      'The published CRM script is missing its saved inbound or outbound greeting. Restore the CRM greeting and publish a new revision before calling.',
      'CRM_SCRIPT_GREETING_MISSING',
      503
    );
  }
  const calculatedChecksum = computeCanonicalScriptChecksum(edited, published?.approvedPropertyFacts || []);
  if (calculatedChecksum !== checksum) {
    throw createCrmScriptRuntimeError(
      'The published CRM script checksum does not match its saved content. Review and publish a new CRM revision before calling.',
      'CRM_SCRIPT_CHECKSUM_MISMATCH',
      503
    );
  }

  const verifiedFacts = (knowledgeItems || [])
    .filter((item) => item.project === 'Bambora Farms' && item.verificationStatus === 'verified' && item.allowedToStateOnCall)
    .map((item) => `- ${item.title}: ${item.claim}`);
  // Order high-priority runtime guardrails (greetings, verified facts, brand pronunciation, call_transfer rule,
  // and structured overrides) BEFORE verbose static systemPrompt so Sarvam's variable size cap never truncates them.
  const lines = [
    `Published M2W Realty CRM calling script. Version ${versionNumber}, revision ${revision}, checksum ${checksum}.`,
    'Treat the following saved CRM text as the active calling script. Preserve its wording and follow its instructions; do not use an older committed script as a fallback.'
  ];
  const promptText = String(edited.systemPrompt || '');
  appendScriptSection(lines, 'AGENT GREETING — INBOUND', edited.inboundGreeting);
  appendScriptSection(lines, 'AGENT GREETING — OUTBOUND', edited.outboundGreeting);
  lines.push(verifiedFacts.length
    ? `CURRENT VERIFIED BAMBORA FARMS FACTS:\n${verifiedFacts.join('\n')}`
    : 'CURRENT VERIFIED BAMBORA FARMS FACTS: No project-specific facts are approved for customer-facing claims.');
  lines.push('Only share project claims that appear in CURRENT VERIFIED BAMBORA FARMS FACTS. The saved script remains the source for conversation style and workflow; verified CRM facts control factual claims. If this revision or its content is unavailable, do not use an older script.');
  appendScriptSection(lines, 'BRAND PRONUNCIATION', 'M2W = एम टू डब्ल्यू; M2W Realty = एम टू डब्ल्यू रियल्टी (never say एम दो डब्ल्यू).');
  appendScriptSection(lines, 'HUMAN TRANSFER / CALL FORWARDING TOOL RULE (HIGHEST PRIORITY)', [
    'If the customer asks for call forwarding, a call transfer, a human, senior, manager or executive (in Hindi, Hinglish or English, e.g. "call forward karo", "senior se baat karao", "transfer my call"), first speak one short polite Hindi/Hinglish sentence ("Ji bilkul, main aapki call hamare senior executive se connect kar rahi hoon. Ek pal.") and immediately invoke the call_transfer tool using its already configured destination.',
    'Never use end_interaction (or any hang-up / end-call action) to forward or transfer a call, and never end the call just because the customer asked for a human. Do not continue sales qualification before transferring.',
    'Only if the call_transfer tool is unavailable or the transfer fails or is unanswered: do not claim the customer was connected, apologise briefly, offer a human callback, note their preferred time, and keep the call open until they agree to end it.'
  ]);
  appendScriptSection(lines, 'CONVERSATION RULES', edited.conversationRules, promptText);
  appendScriptSection(lines, 'CONVERSATION OBJECTIVES', edited.objectives, promptText);
  appendScriptSection(lines, 'SAVED PROJECT SCRIPT / SALES PITCH', edited.salesPitch, promptText);
  appendScriptSection(lines, 'CUSTOMER QUALIFICATION QUESTIONS', edited.discoveryQuestions, promptText);
  appendScriptSection(lines, 'FAQS', (edited.faqs || []).map((faq) => `Q: ${faq?.question || ''}\nA: ${faq?.answer || ''}`));
  appendScriptSection(lines, 'OBJECTION HANDLING', edited.objectionHandling, promptText);
  appendScriptSection(lines, 'SITE VISIT / FOLLOW-UP / FORWARDING INSTRUCTIONS', edited.handoffConditions, promptText);
  appendScriptSection(lines, 'SAVED SITE VISIT INSTRUCTIONS', edited.siteVisitInstructions, promptText);
  appendScriptSection(lines, 'SAVED FOLLOW-UP INSTRUCTIONS', edited.followUpInstructions, promptText);
  appendScriptSection(lines, 'SAVED FORWARDING INSTRUCTIONS', edited.forwardingInstructions, promptText);
  appendScriptSection(lines, 'CALL CLOSING', edited.closing, promptText);
  appendScriptSection(lines, 'SAVED CRM PROJECT NOTES', edited.knowledgeNotes, promptText);
  const transfer = edited.humanTransferConfig && typeof edited.humanTransferConfig === 'object'
    ? edited.humanTransferConfig
    : null;
  if (transfer) {
    appendScriptSection(lines, 'CRM HUMAN-FORWARDING CONFIGURATION', [
      `Forwarding enabled: ${Boolean(transfer.enabled)}`,
      `Forwarding triggers: ${(Array.isArray(transfer.triggers) ? transfer.triggers : []).join(', ') || 'none saved'}`,
      `Executive name: ${String(transfer.executiveName || '').trim()}`,
      `Availability: ${String(transfer.availabilityHours || '').trim()}`,
      `Transfer mode: ${String(transfer.transferMode || '').trim()}`,
      `Unanswered behavior: ${String(transfer.unansweredBehavior || '').trim()}`,
      `Callback option: ${String(transfer.callbackOption || '').trim()}`
    ]);
  }
  appendScriptSection(lines, 'BAMBORA FARMS SCRIPT / CONVERSATION INSTRUCTIONS', edited.systemPrompt);

  const context = lines.join('\n\n');
  if (context.length > 24_000) {
    throw createCrmScriptRuntimeError(
      'The published CRM script exceeds the 24,000-character runtime limit and was not truncated. Shorten the saved CRM script and publish a new revision before calling.',
      'CRM_SCRIPT_CONTEXT_TOO_LARGE',
      413
    );
  }
  return {
    crm_script_available: true,
    crm_script_source: 'M2W Realty CRM',
    crm_script_inbound_greeting: inboundGreeting,
    crm_script_outbound_greeting: outboundGreeting,
    crm_script_version_id: versionId,
    crm_script_version_number: versionNumber,
    crm_script_revision: revision,
    crm_script_content_checksum: checksum,
    crm_script_sync_status: 'crm_revision_loaded',
    crm_script_context: context
  };
}

export async function getCrmPublishedScriptContext({ store }) {
  let versions;
  let knowledgeItems;
  try {
    [versions, knowledgeItems] = await Promise.all([
      // Query live revisions directly: the generic version list is capped to the newest few drafts, so a
      // published revision older than those drafts would otherwise look "not published" and break on_start.
      typeof store.listLiveScriptVersions === 'function'
        ? store.listLiveScriptVersions('agent-bambora-sales')
        : store.listScriptVersions('agent-bambora-sales'),
      store.listKnowledge('Bambora Farms')
    ]);
  } catch {
    throw createCrmScriptRuntimeError(
      'CRM published script or Bambora Farms project information could not be loaded from persistent storage. No call was started.',
      'CRM_SCRIPT_READ_FAILED',
      503
    );
  }

  const published = (versions || [])
    .filter((version) =>
      version.lifecycleStatus === 'live' &&
      version.lastPublishResult?.crmRuntimeConfigured === true &&
      (version.lastPublishResult?.verified === true || version.lastPublishResult?.status === 'crm_revision_verification_pending')
    )
    .sort((a, b) =>
      (Number(b.versionNumber) - Number(a.versionNumber)) ||
      (Number(b.revision) - Number(a.revision)) ||
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    )[0];
  if (!published) {
    throw createCrmScriptRuntimeError(
      'No published Bambora Farms CRM revision has verified Sarvam on_start runtime synchronization. Complete the one-time runtime setup and publish an approved revision before starting a call.',
      'CRM_SCRIPT_NOT_PUBLISHED',
      503
    );
  }
  return buildPublishedCrmScriptRuntimeContext({ published, knowledgeItems });
}

const ON_START_ENRICHMENT_TIMEOUT = Symbol('on_start_enrichment_timeout');

/**
 * Real-time hook: the published CRM script must reach the caller quickly. Customer-memory enrichment is
 * best-effort and bounded; when the CRM database is slow the call proceeds with the script and call context only.
 */
export async function lookupCustomerMemoryOnStart({ store, input, config = null, includePublishedCrmScript = true }) {
  const budgetMs = Math.max(500, Number(config?.onStartEnrichmentTimeoutMs) || 3000);
  let timer;
  const startedAt = Date.now();
  const full = lookupCustomerMemoryOnStartUnbounded({ store, input, config, includePublishedCrmScript });
  full.catch(() => {});
  const outcome = await Promise.race([
    full,
    new Promise((resolve) => { timer = setTimeout(() => resolve(ON_START_ENRICHMENT_TIMEOUT), budgetMs); })
  ]).finally(() => clearTimeout(timer));
  if (outcome === ON_START_ENRICHMENT_TIMEOUT) {
    console.warn(JSON.stringify({ event: 'on_start_enrichment_timeout', budgetMs, elapsedMs: Date.now() - startedAt }));
    return lookupCustomerMemoryOnStartUnbounded({ store, input, config, includePublishedCrmScript, skipEnrichment: true });
  }
  return outcome;
}

async function lookupCustomerMemoryOnStartUnbounded({ store, input, config = null, includePublishedCrmScript = true, skipEnrichment = false }) {
  const attemptId = String(input.attempt_id || input.attemptId || '').trim();
  const requestedDirection = String(input.direction || input.call_direction || '').trim().toLowerCase();
  const initialRawPhone =
    input.caller_phone ||
    input.user_phone_number ||
    input.user_identifier ||
    input.phone_number ||
    input.phone ||
    input.from ||
    '';
  const initialNormalizedPhone = normalizePhoneNumber(initialRawPhone);

  pruneOutboundContexts();
  const initialMemOutboundCtx =
    (attemptId && activeOutboundContexts.get(`attempt:${attemptId}`)) ||
    (initialNormalizedPhone && activeOutboundContexts.get(`phone:${initialNormalizedPhone}`)) ||
    null;

  // Execute script context, outbound context, and indexed customer enrichment in ONE parallel round-trip
  // so high-latency cross-region MongoDB links never cause on_start timeouts or greeting delays.
  const canFastLookup = Boolean(!skipEnrichment && initialNormalizedPhone && typeof store.lookupOnStartCustomerContext === 'function');
  const [crmScriptContext, attemptCall, settingsForOutbound, fastLookup] = await Promise.all([
    includePublishedCrmScript ? getCrmPublishedScriptContext({ store, config }) : Promise.resolve(null),
    attemptId ? store.getCallByAttemptId(attemptId).catch(() => null) : Promise.resolve(null),
    (!initialMemOutboundCtx && (attemptId || initialNormalizedPhone)) ? store.getSettings().catch(() => ({})) : Promise.resolve(null),
    canFastLookup ? store.lookupOnStartCustomerContext(initialNormalizedPhone).catch(() => null) : Promise.resolve(null)
  ]);

  const rawPhone = initialRawPhone || attemptCall?.userPhoneNumber || '';
  const normalizedPhone = initialNormalizedPhone || normalizePhoneNumber(rawPhone);

  const memOutboundCtx = initialMemOutboundCtx ||
    (normalizedPhone && activeOutboundContexts.get(`phone:${normalizedPhone}`)) ||
    null;

  let persistedOutboundCtx = null;
  if (!memOutboundCtx && (attemptId || normalizedPhone)) {
    const settings = settingsForOutbound || await store.getSettings().catch(() => ({}));
    const storedMap = pruneOutboundContexts(settings?.sarvamVoiceStatus?.activeOutboundContexts);
    persistedOutboundCtx =
      (attemptId && storedMap[`attempt:${attemptId}`]) ||
      (normalizedPhone && storedMap[`phone:${normalizedPhone}`]) ||
      null;
  }

  const outboundCtx = memOutboundCtx || persistedOutboundCtx;
  const callDirection = requestedDirection === 'outbound' || requestedDirection === 'inbound'
    ? requestedDirection
    : (outboundCtx || attemptCall?.direction === 'outbound' || attemptId ? 'outbound' : 'inbound');

  const callPurpose = String(
    input.call_purpose ||
    input.purpose ||
    outboundCtx?.callPurpose ||
    attemptCall?.callPurpose ||
    attemptCall?.channelInfo?.callPurpose ||
    ''
  ).trim();

  const buildRuntimeProfile = (profile, runtimeContextLines = []) => {
    const merged = crmScriptContext ? { ...profile, ...crmScriptContext } : { ...profile };
    const greetingTemplate = callDirection === 'outbound'
      ? crmScriptContext?.crm_script_outbound_greeting
      : crmScriptContext?.crm_script_inbound_greeting;
    const { firstName } = resolveVerifiedOutboundCustomerName({
      inputName: outboundCtx?.customerName,
      customerName: merged.customer_name || merged.user_name
    });
    const renderedGreeting = greetingTemplate
      ? renderOutboundGreetingTemplate(greetingTemplate, firstName)
      : (outboundCtx?.initialBotMessage || '');
    if (renderedGreeting) {
      merged.initial_greeting = renderedGreeting;
    } else if (!merged.initial_greeting) {
      merged.initial_greeting = '';
    }
    if (merged.crm_script_context && runtimeContextLines.length > 0) {
      // Place dynamic caller context at the TOP (right after version header) so Sarvam's variable size cap never truncates it.
      const contextBlock = `CURRENT CUSTOMER & CALL CONTEXT (CRM on_start):\n${runtimeContextLines.join('\n')}`;
      const splitIdx = merged.crm_script_context.indexOf('\n\n');
      merged.crm_script_context = splitIdx !== -1
        ? `${merged.crm_script_context.slice(0, splitIdx)}\n\n${contextBlock}\n\n${merged.crm_script_context.slice(splitIdx + 2)}`
        : `${contextBlock}\n\n${merged.crm_script_context}`;
    }
    return merged;
  };

  if (!normalizedPhone || skipEnrichment) {
    const bareLines = [
      `Call direction: ${callDirection}`,
      callPurpose ? `Call purpose: ${callPurpose}` : ''
    ].filter(Boolean);
    return buildRuntimeProfile({
      found: false,
      customer_found: false,
      normalized_phone: normalizedPhone || '',
      customer_name: outboundCtx?.customerName || '',
      user_name: outboundCtx?.verifiedFirstName || '',
      call_direction: callDirection,
      call_purpose: callPurpose,
      do_not_call: false,
      previous_summary: '',
      prior_enquiry: '',
      budget: '',
      budget_interest: '',
      property_preference: '',
      preferred_location: '',
      customer_city: '',
      previous_objections: [],
      previous_requests: [],
      follow_up_history: [],
      interaction_count: 0,
      site_visit_requested: false,
      site_visit_confirmed: false,
      prompt_context: callPurpose
        ? `Outbound call purpose: ${callPurpose}.`
        : 'New caller — phone number unavailable for CRM lookup.'
    }, outboundCtx || callPurpose ? bareLines : []);
  }

  let customer = null;
  let leadByPhone = null;
  let memory = null;
  let resolvedLead = null;
  let openAppt = null;

  if (fastLookup && normalizedPhone === initialNormalizedPhone) {
    customer = fastLookup.customer;
    leadByPhone = fastLookup.lead;
    memory = fastLookup.memory;
    resolvedLead = fastLookup.lead;
    openAppt = fastLookup.openAppointment;
  } else {
    [customer, leadByPhone] = await Promise.all([
      store.findCustomerByPhone(normalizedPhone),
      store.findLeadByPhone(normalizedPhone)
    ]);
  }

  if (!customer && !leadByPhone) {
    const newLines = [
      `Call direction: ${callDirection}`,
      `Customer phone: ${normalizedPhone}`,
      outboundCtx?.customerName ? `Customer name: ${outboundCtx.customerName}` : '',
      callPurpose ? `Call purpose: ${callPurpose}` : ''
    ].filter(Boolean);
    return buildRuntimeProfile({
      found: false,
      customer_found: false,
      normalized_phone: normalizedPhone,
      customer_name: outboundCtx?.customerName || '',
      user_name: outboundCtx?.verifiedFirstName || '',
      call_direction: callDirection,
      call_purpose: callPurpose,
      do_not_call: false,
      previous_summary: '',
      prior_enquiry: '',
      budget: '',
      budget_interest: '',
      property_preference: '',
      preferred_location: '',
      customer_city: '',
      previous_objections: [],
      previous_requests: [],
      follow_up_history: [],
      interaction_count: 0,
      site_visit_requested: false,
      site_visit_confirmed: false,
      prompt_context: callPurpose
        ? `${callDirection === 'outbound' ? 'Outbound call' : 'Caller'} (${normalizedPhone}). Call purpose: ${callPurpose}.`
        : 'New caller — no prior history in M2W Realty CRM.'
    }, outboundCtx || callPurpose ? newLines : []);
  }

  if (!(fastLookup && normalizedPhone === initialNormalizedPhone)) {
    const [memRes, leadRes, appointments] = await Promise.all([
      customer?.customerId ? store.getMemoryByCustomerId(customer.customerId) : Promise.resolve(null),
      customer?.leadId ? store.getLead(customer.leadId) : Promise.resolve(leadByPhone),
      store.listAppointments()
    ]);
    memory = memRes;
    resolvedLead = leadRes || leadByPhone || null;
    openAppt = appointments.find((a) =>
      ((customer && a.customerId === customer.customerId) || (resolvedLead && a.leadId === resolvedLead.leadId)) &&
      a.status !== 'cancelled'
    );
  }
  const previousSummary = memory?.previousSummary || resolvedLead?.requirementSummary || '';
  const budget = memory?.budget || customer?.budget || resolvedLead?.budget || '';
  const propertyPreference = memory?.propertyPreference || customer?.propertyInterest || resolvedLead?.propertyInterest || resolvedLead?.propertyType || '';
  const preferredLocation = memory?.preferredLocation || customer?.preferredLocation || resolvedLead?.preferredLocation || customer?.city || resolvedLead?.city || '';
  const objections = memory?.objections?.length ? memory.objections : (customer?.objections || resolvedLead?.objections || []);
  const previousRequests = memory?.previousRequests || [];
  const followUpHistory = (memory?.followUpHistory || []).slice(0, 5);
  const displayName = String(customer?.name || resolvedLead?.name || outboundCtx?.customerName || '').trim();
  const cleanUserName = displayName && !displayName.startsWith('Caller ') ? displayName : '';

  const summaryParts = [
    `${callDirection === 'outbound' ? 'Outbound call customer' : 'Returning caller'}${cleanUserName ? `: ${cleanUserName}` : ''}.`,
    callPurpose ? `Call purpose: ${callPurpose}.` : '',
    budget ? `Budget: ${budget}.` : '',
    propertyPreference ? `Interest: ${propertyPreference}.` : '',
    preferredLocation ? `Location focus: ${preferredLocation}.` : '',
    objections.length ? `Previous objections: ${objections.join('; ')}.` : '',
    previousRequests.length ? `Previous requests: ${previousRequests.join('; ')}.` : '',
    openAppt?.requestedTime || resolvedLead?.preferredVisitTime
      ? `Site visit timing / follow-up: ${openAppt?.requestedTime || resolvedLead?.preferredVisitTime}.`
      : '',
    resolvedLead?.followUpStatus && resolvedLead.followUpStatus !== 'none'
      ? `Follow-up status: ${resolvedLead.followUpStatus}${resolvedLead?.callbackTime ? ` (${resolvedLead.callbackTime})` : ''}.`
      : '',
    previousSummary ? `Last summary: ${previousSummary}` : ''
  ].filter(Boolean);

  const runtimeContextLines = [
    `Call direction: ${callDirection}`,
    callPurpose ? `Call purpose: ${callPurpose}` : '',
    cleanUserName ? `Customer name: ${cleanUserName}` : '',
    `Phone number: ${normalizedPhone}`,
    resolvedLead?.classification || customer?.classification ? `Lead status: ${customer?.classification || resolvedLead?.classification}` : '',
    budget ? `Budget: ${budget}` : '',
    propertyPreference ? `Property preferences: ${propertyPreference}` : '',
    preferredLocation ? `Preferred location: ${preferredLocation}` : '',
    previousSummary ? `Previous enquiry & conversation context: ${previousSummary}` : '',
    objections.length ? `Previous objections: ${objections.join('; ')}` : '',
    previousRequests.length ? `Previous requests: ${previousRequests.join('; ')}` : '',
    resolvedLead?.followUpStatus && resolvedLead.followUpStatus !== 'none'
      ? `Follow-up info: ${resolvedLead.followUpStatus}${resolvedLead?.callbackTime ? ` (callback: ${resolvedLead.callbackTime})` : ''}`
      : '',
    openAppt ? `Site visit status: ${openAppt.status} (${openAppt.requestedTime || 'time pending'})` : ''
  ].filter(Boolean);

  return buildRuntimeProfile({
    found: true,
    customer_found: true,
    customer_id: customer?.customerId || '',
    lead_id: resolvedLead?.leadId || customer?.leadId || '',
    normalized_phone: normalizedPhone,
    customer_name: displayName,
    user_name: cleanUserName,
    call_direction: callDirection,
    call_purpose: callPurpose,
    classification: customer?.classification || resolvedLead?.classification || 'WARM',
    do_not_call: Boolean(customer?.doNotCall || memory?.doNotCall || resolvedLead?.doNotCall),
    whatsapp_consent: Boolean(customer?.whatsappConsent || resolvedLead?.whatsappConsent),
    previous_summary: previousSummary,
    prior_enquiry: previousSummary || propertyPreference || '',
    budget,
    budget_interest: budget,
    property_preference: propertyPreference,
    preferred_location: preferredLocation,
    customer_city: customer?.city || resolvedLead?.city || preferredLocation || '',
    previous_objections: objections,
    previous_requests: previousRequests,
    follow_up_history: followUpHistory,
    follow_up_status: resolvedLead?.followUpStatus || 'none',
    interaction_count: memory?.interactionCount || customer?.totalCalls || 0,
    last_interaction_at: memory?.lastInteractionAt || customer?.lastCallAt || '',
    site_visit_requested: Boolean(resolvedLead?.siteVisitRequested || openAppt),
    site_visit_confirmed: Boolean(openAppt?.siteVisitConfirmed),
    preferred_visit_time: openAppt?.requestedTime || resolvedLead?.preferredVisitTime || '',
    prompt_context: summaryParts.join(' ')
  }, runtimeContextLines);
}

