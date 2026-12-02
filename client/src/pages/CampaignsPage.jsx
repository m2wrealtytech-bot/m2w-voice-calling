import { useEffect, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  Download,
  Lock,
  Megaphone,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Users,
  XCircle
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ConfirmActionModal,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  Modal,
  PageHeader,
  StatusNotice,
  StatusPill
} from '../components/UI.jsx';
import { apiFetch, apiRawFetch } from '../lib/api.js';
import {
  formatCampaignStatus,
  formatQueueItemStatus,
  humanizeError,
  maskPhoneDisplay
} from '../lib/friendlyErrors.js';

function getLeadEligibility(lead, { requireExplicitConsent = true, respectDnd = true } = {}) {
  const cleanPhone = String(lead.phone || '').replace(/[^\d+]/g, '');
  const hasValidPhone = Boolean(cleanPhone && /^\+?\d{8,15}$/.test(cleanPhone));
  const isDnc = Boolean(lead.doNotCall || lead.classification === 'DO_NOT_CALL');
  const hasConsent = Boolean(
    lead.consentBasis &&
    lead.consentBasis !== 'pending_verification' &&
    lead.consentBasis !== 'Customer opted out'
  );

  if (!hasValidPhone) {
    return { eligible: false, reason: 'Missing or invalid phone number', tone: 'rose' };
  }
  if (respectDnd && isDnc) {
    return { eligible: false, reason: 'Do Not Call — protected', tone: 'rose' };
  }
  if (requireExplicitConsent && !hasConsent) {
    return { eligible: false, reason: 'Consent not yet confirmed', tone: 'amber' };
  }
  return { eligible: true, reason: lead.consentBasis || 'Eligible enquiry', tone: 'emerald' };
}

function formatQueueEngineLabel(queueEngine) {
  const m = String(queueEngine?.mode || '');
  if (m === 'bullmq-redis') return 'Redis Calling Queue Active';
  if (m === 'mongodb-persistent') return 'Cloud Database Queue (Survives Restarts)';
  return 'Local Persistent Queue (Survives Restarts)';
}

export default function CampaignsPage({ uiMode = 'simple', user }) {
  const role = user?.role || 'agent';
  const canManage = role === 'admin' || role === 'manager';
  const isSalesExec = role === 'agent';

  const [campaigns, setCampaigns] = useState([]);
  const [agents, setAgents] = useState([]);
  const [leads, setLeads] = useState([]);
  const [queueEngine, setQueueEngine] = useState(null);
  const [selectedCampaignId, setSelectedCampaignId] = useState('');
  const [queueItems, setQueueItems] = useState([]);

  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState(1);
  const [leadSearch, setLeadSearch] = useState('');
  const [launchConfirmed, setLaunchConfirmed] = useState(false);
  const [csvUploading, setCsvUploading] = useState(false);
  const [csvUploadMessage, setCsvUploadMessage] = useState('');
  const [form, setForm] = useState({
    name: '',
    purpose: 'Bambora Farms project inquiry & site visit follow-up',
    agentId: '',
    leadIds: [],
    callingHoursStart: '09:30',
    callingHoursEnd: '19:00',
    maxConcurrentCalls: 2,
    maxRetries: 2,
    requireExplicitConsent: true,
    respectDnd: true
  });

  const [cancelTarget, setCancelTarget] = useState(null);
  const [busy, setBusy] = useState(true);
  const [actionBusy, setActionBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const loadAll = async (keepSelection = true) => {
    setBusy(true);
    setErrorObj(null);
    try {
      const [cRes, aRes, lRes] = await Promise.all([
        apiFetch('/api/campaigns'),
        apiFetch('/api/agents'),
        apiFetch('/api/leads')
      ]);
      const campList = cRes.campaigns || [];
      setCampaigns(campList);
      setQueueEngine(cRes.queueEngine || null);
      const agentList = aRes.agents || [];
      setAgents(agentList);
      setLeads(lRes.leads || []);

      if (!form.agentId && agentList.length > 0) {
        const def = agentList.find((a) => a.isDefault) || agentList[0];
        setForm((prev) => ({ ...prev, agentId: def.agentId }));
      }

      const targetId = keepSelection && selectedCampaignId
        ? selectedCampaignId
        : campList[0]?.campaignId || '';
      if (targetId) {
        setSelectedCampaignId(targetId);
        const qRes = await apiFetch(`/api/campaigns/${targetId}/queue`).catch(() => ({ items: [] }));
        setQueueItems(qRes.items || []);
      } else {
        setQueueItems([]);
      }
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    loadAll(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectCampaign = async (campaignId) => {
    setSelectedCampaignId(campaignId);
    try {
      const qRes = await apiFetch(`/api/campaigns/${campaignId}/queue`);
      setQueueItems(qRes.items || []);
    } catch {
      setQueueItems([]);
    }
  };

  const leadRows = leads.map((lead) => ({
    lead,
    eligibility: getLeadEligibility(lead, {
      requireExplicitConsent: form.requireExplicitConsent,
      respectDnd: form.respectDnd
    })
  }));
  const eligibleRows = leadRows.filter((r) => r.eligibility.eligible);
  const ineligibleCount = leadRows.length - eligibleRows.length;

  const filteredWizardLeads = leadRows.filter(({ lead }) => {
    if (!leadSearch.trim()) return true;
    const q = leadSearch.toLowerCase();
    return [lead.name, lead.phone, lead.city, lead.project].join(' ').toLowerCase().includes(q);
  });

  const toggleLead = (leadId, eligible) => {
    if (!eligible) return;
    setForm((prev) => ({
      ...prev,
      leadIds: prev.leadIds.includes(leadId)
        ? prev.leadIds.filter((id) => id !== leadId)
        : [...prev.leadIds, leadId]
    }));
  };

  const selectAllEligible = () => {
    setForm((prev) => ({ ...prev, leadIds: eligibleRows.map((r) => r.lead.leadId) }));
  };

  const handleWizardCsvUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCsvUploading(true);
    setCsvUploadMessage('');
    setErrorObj(null);
    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length < 2) {
        throw new Error('CSV file must include a header row and at least one contact row.');
      }
      const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
      const nameIdx = Math.max(0, headers.findIndex((h) => h.includes('name')));
      const phoneIdx = headers.findIndex((h) => h.includes('phone') || h.includes('mobile') || h.includes('number'));
      const cityIdx = headers.findIndex((h) => h.includes('city') || h.includes('location'));
      const budgetIdx = headers.findIndex((h) => h.includes('budget'));
      if (phoneIdx < 0) {
        throw new Error('CSV header must include a Phone or Mobile column.');
      }
      const contacts = lines.slice(1).map((line) => {
        const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        return {
          name: cols[nameIdx] || 'Imported Contact',
          phone: cols[phoneIdx] || '',
          city: cityIdx >= 0 ? cols[cityIdx] || '' : '',
          budget: budgetIdx >= 0 ? cols[budgetIdx] || '' : '',
          consentBasis: 'Customer submitted inquiry'
        };
      });
      const res = await apiFetch('/api/leads/import', {
        method: 'POST',
        body: JSON.stringify({ leads: contacts, confirmConsent: true, consentBasis: 'Customer submitted inquiry' })
      });
      const lRes = await apiFetch('/api/leads');
      setLeads(lRes.leads || []);
      setCsvUploadMessage(
        `Imported ${res.imported ?? 0} contact(s) (${res.duplicatesSkipped ?? 0} duplicates skipped, ${res.invalidSkipped ?? 0} invalid numbers skipped).`
      );
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setCsvUploading(false);
      e.target.value = '';
    }
  };

  const handleSaveCampaign = async (startImmediately = false) => {
    setActionBusy(true);
    setErrorObj(null);
    setNotice(null);
    try {
      const created = await apiFetch('/api/campaigns', {
        method: 'POST',
        body: JSON.stringify(form)
      });
      const campId = created.campaign.campaignId;
      if (startImmediately) {
        const started = await apiFetch(`/api/campaigns/${campId}/start`, { method: 'POST' });
        setNotice(
          started.summary?.queued > 0
            ? `Campaign started cleanly: ${started.summary.queued} customer(s) queued to call.`
            : 'Campaign saved & checked: calls are paused until the calling line (+917971414478) is verified ready.'
        );
      } else {
        setNotice(`Campaign "${created.campaign.name}" saved as draft.`);
      }
      setWizardOpen(false);
      setWizardStep(1);
      setForm((prev) => ({ ...prev, name: '', leadIds: [] }));
      setSelectedCampaignId(campId);
      await loadAll(true);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setActionBusy(false);
    }
  };

  const runCampaignAction = async (campaignId, action) => {
    setActionBusy(true);
    setErrorObj(null);
    setNotice(null);
    try {
      const res = await apiFetch(`/api/campaigns/${campaignId}/${action}`, { method: 'POST' });
      if (action === 'start') {
        setNotice(
          res.summary?.queued > 0
            ? `Campaign started: ${res.summary.queued} queued (${res.summary.dncSkipped || 0} DNC skipped, ${res.summary.invalidPhoneSkipped || 0} invalid phone blocked).`
            : 'Campaign queued check finished. Waiting for calling line readiness before dialing.'
        );
      } else if (action === 'pause') {
        setNotice('Campaign paused. No new calls will be started.');
      } else if (action === 'resume') {
        setNotice(res.resumed ? 'Campaign resumed.' : 'Campaign remains paused until calling line is ready and calls remain in queue.');
      } else if (action === 'cancel') {
        setCancelTarget(null);
        setNotice('Campaign cancelled and queued dials stopped.');
      }
      await loadAll(true);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setActionBusy(false);
    }
  };

  const handleExportCsv = async (campaign) => {
    try {
      const res = await apiRawFetch(`/api/campaigns/${campaign.campaignId}/export`);
      if (!res.ok) throw new Error('Unable to export campaign results');
      const text = await res.text();
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${campaign.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-results.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  if (busy && campaigns.length === 0) return <LoadingState label="Loading calling campaigns..." />;

  const selectedCampaign = campaigns.find((c) => c.campaignId === selectedCampaignId) || null;

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Batch Customer Outreach"
        title="Campaigns"
        subtitle="Call selected opted-in customers during business hours using +917971414478."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {queueEngine && (
              <StatusPill tone="teal">
                <ShieldCheck className="w-3.5 h-3.5" />
                {formatQueueEngineLabel(queueEngine)}
              </StatusPill>
            )}
            <button
              type="button"
              onClick={() => loadAll(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-50"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh
            </button>
            {canManage && (
              <button
                type="button"
                onClick={() => { setWizardStep(1); setWizardOpen(true); }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold px-4 py-2"
              >
                <Plus className="w-4 h-4" /> Create Campaign
              </button>
            )}
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      {!canManage && (
        <StatusNotice type="info" title="View-Only Access for Sales Executives">
          Campaign creation, launching, pausing, and CSV exports are restricted to Managers and Administrators.
        </StatusNotice>
      )}

      {/* Campaigns List + Selected Campaign Queue */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-1">
          <CardHeader title={`Your Campaigns (${campaigns.length})`} subtitle="Select a campaign to view customer queue" />
          {campaigns.length === 0 ? (
            <EmptyState
              icon={Megaphone}
              title="No campaigns yet"
              description="Create a campaign to follow up with interested Bambora Farms customers."
              action={
                canManage ? (
                  <button
                    type="button"
                    onClick={() => setWizardOpen(true)}
                    className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold"
                  >
                    Create First Campaign
                  </button>
                ) : null
              }
            />
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {campaigns.map((camp) => {
                const active = camp.campaignId === selectedCampaignId;
                const statusTone = camp.status === 'running'
                  ? 'emerald'
                  : camp.status === 'cancelled' || camp.status === 'failed'
                    ? 'rose'
                    : camp.status === 'paused'
                      ? 'amber'
                      : 'slate';
                return (
                  <button
                    key={camp.campaignId}
                    type="button"
                    onClick={() => selectCampaign(camp.campaignId)}
                    className={`w-full text-left p-4 transition ${
                      active ? 'bg-teal-50/70 dark:bg-teal-950/40' : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-semibold text-sm text-slate-900 dark:text-white">{camp.name}</div>
                      <StatusPill tone={statusTone}>{formatCampaignStatus(camp.status)}</StatusPill>
                    </div>
                    <div className="text-[11px] text-slate-500 mt-1">
                      {camp.leadIds?.length || 0} selected · {camp.callingHoursStart}–{camp.callingHoursEnd} IST
                    </div>
                    <div className="flex flex-wrap gap-2 text-[11px] text-slate-600 dark:text-slate-300 mt-2">
                      <span>Completed: <strong>{camp.stats?.completed || 0}</strong></span>
                      <span>Queued: <strong>{camp.stats?.queued || 0}</strong></span>
                      <span>Blocked/Skipped: <strong>{(camp.stats?.dncSkipped || 0) + (camp.stats?.failed || 0)}</strong></span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader
            title={selectedCampaign ? selectedCampaign.name : 'Campaign Details'}
            subtitle={
              selectedCampaign
                ? `${selectedCampaign.purpose || 'Bambora Farms outreach'} · Calling hours ${selectedCampaign.callingHoursStart}–${selectedCampaign.callingHoursEnd} IST`
                : 'Select a campaign on the left'
            }
            action={
              selectedCampaign && canManage && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {(selectedCampaign.status === 'draft' || selectedCampaign.status === 'scheduled') && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => runCampaignAction(selectedCampaign.campaignId, 'start')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-teal-600 text-white text-xs font-semibold hover:bg-teal-700 disabled:opacity-50"
                    >
                      <Play className="w-3.5 h-3.5" /> Start
                    </button>
                  )}
                  {selectedCampaign.status === 'running' && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => runCampaignAction(selectedCampaign.campaignId, 'pause')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-500 text-white text-xs font-semibold hover:bg-amber-600 disabled:opacity-50"
                    >
                      <Pause className="w-3.5 h-3.5" /> Pause
                    </button>
                  )}
                  {selectedCampaign.status === 'paused' && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => runCampaignAction(selectedCampaign.campaignId, 'resume')}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-teal-600 text-white text-xs font-semibold hover:bg-teal-700 disabled:opacity-50"
                    >
                      <Play className="w-3.5 h-3.5" /> Resume
                    </button>
                  )}
                  {selectedCampaign.status !== 'cancelled' && selectedCampaign.status !== 'completed' && (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => setCancelTarget(selectedCampaign)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-200 bg-rose-50 text-rose-700 text-xs font-semibold hover:bg-rose-100 disabled:opacity-50"
                    >
                      <XCircle className="w-3.5 h-3.5" /> Cancel
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleExportCsv(selectedCampaign)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50"
                  >
                    <Download className="w-3.5 h-3.5" /> Export
                  </button>
                </div>
              )
            }
          />

          {!selectedCampaign ? (
            <EmptyState title="No campaign selected" description="Pick a campaign from the left to inspect its customer call queue." />
          ) : queueItems.length === 0 ? (
            <EmptyState
              icon={Users}
              title="Queue not prepared yet"
              description={
                canManage
                  ? 'Click Start above to run automatic phone, DNC, consent, and calling-line safety checks on the selected customers.'
                  : 'Waiting for a manager to start this campaign.'
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-4 py-2.5">Customer</th>
                    <th className="px-4 py-2.5">Phone</th>
                    <th className="px-4 py-2.5">Call Status</th>
                    <th className="px-4 py-2.5">Details / Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {queueItems.map((item) => (
                    <tr key={item.itemId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3 font-semibold text-slate-900 dark:text-white">{item.leadName}</td>
                      <td className="px-4 py-3 font-mono text-slate-600 dark:text-slate-300">
                        {item.leadPhone ? (isSalesExec ? maskPhoneDisplay(item.leadPhone) : item.leadPhone) : 'Missing'}
                      </td>
                      <td className="px-4 py-3">
                        <StatusPill
                          tone={
                            item.status === 'completed' || item.status === 'queued'
                              ? 'emerald'
                              : item.status.startsWith('blocked') || item.status === 'cancelled'
                                ? 'rose'
                                : 'amber'
                          }
                        >
                          {formatQueueItemStatus(item.status)}
                        </StatusPill>
                      </td>
                      <td className="px-4 py-3 text-slate-500">{item.errorReason || 'Ready'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {/* 6-Step Campaign Wizard Modal */}
      <Modal
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        title={`Create Campaign — Step ${wizardStep} of 6`}
        subtitle="Only eligible customers with valid phone numbers, Do Not Call protection, and recorded consent can be included."
        maxWidth="max-w-3xl"
        footer={
          <div className="w-full flex items-center justify-between">
            <button
              type="button"
              disabled={wizardStep === 1}
              onClick={() => setWizardStep((s) => Math.max(1, s - 1))}
              className="px-3.5 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium disabled:opacity-40"
            >
              Back
            </button>
            <div className="flex items-center gap-2">
              {wizardStep < 6 ? (
                <button
                  type="button"
                  disabled={
                    (wizardStep === 1 && !form.name.trim()) ||
                    (wizardStep === 2 && !form.agentId) ||
                    (wizardStep === 3 && form.leadIds.length === 0)
                  }
                  onClick={() => setWizardStep((s) => Math.min(6, s + 1))}
                  className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold disabled:opacity-40"
                >
                  Next Step
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => handleSaveCampaign(false)}
                    className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50"
                  >
                    Save Draft
                  </button>
                  <button
                    type="button"
                    disabled={actionBusy || !launchConfirmed}
                    onClick={() => handleSaveCampaign(true)}
                    className="px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white text-xs font-semibold disabled:opacity-40"
                  >
                    {actionBusy ? 'Launching...' : 'Confirm and Launch'}
                  </button>
                </>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-4 text-xs">
          {/* 6-Step Stepper Bar */}
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-1.5 text-center text-[10px] font-semibold">
            {[
              'Step 1 — Campaign Name',
              'Step 2 — Select Agent',
              'Step 3 — Upload CSV / Leads',
              'Step 4 — Calling Schedule',
              'Step 5 — Review Costs & Contacts',
              'Step 6 — Confirm & Launch'
            ].map((lbl, idx) => (
              <div
                key={lbl}
                className={`py-1.5 px-2 rounded-lg border ${
                  wizardStep === idx + 1
                    ? 'bg-teal-50 border-teal-300 text-teal-800 dark:bg-teal-950/60 dark:border-teal-700 dark:text-teal-300'
                    : wizardStep > idx + 1
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-slate-50 border-slate-200 text-slate-400'
                }`}
              >
                {lbl}
              </div>
            ))}
          </div>

          {wizardStep === 1 && (
            <div className="space-y-3 pt-2">
              <label className="block space-y-1">
                <span className="font-semibold">Campaign Name</span>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder="e.g., Bambora Farms Weekend Visit Follow-ups"
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-semibold">Call Purpose</span>
                <input
                  type="text"
                  value={form.purpose}
                  onChange={(e) => setForm((p) => ({ ...p, purpose: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
            </div>
          )}

          {wizardStep === 2 && (
            <div className="space-y-3 pt-2">
              <label className="block space-y-1">
                <span className="font-semibold">Select AI Calling Assistant</span>
                <select
                  value={form.agentId}
                  onChange={(e) => setForm((p) => ({ ...p, agentId: e.target.value }))}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  {agents.map((a) => (
                    <option key={a.agentId} value={a.agentId}>{a.name} (+917971414478)</option>
                  ))}
                </select>
              </label>
              <p className="text-[11px] text-slate-500">
                Calls use the verified live script deployed on +917971414478 with natural Hindi, Hinglish, and English support.
              </p>
            </div>
          )}

          {wizardStep === 3 && (
            <div className="space-y-3 pt-1">
              <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-3 flex flex-wrap items-center justify-between gap-2 bg-slate-50/60 dark:bg-slate-900/40">
                <div>
                  <div className="font-semibold text-slate-800 dark:text-slate-200">Upload Excel / CSV Contacts (Optional)</div>
                  <div className="text-[11px] text-slate-500">Validates phone numbers, skips duplicates, and adds contacts to your CRM list below.</div>
                </div>
                <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-teal-300 bg-white dark:bg-slate-950 text-teal-700 dark:text-teal-300 font-semibold cursor-pointer">
                  <Plus className="w-3.5 h-3.5" />
                  {csvUploading ? 'Validating CSV...' : 'Upload CSV File'}
                  <input type="file" accept=".csv" onChange={handleWizardCsvUpload} className="hidden" />
                </label>
              </div>
              {csvUploadMessage && (
                <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-[11px] font-medium">
                  {csvUploadMessage}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-slate-600 dark:text-slate-300">
                  <strong>{form.leadIds.length}</strong> selected · <strong>{eligibleRows.length}</strong> eligible · <strong>{ineligibleCount}</strong> protected/locked
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={selectAllEligible}
                    className="px-2.5 py-1 rounded-lg bg-teal-50 text-teal-700 font-semibold border border-teal-200"
                  >
                    Select All Eligible ({eligibleRows.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setForm((p) => ({ ...p, leadIds: [] }))}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 font-semibold text-slate-600"
                  >
                    Clear
                  </button>
                </div>
              </div>

              <input
                type="text"
                value={leadSearch}
                onChange={(e) => setLeadSearch(e.target.value)}
                placeholder="Search customers by name, city or phone..."
                className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              />

              <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl">
                {filteredWizardLeads.map(({ lead, eligibility }) => {
                  const checked = form.leadIds.includes(lead.leadId);
                  return (
                    <label
                      key={lead.leadId}
                      className={`flex items-center justify-between gap-3 px-3 py-2.5 ${
                        eligibility.eligible ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/40' : 'opacity-60 bg-slate-50/70 dark:bg-slate-900/50 cursor-not-allowed'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          disabled={!eligibility.eligible}
                          checked={checked}
                          onChange={() => toggleLead(lead.leadId, eligibility.eligible)}
                        />
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 dark:text-white truncate">{lead.name}</div>
                          <div className="text-[11px] text-slate-500">
                            {lead.phone || 'No Phone'} · {lead.city || 'Udaipur'}
                          </div>
                        </div>
                      </div>
                      <StatusPill tone={eligibility.tone}>
                        {!eligibility.eligible && <Lock className="w-3 h-3" />}
                        {eligibility.reason}
                      </StatusPill>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {wizardStep === 4 && (
            <div className="space-y-3 pt-2">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="font-semibold">Calling Start Time (IST)</span>
                  <input
                    type="time"
                    value={form.callingHoursStart}
                    onChange={(e) => setForm((p) => ({ ...p, callingHoursStart: e.target.value }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-semibold">Calling Stop Time (IST)</span>
                  <input
                    type="time"
                    value={form.callingHoursEnd}
                    onChange={(e) => setForm((p) => ({ ...p, callingHoursEnd: e.target.value }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="font-semibold">Max Retries on No Answer</span>
                  <input
                    type="number"
                    min={0}
                    max={3}
                    value={form.maxRetries}
                    onChange={(e) => setForm((p) => ({ ...p, maxRetries: Number(e.target.value) || 0 }))}
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-semibold">Timezone</span>
                  <input
                    type="text"
                    disabled
                    value="Asia/Kolkata (IST)"
                    className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-500"
                  />
                </label>
              </div>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.respectDnd}
                  onChange={(e) => setForm((p) => ({ ...p, respectDnd: e.target.checked }))}
                />
                <span>Always block customers marked Do Not Call (Recommended)</span>
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={form.requireExplicitConsent}
                  onChange={(e) => setForm((p) => ({ ...p, requireExplicitConsent: e.target.checked }))}
                />
                <span>Only call customers with recorded consent / inquiry opt-in</span>
              </label>
            </div>
          )}

          {wizardStep === 5 && (
            <div className="space-y-3 pt-2">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-slate-50/70 dark:bg-slate-950/30">
                  <div className="text-[11px] text-slate-500">Approved Contacts to Call</div>
                  <div className="text-lg font-bold text-slate-900 dark:text-white mt-0.5">{form.leadIds.length}</div>
                </div>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-slate-50/70 dark:bg-slate-950/30">
                  <div className="text-[11px] text-slate-500">Excluded (Do Not Call / No Consent)</div>
                  <div className="text-lg font-bold text-amber-700 dark:text-amber-300 mt-0.5">{ineligibleCount}</div>
                </div>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 bg-slate-50/70 dark:bg-slate-950/30">
                  <div className="text-[11px] text-slate-500">Max Dial Attempts (with Retries)</div>
                  <div className="text-lg font-bold text-slate-900 dark:text-white mt-0.5">
                    {form.leadIds.length * (1 + Number(form.maxRetries || 0))}
                  </div>
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-1.5 bg-white dark:bg-slate-950">
                <div className="font-semibold text-slate-900 dark:text-white">Estimated Usage &amp; Calling Policy</div>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  Outbound calls place real phone calls from <strong>+917971414478</strong> and use your active calling balance per connected minute. Unanswered calls and Do Not Call contacts are never billed as connected conversations.
                </p>
              </div>
            </div>
          )}

          {wizardStep === 6 && (
            <div className="space-y-3 pt-2">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-4 space-y-2 bg-slate-50/70 dark:bg-slate-950/30">
                <div className="font-semibold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Ready to Save or Launch Campaign
                </div>
                <div>Campaign: <strong>{form.name}</strong></div>
                <div>Purpose: <strong>{form.purpose}</strong></div>
                <div>Calling Number: <strong className="font-mono">+917971414478</strong></div>
                <div>Eligible Customers Selected: <strong>{form.leadIds.length}</strong></div>
                <div>Calling Hours: <strong>{form.callingHoursStart} – {form.callingHoursEnd} IST</strong></div>
              </div>
              <label className="flex items-start gap-2.5 p-3 rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50/60 dark:bg-teal-950/30 cursor-pointer">
                <input
                  type="checkbox"
                  checked={launchConfirmed}
                  onChange={(e) => setLaunchConfirmed(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-slate-800 dark:text-slate-200 font-medium">
                  I confirm these {form.leadIds.length} contacts have valid inquiry consent and approve launching outbound calls during {form.callingHoursStart}–{form.callingHoursEnd} IST.
                </span>
              </label>
              <StatusNotice type="info" title="Safety Guardrails Active">
                <span className="inline-flex items-center gap-1">
                  <Ban className="w-3.5 h-3.5" /> Do Not Call numbers, missing phones, and unconsented leads are blocked automatically even if CRM data changes before launch.
                </span>
              </StatusNotice>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmActionModal
        open={Boolean(cancelTarget)}
        onClose={() => setCancelTarget(null)}
        onConfirm={() => cancelTarget && runCampaignAction(cancelTarget.campaignId, 'cancel')}
        busy={actionBusy}
        title="Cancel This Campaign?"
        message={`This will permanently stop pending queued calls in "${cancelTarget?.name}". Completed call transcripts remain saved in Call History.`}
        confirmLabel="Cancel Campaign"
        confirmTone="danger"
      />
    </div>
  );
}
