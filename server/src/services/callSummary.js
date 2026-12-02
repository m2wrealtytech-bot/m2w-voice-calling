import { randomUUID } from 'node:crypto';
import { normalizePhoneNumber, maskPhoneForRole } from '../utils/phone.js';
import { analyzeTranscriptWithSarvam, parseM2WLeadAnalysis } from './sarvam.js';
import { dispatchN8nWebhook } from './n8n.js';

const IGNORED_TEXT_VALUES = new Set([
  '',
  'null',
  'none',
  'n/a',
  'na',
  'nil',
  '-',
  '--',
  'not discussed',
  'not shared',
  'not mentioned',
  'unknown',
  'unavailable'
]);

export function cleanNullishText(value, max = 300) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || IGNORED_TEXT_VALUES.has(trimmed.toLowerCase())) return null;
  return trimmed.slice(0, max);
}

function cleanStringList(values, maxItems = 8) {
  if (!Array.isArray(values)) return [];
  return [...new Set(
    values
      .map((item) => (typeof item === 'string' ? item.trim().slice(0, 220) : ''))
      .filter((item) => item && !IGNORED_TEXT_VALUES.has(item.toLowerCase()))
  )].slice(0, maxItems);
}

const RATE_UNIT_PATTERN = /(?:per|\/)\s*(?:sq\.?\s*ft|sqft|sq\.?\s*yd|sqyd|gaj|bigha|acre|hectare|kanal|marla|var|biswa|meter|m2|unit)|\brate\b/i;

function unitMultiplier(unit = '') {
  const u = String(unit || '').toLowerCase();
  if (u.startsWith('cr')) return 10_000_000;
  if (u.startsWith('l')) return 100_000;
  if (u === 'k' || u.startsWith('th')) return 1_000;
  return 1;
}

/**
 * Parse Indian currency budget strings (lakhs/crores/INR) safely while rejecting unit rates.
 */
export function parseIndianBudgetRange(rawBudget) {
  const budgetText = cleanNullishText(rawBudget, 140);
  if (!budgetText || RATE_UNIT_PATTERN.test(budgetText)) {
    return {
      budgetMin: null,
      budgetMax: null,
      budgetCurrency: null,
      budgetText: null
    };
  }

  const normalized = budgetText.replace(/,/g, '');
  const tokenRegex = /(\d+(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|l\b|k\b|thousands?)?/gi;
  const rawTokens = [...normalized.matchAll(tokenRegex)].map((m) => ({
    num: Number(m[1]),
    unit: (m[2] || '').toLowerCase()
  })).filter((t) => Number.isFinite(t.num) && t.num > 0);

  if (!rawTokens.length) {
    return {
      budgetMin: null,
      budgetMax: null,
      budgetCurrency: 'INR',
      budgetText
    };
  }

  // Propagate trailing unit across ranges like "80-95 lakh"
  const lastExplicitUnit = [...rawTokens].reverse().find((t) => t.unit)?.unit || '';
  const values = rawTokens
    .map((t) => {
      const effectiveUnit = t.unit || (t.num < 1000 ? lastExplicitUnit : '');
      const val = Math.round(t.num * unitMultiplier(effectiveUnit));
      return Number.isFinite(val) && val >= 10_000 ? val : null;
    })
    .filter((v) => v !== null);

  if (!values.length) {
    return {
      budgetMin: null,
      budgetMax: null,
      budgetCurrency: 'INR',
      budgetText
    };
  }

  const lower = normalized.toLowerCase();
  const explicitToMatch = lower.match(/(?:revised|updated|changed|increased|raised|moved)\s+(?:upward\s+|downward\s+)?(?:from\s+[^0-9]*\d+(?:\.\d+)?\s*(?:crores?|cr\b|lakhs?|lacs?|l\b|k\b|thousands?)?\s+)?to\s+[^0-9]*(\d+(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|l\b|k\b|thousands?)?/i);
  if (explicitToMatch) {
    const num = Number(explicitToMatch[1]);
    const unit = (explicitToMatch[2] || lastExplicitUnit || '').toLowerCase();
    const val = Math.round(num * unitMultiplier(unit));
    if (Number.isFinite(val) && val >= 10_000) {
      return {
        budgetMin: null,
        budgetMax: val,
        budgetCurrency: 'INR',
        budgetText
      };
    }
  }

  const isRevisionPhrase = /\b(?:revised|updated|changed|increased|now)\b/.test(lower);
  const isUpperBoundOnly = /\b(?:up\s*to|upto|max|maximum|under|below)\b/.test(lower);

  if (isRevisionPhrase) {
    const withoutOldFrom = lower.replace(
      /(?:revised|updated|changed|increased)?\s*\bfrom\b\s*[^0-9]*\d+(?:\.\d+)?\s*(?:crores?|cr\b|lakhs?|lacs?|l\b|k\b|thousands?)?/gi,
      ' '
    );
    const remainingTokens = [...withoutOldFrom.matchAll(tokenRegex)]
      .map((m) => ({
        num: Number(m[1]),
        unit: (m[2] || lastExplicitUnit || '').toLowerCase()
      }))
      .map((t) => Math.round(t.num * unitMultiplier(t.unit)))
      .filter((v) => Number.isFinite(v) && v >= 10_000);

    const finalAmount = remainingTokens.length ? remainingTokens[remainingTokens.length - 1] : values[values.length - 1];
    return {
      budgetMin: null,
      budgetMax: finalAmount,
      budgetCurrency: 'INR',
      budgetText
    };
  }

  if (values.length === 1) {
    return {
      budgetMin: isUpperBoundOnly ? null : values[0],
      budgetMax: values[0],
      budgetCurrency: 'INR',
      budgetText
    };
  }

  const first = values[0];
  const last = values[values.length - 1];
  return {
    budgetMin: Math.min(first, last),
    budgetMax: Math.max(first, last),
    budgetCurrency: 'INR',
    budgetText
  };
}

/**
 * Assess whether a transcript is complete enough for reliable summary/sentiment extraction
 * without fabricating unrecorded turns or intent.
 */
export function assessTranscriptCompleteness({
  transcriptText = '',
  turns = [],
  callStatus = '',
  durationSeconds = 0,
  expectAsyncTranscript = false
} = {}) {
  const cleanText = String(transcriptText || '').trim();
  const status = String(callStatus || '').trim().toLowerCase();
  const turnList = Array.isArray(turns) ? turns : [];

  if (!cleanText) {
    const terminalNoConversation = ['missed', 'failed', 'no_answer', 'unanswered', 'busy', 'canceled', 'cancelled'].includes(status);
    const awaiting = ['queued', 'initiated', 'connected', 'active', 'in_progress', 'ringing', 'pending'].includes(status)
      || (!terminalNoConversation && expectAsyncTranscript && Number(durationSeconds || 0) > 5);
    return {
      transcriptStatus: awaiting ? 'pending_transcript' : 'unavailable',
      defaultAnalysisStatus: awaiting ? 'Pending Transcript' : 'Transcript Unavailable',
      usableForAnalysis: false,
      isPartial: false,
      reason: awaiting
        ? 'Call transcript has not been delivered yet. Retry sync once Sarvam finishes finalizing the transcript.'
        : 'No conversation transcript is available for this call.'
    };
  }

  const disconnectMarker = /\[(?:call disconnected|audio dropped|signal lost|inaudible|cut|dropped)\]/i.test(cleanText);
  const substantiveDomainSignal = /(farm|plot|budget|lakh|crore|rate|price|visit|bambora|udaipur|property|brochure|bigha|acre|gaj|sq|sq\.?\s*ft|callback|whatsapp|refer|verma|sharma|weekend|investment|retirement|don't call|do not call|mat call)/i.test(cleanText);

  let customerDialogueText = '';
  if (turnList.length > 0) {
    customerDialogueText = turnList
      .filter((t) => ['user', 'customer', 'caller'].includes(String(t?.speaker || t?.role || '').toLowerCase()))
      .map((t) => String(t?.text || '').trim())
      .join(' ')
      .trim();
  } else {
    const matchedLines = cleanText
      .split(/\r?\n/)
      .filter((line) => /^(?:Customer|User|Caller)\s*:/i.test(line.trim()))
      .map((line) => line.replace(/^(?:Customer|User|Caller)\s*:/i, '').trim())
      .join(' ')
      .trim();
    customerDialogueText = matchedLines || cleanText;
  }

  const strippedNoise = customerDialogueText
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\b(hello|hi|namaste|haan|yes|ok|okay|awaaz nahi aa rahi|voice not clear|network issue|cut rahi hai)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

  const hasCustomerSpeech = Boolean(customerDialogueText) && (strippedNoise.length >= 12 || substantiveDomainSignal);
  if (!hasCustomerSpeech || cleanText.length < 18) {
    return {
      transcriptStatus: cleanText.length > 0 ? 'partial' : 'unavailable',
      defaultAnalysisStatus: 'Transcript Unavailable',
      usableForAnalysis: false,
      isPartial: cleanText.length > 0,
      reason: 'Transcript is incomplete or dropped before customer shared any property requirements.'
    };
  }

  if (disconnectMarker || (turnList.length > 0 && turnList.length < 2 && !substantiveDomainSignal)) {
    return {
      transcriptStatus: 'partial',
      defaultAnalysisStatus: 'Summary Ready',
      usableForAnalysis: true,
      isPartial: true,
      reason: 'Partial transcript captured before call disconnected early.'
    };
  }

  return {
    transcriptStatus: 'available',
    defaultAnalysisStatus: 'Summary Ready',
    usableForAnalysis: true,
    isPartial: false,
    reason: ''
  };
}

function normalizeBuyingPurpose(rawPurpose, fallbackPurpose = 'not_discussed') {
  const map = {
    weekend_home: 'weekend_home',
    family_weekend: 'weekend_home',
    investment: 'investment',
    farming: 'farming',
    retirement: 'retirement',
    resale: 'resale',
    both: 'both',
    other: 'other',
    not_discussed: 'not_discussed',
    unknown: 'not_discussed'
  };
  return map[String(rawPurpose || '').toLowerCase()] || map[String(fallbackPurpose || '').toLowerCase()] || 'not_discussed';
}

export function deriveCallOutcomeLabel(sales = {}) {
  if (sales.doNotCall || sales.interestLevel === 'DO_NOT_CALL') return 'Requested Do Not Call';
  if (sales.interestLevel === 'NOT_INTERESTED') return 'Not Interested';
  if (sales.siteVisitRequested) return 'Site Visit Requested (Pending Confirmation)';
  if (sales.humanExecutiveRequested || sales.interestLevel === 'NEEDS_HUMAN') return 'Human Executive Follow-Up Needed';
  if (sales.callbackRequested) return 'Callback Requested';
  if (sales.brochureRequested) return 'Brochure / Info Requested';
  if (sales.interestLevel === 'HOT') return 'High Interest';
  if (sales.interestLevel === 'WARM') return 'Interested / Warm Enquiry';
  if (sales.interestLevel === 'COLD') return 'Low / Future Interest';
  return 'Call Logged';
}

export function derivePendingTeamActions(sales = {}, property = {}) {
  const actions = [];
  if (sales.doNotCall || sales.interestLevel === 'DO_NOT_CALL') {
    actions.push('Enforce Do Not Call immediately — suppress outbound calls, campaigns, and WhatsApp follow-ups');
    return actions;
  }
  if (sales.siteVisitRequested) {
    const slot = sales.preferredSiteVisitDateTime ? ` (${sales.preferredSiteVisitDateTime})` : '';
    actions.push(`Verify and confirm site visit${slot} — pending team confirmation (never auto-confirmed)`);
  }
  if (sales.callbackRequested) {
    const slot = sales.preferredCallbackDateTime ? ` (${sales.preferredCallbackDateTime})` : '';
    actions.push(`Schedule sales executive callback${slot}`);
  }
  if (sales.humanExecutiveRequested || sales.interestLevel === 'NEEDS_HUMAN') {
    actions.push('Assign senior advisor for human executive follow-up');
  }
  if (sales.brochureRequested) {
    actions.push(
      sales.whatsappConsent
        ? 'Share verified Bambora Farms brochure via WhatsApp (consent recorded — manual/API send pending)'
        : 'Confirm customer WhatsApp/email consent before sending Bambora Farms brochure'
    );
  }
  if (property.rateQuoted && property.rateSource === 'Customer') {
    actions.push('Confirm official pricing expectations with sales advisor before sharing rate sheet');
  }
  return [...new Set(actions)];
}

/**
 * Construct canonical separated Customer / Property / Sales structure with strict anti-hallucination guarantees.
 */
export function buildStructuredLeadData({
  analysis = null,
  customer = null,
  lead = null,
  call = null,
  transcriptAssessment = { usableForAnalysis: true, isPartial: false }
} = {}) {
  const usable = Boolean(transcriptAssessment?.usableForAnalysis);
  const src = usable && analysis && typeof analysis === 'object' ? analysis : {};

  const customerName = cleanNullishText(src.customer_name, 120)
    || (customer?.name && !customer.name.startsWith('Caller ') && customer.name !== 'Unknown Caller' ? customer.name : null)
    || (lead?.name && !lead.name.startsWith('Caller ') ? lead.name : null);

  const phone = cleanNullishText(
    call?.userPhoneNumber || src.from_number || customer?.phone || lead?.phone || '',
    40
  );

  // STRICT SEPARATION: customerLocation NEVER auto-copied from property location and vice versa
  const customerLocation = usable ? cleanNullishText(src.customer_location, 150) : null;
  const preferredPropertyLocation = usable
    ? cleanNullishText(src.preferred_property_location ?? src.preferred_location, 160)
    : null;

  const existingOrNewCustomer = usable
    ? (['existing', 'new', 'unknown'].includes(src.existing_or_new_customer)
        ? src.existing_or_new_customer
        : (customer && Number(customer.totalCalls || 0) > 1 ? 'existing' : 'unknown'))
    : 'unknown';

  const preferredLanguage = usable ? cleanNullishText(src.preferred_language, 60) : null;

  // STRICT SEPARATION: budget vs rateQuoted
  const parsedBudget = usable ? parseIndianBudgetRange(src.budget) : {
    budgetMin: null,
    budgetMax: null,
    budgetCurrency: null,
    budgetText: null
  };

  let rateQuoted = usable ? cleanNullishText(src.rate_quoted, 120) : null;
  const rateUnit = usable ? cleanNullishText(src.rate_unit, 60) : null;
  let rateSource = usable && ['Customer', 'Agent', 'Verified Listing'].includes(src.rate_source)
    ? src.rate_source
    : null;
  if (!rateQuoted) rateSource = null;

  // STRICT SEPARATION: referredBy/referralSource vs propertyReferenceId
  let referredBy = usable ? cleanNullishText(src.referred_by, 140) : null;
  const referralSource = usable ? cleanNullishText(src.referral_source, 160) : null;
  let propertyReferenceId = usable ? cleanNullishText(src.property_reference_id, 120) : null;
  if (referredBy && propertyReferenceId && referredBy.toLowerCase() === propertyReferenceId.toLowerCase()) {
    propertyReferenceId = null;
  }

  const propertyType = usable
    ? cleanNullishText(src.property_type ?? src.preferred_property, 160)
    : null;
  const requiredPlotSize = usable ? cleanNullishText(src.required_plot_size, 120) : null;
  const buyingPurpose = usable ? normalizeBuyingPurpose(src.buying_purpose, src.purpose) : 'not_discussed';
  const purchaseTimeline = usable ? cleanNullishText(src.purchase_timeline, 120) : null;
  const amenitiesOrFeaturesRequested = usable ? cleanStringList(src.amenities_requested, 8) : [];

  const doNotCall = usable && (src.do_not_call === true || src.interest_level === 'DO_NOT_CALL');
  const rawInterest = doNotCall
    ? 'DO_NOT_CALL'
    : (['HOT', 'WARM', 'COLD', 'NOT_INTERESTED', 'DO_NOT_CALL', 'NEEDS_HUMAN', 'UNKNOWN'].includes(src.interest_level)
        ? src.interest_level
        : 'UNKNOWN');
  const interestLevel = usable ? rawInterest : 'UNKNOWN';

  const sentiment = usable && ['Positive', 'Neutral', 'Skeptical', 'Concerned', 'Negative'].includes(src.sentiment)
    ? src.sentiment
    : 'Unavailable';

  const objections = usable ? cleanStringList(src.objections, 8) : [];
  const questionsAsked = usable ? cleanStringList(src.questions_asked, 8) : [];
  const siteVisitRequested = Boolean(usable && !doNotCall && src.site_visit_requested === true);
  const preferredSiteVisitDateTime = siteVisitRequested ? cleanNullishText(src.preferred_visit_time, 180) : null;
  const callbackRequested = Boolean(usable && !doNotCall && src.callback_requested === true);
  const preferredCallbackDateTime = callbackRequested ? cleanNullishText(src.preferred_callback_time, 180) : null;
  const whatsappConsent = Boolean(usable && !doNotCall && src.whatsapp_consent === true);
  const brochureRequested = Boolean(usable && !doNotCall && src.brochure_requested === true);
  const humanExecutiveRequested = Boolean(
    usable && !doNotCall && (src.human_followup_required === true || interestLevel === 'NEEDS_HUMAN')
  );

  const structuredProperty = {
    propertyType,
    preferredPropertyLocation,
    requiredPlotSize,
    buyingPurpose,
    budgetMin: parsedBudget.budgetMin,
    budgetMax: parsedBudget.budgetMax,
    budgetCurrency: parsedBudget.budgetCurrency,
    budgetText: parsedBudget.budgetText,
    rateQuoted,
    rateUnit,
    rateSource,
    purchaseTimeline,
    referralSource,
    referredBy,
    propertyReferenceId,
    amenitiesOrFeaturesRequested
  };

  const baseSales = {
    interestLevel,
    sentiment,
    objections,
    questionsAsked,
    siteVisitRequested,
    preferredSiteVisitDateTime,
    siteVisitConfirmed: false,
    callbackRequested,
    preferredCallbackDateTime,
    whatsappConsent,
    brochureRequested,
    humanExecutiveRequested,
    doNotCall,
    callOutcome: usable ? (cleanNullishText(src.call_outcome, 160) || '') : 'Transcript Unavailable / Incomplete'
  };

  if (!baseSales.callOutcome) {
    baseSales.callOutcome = deriveCallOutcomeLabel(baseSales);
  }

  const nextActions = usable
    ? cleanStringList(
        Array.isArray(src.next_actions) && src.next_actions.length
          ? src.next_actions
          : (src.next_action ? [src.next_action] : []),
        6
      )
    : ['Verify call audio/transcript availability manually before follow-up'];

  const derivedTeamActions = usable
    ? derivePendingTeamActions(baseSales, structuredProperty)
    : ['Review missing or incomplete transcript in Call Details'];
  const explicitTeamActions = usable ? cleanStringList(src.pending_team_actions, 6) : [];
  const pendingTeamActions = [...new Set([...derivedTeamActions, ...explicitTeamActions])].slice(0, 8);

  return {
    customer: {
      customerName,
      phone,
      customerLocation,
      existingOrNewCustomer,
      preferredLanguage
    },
    property: structuredProperty,
    sales: {
      ...baseSales,
      nextActions: nextActions.length ? nextActions : ['Human advisor review'],
      pendingTeamActions
    }
  };
}

/**
 * Sync structured call summary data back into Customer, Lead, CallRecord, and Appointment
 * strictly idempotently (no duplicate customers, leads, calls, or appointments).
 */
export async function applySafeFollowupAutomation({
  store,
  call,
  summaryDoc,
  structuredLeadData,
  customer: existingCustomer = null,
  lead: existingLead = null,
  forceOverwriteLeadFields = false
} = {}) {
  const { customer: cData = {}, property: pData = {}, sales: sData = {} } = structuredLeadData || {};
  const doNotCall = Boolean(sData.doNotCall || sData.interestLevel === 'DO_NOT_CALL');
  const phone = cData.phone || call?.userPhoneNumber || '';
  const normalizedPhone = normalizePhoneNumber(phone);

  let customer = existingCustomer;
  if (!customer && call?.customerId) customer = await store.getCustomer(call.customerId);
  if (!customer && normalizedPhone) customer = await store.findCustomerByPhone(normalizedPhone);

  if (normalizedPhone) {
    customer = await store.upsertCustomerByPhone(normalizedPhone, {
      phone: normalizedPhone,
      name: cData.customerName || undefined,
      city: forceOverwriteLeadFields ? (cData.customerLocation || '') : (cData.customerLocation || undefined),
      preferredLocation: forceOverwriteLeadFields
        ? (pData.preferredPropertyLocation || '')
        : (pData.preferredPropertyLocation || undefined),
      preferredPropertyLocation: forceOverwriteLeadFields
        ? (pData.preferredPropertyLocation || '')
        : (pData.preferredPropertyLocation || undefined),
      budget: forceOverwriteLeadFields ? (pData.budgetText || '') : (pData.budgetText || undefined),
      budgetMin: pData.budgetMin ?? undefined,
      budgetMax: pData.budgetMax ?? undefined,
      budgetCurrency: pData.budgetCurrency || 'INR',
      propertyInterest: forceOverwriteLeadFields ? (pData.propertyType || '') : (pData.propertyType || undefined),
      requiredPlotSize: pData.requiredPlotSize || undefined,
      buyingPurpose: pData.buyingPurpose && pData.buyingPurpose !== 'not_discussed' ? pData.buyingPurpose : undefined,
      referralSource: pData.referralSource || undefined,
      referredBy: pData.referredBy || undefined,
      propertyReferenceId: pData.propertyReferenceId || undefined,
      existingOrNewCustomer: cData.existingOrNewCustomer !== 'unknown' ? cData.existingOrNewCustomer : undefined,
      preferredLanguage: cData.preferredLanguage || undefined,
      brochureRequested: doNotCall ? false : Boolean(sData.brochureRequested || customer?.brochureRequested),
      lastSummaryId: summaryDoc?.summaryId || undefined,
      objections: sData.objections || [],
      classification: doNotCall
        ? 'DO_NOT_CALL'
        : (sData.interestLevel && sData.interestLevel !== 'UNKNOWN' ? sData.interestLevel : undefined),
      whatsappConsent: doNotCall ? false : Boolean(sData.whatsappConsent || customer?.whatsappConsent),
      doNotCall: doNotCall || Boolean(customer?.doNotCall),
      isSample: Boolean(call?.isSample)
    });
  }

  let lead = existingLead;
  if (!lead && call?.leadId) lead = await store.getLead(call.leadId);
  if (!lead && customer?.leadId) lead = await store.getLead(customer.leadId);
  if (!lead && normalizedPhone) lead = await store.findLeadByPhone(normalizedPhone);

  const followUpStatus = doNotCall
    ? 'none'
    : (sData.siteVisitRequested || sData.callbackRequested || sData.humanExecutiveRequested || sData.brochureRequested
        ? 'pending'
        : (lead?.followUpStatus || 'none'));

  if (lead) {
    const patch = {
      customerId: customer?.customerId || lead.customerId || '',
      normalizedPhone: normalizedPhone || lead.normalizedPhone || '',
      lastSummaryId: summaryDoc?.summaryId || lead.lastSummaryId || '',
      summaryStatus: summaryDoc?.analysisStatus || lead.summaryStatus || '',
      sentiment: sData.sentiment || lead.sentiment || '',
      callOutcome: sData.callOutcome || lead.callOutcome || '',
      nextActions: sData.nextActions?.length ? sData.nextActions : (lead.nextActions || []),
      pendingTeamActions: sData.pendingTeamActions?.length ? sData.pendingTeamActions : (lead.pendingTeamActions || []),
      objections: [...new Set([...(lead.objections || []), ...(sData.objections || [])])],
      classification: doNotCall
        ? 'DO_NOT_CALL'
        : (sData.interestLevel && sData.interestLevel !== 'UNKNOWN' ? sData.interestLevel : lead.classification),
      doNotCall: doNotCall || Boolean(lead.doNotCall),
      whatsappConsent: doNotCall ? false : Boolean(sData.whatsappConsent || lead.whatsappConsent),
      siteVisitRequested: doNotCall ? false : Boolean(sData.siteVisitRequested || lead.siteVisitRequested),
      siteVisitConfirmed: false,
      brochureRequested: doNotCall ? false : Boolean(sData.brochureRequested || lead.brochureRequested),
      humanExecutiveRequested: doNotCall ? false : Boolean(sData.humanExecutiveRequested || lead.humanExecutiveRequested),
      followUpStatus
    };
    if (cData.customerName) patch.name = cData.customerName;
    if (forceOverwriteLeadFields || cData.customerLocation) patch.city = cData.customerLocation || '';
    if (forceOverwriteLeadFields || pData.preferredPropertyLocation) {
      patch.preferredPropertyLocation = pData.preferredPropertyLocation || '';
      patch.preferredLocation = pData.preferredPropertyLocation || '';
    }
    if (forceOverwriteLeadFields || pData.propertyType) {
      patch.propertyType = pData.propertyType || '';
      patch.propertyInterest = pData.propertyType || '';
    }
    if (forceOverwriteLeadFields || pData.budgetText) {
      patch.budget = pData.budgetText || '';
      patch.budgetMin = pData.budgetMin ?? null;
      patch.budgetMax = pData.budgetMax ?? null;
      patch.budgetCurrency = pData.budgetCurrency || 'INR';
    }
    if (forceOverwriteLeadFields || pData.rateQuoted) {
      patch.rateQuoted = pData.rateQuoted || '';
      patch.rateUnit = pData.rateUnit || '';
      patch.rateSource = pData.rateSource || '';
    }
    if (forceOverwriteLeadFields || pData.requiredPlotSize) patch.requiredPlotSize = pData.requiredPlotSize || '';
    if (forceOverwriteLeadFields || (pData.buyingPurpose && pData.buyingPurpose !== 'not_discussed')) {
      patch.buyingPurpose = pData.buyingPurpose || '';
    }
    if (forceOverwriteLeadFields || pData.purchaseTimeline) patch.purchaseTimeline = pData.purchaseTimeline || '';
    if (forceOverwriteLeadFields || pData.referralSource) patch.referralSource = pData.referralSource || '';
    if (forceOverwriteLeadFields || pData.referredBy) patch.referredBy = pData.referredBy || '';
    if (forceOverwriteLeadFields || pData.propertyReferenceId) patch.propertyReferenceId = pData.propertyReferenceId || '';
    if (sData.preferredCallbackDateTime) patch.callbackTime = sData.preferredCallbackDateTime;
    if (sData.preferredSiteVisitDateTime) patch.preferredVisitTime = sData.preferredSiteVisitDateTime;
    if (summaryDoc?.summaryText && summaryDoc?.analysisStatus === 'Summary Ready') {
      patch.requirementSummary = summaryDoc.summaryText;
    }

    lead = await store.updateLead(lead.leadId, patch);
  } else if (cData.customerName || normalizedPhone || (sData.interestLevel && sData.interestLevel !== 'UNKNOWN')) {
    lead = await store.createLead({
      customerId: customer?.customerId || '',
      normalizedPhone,
      name: cData.customerName || customer?.name || (normalizedPhone ? `Caller ${normalizedPhone.slice(-4)}` : 'Bambora Farms Caller'),
      phone: normalizedPhone || phone,
      city: cData.customerLocation || '',
      preferredLocation: pData.preferredPropertyLocation || '',
      preferredPropertyLocation: pData.preferredPropertyLocation || '',
      propertyInterest: pData.propertyType || 'Bambora Farms',
      propertyType: pData.propertyType || '',
      project: 'Bambora Farms',
      budget: pData.budgetText || '',
      budgetMin: pData.budgetMin ?? null,
      budgetMax: pData.budgetMax ?? null,
      budgetCurrency: pData.budgetCurrency || 'INR',
      rateQuoted: pData.rateQuoted || '',
      rateUnit: pData.rateUnit || '',
      rateSource: pData.rateSource || '',
      requiredPlotSize: pData.requiredPlotSize || '',
      buyingPurpose: pData.buyingPurpose && pData.buyingPurpose !== 'not_discussed' ? pData.buyingPurpose : '',
      purchaseTimeline: pData.purchaseTimeline || '',
      referralSource: pData.referralSource || '',
      referredBy: pData.referredBy || '',
      propertyReferenceId: pData.propertyReferenceId || '',
      existingOrNewCustomer: cData.existingOrNewCustomer || 'unknown',
      preferredLanguage: cData.preferredLanguage || '',
      requirementSummary: summaryDoc?.summaryText || '',
      objections: sData.objections || [],
      leadSource: call?.source || (call?.direction === 'outbound' ? 'outbound_call' : 'inbound_call'),
      classification: doNotCall ? 'DO_NOT_CALL' : (sData.interestLevel === 'UNKNOWN' ? 'WARM' : sData.interestLevel),
      callDirection: call?.direction || 'inbound',
      lastCallDurationSeconds: call?.durationSeconds || 0,
      lastCallTranscript: summaryDoc?.transcript || '',
      lastInteractionId: call?.interactionId || '',
      followUpStatus,
      callbackTime: sData.preferredCallbackDateTime || '',
      siteVisitRequested: !doNotCall && Boolean(sData.siteVisitRequested),
      siteVisitConfirmed: false,
      preferredVisitTime: sData.preferredSiteVisitDateTime || '',
      whatsappConsent: !doNotCall && Boolean(sData.whatsappConsent),
      brochureRequested: !doNotCall && Boolean(sData.brochureRequested),
      humanExecutiveRequested: !doNotCall && Boolean(sData.humanExecutiveRequested),
      doNotCall,
      sentiment: sData.sentiment || '',
      callOutcome: sData.callOutcome || '',
      nextActions: sData.nextActions || [],
      pendingTeamActions: sData.pendingTeamActions || [],
      summaryStatus: summaryDoc?.analysisStatus || '',
      lastSummaryId: summaryDoc?.summaryId || '',
      consentBasis: doNotCall ? 'Customer opted out' : 'Call summary extraction',
      isSample: Boolean(call?.isSample)
    });
  }

  if (lead?.leadId && customer?.customerId && customer.leadId !== lead.leadId) {
    customer = await store.upsertCustomerByPhone(customer.normalizedPhone, { leadId: lead.leadId });
  }

  // Create unconfirmed site visit appointment idempotently if requested and not DNC
  let appointment = null;
  if (sData.siteVisitRequested && !doNotCall && call?.callId) {
    const existingAppointments = await store.listAppointments();
    appointment = existingAppointments.find(
      (a) => a.sourceCallId === call.callId || (call.interactionId && a.sourceInteractionId === call.interactionId)
    ) || null;
    if (!appointment) {
      appointment = await store.createAppointment({
        customerId: customer?.customerId || '',
        leadId: lead?.leadId || '',
        leadName: lead?.name || customer?.name || cData.customerName || 'Bambora Farms Enquiry',
        leadPhone: normalizedPhone || phone,
        project: 'Bambora Farms',
        requestedTime: sData.preferredSiteVisitDateTime || 'Time to be confirmed by sales coordinator',
        confirmedTime: '',
        status: 'pending_verification',
        siteVisitConfirmed: false,
        sourceCallId: call.callId,
        sourceInteractionId: call.interactionId || '',
        notes: 'Logged automatically from Call Summary extraction. Pending human coordinator confirmation.',
        isSample: Boolean(call?.isSample)
      });
    }
  }

  if (call?.callId) {
    await store.recordOrUpdateCall({
      callId: call.callId,
      customerId: customer?.customerId || call.customerId || '',
      leadId: lead?.leadId || call.leadId || '',
      summaryId: summaryDoc?.summaryId || '',
      summaryStatus: summaryDoc?.analysisStatus || '',
      transcriptStatus: summaryDoc?.transcriptStatus || '',
      sentiment: sData.sentiment || 'Unavailable',
      callOutcome: sData.callOutcome || '',
      brochureRequested: Boolean(sData.brochureRequested),
      humanExecutiveRequested: Boolean(sData.humanExecutiveRequested),
      aiSummary: summaryDoc?.summaryText || call.aiSummary || '',
      objections: sData.objections || call.objections || [],
      interestClassification: sData.interestLevel || call.interestClassification || 'UNKNOWN'
    });
  }

  return { customer, lead, appointment };
}

/**
 * End-to-end idempotent Call Summary + Lead Extraction orchestrator.
 */
export async function generateAndPersistCallSummary({
  config = {},
  store,
  call,
  customer = null,
  lead = null,
  transcriptText = '',
  turns = [],
  precomputedAnalysis = null,
  mode = 'auto',
  webhookTarget = 'production',
  source = 'sarvam_direct',
  isRegenerate = false,
  expectAsyncTranscript = false,
  allowPrecomputedWithoutTranscript = false
} = {}) {
  const callId = call?.callId;
  if (!callId) throw new Error('call.callId is required for call summary generation.');

  const existingSummary = await store.getCallSummaryByCallId(callId);
  const resolvedTurns = Array.isArray(turns) && turns.length
    ? turns
    : (Array.isArray(call?.transcriptTurns) ? call.transcriptTurns : []);
  const resolvedTranscript = String(
    transcriptText
      || call?.transcriptText
      || resolvedTurns.map((t) => `${t.speaker === 'assistant' ? 'AI Agent' : 'Customer'}: ${t.text}`).join('\n')
  ).trim();

  const rawAssessment = assessTranscriptCompleteness({
    transcriptText: resolvedTranscript,
    turns: resolvedTurns,
    callStatus: call?.status,
    durationSeconds: call?.durationSeconds,
    expectAsyncTranscript
  });

  // Allow verified external analyzer callbacks (e.g. authenticated n8n Sarvam callback)
  // that return pre-extracted structured analysis without attaching raw transcript text.
  const hasTrustedExternalAnalysis = Boolean(
    allowPrecomputedWithoutTranscript
    && precomputedAnalysis
    && typeof precomputedAnalysis === 'object'
    && !precomputedAnalysis.transcript_unavailable
    && precomputedAnalysis.status !== 'transcript_unavailable'
    && precomputedAnalysis.analysis_status !== 'Transcript Unavailable'
    && (precomputedAnalysis.summary || precomputedAnalysis.interest_level || precomputedAnalysis.site_visit_requested)
  );
  const assessment = hasTrustedExternalAnalysis && !rawAssessment.usableForAnalysis
    ? {
        ...rawAssessment,
        usableForAnalysis: true,
        isPartial: false,
        defaultAnalysisStatus: 'Summary Ready'
      }
    : rawAssessment;

  const retryCount = isRegenerate ? Number(existingSummary?.retryCount || 0) + 1 : Number(existingSummary?.retryCount || 0);

  if (!assessment.usableForAnalysis) {
    const structuredLeadData = buildStructuredLeadData({
      analysis: precomputedAnalysis,
      customer,
      lead,
      call,
      transcriptAssessment: assessment
    });
    const summaryText = assessment.reason || 'No conversation transcript available.';
    const summaryDoc = await store.upsertCallSummary({
      callId,
      interactionId: call?.interactionId || '',
      customerId: customer?.customerId || call?.customerId || '',
      leadId: lead?.leadId || call?.leadId || '',
      transcript: resolvedTranscript,
      transcriptTurns: resolvedTurns,
      transcriptStatus: assessment.transcriptStatus,
      summaryText,
      originalAiOutput: {
        summaryText,
        interestLevel: structuredLeadData.sales.interestLevel,
        sentiment: structuredLeadData.sales.sentiment,
        callOutcome: structuredLeadData.sales.callOutcome,
        objections: [],
        nextActions: structuredLeadData.sales.nextActions,
        pendingTeamActions: structuredLeadData.sales.pendingTeamActions,
        structuredLeadData
      },
      structuredLeadData,
      adminEdited: false,
      interestLevel: structuredLeadData.sales.interestLevel,
      sentiment: structuredLeadData.sales.sentiment,
      callOutcome: structuredLeadData.sales.callOutcome,
      objections: [],
      questionsAsked: [],
      nextActions: structuredLeadData.sales.nextActions,
      pendingTeamActions: structuredLeadData.sales.pendingTeamActions,
      analysisStatus: assessment.defaultAnalysisStatus,
      analysisSource: source,
      modelVersion: 'none',
      lastError: '',
      retryCount,
      analyzedAt: new Date().toISOString(),
      isSample: Boolean(call?.isSample)
    });

    const crmSync = await applySafeFollowupAutomation({
      store,
      call,
      summaryDoc,
      structuredLeadData,
      customer,
      lead
    });

    return {
      ok: true,
      summary: summaryDoc,
      structuredLeadData,
      analysis: precomputedAnalysis,
      customer: crmSync.customer,
      lead: crmSync.lead,
      appointment: crmSync.appointment,
      n8nDispatched: false,
      n8nStatus: 'skipped_unavailable'
    };
  }

  await store.upsertCallSummary({
    callId,
    interactionId: call?.interactionId || '',
    customerId: customer?.customerId || call?.customerId || '',
    leadId: lead?.leadId || call?.leadId || '',
    transcript: resolvedTranscript,
    transcriptTurns: resolvedTurns,
    transcriptStatus: assessment.transcriptStatus,
    analysisStatus: 'Processing',
    analysisSource: source,
    retryCount,
    lastError: '',
    isSample: Boolean(call?.isSample)
  });

  let rawAnalysis = precomputedAnalysis || null;
  let usedSource = precomputedAnalysis ? source : '';
  let modelVersion = precomputedAnalysis?.status === 'n8n' ? 'n8n-sarvam' : (config?.sarvamAnalysisModel || 'sarvam-105b-conversations');
  let n8nDispatched = false;
  let n8nStatus = 'not_sent';
  let failureMessage = '';

  const targetUrl = webhookTarget === 'test' ? config?.n8nWebhookTestUrl : config?.n8nWebhookUrl;
  if (!rawAnalysis && mode !== 'direct' && targetUrl) {
    const n8nRes = await dispatchN8nWebhook({
      config,
      url: targetUrl,
      eventType: 'call.completed',
      payload: {
        call_id: callId,
        interaction_id: call?.interactionId || '',
        direction: call?.direction || 'inbound',
        duration_seconds: call?.durationSeconds || 0,
        from_number: call?.userPhoneNumber || '',
        to_number: call?.agentPhoneNumber || '',
        transcript: resolvedTranscript
      }
    });
    n8nDispatched = Boolean(n8nRes.dispatched);
    n8nStatus = n8nRes.status || 'failed';
    if (n8nRes.ok && n8nRes.data && typeof n8nRes.data === 'object') {
      rawAnalysis = parseM2WLeadAnalysis(JSON.stringify(n8nRes.data), {
        call_id: callId,
        direction: call?.direction || 'inbound',
        duration_seconds: call?.durationSeconds || 0,
        from_number: call?.userPhoneNumber || '',
        to_number: call?.agentPhoneNumber || ''
      });
      usedSource = 'n8n_sarvam';
      modelVersion = n8nRes.data.model_version || 'n8n-sarvam-105b';
    } else if (mode === 'n8n') {
      failureMessage = n8nRes.error || 'n8n Call Analysis workflow did not return a valid summary.';
    }
  }

  if (!rawAnalysis && mode !== 'n8n') {
    if (!config?.sarvamApiKey) {
      failureMessage = failureMessage || 'SARVAM_API_KEY is missing for direct AI call summary generation.';
    } else {
      try {
        rawAnalysis = await analyzeTranscriptWithSarvam({
          apiKey: config.sarvamApiKey,
          model: config.sarvamAnalysisModel || 'sarvam-105b-conversations',
          transcript: resolvedTranscript,
          direction: call?.direction || 'inbound',
          call_id: callId,
          duration_seconds: call?.durationSeconds || 0,
          from_number: call?.userPhoneNumber || '',
          to_number: call?.agentPhoneNumber || ''
        });
        usedSource = 'sarvam_direct';
        modelVersion = config.sarvamAnalysisModel || 'sarvam-105b-conversations';
      } catch (err) {
        failureMessage = err?.message || 'Sarvam summary analysis failed.';
      }
    }
  }

  if (!rawAnalysis) {
    const errMsg = failureMessage || 'Call analysis failed.';
    const failedSummary = await store.upsertCallSummary({
      callId,
      interactionId: call?.interactionId || '',
      customerId: customer?.customerId || call?.customerId || '',
      leadId: lead?.leadId || call?.leadId || '',
      transcript: resolvedTranscript,
      transcriptTurns: resolvedTurns,
      transcriptStatus: assessment.transcriptStatus,
      analysisStatus: 'Analysis Failed',
      analysisSource: usedSource || mode,
      modelVersion,
      lastError: errMsg,
      retryCount,
      isSample: Boolean(call?.isSample)
    });
    await store.recordOrUpdateCall({
      callId,
      summaryId: failedSummary.summaryId,
      summaryStatus: 'Analysis Failed',
      transcriptStatus: assessment.transcriptStatus
    });
    await store.createCallEvent({
      callId,
      interactionId: call?.interactionId || '',
      customerId: customer?.customerId || call?.customerId || '',
      eventType: 'call_summary_failed',
      source: usedSource || mode,
      status: 'failed',
      lastError: errMsg
    });
    return {
      ok: false,
      error: errMsg,
      summary: failedSummary,
      n8nDispatched,
      n8nStatus
    };
  }

  const structuredLeadData = buildStructuredLeadData({
    analysis: rawAnalysis,
    customer,
    lead,
    call,
    transcriptAssessment: assessment
  });

  const baseSummary = cleanNullishText(rawAnalysis.summary, 2000) || 'Call completed and transcript analyzed.';
  const summaryText = assessment.isPartial && !/partial|disconnect|incomplete/i.test(baseSummary)
    ? `Partial transcript captured — ${baseSummary}`
    : baseSummary;

  const originalSnapshot = {
    summaryText,
    interestLevel: structuredLeadData.sales.interestLevel,
    sentiment: structuredLeadData.sales.sentiment,
    callOutcome: structuredLeadData.sales.callOutcome,
    objections: structuredLeadData.sales.objections,
    nextActions: structuredLeadData.sales.nextActions,
    pendingTeamActions: structuredLeadData.sales.pendingTeamActions,
    structuredLeadData: structuredClone(structuredLeadData)
  };

  const summaryDoc = await store.upsertCallSummary({
    callId,
    interactionId: call?.interactionId || '',
    customerId: customer?.customerId || call?.customerId || '',
    leadId: lead?.leadId || call?.leadId || '',
    transcript: resolvedTranscript,
    transcriptTurns: resolvedTurns,
    transcriptStatus: assessment.transcriptStatus,
    summaryText,
    originalAiOutput: originalSnapshot,
    structuredLeadData,
    adminEdited: false,
    interestLevel: structuredLeadData.sales.interestLevel,
    sentiment: structuredLeadData.sales.sentiment,
    callOutcome: structuredLeadData.sales.callOutcome,
    objections: structuredLeadData.sales.objections,
    questionsAsked: structuredLeadData.sales.questionsAsked,
    nextActions: structuredLeadData.sales.nextActions,
    pendingTeamActions: structuredLeadData.sales.pendingTeamActions,
    analysisStatus: 'Summary Ready',
    analysisSource: usedSource || source,
    modelVersion,
    lastError: '',
    retryCount,
    analyzedAt: new Date().toISOString(),
    isSample: Boolean(call?.isSample)
  });

  const crmSync = await applySafeFollowupAutomation({
    store,
    call,
    summaryDoc,
    structuredLeadData,
    customer,
    lead
  });

  // Update summaryDoc customerId/leadId if newly created during CRM sync
  if ((crmSync.customer?.customerId && summaryDoc.customerId !== crmSync.customer.customerId)
      || (crmSync.lead?.leadId && summaryDoc.leadId !== crmSync.lead.leadId)) {
    await store.upsertCallSummary({
      callId,
      customerId: crmSync.customer?.customerId || summaryDoc.customerId || '',
      leadId: crmSync.lead?.leadId || summaryDoc.leadId || ''
    });
  }

  await store.createCallEvent({
    callId,
    interactionId: call?.interactionId || '',
    customerId: crmSync.customer?.customerId || customer?.customerId || '',
    eventType: isRegenerate ? 'call_summary_regenerated' : 'call_summary_generated',
    source: usedSource || source,
    status: 'processed',
    metadata: {
      summaryId: summaryDoc.summaryId,
      analysisStatus: summaryDoc.analysisStatus,
      interestLevel: summaryDoc.interestLevel,
      appointmentCreated: Boolean(crmSync.appointment),
      doNotCall: Boolean(structuredLeadData.sales.doNotCall)
    }
  });

  return {
    ok: true,
    summary: await store.getCallSummaryByCallId(callId),
    structuredLeadData,
    analysis: rawAnalysis,
    customer: crmSync.customer,
    lead: crmSync.lead,
    appointment: crmSync.appointment,
    n8nDispatched,
    n8nStatus
  };
}

export function maskCallSummaryForRole(summary, role = 'agent') {
  if (!summary) return null;
  if (role === 'admin' || role === 'manager') return summary;
  const clone = structuredClone(summary);
  if (clone.structuredLeadData?.customer?.phone) {
    clone.structuredLeadData.customer.phone = maskPhoneForRole(clone.structuredLeadData.customer.phone, role);
  }
  if (clone.originalAiOutput?.structuredLeadData?.customer?.phone) {
    clone.originalAiOutput.structuredLeadData.customer.phone = maskPhoneForRole(
      clone.originalAiOutput.structuredLeadData.customer.phone,
      role
    );
  }
  return clone;
}
