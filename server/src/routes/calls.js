import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import {
  analyzeCallSchema,
  endBrowserCallSchema,
  regenerateCallSummarySchema,
  summaryCorrectionSchema,
  ttsRequestSchema
} from '../validation/schemas.js';
import { analyzeTranscriptWithSarvam, synthesizeSpeechRest } from '../services/sarvam.js';
import { applyCallAnalysisToCrm, dispatchN8nWebhook } from '../services/n8n.js';
import {
  applySafeFollowupAutomation,
  buildStructuredLeadData,
  deriveCallOutcomeLabel,
  derivePendingTeamActions,
  generateAndPersistCallSummary,
  maskCallSummaryForRole,
  parseIndianBudgetRange
} from '../services/callSummary.js';
import { fetchSamvaadTranscript, normalizeSamvaadTranscript } from '../services/samvaad.js';
import { generateCallImprovementProposal } from '../services/learning.js';
import { maskTransferRecordForRole } from '../services/callTransfer.js';
import { maskPhoneForRole } from '../utils/phone.js';
import { normalizePronunciationsMap, resolveAgentPronunciations } from '../utils/pronunciations.js';

function maskCallPhonesForRole(call, role) {
  if (!call) return call;
  return {
    ...call,
    userPhoneNumber: maskPhoneForRole(call.userPhoneNumber, role),
    agentPhoneNumber: maskPhoneForRole(call.agentPhoneNumber, role),
    normalizedPhone: maskPhoneForRole(call.normalizedPhone, role),
    callerNumber: maskPhoneForRole(call.callerNumber, role),
    calleeNumber: maskPhoneForRole(call.calleeNumber, role),
    transferDestination: call.transferDestination ? maskPhoneForRole(call.transferDestination, role) : ''
  };
}

export function createCallsRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);

  router.get('/', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const rawCalls = await store.listCalls({
      direction: req.query.direction ? String(req.query.direction) : undefined,
      status: req.query.status ? String(req.query.status) : undefined,
      channel: req.query.channel ? String(req.query.channel) : undefined,
      classification: req.query.classification ? String(req.query.classification) : undefined,
      preset: req.query.preset ? String(req.query.preset) : undefined,
      transferredOnly: req.query.transferredOnly === 'true' || req.query.transferred === 'true',
      transferStatus: req.query.transferStatus ? String(req.query.transferStatus) : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom) : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo) : undefined,
      q: req.query.q ? String(req.query.q) : undefined
    });
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const limit = Math.max(0, Math.min(200, Number(req.query.limit || 0) || 0));
    const allSummaries = await store.listCallSummaries();
    const summaryMap = new Map(allSummaries.map((s) => [s.callId, s]));
    const enriched = rawCalls.map((c) => {
      const s = summaryMap.get(c.callId);
      const maskedCall = maskCallPhonesForRole(c, role);
      const hasUsableText = Boolean(String(c.transcriptText || '').trim()) || (Array.isArray(c.transcriptTurns) && c.transcriptTurns.length > 0);
      return {
        ...maskedCall,
        summaryId: s?.summaryId || c.summaryId || '',
        summaryStatus: s?.analysisStatus || c.summaryStatus || (hasUsableText && c.aiSummary ? 'Summary Ready' : 'Transcript Unavailable'),
        transcriptStatus: s?.transcriptStatus || c.transcriptStatus || (hasUsableText ? 'available' : 'unavailable'),
        sentiment: s?.sentiment || c.sentiment || 'Unavailable',
        callOutcome: s?.callOutcome || c.callOutcome || '',
        aiSummary: s?.summaryText || c.aiSummary || '',
        adminEdited: Boolean(s?.adminEdited)
      };
    });
    const total = enriched.length;
    const calls = limit > 0 ? enriched.slice((page - 1) * limit, page * limit) : enriched;
    res.json({ calls, total, page, limit: limit || total });
  });

  router.get('/:id', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const call = await store.getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call record not found.' });
    const [lead, customer, transcript, recording, events, appointments, transfer, callSummary] = await Promise.all([
      call.leadId ? store.getLead(call.leadId) : Promise.resolve(null),
      call.customerId ? store.getCustomer(call.customerId) : Promise.resolve(null),
      store.getTranscriptByCallId(call.callId),
      store.getRecordingByCallId(call.callId),
      store.listCallEvents({ callId: call.callId }),
      store.listAppointments ? store.listAppointments() : Promise.resolve([]),
      store.getTransferByCallOrInteraction
        ? store.getTransferByCallOrInteraction({ callId: call.callId, interactionId: call.interactionId })
        : Promise.resolve(null),
      store.getCallSummaryByCallId ? store.getCallSummaryByCallId(call.callId) : Promise.resolve(null)
    ]);
    const memory = customer?.customerId && store.getMemoryByCustomerId
      ? await store.getMemoryByCustomerId(customer.customerId)
      : null;
    const appointment = (appointments || []).find(
      (a) => (call.leadId && a.leadId === call.leadId) || (call.customerId && a.customerId === call.customerId) || a.sourceCallId === call.callId
    ) || null;
    return res.json({
      call: maskCallPhonesForRole(call, role),
      callSummary: maskCallSummaryForRole(callSummary, role),
      transfer: maskTransferRecordForRole(transfer, role),
      lead: lead ? { ...lead, phone: maskPhoneForRole(lead.phone, role), normalizedPhone: maskPhoneForRole(lead.normalizedPhone, role) } : null,
      customer: customer ? {
        ...customer,
        phone: maskPhoneForRole(customer.phone, role),
        normalizedPhone: maskPhoneForRole(customer.normalizedPhone, role)
      } : null,
      memory: memory ? {
        ...memory,
        normalizedPhone: maskPhoneForRole(memory.normalizedPhone, role)
      } : null,
      appointment,
      transcript,
      recording,
      events
    });
  });

  router.get('/:id/summary', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const call = await store.getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call record not found.' });
    const callSummary = await store.getCallSummaryByCallId(call.callId);
    if (!callSummary) return res.status(404).json({ error: 'Call summary not found yet.' });
    return res.json({ callSummary: maskCallSummaryForRole(callSummary, role) });
  });

  router.post('/:id/regenerate-summary', auth, rateLimit({ windowMs: 60_000, limit: 15, standardHeaders: 'draft-8', legacyHeaders: false }), validateZod(regenerateCallSummarySchema), async (req, res) => {
    const role = req.user?.role || 'agent';
    let call = await store.getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call record not found.' });

    const [existingTranscript, customer, lead] = await Promise.all([
      store.getTranscriptByCallId(call.callId),
      call.customerId ? store.getCustomer(call.customerId) : Promise.resolve(null),
      call.leadId ? store.getLead(call.leadId) : Promise.resolve(null)
    ]);

    let turns = existingTranscript?.turns?.length ? existingTranscript.turns : (call.transcriptTurns || []);
    let fullText = String(existingTranscript?.fullText || call.transcriptText || '').trim();

    if (!fullText && req.validated.fetchRemoteTranscript && call.interactionId && (config.samvaadApiKey || config.sarvamAnalyticsApiKey)) {
      try {
        const fetched = await fetchSamvaadTranscript({
          apiKey: config.samvaadApiKey || config.sarvamAnalyticsApiKey,
          orgId: config.sarvamOrgId,
          workspaceId: config.sarvamWorkspaceId,
          appId: call.appId || config.samvaadExpectedAppId,
          interactionId: call.interactionId
        });
        const rawTranscriptPayload = fetched?.interaction_transcript
          || fetched?.original_transcript
          || fetched?.messages
          || fetched?.transcript
          || fetched?.transcript_turns
          || fetched?.turns
          || fetched;
        if (rawTranscriptPayload) {
          const normalized = normalizeSamvaadTranscript(rawTranscriptPayload, call.startedAt);
          if (normalized.fullText) {
            turns = normalized.turns;
            fullText = normalized.fullText;
            await store.upsertTranscript({
              callId: call.callId,
              interactionId: call.interactionId || undefined,
              customerId: call.customerId || '',
              source: 'sarvam_analytics_refetch',
              turns: normalized.rawTurns,
              fullText: normalized.fullText,
              isSample: Boolean(call.isSample)
            });
            const recRes = await store.recordOrUpdateCall({
              callId: call.callId,
              transcriptText: normalized.fullText,
              transcriptTurns: normalized.turns
            });
            call = recRes.call || call;
          }
        }
      } catch {
        // Keep regeneration resilient even if remote transcript lookup fails
      }
    }

    const result = await generateAndPersistCallSummary({
      config,
      store,
      call,
      customer,
      lead,
      transcriptText: fullText,
      turns,
      precomputedAnalysis: null,
      mode: req.validated.mode,
      webhookTarget: req.validated.webhookTarget,
      source: req.validated.mode === 'n8n' ? 'n8n_sarvam' : 'manual_regenerate',
      isRegenerate: true
    });

    const [updatedCall, updatedLead] = await Promise.all([
      store.getCall(call.callId),
      (result.lead?.leadId || call.leadId) ? store.getLead(result.lead?.leadId || call.leadId) : Promise.resolve(null)
    ]);

    return res.status(result.ok ? 200 : 502).json({
      ok: result.ok,
      error: result.error || '',
      callSummary: maskCallSummaryForRole(result.summary, role),
      call: maskCallPhonesForRole(updatedCall || call, role),
      lead: updatedLead ? { ...updatedLead, phone: maskPhoneForRole(updatedLead.phone, role) } : null,
      appointment: result.appointment || null
    });
  });

  router.patch('/:id/summary-corrections', auth, requireRole('admin'), validateZod(summaryCorrectionSchema), async (req, res) => {
    const role = req.user?.role || 'agent';
    const call = await store.getCall(req.params.id);
    if (!call) return res.status(404).json({ error: 'Call record not found.' });

    let existingSummary = await store.getCallSummaryByCallId(call.callId);
    if (!existingSummary) {
      const [customer, lead] = await Promise.all([
        call.customerId ? store.getCustomer(call.customerId) : Promise.resolve(null),
        call.leadId ? store.getLead(call.leadId) : Promise.resolve(null)
      ]);
      const baseStructured = buildStructuredLeadData({
        analysis: call.analysis || null,
        customer,
        lead,
        call,
        transcriptAssessment: { usableForAnalysis: Boolean(call.transcriptText || call.analysis) }
      });
      existingSummary = await store.upsertCallSummary({
        callId: call.callId,
        interactionId: call.interactionId || '',
        customerId: call.customerId || '',
        leadId: call.leadId || '',
        transcript: call.transcriptText || '',
        transcriptTurns: call.transcriptTurns || [],
        transcriptStatus: call.transcriptText ? 'available' : 'unavailable',
        summaryText: call.aiSummary || '',
        originalAiOutput: {
          summaryText: call.aiSummary || '',
          interestLevel: baseStructured.sales.interestLevel,
          sentiment: baseStructured.sales.sentiment,
          callOutcome: baseStructured.sales.callOutcome,
          objections: baseStructured.sales.objections,
          nextActions: baseStructured.sales.nextActions,
          pendingTeamActions: baseStructured.sales.pendingTeamActions,
          structuredLeadData: baseStructured
        },
        structuredLeadData: baseStructured,
        interestLevel: baseStructured.sales.interestLevel,
        sentiment: baseStructured.sales.sentiment,
        callOutcome: baseStructured.sales.callOutcome,
        objections: baseStructured.sales.objections,
        nextActions: baseStructured.sales.nextActions,
        pendingTeamActions: baseStructured.sales.pendingTeamActions,
        analysisStatus: call.aiSummary ? 'Summary Ready' : 'Transcript Unavailable',
        analysisSource: 'bootstrap_before_edit',
        isSample: Boolean(call.isSample)
      });
    }

    const { reason, summaryText, customer: customerPatch, property: propertyPatch, sales: salesPatch } = req.validated;

    let normalizedPropertyPatch = propertyPatch ? { ...propertyPatch } : undefined;
    if (normalizedPropertyPatch && 'budgetText' in normalizedPropertyPatch) {
      const parsedBudget = parseIndianBudgetRange(normalizedPropertyPatch.budgetText || '');
      normalizedPropertyPatch = {
        ...normalizedPropertyPatch,
        budgetText: parsedBudget.budgetText,
        budgetMin: parsedBudget.budgetMin,
        budgetMax: parsedBudget.budgetMax,
        budgetCurrency: parsedBudget.budgetCurrency
      };
    }

    const baseSales = existingSummary.structuredLeadData?.sales || {};
    let normalizedSalesPatch = salesPatch ? { ...salesPatch } : undefined;
    if (normalizedSalesPatch) {
      const mergedSales = { ...baseSales, ...normalizedSalesPatch };
      const isDnc = Boolean(mergedSales.doNotCall || mergedSales.interestLevel === 'DO_NOT_CALL');
      if (isDnc) {
        normalizedSalesPatch.doNotCall = true;
        normalizedSalesPatch.interestLevel = 'DO_NOT_CALL';
        normalizedSalesPatch.whatsappConsent = false;
        normalizedSalesPatch.siteVisitRequested = false;
        normalizedSalesPatch.siteVisitConfirmed = false;
        normalizedSalesPatch.callbackRequested = false;
        normalizedSalesPatch.brochureRequested = false;
      } else {
        normalizedSalesPatch.siteVisitConfirmed = false;
      }
      const effectiveSales = { ...baseSales, ...normalizedSalesPatch };
      const effectiveProp = { ...(existingSummary.structuredLeadData?.property || {}), ...(normalizedPropertyPatch || {}) };
      normalizedSalesPatch.callOutcome = deriveCallOutcomeLabel(effectiveSales);
      normalizedSalesPatch.pendingTeamActions = derivePendingTeamActions(effectiveSales, effectiveProp);
    }

    const corrected = await store.applyCallSummaryAdminCorrection(call.callId, {
      patch: {
        ...(summaryText !== undefined ? { summaryText } : {}),
        ...(customerPatch ? { customer: customerPatch } : {}),
        ...(normalizedPropertyPatch ? { property: normalizedPropertyPatch } : {}),
        ...(normalizedSalesPatch ? { sales: normalizedSalesPatch } : {})
      },
      editor: req.user,
      reason
    });

    const synced = await applySafeFollowupAutomation({
      store,
      call,
      summaryDoc: corrected,
      structuredLeadData: corrected.structuredLeadData,
      forceOverwriteLeadFields: true
    });

    await store.createCallEvent({
      callId: call.callId,
      interactionId: call.interactionId || '',
      customerId: synced.customer?.customerId || call.customerId || '',
      eventType: 'call_summary_admin_corrected',
      source: 'admin_override',
      status: 'processed',
      metadata: {
        summaryId: corrected.summaryId,
        editedBy: req.user?.name || req.user?.email || 'Administrator',
        reason
      }
    });

    const updatedCall = await store.getCall(call.callId);
    return res.json({
      ok: true,
      callSummary: maskCallSummaryForRole(corrected, role),
      call: maskCallPhonesForRole(updatedCall || call, role),
      lead: synced.lead ? { ...synced.lead, phone: maskPhoneForRole(synced.lead.phone, role) } : null,
      customer: synced.customer ? { ...synced.customer, phone: maskPhoneForRole(synced.customer.phone, role) } : null,
      appointment: synced.appointment || null
    });
  });

  router.post('/browser-session', auth, async (req, res) => {
    const agent = await store.getAgent(req.body?.agentId);
    const direction = req.body?.direction === 'outbound' ? 'outbound' : 'inbound';
    const callId = `m2w-voice-${randomUUID().slice(0, 10)}`;
    const { call } = await store.recordOrUpdateCall({
      callId,
      agentId: agent?.agentId || 'agent-bambora-sales',
      agentName: agent?.name || 'Bambora Farms Sales Agent',
      direction,
      channel: 'browser_mic',
      status: 'active',
      startedAt: new Date().toISOString(),
      isSample: false
    });
    res.status(201).json({
      call,
      wsPath: '/ws/voice',
      sarvamConfigured: Boolean(config.sarvamApiKey)
    });
  });

  router.post('/end-session', auth, validateZod(endBrowserCallSchema), async (req, res) => {
    const role = req.user?.role || 'agent';
    const { callId, direction, durationSeconds, transcriptText, agentId } = req.validated;
    const agent = await store.getAgent(agentId);
    let analysis = null;

    if (transcriptText.length >= 10 && config.sarvamApiKey) {
      try {
        analysis = await analyzeTranscriptWithSarvam({
          apiKey: config.sarvamApiKey,
          model: config.sarvamAnalysisModel,
          transcript: transcriptText,
          direction,
          call_id: callId,
          duration_seconds: durationSeconds
        });
      } catch {
        // Keep session end resilient even if optional analysis fails
      }
    }

    if (analysis) {
      const crm = await applyCallAnalysisToCrm({
        store,
        analysis,
        callMeta: {
          callId,
          agentId: agent?.agentId,
          agentName: agent?.name,
          channel: 'browser_mic',
          transcript: transcriptText,
          isSample: false
        }
      });
      try {
        await generateCallImprovementProposal({ config, store, call: crm.call, force: false });
      } catch {
        // Optional post-call learning proposal generation must never fail session save
      }
      return res.json({
        call: maskCallPhonesForRole(crm.call, role),
        callSummary: maskCallSummaryForRole(crm.callSummary, role),
        leadId: crm.leadId || '',
        analysis,
        duplicate: crm.duplicate
      });
    }

    const { call, duplicate } = await store.recordOrUpdateCall({
      callId,
      agentId: agent?.agentId || 'agent-bambora-sales',
      agentName: agent?.name || 'Bambora Farms Sales Agent',
      direction,
      channel: 'browser_mic',
      status: 'completed',
      endedAt: new Date().toISOString(),
      durationSeconds,
      transcriptText,
      isSample: false
    });
    const summaryRes = await generateAndPersistCallSummary({
      config,
      store,
      call,
      transcriptText,
      precomputedAnalysis: null,
      mode: 'direct',
      source: 'browser_mic'
    });
    return res.json({
      call: await store.getCall(call.callId),
      callSummary: summaryRes.summary || null,
      analysis: null,
      duplicate
    });
  });

  router.post('/tts', auth, rateLimit({ windowMs: 60_000, limit: 25, standardHeaders: 'draft-8', legacyHeaders: false }), validateZod(ttsRequestSchema), async (req, res) => {
    try {
      const { agentId, pronunciations: rawPronunciations, ...ttsParams } = req.validated;
      let effectivePronunciations = null;
      if (rawPronunciations !== undefined) {
        effectivePronunciations = normalizePronunciationsMap(rawPronunciations);
      } else {
        const agent = await store.getAgent(agentId || undefined);
        effectivePronunciations = resolveAgentPronunciations(agent?.pronunciations);
      }
      const result = await synthesizeSpeechRest({
        apiKey: config.sarvamApiKey,
        ...ttsParams,
        pronunciations: effectivePronunciations
      });
      return res.json(result);
    } catch (err) {
      return res.status(err.statusCode || 502).json({ error: err.message });
    }
  });

  router.post('/analyze', auth, rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: 'draft-8', legacyHeaders: false }), validateZod(analyzeCallSchema), async (req, res) => {
    const { transcript, direction, call_id, duration_seconds, from_number, to_number, mode, webhookTarget } = req.validated;

    // Idempotency check if this exact call_id already has a completed analysis
    const existing = await store.getCall(call_id);
    if (existing?.analysis && !existing.isSample) {
      return res.json({
        ...existing.analysis,
        duplicate: true,
        analysis_source: existing.n8nExecutionStatus || 'cached'
      });
    }

    const targetUrl = webhookTarget === 'test' ? config.n8nWebhookTestUrl : config.n8nWebhookUrl;
    let analysis = null;
    let analysisSource = '';
    let n8nDispatched = false;
    let n8nStatus = 'not_sent';

    if (mode !== 'direct' && targetUrl) {
      const n8nRes = await dispatchN8nWebhook({
        config,
        url: targetUrl,
        eventType: 'call.completed',
        payload: { transcript, direction, call_id, duration_seconds, from_number, to_number }
      });
      n8nDispatched = Boolean(n8nRes.dispatched);
      n8nStatus = n8nRes.status;

      if (n8nRes.ok && n8nRes.data && typeof n8nRes.data === 'object') {
        analysis = n8nRes.data;
        analysisSource = 'n8n';
      } else if (mode === 'n8n') {
        return res.status(502).json({
          error: n8nRes.error || 'n8n call analysis failed.',
          n8nStatus
        });
      }
    } else if (mode === 'n8n' && !targetUrl) {
      return res.status(503).json({ error: 'Set N8N_WEBHOOK_URL in server/.env' });
    }

    if (!analysis) {
      if (!config.sarvamApiKey) {
        return res.status(503).json({
          error: n8nDispatched
            ? `n8n webhook unreachable (${n8nStatus}) and SARVAM_API_KEY is missing for direct Sarvam fallback.`
            : 'SARVAM_API_KEY is missing in server/.env (and no active n8n webhook succeeded).'
        });
      }
      try {
        analysis = await analyzeTranscriptWithSarvam({
          apiKey: config.sarvamApiKey,
          model: config.sarvamAnalysisModel,
          transcript,
          direction,
          call_id,
          duration_seconds,
          from_number,
          to_number
        });
        analysisSource = 'sarvam_direct';
      } catch (err) {
        return res.status(err.statusCode || 502).json({ error: err.message });
      }
    }

    const crmResult = await applyCallAnalysisToCrm({
      store,
      analysis,
      callMeta: {
        callId: call_id,
        channel: 'imported_transcript',
        transcript,
        fromNumber: from_number,
        n8nDispatched,
        n8nExecutionStatus: analysisSource === 'n8n' ? 'succeeded' : n8nStatus,
        isSample: false
      }
    });

    return res.json({
      ...analysis,
      analysis_source: analysisSource,
      n8n_status: n8nStatus,
      lead_id: crmResult.leadId || null,
      appointment_id: crmResult.appointment?.appointmentId || null,
      duplicate: crmResult.duplicate
    });
  });

  return router;
}

