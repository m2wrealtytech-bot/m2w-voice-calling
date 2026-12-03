import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ExternalLink,
  Lock,
  PhoneCall,
  RefreshCw,
  Rocket,
  ShieldCheck,
  XCircle
} from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import { FriendlyErrorNotice, Modal } from '../UI.jsx';

const PIPELINE_STEPS = [
  { id: 'save', label: 'Save Assistant Draft' },
  { id: 'sync', label: 'Prepare Changes & Verify Voice Settings' },
  { id: 'commit', label: 'Run 8-Point Quality & Safety Checks' },
  { id: 'approve', label: 'Administrator Approval to Publish' },
  { id: 'deploy', label: 'Switch Deployment & Verify CRM Runtime Configuration' }
];

const CRM_MANAGED_SCRIPT_FIELDS = [
  'inboundGreeting', 'outboundGreeting', 'systemPrompt', 'conversationRules', 'objectives', 'salesPitch',
  'discoveryQuestions', 'faqs', 'objectionHandling', 'handoffConditions', 'siteVisitInstructions',
  'followUpInstructions', 'forwardingInstructions', 'closing', 'knowledgeNotes'
];

function stableJson(value) {
  if (Array.isArray(value)) return JSON.stringify(value.map((item) => JSON.parse(stableJson(item))));
  if (value && typeof value === 'object') {
    return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((key) => [key, JSON.parse(stableJson(value[key]))])));
  }
  return JSON.stringify(value ?? null);
}

function isCrmScriptOnlyChange(previousConfig = {}, nextConfig = {}) {
  const previous = previousConfig && typeof previousConfig === 'object' ? previousConfig : {};
  const next = nextConfig && typeof nextConfig === 'object' ? nextConfig : {};
  const hasScriptChange = CRM_MANAGED_SCRIPT_FIELDS.some((field) => stableJson(previous[field]) !== stableJson(next[field]));
  if (!hasScriptChange) return false;
  const withoutScriptFields = (config) => Object.fromEntries(
    Object.keys(config).filter((key) => !CRM_MANAGED_SCRIPT_FIELDS.includes(key)).map((key) => [key, config[key]])
  );
  return stableJson(withoutScriptFields(previous)) === stableJson(withoutScriptFields(next));
}

function deriveInitialPipelineState(versionDoc, isDirty) {
  if (!versionDoc || isDirty || versionDoc.lifecycleStatus === 'live') {
    return {
      steps: { save: 'idle', sync: 'idle', commit: 'idle', approve: 'idle', deploy: 'idle' },
      awaitingApproval: false,
      report: null
    };
  }
  const st = versionDoc.lifecycleStatus;
  const draftVerified = Boolean(versionDoc.sarvamSyncMeta?.draftVerification?.verified);
  const hasCommittedVer = Number(versionDoc.sarvamAppVersion) >= 1;
  const testPassed = Boolean(versionDoc.testReport?.passed);

  if (st === 'tested' && hasCommittedVer && testPassed) {
    return {
      steps: { save: 'done', sync: 'done', commit: 'done', approve: 'waiting', deploy: 'idle' },
      awaitingApproval: true,
      report: versionDoc.testReport || null
    };
  }
  if (st === 'committed' && hasCommittedVer) {
    return {
      steps: { save: 'done', sync: 'done', commit: 'idle', approve: 'idle', deploy: 'idle' },
      awaitingApproval: false,
      report: versionDoc.testReport || null
    };
  }
  if (st === 'synced_draft' && draftVerified) {
    return {
      steps: { save: 'done', sync: 'done', commit: 'idle', approve: 'idle', deploy: 'idle' },
      awaitingApproval: false,
      report: versionDoc.testReport?.total ? versionDoc.testReport : null
    };
  }
  if (st === 'local_draft') {
    return {
      steps: { save: 'done', sync: 'idle', commit: 'idle', approve: 'idle', deploy: 'idle' },
      awaitingApproval: false,
      report: versionDoc.testReport?.total ? versionDoc.testReport : null
    };
  }
  return {
    steps: { save: 'idle', sync: 'idle', commit: 'idle', approve: 'idle', deploy: 'idle' },
    awaitingApproval: false,
    report: null
  };
}

export default function PublishChangesModal({
  open,
  onClose,
  agent,
  versionDoc = null,
  liveVersion = null,
  isDirty = false,
  user,
  persistence,
  callingNumber = '+917971414478',
  onSaveCompleteDraft,
  onVersionsReload
}) {
  const isAdmin = user?.role === 'admin';
  const [stepStates, setStepStates] = useState({
    save: 'idle',
    sync: 'idle',
    commit: 'idle',
    approve: 'idle',
    deploy: 'idle'
  });
  const [running, setRunning] = useState(false);
  const [awaitingDeployApproval, setAwaitingDeployApproval] = useState(false);
  const [preparedVersion, setPreparedVersion] = useState(null);
  const [qualityReport, setQualityReport] = useState(null);
  const [showCheckDetails, setShowCheckDetails] = useState(false);
  const [publishedResult, setPublishedResult] = useState(null);
  const [error, setError] = useState(null);
  const [requiresSarvamAuth, setRequiresSarvamAuth] = useState(false);
  const [connectingSarvam, setConnectingSarvam] = useState(false);
  const [useLoopbackRelay, setUseLoopbackRelay] = useState(() =>
    typeof window !== 'undefined' && window.location.hostname === 'm2w-voice-calling.vercel.app'
  );
  const [releaseNotes, setReleaseNotes] = useState('');
  const [publishMode, setPublishMode] = useState('agent');

  useEffect(() => {
    if (!open) return;
    setError(null);
    setPublishedResult(null);
    setPublishMode('agent');
    const init = deriveInitialPipelineState(versionDoc, isDirty);
    setStepStates(init.steps);
    setAwaitingDeployApproval(init.awaitingApproval);
    setPreparedVersion(!isDirty && versionDoc && versionDoc.lifecycleStatus !== 'live' ? versionDoc : null);
    setQualityReport(init.report);

    if (isAdmin) {
      apiFetch('/api/integrations/sarvam-oauth/status')
        .then((st) => {
          const isConnected = st?.connected ?? st?.mcpAuth?.connected;
          if (st && isConnected === false) {
            setRequiresSarvamAuth(true);
          } else {
            setRequiresSarvamAuth(false);
          }
        })
        .catch(() => {});
    }
  }, [open]);

  if (!open || !agent) return null;

  const isBackupStorage =
    persistence &&
    persistence.mode &&
    persistence.mode !== 'mongodb' &&
    persistence.mode !== 'mongo';

  const hasStoppedStep = Object.values(stepStates).some((st) => st === 'error');

  const updateStep = (id, status) => {
    setStepStates((prev) => ({ ...prev, [id]: status }));
  };

  const handleConnectSarvamSso = async () => {
    setConnectingSarvam(true);
    setError(null);
    const popup = window.open('about:blank', 'sarvam_mcp_oauth', 'width=620,height=720');
    try {
      const res = await apiFetch('/api/integrations/sarvam-oauth/start', {
        method: 'POST',
        body: JSON.stringify({
          redirectOrigin: window.location.origin,
          returnPath: '/agents',
          loopbackRelay: useLoopbackRelay
        })
      });
      if (!res?.authorizationUrl) {
        if (popup && !popup.closed) popup.close();
        throw new Error(res?.error || 'Could not start Sarvam sign-in.');
      }
      if (popup && !popup.closed) {
        popup.location.href = res.authorizationUrl;
      } else {
        window.location.href = res.authorizationUrl;
        return;
      }

      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = await apiFetch('/api/integrations/sarvam-oauth/status').catch(() => null);
        if (st?.connected || st?.mcpAuth?.connected) {
          setRequiresSarvamAuth(false);
          if (popup && !popup.closed) popup.close();
          await onVersionsReload?.();
          break;
        }
        if (popup && popup.closed) break;
      }
    } catch (err) {
      if (popup && !popup.closed) popup.close();
      setError(humanizeError(err));
    } finally {
      setConnectingSarvam(false);
    }
  };

  // Phase 1: Save -> Sync -> Verify -> Commit -> Test -> Pause for Explicit Admin Approval
  // Resumes safely from already-verified steps without duplicating Sarvam commits or versions.
  const startPublishPreparation = async () => {
    if (isBackupStorage) {
      setError({
        title: 'Publishing Paused While Backup Storage Is Active',
        message: 'Live publishing is blocked until primary database storage is verified, so version history is never lost.'
      });
      return;
    }

    setRunning(true);
    setError(null);
    setRequiresSarvamAuth(false);
    setPublishedResult(null);
    setAwaitingDeployApproval(false);

    let currentDoc = !isDirty && (preparedVersion || versionDoc) && (preparedVersion || versionDoc).lifecycleStatus !== 'live'
      ? (preparedVersion || versionDoc)
      : null;

    try {
      // 1. Save complete draft (or reuse already-saved unchanged draft)
      if (!currentDoc || isDirty) {
        updateStep('save', 'running');
        const savedDoc = await onSaveCompleteDraft?.();
        if (!savedDoc?.versionId) {
          throw new Error('Could not save draft before publishing.');
        }
        currentDoc = savedDoc;
        setPreparedVersion(currentDoc);
      }
      updateStep('save', 'done');

      const targetVersionId = currentDoc.versionId;

      if (!isAdmin) {
        setPreparedVersion(currentDoc);
        setRunning(false);
        return;
      }

      const isScriptOnlyPublish = Boolean(
        liveVersion?.versionId &&
        liveVersion.lastPublishResult?.crmRuntimeConfigured === true &&
        liveVersion.versionId !== currentDoc.versionId &&
        isCrmScriptOnlyChange(liveVersion.editedConfig || {}, currentDoc.editedConfig || {})
      );
      if (isScriptOnlyPublish) {
        setPublishMode('crm-script');
        setQualityReport(null);
        setStepStates((prev) => ({ ...prev, sync: 'idle', commit: 'idle', approve: 'idle', deploy: 'idle' }));
        updateStep('sync', 'running');
        const prepared = await apiFetch(
          `/api/agents/${agent.agentId}/versions/${targetVersionId}/prepare-crm-publish`,
          {
            method: 'POST',
            body: JSON.stringify({ expectedRevision: Number(currentDoc.revision || 1) })
          }
        );
        if (!prepared?.ok || !prepared.readyToPublish) {
          throw Object.assign(new Error(prepared?.error || 'CRM script publication checks did not pass.'), {
            payload: prepared
          });
        }
        updateStep('sync', 'done');
        updateStep('commit', 'done');
        updateStep('approve', 'waiting');
        setPreparedVersion(currentDoc);
        setAwaitingDeployApproval(true);
        return;
      }
      setPublishMode('agent');

      // 2. Sync to Sarvam agent & verify remote draft content (skip if already synced & verified)
      const alreadySyncedAndVerified =
        !isDirty &&
        ['synced_draft', 'committed', 'tested'].includes(currentDoc.lifecycleStatus) &&
        Boolean(currentDoc.sarvamSyncMeta?.draftVerification?.verified);

      if (!alreadySyncedAndVerified) {
        updateStep('sync', 'running');
        const syncRes = await apiFetch(`/api/agents/${agent.agentId}/versions/${targetVersionId}/sync-sarvam`, {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: Number(currentDoc.revision || 1),
            forceRemoteOverwrite: true,
            hasUnsavedChanges: false
          })
        });
        if (!syncRes?.ok || !syncRes?.synced) {
          throw Object.assign(new Error(syncRes?.error || 'Could not sync assistant changes to Sarvam.'), {
            payload: syncRes
          });
        }

        currentDoc = syncRes.version || currentDoc;
        if (!syncRes.draftVerification?.verified) {
          const verifyRes = await apiFetch(`/api/agents/${agent.agentId}/versions/${targetVersionId}/verify-sarvam-draft`);
          if (!verifyRes?.ok) {
            throw Object.assign(new Error(verifyRes?.error || 'Remote draft verification did not match.'), {
              payload: verifyRes
            });
          }
          if (verifyRes.version) {
            currentDoc = verifyRes.version;
          }
        }
        setPreparedVersion(currentDoc);
      }
      updateStep('sync', 'done');

      // 3. Commit new version on Sarvam (if not already committed) & run 8-point safety checks
      updateStep('commit', 'running');
      const alreadyCommitted =
        ['committed', 'tested'].includes(currentDoc.lifecycleStatus) &&
        Number(currentDoc.sarvamAppVersion) >= 1;

      if (!alreadyCommitted) {
        const commitRes = await apiFetch(`/api/agents/${agent.agentId}/versions/${targetVersionId}/commit`, {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: Number(currentDoc.revision || 1),
            confirmCommit: true,
            commitNotes: releaseNotes.trim() || 'Published from M2W Realty AI Assistant page',
            hasUnsavedChanges: false
          })
        });
        if (!commitRes?.ok || !commitRes?.committed) {
          throw Object.assign(new Error(commitRes?.error || 'Could not commit version on Sarvam.'), {
            payload: commitRes
          });
        }
        if (commitRes.version) {
          currentDoc = commitRes.version;
          setPreparedVersion(currentDoc);
        }
      }

      const testRes = await apiFetch(`/api/agents/${agent.agentId}/versions/${targetVersionId}/test`, {
        method: 'POST',
        body: JSON.stringify({ includeSarvamEvals: false })
      });
      const report = testRes?.testReport || testRes?.version?.testReport || null;
      if (report) {
        setQualityReport(report);
      }
      if (!report?.passed) {
        setShowCheckDetails(true);
        throw new Error(
          `Quality & safety checks reported ${report?.passedCount ?? 0}/${report?.total ?? 8} passing. Review the check details below.`
        );
      }
      updateStep('commit', 'done');

      // 4. Pause for explicit Administrator approval before switching live deployment
      const finalPrepared = testRes.version || currentDoc;
      setPreparedVersion(finalPrepared);
      updateStep('approve', 'waiting');
      setAwaitingDeployApproval(true);
      await onVersionsReload?.();
    } catch (err) {
      const requiresSso = Boolean(err?.payload?.requiresSarvamSso || err?.payload?.expired);
      if (requiresSso) {
        setRequiresSarvamAuth(true);
      }
      setStepStates((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((k) => {
          if (next[k] === 'running') next[k] = 'error';
        });
        return next;
      });
      setError(humanizeError(err));
    } finally {
      setRunning(false);
    }
  };

  // Phase 2: Explicit Admin Confirmation -> Switch Live Deployment & Verify on Sarvam
  const confirmAndSwitchLiveDeployment = async () => {
    if (!preparedVersion?.versionId) return;
    setRunning(true);
    setError(null);
    updateStep('approve', 'done');
    updateStep('deploy', 'running');

    try {
      if (publishMode === 'crm-script') {
        const publishRes = await apiFetch(
          `/api/agents/${agent.agentId}/versions/${preparedVersion.versionId}/publish-crm-script`,
          {
            method: 'POST',
            body: JSON.stringify({
              confirmPublish: true,
              expectedRevision: Number(preparedVersion.revision || 1),
              commitNotes: releaseNotes.trim() || 'Published CRM-managed Bambora Farms calling script'
            })
          }
        );
        if (!publishRes?.ok || !publishRes?.published || !publishRes?.runtimeReadbackVerified) {
          throw Object.assign(new Error(publishRes?.error || 'CRM revision readback could not be verified.'), {
            payload: publishRes
          });
        }
        updateStep('deploy', 'done');
        setAwaitingDeployApproval(false);
        setPublishedResult(publishRes);
        await onVersionsReload?.();
        return;
      }

      const deployRes = await apiFetch(
        `/api/agents/${agent.agentId}/versions/${preparedVersion.versionId}/deploy`,
        {
          method: 'POST',
          body: JSON.stringify({
            confirmDeploy: true,
            commitNotes: releaseNotes.trim() || 'Approved and published to live calling number',
            hasUnsavedChanges: false
          })
        }
      );

      if (!deployRes?.ok || !deployRes?.deployed) {
        throw Object.assign(new Error(deployRes?.error || 'Live deployment switch could not be verified.'), {
          payload: deployRes
        });
      }

      updateStep('deploy', 'done');
      setAwaitingDeployApproval(false);
      setPublishedResult(deployRes);
      await onVersionsReload?.();
    } catch (err) {
      updateStep('deploy', 'error');
      setError(humanizeError(err));
    } finally {
      setRunning(false);
    }
  };

  const renderStepIcon = (status) => {
    if (status === 'done') return <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />;
    if (status === 'running') return <RefreshCw className="w-4 h-4 text-teal-600 dark:text-teal-400 animate-spin shrink-0" />;
    if (status === 'waiting') return <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />;
    if (status === 'error') return <XCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />;
    return <Circle className="w-4 h-4 text-slate-300 dark:text-slate-600 shrink-0" />;
  };

  return (
    <Modal
      open={open}
      title="Publish Changes to Live Assistant"
      subtitle={publishMode === 'crm-script'
        ? 'Publish the approved CRM calling script after verifying the current Sarvam on_start runtime.'
        : `Safely save, verify, and publish Riya’s updated script and voice settings to ${callingNumber}.`}
      onClose={running ? undefined : onClose}
      maxWidth="max-w-xl"
    >
      <div className="space-y-4 text-xs">
        {error && <FriendlyErrorNotice error={error} onDismiss={() => setError(null)} />}

        {isBackupStorage && (
          <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 p-3.5 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-amber-950 dark:text-amber-200">
                Customer data is temporarily using backup storage.
              </p>
              <p className="text-[11px] text-amber-800 dark:text-amber-300 mt-0.5">
                Live publishing is paused until primary database storage is verified.
              </p>
            </div>
          </div>
        )}

        {requiresSarvamAuth && isAdmin && (
          <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 p-4 space-y-2.5">
            <p className="font-bold text-amber-950 dark:text-amber-100">
              Sarvam Account Connection Required to Publish
            </p>
            <p className="text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
              Your draft is safely saved in the CRM, but publishing to the live voice agent requires an active Sarvam account session. Connect once below and then click Publish Changes again.
            </p>
            <button
              type="button"
              disabled={connectingSarvam}
              onClick={handleConnectSarvamSso}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white px-3.5 py-2 font-semibold shadow-sm"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              {connectingSarvam ? 'Opening Sarvam Sign-In...' : 'Connect Sarvam Account'}
            </button>
            <label className="flex items-center gap-2 text-[11px] text-amber-900 dark:text-amber-200">
              <input
                type="checkbox"
                checked={useLoopbackRelay}
                onChange={(event) => setUseLoopbackRelay(event.target.checked)}
                className="rounded border-amber-400 text-amber-600 focus:ring-amber-500"
              />
              Use this computer’s callback relay for hosted sign-in
            </label>
            {useLoopbackRelay && (
              <p className="text-[11px] text-amber-800 dark:text-amber-300">
                Run <code className="rounded bg-amber-100 dark:bg-amber-900/50 px-1">npm run sarvam:oauth-relay</code> from the project folder first, and keep it running until sign-in returns here.
              </p>
            )}
          </div>
        )}

        {!isAdmin && (
          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/70 dark:bg-indigo-950/30 p-3.5 flex items-start gap-2.5">
            <Lock className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-indigo-950 dark:text-indigo-200">
                Super Admin Approval Required for Live Phone Line
              </p>
              <p className="text-[11px] text-indigo-800 dark:text-indigo-300 mt-0.5">
                As a Manager, you can save your complete draft below. A Super Admin will approve switching live calls on {callingNumber}.
              </p>
            </div>
          </div>
        )}

        {/* Optional Note */}
        {!awaitingDeployApproval && !publishedResult && (
          <div>
            <label className="block font-semibold text-slate-700 dark:text-slate-300 mb-1">
              What changed? (Optional note for team history)
            </label>
            <input
              value={releaseNotes}
              onChange={(e) => setReleaseNotes(e.target.value)}
              placeholder="e.g. Updated outgoing greeting and weekend site visit details"
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-xs focus:border-teal-500 focus:outline-none"
            />
          </div>
        )}

        {/* Step Progress List */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/50 divide-y divide-slate-200/80 dark:divide-slate-800">
          {(publishMode === 'crm-script'
            ? [
                { id: 'save', label: 'Save CRM Script Draft' },
                { id: 'sync', label: 'Verify Existing Sarvam CRM Runtime' },
                { id: 'commit', label: 'Review CRM Revision & Project Context' },
                { id: 'approve', label: 'Administrator Approval to Publish' },
                { id: 'deploy', label: 'Publish CRM Revision & Verify Readback' }
              ]
            : PIPELINE_STEPS).map((step) => {
            const st = stepStates[step.id] || 'idle';
            return (
              <div key={step.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  {renderStepIcon(st)}
                  <span
                    className={`font-medium ${
                      st === 'done'
                        ? 'text-emerald-900 dark:text-emerald-300 font-semibold'
                        : st === 'running'
                          ? 'text-teal-800 dark:text-teal-300 font-semibold'
                          : st === 'waiting'
                            ? 'text-amber-900 dark:text-amber-200 font-semibold'
                            : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {step.label}
                  </span>
                </div>
                <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  {st === 'done'
                    ? 'Verified'
                    : st === 'running'
                      ? 'In Progress'
                      : st === 'waiting'
                        ? 'Awaiting Approval'
                        : st === 'error'
                          ? 'Stopped'
                          : ''}
                </span>
              </div>
            );
          })}
        </div>

        {/* 8-Point Quality & Safety Check Results */}
        {publishMode !== 'crm-script' && qualityReport && Array.isArray(qualityReport.results) && qualityReport.results.length > 0 && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {qualityReport.passed ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                )}
                <span className="font-bold text-slate-900 dark:text-slate-100">
                  8-Point Quality &amp; Safety Checks: {qualityReport.passedCount}/{qualityReport.total} Passed
                </span>
              </div>
              <button
                type="button"
                onClick={() => setShowCheckDetails((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-teal-700 dark:text-teal-300 hover:underline"
              >
                {showCheckDetails ? (
                  <>
                    <ChevronUp className="w-3.5 h-3.5" />
                    Hide Check Details
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-3.5 h-3.5" />
                    View 8 Checks
                  </>
                )}
              </button>
            </div>

            {showCheckDetails && (
              <div className="max-h-48 overflow-y-auto space-y-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
                {qualityReport.results.map((item, idx) => (
                  <div
                    key={item.id || idx}
                    className="rounded-lg border border-slate-100 dark:border-slate-800/80 bg-slate-50/70 dark:bg-slate-900/50 px-2.5 py-1.5 flex items-start justify-between gap-2 text-[11px]"
                  >
                    <div className="space-y-0.5 min-w-0">
                      <p className="font-semibold text-slate-800 dark:text-slate-200">
                        {idx + 1}. {item.title || item.id}
                      </p>
                      <p className="text-slate-500 dark:text-slate-400 truncate">
                        {item.reason}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        item.passed
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                      }`}
                    >
                      {item.passed ? 'Pass' : 'Needs Review'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Explicit Administrator Approval Gate before publishing a CRM revision or switching deployments */}
        {awaitingDeployApproval && isAdmin && (
          <div className="rounded-xl border-2 border-teal-500 bg-teal-50/80 dark:bg-teal-950/40 p-4 space-y-3">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-sm text-teal-950 dark:text-teal-100">
                  {publishMode === 'crm-script'
                    ? 'CRM Script Ready — Administrator Approval Required'
                    : 'Ready to Go Live — Administrator Approval Required'}
                </p>
                <p className="text-[11px] text-teal-800 dark:text-teal-200 mt-0.5 leading-relaxed">
                  {publishMode === 'crm-script'
                    ? 'The saved CRM revision and current on_start setup passed review. Confirm to publish this revision for subsequent calls. The Sarvam agent version, voice, and phone deployment stay unchanged.'
                    : `Your updated script and voice settings have been synced, committed, and verified (${qualityReport?.passedCount ?? 8}/${qualityReport?.total ?? 8} checks passed). Confirm below to switch live incoming and outgoing calls on ${callingNumber} to this new version.`}
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={running}
                onClick={() => setAwaitingDeployApproval(false)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 font-semibold text-slate-700 dark:text-slate-300"
              >
                {publishMode === 'crm-script' ? 'Keep as CRM Draft Only' : 'Keep as Verified Draft Only'}
              </button>
              <button
                type="button"
                disabled={running}
                onClick={confirmAndSwitchLiveDeployment}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white px-4 py-2 font-semibold shadow-sm"
              >
                {running ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <PhoneCall className="w-3.5 h-3.5" />}
                {publishMode === 'crm-script' ? 'Approve & Publish CRM Script' : 'Approve & Switch Live Calls Now'}
              </button>
            </div>
          </div>
        )}

        {/* Deployment result. Runtime behavior remains pending until the first interaction returns its effective CRM revision. */}
        {publishedResult && (
          <div className={`rounded-xl border p-4 flex items-start gap-3 ${publishedResult.crmRuntimeBehaviorVerified
            ? 'border-emerald-300 dark:border-emerald-800 bg-emerald-50/90 dark:bg-emerald-950/40'
            : 'border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40'}`}>
            {publishedResult.crmRuntimeBehaviorVerified
              ? <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              : <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />}
            <div className="space-y-1">
              <p className={`font-bold text-sm ${publishedResult.crmRuntimeBehaviorVerified
                ? 'text-emerald-950 dark:text-emerald-100'
                : 'text-amber-950 dark:text-amber-100'}`}>
                {publishedResult.crmRuntimeBehaviorVerified
                  ? `CRM Script Runtime Verified on ${callingNumber}`
                  : publishedResult.published && !publishedResult.deployed
                    ? 'CRM Script Published — Call Readback Pending'
                    : 'Deployment Updated — Effective CRM Revision Readback Pending'}
              </p>
              <p className={`text-[11px] ${publishedResult.crmRuntimeBehaviorVerified
                ? 'text-emerald-800 dark:text-emerald-300'
                : 'text-amber-800 dark:text-amber-300'}`}>
                {publishedResult.crmRuntimeBehaviorVerified
                  ? 'Sarvam returned the current published CRM revision through the verified on_start runtime.'
                  : publishedResult.published && !publishedResult.deployed
                    ? `CRM version ${publishedResult.version?.versionNumber ?? ''}, revision ${publishedResult.scriptRevision ?? ''} was read back through the current on_start endpoint. The next Sarvam interaction must confirm its effective revision. No agent deployment or phone call was made.`
                    : publishedResult.crmRuntimeConfigured
                      ? 'The deployment, CRM lookup endpoint, and on_start variable mapping are configured. The effective script revision will be confirmed from Sarvam interaction variables after a call; this publish step did not place a phone call.'
                    : 'The Sarvam deployment changed, but CRM runtime configuration is not verified. Outbound calls remain blocked until the CRM lookup and on_start mapping are verified.'}
              </p>
            </div>
          </div>
        )}

        {/* Footer Buttons */}
        {!awaitingDeployApproval && (
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={running}
              onClick={onClose}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-2 font-semibold text-slate-600 dark:text-slate-300"
            >
              {publishedResult ? 'Done' : 'Cancel'}
            </button>
            {!publishedResult && (
              <button
                type="button"
                disabled={running || isBackupStorage}
                onClick={startPublishPreparation}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white px-4 py-2 font-semibold shadow-sm disabled:opacity-50"
              >
                {running ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Rocket className="w-4 h-4" />}
                {isAdmin
                  ? hasStoppedStep
                    ? 'Retry Failed Step'
                    : 'Verify & Prepare Live Publish'
                  : 'Save Draft for Admin Approval'}
              </button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
