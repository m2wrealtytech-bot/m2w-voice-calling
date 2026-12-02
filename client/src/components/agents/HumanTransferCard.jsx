import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  CloudUpload,
  Lock,
  PhoneForwarded,
  PlayCircle,
  RefreshCw,
  Save,
  ShieldAlert
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { Card, CardHeader, CollapsibleSection, FriendlyErrorNotice, StatusNotice, StatusPill } from '../UI.jsx';
import {
  CALLBACK_OPTION_CHOICES,
  HUMAN_TRANSFER_TRIGGER_ITEMS,
  UNANSWERED_TRANSFER_CHOICES,
  formatTransferStatusLabel,
  humanizeError
} from '../../lib/friendlyErrors.js';

export default function HumanTransferCard({ agent, user, uiMode = 'simple', onAgentUpdated = null }) {
  const role = user?.role || 'agent';
  const isAdmin = role === 'admin';
  const canEditRules = isAdmin || role === 'manager';
  const isAdvanced = uiMode === 'advanced';

  const [state, setState] = useState(null);
  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testScenario, setTestScenario] = useState('explicit_human_request');
  const [testReport, setTestReport] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState(null);

  const hydrateFromState = useCallback((res) => {
    setState(res);
    const cfg = res?.config || {};
    setForm({
      enabled: Boolean(cfg.enabled),
      triggers: Array.isArray(cfg.triggers) ? cfg.triggers : ['explicit_request'],
      executiveName: cfg.executiveName || 'M2W Senior Sales Executive',
      executivePhone: cfg.executivePhone || '',
      availabilityHours: cfg.availabilityHours || '09:30 - 19:00 IST (Mon-Sun)',
      unansweredBehavior: cfg.unansweredBehavior || 'callback_task_and_notify',
      callbackOption: cfg.callbackOption || 'offer_human_callback'
    });
  }, []);

  const loadTransferState = useCallback(async () => {
    if (!agent?.agentId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/human-transfer`);
      hydrateFromState(res);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setLoading(false);
    }
  }, [agent?.agentId, hydrateFromState]);

  useEffect(() => {
    setTestReport(null);
    setNotice('');
    loadTransferState();
  }, [loadTransferState]);

  if (!agent) return null;

  const sarvam = state?.sarvamStatus || {};
  const syncSummary = state?.syncSummary || {};

  const toggleTrigger = (triggerId) => {
    if (!canEditRules) return;
    setForm((prev) => {
      const has = prev.triggers.includes(triggerId);
      const next = has ? prev.triggers.filter((t) => t !== triggerId) : [...prev.triggers, triggerId];
      return { ...prev, triggers: next.length > 0 ? next : ['explicit_request'] };
    });
    setNotice('');
  };

  const handleSaveRules = async () => {
    if (!canEditRules || !form) return;
    setSaving(true);
    setError(null);
    setNotice('');
    try {
      const payload = {
        enabled: Boolean(form.enabled),
        triggers: form.triggers,
        executiveName: form.executiveName.trim(),
        availabilityHours: form.availabilityHours.trim(),
        unansweredBehavior: form.unansweredBehavior,
        callbackOption: form.callbackOption
      };
      if (isAdmin) {
        payload.executivePhone = form.executivePhone.trim();
      }
      const res = await apiFetch(`/api/agents/${agent.agentId}/human-transfer`, {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      hydrateFromState(res);

      if (isAdmin) {
        setSyncing(true);
        const syncRes = await apiFetch(`/api/agents/${agent.agentId}/human-transfer/sync-sarvam`, {
          method: 'POST',
          body: JSON.stringify({ dryRun: false })
        });
        if (syncRes.state) hydrateFromState(syncRes.state);
        if (typeof onAgentUpdated === 'function') {
          onAgentUpdated();
        }
        const dv = syncRes.draftVerification || {};
        const nextState = syncRes.state || res;
        const sarvamConfirmed = Boolean(
          syncRes.ok &&
          nextState?.config?.syncStatus === 'synced_to_sarvam' &&
          (!form.enabled || (nextState?.sarvamStatus?.draftConfigured && nextState?.sarvamStatus?.draftPromptHasCallTransfer))
        );
        if (sarvamConfirmed) {
          setNotice(
            `Saved in M2W CRM and confirmed on Sarvam Draft v${dv.draftVersionNumber ?? nextState?.sarvamStatus?.draftVersionNumber ?? '?'} (${form.enabled ? `forwarding to ${nextState?.sarvamStatus?.draftDestination || form.executivePhone} + call_transfer tool active` : 'forwarding disabled'}). Publish when ready to update live calls.`
          );
        } else {
          setError(
            humanizeError(
              new Error(
                syncRes.error ||
                'Saved locally in M2W CRM, but Sarvam did not confirm the remote Call Forwarding / call_transfer setting on readback yet.'
              )
            )
          );
        }
      } else {
        if (typeof onAgentUpdated === 'function') {
          onAgentUpdated();
        }
        setNotice('Saved in M2W CRM. Ask an Administrator to sync and confirm on Sarvam.');
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSaving(false);
      setSyncing(false);
    }
  };

  const handleSyncToSarvam = async () => {
    if (!isAdmin) return;
    setSyncing(true);
    setError(null);
    setNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/human-transfer/sync-sarvam`, {
        method: 'POST',
        body: JSON.stringify({ dryRun: false })
      });
      if (res.state) hydrateFromState(res.state);
      if (typeof onAgentUpdated === 'function') {
        onAgentUpdated();
      }
      const dv = res.draftVerification || {};
      setNotice(
        `Applied Human Call Transfer to Sarvam Draft v${dv.draftVersionNumber ?? '?'}. Live version v${sarvam.liveVersionNumber ?? 2} stays safe until published in Test & Publish.`
      );
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleAdoptSarvamDraftNumber = () => {
    if (!isAdmin || !sarvam.draftDestination) return;
    setForm((prev) => ({
      ...prev,
      enabled: true,
      executivePhone: sarvam.draftDestination
    }));
    setNotice('Loaded the executive number currently set in your Sarvam draft. Click "Save Settings" to store and verify it.');
  };

  const handleRunTest = async () => {
    setTesting(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/human-transfer/test`, {
        method: 'POST',
        body: JSON.stringify({ confirmLiveTestCall: false, scenario: testScenario })
      });
      setTestReport(res);
      if (res.state) hydrateFromState(res.state);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title={isAdvanced ? 'Human Call Transfer' : 'D. Transfer to Team'}
        subtitle="Connect callers directly to a senior M2W executive on live phone calls (+917971414478)."
        action={
          form && (
            <label className={`inline-flex items-center gap-2 text-xs font-semibold ${canEditRules ? 'cursor-pointer text-slate-800 dark:text-slate-100' : 'text-slate-400'}`}>
              <input
                type="checkbox"
                checked={form.enabled}
                disabled={!canEditRules}
                onChange={(e) => {
                  setForm((p) => ({ ...p, enabled: e.target.checked }));
                  setNotice('');
                }}
                className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
              {form.enabled ? 'Enable Human Call Transfer (On)' : 'Enable Human Call Transfer (Off)'}
            </label>
          )
        }
      />

      <div className="p-5 space-y-5 text-xs">
        {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}
        {notice && (
          <StatusNotice type="success" title="Transfer Update">
            {notice}
          </StatusNotice>
        )}

        {/* Clear Honest Status Strip: Local M2W vs Sarvam Draft vs Live Production */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={form?.enabled ? 'teal' : 'slate'}>
                M2W Saved: {form?.enabled ? 'On' : 'Off'}
              </StatusPill>
              <StatusPill tone={syncSummary.status === 'synced_to_sarvam' ? 'emerald' : 'amber'}>
                {syncSummary.status === 'synced_to_sarvam'
                  ? 'Synced & Confirmed on Sarvam Draft'
                  : 'Local Edit Not Synced to Sarvam Yet'}
              </StatusPill>
              {sarvam.connected ? (
                <StatusPill tone={sarvam.draftConfigured && sarvam.draftPromptHasCallTransfer ? 'emerald' : 'amber'}>
                  Sarvam Draft v{sarvam.draftVersionNumber ?? '?'}:{' '}
                  {sarvam.draftConfigured
                    ? sarvam.draftPromptHasCallTransfer
                      ? 'Forwarding & Prompt Ready'
                      : 'Forwarding On · Prompt Needs Sync'
                    : 'Forwarding Off'}
                </StatusPill>
              ) : (
                <StatusPill tone="amber">Sarvam Account Not Connected</StatusPill>
              )}
              {sarvam.liveVersionNumber !== null && sarvam.liveVersionNumber !== undefined && (
                <StatusPill tone={sarvam.liveConfigured && sarvam.livePromptHasCallTransfer ? 'emerald' : 'amber'}>
                  Live Agent v{sarvam.liveVersionNumber}:{' '}
                  {sarvam.liveConfigured && sarvam.livePromptHasCallTransfer ? 'Transfer Active' : 'Transfer Not Live Yet'}
                </StatusPill>
              )}
            </div>
            <button
              type="button"
              onClick={loadTransferState}
              disabled={loading}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-teal-700"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh Status
            </button>
          </div>

          {sarvam.connected && sarvam.draftConfigured && !sarvam.draftPromptHasCallTransfer && (
            <div className="text-[11px] text-amber-800 dark:text-amber-200 flex items-start gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                Call Forwarding is enabled in Sarvam Draft v{sarvam.draftVersionNumber ?? 3}, but the draft script prompt does not yet include the live handover trigger.{' '}
                {isAdmin ? 'Click "Save Settings" below to sync and verify it safely.' : 'Ask an Admin to sync the draft.'}
              </span>
            </div>
          )}

          {sarvam.connected && sarvam.liveConfigured === false && (
            <div className="text-[11px] text-slate-600 dark:text-slate-300">
              Note: Real incoming calls currently run on published version <strong>v{sarvam.liveVersionNumber ?? 2}</strong> (where call forwarding was not active). After saving your settings, click <strong>Publish Changes</strong> at the top when ready to go live.
            </div>
          )}

          {isAdmin && sarvam.draftDestination && normalizeMatchDiff(form?.executivePhone, sarvam.draftDestination) && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200/80 dark:border-slate-800">
              <span className="text-[11px] text-slate-600 dark:text-slate-300">
                Sarvam Draft already has forwarding number <strong>{sarvam.draftDestination}</strong>.
              </span>
              <button
                type="button"
                onClick={handleAdoptSarvamDraftNumber}
                className="text-[11px] font-semibold text-teal-700 dark:text-teal-300 underline"
              >
                Use Sarvam Draft Number Here
              </button>
            </div>
          )}
        </div>

        {loading && !form ? (
          <div className="text-slate-500 py-4">Loading Human Call Transfer settings...</div>
        ) : form && (
          <div className="space-y-5">
            {!canEditRules && (
              <StatusNotice type="info" title="View-Only Access">
                Only Administrators and Managers can adjust call transfer settings. Only Administrators can view unmasked or change the executive forwarding phone number.
              </StatusNotice>
            )}

            {/* Executive Destination (Always shown in Simple & Advanced Mode) */}
            <div className={`grid grid-cols-1 ${isAdvanced ? 'md:grid-cols-3' : 'md:grid-cols-2'} gap-4`}>
              <div>
                <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Senior Executive Name
                </label>
                <input
                  type="text"
                  disabled={!canEditRules}
                  value={form.executiveName}
                  onChange={(e) => {
                    setForm((p) => ({ ...p, executiveName: e.target.value }));
                    setNotice('');
                  }}
                  placeholder="e.g., M2W Senior Sales Executive"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:opacity-60"
                />
              </div>

              <div>
                <label className="flex items-center gap-1.5 font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Senior Executive Phone Number (E.164)
                  {!isAdmin && <Lock className="w-3.5 h-3.5 text-slate-400" />}
                </label>
                <input
                  type="text"
                  disabled={!isAdmin}
                  value={form.executivePhone}
                  onChange={(e) => {
                    setForm((p) => ({ ...p, executivePhone: e.target.value }));
                    setNotice('');
                  }}
                  placeholder="+919311906376"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:bg-slate-100 dark:disabled:bg-slate-900 disabled:text-slate-500"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  {isAdmin
                    ? 'Include country code (e.g., +919311906376).'
                    : 'Hidden/locked for non-admin roles. Ask an Admin to change destination.'}
                </p>
              </div>

              {isAdvanced && (
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                    Executive Availability Hours
                  </label>
                  <input
                    type="text"
                    disabled={!canEditRules}
                    value={form.availabilityHours}
                    onChange={(e) => {
                      setForm((p) => ({ ...p, availabilityHours: e.target.value }));
                      setNotice('');
                    }}
                    placeholder="09:30 - 19:00 IST (Mon-Sun)"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:opacity-60"
                  />
                </div>
              )}
            </div>

            {isAdvanced && (
              <>
                {/* When AI Should Transfer */}
                <div className="space-y-2">
                  <div className="font-semibold text-slate-800 dark:text-slate-100">
                    When should AI transfer a caller to a human executive?
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {HUMAN_TRANSFER_TRIGGER_ITEMS.map((item) => {
                      const checked = form.triggers.includes(item.id);
                      return (
                        <label
                          key={item.id}
                          className={`flex items-start gap-2.5 rounded-xl border p-3 ${
                            checked
                              ? 'border-teal-500 bg-teal-50/50 dark:bg-teal-950/30'
                              : 'border-slate-200 dark:border-slate-800'
                          } ${canEditRules ? 'cursor-pointer' : 'opacity-75'}`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={!canEditRules}
                            onChange={() => toggleTrigger(item.id)}
                            className="mt-0.5 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                          />
                          <span className="text-slate-700 dark:text-slate-200 leading-snug">{item.label}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Fallback Rules */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                      If executive does not answer or is unavailable
                    </label>
                    <select
                      disabled={!canEditRules}
                      value={form.unansweredBehavior}
                      onChange={(e) => {
                        setForm((p) => ({ ...p, unansweredBehavior: e.target.value }));
                        setNotice('');
                      }}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:opacity-60"
                    >
                      {UNANSWERED_TRANSFER_CHOICES.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
                      Caller Callback Handling
                    </label>
                    <select
                      disabled={!canEditRules}
                      value={form.callbackOption}
                      onChange={(e) => {
                        setForm((p) => ({ ...p, callbackOption: e.target.value }));
                        setNotice('');
                      }}
                      className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:opacity-60"
                    >
                      {CALLBACK_OPTION_CHOICES.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </>
            )}

            {/* Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                {canEditRules && (
                  <button
                    type="button"
                    disabled={saving || syncing}
                    onClick={handleSaveRules}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold disabled:opacity-60"
                  >
                    <Save className="w-3.5 h-3.5" />
                    {saving || syncing ? 'Saving & Verifying with Sarvam...' : 'Save Settings'}
                  </button>
                )}

                {isAdmin && isAdvanced && (
                  <button
                    type="button"
                    disabled={syncing || saving}
                    onClick={handleSyncToSarvam}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 px-4 py-2 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
                  >
                    <CloudUpload className="w-3.5 h-3.5" />
                    {syncing ? 'Syncing Sarvam Draft...' : 'Re-Sync Sarvam Draft'}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {isAdvanced && (
                  <select
                    value={testScenario}
                    onChange={(e) => setTestScenario(e.target.value)}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-2 text-xs"
                  >
                    <option value="explicit_human_request">Scenario: Caller asks for human</option>
                    <option value="unanswered_transfer">Scenario: Executive does not answer</option>
                    <option value="normal_enquiry_no_transfer">Scenario: Normal location enquiry</option>
                  </select>
                )}
                <button
                  type="button"
                  disabled={testing}
                  onClick={handleRunTest}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
                >
                  <PlayCircle className="w-3.5 h-3.5 text-teal-600" />
                  {testing ? 'Checking Transfer...' : 'Test Transfer — Requires Approval'}
                </button>
              </div>
            </div>

            {state?.config?.lastSyncedAt && (
              <div className="text-[11px] text-slate-500">
                Last synced to Sarvam Draft: {formatDateTime(state.config.lastSyncedAt)}
              </div>
            )}

            {/* Safe Non-Calling Test Report */}
            {testReport && (
              <div className="rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50/40 dark:bg-teal-950/20 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <PhoneForwarded className="w-4 h-4 text-teal-600" />
                    Safe Transfer Readiness Check ({testReport.passedCount}/{testReport.totalCount} Ready · No Live Call Placed)
                  </div>
                  <StatusPill tone={testReport.dryRunAssessment?.transferRequested ? 'teal' : 'slate'}>
                    {testReport.dryRunAssessment?.transferRequested
                      ? `Simulated: ${formatTransferStatusLabel(testReport.dryRunAssessment.transferStatus)}`
                      : 'Simulated: Handled by AI (No Transfer Needed)'}
                  </StatusPill>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {(testReport.checks || []).map((chk) => (
                    <div key={chk.id} className="flex items-start gap-2 rounded-lg bg-white dark:bg-slate-900/80 border border-slate-200/70 dark:border-slate-800 p-2.5">
                      <CheckCircle2 className={`w-4 h-4 shrink-0 mt-0.5 ${chk.passed ? 'text-emerald-600' : 'text-amber-500'}`} />
                      <div>
                        <div className="font-semibold text-slate-800 dark:text-slate-100">{chk.label}</div>
                        <div className="text-[11px] text-slate-500 mt-0.5">{chk.detail}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Helpful Business Guide (No tech jargon in simple mode) */}
            <CollapsibleSection
              title="Update transfer settings in Sarvam"
              subtitle="Step-by-step instructions if you prefer reviewing Call Forwarding directly in Sarvam"
            >
              <ol className="list-decimal list-inside space-y-1.5 pt-3 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                <li>Open your existing <strong>Bambora Farms Sales Agent</strong> inside Sarvam Voice Agents (never create a new phone number or duplicate agent).</li>
                <li>Go to <strong>Settings &rarr; In Call Actions &rarr; Call Forwarding</strong> and keep your senior executive phone number enabled on line <strong>+917971414478</strong>.</li>
                <li>Click <strong>Sync Transfer to Sarvam Draft</strong> above so Sarvam&apos;s script instructions know when to hand the call off cleanly.</li>
                <li>Open the <strong>Test &amp; Publish</strong> tab after testing to approve and publish your updated version live.</li>
              </ol>
            </CollapsibleSection>
          </div>
        )}
      </div>
    </Card>
  );
}

function normalizeMatchDiff(a, b) {
  const cleanA = String(a || '').replace(/\s+/g, '');
  const cleanB = String(b || '').replace(/\s+/g, '');
  if (!cleanB) return false;
  if (cleanB.includes('*')) return false;
  return cleanA !== cleanB;
}

