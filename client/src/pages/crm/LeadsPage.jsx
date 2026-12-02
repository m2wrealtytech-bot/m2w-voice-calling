import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Download,
  FileSpreadsheet,
  PhoneOutgoing,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Users
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  ConfirmActionModal,
  EmptyState,
  FriendlyErrorNotice,
  LoadingState,
  Modal,
  PageHeader,
  PaginationBar,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { apiFetch, apiRawFetch, formatDateTime } from '../../lib/api.js';
import {
  formatHumanDuration,
  formatLeadStatusLabel,
  humanizeError,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

function parseCsvMatrix(text = '') {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const s = String(text || '').trim();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '"' && inQuotes && s[i + 1] === '"') {
      cell += '"';
      i += 1;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      row.push(cell.trim());
      cell = '';
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some(Boolean)) rows.push(row);
  }
  return rows;
}

function previewNormalizePhone(raw = '') {
  const digits = String(raw || '').replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (/^\+?\d{10}$/.test(digits.replace('+', ''))) return `+91${digits.replace('+', '')}`;
  if (/^91\d{10}$/.test(digits)) return `+${digits}`;
  if (/^\+\d{8,15}$/.test(digits)) return digits;
  return '';
}

export default function LeadsPage({ uiMode = 'simple', user, onRefreshNotifications }) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const role = user?.role || 'agent';
  const canDeleteOrExport = role === 'admin' || role === 'manager';
  const isSalesExec = role === 'agent';

  const [leads, setLeads] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const limit = 20;

  const [q, setQ] = useState('');
  const [classification, setClassification] = useState('');
  const [selectedLeadId, setSelectedLeadId] = useState(() => searchParams.get('lead') || '');
  const [profile, setProfile] = useState(null);
  const [profileBusy, setProfileBusy] = useState(false);

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', phone: '', city: '', budget: '', propertyType: 'Weekend Farmhouse Plot', consentBasis: 'Customer submitted inquiry' });

  const [importOpen, setImportOpen] = useState(false);
  const [csvText, setCsvText] = useState('');
  const [csvMatrix, setCsvMatrix] = useState([]);
  const [colMap, setColMap] = useState({ name: 0, phone: 1, city: 2, budget: 3, email: -1, consentBasis: -1 });
  const [importConsentChecked, setImportConsentChecked] = useState(false);
  const [importResult, setImportResult] = useState(null);

  const [noteText, setNoteText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const load = useCallback(async (targetPage = page) => {
    setBusy(true);
    setErrorObj(null);
    try {
      const params = new URLSearchParams({ page: String(targetPage), limit: String(limit) });
      if (q.trim()) params.set('q', q.trim());
      if (classification) params.set('classification', classification);
      const res = await apiFetch(`/api/leads?${params.toString()}`);
      setLeads(res.leads || []);
      setTotal(res.total ?? (res.leads || []).length);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setBusy(false);
    }
  }, [page, q, classification]);

  useEffect(() => {
    load(page);
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      load(page);
    }, 25_000);
    const onFocus = () => load(page);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [page, classification, load]);

  useEffect(() => {
    const leadId = searchParams.get('lead');
    if (leadId) setSelectedLeadId(leadId);
  }, [searchParams]);

  useEffect(() => {
    if (!selectedLeadId) {
      setProfile(null);
      return;
    }
    setProfileBusy(true);
    apiFetch(`/api/leads/${selectedLeadId}`)
      .then((res) => setProfile(res))
      .catch((err) => setErrorObj(humanizeError(err)))
      .finally(() => setProfileBusy(false));
  }, [selectedLeadId]);

  const handleAddLead = async (e) => {
    e.preventDefault();
    setSaving(true);
    setErrorObj(null);
    try {
      const res = await apiFetch('/api/leads', {
        method: 'POST',
        body: JSON.stringify({ ...addForm, classification: 'WARM' })
      });
      setAddModalOpen(false);
      setAddForm({ name: '', phone: '', city: '', budget: '', propertyType: 'Weekend Farmhouse Plot', consentBasis: 'Customer submitted inquiry' });
      setNotice(`Added customer "${res.lead.name}".`);
      await load(1);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleCsvInput = (raw) => {
    setCsvText(raw);
    const matrix = parseCsvMatrix(raw);
    setCsvMatrix(matrix);
    setImportResult(null);
    if (matrix.length > 0) {
      const headers = matrix[0].map((h) => h.toLowerCase());
      const findIdx = (patterns) => headers.findIndex((h) => patterns.some((p) => h.includes(p)));
      setColMap({
        name: Math.max(0, findIdx(['name', 'customer', 'full'])),
        phone: Math.max(0, findIdx(['phone', 'mobile', 'tel', 'number'])),
        city: findIdx(['city', 'location', 'place']),
        budget: findIdx(['budget', 'price']),
        email: findIdx(['email', 'mail']),
        consentBasis: findIdx(['consent', 'opt', 'source'])
      });
    }
  };

  const parsedImportPreview = (() => {
    if (csvMatrix.length < 2) return [];
    const existingSet = new Set(leads.map((l) => previewNormalizePhone(l.normalizedPhone || l.phone)).filter(Boolean));
    const seenInCsv = new Set();
    return csvMatrix.slice(1).map((cols, idx) => {
      const name = cols[colMap.name] || '';
      const rawPhone = cols[colMap.phone] || '';
      const norm = previewNormalizePhone(rawPhone);
      const isDuplicate = Boolean(norm && (existingSet.has(norm) || seenInCsv.has(norm)));
      if (norm) seenInCsv.add(norm);
      return {
        rowNum: idx + 1,
        name,
        rawPhone,
        normalizedPhone: norm,
        city: colMap.city >= 0 ? (cols[colMap.city] || '') : '',
        budget: colMap.budget >= 0 ? (cols[colMap.budget] || '') : '',
        email: colMap.email >= 0 ? (cols[colMap.email] || '') : '',
        consentBasis: importConsentChecked
          ? (colMap.consentBasis >= 0 && cols[colMap.consentBasis] ? cols[colMap.consentBasis] : 'Imported opted-in list')
          : 'pending_verification',
        isDuplicate,
        invalidPhone: Boolean(rawPhone && !norm)
      };
    }).filter((r) => r.name);
  })();

  const handleImportSubmit = async () => {
    const validRows = parsedImportPreview.filter((r) => !r.invalidPhone);
    if (validRows.length === 0) return;
    setSaving(true);
    setErrorObj(null);
    try {
      const res = await apiFetch('/api/leads/import', {
        method: 'POST',
        body: JSON.stringify({
          leads: validRows.map((r) => ({
            name: r.name,
            phone: r.normalizedPhone || r.rawPhone,
            city: r.city,
            budget: r.budget,
            email: r.email,
            consentBasis: r.consentBasis
          }))
        })
      });
      setImportResult(res);
      await load(1);
      if (onRefreshNotifications) onRefreshNotifications();
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateLead = async (leadId, patch) => {
    setErrorObj(null);
    try {
      await apiFetch(`/api/leads/${leadId}`, {
        method: 'PATCH',
        body: JSON.stringify(patch)
      });
      await load(page);
      if (selectedLeadId === leadId) {
        const refreshed = await apiFetch(`/api/leads/${leadId}`);
        setProfile(refreshed);
      }
      if (onRefreshNotifications) onRefreshNotifications();
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  const handleAddNote = async (e) => {
    e.preventDefault();
    if (!noteText.trim() || !selectedLeadId) return;
    try {
      await apiFetch(`/api/leads/${selectedLeadId}/notes`, {
        method: 'POST',
        body: JSON.stringify({ text: noteText.trim() })
      });
      setNoteText('');
      const refreshed = await apiFetch(`/api/leads/${selectedLeadId}`);
      setProfile(refreshed);
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  const handleDeleteLead = async () => {
    if (!deleteTarget) return;
    setSaving(true);
    try {
      await apiFetch(`/api/leads/${deleteTarget.leadId}`, { method: 'DELETE' });
      if (selectedLeadId === deleteTarget.leadId) setSelectedLeadId('');
      setDeleteTarget(null);
      setNotice('Customer record deleted.');
      await load(page);
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleExport = async () => {
    try {
      const res = await apiRawFetch('/api/leads/export');
      if (!res.ok) throw new Error('Permission required or export failed');
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'm2w-realty-customers.csv';
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorObj(humanizeError(err));
    }
  };

  const summaryCounts = {
    total,
    hot: leads.filter((l) => l.classification === 'HOT').length,
    human: leads.filter((l) => l.classification === 'NEEDS_HUMAN').length,
    pendingFollowup: leads.filter((l) => !l.doNotCall && l.followUpStatus === 'pending').length,
    dnc: leads.filter((l) => l.doNotCall || l.classification === 'DO_NOT_CALL').length
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Customer Directory"
        title="Customers & Leads"
        subtitle="Track customer requirements, interest levels, consent preferences, and follow-up history."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => load(page)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} /> Refresh
            </button>
            <button
              type="button"
              onClick={() => { setImportResult(null); setImportOpen(true); }}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" /> Import CSV
            </button>
            {canDeleteOrExport && (
              <button
                type="button"
                onClick={handleExport}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold hover:bg-slate-50"
              >
                <Download className="w-3.5 h-3.5" /> Export CSV
              </button>
            )}
            <button
              type="button"
              onClick={() => setAddModalOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold"
            >
              <Plus className="w-4 h-4" /> Add Customer
            </button>
          </div>
        }
      />

      {errorObj && <FriendlyErrorNotice error={errorObj} showAdvanced={uiMode === 'advanced'} onDismiss={() => setErrorObj(null)} />}
      {notice && <StatusNotice type="success">{notice}</StatusNotice>}

      {/* 5 Summary Pills */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <button type="button" onClick={() => setClassification('')} className={`px-3 py-1.5 rounded-full border font-semibold ${!classification ? 'bg-slate-900 text-white border-slate-900 dark:bg-slate-100 dark:text-slate-900' : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'}`}>
          All Customers ({summaryCounts.total})
        </button>
        <button type="button" onClick={() => setClassification('HOT')} className={`px-3 py-1.5 rounded-full border font-semibold ${classification === 'HOT' ? 'bg-rose-600 text-white border-rose-600' : 'bg-rose-50 text-rose-700 border-rose-200'}`}>
          Highly Interested ({summaryCounts.hot})
        </button>
        <button type="button" onClick={() => setClassification('NEEDS_HUMAN')} className={`px-3 py-1.5 rounded-full border font-semibold ${classification === 'NEEDS_HUMAN' ? 'bg-violet-600 text-white border-violet-600' : 'bg-violet-50 text-violet-700 border-violet-200'}`}>
          Human Assistance Needed ({summaryCounts.human})
        </button>
        <span className="px-3 py-1.5 rounded-full border bg-amber-50 text-amber-800 border-amber-200 font-semibold">
          Pending Follow-ups ({summaryCounts.pendingFollowup})
        </span>
        <button type="button" onClick={() => setClassification('DO_NOT_CALL')} className={`px-3 py-1.5 rounded-full border font-semibold ${classification === 'DO_NOT_CALL' ? 'bg-red-700 text-white border-red-700' : 'bg-red-50 text-red-700 border-red-200'}`}>
          Do Not Call ({summaryCounts.dnc})
        </button>
      </div>

      {/* Main Directory Table */}
      <Card>
        <CardHeader
          title="Customer Pipeline"
          subtitle="Click Open Profile to view complete requirements, past conversations, and notes"
        />
        <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[220px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { setPage(1); load(1); } }}
              placeholder="Search customer name, city, phone or budget..."
              className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
            />
          </div>
          <select
            value={classification}
            onChange={(e) => { setClassification(e.target.value); setPage(1); }}
            className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-xs"
          >
            <option value="">All Interest Levels</option>
            <option value="HOT">Highly Interested</option>
            <option value="WARM">Interested</option>
            <option value="COLD">Not Interested Yet</option>
            <option value="UNKNOWN">Not Assessed</option>
            <option value="NEEDS_HUMAN">Human Assistance Needed</option>
            <option value="DO_NOT_CALL">Do Not Call</option>
          </select>
          <button
            type="button"
            onClick={() => { setPage(1); load(1); }}
            className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold"
          >
            Search
          </button>
        </div>

        {busy && leads.length === 0 ? (
          <LoadingState label="Loading customer profiles..." />
        ) : leads.length === 0 ? (
          <EmptyState
            icon={Users}
            title="No customers match your search"
            description="Add a customer manually, import a CSV list, or let incoming phone calls create leads automatically."
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 dark:bg-slate-950/60 text-slate-500 uppercase text-[10px]">
                  <tr>
                    <th className="px-4 py-2.5">Customer</th>
                    <th className="px-4 py-2.5">Phone</th>
                    <th className="px-4 py-2.5">Interest Level</th>
                    <th className="px-4 py-2.5">Budget & Requirement</th>
                    <th className="px-4 py-2.5">Follow-up</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {leads.map((lead) => (
                    <tr key={lead.leadId} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                          <span>{lead.name}</span>
                          {lead.isSample && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px]">Sample</span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500">{lead.city || lead.project || 'Bambora Farms'}</div>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700 dark:text-slate-200">
                        {lead.phone ? (isSalesExec ? maskPhoneDisplay(lead.phone) : lead.phone) : (
                          <span className="text-rose-600 font-sans font-semibold">Missing phone</span>
                        )}
                      </td>
                      <td className="px-4 py-3"><ClassificationBadge value={lead.classification} /></td>
                      <td className="px-4 py-3 max-w-xs">
                        <div className="font-medium text-slate-800 dark:text-slate-200">{lead.budget || 'Budget not shared'}</div>
                        <div className="text-[11px] text-slate-500 truncate">{lead.requirementSummary || lead.propertyType || '—'}</div>
                      </td>
                      <td className="px-4 py-3">
                        <StatusPill tone={lead.followUpStatus === 'completed' ? 'emerald' : 'amber'}>
                          {lead.followUpStatus === 'completed' ? 'Completed' : 'Pending Follow-up'}
                        </StatusPill>
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setSelectedLeadId(lead.leadId)}
                            className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/50"
                          >
                            Open Profile
                          </button>
                          {!lead.doNotCall && lead.phone && (
                            <button
                              type="button"
                              onClick={() => navigate(`/outbound?leadId=${encodeURIComponent(lead.leadId)}`)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-teal-200 dark:border-teal-800 text-teal-700 dark:text-teal-300 font-semibold hover:bg-teal-50 dark:hover:bg-teal-950/50"
                              title="Call customer"
                            >
                              <PhoneOutgoing className="w-3.5 h-3.5" />
                              Call
                            </button>
                          )}
                          {canDeleteOrExport && (
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(lead)}
                              className="p-1.5 rounded-lg border border-rose-200 text-rose-600 hover:bg-rose-50"
                              title="Delete customer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <PaginationBar page={page} total={total} limit={limit} onPageChange={setPage} />
          </>
        )}
      </Card>

      {/* Customer Profile Modal */}
      <Modal
        open={Boolean(selectedLeadId)}
        onClose={() => setSelectedLeadId('')}
        title={profile?.lead?.name || 'Customer Profile'}
        subtitle={profile?.lead ? `${profile.lead.city || 'Udaipur'} · ${profile.lead.project || 'Bambora Farms'}` : ''}
        maxWidth="max-w-3xl"
      >
        {profileBusy || !profile?.lead ? (
          <LoadingState label="Loading customer profile..." />
        ) : (
          <div className="space-y-5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                <ClassificationBadge value={profile.lead.classification} />
                <StatusPill tone={profile.lead.doNotCall ? 'rose' : 'teal'}>
                  {profile.lead.doNotCall ? 'Do Not Call Protected' : `Consent: ${profile.lead.consentBasis || 'Pending Verification'}`}
                </StatusPill>
              </div>
              <div className="flex items-center gap-2">
                <select
                  value={profile.lead.classification}
                  onChange={(e) => handleUpdateLead(profile.lead.leadId, { classification: e.target.value })}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-semibold"
                >
                  {['HOT', 'WARM', 'COLD', 'NEEDS_HUMAN', 'NOT_INTERESTED', 'DO_NOT_CALL'].map((c) => (
                    <option key={c} value={c}>{formatLeadStatusLabel(c)}</option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => handleUpdateLead(profile.lead.leadId, {
                    followUpStatus: profile.lead.followUpStatus === 'completed' ? 'pending' : 'completed'
                  })}
                  className="px-2.5 py-1 rounded-lg border border-slate-200 font-semibold hover:bg-slate-50"
                >
                  {profile.lead.followUpStatus === 'completed' ? 'Re-open Follow-up' : 'Mark Follow-up Done'}
                </button>
                {!profile.lead.doNotCall && profile.lead.phone && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = profile.lead.leadId;
                      setSelectedLeadId(null);
                      navigate(`/outbound?leadId=${encodeURIComponent(targetId)}`);
                    }}
                    className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold"
                  >
                    <PhoneOutgoing className="w-3.5 h-3.5" />
                    Call Customer
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Phone Number</div>
                <div className="font-mono font-semibold mt-0.5">{profile.lead.phone || 'Not provided'}</div>
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Customer Stated Budget</div>
                <div className="font-semibold mt-0.5">{profile.lead.budget || profile.memory?.budget || 'Not discussed'}</div>
                {profile.lead.rateQuoted && (
                  <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                    Rate: {profile.lead.rateQuoted}{profile.lead.rateUnit ? ` ${profile.lead.rateUnit}` : ''}
                  </div>
                )}
              </div>
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60">
                <div className="text-[11px] text-slate-500">Preferred Property &amp; Location</div>
                <div className="font-semibold mt-0.5">
                  {profile.lead.propertyType || profile.memory?.propertyPreference || 'Bambora Farms Plot'}
                  {profile.lead.requiredPlotSize ? ` · ${profile.lead.requiredPlotSize}` : ''}
                </div>
                {(profile.lead.preferredPropertyLocation || profile.lead.city) && (
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {profile.lead.preferredPropertyLocation ? `Property: ${profile.lead.preferredPropertyLocation}` : ''}
                    {profile.lead.preferredPropertyLocation && profile.lead.city ? ' · ' : ''}
                    {profile.lead.city ? `Customer City: ${profile.lead.city}` : ''}
                  </div>
                )}
              </div>
            </div>

            {(profile.lead.referralSource || profile.lead.referredBy || profile.lead.purchaseTimeline) && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-[11px]">
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50">
                  <span className="text-slate-500">Purchase Timeline:</span>{' '}
                  <strong>{profile.lead.purchaseTimeline || 'Not mentioned'}</strong>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50">
                  <span className="text-slate-500">Referred By:</span>{' '}
                  <strong>{profile.lead.referredBy || 'None'}</strong>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/50">
                  <span className="text-slate-500">Referral Source:</span>{' '}
                  <strong>{profile.lead.referralSource || 'Direct'}</strong>
                </div>
              </div>
            )}

            {profile.memory && (
              <div className="p-4 rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50/40 dark:bg-teal-950/30 space-y-2">
                <div className="font-semibold text-teal-900 dark:text-teal-200">What AI Remembers About This Customer</div>
                <p className="text-slate-700 dark:text-slate-200 leading-relaxed">{profile.memory.previousSummary || 'No summary saved yet.'}</p>
                {profile.memory.objections?.length > 0 && (
                  <div className="text-[11px] text-amber-800 dark:text-amber-300">
                    Questions/Concerns: {profile.memory.objections.join(' · ')}
                  </div>
                )}
              </div>
            )}

            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-100 mb-2">Past Conversations ({(profile.calls || []).length})</div>
              {(profile.calls || []).length === 0 ? (
                <div className="text-slate-500">No recorded calls linked to this customer yet.</div>
              ) : (
                <div className="space-y-2">
                  {profile.calls.map((c) => (
                    <div key={c.callId} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="font-semibold flex flex-wrap items-center gap-2">
                          <span>{formatDateTime(c.startedAt)} · {formatHumanDuration(c.durationSeconds)}</span>
                          {c.summaryStatus && (
                            <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                              {c.summaryStatus}
                            </span>
                          )}
                        </div>
                        <div className="text-slate-500">{c.aiSummary || 'Transcript available'}</div>
                      </div>
                      <Link to={`/calls/${c.callId}`} className="text-teal-700 font-semibold hover:underline shrink-0">
                        View Details &amp; Summary
                      </Link>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="font-semibold text-slate-800 dark:text-slate-100 mb-2">Team Notes ({(profile.lead.notes || []).length})</div>
              <form onSubmit={handleAddNote} className="flex gap-2 mb-3">
                <input
                  type="text"
                  value={noteText}
                  onChange={(e) => setNoteText(e.target.value)}
                  placeholder="Write a quick follow-up note..."
                  className="flex-1 px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
                <button type="submit" className="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white font-semibold">Add Note</button>
              </form>
              <div className="space-y-1.5">
                {(profile.lead.notes || []).map((n) => (
                  <div key={n.noteId} className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-800/60">
                    <div className="text-slate-800 dark:text-slate-100">{n.text}</div>
                    <div className="text-[10px] text-slate-400 mt-0.5">{n.author} · {formatDateTime(n.createdAt)}</div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Add Customer Modal */}
      <Modal
        open={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        title="Add New Customer Enquiry"
        footer={
          <>
            <button type="button" onClick={() => setAddModalOpen(false)} className="px-3.5 py-2 rounded-lg border text-xs font-medium">Cancel</button>
            <button type="submit" form="add-lead-form" disabled={saving} className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold">
              {saving ? 'Saving...' : 'Save Customer'}
            </button>
          </>
        }
      >
        <form id="add-lead-form" onSubmit={handleAddLead} className="space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="font-semibold">Customer Name</span>
              <input required type="text" value={addForm.name} onChange={(e) => setAddForm((p) => ({ ...p, name: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">Phone Number</span>
              <input required type="tel" value={addForm.phone} onChange={(e) => setAddForm((p) => ({ ...p, phone: e.target.value }))} placeholder="+91 98..." className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">City</span>
              <input type="text" value={addForm.city} onChange={(e) => setAddForm((p) => ({ ...p, city: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold">Budget</span>
              <input type="text" value={addForm.budget} onChange={(e) => setAddForm((p) => ({ ...p, budget: e.target.value }))} placeholder="e.g., ₹80L - ₹1Cr" className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="font-semibold">How did customer enquire? (Consent Basis)</span>
            <input type="text" value={addForm.consentBasis} onChange={(e) => setAddForm((p) => ({ ...p, consentBasis: e.target.value }))} className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950" />
          </label>
        </form>
      </Modal>

      {/* CSV Import Wizard Modal */}
      <Modal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Import Customers from CSV"
        subtitle="Preview normalized phone numbers and duplicate protection before importing."
        maxWidth="max-w-3xl"
        footer={
          <>
            <button type="button" onClick={() => setImportOpen(false)} className="px-3.5 py-2 rounded-lg border text-xs font-medium">Close</button>
            <button
              type="button"
              disabled={saving || parsedImportPreview.length === 0}
              onClick={handleImportSubmit}
              className="px-4 py-2 rounded-lg bg-teal-600 text-white text-xs font-semibold disabled:opacity-40"
            >
              {saving ? 'Importing...' : `Import Valid Rows (${parsedImportPreview.filter((r) => !r.isDuplicate && !r.invalidPhone).length})`}
            </button>
          </>
        }
      >
        <div className="space-y-4 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 cursor-pointer font-semibold">
              <FileSpreadsheet className="w-4 h-4 text-teal-600" />
              Choose CSV File
              <input
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  file.text().then(handleCsvInput);
                }}
              />
            </label>
            <span className="text-slate-500">Or paste CSV lines with headers (Name, Phone, City, Budget)</span>
          </div>

          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => handleCsvInput(e.target.value)}
            placeholder={'Name,Phone,City,Budget\nAarav Mehta,+919829011223,Udaipur,₹1Cr'}
            className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 font-mono text-[11px]"
          />

          {csvMatrix.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {['name', 'phone', 'city', 'budget'].map((field) => (
                <label key={field} className="block space-y-1">
                  <span className="font-semibold capitalize">{field} Column</span>
                  <select
                    value={colMap[field]}
                    onChange={(e) => setColMap((p) => ({ ...p, [field]: Number(e.target.value) }))}
                    className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    <option value={-1}>Skip</option>
                    {csvMatrix[0].map((col, idx) => (
                      <option key={idx} value={idx}>{col}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          )}

          <label className="flex items-start gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 cursor-pointer">
            <input type="checkbox" checked={importConsentChecked} onChange={(e) => setImportConsentChecked(e.target.checked)} className="mt-0.5" />
            <span>
              <strong>These customers explicitly opted in</strong> to receive calls from M2W Realty. (Leave unchecked to mark imported leads as Pending Verification — never auto-granted.)
            </span>
          </label>

          {parsedImportPreview.length > 0 && (
            <div className="max-h-48 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl">
              <table className="w-full text-left text-[11px]">
                <thead className="bg-slate-50 dark:bg-slate-950/60">
                  <tr>
                    <th className="px-3 py-2">Name</th>
                    <th className="px-3 py-2">Normalized Phone</th>
                    <th className="px-3 py-2">Consent</th>
                    <th className="px-3 py-2">Preview Check</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {parsedImportPreview.slice(0, 15).map((r) => (
                    <tr key={r.rowNum}>
                      <td className="px-3 py-1.5 font-semibold">{r.name}</td>
                      <td className="px-3 py-1.5 font-mono">{r.normalizedPhone || r.rawPhone || '—'}</td>
                      <td className="px-3 py-1.5">{r.consentBasis}</td>
                      <td className="px-3 py-1.5">
                        {r.invalidPhone ? (
                          <StatusPill tone="rose">Invalid phone</StatusPill>
                        ) : r.isDuplicate ? (
                          <StatusPill tone="amber">Duplicate (will skip)</StatusPill>
                        ) : (
                          <StatusPill tone="emerald">Ready</StatusPill>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {importResult && (
            <StatusNotice type="success" title="Import Complete">
              Imported {importResult.count} new customer(s). Skipped {importResult.skippedDuplicatesCount || 0} duplicate(s) and {importResult.invalidCount || 0} invalid phone row(s).
            </StatusNotice>
          )}
        </div>
      </Modal>

      <ConfirmActionModal
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDeleteLead}
        busy={saving}
        title="Delete Customer Profile?"
        message={`Are you sure you want to remove "${deleteTarget?.name}" from Customers & Leads?`}
        confirmLabel="Delete Customer"
        confirmTone="danger"
      />
    </div>
  );
}

