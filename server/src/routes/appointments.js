import { Router } from 'express';
import { requireAuth, validateZod } from '../middleware/auth.js';
import { createAppointmentSchema, updateAppointmentSchema } from '../validation/schemas.js';
import { assessAppointmentDate } from '../utils/dateResolution.js';
import { maskPhoneForRole } from '../utils/phone.js';

export function createAppointmentsRouter({ config, store }) {
  const router = Router();
  const auth = requireAuth(config);

  router.get('/', auth, async (req, res) => {
    const role = req.user?.role || 'agent';
    const raw = await store.listAppointments();
    const appointments = raw.map((appt) => {
      const assessment = assessAppointmentDate({
        requestedTime: appt.requestedTime,
        referenceDateIso: appt.createdAt || '',
        confirmedDateIso: appt.confirmedDateIso || '',
        confirmedTimeSlot: appt.confirmedTimeSlot || appt.confirmedTime || ''
      });
      return {
        ...appt,
        leadPhone: maskPhoneForRole(appt.leadPhone, role),
        resolvedDateIso: appt.resolvedDateIso || assessment.resolvedDateIso,
        dateNeedsConfirmation: appt.status === 'confirmed' ? false : (appt.dateNeedsConfirmation ?? assessment.dateNeedsConfirmation),
        ambiguityReason: appt.status === 'confirmed' ? '' : assessment.ambiguityReason,
        displaySummary: appt.status === 'confirmed'
          ? (appt.confirmedTime || `${appt.confirmedDateIso || appt.resolvedDateIso} · ${appt.confirmedTimeSlot || ''}`.trim())
          : assessment.displaySummary,
        notificationSent: Boolean(appt.notificationSent)
      };
    });
    res.json({ appointments });
  });

  router.post('/', auth, validateZod(createAppointmentSchema), async (req, res) => {
    const payload = { ...req.validated, isSample: false };
    if (payload.status === 'confirmed') {
      const hasDate = Boolean(payload.confirmedDateIso || /\d{4}-\d{2}-\d{2}/.test(payload.confirmedTime || ''));
      const hasSlot = Boolean(payload.confirmedTimeSlot || payload.confirmedTime);
      if (!hasDate || !hasSlot) {
        return res.status(400).json({ error: 'Please select an exact calendar date and time slot before marking a site visit confirmed.' });
      }
      payload.siteVisitConfirmed = true;
      payload.confirmedBy = req.user?.name || req.user?.email || 'Manager';
      payload.confirmedAt = new Date().toISOString();
    }
    const appt = await store.createAppointment(payload);
    res.status(201).json({ appointment: appt });
  });

  router.patch('/:id', auth, validateZod(updateAppointmentSchema), async (req, res) => {
    const existing = await store.getAppointment(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Appointment not found.' });

    const patch = { ...req.validated };
    if (patch.status === 'confirmed') {
      const dateVal = patch.confirmedDateIso || existing.confirmedDateIso || patch.confirmedTime || existing.confirmedTime || '';
      const slotVal = patch.confirmedTimeSlot || patch.confirmedTime || existing.confirmedTimeSlot || existing.confirmedTime || '';
      const hasExactDate = Boolean(patch.confirmedDateIso || existing.confirmedDateIso || /\d{4}-\d{2}-\d{2}/.test(String(dateVal)));
      if (!hasExactDate || !String(slotVal).trim()) {
        return res.status(400).json({
          error: 'Confirming a site visit requires selecting an exact calendar date and time slot. Relative terms like "Sunday" or "tomorrow" cannot be auto-confirmed.'
        });
      }
      if (patch.confirmedDateIso && patch.confirmedTimeSlot && !patch.confirmedTime) {
        patch.confirmedTime = `${patch.confirmedDateIso} · ${patch.confirmedTimeSlot}`;
      }
      patch.siteVisitConfirmed = true;
      patch.confirmedBy = req.user?.name || req.user?.email || 'Coordinator';
      patch.confirmedAt = new Date().toISOString();
      patch.notificationSent = false;
    }

    const appt = await store.updateAppointment(req.params.id, patch);
    if (appt.leadId && req.validated.status) {
      await store.updateLead(appt.leadId, {
        siteVisitConfirmed: appt.status === 'confirmed',
        preferredVisitTime: appt.confirmedTime || appt.requestedTime
      });
    }
    return res.json({ appointment: appt });
  });

  return router;
}

