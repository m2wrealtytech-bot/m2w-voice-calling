import { Router } from 'express';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import { reviewProposalSchema } from '../validation/schemas.js';
import { generateCallImprovementProposal, reviewImprovementProposal } from '../services/learning.js';

export function createLearningRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);

  router.get('/learning/proposals', auth, async (req, res) => {
    const filters = {};
    if (req.query.status) filters.status = String(req.query.status);
    if (req.query.callId) filters.callId = String(req.query.callId);
    const proposals = await store.listPromptProposals(filters);
    res.json({ proposals });
  });

  router.post('/calls/:id/generate-proposal', auth, async (req, res) => {
    const call = await store.getCall(req.params.id);
    if (!call) {
      return res.status(404).json({ error: 'Call record not found.' });
    }
    const force = req.body?.force !== false;
    const proposal = await generateCallImprovementProposal({ config, store, call, force });
    return res.status(201).json({ proposal });
  });

  router.patch('/learning/proposals/:proposalId', auth, requireRole('admin', 'manager'), validateZod(reviewProposalSchema), async (req, res) => {
    try {
      const result = await reviewImprovementProposal({
        store,
        proposalId: req.params.proposalId,
        user: req.user,
        input: req.validated
      });
      return res.json(result);
    } catch (err) {
      return res.status(err?.statusCode || 400).json({ error: err?.message || 'Unable to update proposal.' });
    }
  });

  return router;
}

