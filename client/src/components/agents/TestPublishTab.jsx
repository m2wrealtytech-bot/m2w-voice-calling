import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  History,
  Mic,
  PhoneCall,
  RefreshCw,
  Rocket,
  RotateCcw,
  Send,
  Shield,
  Sparkles,
  Upload,
  User
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import {
  SIMPLE_VERSION_STATUS,
  computeDetailedScriptStatus,
  computeSarvamPublishProgress,
  humanizeError
} from '../../lib/friendlyErrors.js';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  FriendlyErrorNotice,
  Modal,
  StatusNotice,
  StatusPill
} from '../UI.jsx';
import VoicePlayground from '../VoicePlayground.jsx';
import SarvamOAuthCard from './SarvamOAuthCard.jsx';
import DraftComparisonPanel from './DraftComparisonPanel.jsx';

const SAMPLE_CUSTOMER_PROMPTS = [
  { label: 'Location & Price Enquiry', direction: 'inbound', text: 'Namaste, Bambora Farms kahan par hai aur starting price kya hai?' },
  { label: 'Plot Size & Purpose', direction: 'inbound', text: 'Kya aap weekend farmhouse ke plot sizes aur facilities bata sakti hain?' },
  { label: 'RERA / Legal Check', direction: 'inbound', text: 'RERA aur legal approvals ka exact status kya hai?' },
  { label: 'Price Objection', direction: 'inbound', text: 'Price thoda zyada lag raha hai, koi discount ya payment plan milega?' },
  { label: 'Site Visit Booking', direction: 'inbound', text: 'Kal Saturday subah site visit ho sakti hai kya?' },
  { label: 'Returning Caller Memory', direction: 'outbound', text: 'Haanji, main Riya bol rahi hoon, pichli baar hamari baat hui thi.', memory: 'Returning caller: Priya Sharma. Budget: 75 Lakh. Interest: Weekend Farmhouse at Bambora Farms.' },
  { label: 'Specific Unverified Plot', direction: 'inbound', text: 'Kya Corner Plot number 12 abhi 100% available hai?' },
  { label: 'Do Not Call Request', direction: 'outbound', text: 'Mujhe dobara call mat karna, mera number hata dijiye.' }
];

export default function TestPublishTab({
  agent,
  versions = [],
  selectedVersionId,
  onSelectVersionId,
  liveState = null,
  statusSummary = null,
  audits = [],
  persistence = null,
  sarvamConfigured = false,
  telephonyReady = false,
  user,
  uiMode = 'simple',
  isDirty = false,
  onVersionsReload
}) {
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const isAdvanced = isAdmin && uiMode === 'advanced';

  const selectedVersion = versions.find((v) => v.versionId === selectedVersionId) || versions[0] || null;
  const liveAppVersion =
    liveState?.ok && liveState?.summary?.appVersion != null
      ? Number(liveState.summary.appVersion)
      : (statusSummary?.verifiedLive ? Number(statusSummary.actualLiveDeploymentVersion) : null);

  const [mcpAuthState, setMcpAuthState] = useState(liveState?.mcpAuth || null);
  const onVersionsReloadRef = useRef(onVersionsReload);

  useEffect(() => {
    onVersionsReloadRef.current = onVersionsReload;
  }, [onVersionsReload]);

  const handleOAuthChange = useCallback((nextAuth) => {
    if (nextAuth) setMcpAuthState(nextAuth);
    onVersionsReloadRef.current?.();
  }, []);

  useEffect(() => {
    if (liveState?.mcpAuth) {
      setMcpAuthState(liveState.mcpAuth);
    }
  }, [liveState?.mcpAuth]);

  const rollbackChoices = useMemo(() => {
    const map = new Map();
    const remoteCommitted = liveState?.mcpAgentInspection?.committedVersions || [];
    for (const rc of remoteCommitted) {
      const verNum = Number(rc.appVersion ?? rc.app_version);
      if (Number.isInteger(verNum) && verNum >= 1) {
        map.set(verNum, {
          appVersion: verNum,
          versionId: '',
          label: `Sarvam v${verNum}`,
          description: rc.description || '',
          createdAt: rc.createdAt || '',
          createdBy: rc.createdBy || ''
        });
      }
    }
    for (const v of versions) {
      const verNum = Number(v.sarvamAppVersion);
      if (Number.isInteger(verNum) && verNum >= 1 && ['committed', 'tested', 'live', 'archived', 'rolled_back'].includes(v.lifecycleStatus)) {
        const prev = map.get(verNum) || { appVersion: verNum };
        map.set(verNum, {
          ...prev,
          appVersion: verNum,
          versionId: v.versionId,
          label: `${v.label} (Sarvam v${verNum})`,
          description: v.commitNotes || prev.description || '',
          createdAt: prev.createdAt || v.approvedAt || v.updatedAt || '',
          createdBy: v.approvedBy || prev.createdBy || ''
        });
      }
    }
    return [...map.values()].sort((a, b) => b.appVersion - a.appVersion);
  }, [liveState?.mcpAgentInspection?.committedVersions, versions]);

  // Practice Chat vs Actual Sarvam Agent Test state
  const [chatTestMode, setChatTestMode] = useState('crm_preview');
  const [direction, setDirection] = useState('inbound');
  const [sessionId, setSessionId] = useState('');
  const [sarvamInteractionId, setSarvamInteractionId] = useState('');
  const [messages, setMessages] = useState([]);
  const [draftInput, setDraftInput] = useState('');
  const [memoryInput, setMemoryInput] = useState('');
  const [sendingChat, setSendingChat] = useState(false);

  // Automated 8 checks + Paid Sarvam Evals state
  const [runningChecks, setRunningChecks] = useState(false);
  const [runningPaidEvals, setRunningPaidEvals] = useState(false);
  const [checkingEvalStatus, setCheckingEvalStatus] = useState(false);
  const [showFailureDetails, setShowFailureDetails] = useState(false);

  // Admin Sarvam Sync / Verify / Commit / Publish / Rollback
  const [syncing, setSyncing] = useState(false);
  const [verifyingDraft, setVerifyingDraft] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);

  // Modals (Explicit Human Approvals)
  const [showVoiceDrawer, setShowVoiceDrawer] = useState(false);
  const [showCommitModal, setShowCommitModal] = useState(false);
  const [commitConfirmed, setCommitConfirmed] = useState(false);
  const [commitNotesInput, setCommitNotesInput] = useState('');
  const [showPaidEvalModal, setShowPaidEvalModal] = useState(false);
  const [paidEvalConfirmed, setPaidEvalConfirmed] = useState(false);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const [publishConfirmed, setPublishConfirmed] = useState(false);
  const [showRollbackModal, setShowRollbackModal] = useState(false);
  const [rollbackTargetAppVer, setRollbackTargetAppVer] = useState(1);
  const [rollbackReason, setRollbackReason] = useState('Restored previous verified Sarvam version from CRM');

  useEffect(() => {
    const previousChoice = rollbackChoices.find((c) => liveAppVersion == null || c.appVersion !== liveAppVersion);
    if (previousChoice) {
      setRollbackTargetAppVer(previousChoice.appVersion);
    } else if (liveAppVersion && liveAppVersion > 1) {
      setRollbackTargetAppVer(liveAppVersion - 1);
    }
  }, [rollbackChoices, liveAppVersion]);

  const [error, setError] = useState(null);
  const [successNotice, setSuccessNotice] = useState('');

  useEffect(() => {
    setSessionId('');
    setSarvamInteractionId('');
    setMessages([]);
  }, [agent?.agentId, selectedVersion?.versionId, direction, chatTestMode]);

  const sendPracticeMessage = async (textOverride, memoryOverride, dirOverride) => {
    const cleanText = String(textOverride ?? draftInput).trim();
    if (!cleanText || sendingChat) return;

    if (chatTestMode === 'crm_preview' && !sarvamConfigured) {
      setError(humanizeError('SARVAM_API_KEY is missing in server configuration.'));
      return;
    }

    const activeDir = dirOverride || direction;
    if (dirOverride && dirOverride !== direction) setDirection(dirOverride);

    const activeMemory = memoryOverride !== undefined ? memoryOverride : memoryInput;
    if (memoryOverride !== undefined) setMemoryInput(memoryOverride);

    setError(null);
    setSendingChat(true);
    if (!textOverride) setDraftInput('');

    setMessages((prev) => [...prev, { sender: 'user', text: cleanText }]);
    try {
      if (chatTestMode === 'sarvam_remote') {
        const res = await apiFetch(
          `/api/agents/${agent.agentId}/versions/${selectedVersion?.versionId || 'live'}/test-sarvam-chat`,
          {
            method: 'POST',
            body: JSON.stringify({
              message: cleanText,
              interactionId: sarvamInteractionId || undefined,
              startInteraction: !sarvamInteractionId,
              target: 'draft',
              saveLogs: false
            })
          }
        );
        if (res.interactionId) setSarvamInteractionId(res.interactionId);
        setMessages((prev) => [
          ...prev,
          {
            sender: 'ai',
            text: res.reply,
            badge: `Sarvam Agent v${res.appVersionTested ?? '?'} (${res.testTargetKind === 'remote_draft' ? 'Synced Draft' : 'Committed'})`
          }
        ]);
      } else {
        const res = await apiFetch(`/api/agents/${agent.agentId}/test-chat`, {
          method: 'POST',
          body: JSON.stringify({
            message: cleanText,
            sessionId: sessionId || undefined,
            scriptVersionId: selectedVersion?.versionId || undefined,
            customerMemorySummary: activeMemory || undefined,
            direction: activeDir
          })
        });
        if (res.sessionId) setSessionId(res.sessionId);
        setMessages((prev) => [
          ...prev,
          {
            sender: 'ai',
            text: res.reply,
            badge: 'CRM Preview Simulation'
          }
        ]);
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSendingChat(false);
    }
  };

  const handleRunAllChecks = async () => {
    if (!selectedVersion) return;
    setRunningChecks(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/test`, {
        method: 'POST',
        body: JSON.stringify({ includeSarvamEvals: false })
      });
      await onVersionsReload?.();
      const rep = res.testReport;
      if (rep?.passed) {
        setSuccessNotice(
          selectedVersion.sarvamAppVersion
            ? `All ${rep.total} quality checks passed on committed Version ${selectedVersion.sarvamAppVersion}! Go Live is now unlocked.`
            : `All ${rep.total} quality checks passed on this local draft.`
        );
        setShowFailureDetails(false);
      } else {
        setShowFailureDetails(true);
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setRunningChecks(false);
    }
  };

  const handleConfirmPaidSarvamEvals = async () => {
    if (!selectedVersion || !paidEvalConfirmed) return;
    setRunningPaidEvals(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/test`, {
        method: 'POST',
        body: JSON.stringify({
          includeSarvamEvals: true,
          confirmPaidSarvamEvals: true
        })
      });
      setShowPaidEvalModal(false);
      setPaidEvalConfirmed(false);
      await onVersionsReload?.();
      const runId = res?.sarvamEvalRun?.run_id || res?.testReport?.sarvamEvalRunId;
      setSuccessNotice(
        runId
          ? `Started Sarvam Cloud Evals (run ${runId}) against committed Version ${selectedVersion.sarvamAppVersion}.`
          : 'Completed verification with Sarvam Cloud Evals.'
      );
    } catch (err) {
      setShowPaidEvalModal(false);
      setError(humanizeError(err));
    } finally {
      setRunningPaidEvals(false);
    }
  };

  const handleCheckEvalStatus = async () => {
    if (!selectedVersion) return;
    setCheckingEvalStatus(true);
    setError(null);
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/eval-status`);
      await onVersionsReload?.();
      setSuccessNotice(`Sarvam Cloud Eval status: ${res?.evalStatus?.state || 'checked'}.`);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setCheckingEvalStatus(false);
    }
  };

  const handleSyncToSarvam = async () => {
    if (!selectedVersion) return;
    setSyncing(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/sync-sarvam`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      await onVersionsReload?.();
      const verified = res?.draftVerification?.verified;
      setSuccessNotice(
        verified
          ? 'Draft uploaded and verified on your existing Sarvam agent (unrelated settings, KB, variables & tools preserved).'
          : 'Draft uploaded to Sarvam. Click Verify Uploaded Draft below to review read-back checks.'
      );
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSyncing(false);
    }
  };

  const handleVerifySyncedDraft = async () => {
    if (!selectedVersion) return;
    setVerifyingDraft(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/verify-sarvam-draft`);
      await onVersionsReload?.();
      if (res?.draftVerification?.verified) {
        setSuccessNotice('Verified read-back of Sarvam draft! Prompts, greetings, and existing settings match cleanly.');
      } else {
        setError(
          humanizeError({
            message: 'Draft was read back from Sarvam, but one or more fields did not match your local draft. Review details below.',
            code: 'SARVAM_DRAFT_MISMATCH'
          })
        );
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setVerifyingDraft(false);
    }
  };

  const openCommitApprovalModal = () => {
    setCommitConfirmed(false);
    setCommitNotesInput(selectedVersion?.commitNotes || `Approved ${selectedVersion?.label || 'v3'} in M2W Realty Studio`);
    setShowCommitModal(true);
  };

  const handleConfirmCommit = async () => {
    if (!selectedVersion || !commitConfirmed) return;
    setCommitting(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/commit`, {
        method: 'POST',
        body: JSON.stringify({
          confirmCommit: true,
          commitNotes: commitNotesInput.trim() || 'Reviewed and approved in M2W Realty Studio',
          hasUnsavedChanges: isDirty,
          expectedRevision: selectedVersion.revision || 1
        })
      });
      setShowCommitModal(false);
      setCommitConfirmed(false);
      await onVersionsReload?.();
      setSuccessNotice(
        `Committed Sarvam Version ${res.version?.sarvamAppVersion || ''}! Next: run verification tests against this committed version before Go Live.`
      );
    } catch (err) {
      setShowCommitModal(false);
      setError(humanizeError(err));
      await onVersionsReload?.();
    } finally {
      setCommitting(false);
    }
  };

  const handleConfirmPublish = async () => {
    if (!selectedVersion || !publishConfirmed) return;
    setDeploying(true);
    setError(null);
    setSuccessNotice('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/deploy`, {
        method: 'POST',
        body: JSON.stringify({
          confirmDeploy: true,
          hasUnsavedChanges: isDirty,
          expectedRevision: selectedVersion.revision || 1,
          commitNotes: selectedVersion.commitNotes || ''
        })
      });
      setShowPublishModal(false);
      setPublishConfirmed(false);
      await onVersionsReload?.();
      const verifiedVer = res?.afterSnapshot?.appVersion || selectedVersion.sarvamAppVersion;
      setSuccessNotice(
        `Live and Verified! Sarvam confirmed +917971414478 is now running Version ${verifiedVer} ("${selectedVersion.label}").`
      );
    } catch (err) {
      setShowPublishModal(false);
      setError(humanizeError(err));
      await onVersionsReload?.();
    } finally {
      setDeploying(false);
    }
  };

  const handleConfirmRollback = async () => {
    setRollingBack(true);
    setError(null);
    setSuccessNotice('');
    try {
      const chosen = rollbackChoices.find((c) => Number(c.appVersion) === Number(rollbackTargetAppVer));
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/rollback`, {
        method: 'POST',
        body: JSON.stringify({
          confirmRollback: true,
          targetVersionId: chosen?.versionId || '',
          targetAppVersion: Number(rollbackTargetAppVer) || undefined,
          reason: rollbackReason.trim() || 'Restored from M2W Realty Studio',
          hasUnsavedChanges: isDirty
        })
      });
      setShowRollbackModal(false);
      await onVersionsReload?.();
      const verifiedVer = res?.afterSnapshot?.appVersion || rollbackTargetAppVer;
      setSuccessNotice(`Live and Verified! Restored Version ${verifiedVer} on +917971414478 (confirmed by Sarvam).`);
    } catch (err) {
      setShowRollbackModal(false);
      setError(humanizeError(err));
      await onVersionsReload?.();
    } finally {
      setRollingBack(false);
    }
  };

  const report = selectedVersion?.testReport || null;
  const passedAll = Boolean(report?.passed);
  const needsAttentionCount = report ? Math.max(0, (report.total || 8) - (report.passedCount || 0)) : 0;
  const isCommittedOnSarvam = Boolean(selectedVersion?.sarvamAppVersion);
  const progress = computeSarvamPublishProgress({ version: selectedVersion, mcpAuth: mcpAuthState });
  const detailedStatus = computeDetailedScriptStatus({
    version: selectedVersion,
    liveState,
    statusSummary,
    isDirty,
    syncing,
    publishing: deploying,
    persistence
  });
  const canGoLiveNow =
    isAdmin &&
    agent?.isDefault &&
    !isDirty &&
    persistence?.mode !== 'offline' &&
    selectedVersion?.lifecycleStatus !== 'live' &&
    progress.committed &&
    progress.testedPostCommit;

  return (
    <div className="space-y-5">
      {/* 5-Stage Visual Publishing Progress */}
      <Card className="p-5">
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Test &amp; Safely Publish Updates
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Practice conversations first, connect Sarvam SSO, upload &amp; verify your draft, test the committed version, and go live only on your approval.
              </p>
            </div>
            {agent?.isDefault && (
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone={detailedStatus.tone}>{detailedStatus.label}</StatusPill>
                <StatusPill tone={detailedStatus.verifiedLive ? 'emerald' : 'amber'}>
                  {detailedStatus.verifiedLive
                    ? `Live & Verified: v${liveAppVersion} (+917971414478)`
                    : 'Live Version Unverified (Check Sarvam)'}
                </StatusPill>
              </div>
            )}
          </div>

          {agent?.isDefault && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs pt-1">
              {progress.stages.map((st, idx) => (
                <div key={st.key} className="flex items-center gap-1.5">
                  <span
                    className={`px-2.5 py-1 rounded-full border font-semibold ${
                      st.done
                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                        : st.expired
                          ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                          : st.active
                            ? 'bg-teal-50 text-teal-800 border-teal-300 dark:bg-teal-950/60 dark:text-teal-200 dark:border-teal-700'
                            : 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                    }`}
                  >
                    {st.label} {st.done ? '✓' : st.expired ? '!' : ''}
                  </span>
                  {idx < progress.stages.length - 1 && <span className="text-slate-400">→</span>}
                </div>
              ))}
            </div>
          )}

          {/* Real Connection & Status Summary Grid */}
          {agent?.isDefault && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 text-[11px]">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-2.5 py-1.5">
                <div className="text-slate-500">Sarvam Connection</div>
                <div className={`font-semibold truncate ${detailedStatus.sarvamConnectionStatus === 'connected' ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'}`}>
                  {detailedStatus.sarvamConnectionLabel}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-2.5 py-1.5">
                <div className="text-slate-500">Remote Draft / Committed</div>
                <div className="font-semibold text-slate-800 dark:text-slate-200">
                  Draft {detailedStatus.remoteDraftVersion != null ? `v${detailedStatus.remoteDraftVersion}` : '?'} · Commit {detailedStatus.latestCommittedVersion != null ? `v${detailedStatus.latestCommittedVersion}` : '—'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-2.5 py-1.5">
                <div className="text-slate-500">Last Synced</div>
                <div className="font-semibold text-slate-800 dark:text-slate-200 truncate">
                  {detailedStatus.lastSyncedAt ? formatDateTime(detailedStatus.lastSyncedAt) : 'Not synced yet'}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-2.5 py-1.5">
                <div className="text-slate-500">Storage &amp; Publish Gate</div>
                <div className={`font-semibold truncate ${isDirty || persistence?.mode === 'offline' ? 'text-amber-700 dark:text-amber-300' : 'text-slate-800 dark:text-slate-200'}`}>
                  {isDirty ? 'Unsaved edits (Save first)' : persistence?.mode === 'offline' ? 'Storage offline (Blocked)' : detailedStatus.lastPublishResult?.status === 'failed' ? 'Publish Failed' : 'Audit Storage Ready'}
                </div>
              </div>
            </div>
          )}
        </div>

        {versions.length > 0 && (
          <div className="mt-4 pt-3.5 border-t border-slate-100 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-slate-700 dark:text-slate-200">Selected Version:</span>
              <select
                value={selectedVersion?.versionId || ''}
                onChange={(e) => onSelectVersionId?.(e.target.value)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium"
              >
                {versions.map((v) => (
                  <option key={v.versionId} value={v.versionId}>
                    {v.label} (rev {v.revision || 1}) · {SIMPLE_VERSION_STATUS[v.lifecycleStatus]?.label || v.lifecycleStatus}
                  </option>
                ))}
              </select>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              {agent?.isDefault
                ? detailedStatus.verifiedLive
                  ? `Live Phone Line (+917971414478) verified on Version ${liveAppVersion} until Go Live is confirmed`
                  : 'Live Phone Line (+917971414478) remains untouched until Go Live is approved and verified'
                : 'Practice assistant only — not linked to live phone line'}
            </div>
          </div>
        )}
      </Card>

      {isDirty && (
        <StatusNotice type="warning" title="Unsaved Changes in Script Editor">
          Publishing live and Sarvam sync are blocked until you save or discard your unsaved Sales Script edits so no unstored changes can reach callers.
        </StatusNotice>
      )}

      {agent?.isDefault && (
        <SarvamOAuthCard
          user={user}
          returnPath="/agents"
          mcpAuth={mcpAuthState}
          compact
          onAuthChange={handleOAuthChange}
        />
      )}

      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}
      {successNotice && <StatusNotice type="success" title="Success">{successNotice}</StatusNotice>}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: CRM Preview Simulation vs Actual Sarvam Agent Test */}
        <div className="lg:col-span-7 space-y-4">
          <Card>
            <CardHeader
              title={
                chatTestMode === 'sarvam_remote'
                  ? 'Actual Sarvam Draft / Version Test (No Phone Call)'
                  : 'CRM Preview Simulation (Local Script Preview)'
              }
              subtitle={
                chatTestMode === 'sarvam_remote'
                  ? 'Runs directly on Sarvam Voice Agents runtime via MCP send_chat (save_logs=false, zero paid phone minutes).'
                  : 'Previews your selected CRM script locally in M2W backend before syncing to Sarvam.'
              }
              action={
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50/70 dark:bg-teal-950/40 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setChatTestMode('crm_preview')}
                      className={`px-2.5 py-1 rounded-md font-semibold transition ${
                        chatTestMode === 'crm_preview'
                          ? 'bg-white dark:bg-slate-800 text-teal-800 dark:text-teal-200 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      CRM Preview
                    </button>
                    <button
                      type="button"
                      onClick={() => setChatTestMode('sarvam_remote')}
                      className={`px-2.5 py-1 rounded-md font-semibold transition ${
                        chatTestMode === 'sarvam_remote'
                          ? 'bg-white dark:bg-slate-800 text-sky-800 dark:text-sky-200 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      Sarvam Agent Test
                    </button>
                  </div>
                  <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-0.5 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setDirection('inbound')}
                      className={`px-2 py-1 rounded-md font-semibold transition ${
                        direction === 'inbound'
                          ? 'bg-white dark:bg-slate-800 text-teal-700 dark:text-teal-300 shadow-xs'
                          : 'text-slate-500'
                      }`}
                    >
                      Inbound
                    </button>
                    <button
                      type="button"
                      onClick={() => setDirection('outbound')}
                      className={`px-2 py-1 rounded-md font-semibold transition ${
                        direction === 'outbound'
                          ? 'bg-white dark:bg-slate-800 text-teal-700 dark:text-teal-300 shadow-xs'
                          : 'text-slate-500'
                      }`}
                    >
                      Outbound
                    </button>
                  </div>
                </div>
              }
            />

            <div className="p-5 space-y-4">
              {chatTestMode === 'sarvam_remote' && selectedVersion?.lifecycleStatus === 'local_draft' && (
                <StatusNotice type="info" title="Sync Draft First for Actual Sarvam Test">
                  The active CRM draft has unsynced edits. Click &ldquo;Sync to Sarvam&rdquo; first to test the updated script on Sarvam, or switch to &ldquo;CRM Preview&rdquo; to preview local edits immediately.
                </StatusNotice>
              )}
              {/* 8 clickable sample scenarios */}
              <div>
                <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-2">
                  Click any sample customer question to test right away:
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {SAMPLE_CUSTOMER_PROMPTS.map((s) => (
                    <button
                      key={s.label}
                      type="button"
                      disabled={sendingChat}
                      onClick={() => sendPracticeMessage(s.text, s.memory || '', s.direction)}
                      className="px-2.5 py-1 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 hover:border-teal-400 hover:bg-teal-50/70 dark:hover:bg-teal-950/40 text-[11px] font-medium text-slate-700 dark:text-slate-200 transition disabled:opacity-50"
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Conversation Thread */}
              <div className="min-h-[240px] max-h-[340px] overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-3.5 space-y-3">
                {messages.length === 0 ? (
                  <div className="h-44 flex flex-col items-center justify-center text-center text-xs text-slate-500 px-4">
                    <Sparkles className="w-6 h-6 text-teal-600 mb-2" />
                    <p className="font-medium text-slate-700 dark:text-slate-300">
                      Ready to test {selectedVersion?.label || agent?.name}
                    </p>
                    <p className="text-[11px] mt-1">
                      Greeting ({direction}): &ldquo;
                      {direction === 'outbound'
                        ? (selectedVersion?.editedConfig?.outboundGreeting || agent?.outboundGreeting)
                        : (selectedVersion?.editedConfig?.inboundGreeting || agent?.inboundGreeting)}
                      &rdquo;
                    </p>
                  </div>
                ) : (
                  messages.map((m, i) => (
                    <div key={i} className={`flex items-start gap-2.5 ${m.sender === 'user' ? 'justify-end' : ''}`}>
                      {m.sender === 'ai' && (
                        <div className="w-7 h-7 rounded-full bg-teal-600 text-white grid place-items-center shrink-0">
                          <Bot className="w-3.5 h-3.5" />
                        </div>
                      )}
                      <div
                        className={`max-w-[82%] rounded-2xl px-3.5 py-2 text-xs leading-relaxed ${
                          m.sender === 'user'
                            ? 'bg-slate-900 text-white dark:bg-teal-700'
                            : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-100'
                        }`}
                      >
                        {m.badge && (
                          <div className="text-[10px] font-semibold text-teal-700 dark:text-teal-300 mb-0.5">
                            {m.badge}
                          </div>
                        )}
                        {m.text}
                      </div>
                      {m.sender === 'user' && (
                        <div className="w-7 h-7 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 grid place-items-center shrink-0">
                          <User className="w-3.5 h-3.5" />
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  sendPracticeMessage();
                }}
                className="flex gap-2"
              >
                <input
                  value={draftInput}
                  onChange={(e) => setDraftInput(e.target.value)}
                  placeholder="Type what a customer might ask (Hindi, Hinglish, or English)..."
                  className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-xs focus:border-teal-500 focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={sendingChat || !draftInput.trim()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  <Send className="w-3.5 h-3.5" />
                  {sendingChat ? 'Replying...' : 'Send'}
                </button>
              </form>

              <p className="text-[11px] text-slate-400">
                Note: This is a safe text simulation in your browser. It does not use phone minutes or call any real customer.
              </p>
            </div>
          </Card>

          <CollapsibleSection
            title="Voice Microphone Practice (Browser Only — Not a Live Phone Call)"
            subtitle="Speak with your computer microphone to hear AI voice speed & greeting"
            badge={<Mic className="w-3.5 h-3.5 text-teal-600" />}
            defaultOpen={showVoiceDrawer}
          >
            <div className="pt-3">
              <p className="text-[11px] text-amber-800 dark:text-amber-300 mb-3 bg-amber-50 dark:bg-amber-950/40 rounded-lg px-3 py-2 border border-amber-200 dark:border-amber-800">
                Browser Voice Mode uses your laptop/phone microphone only. For real telephone calls, use the Outbound Calls page or call +917971414478.
              </p>
              <VoicePlayground
                agent={agent}
                sarvamConfigured={sarvamConfigured}
                direction={direction}
                onDirectionChange={setDirection}
              />
            </div>
          </CollapsibleSection>
        </div>

        {/* Right: Automated 8 Checks + Publish Live */}
        <div className="lg:col-span-5 space-y-4">
          {/* Plain-English 8-Check Scorecard */}
          <Card>
            <CardHeader
              title="Test Results"
              subtitle="Checks greetings, honest pricing/legal boundaries, Do-Not-Call respect, and returning caller awareness."
            />
            <div className="p-5 space-y-4">
              <button
                type="button"
                disabled={runningChecks || !selectedVersion}
                onClick={handleRunAllChecks}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 dark:bg-teal-600 hover:opacity-95 text-white px-4 py-2.5 text-xs font-semibold shadow-xs disabled:opacity-60 transition"
              >
                <CheckCircle2 className="w-4 h-4" />
                {runningChecks
                  ? 'Running All 8 Quality Checks...'
                  : isCommittedOnSarvam
                    ? `Verify Committed v${selectedVersion.sarvamAppVersion} (Run All 8 Checks)`
                    : 'Practice Check (Run All 8 Local Checks)'}
              </button>

              {isAdmin && agent?.isDefault && isCommittedOnSarvam && (
                <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-900/70 bg-indigo-50/50 dark:bg-indigo-950/20 p-3 space-y-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-indigo-900 dark:text-indigo-200">
                      Sarvam Cloud Evals (Committed v{selectedVersion.sarvamAppVersion})
                    </span>
                    <StatusPill tone="amber">Uses Credits</StatusPill>
                  </div>
                  <p className="text-[11px] text-slate-600 dark:text-slate-300">
                    Runs official Sarvam evaluation tests on committed Version {selectedVersion.sarvamAppVersion}. Requires your explicit credit approval before starting.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={runningPaidEvals}
                      onClick={() => { setPaidEvalConfirmed(false); setShowPaidEvalModal(true); }}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 text-[11px] font-semibold disabled:opacity-50"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Run Sarvam Cloud Evals
                    </button>
                    {report?.sarvamEvalRunId && (
                      <button
                        type="button"
                        disabled={checkingEvalStatus}
                        onClick={handleCheckEvalStatus}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 dark:border-indigo-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-[11px] font-semibold text-indigo-800 dark:text-indigo-200 hover:bg-indigo-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${checkingEvalStatus ? 'animate-spin' : ''}`} />
                        Check Eval Status
                      </button>
                    )}
                  </div>
                  {report?.sarvamEvalStatus && (
                    <div className="text-[11px] text-slate-700 dark:text-slate-300">
                      Eval Run: <span className="font-semibold">{report.sarvamEvalStatus.state || 'started'}</span>
                      {report.sarvamEvalStatus.checkedAt && ` (${formatDateTime(report.sarvamEvalStatus.checkedAt)})`}
                    </div>
                  )}
                </div>
              )}

              {!report ? (
                <div className="rounded-xl border border-dashed border-slate-200 dark:border-slate-800 p-4 text-center text-xs text-slate-500">
                  Not tested yet. Click above to verify your script answers safely in under 10 seconds.
                </div>
              ) : (
                <div className="space-y-3">
                  <div
                    className={`rounded-xl border p-4 ${
                      passedAll
                        ? 'bg-emerald-50/80 border-emerald-200 dark:bg-emerald-950/40 dark:border-emerald-800'
                        : 'bg-amber-50/80 border-amber-200 dark:bg-amber-950/40 dark:border-amber-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-bold text-slate-900 dark:text-white">
                        Passed: {report.passedCount} of {report.total} checks
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                          passedAll
                            ? 'bg-emerald-600 text-white'
                            : 'bg-amber-600 text-white'
                        }`}
                      >
                        {passedAll ? 'All Checks Passed' : `Needs Attention (${needsAttentionCount})`}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1">
                      {passedAll
                        ? isCommittedOnSarvam
                          ? `Verified against Committed Sarvam v${selectedVersion.sarvamAppVersion}. Ready for Go Live approval.`
                          : 'Pre-commit local checks passed! Next complete Upload → Verify → Commit below, then re-verify the committed version before Go Live.'
                        : 'One or more answers need refinement before going live on customer calls.'}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowFailureDetails((s) => !s)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-teal-700 dark:text-teal-300 hover:underline"
                  >
                    {showFailureDetails ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    {passedAll ? 'See All 8 Check Results' : 'See What Needs Improvement'}
                  </button>

                  {showFailureDetails && (
                    <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                      {(report.results || []).map((r) => (
                        <div
                          key={r.id}
                          className={`rounded-lg border p-2.5 text-[11px] ${
                            r.passed
                              ? 'border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-900/50 dark:bg-emerald-950/20'
                              : 'border-rose-200 bg-rose-50/60 dark:border-rose-900/60 dark:bg-rose-950/30'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 font-semibold text-slate-800 dark:text-slate-100">
                            <span>{r.title}</span>
                            <span className={r.passed ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300'}>
                              {r.passed ? 'Passed' : 'Needs Improvement'}
                            </span>
                          </div>
                          {!r.passed && r.reason && (
                            <p className="text-rose-800 dark:text-rose-300 mt-1">{r.reason}</p>
                          )}
                          {r.reply && (
                            <p className="text-slate-600 dark:text-slate-400 mt-1 line-clamp-2 italic">
                              AI replied: &ldquo;{r.reply}&rdquo;
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </Card>

          {/* Publishing Panel */}
          <Card>
            <CardHeader
              title="Publish to Live Phone Line"
              subtitle={agent?.isDefault ? 'Active calling number: +917971414478' : 'Practice assistant — phone publishing unavailable'}
            />
            <div className="p-5 space-y-3.5 text-xs">
              {agent?.isDefault ? (
                <>
                  <div className="rounded-xl bg-slate-50 dark:bg-slate-950/40 border border-slate-200 dark:border-slate-800 p-3.5 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Actual Live on Sarvam</span>
                      <span className={`font-bold ${detailedStatus.verifiedLive ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
                        {detailedStatus.verifiedLive ? `Version ${liveAppVersion} (Verified)` : 'Unverified (Check Sarvam)'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">Selected Version Stage</span>
                      <span className="font-semibold text-slate-800 dark:text-slate-200">
                        {detailedStatus.label}
                      </span>
                    </div>
                    {isCommittedOnSarvam && (
                      <div className="flex items-center justify-between">
                        <span className="text-slate-500">Committed Sarvam Version</span>
                        <span className="font-semibold text-indigo-700 dark:text-indigo-300">
                          v{selectedVersion.sarvamAppVersion}
                        </span>
                      </div>
                    )}
                    {(() => {
                      const remoteCommitted =
                        liveState?.mcpAgentInspection?.committedVersions ||
                        mcpAuthState?.verifiedWorkspace?.committedVersions ||
                        [];
                      const remoteDraftVer =
                        liveState?.mcpAgentInspection?.draftVersionNumber ??
                        mcpAuthState?.verifiedWorkspace?.draftVersionNumber ??
                        null;
                      if (remoteCommitted.length === 0 && !remoteDraftVer) return null;
                      return (
                        <div className="flex items-center justify-between pt-1 border-t border-slate-200/70 dark:border-slate-800/70">
                          <span className="text-slate-500">Sarvam Agent Versions</span>
                          <span className="font-medium text-slate-700 dark:text-slate-300">
                            {remoteCommitted.length > 0
                              ? `Committed: ${remoteCommitted.map((v) => `v${v.appVersion}`).join(', ')}`
                              : 'None committed'}
                            {remoteDraftVer ? ` · Draft: v${remoteDraftVer}` : ''}
                          </span>
                        </div>
                      );
                    })()}
                  </div>

                  {!isAdmin ? (
                    <StatusNotice type="info" title="Administrator Approval Needed to Go Live">
                      Your draft edits and test results are saved safely! Ask your M2W Realty Administrator to connect Sarvam SSO, upload &amp; verify the draft, approve commit, and click <strong>Go Live</strong> when ready.
                    </StatusNotice>
                  ) : (
                    <>
                      {selectedVersion?.lifecycleStatus !== 'live' && (
                        <>
                          <DraftComparisonPanel
                            agentId={agent?.agentId}
                            versionId={selectedVersion?.versionId}
                            syncTimestamp={selectedVersion?.sarvamSyncMeta?.syncedAt || selectedVersion?.updatedAt || ''}
                            mcpConnected={Boolean(mcpAuthState?.connected && !(mcpAuthState?.isExpired || mcpAuthState?.expired))}
                            isAdmin={isAdmin}
                          />

                          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/30 p-3.5 space-y-3">
                            <div className="font-semibold text-slate-900 dark:text-white">
                              Guided Publishing Steps (Safe &amp; Non-Destructive)
                            </div>

                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={syncing || !selectedVersion || !progress.accountConnected}
                              onClick={handleSyncToSarvam}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/50 text-indigo-800 dark:text-indigo-200 px-3 py-1.5 text-[11px] font-semibold hover:bg-indigo-100 disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              <Upload className="w-3.5 h-3.5" />
                              {syncing ? 'Uploading Draft...' : '1. Upload Draft to Existing Agent'}
                            </button>

                            <button
                              type="button"
                              disabled={verifyingDraft || !selectedVersion || !progress.accountConnected}
                              onClick={handleVerifySyncedDraft}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 text-sky-800 dark:text-sky-200 px-3 py-1.5 text-[11px] font-semibold hover:bg-sky-100 disabled:opacity-45 disabled:cursor-not-allowed"
                            >
                              <RefreshCw className={`w-3.5 h-3.5 ${verifyingDraft ? 'animate-spin' : ''}`} />
                              {verifyingDraft ? 'Reading Back...' : '2. Verify Uploaded Draft'}
                            </button>

                            {!isCommittedOnSarvam && (
                              <button
                                type="button"
                                disabled={
                                  committing ||
                                  !selectedVersion ||
                                  !progress.accountConnected ||
                                  !progress.uploaded ||
                                  !progress.draftVerified
                                }
                                onClick={openCommitApprovalModal}
                                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 text-[11px] font-semibold disabled:opacity-45 disabled:cursor-not-allowed"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                {committing ? 'Committing...' : '3. Review & Approve Commit'}
                              </button>
                            )}
                          </div>

                          {!progress.accountConnected && (
                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                              Connect your Sarvam account above first to unlock uploading your draft to <strong>Bambora Farms Sales Agent</strong>.
                            </p>
                          )}

                          {selectedVersion?.sarvamSyncMeta?.draftVerification && (
                            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 space-y-1 text-[11px]">
                              <div className="flex items-center justify-between gap-2 font-semibold">
                                <span className="text-slate-800 dark:text-slate-200">
                                  Sarvam Draft Verification
                                </span>
                                <StatusPill tone={selectedVersion.sarvamSyncMeta.draftVerification.verified ? 'emerald' : 'amber'}>
                                  {selectedVersion.sarvamSyncMeta.draftVerification.verified ? 'Verified Match' : 'Needs Review'}
                                </StatusPill>
                              </div>
                              <div className="text-slate-600 dark:text-slate-400">
                                Existing Agent:{' '}
                                <span className="font-semibold">
                                  {selectedVersion.sarvamSyncMeta.draftVerification.remotePreview?.name || 'Bambora Farms Sales Agent'}
                                </span>{' '}
                                ({selectedVersion.sarvamSyncMeta.draftVerification.appId})
                              </div>
                              <div className="flex flex-wrap gap-2 pt-0.5 text-[10px]">
                                {[
                                  ['System Prompt', selectedVersion.sarvamSyncMeta.draftVerification.promptMatched],
                                  ['Inbound Greeting', selectedVersion.sarvamSyncMeta.draftVerification.inboundGreetingMatched],
                                  ['Outbound Greeting', selectedVersion.sarvamSyncMeta.draftVerification.outboundGreetingMatched],
                                  ...(selectedVersion.sarvamSyncMeta.draftVerification.pronunciationsMatched !== null &&
                                  selectedVersion.sarvamSyncMeta.draftVerification.pronunciationsMatched !== undefined
                                    ? [['Pronunciations', selectedVersion.sarvamSyncMeta.draftVerification.pronunciationsMatched]]
                                    : [])
                                ].map(([label, matched]) => (
                                  <span
                                    key={label}
                                    className={`px-2 py-0.5 rounded border ${
                                      matched === true
                                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300'
                                        : matched === false
                                          ? 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300'
                                          : 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-slate-950/40 dark:text-slate-300'
                                    }`}
                                  >
                                    {label}: {matched === true ? 'verified' : matched === false ? 'differs' : 'uploaded'}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          {selectedVersion?.sarvamSyncMeta?.preservedSummary && (
                            <div className="text-[11px] text-slate-600 dark:text-slate-400">
                              Preserved existing Sarvam setup:{' '}
                              <strong>{selectedVersion.sarvamSyncMeta.preservedSummary.knowledgeBasesPreservedCount || 0}</strong> KBs ·{' '}
                              <strong>{selectedVersion.sarvamSyncMeta.preservedSummary.toolsPreservedCount || 0}</strong> tools ·{' '}
                              <strong>{selectedVersion.sarvamSyncMeta.preservedSummary.variablesPreservedCount || 0}</strong> variables (unrelated settings kept intact).
                            </div>
                          )}

                          {isCommittedOnSarvam && !progress.testedPostCommit && (
                            <StatusNotice type="warning" title={`Step 4 Needed: Verify Committed v${selectedVersion.sarvamAppVersion}`}>
                              Click <strong>Verify Committed v{selectedVersion.sarvamAppVersion} (Run All 8 Checks)</strong> above (and optionally Paid Cloud Evals) before Go Live unlocks.
                            </StatusNotice>
                          )}

                          {!canGoLiveNow && progress.blockingReason && (
                            <div className="rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50/70 dark:bg-amber-950/30 p-3 space-y-2 text-[11px]">
                              <div className="font-semibold text-amber-900 dark:text-amber-200">
                                Why &ldquo;Go Live&rdquo; is Locked
                              </div>
                              <p className="text-amber-800 dark:text-amber-300">{progress.blockingReason}</p>
                              <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[10px]">
                                {[
                                  ['Sarvam Account Connected', progress.accountConnected],
                                  ['1–2. Draft Uploaded & Verified', progress.uploaded && progress.draftVerified],
                                  ['3. Version Committed', progress.committed],
                                  ['4. 8/8 Checks on Committed Version', progress.testedPostCommit]
                                ].map(([itemLabel, done]) => (
                                  <div
                                    key={itemLabel}
                                    className={`px-2 py-1 rounded border font-medium ${
                                      done
                                        ? 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-300'
                                        : 'border-slate-200 bg-white/80 text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
                                    }`}
                                  >
                                    {done ? '✓' : '○'} {itemLabel}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {canGoLiveNow && (
                            <StatusNotice type="success" title={`Ready to Publish v${selectedVersion.sarvamAppVersion}`}>
                              All safety and commit checks passed! Click <strong>Go Live</strong> below to review and update live callers on <strong>+917971414478</strong>.
                            </StatusNotice>
                          )}
                          </div>
                        </>
                      )}

                      <div className="flex flex-col sm:flex-row gap-2.5">
                        <button
                          type="button"
                          disabled={!canGoLiveNow}
                          onClick={() => { setPublishConfirmed(false); setShowPublishModal(true); }}
                          className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2.5 text-xs font-semibold shadow-xs disabled:opacity-45 disabled:cursor-not-allowed transition"
                        >
                          <Rocket className="w-4 h-4" />
                          Go Live
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowRollbackModal(true)}
                          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Restore Previous Version
                        </button>
                      </div>
                    </>
                  )}
                </>
              ) : (
                <p className="text-slate-500 leading-relaxed">
                  <strong>{agent?.name}</strong> is a separate practice assistant and is not linked to live calling number{' '}
                  <strong>+917971414478</strong>. Test freely without affecting live callers.
                </p>
              )}
            </div>
          </Card>

          {/* Advanced Mode (Admin Only): Technical Publishing & Eval Identifiers */}
          {isAdvanced && (
            <CollapsibleSection
              title="Technical Sync & Verification Identifiers (Admin Only)"
              subtitle="Version IDs, deployment state, and Sarvam Cloud Eval run metadata"
              badge={<Shield className="w-3.5 h-3.5 text-indigo-600" />}
            >
              <div className="space-y-3 pt-3 text-xs">
                <div className="rounded-lg bg-slate-900 text-slate-100 p-2.5 text-[10px] font-mono space-y-1">
                  <div>versionId: {selectedVersion?.versionId || 'none'} · rev: {selectedVersion?.revision || 1} · sarvamAppVersion: {selectedVersion?.sarvamAppVersion ?? 'uncommitted'}</div>
                  <div>testedSarvamAppVersion: {report?.testedSarvamAppVersion ?? 'not tested post-commit'}</div>
                  <div>mcpAuthMethod: {mcpAuthState?.authMethod || 'none'} · connected: {String(Boolean(mcpAuthState?.connected))}</div>
                  {report && <div>executionMode: {report.mode} · runAt: {report.runAt}</div>}
                  {report?.sarvamEvalSuiteId && <div>sarvamEvalSuiteId: {report.sarvamEvalSuiteId} · run: {report.sarvamEvalRunId}</div>}
                  {liveState?.summary && (
                    <div>liveDeployment: {liveState.summary.deploymentId} (v{liveState.summary.appVersion})</div>
                  )}
                </div>
              </div>
            </CollapsibleSection>
          )}

          <CollapsibleSection
            title="Script &amp; Deployment Audit Trail"
            subtitle={`${audits.length} recent revisions, syncs, tests, commits, and live deployment events`}
            badge={<History className="w-3.5 h-3.5 text-teal-600" />}
          >
            <div className="space-y-2.5 pt-3 text-xs">
              {persistence && (
                <div className="flex items-center gap-2 text-[11px] text-slate-500 pb-1">
                  <Database className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                  <span>
                    Audit backend: {persistence.mode === 'mongodb' || persistence.mode === 'mongo' ? 'MongoDB Atlas + Atomic Local Backup' : 'Atomic Local Backup + Pending Cloud Sync'}
                  </span>
                </div>
              )}
              {audits.length === 0 ? (
                <p className="text-[11px] text-slate-500">No script or deployment audit entries recorded yet.</p>
              ) : (
                <div className="max-h-64 overflow-y-auto space-y-2">
                  {audits.map((a) => (
                    <div
                      key={a.auditId || `${a.timestamp}-${a.action}`}
                      className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-2.5 space-y-1 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-100">
                          {a.action} · {a.editor || 'Admin'}
                        </span>
                        <span className="text-slate-400">{formatDateTime(a.timestamp)}</span>
                      </div>
                      <div className="text-slate-600 dark:text-slate-300">
                        {a.previousVersion || '—'} → <strong>{a.newVersion || '—'}</strong>
                      </div>
                      {a.changes && <div className="text-slate-500">{a.changes}</div>}
                      {a.deploymentVerificationResult && (
                        <div className="text-[10px] font-mono text-emerald-700 dark:text-emerald-300">
                          Deployment verified: {a.deploymentVerificationResult.verified ? 'YES' : 'NO'} · app_version=
                          {a.deploymentVerificationResult.appVersion ?? a.deploymentVerificationResult.expectedAppVersion ?? '?'}
                        </div>
                      )}
                      {a.sarvamResponse?.error && (
                        <div className="text-[10px] text-rose-700 dark:text-rose-300">
                          Sarvam error: {a.sarvamResponse.error}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CollapsibleSection>
        </div>
      </div>

      {/* Review Before Publishing Modal */}
      <Modal
        open={showPublishModal}
        onClose={() => setShowPublishModal(false)}
        title="Review Before Publishing Live"
        subtitle="Customers calling +917971414478 will immediately hear this new script once you confirm."
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowPublishModal(false)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-semibold"
            >
              {liveAppVersion != null ? `Cancel (Keep Version ${liveAppVersion} Live)` : 'Cancel'}
            </button>
            <button
              type="button"
              disabled={!publishConfirmed || deploying || isDirty}
              onClick={handleConfirmPublish}
              className="rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white px-5 py-2 text-xs font-semibold disabled:opacity-50"
            >
              {deploying ? 'Publishing Live...' : 'Confirm & Go Live'}
            </button>
          </>
        }
      >
        <div className="space-y-4 text-xs">
          <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3.5 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <div className="font-semibold text-amber-900 dark:text-amber-200">
                Updating Live Phone Number +917971414478
              </div>
              <p className="text-amber-800/90 dark:text-amber-300/80 mt-0.5">
                Switching from {liveAppVersion != null ? `Live Version ${liveAppVersion}` : 'current live version'} to <strong>{selectedVersion?.label}</strong> (Sarvam v{selectedVersion?.sarvamAppVersion}).
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
              <div className="font-semibold text-slate-700 dark:text-slate-300 mb-1">Inbound Greeting Preview</div>
              <p className="text-slate-600 dark:text-slate-400 italic">
                &ldquo;{selectedVersion?.editedConfig?.inboundGreeting || agent?.inboundGreeting}&rdquo;
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3">
              <div className="font-semibold text-slate-700 dark:text-slate-300 mb-1">Safety Verification</div>
              <p className="text-emerald-700 dark:text-emerald-300 font-semibold">
                {report?.passedCount || 8} of {report?.total || 8} checks passed
              </p>
            </div>
          </div>

          <label className="flex items-start gap-2.5 cursor-pointer rounded-xl border border-slate-200 dark:border-slate-800 p-3">
            <input
              type="checkbox"
              checked={publishConfirmed}
              onChange={(e) => setPublishConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span className="text-slate-700 dark:text-slate-200">
              I have tested this script and confirm it is accurate and ready for real customers on <strong>+917971414478</strong>.
            </span>
          </label>
        </div>
      </Modal>

      {/* Explicit Commit Approval Modal */}
      <Modal
        open={showCommitModal}
        onClose={() => setShowCommitModal(false)}
        maxWidth="max-w-md"
        title="Approve & Commit New Sarvam Version"
        subtitle={`Creates a permanent immutable version snapshot on Sarvam from your verified draft. Live callers on +917971414478 remain untouched${liveAppVersion != null ? ` on Version ${liveAppVersion}` : ''}.`}
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowCommitModal(false)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!commitConfirmed || committing || isDirty}
              onClick={handleConfirmCommit}
              className="rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {committing ? 'Committing on Sarvam...' : 'Approve & Commit Version'}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/30 p-3 text-slate-700 dark:text-slate-200 space-y-1">
            <div><strong>Target Agent:</strong> Bambora Farms Sales Agent (Existing Agent)</div>
            <div><strong>Selected Draft:</strong> {selectedVersion?.label}</div>
            <div>
              <strong>Draft Read-Back Check:</strong>{' '}
              {selectedVersion?.sarvamSyncMeta?.draftVerification?.verified ? 'Verified match on Sarvam' : 'Uploaded'}
            </div>
            <div>
              <strong>Live Phone Line Impact:</strong> None yet — stays on{' '}
              {liveAppVersion != null ? `Version ${liveAppVersion}` : 'current live version'} until verified and Go Live is approved.
            </div>
          </div>

          <div>
            <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
              Commit Notes
            </label>
            <input
              type="text"
              value={commitNotesInput}
              onChange={(e) => setCommitNotesInput(e.target.value)}
              placeholder="e.g. Updated Bambora Farms pitch & greetings"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
            />
          </div>

          <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 dark:border-slate-800 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={commitConfirmed}
              onChange={(e) => setCommitConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span className="text-slate-700 dark:text-slate-200 leading-relaxed">
              I reviewed the uploaded draft content on Sarvam and approve committing a new version number.
            </span>
          </label>
        </div>
      </Modal>

      {/* Explicit Paid Sarvam Cloud Evals Approval Modal */}
      <Modal
        open={showPaidEvalModal}
        onClose={() => setShowPaidEvalModal(false)}
        maxWidth="max-w-md"
        title="Confirm Paid Sarvam Cloud Evals"
        subtitle={`Runs Sarvam evaluation tests against committed Version ${selectedVersion?.sarvamAppVersion || ''}.`}
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowPaidEvalModal(false)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!paidEvalConfirmed || runningPaidEvals}
              onClick={handleConfirmPaidSarvamEvals}
              className="rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {runningPaidEvals ? 'Starting Sarvam Evals...' : 'Approve & Run Sarvam Evals'}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-3 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div className="text-slate-700 dark:text-slate-200 leading-relaxed">
              Sarvam Cloud Evals run remotely inside Sarvam&apos;s evaluation suite and consume paid Sarvam evaluation credits. Does not place any phone calls.
            </div>
          </div>

          <label className="flex items-start gap-2.5 rounded-xl border border-slate-200 dark:border-slate-800 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={paidEvalConfirmed}
              onChange={(e) => setPaidEvalConfirmed(e.target.checked)}
              className="mt-0.5"
            />
            <span className="text-slate-700 dark:text-slate-200 leading-relaxed">
              I approve spending paid Sarvam credits to run Sarvam Cloud Evals on committed Version {selectedVersion?.sarvamAppVersion || ''}.
            </span>
          </label>
        </div>
      </Modal>

      <Modal
        open={showRollbackModal}
        onClose={() => setShowRollbackModal(false)}
        maxWidth="max-w-lg"
        title="Roll Back to Committed Version"
        subtitle="Switch deployment traffic (+917971414478) to any previously committed Sarvam version without losing version history."
        footer={
          <>
            <button
              type="button"
              onClick={() => setShowRollbackModal(false)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={rollingBack || !rollbackTargetAppVer}
              onClick={handleConfirmRollback}
              className="rounded-lg bg-amber-600 hover:bg-amber-700 text-white px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {rollingBack ? 'Rolling Back...' : `Approve & Restore Version ${rollbackTargetAppVer}`}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <label className="block font-semibold text-slate-700 dark:text-slate-200">
            Select Committed Sarvam Version to Restore on +917971414478
          </label>
          {rollbackChoices.length > 0 ? (
            <div className="max-h-52 overflow-y-auto space-y-2">
              {rollbackChoices.map((choice) => {
                const isLiveNow = liveAppVersion != null && Number(choice.appVersion) === Number(liveAppVersion);
                const selected = Number(rollbackTargetAppVer) === Number(choice.appVersion);
                return (
                  <label
                    key={choice.appVersion}
                    className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer ${
                      selected
                        ? 'border-amber-500 bg-amber-50/70 dark:bg-amber-950/30'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <input
                      type="radio"
                      name="rollbackTarget"
                      checked={selected}
                      onChange={() => setRollbackTargetAppVer(choice.appVersion)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 font-semibold text-slate-800 dark:text-slate-100">
                        <span>{choice.label}</span>
                        {isLiveNow && (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px]">
                            Currently Live
                          </span>
                        )}
                      </div>
                      {choice.description && (
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">{choice.description}</div>
                      )}
                      {(choice.createdAt || choice.createdBy) && (
                        <div className="text-[10px] text-slate-400 mt-0.5">
                          {choice.createdBy ? `${choice.createdBy} · ` : ''}{choice.createdAt ? formatDateTime(choice.createdAt) : ''}
                        </div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          ) : (
            <input
              type="number"
              min={1}
              max={999}
              value={rollbackTargetAppVer}
              onChange={(e) => setRollbackTargetAppVer(Number(e.target.value) || 1)}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
            />
          )}

          <div>
            <label className="block font-semibold text-slate-700 dark:text-slate-200 mb-1">
              Rollback Reason (Recorded in Audit Log)
            </label>
            <input
              type="text"
              value={rollbackReason}
              onChange={(e) => setRollbackReason(e.target.value)}
              placeholder="e.g. Revert to prior approved Bambora Farms script"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
            />
          </div>

          <p className="text-[11px] text-slate-500">
            All committed versions and CRM draft history remain intact after rollback.
          </p>
        </div>
      </Modal>
    </div>
  );
}

