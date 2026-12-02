import { Router } from 'express';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import { createCampaignSchema, updateCampaignSchema } from '../validation/schemas.js';
import { maskPhoneForRole } from '../utils/phone.js';

function csvCell(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function createCampaignsRouter({ config, store, queueManager }) {
  const router = Router();
  const auth = requireAuth(config);
  const managerOnly = requireRole('admin', 'manager');

  router.get('/', auth, async (_req, res) => {
    const campaigns = await store.listCampaigns();
    res.json({ campaigns, queueEngine: queueManager.getStatus() });
  });

  router.post('/', auth, managerOnly, validateZod(createCampaignSchema), async (req, res) => {
    const agent = await store.getAgent(req.validated.agentId);
    const campaign = await store.createCampaign({
      ...req.validated,
      agentName: agent?.name || 'Selected Agent',
      status: req.validated.scheduledAt ? 'scheduled' : 'draft',
      isSample: false
    });
    res.status(201).json({ campaign });
  });

  router.patch('/:id', auth, managerOnly, validateZod(updateCampaignSchema), async (req, res) => {
    const campaign = await store.updateCampaign(req.params.id, req.validated);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    return res.json({ campaign });
  });

  router.get('/:id/queue', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const campaign = await store.getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    const rawItems = await store.listQueueItems(req.params.id);
    const items = rawItems.map((i) => ({ ...i, leadPhone: maskPhoneForRole(i.leadPhone, role) }));
    return res.json({ items, queueEngine: queueManager.getStatus() });
  });

  router.post('/:id/start', auth, managerOnly, async (req, res) => {
    try {
      const result = await queueManager.prepareCampaignExecution(req.params.id);
      return res.json(result);
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post('/:id/pause', auth, managerOnly, async (req, res) => {
    const campaign = await store.updateCampaign(req.params.id, { status: 'paused' });
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    return res.json({ campaign });
  });

  router.post('/:id/resume', auth, managerOnly, async (req, res) => {
    try {
      const result = await queueManager.resumeCampaign(req.params.id);
      return res.json(result);
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post('/:id/cancel', auth, managerOnly, async (req, res) => {
    try {
      const result = await queueManager.cancelCampaign(req.params.id);
      return res.json(result);
    } catch (err) {
      return res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/:id/export', auth, managerOnly, async (req, res) => {
    const campaign = await store.getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    const items = await store.listQueueItems(req.params.id);
    const headers = ['itemId', 'campaignId', 'leadId', 'leadName', 'leadPhone', 'status', 'attempts', 'errorReason'];
    const lines = [
      headers.join(','),
      ...items.map((row) => headers.map((h) => csvCell(row[h])).join(','))
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="campaign-${campaign.campaignId}.csv"`);
    return res.send(lines.join('\n'));
  });

  return router;
}

