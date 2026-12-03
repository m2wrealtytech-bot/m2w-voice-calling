import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  FileUp,
  HelpCircle,
  Lock,
  MessageSquare,
  Phone,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Undo2,
  Volume2,
  X
} from 'lucide-react';
import { apiFetch } from '../lib/api.js';
import {
  chooseInitialAgentVersion,
  findCurrentAgentDraft,
  sanitizeRejectedLocationClaims,
  verifySavedDraftReadback
} from '../lib/agentDraftSelection.js';
import {
  DEFAULT_VOICE_SPEAKERS,
  humanizeError,
  normalizeVoiceModelsCatalog
} from '../lib/friendlyErrors.js';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  FriendlyErrorNotice
} from '../components/UI.jsx';
import DraftConflictModal from '../components/agents/DraftConflictModal.jsx';
import ImportScriptModal from '../components/agents/ImportScriptModal.jsx';
import TestAssistantModal from '../components/agents/TestAssistantModal.jsx';
import PublishChangesModal from '../components/agents/PublishChangesModal.jsx';
import HumanTransferCard from '../components/agents/HumanTransferCard.jsx';
import AiImprovementsTab from '../components/agents/AiImprovementsTab.jsx';
import SalesScriptTab from '../components/agents/SalesScriptTab.jsx';
import TestPublishTab from '../components/agents/TestPublishTab.jsx';

const OFFICIAL_CALLING_NUMBER = '+917971414478';

const LANGUAGE_LABELS = {
  'hi-IN': 'Hindi / Hinglish',
  'en-IN': 'Indian English',
  'en-hi': 'Hindi / Hinglish (Bilingual)'
};

function selectAuthoritativeVersion(versions = [], explicitVersionId = '', statusSummary = null) {
  const list = Array.isArray(versions) ? versions : [];
  if (explicitVersionId) {
    const explicit = list.find((v) => v.versionId === explicitVersionId);
    if (explicit) return explicit;
  }
  return chooseInitialAgentVersion(list, statusSummary);
}

function parsePropertyFieldsFromNotes(notes = '') {
  const raw = String(notes || '');
  const extractLine = (label, fallback) => {
    const regex = new RegExp(`^\\s*(?:-\\s*)?${label}\\s*:\\s*(.+)$`, 'im');
    const match = raw.match(regex);
    return match ? match[1].trim() : fallback;
  };
  return {
    projectName: extractLine('Project Name', 'Bambora Farms'),
    location: extractLine(
      'Location',
      'The exact project location must be taken from approved CRM property information. Do not describe Bambora Farms as near Udaipur.'
    ),
    propertyTypes: extractLine('Property Types', 'Countryside farmhouse and farm-plot destination.'),
    amenities: extractLine(
      'Amenities',
      'Describe amenities only when approved in the CRM.'
    ),
    pricingDetails: extractLine(
      'Verified Pricing Details',
      'Do not invent prices, price ranges, discounts or availability. Quote pricing only when it exists as a current approved CRM fact.'
    )
  };
}

function buildKnowledgeNotesFromPropertyFields(
  { projectName, location, propertyTypes, amenities, pricingDetails },
  existingNotes = ''
) {
  const headerLines = [
    `Project Name: ${String(projectName || 'Bambora Farms').trim()}`,
    `Location: ${String(location || '').trim()}`,
    `Property Types: ${String(propertyTypes || '').trim()}`,
    `Amenities: ${String(amenities || '').trim()}`,
    `Verified Pricing Details: ${String(pricingDetails || '').trim()}`
  ];
  const preservedLines = String(existingNotes || '')
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*(?:-\s*)?(?:Project Name|Location|Property Types|Amenities|Verified Pricing Details)\s*:/i.test(
          line
        ) &&
        !/^\s*\[Proposal\s+prop-[a-z0-9-]+\]/i.test(line) &&
        !/^Team describes Bambora Farms as near Udaipur/i.test(line.trim())
    )
    .join('\n')
    .trim();
  return preservedLines ? `${headerLines.join('\n')}\n\n${preservedLines}` : headerLines.join('\n');
}

function extractMainScriptDefault(cfg = {}) {
  return sanitizeRejectedLocationClaims(String(cfg.salesPitch ?? ''));
}

function sanitizeTextList(items) {
  return (Array.isArray(items) ? items : []).map((item) =>
    typeof item === 'string' ? sanitizeRejectedLocationClaims(item) : item
  );
}

function sanitizeFaqs(items) {
  return (Array.isArray(items) ? items : []).map((faq) => ({
    ...faq,
    question: sanitizeRejectedLocationClaims(faq?.question || ''),
    answer: sanitizeRejectedLocationClaims(faq?.answer || '')
  }));
}

function extractSpeakingRulesDefault(cfg = {}) {
  return sanitizeTextList(cfg.conversationRules).join('\n');
}

function extractObjectionsDefault(cfg = {}) {
  return sanitizeTextList(cfg.objectionHandling).join('\n');
}

export default function AgentsPage({ user, uiMode = 'simple' }) {
  const role = user?.role || 'agent';
  const isAdmin = role === 'admin';
  const canEdit = role === 'admin' || role === 'manager';

  const [loading, setLoading] = useState(true);
  const [agents, setAgents] = useState([]);
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [versionsData, setVersionsData] = useState({
    versions: [],
    liveState: null,
    statusSummary: null,
    audits: [],
    persistence: null,
    crmEndpoints: null
  });
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [knowledgeItems, setKnowledgeItems] = useState([]);
  const [voicesCatalog, setVoicesCatalog] = useState([]);
  const [pronunciationData, setPronunciationData] = useState(null);

  // Editable form state
  const [fields, setFields] = useState({
    assistantDisplayName: 'Riya',
    inboundGreeting: '',
    outboundGreeting: '',
    salesPitch: '',
    speakingInstructionsText: '',
    objectionHandlingText: '',
    projectName: 'Bambora Farms',
    location: '',
    propertyTypes: '',
    amenities: '',
    pricingDetails: '',
    faqs: [],
    voice: 'simran_enhi_customer',
    ttsModel: 'bulbul:v4-flash',
    primaryLanguage: 'hi-IN',
    voicePace: 1.03,
    pronunciationInstructions: '',
    customPronunciations: [],
    systemPrompt: '',
    promptMode: 'structured'
  });

  const [baselineFields, setBaselineFields] = useState(null);
  const [undoStack, setUndoStack] = useState([]);
  const [isDirty, setIsDirty] = useState(false);
  const [advancedScriptDirty, setAdvancedScriptDirty] = useState(false);
  const [needsDraftRepair, setNeedsDraftRepair] = useState(false);
  const [saveState, setSaveState] = useState('saved'); // 'saved' | 'unsaved' | 'saving' | 'error'
  const [lastSavedAt, setLastSavedAt] = useState('');
  const [error, setError] = useState(null);
  const [recoveredDraftSnapshot, setRecoveredDraftSnapshot] = useState(null);

  // Modals & expandable sections
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [testModalOpen, setTestModalOpen] = useState(false);
  const [publishModalOpen, setPublishModalOpen] = useState(false);
  const [conflictState, setConflictState] = useState(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [showStorageDetails, setShowStorageDetails] = useState(false);
  const [showAdminPromptEditor, setShowAdminPromptEditor] = useState(false);
  const [showSuperAdminPanel, setShowSuperAdminPanel] = useState(false);
  const [superAdminSubTab, setSuperAdminSubTab] = useState('publish');
  const [playingPreview, setPlayingPreview] = useState('');

  // Property Knowledge quick-add form & filters
  const [newFaq, setNewFaq] = useState({ question: '', answer: '' });
  const [showAddKnowledge, setShowAddKnowledge] = useState(false);
  const [newKnowledge, setNewKnowledge] = useState({
    category: 'project_overview',
    title: '',
    claim: ''
  });
  const [savingKnowledge, setSavingKnowledge] = useState(false);
  const [knowledgeFilter, setKnowledgeFilter] = useState('approved'); // 'approved' | 'needs_review' | 'blocked' | 'all'
  const [togglingKnowledgeId, setTogglingKnowledgeId] = useState('');
  const [syncingKnowledgeSarvam, setSyncingKnowledgeSarvam] = useState(false);
  const [knowledgeSyncNotice, setKnowledgeSyncNotice] = useState('');

  const autoSaveTimerRef = useRef(null);
  const hydratingRef = useRef(false);
  const inFlightSaveRef = useRef(null);
  const editEpochRef = useRef(0);
  const advancedDraftConfigRef = useRef(null);
  const simpleEditsAfterAdvancedRef = useRef(false);

  const selectedAgent = useMemo(
    () => agents.find((a) => a.agentId === selectedAgentId) || agents[0] || null,
    [agents, selectedAgentId]
  );

  const activeDraftOrLiveVersion = useMemo(
    () =>
      findCurrentAgentDraft(versionsData.versions || [], versionsData.statusSummary) ||
      selectAuthoritativeVersion(versionsData.versions || [], selectedVersionId, versionsData.statusSummary),
    [versionsData.statusSummary, versionsData.versions, selectedVersionId]
  );

  const hydrateFieldsFromVersion = useCallback((agentDoc, versionDoc, pronState) => {
    if (!agentDoc) return;
    hydratingRef.current = true;
    const cfg = versionDoc?.editedConfig || agentDoc || {};
    const storedSalesPitch = String(cfg.salesPitch ?? '');
    const safeSalesPitch = sanitizeRejectedLocationClaims(storedSalesPitch);
    const storedSystemPrompt = String(cfg.systemPrompt ?? agentDoc.systemPrompt ?? '');
    const safeSystemPrompt = sanitizeRejectedLocationClaims(storedSystemPrompt);
    const storedKnowledgeNotes = String(cfg.knowledgeNotes ?? agentDoc.knowledgeNotes ?? '');
    const safeKnowledgeNotes = sanitizeRejectedLocationClaims(storedKnowledgeNotes);
    const storedConversationRules = Array.isArray(cfg.conversationRules) ? cfg.conversationRules : [];
    const safeConversationRules = sanitizeTextList(storedConversationRules);
    const storedObjectionHandling = Array.isArray(cfg.objectionHandling) ? cfg.objectionHandling : [];
    const safeObjectionHandling = sanitizeTextList(storedObjectionHandling);
    const storedDiscoveryQuestions = Array.isArray(cfg.discoveryQuestions) ? cfg.discoveryQuestions : [];
    const safeDiscoveryQuestions = sanitizeTextList(storedDiscoveryQuestions);
    const storedHandoffConditions = Array.isArray(cfg.handoffConditions) ? cfg.handoffConditions : [];
    const safeHandoffConditions = sanitizeTextList(storedHandoffConditions);
    const storedFaqs = Array.isArray(cfg.faqs) ? cfg.faqs : [];
    const safeFaqs = sanitizeFaqs(storedFaqs);
    const storedPronunciationInstructions = String(cfg.pronunciationInstructions ?? '');
    const safePronunciationInstructions = sanitizeRejectedLocationClaims(storedPronunciationInstructions);
    const storedClosing = String(cfg.closing ?? '');
    const safeClosing = sanitizeRejectedLocationClaims(storedClosing);
    const needsDraftRepair = safeSalesPitch !== storedSalesPitch ||
      safeSystemPrompt !== storedSystemPrompt || safeKnowledgeNotes !== storedKnowledgeNotes ||
      JSON.stringify(safeConversationRules) !== JSON.stringify(storedConversationRules) ||
      JSON.stringify(safeObjectionHandling) !== JSON.stringify(storedObjectionHandling) ||
      JSON.stringify(safeDiscoveryQuestions) !== JSON.stringify(storedDiscoveryQuestions) ||
      JSON.stringify(safeHandoffConditions) !== JSON.stringify(storedHandoffConditions) ||
      JSON.stringify(safeFaqs) !== JSON.stringify(storedFaqs) ||
      safePronunciationInstructions !== storedPronunciationInstructions || safeClosing !== storedClosing;
    const parsedProp = parsePropertyFieldsFromNotes(safeKnowledgeNotes);

    const hiMap =
      pronState?.pronunciations?.Hindi ||
      pronState?.pronunciations?.['hi-IN'] ||
      cfg?.pronunciations?.Hindi ||
      cfg?.pronunciations?.['hi-IN'] ||
      agentDoc?.pronunciations?.Hindi ||
      agentDoc?.pronunciations?.['hi-IN'] ||
      {};
    const customList = Object.entries(hiMap).map(([term, spoken]) => ({ term, spoken }));
    if (!customList.some((x) => x.term.toLowerCase() === 'm2w realty')) {
      customList.unshift({ term: 'M2W Realty', spoken: 'एम टू डब्ल्यू रियल्टी' });
    }

    const rawLang = String(cfg.primaryLanguage || agentDoc.primaryLanguage || 'hi-IN').trim();
    const normalizedLang =
      rawLang === 'en-IN' || /^english$/i.test(rawLang)
        ? 'en-IN'
        : rawLang === 'en-hi'
          ? 'en-hi'
          : 'hi-IN';

    const hydrated = {
      assistantDisplayName: 'Riya',
      inboundGreeting: cfg.inboundGreeting ?? agentDoc.inboundGreeting ?? '',
      outboundGreeting: cfg.outboundGreeting ?? agentDoc.outboundGreeting ?? '',
      salesPitch: safeSalesPitch,
      speakingInstructionsText: extractSpeakingRulesDefault(cfg),
      objectionHandlingText: extractObjectionsDefault(cfg),
      projectName: parsedProp.projectName || agentDoc.business || 'Bambora Farms',
      location: parsedProp.location,
      propertyTypes: parsedProp.propertyTypes,
      amenities: parsedProp.amenities,
      pricingDetails: parsedProp.pricingDetails,
      faqs: safeFaqs,
      voice: cfg.voice ?? agentDoc.voice ?? '',
      ttsModel: cfg.ttsModel ?? agentDoc.ttsModel ?? '', 
      primaryLanguage: normalizedLang,
      voicePace: Number(cfg.voicePace ?? agentDoc.voicePace ?? 1.03),
      pronunciationInstructions: safePronunciationInstructions,
      customPronunciations: customList,
      systemPrompt: safeSystemPrompt,
      promptMode: cfg.promptMode ?? 'structured'
    };

    advancedDraftConfigRef.current = null;
    simpleEditsAfterAdvancedRef.current = false;
    setAdvancedScriptDirty(false);
    setNeedsDraftRepair(needsDraftRepair);
    editEpochRef.current += needsDraftRepair ? 1 : 0;
    setFields(hydrated);
    setBaselineFields(hydrated);
    setUndoStack([]);
    setIsDirty(needsDraftRepair);
    setSaveState(needsDraftRepair ? 'unsaved' : 'saved');
    setTimeout(() => {
      hydratingRef.current = false;
    }, 50);
  }, []);

  const loadAgentWorkspace = useCallback(
    async (agentId, { preserveDirty = false, explicitVersionId = '' } = {}) => {
      if (!agentId) return null;
      try {
        const [vRes, kbRes, pronRes] = await Promise.all([
          apiFetch(`/api/agents/${agentId}/versions${explicitVersionId ? `?versionId=${encodeURIComponent(explicitVersionId)}` : ''}`, { cache: 'no-store' }),
          apiFetch('/api/knowledge'),
          apiFetch(`/api/agents/${agentId}/pronunciations`).catch(() => null)
        ]);

        const nextVersions = vRes.versions || [];
        setVersionsData({
          versions: nextVersions,
          liveState: vRes.liveState || null,
          statusSummary: vRes.statusSummary || null,
          audits: vRes.audits || [],
          persistence: vRes.persistence || null,
          crmEndpoints: vRes.crmEndpoints || null
        });
        setKnowledgeItems(kbRes.items || []);
        if (pronRes) setPronunciationData(pronRes);

        const preferredVersion = selectAuthoritativeVersion(
          nextVersions,
          explicitVersionId || (preserveDirty ? selectedVersionId : ''),
          vRes.statusSummary
        );

        if (preferredVersion && (!preserveDirty || !selectedVersionId || explicitVersionId)) {
          setSelectedVersionId(preferredVersion.versionId);
        }

        if (!preserveDirty) {
          const agentDoc = agents.find((a) => a.agentId === agentId) || null;
          if (agentDoc) {
            hydrateFieldsFromVersion(agentDoc, preferredVersion, pronRes);
          }
        }
        return vRes;
      } catch (err) {
        setError(humanizeError(err));
        return null;
      }
    },
    [agents, hydrateFieldsFromVersion, selectedVersionId]
  );

  const loadInitialData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [agentsRes, voicesRes, kbRes] = await Promise.all([
        apiFetch('/api/agents'),
        apiFetch('/api/agents/voices').catch(() => ({ models: [] })),
        apiFetch('/api/knowledge').catch(() => ({ items: [] }))
      ]);
      const list = agentsRes.agents || [];
      setAgents(list);
      setVoicesCatalog(normalizeVoiceModelsCatalog(voicesRes));
      setKnowledgeItems(kbRes.items || []);

      const primary =
        list.find((a) => a.agentId === 'agent-bambora-sales') ||
        list[0] ||
        null;

      if (primary) {
        setSelectedAgentId(primary.agentId);
        const [vRes, pronRes] = await Promise.all([
          apiFetch(`/api/agents/${primary.agentId}/versions`, { cache: 'no-store' }),
          apiFetch(`/api/agents/${primary.agentId}/pronunciations`).catch(() => null)
        ]);
        const nextVersions = vRes.versions || [];
        setVersionsData({
          versions: nextVersions,
          liveState: vRes.liveState || null,
          statusSummary: vRes.statusSummary || null,
          audits: vRes.audits || [],
          persistence: vRes.persistence || null,
          crmEndpoints: vRes.crmEndpoints || null
        });
        if (pronRes) setPronunciationData(pronRes);

        const preferredVersion = selectAuthoritativeVersion(nextVersions, '', vRes.statusSummary);

        if (preferredVersion) {
          setSelectedVersionId(preferredVersion.versionId);
        }
        hydrateFieldsFromVersion(primary, preferredVersion, pronRes);
      }
    } catch (err) {
      setError(humanizeError(err));
      setSaveState('error');
    } finally {
      setLoading(false);
    }
  }, [hydrateFieldsFromVersion]);

  useEffect(() => {
    loadInitialData();
  }, [loadInitialData]);

  const updateField = (key, value) => {
    if (!canEdit) return;
    editEpochRef.current += 1;
    if (advancedDraftConfigRef.current) simpleEditsAfterAdvancedRef.current = true;
    setFields((prev) => {
      setUndoStack((stack) => [...stack.slice(-19), prev]);
      return { ...prev, [key]: value };
    });
    setIsDirty(true);
    setSaveState('unsaved');
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack((stack) => stack.slice(0, -1));
    setFields(previous);
    const stillDirty = JSON.stringify(previous) !== JSON.stringify(baselineFields);
    setIsDirty(stillDirty);
    setSaveState(stillDirty ? 'unsaved' : 'saved');
  };

  const handleCancelChanges = () => {
    if (!baselineFields) return;
    setFields(baselineFields);
    advancedDraftConfigRef.current = null;
    simpleEditsAfterAdvancedRef.current = false;
    setAdvancedScriptDirty(false);
    setUndoStack([]);
    setIsDirty(false);
    setSaveState('saved');
    setError(null);
  };

  // Forbidden pronunciation check
  const hasForbiddenPronunciation = useMemo(() => {
    const combined = [
      fields.inboundGreeting,
      fields.outboundGreeting,
      fields.salesPitch,
      fields.speakingInstructionsText,
      fields.pronunciationInstructions,
      ...fields.customPronunciations.map((p) => p.spoken)
    ].join('\n');
    let inNegativeList = false;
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
        return true;
      }
    }
    return false;
  }, [fields]);

  const buildEditedConfigPayload = useCallback(
    (sourceFields = fields) => {
      const baseCfg = advancedDraftConfigRef.current || activeDraftOrLiveVersion?.editedConfig || {};
      const knowledgeNotes = buildKnowledgeNotesFromPropertyFields(
        sourceFields,
        baseCfg.knowledgeNotes ?? selectedAgent?.knowledgeNotes ?? ''
      );
      const conversationRules = String(sourceFields.speakingInstructionsText || '')
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-•*]\s*/, '').trim())
        .filter(Boolean);
      const objectionHandling = String(sourceFields.objectionHandlingText || '')
        .split(/\r?\n/)
        .map((line) => line.replace(/^[-•*]\s*/, '').trim())
        .filter(Boolean);

      const basePron =
        pronunciationData?.pronunciations ||
        baseCfg.pronunciations ||
        selectedAgent?.pronunciations ||
        {};
      const hiMap = {
        ...(basePron.Hindi || basePron['hi-IN'] || {})
      };
      for (const row of sourceFields.customPronunciations || []) {
        const t = String(row.term || '').trim();
        const s = String(row.spoken || '').trim();
        if (t && s) hiMap[t] = s;
      }
      hiMap['M2W Realty'] = 'एम टू डब्ल्यू रियल्टी';
      hiMap['M2W'] = 'एम टू डब्ल्यू';

      const pronunciations = {
        Hindi: hiMap,
        English: {
          'M2W Realty': 'M two W Realty',
          M2W: 'M two W',
          ...(basePron.English || {})
        }
      };

      return {
        ...baseCfg,
        name: selectedAgent?.name || 'Bambora Farms Sales Agent',
        primaryLanguage: sourceFields.primaryLanguage || 'hi-IN',
        ttsModel: sourceFields.ttsModel || 'bulbul:v4-flash',
        voice: sourceFields.voice || 'simran_enhi_customer',
        voicePace: Number(sourceFields.voicePace) || 1.03,
        inboundGreeting: sourceFields.inboundGreeting,
        outboundGreeting: sourceFields.outboundGreeting,
        salesPitch: sourceFields.salesPitch,
        conversationRules,
        objectionHandling,
        knowledgeNotes,
        faqs: Array.isArray(sourceFields.faqs) ? sourceFields.faqs : [],
        pronunciationInstructions: sourceFields.pronunciationInstructions,
        pronunciations,
        systemPrompt: sourceFields.systemPrompt,
        promptMode: sourceFields.promptMode || baseCfg.promptMode || 'structured'
      };
    },
    [activeDraftOrLiveVersion, fields, pronunciationData, selectedAgent]
  );

  const applyAdvancedConfigToSimpleFields = useCallback((config) => {
    if (!config) return;
    advancedDraftConfigRef.current = config;
    simpleEditsAfterAdvancedRef.current = false;
    const propertyFields = parsePropertyFieldsFromNotes(config.knowledgeNotes ?? '');
    const hindiPronunciations = config.pronunciations?.Hindi || config.pronunciations?.['hi-IN'] || {};
    const mapped = {
      ...fields,
      inboundGreeting: config.inboundGreeting ?? fields.inboundGreeting,
      outboundGreeting: config.outboundGreeting ?? fields.outboundGreeting,
      salesPitch: config.salesPitch ?? fields.salesPitch,
      speakingInstructionsText: Array.isArray(config.conversationRules)
        ? config.conversationRules.join('\n')
        : fields.speakingInstructionsText,
      objectionHandlingText: Array.isArray(config.objectionHandling)
        ? config.objectionHandling.join('\n')
        : fields.objectionHandlingText,
      projectName: propertyFields.projectName,
      location: propertyFields.location,
      propertyTypes: propertyFields.propertyTypes,
      amenities: propertyFields.amenities,
      pricingDetails: propertyFields.pricingDetails,
      faqs: Array.isArray(config.faqs) ? config.faqs : fields.faqs,
      voice: config.voice ?? fields.voice,
      ttsModel: config.ttsModel ?? fields.ttsModel,
      primaryLanguage: config.primaryLanguage ?? fields.primaryLanguage,
      voicePace: config.voicePace ?? fields.voicePace,
      pronunciationInstructions: config.pronunciationInstructions ?? fields.pronunciationInstructions,
      customPronunciations: Object.entries(hindiPronunciations).map(([term, spoken]) => ({ term, spoken })),
      systemPrompt: config.systemPrompt ?? fields.systemPrompt,
      promptMode: config.promptMode ?? fields.promptMode
    };
    editEpochRef.current += 1;
    setFields(mapped);
    setIsDirty(true);
    setAdvancedScriptDirty(true);
    setSaveState('unsaved');
  }, [fields]);

  const saveDraftToBackend = useCallback(
    async ({ overrideRevision = undefined, forceKeepMyChanges = false, silent = false, editedConfigOverride = null, labelOverride = undefined, commitNotesOverride = undefined } = {}) => {
      if (!selectedAgent || !canEdit) return activeDraftOrLiveVersion;
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      let latestFromInFlight = null;
      if (inFlightSaveRef.current) {
        try {
          latestFromInFlight = await inFlightSaveRef.current;
        } catch {
          // A later save may still use the latest revision and current form values.
        }
      }
      if (hasForbiddenPronunciation) {
        const pronErr = {
          title: 'Brand Pronunciation Correction Needed',
          message:
            'M2W Realty must always be pronounced "एम टू डब्ल्यू रियल्टी" and never "एम दो डब्ल्यू रियल्टी". Please remove "एम दो डब्ल्यू" before saving.'
        };
        setError(pronErr);
        setSaveState('error');
        throw new Error(pronErr.message);
      }

      const saveEditEpoch = editEpochRef.current;
      setSaveState('saving');
      if (!silent) setError(null);

      const simpleConfig = buildEditedConfigPayload(fields);
      const editedConfig = editedConfigOverride || (advancedDraftConfigRef.current
        ? simpleEditsAfterAdvancedRef.current
          ? { ...advancedDraftConfigRef.current, ...simpleConfig }
          : advancedDraftConfigRef.current
        : simpleConfig);
      const baseVersion = latestFromInFlight || activeDraftOrLiveVersion;
      const isEditingExistingDraft =
        baseVersion &&
        ['local_draft', 'synced_draft'].includes(baseVersion.lifecycleStatus);
      const expectedRevision =
        overrideRevision !== undefined
          ? overrideRevision
          : isEditingExistingDraft
            ? baseVersion.revision
            : undefined;

      const runSave = async () => {
        try {
          const draftRes = await apiFetch(`/api/agents/${selectedAgent.agentId}/versions/draft`, {
            method: 'POST',
            body: JSON.stringify({
              versionId: isEditingExistingDraft ? baseVersion.versionId : undefined,
              expectedRevision,
              forceKeepMyChanges: Boolean(forceKeepMyChanges),
              ...(labelOverride !== undefined ? { label: labelOverride } : {}),
              commitNotes: commitNotesOverride ?? 'Updated from M2W AI Assistant editor',
              editedConfig
            })
          });

          const savedVersion = draftRes?.version || null;
          if (!savedVersion?.versionId) {
            throw new Error('The CRM did not return a saved draft revision. The draft remains Not Saved.');
          }
          setSelectedVersionId(savedVersion.versionId);
          const refreshed = await loadAgentWorkspace(selectedAgent.agentId, {
            preserveDirty: true,
            explicitVersionId: savedVersion.versionId
          });
          const readbackVersion = refreshed?.versions?.find((v) => v.versionId === savedVersion.versionId) || null;
          const verifiedVersion = verifySavedDraftReadback(savedVersion, readbackVersion);

          if (editEpochRef.current === saveEditEpoch) {
            advancedDraftConfigRef.current = null;
            simpleEditsAfterAdvancedRef.current = false;
            setAdvancedScriptDirty(false);
            setNeedsDraftRepair(false);
            hydrateFieldsFromVersion(selectedAgent, verifiedVersion, pronunciationData);
            setSaveState('saved');
          } else {
            setIsDirty(true);
            setSaveState('unsaved');
          }
          setLastSavedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
          return verifiedVersion;
        } catch (err) {
          const errCode = err?.payload?.code || err?.code || '';
          if (
            err?.status === 409 ||
            errCode === 'CONCURRENT_EDIT_CONFLICT' ||
            errCode === 'DRAFT_REVISION_CONFLICT' ||
            errCode === 'REMOTE_DRAFT_CONFLICT'
          ) {
            setSaveState('unsaved');
            setConflictState({
              code: errCode || 'CONCURRENT_EDIT_CONFLICT',
              currentVersion: err?.payload?.currentVersion || null,
              message: err?.message || 'Newer changes are available.'
            });
            return null;
          }
          setSaveState('error');
          if (!silent) setError(humanizeError(err));
          throw err;
        } finally {
          inFlightSaveRef.current = null;
        }
      };

      const pending = runSave();
      inFlightSaveRef.current = pending;
      return pending;
    },
    [
      activeDraftOrLiveVersion,
      buildEditedConfigPayload,
      canEdit,
      fields,
      hasForbiddenPronunciation,
      hydrateFieldsFromVersion,
      loadAgentWorkspace,
      pronunciationData,
      selectedAgent
    ]
  );

  // Automatic draft saving when safe (debounced 2.5s after edits when no conflict is open)
  useEffect(() => {
    if (hydratingRef.current || !isDirty || !canEdit || conflictState || hasForbiddenPronunciation || needsDraftRepair) {
      return undefined;
    }
    if (versionsData.persistence?.mode && versionsData.persistence.mode !== 'mongodb') {
      return undefined;
    }
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
    }
    autoSaveTimerRef.current = setTimeout(() => {
      saveDraftToBackend({ silent: true }).catch(() => { });
    }, 2500);

    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [
    canEdit,
    conflictState,
    fields,
    hasForbiddenPronunciation,
    advancedScriptDirty,
    isDirty,
    needsDraftRepair,
    saveDraftToBackend,
    versionsData.persistence?.mode
  ]);

  // Conflict resolution handlers (Section 5)
  const handleReviewLatestChanges = async (latestVersion) => {
    setConflictBusy(true);
    try {
      setRecoveredDraftSnapshot({ ...fields });
      const refreshed = await loadAgentWorkspace(selectedAgent.agentId, { preserveDirty: false });
      const target =
        latestVersion ||
        refreshed?.versions?.find((v) => v.versionId === selectedVersionId) ||
        refreshed?.versions?.[0];
      if (target && selectedAgent) {
        hydrateFieldsFromVersion(selectedAgent, target, pronunciationData);
      }
      setConflictState(null);
    } finally {
      setConflictBusy(false);
    }
  };

  const handleKeepMyChanges = async (latestVersion) => {
    setConflictBusy(true);
    try {
      const latestRev = latestVersion?.revision ?? activeDraftOrLiveVersion?.revision;
      await saveDraftToBackend({
        overrideRevision: latestRev,
        forceKeepMyChanges: true,
        silent: false
      });
      setConflictState(null);
    } catch {
      // Error surfaced via saveDraftToBackend
    } finally {
      setConflictBusy(false);
    }
  };

  // Voice preview helper
  const handlePlayVoiceSample = async (sampleText, key = 'voice') => {
    if (playingPreview) return;
    setPlayingPreview(key);
    setError(null);
    try {
      const res = await apiFetch('/api/calls/tts', {
        method: 'POST',
        body: JSON.stringify({
          text:
            sampleText ||
            'नमस्ते! मैं प्रिया बोल रही हूँ, एम टू डब्ल्यू रियल्टी से। बम्बोरा फार्म्स में आपका स्वागत है।',
          languageCode: fields.primaryLanguage || 'hi-IN',
          speaker: fields.voice || 'simran_enhi_customer',
          model: fields.ttsModel || 'bulbul:v4-flash',
          pace: Number(fields.voicePace) || 1.03,
          agentId: selectedAgent?.agentId || ''
        })
      });
      if (res?.audioBase64) {
        const audio = new Audio(`data:${res.contentType || 'audio/wav'};base64,${res.audioBase64}`);
        audio.onended = () => setPlayingPreview('');
        audio.onerror = () => setPlayingPreview('');
        await audio.play();
      } else {
        setPlayingPreview('');
      }
    } catch (err) {
      setPlayingPreview('');
      setError(humanizeError(err));
    }
  };

  const handleAddApprovedKnowledgeFact = async (e) => {
    e.preventDefault();
    if (!newKnowledge.title.trim() || !newKnowledge.claim.trim() || !canEdit) return;
    setSavingKnowledge(true);
    setError(null);
    try {
      const res = await apiFetch('/api/knowledge', {
        method: 'POST',
        body: JSON.stringify({
          project: fields.projectName || 'Bambora Farms',
          category: newKnowledge.category || 'project_overview',
          title: newKnowledge.title.trim(),
          claim: newKnowledge.claim.trim(),
          verificationStatus: 'verified',
          allowedToStateOnCall: true,
          sourceReference: 'Approved in AI Assistant Property Information'
        })
      });
      if (res?.item) {
        setKnowledgeItems((prev) => [res.item, ...prev]);
      }
      setNewKnowledge({ category: 'project_overview', title: '', claim: '' });
      setShowAddKnowledge(false);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSavingKnowledge(false);
    }
  };

  const handleToggleKnowledgeStatus = async (item, approve) => {
    if (!canEdit || !item?.itemId) return;
    setTogglingKnowledgeId(item.itemId);
    setError(null);
    setKnowledgeSyncNotice('');
    try {
      const res = await apiFetch(`/api/agents/knowledge/items/${item.itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          verificationStatus: approve ? 'verified' : 'unverified',
          allowedToStateOnCall: Boolean(approve),
          sourceReference: approve
            ? item.sourceReference || 'Approved by Manager/Admin in Property Information'
            : item.sourceReference
        })
      });
      if (res?.item) {
        setKnowledgeItems((prev) =>
          prev.map((k) => (k.itemId === item.itemId ? res.item : k))
        );
      }
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setTogglingKnowledgeId('');
    }
  };

  const handleSyncKnowledgeToSarvam = async () => {
    if (!isAdmin) return;
    setSyncingKnowledgeSarvam(true);
    setError(null);
    setKnowledgeSyncNotice('');
    try {
      const res = await apiFetch('/api/agents/knowledge/items/sarvam/sync', {
        method: 'POST',
        body: JSON.stringify({ attachToAgent: true })
      });
      setKnowledgeSyncNotice(
        `Synced ${res?.verifiedFactCount ?? 0} approved property fact(s) to Riya’s live voice knowledge base.`
      );
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSyncingKnowledgeSarvam(false);
    }
  };

  // Compute Top Status Badge: Live | Changes Pending | Connection Issue
  const assistantHeaderStatus = useMemo(() => {
    const isBackup =
      versionsData.persistence?.mode && versionsData.persistence.mode !== 'mongodb';
    const liveFailed = versionsData.liveState && versionsData.liveState.ok === false;
    if (isBackup || liveFailed) {
      return {
        label: 'Connection Issue',
        tone: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
        dot: 'bg-rose-500'
      };
    }
    const hasDraftPending =
      isDirty || advancedScriptDirty || saveState === 'error' ||
      (activeDraftOrLiveVersion &&
        activeDraftOrLiveVersion.lifecycleStatus !== 'live' &&
        activeDraftOrLiveVersion.sarvamAppVersion !==
        versionsData.liveState?.actualLiveDeploymentVersion);

    if (hasDraftPending) {
      return {
        label: 'Changes Pending',
        tone: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
        dot: 'bg-amber-500'
      };
    }
    return {
      label: 'Live',
      tone: 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800',
      dot: 'bg-emerald-500'
    };
  }, [
    activeDraftOrLiveVersion,
    advancedScriptDirty,
    isDirty,
    saveState,
    versionsData.liveState,
    versionsData.persistence?.mode
  ]);

  const callingNumber =
    versionsData.liveState?.summary?.phoneNumbers?.[0] || OFFICIAL_CALLING_NUMBER;

  const availableSpeakers = useMemo(() => {
    const modelEntry =
      voicesCatalog.find((m) => m.model === (fields.ttsModel || 'bulbul:v4-flash')) ||
      voicesCatalog[0];
    return modelEntry?.speakers?.length ? modelEntry.speakers : DEFAULT_VOICE_SPEAKERS;
  }, [voicesCatalog, fields.ttsModel]);

  const currentVoiceLabel = useMemo(() => {
    const match = availableSpeakers.find((s) => s.id === fields.voice);
    return match?.label || fields.voice || 'Simran (Hindi / Hinglish)';
  }, [availableSpeakers, fields.voice]);

  const latestPublishedSummary = useMemo(() => {
    const liveVer = (versionsData.versions || []).find((v) => v.lifecycleStatus === 'live');
    const observedVersion = versionsData.liveState?.ok
      ? Number(versionsData.liveState?.summary?.appVersion)
      : null;
    const snapshotVersion = Number(liveVer?.sarvamAppVersion);
    if (
      liveVer?.lastPublishResult?.status === 'crm_revision_published_runtime_verified' &&
      liveVer?.lastPublishResult?.verified === true &&
      liveVer?.lastPublishResult?.crmRuntimeConfigured === true &&
      Number.isInteger(observedVersion) &&
      observedVersion === snapshotVersion
    ) {
      return `CRM version ${liveVer.versionNumber}, revision ${liveVer.revision} read back through Sarvam on_start; effective call revision pending`;
    }
    const verifiedMatch = Boolean(
      liveVer &&
      Number.isInteger(observedVersion) &&
      observedVersion === snapshotVersion &&
      liveVer.lastPublishResult?.status === 'live_verified' &&
      liveVer.lastPublishResult?.verified === true &&
      liveVer.lastPublishResult?.crmRuntimeConfigured === true &&
      liveVer.lastPublishResult?.crmRuntimeBehaviorVerified === true &&
      Number(liveVer.lastPublishResult?.observedVersion) === observedVersion
    );
    if (!verifiedMatch) {
      return Number.isInteger(observedVersion)
        ? `Sarvam v${observedVersion} observed; CRM published snapshot is unverified or mismatched`
        : 'Live deployment not verified by Sarvam read-back';
    }
    const dt = liveVer.sarvamSyncMeta?.deployedAt || liveVer.lastPublishResult.timestamp || liveVer.updatedAt || liveVer.createdAt;
    const dateLabel = dt
      ? new Date(dt).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
      : 'Verified';
    return `${liveVer.commitNotes || 'Live Calling Script'} (Sarvam v${observedVersion}, verified ${dateLabel})`;
  }, [versionsData.liveState, versionsData.versions]);

  const knowledgeCounts = useMemo(() => {
    const all = knowledgeItems || [];
    const approved = all.filter((i) => i.verificationStatus === 'verified' && i.allowedToStateOnCall);
    const needsReview = all.filter((i) => i.verificationStatus === 'unverified');
    const blocked = all.filter(
      (i) => i.verificationStatus === 'disputed' || i.verificationStatus === 'quarantined'
    );
    return {
      all: all.length,
      approved: approved.length,
      needsReview: needsReview.length,
      blocked: blocked.length
    };
  }, [knowledgeItems]);

  const filteredKnowledgeItems = useMemo(() => {
    const all = knowledgeItems || [];
    if (knowledgeFilter === 'approved') {
      return all.filter((i) => i.verificationStatus === 'verified' && i.allowedToStateOnCall);
    }
    if (knowledgeFilter === 'needs_review') {
      return all.filter((i) => i.verificationStatus === 'unverified');
    }
    if (knowledgeFilter === 'blocked') {
      return all.filter(
        (i) => i.verificationStatus === 'disputed' || i.verificationStatus === 'quarantined'
      );
    }
    return all;
  }, [knowledgeItems, knowledgeFilter]);

  if (loading) {
    return (
      <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
        Loading Riya AI Assistant...
      </div>
    );
  }

  const isBackupStorage =
    versionsData.persistence?.mode && versionsData.persistence.mode !== 'mongodb';

  return (
    <div className="space-y-6 pb-12">
      {/* SECTION 6: SIMPLIFIED SYSTEM WARNING FOR BACKUP STORAGE */}
      {isBackupStorage && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="font-semibold text-amber-950 dark:text-amber-100">
              Customer data is temporarily using backup storage.
            </span>
          </div>
          {isAdmin && (
            <button
              type="button"
              onClick={() => setShowStorageDetails((prev) => !prev)}
              className="rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 px-2.5 py-1 font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/50"
            >
              {showStorageDetails ? 'Hide Details' : 'View Details'}
            </button>
          )}
          {isAdmin && showStorageDetails && (
            <div className="w-full pt-2 mt-1 border-t border-amber-200/80 dark:border-amber-800/60 text-[11px] text-amber-900 dark:text-amber-200">
              Primary MongoDB connection is currently unavailable ({versionsData.persistence?.summary || 'using local backup store'}). Live assistant publishing is paused until primary database storage is verified.
            </div>
          )}
        </div>
      )}

      {error && <FriendlyErrorNotice error={error} onDismiss={() => setError(null)} />}

      {needsDraftRepair && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 text-xs text-amber-950 dark:text-amber-100">
          This saved CRM draft contained an unapproved location claim. The editor has replaced only that wording using the approved-information rule. Click <strong>Save Draft</strong> to persist this correction; the live Sarvam deployment is unchanged.
        </div>
      )}

      {versionsData.statusSummary?.remoteDriftDetected && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800/80 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <div>
              <p className="font-bold text-amber-950 dark:text-amber-100">
                {versionsData.statusSummary.remoteDriftMessage || 'Assistant settings were changed outside the CRM. Review differences.'}
              </p>
              <p className="text-[11px] text-amber-800 dark:text-amber-200/90">
                Your M2W Realty CRM script remains the authoritative source and was not overwritten.
              </p>
            </div>
          </div>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setPublishModalOpen(true)}
                className="rounded-lg bg-teal-600 hover:bg-teal-500 text-white px-3 py-1.5 font-semibold"
              >
                Keep CRM Version &amp; Publish
              </button>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => {
                    setShowSuperAdminPanel(true);
                    setSuperAdminSubTab('script');
                  }}
                  className="rounded-lg border border-amber-400 dark:border-amber-700 bg-white dark:bg-slate-900 px-3 py-1.5 font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/50"
                >
                  Review Differences
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {recoveredDraftSnapshot && (
        <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/80 dark:bg-indigo-950/30 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-indigo-950 dark:text-indigo-200 font-medium">
            You are viewing the latest saved version. We kept a temporary copy of your earlier unsaved edits in case you want to restore them.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setFields(recoveredDraftSnapshot);
                setRecoveredDraftSnapshot(null);
                setIsDirty(true);
                setSaveState('unsaved');
              }}
              className="rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white px-3 py-1 font-semibold"
            >
              Restore My Earlier Edits
            </button>
            <button
              type="button"
              onClick={() => setRecoveredDraftSnapshot(null)}
              className="rounded-lg border border-indigo-300 dark:border-indigo-800 px-2.5 py-1 font-semibold text-indigo-800 dark:text-indigo-300"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* SECTION 2 & 4: TOP ASSISTANT SUMMARY HEADER + TWO MAIN PRIMARY ACTIONS */}
      <div className="rounded-2xl border border-slate-200/90 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          {/* Assistant Identity Summary */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-slate-100">
                Assistant Name: {fields.assistantDisplayName || 'Riya'}
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold ${assistantHeaderStatus.tone}`}
              >
                <span className={`w-2 h-2 rounded-full ${assistantHeaderStatus.dot}`} />
                Status: {assistantHeaderStatus.label}
              </span>
              {!canEdit && (
                <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <Lock className="w-3 h-3" />
                  View &amp; Test Only (Sales Executive)
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-xs text-slate-600 dark:text-slate-300">
              <span className="inline-flex items-center gap-1.5">
                <Building2 className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                <strong>Project:</strong> {fields.projectName || 'Bambora Farms'}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Volume2 className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                <strong>Voice:</strong> {currentVoiceLabel}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <MessageSquare className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                <strong>Language:</strong> {LANGUAGE_LABELS[fields.primaryLanguage] || 'Hindi / Hinglish'}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Phone className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                <strong>Calling Number:</strong> {callingNumber}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                <strong>Latest Published Changes:</strong> {latestPublishedSummary}
              </span>
            </div>
          </div>

          {/* ONLY TWO MAIN PRIMARY ACTIONS: TEST ASSISTANT & PUBLISH CHANGES */}
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setTestModalOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border-2 border-teal-600 dark:border-teal-500 bg-white dark:bg-slate-900 hover:bg-teal-50 dark:hover:bg-teal-950/40 px-4 py-2.5 text-xs font-bold text-teal-700 dark:text-teal-300 shadow-sm transition"
            >
              <Play className="w-4 h-4 fill-current" />
              Test Assistant
            </button>

            {canEdit && (
              <button
                type="button"
                disabled={isBackupStorage || hasForbiddenPronunciation}
                onClick={() => setPublishModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-500 text-white px-5 py-2.5 text-xs font-bold shadow-sm transition disabled:opacity-50"
              >
                <Rocket className="w-4 h-4" />
                Publish Changes
              </button>
            )}
          </div>
        </div>

        {/* SECTION 3: SIMPLE EDITING BAR (SAVED / UNSAVED STATUS + UNDO / CANCEL / SAVE DRAFT) */}
        {canEdit && (
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              {saveState === 'saving' ? (
                <span className="inline-flex items-center gap-1.5 text-teal-700 dark:text-teal-300 font-semibold">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  Saving draft...
                </span>
              ) : saveState === 'error' ? (
                <span className="inline-flex items-center gap-1.5 text-rose-700 dark:text-rose-300 font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  Not Saved — verify storage and retry
                </span>
              ) : isDirty || advancedScriptDirty ? (
                <span className="inline-flex items-center gap-1.5 text-amber-700 dark:text-amber-300 font-semibold">
                  <Clock className="w-3.5 h-3.5" />
                  {needsDraftRepair ? 'Safe correction pending — click Save Draft' : 'Unsaved changes (auto-saves shortly)'}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {versionsData.persistence?.mode === 'mongodb'
                    ? 'Saved to CRM database and read-back verified'
                    : versionsData.persistence?.mode === 'local-json'
                      ? 'Saved to verified local backup'
                      : 'Saved revision read-back verified'}{lastSavedAt ? ` at ${lastSavedAt}` : ''}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={undoStack.length === 0}
                onClick={handleUndo}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <Undo2 className="w-3.5 h-3.5" />
                Undo
              </button>
              <button
                type="button"
                disabled={!isDirty || advancedScriptDirty || needsDraftRepair}
                onClick={handleCancelChanges}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40"
              >
                <X className="w-3.5 h-3.5" />
                Cancel
              </button>
              <button
                type="button"
                disabled={!isDirty || saveState === 'saving' || hasForbiddenPronunciation}
                onClick={() => saveDraftToBackend({ silent: false })}
                className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 px-3 py-1.5 font-semibold disabled:opacity-40"
              >
                <Save className="w-3.5 h-3.5" />
                Save Draft
              </button>
            </div>
          </div>
        )}
      </div>

      {/* =====================================================================
          SECTION A: WHAT ASSISTANT SAYS
         ===================================================================== */}
      <Card>
        <CardHeader
          title="A. What Assistant Says"
          subtitle="Edit how Riya greets callers, explains Bambora Farms, speaks naturally, and handles common questions."
          action={
            canEdit && (
              <button
                type="button"
                onClick={() => setImportModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-teal-500 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 transition"
              >
                <FileUp className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                Import Script
              </button>
            )
          }
        />

        <div className="p-5 space-y-5 text-xs">
          {/* Greetings Row */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Greeting for Incoming Calls
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                First sentence Riya speaks when a customer calls {callingNumber}.
              </p>
              <textarea
                rows={3}
                readOnly={!canEdit}
                value={fields.inboundGreeting}
                onChange={(e) => updateField('inboundGreeting', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Greeting for Outgoing Calls
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                First sentence Riya speaks when calling an interested lead.
              </p>
              <textarea
                rows={3}
                readOnly={!canEdit}
                value={fields.outboundGreeting}
                onChange={(e) => updateField('outboundGreeting', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>
          </div>

          {/* Main Sales Script */}
          <div className="space-y-1.5">
            <label className="block font-bold text-slate-800 dark:text-slate-200">
              Main Sales Script
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Core conversation flow: how Riya introduces Bambora Farms, understands customer requirements, and invites them for a site visit.
            </p>
            <textarea
              rows={5}
              readOnly={!canEdit}
              value={fields.salesPitch}
              onChange={(e) => updateField('salesPitch', e.target.value)}
              placeholder="Write the main conversation flow and key questions Riya should ask..."
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
            />
          </div>

          {/* Natural Speaking Instructions & Objection Handling */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Natural Speaking Instructions
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Guidelines for tone, short sentences, polite listening, and natural Hindi / Hinglish style (one instruction per line).
              </p>
              <textarea
                rows={5}
                readOnly={!canEdit}
                value={fields.speakingInstructionsText}
                onChange={(e) => updateField('speakingInstructionsText', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Objection Handling
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                How Riya should respond when a caller is busy, asks for unverified discounts, or hesitates (one response per line).
              </p>
              <textarea
                rows={5}
                readOnly={!canEdit}
                value={fields.objectionHandlingText}
                onChange={(e) => updateField('objectionHandlingText', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>
          </div>

          {/* Admin-only expandable editor for full advanced script editing */}
          {isAdmin && (
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={() => setShowAdminPromptEditor((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-teal-700 dark:hover:text-teal-300"
              >
                {showAdminPromptEditor ? (
                  <ChevronUp className="w-4 h-4" />
                ) : (
                  <ChevronDown className="w-4 h-4" />
                )}
                Admin Only: Full Advanced Script &amp; System Prompt Editor
              </button>

              {showAdminPromptEditor && (
                <div className="mt-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-slate-800 dark:text-slate-200">
                      Complete System Prompt (Super Admin)
                    </span>
                    <span className="text-[11px] text-slate-500">
                      {String(fields.systemPrompt || '').length} characters
                    </span>
                  </div>
                  <textarea
                    rows={10}
                    value={fields.systemPrompt}
                    onChange={(e) => updateField('systemPrompt', e.target.value)}
                    className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 font-mono text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </Card>

      {/* =====================================================================
          SECTION B: PROPERTY INFORMATION
         ===================================================================== */}
      <Card>
        <CardHeader
          title="B. Property Information"
          subtitle="Verified project details and frequently asked questions Riya is approved to share with customers."
        />

        <div className="p-5 space-y-5 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Project Name
              </label>
              <input
                readOnly={!canEdit}
                value={fields.projectName}
                onChange={(e) => updateField('projectName', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Location
              </label>
              <input
                readOnly={!canEdit}
                value={fields.location}
                onChange={(e) => updateField('location', e.target.value)}
                placeholder="e.g. Approved project location confirmed by property team"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Property Types
              </label>
              <textarea
                rows={2}
                readOnly={!canEdit}
                value={fields.propertyTypes}
                onChange={(e) => updateField('propertyTypes', e.target.value)}
                placeholder="e.g. Farmhouse plots, weekend villas, gated agricultural plots"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Amenities
              </label>
              <textarea
                rows={2}
                readOnly={!canEdit}
                value={fields.amenities}
                onChange={(e) => updateField('amenities', e.target.value)}
                placeholder="e.g. Gated entry, internal roads, water & electricity, clubhouse"
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="block font-bold text-slate-800 dark:text-slate-200">
              Verified Pricing Details
            </label>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Riya will state only these approved pricing details and never invent unverified plot rates.
            </p>
            <textarea
              rows={2}
              readOnly={!canEdit}
              value={fields.pricingDetails}
              onChange={(e) => updateField('pricingDetails', e.target.value)}
              className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2.5 text-xs leading-relaxed focus:border-teal-500 focus:outline-none read-only:bg-slate-50 dark:read-only:bg-slate-900"
            />
          </div>

          {/* Frequently Asked Questions */}
          <div className="space-y-3 pt-2 border-t border-slate-100 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                  <HelpCircle className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                  Frequently Asked Questions &amp; Approved Property Answers
                </h4>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Common buyer questions and approved answers Riya uses during calls.
                </p>
              </div>
              {canEdit && (
                <button
                  type="button"
                  onClick={() => setShowAddKnowledge((prev) => !prev)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-50 dark:hover:bg-teal-950/40"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Property Fact
                </button>
              )}
            </div>

            {showAddKnowledge && canEdit && (
              <form
                onSubmit={handleAddApprovedKnowledgeFact}
                className="rounded-xl border border-teal-200 dark:border-teal-900/60 bg-teal-50/40 dark:bg-teal-950/20 p-3.5 space-y-2.5"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <input
                    required
                    value={newKnowledge.title}
                    onChange={(e) => setNewKnowledge((p) => ({ ...p, title: e.target.value }))}
                    placeholder="Topic (e.g. Farmhouse Plot Sizes)"
                    className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                  />
                  <input
                    required
                    value={newKnowledge.claim}
                    onChange={(e) => setNewKnowledge((p) => ({ ...p, claim: e.target.value }))}
                    placeholder="Approved answer Riya can state on calls..."
                    className="sm:col-span-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddKnowledge(false)}
                    className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1 font-semibold"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingKnowledge}
                    className="rounded-lg bg-teal-600 hover:bg-teal-500 text-white px-3.5 py-1 font-semibold"
                  >
                    {savingKnowledge ? 'Saving...' : 'Save Approved Fact'}
                  </button>
                </div>
              </form>
            )}

            {/* Script FAQs */}
            <div className="space-y-2">
              {(fields.faqs || []).map((faq, idx) => (
                <div
                  key={idx}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 p-3 flex items-start gap-2.5"
                >
                  <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      readOnly={!canEdit}
                      value={faq.question || ''}
                      onChange={(e) => {
                        const next = [...fields.faqs];
                        next[idx] = { ...next[idx], question: e.target.value };
                        updateField('faqs', next);
                      }}
                      placeholder="Customer question..."
                      className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-semibold"
                    />
                    <input
                      readOnly={!canEdit}
                      value={faq.answer || ''}
                      onChange={(e) => {
                        const next = [...fields.faqs];
                        next[idx] = { ...next[idx], answer: e.target.value };
                        updateField('faqs', next);
                      }}
                      placeholder="Riya's answer..."
                      className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                    />
                  </div>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() =>
                        updateField(
                          'faqs',
                          fields.faqs.filter((_, i) => i !== idx)
                        )
                      }
                      className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}

              {canEdit && (
                <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-800 p-3 flex flex-col sm:flex-row items-center gap-2">
                  <input
                    value={newFaq.question}
                    onChange={(e) => setNewFaq((p) => ({ ...p, question: e.target.value }))}
                    placeholder="Add a FAQ question (e.g. Can we visit on Sunday?)"
                    className="flex-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                  />
                  <input
                    value={newFaq.answer}
                    onChange={(e) => setNewFaq((p) => ({ ...p, answer: e.target.value }))}
                    placeholder="Answer (e.g. Yes, site visits are open 7 days a week with prior booking.)"
                    className="flex-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    disabled={!newFaq.question.trim() || !newFaq.answer.trim()}
                    onClick={() => {
                      updateField('faqs', [
                        ...(fields.faqs || []),
                        { question: newFaq.question.trim(), answer: newFaq.answer.trim() }
                      ]);
                      setNewFaq({ question: '', answer: '' });
                    }}
                    className="shrink-0 inline-flex items-center gap-1 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 px-3 py-1.5 font-semibold disabled:opacity-40"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add FAQ
                  </button>
                </div>
              )}
            </div>

            {/* Property Knowledge Base Facts (Approved / Needs Review / Not Approved for Calls) */}
            <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {[
                    { id: 'approved', label: `Approved Property Facts (${knowledgeCounts.approved})` },
                    { id: 'needs_review', label: `Needs Review (${knowledgeCounts.needsReview})` },
                    { id: 'blocked', label: `Not Approved for Calls (${knowledgeCounts.blocked})` },
                    { id: 'all', label: `All (${knowledgeCounts.all})` }
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setKnowledgeFilter(tab.id)}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${knowledgeFilter === tab.id
                        ? 'bg-teal-600 text-white'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70'
                        }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {isAdmin && (
                  <button
                    type="button"
                    disabled={syncingKnowledgeSarvam || knowledgeCounts.approved === 0}
                    onClick={handleSyncKnowledgeToSarvam}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-3 py-1.5 text-[11px] font-semibold text-teal-800 dark:text-teal-200 hover:bg-teal-100 disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingKnowledgeSarvam ? 'animate-spin' : ''}`} />
                    {syncingKnowledgeSarvam ? 'Syncing...' : 'Sync Approved Information to Assistant'}
                  </button>
                )}
              </div>

              {knowledgeSyncNotice && (
                <div className="rounded-xl border border-emerald-200 dark:border-emerald-800 bg-emerald-50/80 dark:bg-emerald-950/40 px-3 py-2 text-[11px] font-semibold text-emerald-800 dark:text-emerald-200">
                  {knowledgeSyncNotice}
                </div>
              )}

              {filteredKnowledgeItems.length === 0 ? (
                <p className="text-[11px] text-slate-500 dark:text-slate-400 py-2">
                  No property facts in this category.
                </p>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {filteredKnowledgeItems.slice(0, 12).map((item) => {
                    const isApproved =
                      item.verificationStatus === 'verified' && item.allowedToStateOnCall;
                    const isBlocked =
                      item.verificationStatus === 'disputed' ||
                      item.verificationStatus === 'quarantined';
                    return (
                      <div
                        key={item.itemId}
                        className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-3 flex flex-col justify-between gap-2.5"
                      >
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="space-y-0.5 min-w-0">
                            <p className="font-semibold text-slate-800 dark:text-slate-200">
                              {item.title}
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed break-words">
                              {item.claim}
                            </p>
                          </div>
                          <span
                            className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-bold ${isApproved
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                              : isBlocked
                                ? 'bg-rose-50 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                                : 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                              }`}
                          >
                            {isApproved
                              ? 'Approved Property Fact'
                              : isBlocked
                                ? 'Not Approved for Calls'
                                : 'Needs Review'}
                          </span>
                        </div>

                        {canEdit && !isBlocked && (
                          <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-100 dark:border-slate-800/80">
                            {isApproved ? (
                              <button
                                type="button"
                                disabled={togglingKnowledgeId === item.itemId}
                                onClick={() => handleToggleKnowledgeStatus(item, false)}
                                className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-[11px] font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-50"
                              >
                                {togglingKnowledgeId === item.itemId
                                  ? 'Updating...'
                                  : 'Move to Needs Review'}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={togglingKnowledgeId === item.itemId}
                                onClick={() => handleToggleKnowledgeStatus(item, true)}
                                className="rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white px-2.5 py-1 text-[11px] font-semibold"
                              >
                                {togglingKnowledgeId === item.itemId
                                  ? 'Approving...'
                                  : 'Approve for Calls'}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* =====================================================================
          SECTION C: VOICE & LANGUAGE
         ===================================================================== */}
      <Card>
        <CardHeader
          title="C. Voice & Language"
          subtitle="Choose Riya’s female voice, speaking language, speed, and brand pronunciation."
        />

        <div className="p-5 space-y-5 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Female Voice Selection */}
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Female Voice Selection
              </label>
              <div className="flex items-center gap-2">
                <select
                  disabled={!canEdit}
                  value={fields.voice}
                  onChange={(e) => updateField('voice', e.target.value)}
                  className="flex-1 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2.5 text-xs focus:border-teal-500 focus:outline-none disabled:opacity-60"
                >
                  {availableSpeakers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label || s.id}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={Boolean(playingPreview)}
                  onClick={() => handlePlayVoiceSample('', 'voice')}
                  className="shrink-0 inline-flex items-center gap-1.5 rounded-xl border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-950/60 px-3 py-2.5 font-semibold text-teal-700 dark:text-teal-300 hover:bg-teal-100"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  {playingPreview === 'voice' ? 'Playing...' : 'Listen'}
                </button>
              </div>
            </div>

            {/* Language */}
            <div className="space-y-1.5">
              <label className="block font-bold text-slate-800 dark:text-slate-200">
                Language
              </label>
              <select
                disabled={!canEdit}
                value={fields.primaryLanguage}
                onChange={(e) => updateField('primaryLanguage', e.target.value)}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2.5 text-xs focus:border-teal-500 focus:outline-none disabled:opacity-60"
              >
                <option value="hi-IN">Hindi / Hinglish</option>
                <option value="en-IN">Indian English</option>
                <option value="en-hi">Hindi / Hinglish (Bilingual)</option>
              </select>
            </div>

            {/* Speaking Speed */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="font-bold text-slate-800 dark:text-slate-200">
                  Speaking Speed
                </label>
                <span className="font-semibold text-teal-700 dark:text-teal-300">
                  {Number(fields.voicePace || 1.03).toFixed(2)}x
                </span>
              </div>
              <div className="flex items-center gap-2">
                {[
                  { label: 'Calm (0.95x)', value: 0.95 },
                  { label: 'Natural (1.03x)', value: 1.03 },
                  { label: 'Brisk (1.08x)', value: 1.08 }
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    disabled={!canEdit}
                    onClick={() => updateField('voicePace', preset.value)}
                    className={`flex-1 rounded-xl border px-2.5 py-2 text-[11px] font-semibold transition ${Math.abs(Number(fields.voicePace) - preset.value) < 0.02
                      ? 'border-teal-600 bg-teal-50 dark:bg-teal-950/60 text-teal-800 dark:text-teal-200'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 text-slate-600 dark:text-slate-400'
                      }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* BRAND PRONUNCIATION CARD */}
          <div className="rounded-2xl border border-teal-200 dark:border-teal-900/60 bg-teal-50/50 dark:bg-teal-950/20 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-teal-600 dark:text-teal-400" />
                  <span className="font-bold text-sm text-slate-900 dark:text-slate-100">
                    Brand Pronunciation Rule (Mandatory)
                  </span>
                </div>
                <p className="text-xs text-slate-700 dark:text-slate-300">
                  M2W Realty must be pronounced:{' '}
                  <strong className="text-teal-800 dark:text-teal-300 font-bold">
                    &ldquo;एम टू डब्ल्यू रियल्टी&rdquo;
                  </strong>{' '}
                  — Never:{' '}
                  <span className="line-through text-rose-600 dark:text-rose-400 font-semibold">
                    &ldquo;एम दो डब्ल्यू रियल्टी&rdquo;
                  </span>
                </p>
              </div>

              <button
                type="button"
                disabled={Boolean(playingPreview)}
                onClick={() =>
                  handlePlayVoiceSample(
                    'नमस्ते, मैं एम टू डब्ल्यू रियल्टी से प्रिया बोल रही हूँ।',
                    'brand'
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-teal-600 hover:bg-teal-500 text-white px-3.5 py-2 font-semibold shadow-sm"
              >
                <Volume2 className="w-3.5 h-3.5" />
                {playingPreview === 'brand' ? 'Playing...' : 'Hear "एम टू डब्ल्यू रियल्टी"'}
              </button>
            </div>

            {hasForbiddenPronunciation && (
              <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/50 p-3 text-rose-900 dark:text-rose-200 font-semibold">
                Forbidden phrase &ldquo;एम दो डब्ल्यू&rdquo; detected. Please replace it with &ldquo;एम टू डब्ल्यू रियल्टी&rdquo;.
              </div>
            )}

            {/* Custom Brand & Location Pronunciations */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
              {(fields.customPronunciations || []).map((row, idx) => {
                const isLockedBrand =
                  String(row.term || '').toLowerCase() === 'm2w realty';
                return (
                  <div
                    key={idx}
                    className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 p-2.5 flex items-center gap-2"
                  >
                    <input
                      readOnly={!canEdit || isLockedBrand}
                      value={row.term}
                      onChange={(e) => {
                        const next = [...fields.customPronunciations];
                        next[idx] = { ...next[idx], term: e.target.value };
                        updateField('customPronunciations', next);
                      }}
                      placeholder="Word (e.g. Bambora)"
                      className="w-28 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 px-2 py-1 text-[11px] font-semibold"
                    />
                    <span className="text-slate-400">→</span>
                    <input
                      readOnly={!canEdit || isLockedBrand}
                      value={row.spoken}
                      onChange={(e) => {
                        const next = [...fields.customPronunciations];
                        next[idx] = { ...next[idx], spoken: e.target.value };
                        updateField('customPronunciations', next);
                      }}
                      placeholder="Spoken Hindi"
                      className="flex-1 min-w-0 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-2 py-1 text-[11px]"
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </Card>

      {/* =====================================================================
          SECTION D: TRANSFER TO TEAM (HUMAN CALL TRANSFER)
         ===================================================================== */}
      {selectedAgent && (
        <div className="space-y-2">
          <HumanTransferCard
            agent={selectedAgent}
            user={user}
            uiMode="simple"
            onAgentUpdated={() => loadAgentWorkspace(selectedAgent.agentId, { preserveDirty: true })}
          />
        </div>
      )}

      {/* =====================================================================
          SECTION E: IMPROVE ASSISTANT (AI CALL LEARNING SUGGESTIONS)
         ===================================================================== */}
      {selectedAgent && (
        <div className="space-y-2">
          <AiImprovementsTab
            agent={selectedAgent}
            versions={versionsData.versions}
            selectedVersionId={activeDraftOrLiveVersion?.versionId || selectedVersionId}
            user={user}
            uiMode="simple"
            onAppliedToDraft={() => loadAgentWorkspace(selectedAgent.agentId, { preserveDirty: false })}
          />
        </div>
      )}

      {/* =====================================================================
          SECTION 1 & 8: SECURE SUPER ADMIN / ADVANCED AREA (HIDDEN FROM REGULAR USERS)
         ===================================================================== */}
      {isAdmin && (
        <div className="pt-4 border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={() => setShowSuperAdminPanel((prev) => !prev)}
            className="w-full rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/60 px-5 py-3.5 flex items-center justify-between text-xs font-bold text-slate-700 dark:text-slate-300 hover:border-slate-300 transition"
          >
            <span className="inline-flex items-center gap-2">
              <Sliders className="w-4 h-4 text-teal-600 dark:text-teal-400" />
              Super Admin &amp; Advanced Technical Controls (Call Forwarding, Version History, Rollback &amp; Diagnostics)
            </span>
            {showSuperAdminPanel ? (
              <ChevronUp className="w-4 h-4" />
            ) : (
              <ChevronDown className="w-4 h-4" />
            )}
          </button>

          {(showSuperAdminPanel || uiMode === 'advanced') && selectedAgent && (
            <div className="mt-4 space-y-4">
              <div className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                {[
                  { id: 'publish', label: 'Version History, Rollback & Sarvam Diagnostics' },
                  { id: 'transfer', label: 'Human Call Transfer Routing' },
                  { id: 'improvements', label: 'AI Call Learning Suggestions' },
                  { id: 'raw_script', label: 'Advanced Script & Diff Inspector' }
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setSuperAdminSubTab(tab.id)}
                    className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${superAdminSubTab === tab.id
                      ? 'bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {superAdminSubTab === 'publish' && (
                <TestPublishTab
                  agent={selectedAgent}
                  versions={versionsData.versions}
                  selectedVersionId={selectedVersionId || activeDraftOrLiveVersion?.versionId || ''}
                  onSelectVersionId={setSelectedVersionId}
                  liveState={versionsData.liveState}
                  statusSummary={versionsData.statusSummary}
                  audits={versionsData.audits}
                  persistence={versionsData.persistence}
                  crmEndpoints={versionsData.crmEndpoints}
                  isDirty={isDirty || advancedScriptDirty}
                  user={user}
                  uiMode="advanced"
                  onVersionsReload={() => loadAgentWorkspace(selectedAgent.agentId)}
                />
              )}

              {superAdminSubTab === 'transfer' && (
                <HumanTransferCard
                  agent={selectedAgent}
                  user={user}
                  uiMode="advanced"
                  onAgentUpdated={() => loadAgentWorkspace(selectedAgent.agentId)}
                />
              )}

              {superAdminSubTab === 'improvements' && (
                <AiImprovementsTab
                  agent={selectedAgent}
                  versions={versionsData.versions}
                  selectedVersionId={activeDraftOrLiveVersion?.versionId || selectedVersionId}
                  user={user}
                  uiMode="advanced"
                  onAppliedToDraft={() => loadAgentWorkspace(selectedAgent.agentId)}
                />
              )}

              {superAdminSubTab === 'raw_script' && (
                <SalesScriptTab
                  agent={selectedAgent}
                  versions={versionsData.versions}
                  selectedVersionId={selectedVersionId || activeDraftOrLiveVersion?.versionId || ''}
                  onSelectVersionId={setSelectedVersionId}
                  liveState={versionsData.liveState}
                  statusSummary={versionsData.statusSummary}
                  persistence={versionsData.persistence}
                  user={user}
                  uiMode="advanced"
                  onDraftConfigChange={applyAdvancedConfigToSimpleFields}
                  onSaveDraft={(draft) => saveDraftToBackend({ editedConfigOverride: draft.editedConfig, labelOverride: draft.label, commitNotesOverride: draft.commitNotes, silent: false })}
                  onDirtyChange={setAdvancedScriptDirty}
                  onVersionsReload={() => loadAgentWorkspace(selectedAgent.agentId)}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* MODALS */}
      <ImportScriptModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        agentId={selectedAgent?.agentId}
        onImported={async (res) => {
          const updated = await loadAgentWorkspace(selectedAgent?.agentId, {
            preserveDirty: false
          });
          if (res?.draftVersion && selectedAgent) {
            setSelectedVersionId(res.draftVersion.versionId);
            hydrateFieldsFromVersion(selectedAgent, res.draftVersion, pronunciationData);
          } else if (updated?.versions?.[0] && selectedAgent) {
            hydrateFieldsFromVersion(selectedAgent, updated.versions[0], pronunciationData);
          }
        }}
      />

      <TestAssistantModal
        open={testModalOpen}
        onClose={() => setTestModalOpen(false)}
        agent={selectedAgent}
        versionId={activeDraftOrLiveVersion?.versionId}
        versionDoc={activeDraftOrLiveVersion}
        onEnsureSavedDraft={async () => {
          if (isDirty && canEdit) {
            const saved = await saveDraftToBackend({ silent: true });
            return saved?.versionId || activeDraftOrLiveVersion?.versionId;
          }
          return activeDraftOrLiveVersion?.versionId;
        }}
        onVersionsReload={() => loadAgentWorkspace(selectedAgent?.agentId, { preserveDirty: true })}
      />

      <PublishChangesModal
        open={publishModalOpen}
        onClose={() => setPublishModalOpen(false)}
        agent={selectedAgent}
        versionDoc={activeDraftOrLiveVersion}
        liveVersion={(versionsData.versions || []).find((v) => v.lifecycleStatus === 'live') || null}
        isDirty={isDirty || advancedScriptDirty}
        user={user}
        persistence={versionsData.persistence}
        callingNumber={callingNumber}
        onSaveCompleteDraft={async () => {
          if (
            !isDirty &&
            !advancedScriptDirty &&
            activeDraftOrLiveVersion &&
            ['local_draft', 'synced_draft', 'committed', 'tested'].includes(
              activeDraftOrLiveVersion.lifecycleStatus
            )
          ) {
            return activeDraftOrLiveVersion;
          }
          if (advancedScriptDirty && !isDirty) {
            throw new Error('Save the Advanced Script draft before publishing.');
          }
          return saveDraftToBackend({ silent: false });
        }}
        onVersionsReload={() => loadAgentWorkspace(selectedAgent?.agentId, { preserveDirty: false })}
      />

      <DraftConflictModal
        open={Boolean(conflictState)}
        conflictState={conflictState}
        myFields={{
          inboundGreeting: fields.inboundGreeting,
          outboundGreeting: fields.outboundGreeting,
          salesPitch: fields.salesPitch,
          conversationRules: String(fields.speakingInstructionsText || '')
            .split(/\r?\n/)
            .filter(Boolean),
          objectionHandling: String(fields.objectionHandlingText || '')
            .split(/\r?\n/)
            .filter(Boolean),
          knowledgeNotes: buildKnowledgeNotesFromPropertyFields(fields),
          faqs: fields.faqs,
          voice: fields.voice,
          primaryLanguage: fields.primaryLanguage,
          voicePace: fields.voicePace,
          pronunciationInstructions: fields.pronunciationInstructions
        }}
        busy={conflictBusy}
        onReviewLatest={handleReviewLatestChanges}
        onKeepMyChanges={handleKeepMyChanges}
        onClose={() => setConflictState(null)}
      />
    </div>
  );
}
