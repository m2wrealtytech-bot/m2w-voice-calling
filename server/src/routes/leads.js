import { Router } from 'express';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import { createLeadSchema, importLeadsSchema, leadNoteSchema, updateLeadSchema } from '../validation/schemas.js';
import { isValidPhoneNumber, maskPhoneForRole, normalizePhoneNumber } from '../utils/phone.js';
import { maskCallSummaryForRole } from '../services/callSummary.js';

function csvCell(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function createLeadsRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);

  router.get('/', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const allLeads = await store.listLeads({
      q: req.query.q ? String(req.query.q) : undefined,
      classification: req.query.classification ? String(req.query.classification) : undefined,
      campaignId: req.query.campaignId ? String(req.query.campaignId) : undefined,
      dateFrom: req.query.dateFrom ? String(req.query.dateFrom) : undefined,
      dateTo: req.query.dateTo ? String(req.query.dateTo) : undefined,
      includeArchived: req.query.includeArchived === 'true'
    });
    const page = Math.max(1, Number(req.query.page || 1) || 1);
    const limit = Math.max(0, Math.min(200, Number(req.query.limit || 0) || 0));
    const masked = allLeads.map((l) => ({ ...l, phone: maskPhoneForRole(l.phone, role), normalizedPhone: maskPhoneForRole(l.normalizedPhone, role) }));
    const total = masked.length;
    const leads = limit > 0 ? masked.slice((page - 1) * limit, page * limit) : masked;
    res.json({ leads, total, page, limit: limit || total });
  });

  router.get('/export', auth, requireRole('admin', 'manager'), async (_req, res) => {
    const leads = await store.listLeads({ includeArchived: true });
    const headers = [
      'leadId', 'name', 'phone', 'email', 'city', 'project', 'budget',
      'propertyType', 'classification', 'followUpStatus', 'callbackTime',
      'siteVisitRequested', 'siteVisitConfirmed', 'preferredVisitTime',
      'whatsappConsent', 'doNotCall', 'assignedAgent', 'createdAt'
    ];
    const lines = [
      headers.join(','),
      ...leads.map((l) => headers.map((h) => csvCell(l[h])).join(','))
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="m2w-realty-leads.csv"');
    res.send(lines.join('\n'));
  });

  router.post('/', auth, validateZod(createLeadSchema), async (req, res) => {
    const lead = await store.createLead({ ...req.validated, isSample: false });
    res.status(201).json({ lead });
  });

  router.post('/import', auth, validateZod(importLeadsSchema), async (req, res) => {
    const existing = await store.listLeads({ includeArchived: true });
    const seenPhones = new Set(existing.map((l) => normalizePhoneNumber(l.normalizedPhone || l.phone)).filter(Boolean));
    const imported = [];
    const skippedDuplicates = [];
    const invalidRows = [];

    for (const item of req.validated.leads) {
      const normalizedPhone = normalizePhoneNumber(item.phone);
      if (item.phone && !isValidPhoneNumber(item.phone)) {
        invalidRows.push({ name: item.name, phone: item.phone, reason: 'Invalid phone number format' });
        continue;
      }
      if (normalizedPhone && seenPhones.has(normalizedPhone)) {
        skippedDuplicates.push({ name: item.name, phone: normalizedPhone, reason: 'Already exists in CRM' });
        continue;
      }
      if (normalizedPhone) seenPhones.add(normalizedPhone);
      const consentBasis = item.consentBasis && item.consentBasis.trim()
        ? item.consentBasis.trim()
        : 'pending_verification';
      const lead = await store.createLead({
        ...item,
        phone: normalizedPhone || item.phone,
        normalizedPhone,
        consentBasis,
        leadSource: item.leadSource || 'csv_import',
        isSample: false
      });
      imported.push(lead);
    }
    res.status(201).json({
      count: imported.length,
      skippedDuplicatesCount: skippedDuplicates.length,
      invalidCount: invalidRows.length,
      leads: imported,
      skippedDuplicates,
      invalidRows
    });
  });

  router.get('/:id', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const lead = await store.getLead(req.params.id);
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    const [calls, appointments, customer, memory, allSummaries] = await Promise.all([
      store.listCalls().then((list) => list.filter((c) => c.leadId === lead.leadId)),
      store.listAppointments().then((list) => list.filter((a) => a.leadId === lead.leadId)),
      lead.customerId ? store.getCustomer(lead.customerId) : store.findCustomerByPhone(lead.phone),
      lead.customerId ? store.getMemoryByCustomerId(lead.customerId) : store.findMemoryByPhone(lead.phone),
      store.listCallSummaries ? store.listCallSummaries() : Promise.resolve([])
    ]);
    const summaryByCallId = new Map(allSummaries.map((s) => [s.callId, s]));
    const matchingSummaries = allSummaries
      .filter((s) => s.leadId === lead.leadId || calls.some((c) => c.callId === s.callId))
      .map((s) => maskCallSummaryForRole(s, role));
    return res.json({
      lead: { ...lead, phone: maskPhoneForRole(lead.phone, role), normalizedPhone: maskPhoneForRole(lead.normalizedPhone, role) },
      customer: customer ? { ...customer, phone: maskPhoneForRole(customer.phone, role), normalizedPhone: maskPhoneForRole(customer.normalizedPhone, role) } : null,
      memory: memory ? { ...memory, normalizedPhone: maskPhoneForRole(memory.normalizedPhone, role) } : null,
      calls: calls.map((c) => {
        const s = summaryByCallId.get(c.callId);
        return {
          ...c,
          userPhoneNumber: maskPhoneForRole(c.userPhoneNumber, role),
          agentPhoneNumber: maskPhoneForRole(c.agentPhoneNumber, role),
          summaryStatus: s?.analysisStatus || c.summaryStatus || '',
          callOutcome: s?.callOutcome || c.callOutcome || '',
          sentiment: s?.sentiment || c.sentiment || ''
        };
      }),
      callSummaries: matchingSummaries,
      appointments: appointments.map((a) => ({ ...a, leadPhone: maskPhoneForRole(a.leadPhone, role) }))
    });
  });

  router.patch('/:id', auth, validateZod(updateLeadSchema), async (req, res) => {
    const lead = await store.updateLead(req.params.id, req.validated);
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    return res.json({ lead });
  });

  router.post('/:id/notes', auth, validateZod(leadNoteSchema), async (req, res) => {
    const lead = await store.addLeadNote(req.params.id, { text: req.validated.text, author: req.user?.name || 'Team' });
    if (!lead) return res.status(404).json({ error: 'Lead not found.' });
    return res.json({ lead });
  });

  router.delete('/:id', auth, requireRole('admin', 'manager'), async (req, res) => {
    const deleted = await store.deleteLead(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Lead not found.' });
    return res.json({ ok: true });
  });

  return router;
}

