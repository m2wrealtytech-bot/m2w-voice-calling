import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { requireAuth, requireRole, validateZod } from '../middleware/auth.js';
import { updateTransferRecordSchema } from '../validation/schemas.js';
import { maskTransferRecordForRole } from '../services/callTransfer.js';

export function createTransfersRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);
  const managerOrAdmin = requireRole('admin', 'manager');

  router.get('/', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const rows = await store.listTransfers({
      transferStatus: req.query.transferStatus ? String(req.query.transferStatus) : undefined,
      callbackStatus: req.query.callbackStatus ? String(req.query.callbackStatus) : undefined,
      callbackRequired: req.query.callbackRequired !== undefined
        ? req.query.callbackRequired === 'true'
        : undefined,
      callDirection: req.query.direction ? String(req.query.direction) : undefined
    });
    return res.json({
      transfers: rows.map((t) => maskTransferRecordForRole(t, role))
    });
  });

  router.get('/:id', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    let transfer = await store.getTransfer(req.params.id);
    if (!transfer) {
      transfer = await store.getTransferByCallOrInteraction({ callId: req.params.id, interactionId: req.params.id });
    }
    if (!transfer) {
      return res.status(404).json({ error: 'Call transfer record not found.' });
    }
    return res.json({ transfer: maskTransferRecordForRole(transfer, role) });
  });

  router.patch('/:id', auth, managerOrAdmin, validateZod(updateTransferRecordSchema), async (req, res) => {
    const role = req.user?.role || 'agent';
    const existing = await store.getTransfer(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Call transfer record not found.' });
    }

    const patch = { ...req.validated };
    if (patch.callbackStatus === 'completed' && patch.callbackRequired === undefined) {
      patch.callbackRequired = false;
    }

    const updated = await store.updateTransfer(existing.transferId, patch);
    if (updated?.callId) {
      await store.recordOrUpdateCall({
        callId: updated.callId,
        callbackRequired: Boolean(updated.callbackRequired),
        callbackStatus: updated.callbackStatus
      });
    }
    if (updated?.leadId && updated.callbackStatus === 'completed') {
      await store.updateLead(updated.leadId, { followUpStatus: 'completed' });
    }

    return res.json({ transfer: maskTransferRecordForRole(updated, role) });
  });

  router.get('/:id/recording', auth, managerOrAdmin, async (req, res) => {
    const transfer = await store.getTransfer(req.params.id);
    if (!transfer) {
      return res.status(404).json({ error: 'Call transfer record not found.' });
    }
    if (!transfer.forwardedRecordingPath) {
      return res.status(404).json({ error: 'Forwarded executive call recording is not available for this transfer.' });
    }
    const dir = path.resolve(config.recordingsDir);
    const fullPath = path.join(dir, path.basename(transfer.forwardedRecordingPath));
    try {
      const buf = await fs.readFile(fullPath);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Disposition', `inline; filename="${path.basename(transfer.forwardedRecordingPath)}"`);
      return res.send(buf);
    } catch {
      return res.status(404).json({ error: 'Forwarded executive audio file could not be found on disk.' });
    }
  });

  return router;
}
