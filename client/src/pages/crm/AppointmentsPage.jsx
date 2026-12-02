import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  CalendarCheck,
  CheckCircle2,
  Plus,
  RefreshCw,
  XCircle
} from 'lucide-react';
import {
  Card,
  CardHeader,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  Modal,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  formatAppointmentStatus,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

const TIME_SLOTS = [
  '10:00 AM - 11:00 AM',
  '11:00 AM - 12:00 PM',
  '12:00 PM - 01:00 PM',
  '03:00 PM - 04:00 PM',
  '04:00 PM - 05:00 PM',
  '05:00 PM - 06:00 PM'
];

export default function AppointmentsPage({ uiMode = 'simple', user, onRefreshNotifications }) {
  const isSalesExec = user?.role === 'agent';
  const [appointments, setAppointments] = useState([]);
  const [tab, setTab] = useState('pending'); // 'pending' | 'confirmed' | 'completed' | 'cancelled' | 'all'
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [confirmForm, setConfirmForm] = useState({ confirmedDateIso: '', confirmedTimeSlot: '11:00 AM - 12:00 PM', assignedTo: 'Sales Coordinator', notes: '' });
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({ leadName: '', leadPhone: '', requestedTime: '', notes: '' });

  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const load = async () => {
    setBusy(true);
    setErrorObj(null);
    try {
      const res = await apiFetch('/api/appointments');
      setAppointments(res.appointments || []);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    load();
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      load();
    }, 25_000);
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const openConfirmModal = (appt) => {
    setErrorObj(null);
    setConfirmTarget(appt);
    setConfirmForm({
      confirmedDateIso: appt.confirmedDateIso || (appt.dateNeedsConfirmation ? '' : appt.resolvedDateIso || ''),
      confirmedTimeSlot: appt.confirmedTimeSlot || '11:00 AM - 12:00 PM',
      assignedTo: appt.assignedTo || 'Sales Coordinator',
      notes: appt.notes || ''
    });
  };

  const handleConfirmVisit = async (e) => {
    e.preventDefault();
    if (!confirmTarget) return;
    setSaving(true);
    setErrorObj(null);
    setNotice(null);
    try {
      await apiFetch(`/api/appointments/${confirmTarget.appointmentId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: 'confirmed',
          confirmedDateIso: confirmForm.confirmedDateIso,
          confirmedTimeSlot: confirmForm.confirmedTimeSlot,
          confirmedTime: `${confirmForm.confirmedDateIso} · ${confirmForm.confirmedTimeSlot}`,
          assignedTo: confirmForm.assignedTo,
          notes: confirmForm.notes
        })
      });
      setConfirmTarget(null);
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('Site visit confirmed with verified calendar date and time slot.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleStatusChange = async (appt, status) => {
    setSaving(true);
    setErrorObj(null);
    try {
      await apiFetch(`/api/appointments/${appt.appointmentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status })
      });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice(`Site visit updated to ${formatAppointmentStatus(status)}.`);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateVisit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrorObj(null);
    try {
      await apiFetch('/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          leadName: createForm.leadName,
          leadPhone: createForm.leadPhone,
          requestedTime: createForm.requestedTime,
          notes: createForm.notes,
          status: 'requested'
        })
      });
      setCreateOpen(false);
      setCreateForm({ leadName: '', leadPhone: '', requestedTime: '', notes: '' });
      await load();
      if (onRefreshNotifications) onRefreshNotifications();
      setNotice('Site visit request logged as Waiting for Confirmation.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const pendingList = appointments.filter((a) => !['confirmed', 'completed', 'cancelled'].includes(a.status) && !a.siteVisitConfirmed);
  const confirmedList = appointments.filter((a) => a.status === 'confirmed' || (a.siteVisitConfirmed && a.status !== 'completed' && a.status !== 'cancelled'));
  const completedList = appointments.filter((a) => a.status === 'completed');
  const cancelledList = appointments.filter((a) => a.status === 'cancelled');

  const visibleList = tab === 'pending'
    ? pendingList
    : tab === 'confirmed'
      ? confirmedList
      : tab === 'completed'
        ? completedList
        : tab === 'cancelled'
          ? cancelledList
          : appointments;

  if (busy && appointments.length === 0) return <LoadingState label="Loading site visits & follow-ups..." />;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Site Visit Coordination"
        title="Visits & Follow-ups"
        subtitle="Customer-requested visit dates like 'Sunday' or 'tomorrow' always wait for exact team confirmation."
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={load}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold"
            >
              <Plus className="w-4 h-4" /> Log Visit Request
            </button>
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {[
          { id: 'pending', label: `Waiting for Confirmation (${pendingList.length})` },
          { id: 'confirmed', label: `Confirmed (${confirmedList.length})` },
          { id: 'completed', label: `Completed (${completedList.length})` },
          { id: 'cancelled', label: `Cancelled (${cancelledList.length})` },
          { id: 'all', label: `All (${appointments.length})` }
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`px-3.5 py-1.5 rounded-full border font-semibold ${
              tab === t.id
                ? 'bg-teal-600 text-white border-teal-600'
                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      <Card>
        <CardHeader
          title="Site Visit Schedule & Pending Confirmations"
          subtitle="Always confirm exact calendar date and time slot with customer before finalizing"
        />
        {visibleList.length === 0 ? (
          <EmptyState
            icon={CalendarCheck}
            title="No site visits in this tab"
            description="When customers express interest in visiting Bambora Farms during a call, their visit request appears here."
          />
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {visibleList.map((appt) => {
              const phoneDisplay = appt.leadPhone
                ? (isSalesExec ? maskPhoneDisplay(appt.leadPhone) : appt.leadPhone)
                : 'No phone';
              const isConfirmed = appt.status === 'confirmed' || appt.siteVisitConfirmed;
              return (
                <div key={appt.appointmentId} className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4 text-xs">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white">{appt.leadName}</span>
                      <span className="font-mono text-slate-500">{phoneDisplay}</span>
                      <StatusPill tone={isConfirmed ? 'emerald' : appt.status === 'cancelled' ? 'rose' : 'amber'}>
                        {formatAppointmentStatus(appt.status)}
                      </StatusPill>
                      {appt.isSample && (
                        <StatusPill tone="slate">Sample</StatusPill>
                      )}
                    </div>

                    <div className="text-slate-600 dark:text-slate-300">
                      Customer asked for: <strong>{appt.requestedTime}</strong>
                      {isConfirmed && appt.confirmedTime && (
                        <span className="ml-2 text-emerald-700 dark:text-emerald-400 font-semibold">
                          → Confirmed: {appt.confirmedTime}
                        </span>
                      )}
                    </div>

                    {!isConfirmed && appt.status !== 'cancelled' && appt.ambiguityReason && (
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300 text-[11px]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                        <span>{appt.ambiguityReason}</span>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                      <span>Coordinator: <strong>{appt.assignedTo || 'Sales Coordinator'}</strong></span>
                      <span>Logged: {formatDateTime(appt.createdAt)}</span>
                      <span>{appt.notificationSent ? 'Team notified' : 'No automated reminder sent yet'}</span>
                      {appt.sourceCallId && (
                        <Link to={`/calls/${appt.sourceCallId}`} className="text-teal-700 dark:text-teal-400 font-semibold hover:underline">
                          View Source Call
                        </Link>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {appt.status !== 'cancelled' && appt.status !== 'completed' && (
                      <button
                        type="button"
                        onClick={() => openConfirmModal(appt)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {isConfirmed ? 'Reschedule' : 'Confirm Exact Date & Time'}
                      </button>
                    )}
                    {isConfirmed && appt.status !== 'completed' && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleStatusChange(appt, 'completed')}
                        className="px-3 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 text-emerald-700 font-semibold hover:bg-emerald-100"
                      >
                        Mark Visited
                      </button>
                    )}
                    {appt.status !== 'cancelled' && appt.status !== 'completed' && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleStatusChange(appt, 'cancelled')}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 font-semibold hover:bg-rose-100"
                      >
                        <XCircle className="w-3.5 h-3.5" /> Cancel
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Confirm Exact Date & Time Modal */}
      <Modal
        open={Boolean(confirmTarget)}
        onClose={() => setConfirmTarget(null)}
        title={`Confirm Site Visit: ${confirmTarget?.leadName || ''}`}
        subtitle={`Customer originally mentioned: "${confirmTarget?.requestedTime || ''}". Select verified calendar date & time.`}
        footer={
          <>
            <button type="button" onClick={() => setConfirmTarget(null)} className="px-3.5 py-2 rounded-lg border text-xs font-medium">Cancel</button>
            <button type="submit" form="confirm-visit-form" disabled={saving || !confirmForm.confirmedDateIso} className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold disabled:opacity-40">
              {saving ? 'Saving...' : 'Confirm Site Visit'}
            </button>
          </>
        }
      >
        <form id="confirm-visit-form" onSubmit={handleConfirmVisit} className="space-y-3 text-xs">
          {confirmTarget?.resolvedDateIso && (
            <StatusNotice type="info" title="Suggested Calendar Date">
              Based on when the customer called, "{confirmTarget.requestedTime}" may refer to <strong>{confirmTarget.resolvedDateIso}</strong>. Please confirm directly with the customer before saving.
            </StatusNotice>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="font-semibold">Exact Visit Date (Calendar)</span>
              <input
                type="date"
                required
                value={confirmForm.confirmedDateIso}
                onChange={(e) => setConfirmForm((p) => ({ ...p, confirmedDateIso: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">Time Slot</span>
              <select
                value={confirmForm.confirmedTimeSlot}
                onChange={(e) => setConfirmForm((p) => ({ ...p, confirmedTimeSlot: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              >
                {TIME_SLOTS.map((slot) => (
                  <option key={slot} value={slot}>{slot}</option>
                ))}
              </select>
            </label>
          </div>
          <label className="block space-y-1">
            <span className="font-semibold">Assigned Sales Coordinator</span>
            <input
              type="text"
              value={confirmForm.assignedTo}
              onChange={(e) => setConfirmForm((p) => ({ ...p, assignedTo: e.target.value }))}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </label>
          <label className="block space-y-1">
            <span className="font-semibold">Notes</span>
            <textarea
              rows={2}
              value={confirmForm.notes}
              onChange={(e) => setConfirmForm((p) => ({ ...p, notes: e.target.value }))}
              className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
            />
          </label>
        </form>
      </Modal>

      {/* Log New Visit Request Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Log Site Visit Request"
        footer={
          <>
            <button type="button" onClick={() => setCreateOpen(false)} className="px-3.5 py-2 rounded-lg border text-xs font-medium">Cancel</button>
            <button type="submit" form="create-visit-form" disabled={saving} className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold">
              {saving ? 'Saving...' : 'Save Visit Request'}
            </button>
          </>
        }
      >
        <form id="create-visit-form" onSubmit={handleCreateVisit} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="font-semibold">Customer Name</span>
            <input required type="text" value={createForm.leadName} onChange={(e) => setCreateForm((p) => ({ ...p, leadName: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
          </label>
          <label className="block space-y-1">
            <span className="font-semibold">Phone Number</span>
            <input type="tel" value={createForm.leadPhone} onChange={(e) => setCreateForm((p) => ({ ...p, leadPhone: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
          </label>
          <label className="block space-y-1">
            <span className="font-semibold">Customer Requested Time</span>
            <input required type="text" value={createForm.requestedTime} onChange={(e) => setCreateForm((p) => ({ ...p, requestedTime: e.target.value }))} placeholder="e.g., Sunday morning or 2026-11-20 11:00 AM" className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
          </label>
          <label className="block space-y-1">
            <span className="font-semibold">Notes</span>
            <textarea rows={2} value={createForm.notes} onChange={(e) => setCreateForm((p) => ({ ...p, notes: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
          </label>
        </form>
      </Modal>
    </div>
  );
}

