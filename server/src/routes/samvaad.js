import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import { maskPhoneForRole, phonesMatch } from '../utils/phone.js';
import { resolveCallingIsolationPolicy } from '../utils/callingNumberIsolation.js';
import {
  onStartLookupSchema,
  samvaadAnalyticsSyncSchema,
  samvaadWebhookSchema
} from '../validation/samvaadSchemas.js';
import {
  authenticateCrmLookup,
  authenticateSamvaadWebhook,
  ingestSamvaadInteraction,
  lookupCustomerMemoryOnStart,
  retryPendingN8nEvents,
  syncSamvaadAnalyticsHistory,
  syncSarvamAttempts,
  validateSamvaadIdentity
} from '../services/samvaad.js';

export function createSamvaadRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);

  const webhookLimiter = rateLimit({
    windowMs: 60_000,
    limit: 60,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  });

  const onStartLimiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false
  });

  /**
   * Phase 2 — Secure Sarvam Samvaad Inbound Webhook Endpoint
   * POST /api/webhooks/samvaad
   */
  router.post('/webhooks/samvaad', webhookLimiter, async (req, res) => {
    const currentSettings = await store.getSettings().catch(() => ({}));
    const authRes = authenticateSamvaadWebhook(req, config, {
      sarvamSigningSecret: currentSettings?.sarvamVoiceStatus?.sarvamWebhookSigningSecret || config.sarvamWebhookSigningSecret || ''
    });
    if (!authRes.ok) {
      return res.status(authRes.statusCode).json({ error: authRes.error });
    }

    const parsed = samvaadWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid Sarvam Samvaad webhook payload.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      });
    }

    const linkedCall =
      (parsed.data.attempt_id ? await store.getCallByAttemptId(parsed.data.attempt_id).catch(() => null) : null) ||
      (parsed.data.interaction_id ? await store.getCallByInteractionId(parsed.data.interaction_id).catch(() => null) : null) ||
      (parsed.data.parent_interaction_id ? await store.getCallByInteractionId(parsed.data.parent_interaction_id).catch(() => null) : null);

    const identityRes = validateSamvaadIdentity(parsed.data, config, { linkedCall });
    if (!identityRes.ok) {
      await store.createCallEvent({
        interactionId: parsed.data.interaction_id || '',
        attemptId: parsed.data.attempt_id || '',
        eventType: 'webhook_rejected_isolation',
        source: 'samvaad_webhook',
        status: 'skipped',
        lastError: identityRes.error || 'Rejected by calling number isolation policy.',
        metadata: {
          code: identityRes.code || 'ISOLATION_REJECTED',
          appId: parsed.data.app_id || '',
          deploymentId: parsed.data.deployment_id || '',
          agentPhoneNumber: parsed.data.agent_phone_number || ''
        }
      }).catch(() => {});
      return res.status(identityRes.statusCode).json({ ok: false, code: identityRes.code || 'ISOLATION_REJECTED', error: identityRes.error });
    }

    const result = await ingestSamvaadInteraction({
      config,
      store,
      payload: parsed.data,
      source: 'samvaad_webhook',
      triggerN8n: true,
      fetchRecordingIfPermitted: true
    });

    try {
      const currentSettings = await store.getSettings();
      await store.updateSettings({
        sarvamVoiceStatus: {
          ...(currentSettings?.sarvamVoiceStatus || {}),
          lastSarvamEventAt: new Date().toISOString(),
          lastSarvamEventInteractionId: result.call?.interactionId || result.call?.attemptId || ''
        }
      });
    } catch {
      // Non-blocking settings timestamp update
    }

    return res.status(200).json({
      ok: true,
      duplicate: result.duplicate,
      forwardedLegReconciled: Boolean(result.forwardedLegReconciled),
      callId: result.call.callId,
      interactionId: result.call.interactionId || '',
      attemptId: result.call.attemptId || '',
      status: result.call.status || '',
      call: {
        callId: result.call.callId,
        userPhoneNumber: result.call.userPhoneNumber || '',
        transferRequested: Boolean(result.call.transferRequested),
        transferStatus: result.call.transferStatus || ''
      },
      transfer: result.transfer
        ? {
            ...result.transfer,
            destinationPhone: result.transfer.destinationPhone
              ? maskPhoneForRole(result.transfer.destinationPhone, 'agent')
              : ''
          }
        : null,
      customerId: result.customer?.customerId || result.customerId,
      leadId: result.lead?.leadId || result.leadId,
      recordingStatus: result.recording?.status || result.recordingStatus || 'unavailable',
      n8nStatus: result.duplicate ? 'duplicate_skipped' : result.n8n?.status
    });
  });

  /**
   * Phase 5 — Authenticated CRM Lookup for Sarvam Samvaad `on_start` API Tool
   * Supports both POST JSON body and GET query parameters with CRM_LOOKUP_TOKEN header auth.
   */
  const handleOnStartLookup = async (req, res) => {
    const authRes = authenticateCrmLookup(req, config);
    if (!authRes.ok) {
      return res.status(authRes.statusCode).json({ error: authRes.error });
    }

    const rawInput = req.method === 'GET' ? req.query : (req.body || {});
    const parsed = onStartLookupSchema.safeParse(rawInput);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid CRM lookup parameters.',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
      });
    }

    if (parsed.data.app_id && config.samvaadExpectedAppId && parsed.data.app_id !== config.samvaadExpectedAppId) {
      return res.status(403).json({ ok: false, code: 'SARVAM_APP_MISMATCH', error: 'CRM lookup is not configured for this Sarvam app.' });
    }
    if (parsed.data.deployment_id && config.samvaadExpectedDeploymentId && parsed.data.deployment_id !== config.samvaadExpectedDeploymentId) {
      return res.status(403).json({ ok: false, code: 'SARVAM_DEPLOYMENT_MISMATCH', error: 'CRM lookup is not configured for this Sarvam deployment.' });
    }
    const policy = resolveCallingIsolationPolicy(config);
    const reqAgentPhone = String(rawInput.agent_phone_number || rawInput.bot_contact_identifier || '').trim();
    if (reqAgentPhone && !phonesMatch(reqAgentPhone, policy.activeCallingNumber)) {
      return res.status(403).json({
        ok: false,
        code: 'SARVAM_NUMBER_MISMATCH',
        error: `CRM lookup restricted to active calling number ${policy.activeCallingNumber}.`
      });
    }

    try {
      const profile = await lookupCustomerMemoryOnStart({ store, input: parsed.data, config });
      return res.json({ ok: true, ...profile });
    } catch (err) {
      return res.status(err?.statusCode || 503).json({
        ok: false,
        code: err?.code || 'CRM_SCRIPT_RUNTIME_UNAVAILABLE',
        error: err?.message || 'Published CRM script could not be loaded. The call must not continue.'
      });
    }
  };

  router.post('/crm/on-start', onStartLimiter, handleOnStartLookup);
  router.get('/crm/on-start', onStartLimiter, handleOnStartLookup);

  /**
   * Phase 4 — Authenticated Customer, Persistent Memory, Recordings & Call Events Routes
   */
  router.get('/customers', auth, async (req, res) => {
    const customers = await store.listCustomers({
      classification: req.query.classification ? String(req.query.classification) : undefined,
      q: req.query.q ? String(req.query.q) : undefined
    });
    const memories = await store.listMemories();
    const memoryByCust = new Map(memories.map((m) => [m.customerId, m]));
    const role = req.user?.role || 'agent';
    const enriched = customers.map((c) => {
      const mem = memoryByCust.get(c.customerId);
      return {
        ...c,
        phone: maskPhoneForRole(c.phone, role),
        normalizedPhone: maskPhoneForRole(c.normalizedPhone, role),
        memory: mem ? { ...mem, normalizedPhone: maskPhoneForRole(mem.normalizedPhone, role) } : null,
        interactionCount: mem?.interactionCount ?? c.totalCalls ?? 0
      };
    });
    res.json({ customers: enriched });
  });

  router.get('/customers/:id', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const customer = await store.getCustomer(req.params.id);
    if (!customer) return res.status(404).json({ error: 'Customer not found.' });

    const [memory, lead, calls, appointments, recordings] = await Promise.all([
      store.getMemoryByCustomerId(customer.customerId),
      customer.leadId ? store.getLead(customer.leadId) : store.findLeadByPhone(customer.normalizedPhone),
      store.listCalls({ customerId: customer.customerId }),
      store.listAppointments(),
      store.listRecordings({ customerId: customer.customerId })
    ]);

    const customerAppts = appointments.filter(
      (a) => a.customerId === customer.customerId || (lead && a.leadId === lead.leadId)
    );

    return res.json({
      customer: {
        ...customer,
        phone: maskPhoneForRole(customer.phone, role),
        normalizedPhone: maskPhoneForRole(customer.normalizedPhone, role)
      },
      memory: memory ? { ...memory, normalizedPhone: maskPhoneForRole(memory.normalizedPhone, role) } : null,
      lead: lead ? { ...lead, phone: maskPhoneForRole(lead.phone, role), normalizedPhone: maskPhoneForRole(lead.normalizedPhone, role) } : null,
      calls: calls.map((c) => ({ ...c, userPhoneNumber: maskPhoneForRole(c.userPhoneNumber, role), agentPhoneNumber: maskPhoneForRole(c.agentPhoneNumber, role) })),
      recordings,
      appointments: customerAppts.map((a) => ({ ...a, leadPhone: maskPhoneForRole(a.leadPhone, role) }))
    });
  });

  router.get('/recordings', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const [recordings, calls, customers] = await Promise.all([
      store.listRecordings(),
      store.listCalls(),
      store.listCustomers()
    ]);
    const callById = new Map(calls.map((c) => [c.callId, c]));
    const custById = new Map(customers.map((c) => [c.customerId, c]));
    const enriched = recordings.map((rec) => {
      const call = callById.get(rec.callId);
      const customer = custById.get(rec.customerId);
      const rawPhone = call?.userPhoneNumber || customer?.phone || '';
      return {
        ...rec,
        customerName: customer?.name || '',
        phone: maskPhoneForRole(rawPhone, role),
        direction: call?.direction || 'inbound',
        channel: call?.channel || '',
        startedAt: call?.startedAt || rec.createdAt,
        playbackUrl: rec.status === 'stored' ? `/api/recordings/${rec.recordingId}/audio` : ''
      };
    });
    res.json({ recordings: enriched });
  });

  router.get('/recordings/:id/audio', auth, async (req, res) => {
    const recording = await store.getRecording(req.params.id);
    if (!recording) return res.status(404).json({ error: 'Recording not found.' });

    const settings = await store.getSettings();
    const requireConsent = settings.requireExplicitRecordingConsent ?? config.recordingConsentRequired;
    if (requireConsent && !recording.consentGranted) {
      return res.status(403).json({ error: 'Recording playback blocked: explicit customer recording consent was not granted.' });
    }
    if (recording.status !== 'stored' || !recording.storagePath) {
      return res.status(404).json({ error: 'Audio file is not stored locally for this call.' });
    }

    const dir = path.resolve(config.recordingsDir);
    const fullPath = path.join(dir, path.basename(recording.storagePath));
    try {
      const audioBytes = await fs.readFile(fullPath);
      res.setHeader('Content-Type', recording.mimeType || 'audio/wav');
      res.setHeader('Content-Length', String(audioBytes.byteLength));
      res.setHeader('Cache-Control', 'private, max-age=300');
      return res.send(audioBytes);
    } catch {
      return res.status(404).json({ error: 'Stored recording file could not be read from disk.' });
    }
  });

  router.get('/events', auth, async (req, res) => {
    const events = await store.listCallEvents({
      status: req.query.status ? String(req.query.status) : undefined,
      eventType: req.query.eventType ? String(req.query.eventType) : undefined,
      interactionId: req.query.interactionId ? String(req.query.interactionId) : undefined
    });
    res.json({ events: events.slice(0, 100) });
  });

  router.post('/integrations/samvaad/sync', auth, validateZod(samvaadAnalyticsSyncSchema), async (req, res) => {
    try {
      const report = await syncSamvaadAnalyticsHistory({ config, store, params: req.validated });
      return res.json(report);
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        error: err?.message || 'Samvaad Analytics sync failed.',
        httpStatus: err?.httpStatus || null
      });
    }
  });

  router.post('/integrations/samvaad/sync-attempts', auth, requireRole('admin', 'manager'), validateZod(samvaadAnalyticsSyncSchema), async (req, res) => {
    try {
      const report = await syncSarvamAttempts({ config, store, params: req.validated });
      return res.json(report);
    } catch (err) {
      return res.status(err?.statusCode || 502).json({
        error: err?.message || 'Samvaad Attempts sync failed.',
        httpStatus: err?.httpStatus || null
      });
    }
  });

  router.post('/integrations/retry-events', auth, requireRole('admin'), async (_req, res) => {
    const report = await retryPendingN8nEvents({ config, store });
    res.json({ ok: true, ...report });
  });

  return router;
}

