import { useEffect, useState } from 'react';
import {
  Building2,
  CheckCircle2,
  Edit3,
  History,
  Save,
  ShieldAlert,
  User,
  X
} from 'lucide-react';
import {
  Card,
  CardHeader,
  ClassificationBadge,
  CollapsibleSection,
  StatusNotice,
  StatusPill
} from '../../components/UI.jsx';
import { formatDateTime } from '../../lib/api.js';
import {
  formatBuyingPurposeLabel,
  formatSentimentMeta,
  maskPhoneDisplay
} from '../../lib/friendlyErrors.js';

function FieldTile({ label, value, muted = false, hint = '' }) {
  const display = value === null || value === undefined || String(value).trim() === ''
    ? 'Not discussed'
    : String(value);
  const isEmpty = display === 'Not discussed' || display === 'Not shared';
  return (
    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/50 dark:border-slate-800">
      <div className="text-[11px] text-slate-500">{label}</div>
      <div className={`font-semibold mt-0.5 ${muted || isEmpty ? 'text-slate-400 dark:text-slate-500 font-medium' : 'text-slate-900 dark:text-white'}`}>
        {display}
      </div>
      {hint && <div className="text-[10px] text-slate-500 mt-0.5">{hint}</div>}
    </div>
  );
}

function buildFormState(callSummary, lead, customer) {
  const sData = callSummary?.structuredLeadData || {};
  const c = sData.customer || {};
  const p = sData.property || {};
  const s = sData.sales || {};
  return {
    reason: '',
    summaryText: callSummary?.summaryText || '',
    customer: {
      customerName: c.customerName || lead?.name || customer?.name || '',
      customerLocation: c.customerLocation || lead?.city || customer?.city || '',
      existingOrNewCustomer: c.existingOrNewCustomer || lead?.existingOrNewCustomer || 'unknown',
      preferredLanguage: c.preferredLanguage || lead?.preferredLanguage || ''
    },
    property: {
      propertyType: p.propertyType || lead?.propertyType || '',
      preferredPropertyLocation: p.preferredPropertyLocation || lead?.preferredPropertyLocation || '',
      requiredPlotSize: p.requiredPlotSize || lead?.requiredPlotSize || '',
      buyingPurpose: p.buyingPurpose || lead?.buyingPurpose || 'not_discussed',
      budgetText: p.budgetText || lead?.budget || '',
      rateQuoted: p.rateQuoted || lead?.rateQuoted || '',
      rateUnit: p.rateUnit || lead?.rateUnit || '',
      rateSource: p.rateSource || lead?.rateSource || '',
      purchaseTimeline: p.purchaseTimeline || lead?.purchaseTimeline || '',
      referralSource: p.referralSource || lead?.referralSource || '',
      referredBy: p.referredBy || lead?.referredBy || '',
      propertyReferenceId: p.propertyReferenceId || lead?.propertyReferenceId || ''
    },
    sales: {
      interestLevel: s.interestLevel || callSummary?.interestLevel || lead?.classification || 'UNKNOWN',
      sentiment: s.sentiment || callSummary?.sentiment || 'Unavailable',
      siteVisitRequested: Boolean(s.siteVisitRequested),
      preferredSiteVisitDateTime: s.preferredSiteVisitDateTime || '',
      callbackRequested: Boolean(s.callbackRequested),
      preferredCallbackDateTime: s.preferredCallbackDateTime || '',
      whatsappConsent: Boolean(s.whatsappConsent && !s.doNotCall),
      brochureRequested: Boolean(s.brochureRequested && !s.doNotCall),
      humanExecutiveRequested: Boolean(s.humanExecutiveRequested),
      doNotCall: Boolean(s.doNotCall || lead?.doNotCall)
    }
  };
}

export default function CallLeadDetailsTab({
  call,
  callSummary,
  lead,
  customer,
  memory,
  appointment,
  role = 'agent',
  isSalesExec = false,
  onSaveCorrections,
  saveBusy = false
}) {
  const isAdmin = role === 'admin';
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState(() => buildFormState(callSummary, lead, customer));

  useEffect(() => {
    setForm(buildFormState(callSummary, lead, customer));
  }, [callSummary, lead, customer]);

  const structured = callSummary?.structuredLeadData || {};
  const cData = structured.customer || {};
  const pData = structured.property || {};
  const sData = structured.sales || {};

  const rawPhone = cData.phone || call?.userPhoneNumber || lead?.phone || customer?.phone || '';
  const displayPhone = rawPhone ? (isSalesExec ? maskPhoneDisplay(rawPhone) : rawPhone) : 'Not shared';
  const sentiment = callSummary?.sentiment || sData.sentiment || 'Unavailable';
  const sentimentMeta = formatSentimentMeta(sentiment);
  const correctionHistory = callSummary?.correctionHistory || [];

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!onSaveCorrections) return;
    const payload = {
      reason: form.reason.trim() || 'Administrator review & correction',
      summaryText: form.summaryText.trim(),
      customer: {
        customerName: form.customer.customerName.trim() || null,
        customerLocation: form.customer.customerLocation.trim() || null,
        existingOrNewCustomer: form.customer.existingOrNewCustomer || 'unknown',
        preferredLanguage: form.customer.preferredLanguage.trim() || null
      },
      property: {
        propertyType: form.property.propertyType.trim() || null,
        preferredPropertyLocation: form.property.preferredPropertyLocation.trim() || null,
        requiredPlotSize: form.property.requiredPlotSize.trim() || null,
        buyingPurpose: form.property.buyingPurpose || 'not_discussed',
        budgetText: form.property.budgetText.trim() || null,
        rateQuoted: form.property.rateQuoted.trim() || null,
        rateUnit: form.property.rateUnit.trim() || null,
        rateSource: form.property.rateSource || null,
        purchaseTimeline: form.property.purchaseTimeline.trim() || null,
        referralSource: form.property.referralSource.trim() || null,
        referredBy: form.property.referredBy.trim() || null,
        propertyReferenceId: form.property.propertyReferenceId.trim() || null
      },
      sales: {
        interestLevel: form.sales.doNotCall ? 'DO_NOT_CALL' : form.sales.interestLevel,
        sentiment: form.sales.sentiment,
        siteVisitRequested: form.sales.doNotCall ? false : Boolean(form.sales.siteVisitRequested),
        preferredSiteVisitDateTime: form.sales.siteVisitRequested && !form.sales.doNotCall
          ? (form.sales.preferredSiteVisitDateTime.trim() || null)
          : null,
        callbackRequested: form.sales.doNotCall ? false : Boolean(form.sales.callbackRequested),
        preferredCallbackDateTime: form.sales.callbackRequested && !form.sales.doNotCall
          ? (form.sales.preferredCallbackDateTime.trim() || null)
          : null,
        whatsappConsent: form.sales.doNotCall ? false : Boolean(form.sales.whatsappConsent),
        brochureRequested: form.sales.doNotCall ? false : Boolean(form.sales.brochureRequested),
        humanExecutiveRequested: form.sales.doNotCall ? false : Boolean(form.sales.humanExecutiveRequested),
        doNotCall: Boolean(form.sales.doNotCall)
      }
    };
    const ok = await onSaveCorrections(payload);
    if (ok) setEditing(false);
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <ClassificationBadge value={sData.interestLevel || callSummary?.interestLevel || lead?.classification} />
          <StatusPill tone={sentimentMeta.tone}>Sentiment: {sentimentMeta.label}</StatusPill>
          {callSummary?.adminEdited && (
            <StatusPill tone="indigo">Admin Verified & Edited</StatusPill>
          )}
          <span className="text-[11px] text-slate-500">
            Strictly separated customer, property &amp; pricing fields (no cross-contamination)
          </span>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setEditing((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl border border-teal-300 dark:border-teal-700 bg-teal-50 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200 text-xs font-semibold hover:bg-teal-100"
          >
            {editing ? <X className="w-3.5 h-3.5" /> : <Edit3 className="w-3.5 h-3.5" />}
            {editing ? 'Cancel Edit' : 'Edit Extracted Details'}
          </button>
        )}
      </div>

      {editing && isAdmin ? (
        <Card>
          <CardHeader
            title="Admin Review & Inline Correction"
            subtitle="Original AI output remains preserved in audit history while updating CRM Customer & Lead records"
          />
          <form onSubmit={handleSubmit} className="p-5 space-y-5 text-xs">
            <StatusNotice type="info">
              Changing <strong>Budget</strong> will automatically re-parse Indian currency ranges (lakhs/crores), while
              <strong> Rate Quoted</strong> stays separate. Setting <strong>Do Not Call</strong> immediately suppresses
              WhatsApp consent and automated follow-ups.
            </StatusNotice>

            <label className="block space-y-1">
              <span className="font-semibold">Summary Text</span>
              <textarea
                rows={3}
                value={form.summaryText}
                onChange={(e) => setForm((f) => ({ ...f, summaryText: e.target.value }))}
                className="w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </label>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="font-semibold">Customer Name</span>
                <input
                  type="text"
                  value={form.customer.customerName}
                  onChange={(e) => setForm((f) => ({ ...f, customer: { ...f.customer, customerName: e.target.value } }))}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Customer Home Location / City</span>
                <input
                  type="text"
                  value={form.customer.customerLocation}
                  onChange={(e) => setForm((f) => ({ ...f, customer: { ...f.customer, customerLocation: e.target.value } }))}
                  placeholder="e.g. Mumbai (caller origin)"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Preferred Language</span>
                <input
                  type="text"
                  value={form.customer.preferredLanguage}
                  onChange={(e) => setForm((f) => ({ ...f, customer: { ...f.customer, preferredLanguage: e.target.value } }))}
                  placeholder="e.g. Hinglish, Hindi, English"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>

              <label className="space-y-1">
                <span className="font-semibold">Property Type</span>
                <input
                  type="text"
                  value={form.property.propertyType}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, propertyType: e.target.value } }))}
                  placeholder="e.g. Farmhouse Plot / Villa Land"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Preferred Property Location</span>
                <input
                  type="text"
                  value={form.property.preferredPropertyLocation}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, preferredPropertyLocation: e.target.value } }))}
                  placeholder="e.g. Udaipur / Bambora Farms"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Required Plot Size</span>
                <input
                  type="text"
                  value={form.property.requiredPlotSize}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, requiredPlotSize: e.target.value } }))}
                  placeholder="e.g. 500 sq yd / 1 acre"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>

              <label className="space-y-1">
                <span className="font-semibold">Stated Customer Budget</span>
                <input
                  type="text"
                  value={form.property.budgetText}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, budgetText: e.target.value } }))}
                  placeholder="Leave blank if customer never gave budget"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Property Rate Quoted / Asked</span>
                <input
                  type="text"
                  value={form.property.rateQuoted}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, rateQuoted: e.target.value } }))}
                  placeholder="e.g. ₹6,500"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="font-semibold">Rate Unit</span>
                  <input
                    type="text"
                    value={form.property.rateUnit}
                    onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, rateUnit: e.target.value } }))}
                    placeholder="per sq ft / bigha"
                    className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </label>
                <label className="space-y-1">
                  <span className="font-semibold">Rate Source</span>
                  <select
                    value={form.property.rateSource}
                    onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, rateSource: e.target.value } }))}
                    className="w-full px-2 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    <option value="">None</option>
                    <option value="Customer">Customer</option>
                    <option value="Agent">Agent</option>
                    <option value="Verified Listing">Verified Listing</option>
                  </select>
                </label>
              </div>

              <label className="space-y-1">
                <span className="font-semibold">Buying Purpose</span>
                <select
                  value={form.property.buyingPurpose}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, buyingPurpose: e.target.value } }))}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="not_discussed">Not discussed</option>
                  <option value="weekend_home">Weekend / Holiday Home</option>
                  <option value="investment">Investment</option>
                  <option value="farming">Farming</option>
                  <option value="retirement">Retirement</option>
                  <option value="both">Both (Weekend + Investment)</option>
                  <option value="other">Other</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Purchase Timeline</span>
                <input
                  type="text"
                  value={form.property.purchaseTimeline}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, purchaseTimeline: e.target.value } }))}
                  placeholder="e.g. Within 2 months"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Property Reference ID</span>
                <input
                  type="text"
                  value={form.property.propertyReferenceId}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, propertyReferenceId: e.target.value } }))}
                  placeholder="Actual plot/project ID only"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>

              <label className="space-y-1">
                <span className="font-semibold">Referral Source</span>
                <input
                  type="text"
                  value={form.property.referralSource}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, referralSource: e.target.value } }))}
                  placeholder="e.g. Friend / Colleague / Instagram"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Referred By (Person Name)</span>
                <input
                  type="text"
                  value={form.property.referredBy}
                  onChange={(e) => setForm((f) => ({ ...f, property: { ...f.property, referredBy: e.target.value } }))}
                  placeholder="e.g. Mr. Verma"
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                />
              </label>
              <label className="space-y-1">
                <span className="font-semibold">Interest Level</span>
                <select
                  value={form.sales.doNotCall ? 'DO_NOT_CALL' : form.sales.interestLevel}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, interestLevel: e.target.value } }))}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                >
                  <option value="HOT">HOT</option>
                  <option value="WARM">WARM</option>
                  <option value="COLD">COLD</option>
                  <option value="NEEDS_HUMAN">NEEDS_HUMAN</option>
                  <option value="NOT_INTERESTED">NOT_INTERESTED</option>
                  <option value="DO_NOT_CALL">DO_NOT_CALL</option>
                  <option value="UNKNOWN">UNKNOWN</option>
                </select>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 pt-1">
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={form.sales.siteVisitRequested}
                  disabled={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, siteVisitRequested: e.target.checked } }))}
                />
                <span>Site Visit Requested (Pending Confirmation)</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={form.sales.callbackRequested}
                  disabled={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, callbackRequested: e.target.checked } }))}
                />
                <span>Callback Requested</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={form.sales.whatsappConsent}
                  disabled={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, whatsappConsent: e.target.checked } }))}
                />
                <span>WhatsApp Consent</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={form.sales.brochureRequested}
                  disabled={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, brochureRequested: e.target.checked } }))}
                />
                <span>Brochure Requested</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-slate-200 dark:border-slate-700">
                <input
                  type="checkbox"
                  checked={form.sales.humanExecutiveRequested}
                  disabled={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({ ...f, sales: { ...f.sales, humanExecutiveRequested: e.target.checked } }))}
                />
                <span>Human Executive Requested</span>
              </label>
              <label className="flex items-center gap-2 p-2.5 rounded-lg border border-rose-200 dark:border-rose-900 bg-rose-50/40 dark:bg-rose-950/30 font-semibold text-rose-700 dark:text-rose-300">
                <input
                  type="checkbox"
                  checked={form.sales.doNotCall}
                  onChange={(e) => setForm((f) => ({
                    ...f,
                    sales: {
                      ...f.sales,
                      doNotCall: e.target.checked,
                      whatsappConsent: e.target.checked ? false : f.sales.whatsappConsent,
                      siteVisitRequested: e.target.checked ? false : f.sales.siteVisitRequested
                    }
                  }))}
                />
                <span>Do Not Call (Suppress immediately)</span>
              </label>
            </div>

            <label className="block space-y-1">
              <span className="font-semibold">Correction Audit Note (Why you edited this)</span>
              <input
                type="text"
                value={form.reason}
                onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
                placeholder="e.g., Caller lives in Mumbai and wants plot in Udaipur; Rs 6500/sq yd was asked rate, not total budget"
                className="w-full px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
              />
            </label>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 font-semibold"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saveBusy}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-teal-600 hover:bg-teal-700 text-white font-semibold disabled:opacity-50"
              >
                <Save className="w-3.5 h-3.5" />
                {saveBusy ? 'Saving Corrections...' : 'Save Corrections & Sync CRM'}
              </button>
            </div>
          </form>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Card 1: Customer Details */}
          <Card>
            <CardHeader
              title={<span className="inline-flex items-center gap-1.5"><User className="w-4 h-4 text-teal-600" /> Customer Details</span>}
              subtitle="Caller identity & residential city (never mixed with target property location)"
            />
            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <FieldTile label="Customer Name" value={cData.customerName || lead?.name || customer?.name} />
              <FieldTile label="Phone Number" value={displayPhone} />
              <FieldTile label="Customer Home Location / City" value={cData.customerLocation || lead?.city || customer?.city} hint="Where the caller resides" />
              <FieldTile
                label="Customer Relationship"
                value={
                  cData.existingOrNewCustomer === 'existing'
                    ? 'Existing Customer'
                    : cData.existingOrNewCustomer === 'new'
                      ? 'New Enquiry'
                      : 'Not specified'
                }
              />
              <FieldTile label="Preferred Language" value={cData.preferredLanguage || lead?.preferredLanguage} />
              <FieldTile label="Lead Record ID" value={lead?.leadId || customer?.customerId || 'Unlinked'} muted={!lead?.leadId} />
            </div>
          </Card>

          {/* Card 2: Property & Budget / Rate Separation */}
          <Card>
            <CardHeader
              title={<span className="inline-flex items-center gap-1.5"><Building2 className="w-4 h-4 text-teal-600" /> Property Requirements & Commercials</span>}
              subtitle="Target property location, budget vs quoted rate, and true referrals"
            />
            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <FieldTile label="Property Type" value={pData.propertyType || lead?.propertyType} />
              <FieldTile label="Preferred Property Location" value={pData.preferredPropertyLocation || lead?.preferredPropertyLocation} hint="Target project / area" />
              <FieldTile label="Required Plot Size" value={pData.requiredPlotSize || lead?.requiredPlotSize} />
              <FieldTile label="Buying Purpose" value={formatBuyingPurposeLabel(pData.buyingPurpose || lead?.buyingPurpose)} />
              <FieldTile
                label="Customer Stated Budget"
                value={pData.budgetText || lead?.budget}
                hint={
                  pData.budgetMin != null
                    ? `Parsed range: ₹${pData.budgetMin.toLocaleString('en-IN')}${pData.budgetMax && pData.budgetMax !== pData.budgetMin ? ` – ₹${pData.budgetMax.toLocaleString('en-IN')}` : ''}`
                    : 'Not mixed with per-unit price'
                }
              />
              <FieldTile
                label="Property Rate Quoted / Asked"
                value={
                  pData.rateQuoted
                    ? `${pData.rateQuoted}${pData.rateUnit ? ` ${pData.rateUnit}` : ''}${pData.rateSource ? ` (${pData.rateSource})` : ''}`
                    : null
                }
                hint="Per-sq-ft / per-bigha / per-acre rate"
              />
              <FieldTile label="Purchase Timeline" value={pData.purchaseTimeline || lead?.purchaseTimeline} />
              <FieldTile label="Property Reference ID" value={pData.propertyReferenceId || lead?.propertyReferenceId} hint="Listing/plot code only" />
              <FieldTile label="Referral Source" value={pData.referralSource || lead?.referralSource} />
              <FieldTile label="Referred By" value={pData.referredBy || lead?.referredBy} hint="Person or channel who referred caller" />
            </div>
            {(pData.amenitiesOrFeaturesRequested || []).length > 0 && (
              <div className="px-5 pb-5 text-xs">
                <div className="text-[11px] font-semibold text-slate-500 mb-1.5">Requested Amenities / Features</div>
                <div className="flex flex-wrap gap-1.5">
                  {pData.amenitiesOrFeaturesRequested.map((item, i) => (
                    <span key={i} className="px-2.5 py-1 rounded-full bg-teal-50 dark:bg-teal-950/50 border border-teal-200 dark:border-teal-800 text-teal-800 dark:text-teal-200 text-[11px]">
                      {item}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </Card>

          {/* Card 3: Sales Outcome, Consents & Memory */}
          <Card className="lg:col-span-2">
            <CardHeader
              title={<span className="inline-flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4 text-teal-600" /> Sales Outcomes, Consent & Follow-Up State</span>}
              subtitle="All follow-up actions remain verified and unconfirmed until team confirmation"
            />
            <div className="p-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
              <FieldTile
                label="Site Visit Status"
                value={
                  appointment
                    ? `${appointment.requestedTime} (${appointment.status === 'confirmed' ? 'Confirmed' : 'Pending Confirmation'})`
                    : sData.siteVisitRequested
                      ? `${sData.preferredSiteVisitDateTime || 'Requested'} (Pending Confirmation)`
                      : 'Not requested'
                }
                hint="Auto-confirmation disabled"
              />
              <FieldTile
                label="Callback Requested"
                value={sData.callbackRequested ? (sData.preferredCallbackDateTime || 'Yes — Schedule Callback') : 'No'}
              />
              <FieldTile
                label="WhatsApp Consent"
                value={sData.doNotCall ? 'Disabled (Do Not Call)' : (sData.whatsappConsent ? 'Yes (Consented on call)' : 'No / Not confirmed')}
              />
              <FieldTile
                label="Brochure Requested"
                value={sData.brochureRequested && !sData.doNotCall ? 'Yes (Send after consent check)' : 'No'}
              />
              <FieldTile
                label="Human Executive Requested"
                value={sData.humanExecutiveRequested ? 'Yes' : 'No'}
              />
              <FieldTile
                label="Do Not Call Flag"
                value={sData.doNotCall || lead?.doNotCall ? 'ACTIVE — DO NOT CALL' : 'No'}
              />
              <FieldTile label="Detected Sentiment" value={sentiment} />
              <FieldTile label="Call Outcome" value={callSummary?.callOutcome || sData.callOutcome || 'Logged'} />
            </div>

            {memory?.previousSummary && (
              <div className="px-5 pb-5 text-xs">
                <div className="p-3.5 rounded-xl bg-teal-50/40 dark:bg-teal-950/30 border border-teal-200 dark:border-teal-800">
                  <div className="font-semibold text-teal-900 dark:text-teal-200 mb-1">
                    Long-Term Customer Memory ({memory.totalCalls || 1} total interaction{memory.totalCalls === 1 ? '' : 's'})
                  </div>
                  <div className="text-slate-700 dark:text-slate-200 leading-relaxed">{memory.previousSummary}</div>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Admin Edit Audit Log */}
      {correctionHistory.length > 0 && (
        <CollapsibleSection
          title={`Admin Correction History (${correctionHistory.length})`}
          subtitle="Immutable audit log comparing edits against the original AI extraction"
          defaultOpen={false}
        >
          <div className="pt-3 space-y-2.5 text-xs">
            {correctionHistory.map((entry, idx) => (
              <div key={entry.editId || idx} className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-slate-900 dark:text-white inline-flex items-center gap-1.5">
                    <History className="w-3.5 h-3.5 text-indigo-600" />
                    Edited by {entry.editedBy || 'Admin'}
                  </span>
                  <span className="text-[11px] text-slate-500">{formatDateTime(entry.editedAt)}</span>
                </div>
                {entry.reason && <div className="text-slate-700 dark:text-slate-200">Reason: {entry.reason}</div>}
                {Array.isArray(entry.changedFields) && entry.changedFields.length > 0 && (
                  <div className="text-[11px] text-slate-500 font-mono">
                    Fields updated: {entry.changedFields.map((c) => (typeof c === 'string' ? c : c.field)).filter(Boolean).join(', ')}
                  </div>
                )}
              </div>
            ))}
          </div>
        </CollapsibleSection>
      )}

      {role !== 'admin' && (
        <div className="text-[11px] text-slate-500 flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-slate-400" />
          Only Administrators can override extracted AI summary fields; original AI output is always preserved for auditing.
        </div>
      )}
    </div>
  );
}
