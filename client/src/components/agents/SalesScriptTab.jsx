import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  CloudUpload,
  Database,
  Download,
  FileText,
  FileUp,
  Lock,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { canonicalJson, sanitizeRejectedLocationClaims, verifySavedDraftReadback } from '../../lib/agentDraftSelection.js';
import {
  SIMPLE_VERSION_STATUS,
  computeDetailedScriptStatus,
  humanizeError
} from '../../lib/friendlyErrors.js';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  FriendlyErrorNotice,
  Modal,
  StatusNotice
} from '../UI.jsx';

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.readAsDataURL(file);
  });
}

function buildDraftEditedConfig(agent = {}, selectedVersion = null, fields = {}) {
  const cleanedFaqs = (fields.faqs || [])
    .map((faq) => ({
      question: String(faq.question || '').trim(),
      answer: String(faq.answer || '').trim(),
      verificationStatus: ['verified', 'unverified', 'disputed'].includes(faq.verificationStatus)
        ? faq.verificationStatus
        : 'unverified'
    }))
    .filter((faq) => faq.question);

  const editedConfig = {
    ...(selectedVersion?.editedConfig || {}),
    name: agent.name,
    role: agent.role,
    primaryLanguage: agent.primaryLanguage,
    ttsModel: agent.ttsModel,
    voice: agent.voice,
    sarvamVoiceInternalId: agent.sarvamVoiceInternalId || '',
    voicePace: agent.voicePace,
    voicePitch: agent.voicePitch ?? 0,
    voiceLoudness: agent.voiceLoudness ?? 1.0,
    interruptionEnabled: agent.interruptionEnabled !== false,
    interruptionSensitivity: agent.interruptionSensitivity || 'medium',
    silenceDetectionMs: agent.silenceDetectionMs ?? 850,
    minSpeechDurationMs: agent.minSpeechDurationMs ?? 180,
    silenceNudgeMessages: Array.isArray(agent.silenceNudgeMessages) ? agent.silenceNudgeMessages : [],
    inboundGreeting: String(fields.inboundGreeting ?? ''),
    outboundGreeting: String(fields.outboundGreeting ?? ''),
    promptMode: fields.promptMode || 'structured',
    conversationRules: (fields.conversationRules || []).map((item) => String(item || '').trim()).filter(Boolean),
    knowledgeNotes: String(fields.knowledgeNotes ?? ''),
    pronunciationInstructions: String(fields.pronunciationInstructions ?? ''),
    salesPitch: String(fields.salesPitch ?? ''),
    discoveryQuestions: (fields.discoveryQuestions || []).map((item) => String(item || '').trim()).filter(Boolean),
    faqs: cleanedFaqs,
    objectionHandling: (fields.objectionHandling || []).map((item) => String(item || '').trim()).filter(Boolean),
    handoffConditions: (fields.handoffConditions || []).map((item) => String(item || '').trim()).filter(Boolean),
    closing: String(fields.closing ?? ''),
    sarvamVariables: fields.sarvamVariables ?? [],
    sarvamTools: fields.sarvamTools ?? [],
    sarvamKnowledgeBases: fields.sarvamKnowledgeBases ?? [],
    sarvamVoicemailConfig: fields.sarvamVoicemailConfig ?? null,
    sarvamSilenceNudges: fields.sarvamSilenceNudges ?? [],
    sarvamPromptSha: fields.sarvamPromptSha ?? '',
    sarvamSourceVersion: fields.sarvamSourceVersion ?? null,
    sarvamOutboundGreetingMode: fields.sarvamOutboundGreetingMode || 'prompt_embedded',
    systemPrompt: String(fields.systemPrompt ?? '')
  };
  return editedConfig;
}

function StringListEditor({ title, helper, example, items = [], onChange, placeholder, addLabel = 'Add Item' }) {
  const safeItems = Array.isArray(items) ? items : [];
  return (
    <Card>
      <CardHeader
        title={title}
        subtitle={helper}
        action={
          <button
            type="button"
            onClick={() => onChange([...safeItems, ''])}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40"
          >
            <Plus className="w-3.5 h-3.5" />
            {addLabel}
          </button>
        }
      />
      <div className="p-5 space-y-2.5">
        {example && (
          <p className="text-[11px] text-slate-400 dark:text-slate-500">
            Example: <span className="italic">{example}</span>
          </p>
        )}
        {safeItems.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-200 dark:border-slate-800 px-4 py-4 text-xs text-slate-500 text-center">
            No points added yet. Click &ldquo;{addLabel}&rdquo; or import a sales script above.
          </div>
        ) : (
          safeItems.map((val, idx) => (
            <div key={idx} className="flex items-start gap-2">
              <textarea
                rows={2}
                value={val}
                placeholder={placeholder}
                onChange={(e) => {
                  const next = [...safeItems];
                  next[idx] = e.target.value;
                  onChange(next);
                }}
                className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => onChange(safeItems.filter((_, i) => i !== idx))}
                className="p-2 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                aria-label="Remove item"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))
        )}
      </div>
    </Card>
  );
}

export default function SalesScriptTab({
  agent,
  versions = [],
  selectedVersionId,
  onSelectVersionId,
  liveState = null,
  statusSummary = null,
  persistence = null,
  user = null,
  uiMode = 'simple',
  onVersionsReload,
  onDirtyChange,
  onDraftConfigChange,
  onSaveDraft,
  onGoToTestTab
}) {
  const isAdmin = user?.role === 'admin';
  const isAdvanced = uiMode === 'advanced';
  const fileInputRef = useRef(null);
  const selectedVersion = versions.find((v) => v.versionId === selectedVersionId) || versions[0] || null;
  const latestDraftVersion = versions.find((v) =>
    ['local_draft', 'synced_draft', 'committed', 'tested'].includes(v.lifecycleStatus)
  ) || null;

  const [pastedText, setPastedText] = useState('');
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [syncingSarvam, setSyncingSarvam] = useState(false);
  const [loadingSarvamPreview, setLoadingSarvamPreview] = useState(false);
  const [importingFromSarvam, setImportingFromSarvam] = useState(false);
  const [sarvamImportTarget, setSarvamImportTarget] = useState('draft');
  const [sarvamImportPreview, setSarvamImportPreview] = useState(null);
  const [importFeedback, setImportFeedback] = useState(null);
  const [saveFeedback, setSaveFeedback] = useState('');
  const [syncFeedback, setSyncFeedback] = useState('');
  const [remoteConflictPrompt, setRemoteConflictPrompt] = useState(null);
  const [localDirty, setLocalDirty] = useState(false);
  const [error, setError] = useState(null);

  const [draftLabel, setDraftLabel] = useState('');
  const [commitNotes, setCommitNotes] = useState('');
  const [fields, setFields] = useState({
    inboundGreeting: '',
    outboundGreeting: '',
    systemPrompt: '',
    conversationRules: [],
    knowledgeNotes: '',
    pronunciationInstructions: '',
    salesPitch: '',
    discoveryQuestions: [],
    faqs: [],
    objectionHandling: [],
    handoffConditions: [],
    closing: '',
    promptMode: 'structured',
    sarvamVariables: [],
    sarvamTools: [],
    sarvamKnowledgeBases: [],
    sarvamVoicemailConfig: null,
    sarvamSilenceNudges: [],
    sarvamPromptSha: '',
    sarvamSourceVersion: null,
    sarvamOutboundGreetingMode: 'prompt_embedded'
  });
  const fieldsRef = useRef(fields);

  useEffect(() => {
    const rawConfig = selectedVersion?.editedConfig || agent || {};
    const sanitizeList = (items) => items.map((item) =>
      typeof item === 'string' ? sanitizeRejectedLocationClaims(item) : item
    );
    const cfg = { ...rawConfig };
    for (const key of ['systemPrompt', 'salesPitch', 'knowledgeNotes', 'pronunciationInstructions', 'closing']) {
      if (typeof rawConfig[key] === 'string') cfg[key] = sanitizeRejectedLocationClaims(rawConfig[key]);
    }
    for (const key of ['conversationRules', 'objectionHandling', 'discoveryQuestions', 'handoffConditions']) {
      if (Array.isArray(rawConfig[key])) cfg[key] = sanitizeList(rawConfig[key]);
    }
    if (Array.isArray(rawConfig.faqs)) {
      cfg.faqs = rawConfig.faqs.map((faq) => ({
        ...faq,
        question: sanitizeRejectedLocationClaims(faq?.question || ''),
        answer: sanitizeRejectedLocationClaims(faq?.answer || '')
      }));
    }
    const needsSafeCorrection = canonicalJson(cfg) !== canonicalJson(rawConfig);
    const isLive = selectedVersion?.lifecycleStatus === 'live';
    const nextVersionNumber = versions.reduce((max, v) => Math.max(max, Number(v.sarvamAppVersion || 0), Number(v.versionNumber || 0)), 2) + 1;

    setDraftLabel(
      isLive
        ? `v${nextVersionNumber}-draft`
        : selectedVersion?.label || `v${nextVersionNumber}-draft`
    );
    setCommitNotes(selectedVersion?.commitNotes || '');
    const nextFields = {
      inboundGreeting: cfg.inboundGreeting ?? agent?.inboundGreeting ?? '',
      outboundGreeting: cfg.outboundGreeting ?? agent?.outboundGreeting ?? '',
      systemPrompt: cfg.systemPrompt ?? agent?.systemPrompt ?? '',
      conversationRules: Array.isArray(cfg.conversationRules) ? cfg.conversationRules : [],
      knowledgeNotes: cfg.knowledgeNotes ?? agent?.knowledgeNotes ?? '',
      pronunciationInstructions: cfg.pronunciationInstructions || '',
      salesPitch: cfg.salesPitch ?? '',
      discoveryQuestions: Array.isArray(cfg.discoveryQuestions) ? cfg.discoveryQuestions : [],
      faqs: Array.isArray(cfg.faqs) ? cfg.faqs : [],
      objectionHandling: Array.isArray(cfg.objectionHandling) ? cfg.objectionHandling : [],
      handoffConditions: Array.isArray(cfg.handoffConditions) ? cfg.handoffConditions : [],
      closing: cfg.closing || '',
      promptMode: cfg.promptMode || (cfg.systemPrompt && cfg.systemPrompt.length > 2500 ? 'exact_sarvam' : 'structured'),
      sarvamVariables: Array.isArray(cfg.sarvamVariables) ? cfg.sarvamVariables : [],
      sarvamTools: Array.isArray(cfg.sarvamTools) ? cfg.sarvamTools : [],
      sarvamKnowledgeBases: Array.isArray(cfg.sarvamKnowledgeBases) ? cfg.sarvamKnowledgeBases : [],
      sarvamVoicemailConfig: cfg.sarvamVoicemailConfig || null,
      sarvamSilenceNudges: Array.isArray(cfg.sarvamSilenceNudges) ? cfg.sarvamSilenceNudges : [],
      sarvamPromptSha: cfg.sarvamPromptSha || '',
      sarvamSourceVersion: cfg.sarvamSourceVersion ?? null,
      sarvamOutboundGreetingMode: cfg.sarvamOutboundGreetingMode || 'prompt_embedded'
    };
    fieldsRef.current = nextFields;
    setFields(nextFields);
    setLocalDirty(needsSafeCorrection);
    onDirtyChange?.(needsSafeCorrection);
    if (needsSafeCorrection) {
      setSaveFeedback('Unapproved location wording was safely corrected in the editor. Save Draft to persist this revision; live Sarvam was not changed.');
      onDraftConfigChange?.(cfg);
    } else {
      setSaveFeedback('');
    }
  }, [agent?.agentId, selectedVersion?.versionId, selectedVersion?.revision]);

  const updateSection = (key, val) => {
    const nextFields = { ...fieldsRef.current, [key]: val };
    fieldsRef.current = nextFields;
    setFields(nextFields);
    onDraftConfigChange?.(buildDraftEditedConfig(agent, selectedVersion, nextFields));
    setSaveFeedback('');
    setSyncFeedback('');
    setLocalDirty(true);
    onDirtyChange?.(true);
  };

  const pronunciationWarning = useMemo(() => {
    const combined = [
      fields.systemPrompt,
      fields.pronunciationInstructions,
      fields.inboundGreeting,
      fields.outboundGreeting
    ].join('\n');
    let inNegativeList = false;
    let badLine = '';
    for (const line of combined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^(?:never|do\s+not|don't|mat|avoid|incorrect|wrong)\b.*:?$/i.test(trimmed)) {
        inNegativeList = true;
      } else if (!/^[-*•]\s+/.test(trimmed)) {
        inNegativeList = false;
      }
      if (
        /(?:एम दो डब्ल्यू|\bM\s*Do\s*W\b)/i.test(trimmed) &&
        !inNegativeList &&
        !/(?:never|do\s+not|don't|mat|avoid|incorrect|wrong)\b/i.test(trimmed)
      ) {
        badLine = trimmed;
        break;
      }
    }
    const hasMandatory = combined.includes('एम टू डब्ल्यू रियल्टी');
    return {
      hasForbidden: Boolean(badLine),
      badLine: badLine || '',
      hasMandatory
    };
  }, [fields.systemPrompt, fields.pronunciationInstructions, fields.inboundGreeting, fields.outboundGreeting]);

  const runScriptImport = async ({ filename = 'pasted-script.txt', mimeType = 'text/plain', fileBase64 = '', rawText = '' }) => {
    setImporting(true);
    setError(null);
    setImportFeedback(null);
    setSaveFeedback('');
    setSyncFeedback('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/scripts/import`, {
        method: 'POST',
        body: JSON.stringify({
          filename,
          mimeType,
          fileBase64,
          rawText,
          useSarvamAi: true,
          addClaimsToKnowledgeAsUnverified: true,
          createDraftVersion: true
        })
      });

      setImportFeedback({
        filename: res.sourceImport?.filename || filename,
        fileType: res.sourceImport?.fileType || 'text',
        looksTechnicalDocument: Boolean(res.looksTechnicalDocument),
        warnings: res.qualityWarnings || [],
        claimsQueued: Number(res.knowledgeAddedAsUnverified || 0),
        claimsQuarantined: (res.quarantinedClaims || []).length
      });

      const reloaded = await onVersionsReload?.();
      if (res.draftVersion?.versionId) {
        onSelectVersionId?.(res.draftVersion.versionId);
      } else if (reloaded?.versions?.[0]?.versionId) {
        onSelectVersionId?.(reloaded.versions[0].versionId);
      }
      setLocalDirty(false);
      onDirtyChange?.(false);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setImporting(false);
    }
  };

  const handlePreviewSarvamImport = async () => {
    setLoadingSarvamPreview(true);
    setError(null);
    try {
      const res = await apiFetch(
        `/api/agents/${agent.agentId}/scripts/import-sarvam/preview?source=${encodeURIComponent(sarvamImportTarget)}`
      );
      setSarvamImportPreview(res);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setLoadingSarvamPreview(false);
    }
  };

  const handleConfirmSarvamImport = async (overwriteMode = 'new_draft') => {
    setImportingFromSarvam(true);
    setError(null);
    setSaveFeedback('');
    setSyncFeedback('');
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/scripts/import-sarvam`, {
        method: 'POST',
        body: JSON.stringify({
          source: sarvamImportTarget,
          overwriteMode,
          versionId: overwriteMode === 'overwrite_draft' ? (sarvamImportPreview?.comparison?.existingDraftId || '') : '',
          confirmOverwrite: overwriteMode === 'overwrite_draft'
        })
      });
      setSarvamImportPreview(null);
      setImportFeedback({
        filename: `Sarvam ${sarvamImportTarget} v${res.preview?.sourceAppVersion ?? '?'}`,
        fileType: 'sarvam_import',
        looksTechnicalDocument: false,
        warnings: [],
        claimsQueued: 0,
        claimsQuarantined: 0,
        sarvamImported: true,
        promptLength: res.preview?.remoteDraft?.systemPrompt?.length || 0,
        variablesCount: res.preview?.remoteDraft?.variables?.length || 0,
        toolsCount: res.preview?.remoteDraft?.tools?.length || 0
      });
      await onVersionsReload?.();
      if (res.version?.versionId) {
        onSelectVersionId?.(res.version.versionId);
      }
      setLocalDirty(false);
      onDirtyChange?.(false);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setImportingFromSarvam(false);
    }
  };

  const handleFilePicked = async (file) => {
    if (!file) return;
    try {
      const base64 = await readFileAsBase64(file);
      await runScriptImport({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        fileBase64: base64
      });
    } catch (err) {
      setError(humanizeError(err));
    }
  };

  const handleSaveDraft = async (goToTest = false) => {
    setSavingDraft(true);
    setError(null);
    setSaveFeedback('');
    setSyncFeedback('');
    try {
      const fieldsToSave = fieldsRef.current;
      const configToSave = buildDraftEditedConfig(agent, selectedVersion, fieldsToSave);
      const fieldsSnapshot = canonicalJson(fieldsToSave);
      let savedVersion = null;

      if (onSaveDraft) {
        savedVersion = await onSaveDraft({
          editedConfig: configToSave,
          label: draftLabel.trim(),
          commitNotes: commitNotes.trim()
        });
        if (!savedVersion?.versionId) {
          throw new Error('The CRM save did not return a verified draft revision. The draft remains Not Saved.');
        }
      } else {
        const isEditingExistingDraft = selectedVersion && selectedVersion.lifecycleStatus !== 'live';
        const res = await apiFetch(`/api/agents/${agent.agentId}/versions/draft`, {
          method: 'POST',
          body: JSON.stringify({
            versionId: isEditingExistingDraft ? selectedVersion.versionId : '',
            expectedRevision: isEditingExistingDraft ? (selectedVersion.revision || 1) : undefined,
            expectedUpdatedAt: isEditingExistingDraft ? (selectedVersion.updatedAt || '') : undefined,
            label: draftLabel.trim() || undefined,
            commitNotes: commitNotes.trim(),
            editedConfig: configToSave
          })
        });
        savedVersion = res?.version || null;
        if (!savedVersion?.versionId) throw new Error('The CRM did not return a saved revision. The draft remains Not Saved.');
        const readback = await apiFetch(
          `/api/agents/${agent.agentId}/versions?versionId=${encodeURIComponent(savedVersion.versionId)}`,
          { cache: 'no-store' }
        );
        const readbackVersion = (readback?.versions || []).find((v) => v.versionId === savedVersion.versionId) || null;
        savedVersion = verifySavedDraftReadback(savedVersion, readbackVersion);
      }

      await onVersionsReload?.();
      onSelectVersionId?.(savedVersion.versionId);
      const editsArrivedDuringSave = canonicalJson(fieldsRef.current) !== fieldsSnapshot;
      if (editsArrivedDuringSave) {
        setLocalDirty(true);
        onDirtyChange?.(true);
        setSaveFeedback(`Saved rev ${savedVersion.revision || 1}; newer edits remain unsaved.`);
        return;
      }
      setLocalDirty(false);
      onDirtyChange?.(false);
      setSaveFeedback(`Saved ${savedVersion.label || 'draft'} (rev ${savedVersion.revision || 1}); persistent read-back verified. Live deployment was not altered.`);
      if (goToTest) onGoToTestTab?.(savedVersion.versionId);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSavingDraft(false);
    }
  };

  const handleSyncToSarvam = async (forceRemoteOverwrite = false) => {
    if (!selectedVersion?.versionId || selectedVersion.lifecycleStatus === 'live') {
      setError(humanizeError('Save edits into a Draft version first before syncing to Sarvam.'));
      return;
    }
    if (localDirty) {
      setError(humanizeError({ code: 'UNSAVED_CHANGES_BLOCK_SYNC', message: 'Save your unsaved edits locally first before syncing to Sarvam.' }));
      return;
    }
    setSyncingSarvam(true);
    setError(null);
    setSyncFeedback('');
    setRemoteConflictPrompt(null);
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/versions/${selectedVersion.versionId}/sync-sarvam`, {
        method: 'POST',
        body: JSON.stringify({
          expectedRevision: selectedVersion.revision || 1,
          expectedRemotePromptSha: selectedVersion.syncedPromptSha || fields.sarvamPromptSha || '',
          forceRemoteOverwrite,
          hasUnsavedChanges: false
        })
      });
      await onVersionsReload?.();
      if (res.synced && res.draftVerification?.verified !== false) {
        setSyncFeedback(
          `Synced & Verified against Sarvam remote draft v${res.draftVerification?.draftVersionNumber ?? statusSummary?.remoteDraftVersion ?? '?'} (Prompt SHA ${res.draftVerification?.promptSha || 'verified'}). Live deployment untouched.`
        );
      } else {
        setError(
          humanizeError(
            'Sarvam read-back did not confirm all pushed fields match. Check details before committing.'
          )
        );
      }
    } catch (err) {
      if (err?.code === 'REMOTE_DRAFT_CONFLICT' || err?.payload?.code === 'REMOTE_DRAFT_CONFLICT') {
        setRemoteConflictPrompt({
          expectedRemotePromptSha: err?.payload?.expectedRemotePromptSha || '',
          remotePromptSha: err?.payload?.remotePromptSha || '',
          message: err.message
        });
      }
      setError(humanizeError(err));
      await onVersionsReload?.();
    } finally {
      setSyncingSarvam(false);
    }
  };

  const detailedStatus = computeDetailedScriptStatus({
    version: selectedVersion,
    liveState,
    statusSummary,
    isDirty: localDirty,
    saving: savingDraft,
    syncing: syncingSarvam,
    persistence
  });
  const versionStatusInfo = SIMPLE_VERSION_STATUS[selectedVersion?.lifecycleStatus || 'local_draft'];
  const sourceRawText = selectedVersion?.sourceImport?.rawText || '';

  return (
    <div className="space-y-5">
      {/* Live vs Draft Status + Direct Sarvam Import Bar */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/90 p-5 space-y-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                Sales Script &amp; Sarvam Sync Editor
              </h2>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${detailedStatus.tone === 'emerald'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800'
                  : detailedStatus.tone === 'rose'
                    ? 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800'
                    : detailedStatus.tone === 'sky' || detailedStatus.tone === 'teal'
                      ? 'bg-sky-50 text-sky-800 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800'
                      : 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800'
                  }`}
              >
                {detailedStatus.label}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Import the live or draft script from Sarvam, edit safely in CRM, sync to Sarvam draft, test without calls, and publish only with Admin approval.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={sarvamImportTarget}
              onChange={(e) => setSarvamImportTarget(e.target.value)}
              aria-label="Sarvam import source"
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium"
            >
              <option value="draft">Sarvam Remote Draft{detailedStatus.remoteDraftVersion != null ? ` (v${detailedStatus.remoteDraftVersion})` : ''}</option>
              <option value="live">Sarvam Live Deployment{detailedStatus.actualLiveDeploymentVersion != null ? ` (v${detailedStatus.actualLiveDeploymentVersion})` : ''}</option>
            </select>
            <button
              type="button"
              disabled={!isAdmin || loadingSarvamPreview}
              onClick={handlePreviewSarvamImport}
              title={!isAdmin ? 'Admin access required to import directly from Sarvam' : 'Fetch and compare current Sarvam script before importing'}
              className="inline-flex items-center gap-1.5 rounded-xl border border-teal-300 dark:border-teal-700 bg-teal-50 dark:bg-teal-950/50 hover:bg-teal-100 dark:hover:bg-teal-900/60 text-teal-800 dark:text-teal-200 px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
            >
              {loadingSarvamPreview ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
              {loadingSarvamPreview ? 'Fetching Sarvam...' : 'Import Current Sarvam Script'}
            </button>
          </div>
        </div>

        {/* 9 Real Status & Connection Fields (Requirement 6) */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-[11px]">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2">
            <div className="text-slate-500">CRM Draft Version</div>
            <div className="font-semibold text-slate-900 dark:text-white truncate mt-0.5">{detailedStatus.crmDraftVersion}</div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2">
            <div className="text-slate-500">Save Status</div>
            <div className={`font-semibold mt-0.5 ${localDirty ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
              {detailedStatus.saveState}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2">
            <div className="text-slate-500">Sarvam Connection</div>
            <div className={`font-semibold truncate mt-0.5 ${detailedStatus.sarvamConnectionStatus === 'connected'
              ? 'text-emerald-700 dark:text-emerald-300'
              : 'text-rose-700 dark:text-rose-300'
              }`}>
              {detailedStatus.sarvamConnectionLabel}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2">
            <div className="text-slate-500">Remote Draft / Committed</div>
            <div className="font-semibold text-slate-900 dark:text-white mt-0.5">
              {detailedStatus.remoteDraftVersion != null ? `Draft v${detailedStatus.remoteDraftVersion}` : 'Draft ?'} · {detailedStatus.latestCommittedVersion != null ? `Commit v${detailedStatus.latestCommittedVersion}` : 'None'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2">
            <div className="text-slate-500">Actual Live Deployment</div>
            <div className={`font-semibold mt-0.5 ${detailedStatus.verifiedLive ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-700 dark:text-amber-300'}`}>
              {detailedStatus.verifiedLive
                ? `Live v${detailedStatus.actualLiveDeploymentVersion} (Verified)`
                : detailedStatus.crmRuntimeConfigured && detailedStatus.deploymentReadbackVerified
                  ? `Deployed v${detailedStatus.actualLiveDeploymentVersion}; CRM call readback pending`
                  : detailedStatus.deploymentReadbackVerified
                    ? `Deployed v${detailedStatus.actualLiveDeploymentVersion}; CRM runtime setup required`
                    : 'Unverified (Check Sarvam)'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2 col-span-2 sm:col-span-1">
            <div className="text-slate-500">Last Synced</div>
            <div className="font-semibold text-slate-900 dark:text-white truncate mt-0.5">
              {detailedStatus.lastSyncedAt ? formatDateTime(detailedStatus.lastSyncedAt) : 'Not synced yet'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2 col-span-2">
            <div className="text-slate-500">Last Publish Result</div>
            <div className="font-semibold text-slate-900 dark:text-white truncate mt-0.5" title={detailedStatus.lastPublishResult?.message || ''}>
              {detailedStatus.lastPublishResult?.message || 'Not published from CRM yet'}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 px-3 py-2 col-span-2">
            <div className="text-slate-500">Last Sync Error</div>
            <div className={`font-semibold truncate mt-0.5 ${detailedStatus.lastSyncError ? 'text-rose-700 dark:text-rose-300' : 'text-slate-600 dark:text-slate-300'}`} title={detailedStatus.lastSyncError || 'None'}>
              {detailedStatus.lastSyncError || 'None'}
            </div>
          </div>
        </div>

        {/* Version Selector + Storage Reliability Indicator */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300 min-w-0">
            <Database className="w-3.5 h-3.5 text-teal-600 shrink-0" />
            <span className="truncate">
              {persistence?.mode === 'mongodb' || persistence?.mode === 'mongo'
                ? 'Storage: MongoDB Atlas Verified + Local Atomic Backups'
                : `Storage: Durable Local Atomic Backup Active${(persistence?.summary || persistence?.mongoError || persistence?.lastPersistenceError) ? ` (MongoDB Atlas offline: ${persistence.summary || persistence.mongoError || persistence.lastPersistenceError})` : ''}`}
              {Number(persistence?.pendingCloudSyncCount || 0) > 0 ? ` · ${persistence.pendingCloudSyncCount} pending cloud sync` : ''}
            </span>
          </div>

          {versions.length > 0 && (
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[11px] text-slate-500">Draft:</span>
              <select
                value={selectedVersion?.versionId || ''}
                onChange={(e) => onSelectVersionId?.(e.target.value)}
                aria-label="Choose script version to edit"
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-[11px] font-medium max-w-[240px]"
              >
                {versions.map((v) => (
                  <option key={v.versionId} value={v.versionId}>
                    {v.label} (rev {v.revision || 1} · {SIMPLE_VERSION_STATUS[v.lifecycleStatus]?.label || v.lifecycleStatus})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      </div>

      {persistence && persistence.mode !== 'mongodb' && persistence.mode !== 'mongo' && (
        <StatusNotice type="warning" title="MongoDB Atlas Offline — Durable Local Script Protection Active">
          MongoDB Atlas is currently unreachable ({persistence.summary || persistence.mongoError || persistence.lastPersistenceError || 'TLS handshake issue'}). Your edits and audit logs are safely written to atomic local backup storage{persistence.lastLocalBackupAt ? ` (last snapshot ${formatDateTime(persistence.lastLocalBackupAt)})` : ''} and queued to sync automatically when Atlas reconnects.
        </StatusNotice>
      )}

      {pronunciationWarning.hasForbidden && (
        <StatusNotice type="error" title="Pronunciation Rule Warning">
          Found &ldquo;एम दो डब्ल्यू&rdquo; outside a negative rule ({pronunciationWarning.badLine}). Keep &ldquo;M2W Realty = एम टू डब्ल्यू रियल्टी&rdquo; and never say &ldquo;एम दो डब्ल्यू&rdquo;.
        </StatusNotice>
      )}

      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}

      {remoteConflictPrompt && (
        <StatusNotice type="warning" title="Sarvam Remote Draft Modified Outside CRM">
          <div className="space-y-2">
            <p>
              Remote Sarvam draft changed since your last CRM sync (expected SHA <code>{remoteConflictPrompt.expectedRemotePromptSha}</code>, remote <code>{remoteConflictPrompt.remotePromptSha}</code>).
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => handlePreviewSarvamImport()}
                className="rounded-lg bg-white dark:bg-slate-900 border border-amber-300 px-3 py-1 text-xs font-semibold text-amber-900 dark:text-amber-200"
              >
                Compare Remote Draft
              </button>
              <button
                type="button"
                onClick={() => handleSyncToSarvam(true)}
                className="rounded-lg bg-amber-700 text-white px-3 py-1 text-xs font-semibold"
              >
                Force Overwrite Remote Draft with CRM Script
              </button>
            </div>
          </div>
        </StatusNotice>
      )}

      {importFeedback && (
        <StatusNotice
          type={importFeedback.looksTechnicalDocument ? 'warning' : 'success'}
          title={
            importFeedback.sarvamImported
              ? `Imported ${importFeedback.filename} into CRM Draft`
              : importFeedback.looksTechnicalDocument
                ? `Technical file detected: ${importFeedback.filename}`
                : `Imported "${importFeedback.filename}" into Draft Sections`
          }
        >
          <div className="space-y-1">
            {importFeedback.warnings.map((w, idx) => (
              <p key={idx}>{w}</p>
            ))}
            {importFeedback.sarvamImported ? (
              <p>
                Preserved full prompt ({importFeedback.promptLength} chars), {importFeedback.variablesCount} variables, {importFeedback.toolsCount} tools, greetings, pronunciation instructions, and call-transfer settings without affecting live calls.
              </p>
            ) : !importFeedback.looksTechnicalDocument && (
              <p>
                Structured sections were updated in your Draft. {importFeedback.claimsQueued > 0
                  ? `${importFeedback.claimsQueued} property facts were added to Property Information as "Needs Review" so you can verify them first.`
                  : 'All live customer facts remain safely unchanged.'}
              </p>
            )}
          </div>
        </StatusNotice>
      )}

      {saveFeedback && (
        <StatusNotice type="success" title="Saved Locally">
          {saveFeedback}
        </StatusNotice>
      )}

      {syncFeedback && (
        <StatusNotice type="success" title="Synced to Sarvam Draft">
          {syncFeedback}
        </StatusNotice>
      )}

      {/* Option A & Option B: Paste Script or Upload Document */}
      <Card>
        <CardHeader
          title="Import Sales Script (Optional)"
          subtitle="Paste your sales notes or drop a TXT, DOCX, or PDF file. AI organizes it into the 7 cards below — approved property facts stay untouched."
        />
        <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="space-y-2.5">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Option A — Paste Script Text
            </label>
            <textarea
              rows={5}
              value={pastedText}
              onChange={(e) => setPastedText(e.target.value)}
              placeholder="Paste your Bambora Farms Hindi/English script, customer questions, or objection answers here..."
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
            />
            <button
              type="button"
              disabled={importing || pastedText.trim().length < 20}
              onClick={() => runScriptImport({ filename: 'pasted-script.txt', rawText: pastedText })}
              className="inline-flex items-center gap-2 rounded-lg bg-slate-900 dark:bg-teal-600 text-white px-4 py-2 text-xs font-semibold hover:opacity-90 disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {importing ? 'Organizing Script...' : 'Organize Into 7 Sections'}
            </button>
          </div>

          <div className="space-y-2.5 flex flex-col">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
              Option B — Upload Document (.txt, .docx, .pdf)
            </label>
            <div
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const f = e.dataTransfer.files?.[0];
                if (f) handleFilePicked(f);
              }}
              onClick={() => fileInputRef.current?.click()}
              className={`flex-1 min-h-[132px] rounded-xl border-2 border-dashed flex flex-col items-center justify-center p-4 text-center cursor-pointer transition ${dragging
                ? 'border-teal-500 bg-teal-50/70 dark:bg-teal-950/40'
                : 'border-slate-300 dark:border-slate-700 hover:border-teal-400 hover:bg-slate-50/70 dark:hover:bg-slate-800/30'
                }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.md,.docx,.pdf"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) handleFilePicked(f);
                }}
              />
              <UploadCloud className="w-7 h-7 text-teal-600 mb-2" />
              <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                {importing ? 'Reading and organizing file...' : 'Drop your script file here, or click to browse'}
              </div>
              <p className="text-[11px] text-slate-500 mt-1">
                Supports .txt, .docx, and .pdf · Never auto-verifies prices or legal claims
              </p>
            </div>

            {selectedVersion?.sourceImport?.filename && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-800 px-3 py-2 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium truncate">
                  <FileText className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                  Current source: {selectedVersion.sourceImport.filename}
                </span>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 text-teal-700 dark:text-teal-300 font-semibold hover:underline"
                >
                  <RefreshCw className="w-3 h-3" />
                  Replace Script
                </button>
              </div>
            )}
          </div>
        </div>

        {sourceRawText && (
          <div className="px-5 pb-5">
            <CollapsibleSection
              title="View Original Imported Document"
              subtitle={`${selectedVersion?.sourceImport?.filename || 'Source Script'} (${sourceRawText.length} characters)`}
            >
              <pre className="mt-2 max-h-56 overflow-y-auto whitespace-pre-wrap text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed font-sans">
                {sourceRawText}
              </pre>
            </CollapsibleSection>
          </div>
        )}
      </Card>

      {/* Draft Name / Change Note */}
      <Card>
        <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
              Draft Version Name
            </label>
            <input
              value={draftLabel}
              onChange={(e) => { setDraftLabel(e.target.value); setLocalDirty(true); onDirtyChange?.(true); }}
              placeholder="e.g. v7-sarvam-draft"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
              What did you change? (Team &amp; Audit Note)
            </label>
            <input
              value={commitNotes}
              onChange={(e) => { setCommitNotes(e.target.value); setLocalDirty(true); onDirtyChange?.(true); }}
              placeholder="e.g. Updated Bambora Farms pricing handoff & kept M2W pronunciation"
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
            />
          </div>
        </div>
      </Card>

      {/* 1. Opening Greetings (Inbound & Outbound) */}
      <Card>
        <CardHeader
          title="1. Greetings (Inbound &amp; Outbound)"
          subtitle="Inbound greeting is pushed directly to Sarvam intro_message_config. Outbound greeting is embedded inside the system instructions and M2W outbound session config."
        />
        <div className="p-5 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
              Inbound Greeting (Customer calls +917971414478)
            </label>
            <textarea
              rows={3}
              value={fields.inboundGreeting}
              onChange={(e) => updateSection('inboundGreeting', e.target.value)}
              placeholder="Namaste ji, एम टू डब्ल्यू रियल्टी mein aapka swagat hai..."
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
              Outbound Greeting ({fields.sarvamOutboundGreetingMode === 'native_and_prompt' ? 'Native + Prompt' : 'Embedded in Prompt / M2W Runtime'})
            </label>
            <textarea
              rows={3}
              value={fields.outboundGreeting}
              onChange={(e) => updateSection('outboundGreeting', e.target.value)}
              placeholder="Namaste ji, एम टू डब्ल्यू रियल्टी se Riya baat kar rahi hoon..."
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
            />
          </div>
        </div>
      </Card>

      {/* 2. Main System Instructions (Always Editable & Preserved Without Truncation) */}
      <Card>
        <CardHeader
          title="2. Main System Instructions"
          subtitle="Full prompt synced to Sarvam Voice Agents. Preserved verbatim when using Exact Sarvam mode."
          action={
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium">
                {fields.systemPrompt.length.toLocaleString()} chars · {fields.promptMode === 'exact_sarvam' ? 'Exact Sarvam Prompt' : 'Structured Prompt'}
              </span>
              <select
                value={fields.promptMode}
                onChange={(e) => updateSection('promptMode', e.target.value)}
                aria-label="Prompt authoring mode"
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-[11px] font-medium"
              >
                <option value="exact_sarvam">Preserve Verbatim (Exact Sarvam)</option>
                <option value="structured">Structured Template</option>
              </select>
            </div>
          }
        />
        <div className="p-5 space-y-2.5">
          <textarea
            rows={12}
            value={fields.systemPrompt}
            onChange={(e) => updateSection('systemPrompt', e.target.value)}
            placeholder="Full Sarvam voice agent instructions..."
            className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-3 text-xs font-mono leading-relaxed focus:border-teal-500 focus:outline-none"
          />
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span>
              Sarvam SHA: <code className="font-mono">{fields.sarvamPromptSha || selectedVersion?.syncedPromptSha || 'local'}</code>
            </span>
            <span>Changes here are preserved in full (up to 50,000 characters) on save &amp; Sarvam sync.</span>
          </div>
        </div>
      </Card>

      {/* 3. Conversation Rules */}
      <StringListEditor
        title="3. Conversation Rules"
        helper="Behavioral rules, speaking constraints, and safety guardrails appended/maintained alongside Main System Instructions."
        example="Keep turns concise (1-3 spoken sentences), ask one question at a time, and never invent unverified plot pricing."
        items={fields.conversationRules}
        onChange={(next) => updateSection('conversationRules', next)}
        placeholder="Add a conversation or guardrail rule..."
        addLabel="Add Rule"
      />

      {/* 4. Property Knowledge Instructions */}
      <Card>
        <CardHeader
          title="4. Property Knowledge Instructions"
          subtitle="Property narrative & project highlights inside this script (live verified facts also sync from Property Information)."
        />
        <div className="p-5 space-y-2">
          <textarea
            rows={5}
            value={fields.knowledgeNotes}
            onChange={(e) => updateSection('knowledgeNotes', e.target.value)}
            placeholder="Add Bambora Farms / project knowledge notes referenced by the script..."
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
          />
        </div>
      </Card>

      {/* 5. Pronunciation Instructions & Pinned M2W Rule */}
      <Card>
        <CardHeader
          title="5. Pronunciation Instructions"
          subtitle="Mandatory phonetic instructions kept intact across every draft and sync."
          action={
            <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${pronunciationWarning.hasForbidden
              ? 'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300'
              : 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300'
              }`}>
              <ShieldCheck className="w-3.5 h-3.5" />
              M2W Realty = एम टू डब्ल्यू रियल्टी
            </span>
          }
        />
        <div className="p-5 space-y-2.5">
          <div className="rounded-lg bg-slate-50 dark:bg-slate-950/50 border border-slate-200 dark:border-slate-800 px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300">
            <strong>Locked Brand Rule:</strong> Always pronounce M2W Realty as <code>एम टू डब्ल्यू रियल्टी</code>. Never say <code>एम दो डब्ल्यू</code>.
          </div>
          <textarea
            rows={4}
            value={fields.pronunciationInstructions}
            onChange={(e) => updateSection('pronunciationInstructions', e.target.value)}
            placeholder="M2W Realty = एम टू डब्ल्यू रियल्टी (never say एम दो डब्ल्यू)..."
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
          />
        </div>
      </Card>

      {/* Preserved Sarvam Agent Configuration Badges */}
      {(fields.sarvamVariables.length > 0 || fields.sarvamTools.length > 0 || fields.sarvamSilenceNudges.length > 0 || fields.sarvamVoicemailConfig) && (
        <Card>
          <CardHeader
            title="Preserved Sarvam Configuration (Protected During Sync)"
            subtitle="Imported agent variables, tools, human transfer, silence nudges, and voicemail are preserved without truncation."
          />
          <div className="p-5 grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-1.5">
              <div className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-teal-600" />
                Variables ({fields.sarvamVariables.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {fields.sarvamVariables.map((v, i) => (
                  <span key={i} className="px-2 py-0.5 rounded bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 font-mono text-[10px]">
                    {typeof v === 'string' ? v : v?.name || v?.key || JSON.stringify(v)}
                  </span>
                ))}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-1.5">
              <div className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-teal-600" />
                Tools &amp; Transfer ({fields.sarvamTools.length})
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                {fields.sarvamTools.length > 0
                  ? fields.sarvamTools.map((t) => (typeof t === 'string' ? t : t?.name || t?.type || 'tool')).join(', ')
                  : 'Transfer config & workspace tools preserved on remote'}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-1.5">
              <div className="font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-teal-600" />
                Silence Nudges &amp; Voicemail
              </div>
              <div className="text-[11px] text-slate-600 dark:text-slate-300">
                {fields.sarvamSilenceNudges.length} silence nudges · Voicemail {fields.sarvamVoicemailConfig?.enabled ? 'Enabled' : 'Preserved'}
              </div>
            </div>
          </div>
        </Card>
      )}

      {/* 2. Project Introduction */}
      <Card>
        <CardHeader
          title="2. Project Introduction"
          subtitle="Simple overview of Bambora Farms that AI shares after greeting (Project ke mukhya points)."
        />
        <div className="p-5 space-y-2">
          <p className="text-[11px] text-slate-400">
            Example: <span className="italic">Bambora Farms ek peaceful countryside farmhouse aur farm-plot destination hai...</span>
          </p>
          <textarea
            rows={4}
            value={fields.salesPitch}
            onChange={(e) => updateSection('salesPitch', e.target.value)}
            placeholder="Describe the project vision, target buyers (weekend home / investment), and calm tone..."
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
          />
        </div>
      </Card>

      {/* 3. Questions to Ask */}
      <StringListEditor
        title="3. Questions to Ask"
        helper="Short questions AI asks naturally — one at a time — to understand the customer (Budget, purpose, visit timing)."
        example="Aap farmhouse weekend stay ke liye dekh rahe hain ya investment ke liye?"
        items={fields.discoveryQuestions}
        onChange={(next) => updateSection('discoveryQuestions', next)}
        placeholder="Write one polite question..."
        addLabel="Add Question"
      />

      {/* 4. Common Customer Questions */}
      <Card>
        <CardHeader
          title="4. Common Customer Questions"
          subtitle="Typical questions customers ask during calls. Note: AI shares verified facts from Property Information; unverified answers trigger a callback."
          action={
            <button
              type="button"
              onClick={() => updateSection('faqs', [...(fields.faqs || []), { question: '', answer: '', verificationStatus: 'unverified' }])}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40"
            >
              <Plus className="w-3.5 h-3.5" />
              Add Q&amp;A
            </button>
          }
        />
        <div className="p-5 space-y-3">
          {(fields.faqs || []).length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 dark:border-slate-800 px-4 py-4 text-xs text-slate-500 text-center">
              No script FAQs added yet. Use Property Information tab for approved project facts, or add sample Q&amp;As here.
            </div>
          ) : (
            (fields.faqs || []).map((faq, idx) => (
              <div key={idx} className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 bg-slate-50/50 dark:bg-slate-950/30">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    Question #{idx + 1} · {faq.verificationStatus === 'verified' ? 'Approved' : 'Needs Review'}
                  </span>
                  <button
                    type="button"
                    onClick={() => updateSection('faqs', fields.faqs.filter((_, i) => i !== idx))}
                    className="p-1 rounded text-slate-400 hover:text-rose-600"
                    aria-label="Remove Q&A"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <input
                  value={faq.question || ''}
                  onChange={(e) => {
                    const next = [...fields.faqs];
                    next[idx] = { ...next[idx], question: e.target.value };
                    updateSection('faqs', next);
                  }}
                  placeholder="Customer question (e.g. Udaipur city se kitni door hai?)"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                />
                <textarea
                  rows={2}
                  value={faq.answer || ''}
                  onChange={(e) => {
                    const next = [...fields.faqs];
                    next[idx] = { ...next[idx], answer: e.target.value };
                    updateSection('faqs', next);
                  }}
                  placeholder="Suggested answer..."
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                />
              </div>
            ))
          )}
        </div>
      </Card>

      {/* 5. Objection Handling */}
      <StringListEditor
        title="5. Objection Handling"
        helper="Calm responses when customers mention high price, distance, or needing family discussion (Hichkichahat kaise door karein)."
        example="If customer says price feels high, acknowledge politely and highlight weekend retreat value + offer a team callback for payment plans."
        items={fields.objectionHandling}
        onChange={(next) => updateSection('objectionHandling', next)}
        placeholder="Write how AI should respond calmly..."
        addLabel="Add Response"
      />

      {/* 6. Human Assistance */}
      <StringListEditor
        title="6. Human Assistance"
        helper="Situations where AI must stop guessing and invite a human sales executive to call back (Kis baat par sales team call kare)."
        example="Exact current plot price, final discount, or legal approval paperwork."
        items={fields.handoffConditions}
        onChange={(next) => updateSection('handoffConditions', next)}
        placeholder="e.g. Offer human callback for exact plot availability or final price..."
        addLabel="Add Rule"
      />

      {/* 7. Closing Conversation */}
      <Card>
        <CardHeader
          title="7. Closing Conversation"
          subtitle="Polite goodbye & next step summary before disconnecting (Call samapt karne ka tarika)."
        />
        <div className="p-5 space-y-2">
          <p className="text-[11px] text-slate-400">
            Example: <span className="italic">Baat karne ke liye dhanyavaad! Hamari M2W Realty team aapko aaj hi details share karegi. Namaste!</span>
          </p>
          <textarea
            rows={3}
            value={fields.closing}
            onChange={(e) => updateSection('closing', e.target.value)}
            placeholder="Write a warm closing line..."
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed"
          />
        </div>
      </Card>

      {/* Action Footer */}
      <div className="sticky bottom-4 z-20 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur px-5 py-3.5 shadow-lg flex flex-wrap items-center justify-between gap-3">
        <div className="text-xs text-slate-500 dark:text-slate-400">
          {agent.isDefault
            ? detailedStatus.verifiedLive
              ? `Live Version ${detailedStatus.actualLiveDeploymentVersion} on +917971414478 stays unchanged until you publish.`
              : 'Live deployment on +917971414478 stays unchanged until you publish.'
            : 'Saved only inside this Draft Assistant.'}
          {localDirty && <span className="ml-2 font-semibold text-amber-700 dark:text-amber-300">· Unsaved changes</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={savingDraft || pronunciationWarning.hasForbidden}
            onClick={() => handleSaveDraft(false)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {savingDraft ? 'Saving...' : 'Save Changes'}
          </button>
          <button
            type="button"
            disabled={
              !isAdmin ||
              syncingSarvam ||
              savingDraft ||
              localDirty ||
              pronunciationWarning.hasForbidden ||
              selectedVersion?.lifecycleStatus === 'live'
            }
            onClick={() => handleSyncToSarvam(false)}
            title={
              localDirty
                ? 'Click Save Changes first before syncing to Sarvam'
                : selectedVersion?.lifecycleStatus === 'live'
                  ? 'Live version is immutable — save a draft first'
                  : 'Push saved draft to Sarvam remote draft & read back to verify'
            }
            className="inline-flex items-center gap-1.5 rounded-xl border border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/60 hover:bg-sky-100 dark:hover:bg-sky-900/60 text-sky-900 dark:text-sky-200 px-3.5 py-2 text-xs font-semibold disabled:opacity-50"
          >
            {syncingSarvam ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <CloudUpload className="w-3.5 h-3.5" />}
            {syncingSarvam
              ? 'Syncing...'
              : selectedVersion?.lifecycleStatus === 'synced_draft' && !localDirty
                ? 'Synced to Sarvam Draft ✓'
                : 'Sync to Sarvam'}
          </button>
          <button
            type="button"
            disabled={savingDraft || pronunciationWarning.hasForbidden}
            onClick={() => (localDirty ? handleSaveDraft(true) : onGoToTestTab?.(selectedVersion?.versionId))}
            className="inline-flex items-center gap-1.5 rounded-xl border border-teal-300 dark:border-teal-700 bg-teal-50 dark:bg-teal-950/60 hover:bg-teal-100 text-teal-900 dark:text-teal-200 px-3.5 py-2 text-xs font-semibold disabled:opacity-60"
          >
            Test Assistant
          </button>
          <button
            type="button"
            disabled={savingDraft || pronunciationWarning.hasForbidden}
            onClick={() => (localDirty ? handleSaveDraft(true) : onGoToTestTab?.(selectedVersion?.versionId))}
            className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold shadow-xs disabled:opacity-60"
          >
            Publish Changes
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onGoToTestTab?.(selectedVersion?.versionId)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800"
          >
            View Previous Versions
          </button>
        </div>
      </div>

      {/* Import Current Sarvam Script — Side-by-Side Comparison & Overwrite Confirmation */}
      <Modal
        open={Boolean(sarvamImportPreview)}
        onClose={() => { if (!importingFromSarvam) setSarvamImportPreview(null); }}
        title="Compare &amp; Import Current Sarvam Script"
        subtitle={
          sarvamImportPreview
            ? `Source: ${sarvamImportPreview.target === 'live' ? 'Live Deployment' : 'Remote Draft'} (App ${sarvamImportPreview.sourceAppId}, v${sarvamImportPreview.sourceAppVersion ?? '?'})`
            : ''
        }
        maxWidth="max-w-3xl"
      >
        {sarvamImportPreview && (
          <div className="space-y-4 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3.5 space-y-1.5">
                <div className="font-semibold text-slate-800 dark:text-slate-200">
                  Existing CRM Draft ({sarvamImportPreview.comparison?.existingDraftLabel || 'None'})
                </div>
                <div className="text-[11px] text-slate-500">
                  Prompt length: <strong>{sarvamImportPreview.comparison?.existingPromptLength ?? 0}</strong> chars · SHA{' '}
                  <code>{sarvamImportPreview.comparison?.existingPromptSha || '—'}</code>
                </div>
                <div className="text-[11px] text-slate-600 dark:text-slate-300 pt-1">
                  <strong>Inbound:</strong> {sarvamImportPreview.comparison?.existingInboundGreeting || '—'}
                </div>
              </div>

              <div className="rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50/60 dark:bg-teal-950/30 p-3.5 space-y-1.5">
                <div className="font-semibold text-teal-900 dark:text-teal-200">
                  Remote Sarvam ({sarvamImportPreview.target} v{sarvamImportPreview.sourceAppVersion ?? '?'})
                </div>
                <div className="text-[11px] text-teal-800/80 dark:text-teal-300/80">
                  Prompt length: <strong>{sarvamImportPreview.comparison?.remotePromptLength ?? 0}</strong> chars · SHA{' '}
                  <code>{sarvamImportPreview.comparison?.remotePromptSha || '—'}</code>
                </div>
                <div className="text-[11px] text-teal-900 dark:text-teal-200 pt-1">
                  <strong>Inbound:</strong> {sarvamImportPreview.comparison?.remoteInboundGreeting || '—'}
                </div>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 space-y-2 bg-white dark:bg-slate-950">
              <div className="font-semibold text-slate-800 dark:text-slate-200">
                Preserved Sarvam Configuration Summary
              </div>
              <div className="flex flex-wrap gap-2 text-[11px]">
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Variables: {sarvamImportPreview.comparison?.preservedCapabilities?.variablesCount ?? 0}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Tools: {sarvamImportPreview.comparison?.preservedCapabilities?.toolsCount ?? 0}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Call Transfer: {sarvamImportPreview.comparison?.preservedCapabilities?.callTransferConfigured ? sarvamImportPreview.comparison.preservedCapabilities.destinationPhone || 'Configured' : 'Off'}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Silence Nudges: {sarvamImportPreview.comparison?.preservedCapabilities?.silenceNudgesCount ?? 0}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Voicemail: {sarvamImportPreview.comparison?.preservedCapabilities?.voicemailEnabled ? 'Enabled' : 'Disabled'}
                </span>
                <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800">
                  Pronunciation Terms: {sarvamImportPreview.comparison?.preservedCapabilities?.pronunciationTermsCount ?? 0}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                {sarvamImportPreview.comparison?.outboundGreetingSupport?.note}
              </p>
            </div>

            <div className="space-y-1">
              <div className="font-semibold text-slate-700 dark:text-slate-200">Remote System Prompt Preview (Full script will be preserved):</div>
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 text-[11px] font-mono leading-relaxed">
                {sarvamImportPreview.remoteDraft?.systemPrompt || ''}
              </pre>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2.5 pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                disabled={importingFromSarvam}
                onClick={() => setSarvamImportPreview(null)}
                className="rounded-xl border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                Cancel
              </button>
              {sarvamImportPreview.comparison?.hasExistingCrmDraft && (
                <button
                  type="button"
                  disabled={importingFromSarvam}
                  onClick={() => handleConfirmSarvamImport('overwrite_draft')}
                  className="rounded-xl border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 hover:bg-amber-100 text-amber-900 dark:text-amber-200 px-4 py-2 text-xs font-semibold disabled:opacity-50"
                >
                  {importingFromSarvam ? 'Importing...' : `Overwrite Draft (${sarvamImportPreview.comparison.existingDraftLabel})`}
                </button>
              )}
              <button
                type="button"
                disabled={importingFromSarvam}
                onClick={() => handleConfirmSarvamImport('new_draft')}
                className="rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2 text-xs font-semibold disabled:opacity-50"
              >
                {importingFromSarvam ? 'Importing...' : 'Import as New CRM Draft'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

