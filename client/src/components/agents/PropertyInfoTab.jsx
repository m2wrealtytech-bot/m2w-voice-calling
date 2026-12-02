import { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  Eye,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  XCircle
} from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import {
  SIMPLE_KB_CATEGORIES,
  SIMPLE_KB_STATUS,
  getKbCategoryLabel,
  humanizeError,
  normalizeKbCategory
} from '../../lib/friendlyErrors.js';
import { Card, CardHeader, CollapsibleSection, FriendlyErrorNotice, Modal, StatusNotice } from '../UI.jsx';
import SarvamKnowledgeSyncCard from './SarvamKnowledgeSyncCard.jsx';

export default function PropertyInfoTab({ agent, user, uiMode = 'simple' }) {
  const isAdvanced = uiMode === 'advanced';
  const canVerify = ['admin', 'manager'].includes(user?.role || '');

  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');

  // Modals
  const [editingItem, setEditingItem] = useState(null);
  const [reviewingItem, setReviewingItem] = useState(null);
  const [confirmApproveItem, setConfirmApproveItem] = useState(null);
  const [savingModal, setSavingModal] = useState(false);

  const loadKnowledge = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/knowledge');
      setItems(res.items || []);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadKnowledge();
  }, [agent?.agentId]);

  const activeItems = useMemo(
    () => items.filter((item) => item.verificationStatus !== 'quarantined'),
    [items]
  );
  const quarantinedItems = useMemo(
    () => items.filter((item) => item.verificationStatus === 'quarantined'),
    [items]
  );

  const counts = useMemo(() => ({
    verified: activeItems.filter((x) => x.verificationStatus === 'verified' && x.allowedToStateOnCall).length,
    unverified: activeItems.filter((x) => x.verificationStatus === 'unverified' || !x.allowedToStateOnCall).length,
    disputed: activeItems.filter((x) => x.verificationStatus === 'disputed').length
  }), [activeItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeItems.filter((item) => {
      if (categoryFilter !== 'all' && normalizeKbCategory(item.category) !== categoryFilter) return false;
      if (statusFilter === 'verified' && !(item.verificationStatus === 'verified' && item.allowedToStateOnCall)) return false;
      if (statusFilter === 'unverified' && item.verificationStatus !== 'unverified') return false;
      if (statusFilter === 'disputed' && item.verificationStatus !== 'disputed') return false;
      if (q) {
        const hay = `${item.title} ${item.claim} ${item.notes || ''} ${item.sourceReference || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeItems, categoryFilter, statusFilter, search]);

  const openAddModal = () => {
    setEditingItem({
      isNew: true,
      project: agent?.business?.includes('Bambora') ? 'Bambora Farms' : 'Bambora Farms',
      category: 'project_overview',
      title: '',
      claim: '',
      sourceReference: '',
      notes: ''
    });
  };

  const openEditModal = (item) => {
    setEditingItem({
      isNew: false,
      itemId: item.itemId,
      project: item.project || 'Bambora Farms',
      category: normalizeKbCategory(item.category),
      title: item.title || '',
      claim: item.claim || '',
      sourceReference: item.sourceReference || '',
      notes: item.notes || ''
    });
  };

  const handleSaveForm = async (e) => {
    e.preventDefault();
    if (!editingItem) return;
    setSavingModal(true);
    setError(null);
    setNotice('');
    try {
      if (editingItem.isNew) {
        await apiFetch('/api/knowledge', {
          method: 'POST',
          body: JSON.stringify({
            project: editingItem.project,
            category: editingItem.category,
            title: editingItem.title.trim(),
            claim: editingItem.claim.trim(),
            sourceReference: editingItem.sourceReference.trim(),
            notes: editingItem.notes.trim(),
            verificationStatus: 'unverified',
            allowedToStateOnCall: false
          })
        });
        setNotice('Property detail saved as "Needs Review" so a Manager can verify it before AI speaks it on calls.');
      } else {
        await apiFetch(`/api/knowledge/${editingItem.itemId}`, {
          method: 'PATCH',
          body: JSON.stringify({
            project: editingItem.project,
            category: editingItem.category,
            title: editingItem.title.trim(),
            claim: editingItem.claim.trim(),
            sourceReference: editingItem.sourceReference.trim(),
            notes: editingItem.notes.trim()
          })
        });
        setNotice('Property information updated.');
      }
      setEditingItem(null);
      await loadKnowledge();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSavingModal(false);
    }
  };

  const handleChangeStatus = async (item, nextStatus) => {
    setSavingModal(true);
    setError(null);
    setNotice('');
    try {
      await apiFetch(`/api/knowledge/${item.itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          verificationStatus: nextStatus,
          allowedToStateOnCall: nextStatus === 'verified'
        })
      });
      setConfirmApproveItem(null);
      setReviewingItem(null);
      setNotice(
        nextStatus === 'verified'
          ? `"${item.title}" is now Approved for Calls.`
          : nextStatus === 'disputed'
          ? `"${item.title}" is now marked Do Not Use.`
          : `"${item.title}" moved to Needs Review.`
      );
      await loadKnowledge();
    } catch (err) {
      setConfirmApproveItem(null);
      setError(humanizeError(err));
    } finally {
      setSavingModal(false);
    }
  };

  const handleDeleteItem = async (item) => {
    setError(null);
    try {
      await apiFetch(`/api/knowledge/${item.itemId}`, { method: 'DELETE' });
      setNotice(`Removed "${item.title}".`);
      await loadKnowledge();
    } catch (err) {
      setError(humanizeError(err));
    }
  };

  return (
    <div className="space-y-5">
      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}
      {notice && <StatusNotice type="success" title="Updated">{notice}</StatusNotice>}

      <SarvamKnowledgeSyncCard user={user} uiMode={uiMode} />

      {/* Header & Overview */}
      <Card>
        <CardHeader
          title="Property Information"
          subtitle="Verified facts your AI is allowed to share on calls. Unverified prices or approvals stay protected — AI offers a human callback instead."
          action={
            <button
              type="button"
              onClick={openAddModal}
              className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold shadow-xs transition"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Property Fact
            </button>
          }
        />
        <div className="p-5 space-y-4">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="px-3 py-1 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800 font-semibold">
              Approved for Calls: {counts.verified}
            </span>
            <span className="px-3 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-800 font-semibold">
              Needs Review: {counts.unverified}
            </span>
            <span className="px-3 py-1 rounded-full bg-rose-50 text-rose-800 border border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-800 font-semibold">
              Do Not Use: {counts.disputed}
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search property details..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 pl-8 pr-3 py-2 text-xs"
              />
            </div>

            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
            >
              <option value="all">All Categories</option>
              {SIMPLE_KB_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </select>

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
            >
              <option value="all">All Active Statuses</option>
              <option value="verified">Approved for Calls</option>
              <option value="unverified">Needs Review</option>
              <option value="disputed">Do Not Use</option>
            </select>
          </div>
        </div>
      </Card>

      {/* Active Property Fact Cards */}
      {loading ? (
        <div className="py-10 text-center text-xs text-slate-500">Loading property information...</div>
      ) : filteredItems.length === 0 ? (
        <Card className="p-8 text-center">
          <p className="text-sm font-semibold text-slate-800 dark:text-slate-200">No matching property facts</p>
          <p className="text-xs text-slate-500 mt-1">Try clearing filters or click &ldquo;Add Property Fact&rdquo; above.</p>
        </Card>
      ) : (
        <div className="space-y-3">
          {filteredItems.map((item) => {
            const effectiveStatus = item.verificationStatus === 'verified' && item.allowedToStateOnCall
              ? 'verified'
              : item.verificationStatus === 'disputed'
              ? 'disputed'
              : 'unverified';
            const badge = SIMPLE_KB_STATUS[effectiveStatus];
            const toneStyles = {
              emerald: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
              amber: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
              rose: 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
              slate: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
            };
            return (
              <Card key={item.itemId} className="p-4 sm:p-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        {getKbCategoryLabel(item.category)}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${toneStyles[badge.tone]}`}>
                        {badge.label}
                      </span>
                    </div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{item.title}</h3>
                    <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">{item.claim}</p>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {badge.description}
                      {item.sourceReference ? ` · Source: ${item.sourceReference}` : ''}
                    </p>
                  </div>

                  <div className="flex flex-wrap sm:flex-col items-start sm:items-end gap-1.5 shrink-0">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openEditModal(item)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Edit3 className="w-3 h-3" />
                        Edit Information
                      </button>
                      <button
                        type="button"
                        onClick={() => setReviewingItem(item)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                      >
                        <Eye className="w-3 h-3" />
                        Review Details
                      </button>
                    </div>
                    {canVerify && effectiveStatus !== 'verified' && (
                      <button
                        type="button"
                        onClick={() => setConfirmApproveItem(item)}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white px-3 py-1.5 text-[11px] font-semibold"
                      >
                        <CheckCircle2 className="w-3 h-3" />
                        Approve for Calls
                      </button>
                    )}
                    {canVerify && effectiveStatus !== 'disputed' && (
                      <button
                        type="button"
                        onClick={() => handleChangeStatus(item, 'disputed')}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-600 hover:underline px-1"
                      >
                        <XCircle className="w-3 h-3" />
                        Mark Do Not Use
                      </button>
                    )}
                  </div>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Quarantined Technical Noise Drawer — keeps N8N_SETUP.md artifacts separated cleanly */}
      {quarantinedItems.length > 0 && (
        <CollapsibleSection
          title={`Filtered Technical / Invalid Items (${quarantinedItems.length})`}
          subtitle="Lines from setup docs or workflow files are blocked from customer calls so AI never speaks technical text."
          badge={
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-200/80 dark:bg-slate-800 text-[10px] font-semibold text-slate-700 dark:text-slate-300">
              <ShieldAlert className="w-3 h-3" />
              Quarantined
            </span>
          }
        >
          <div className="space-y-2.5 pt-3">
            {quarantinedItems.map((q) => (
              <div
                key={q.itemId}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3.5 flex flex-col sm:flex-row sm:items-start justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-semibold text-slate-900 dark:text-white">{q.title}</span>
                    {q.sourceReference && (
                      <span className="text-[11px] text-slate-500">({q.sourceReference})</span>
                    )}
                  </div>
                  <p className="text-[11px] text-amber-700 dark:text-amber-300 font-medium">
                    Blocked reason: {q.quarantineReason || 'Contains setup/workflow syntax rather than real property info'}
                  </p>
                  <p className="text-[11px] text-slate-500 font-mono break-all bg-slate-50 dark:bg-slate-950 p-2 rounded-lg">
                    {q.claim}
                  </p>
                </div>
                {canVerify && (
                  <button
                    type="button"
                    onClick={() => handleDeleteItem(q)}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 px-2.5 py-1.5 text-[11px] font-semibold hover:bg-rose-50 dark:hover:bg-rose-950/40 shrink-0"
                  >
                    <Trash2 className="w-3 h-3" />
                    Delete Invalid Item
                  </button>
                )}
              </div>
            ))}
          </div>
        </CollapsibleSection>
      )}

      {/* Add / Edit Property Fact Modal */}
      <Modal
        open={Boolean(editingItem)}
        onClose={() => setEditingItem(null)}
        title={editingItem?.isNew ? 'Add Property Information' : 'Edit Property Information'}
        subtitle="Write facts in clear customer-friendly language. Only verified facts are spoken aloud on phone calls."
        footer={
          <>
            <button
              type="button"
              onClick={() => setEditingItem(null)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="submit"
              form="kb-fact-form"
              disabled={savingModal}
              className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-1.5 text-xs font-semibold disabled:opacity-60"
            >
              {savingModal ? 'Saving...' : 'Save Information'}
            </button>
          </>
        }
      >
        {editingItem && (
          <form id="kb-fact-form" onSubmit={handleSaveForm} className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold mb-1">Project</label>
                <input
                  required
                  value={editingItem.project}
                  onChange={(e) => setEditingItem({ ...editingItem, project: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold mb-1">Category</label>
                <select
                  value={editingItem.category}
                  onChange={(e) => setEditingItem({ ...editingItem, category: e.target.value })}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                >
                  {SIMPLE_KB_CATEGORIES.map((c) => (
                    <option key={c.value} value={c.value}>{c.label}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Fact Title</label>
              <input
                required
                value={editingItem.title}
                onChange={(e) => setEditingItem({ ...editingItem, title: e.target.value })}
                placeholder="e.g. Distance from Udaipur City Center"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Verified Fact Detail</label>
              <textarea
                rows={4}
                required
                value={editingItem.claim}
                onChange={(e) => setEditingItem({ ...editingItem, claim: e.target.value })}
                placeholder="Exact wording the AI can rely on..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Source / Reference (Optional)</label>
              <input
                value={editingItem.sourceReference}
                onChange={(e) => setEditingItem({ ...editingItem, sourceReference: e.target.value })}
                placeholder="e.g. Official Bambora Farms Brochure March 2026"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
              />
            </div>
          </form>
        )}
      </Modal>

      {/* Review Details Modal */}
      <Modal
        open={Boolean(reviewingItem)}
        onClose={() => setReviewingItem(null)}
        title={reviewingItem?.title || 'Property Fact Details'}
        subtitle={reviewingItem ? `Category: ${getKbCategoryLabel(reviewingItem.category)} · Project: ${reviewingItem.project}` : ''}
        footer={
          reviewingItem && (
            <>
              <button
                type="button"
                onClick={() => setReviewingItem(null)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
              >
                Close
              </button>
              {canVerify && reviewingItem.verificationStatus !== 'verified' && (
                <button
                  type="button"
                  onClick={() => {
                    const target = reviewingItem;
                    setReviewingItem(null);
                    setConfirmApproveItem(target);
                  }}
                  className="rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-semibold"
                >
                  Approve for Calls
                </button>
              )}
            </>
          )
        }
      >
        {reviewingItem && (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl bg-slate-50 dark:bg-slate-950/40 p-3.5 border border-slate-200 dark:border-slate-800">
              <div className="font-semibold text-slate-700 dark:text-slate-300 mb-1">Customer-Facing Fact</div>
              <p className="text-slate-800 dark:text-slate-200 leading-relaxed">{reviewingItem.claim}</p>
            </div>
            {reviewingItem.sourceReference && (
              <div><strong className="text-slate-700 dark:text-slate-300">Source:</strong> {reviewingItem.sourceReference}</div>
            )}
            {reviewingItem.notes && (
              <div><strong className="text-slate-700 dark:text-slate-300">Internal Notes:</strong> {reviewingItem.notes}</div>
            )}
          </div>
        )}
      </Modal>

      {/* Confirmation Gate before Approve for Calls */}
      <Modal
        open={Boolean(confirmApproveItem)}
        onClose={() => setConfirmApproveItem(null)}
        maxWidth="max-w-md"
        title="Confirm Before Approving for Live Calls"
        subtitle="Please make sure this information is 100% accurate before customers hear it."
        footer={
          <>
            <button
              type="button"
              onClick={() => setConfirmApproveItem(null)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Keep as Needs Review
            </button>
            <button
              type="button"
              disabled={savingModal}
              onClick={() => handleChangeStatus(confirmApproveItem, 'verified')}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-1.5 text-xs font-semibold disabled:opacity-60"
            >
              {savingModal ? 'Approving...' : 'Yes, Approve for Calls'}
            </button>
          </>
        }
      >
        {confirmApproveItem && (
          <div className="space-y-2 text-xs">
            <p className="font-semibold text-slate-900 dark:text-white">{confirmApproveItem.title}</p>
            <p className="text-slate-600 dark:text-slate-300 rounded-lg bg-slate-50 dark:bg-slate-800/60 p-3 leading-relaxed">
              {confirmApproveItem.claim}
            </p>
          </div>
        )}
      </Modal>
    </div>
  );
}

