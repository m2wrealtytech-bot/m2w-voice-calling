import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  CloudUpload,
  Download,
  FileText,
  Play,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Volume2
} from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import { humanizeError } from '../../lib/friendlyErrors.js';
import {
  Card,
  CardHeader,
  CollapsibleSection,
  FriendlyErrorNotice,
  StatusNotice,
  StatusPill
} from '../UI.jsx';

const DEFAULT_M2W_PRONUNCIATIONS = {
  Hindi: {
    M2W: 'एम टू डब्ल्यू',
    'M2W Realty': 'एम टू डब्ल्यू रियल्टी',
    Bambora: 'बम्बोरा'
  },
  English: {
    M2W: 'M two W',
    'M2W Realty': 'M two W Realty'
  }
};

const SAMPLE_PREVIEW_TEXT = {
  Hindi: 'नमस्ते! मैं M2W Realty से बोल रही हूँ। Bambora Farms के बारे में आप क्या जानना चाहेंगे?',
  English: 'Hello! This is M2W Realty calling about Bambora Farms.'
};

const LANGUAGE_LABELS = {
  Hindi: { code: 'hi-IN', badge: 'Hindi / Hinglish' },
  English: { code: 'en-IN', badge: 'Indian English' },
  Marathi: { code: 'mr-IN', badge: 'Marathi' },
  Gujarati: { code: 'gu-IN', badge: 'Gujarati' },
  Bengali: { code: 'bn-IN', badge: 'Bengali' },
  Tamil: { code: 'ta-IN', badge: 'Tamil' },
  Telugu: { code: 'te-IN', badge: 'Telugu' },
  Kannada: { code: 'kn-IN', badge: 'Kannada' },
  Malayalam: { code: 'ml-IN', badge: 'Malayalam' },
  Punjabi: { code: 'pa-IN', badge: 'Punjabi' }
};

function cloneDefaults() {
  return {
    Hindi: { ...DEFAULT_M2W_PRONUNCIATIONS.Hindi },
    English: { ...DEFAULT_M2W_PRONUNCIATIONS.English }
  };
}

function normalizeDict(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const src =
    raw.pronunciations && typeof raw.pronunciations === 'object' && !Array.isArray(raw.pronunciations)
      ? raw.pronunciations
      : raw;
  const out = {};
  for (const [rawLang, rawEntries] of Object.entries(src)) {
    const lang = String(rawLang || '').trim();
    if (!lang || !rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) continue;
    const clean = {};
    for (const [k, v] of Object.entries(rawEntries)) {
      const key = String(k ?? '').trim();
      const val = String(v ?? '').trim();
      if (key && val) clean[key] = val;
    }
    if (Object.keys(clean).length > 0) {
      out[lang] = clean;
    }
  }
  return out;
}

function resolveInitialDict(raw) {
  if (raw === undefined || raw === null) return cloneDefaults();
  return normalizeDict(raw);
}

function previewSpeechSubstitution(text, entries = {}) {
  const input = String(text || '');
  const sorted = Object.entries(entries || {})
    .map(([k, v]) => [String(k || '').trim(), String(v || '').trim()])
    .filter(([k, v]) => Boolean(k && v))
    .sort((a, b) => b[0].length - a[0].length || a[0].localeCompare(b[0]));

  if (!input.trim() || sorted.length === 0) return input;
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = (term) => {
    const start = /^[A-Za-z0-9_]$/.test(term[0]) ? '(?<![A-Za-z0-9_])' : '';
    const end = /^[A-Za-z0-9_]$/.test(term[term.length - 1]) ? '(?![A-Za-z0-9_])' : '';
    return `${start}${escape(term)}${end}`;
  };
  const lookup = new Map(sorted.map(([k, v]) => [k.toLowerCase(), v]));
  const regex = new RegExp(sorted.map(([k]) => boundary(k)).join('|'), 'gi');
  return input.replace(regex, (m) => lookup.get(m.toLowerCase()) ?? m);
}

export default function PronunciationDictionaryCard({
  agent,
  user,
  sarvamConfigured = false,
  voiceSettings = {},
  onSaved
}) {
  const [dict, setDict] = useState(() => resolveInitialDict(agent?.pronunciations));
  const [activeLang, setActiveLang] = useState('Hindi');
  const [newWord, setNewWord] = useState('');
  const [newSpoken, setNewSpoken] = useState('');
  const [customLangInput, setCustomLangInput] = useState('');
  const [previewText, setPreviewText] = useState(SAMPLE_PREVIEW_TEXT.Hindi);
  const [jsonText, setJsonText] = useState('');
  const [jsonError, setJsonError] = useState('');
  const [dirty, setDirty] = useState(false);

  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loadingRemote, setLoadingRemote] = useState(false);

  const [remoteState, setRemoteState] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState(null);
  const audioRef = useRef(null);
  const audioUrlRef = useRef('');

  const isAdmin = user?.role === 'admin';
  const canEdit = user?.role === 'admin' || user?.role === 'manager';

  const cleanupAudio = () => {
    if (audioRef.current) {
      try {
        audioRef.current.pause();
      } catch {
        // ignore
      }
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = '';
    }
  };

  useEffect(() => () => cleanupAudio(), []);

  useEffect(() => {
    if (!agent) return;
    const next = resolveInitialDict(agent.pronunciations);
    setDict(next);
    setJsonText(JSON.stringify({ pronunciations: next }, null, 2));
    setDirty(false);
    setNotice('');
    setError(null);
  }, [agent?.agentId, agent?.pronunciations]);

  const loadRemoteStatus = useCallback(async () => {
    if (!agent?.agentId || !isAdmin) return;
    setLoadingRemote(true);
    try {
      const res = await apiFetch(`/api/agents/${agent.agentId}/pronunciations?includeRemote=1`);
      setRemoteState(res?.remote || null);
    } catch {
      setRemoteState(null);
    } finally {
      setLoadingRemote(false);
    }
  }, [agent?.agentId, isAdmin]);

  useEffect(() => {
    loadRemoteStatus();
  }, [loadRemoteStatus]);

  const languages = useMemo(() => {
    const base = ['Hindi', 'English'];
    const extras = Object.keys(dict || {}).filter((l) => !base.includes(l));
    return [...base, ...extras];
  }, [dict]);

  const activeEntries = dict[activeLang] || {};
  const activeEntryRows = Object.entries(activeEntries);
  const spokenPreviewText = useMemo(
    () => previewSpeechSubstitution(previewText, activeEntries),
    [previewText, activeEntries]
  );
  const totalTermsCount = useMemo(
    () => Object.values(dict || {}).reduce((sum, entries) => sum + Object.keys(entries || {}).length, 0),
    [dict]
  );

  const commitDictEdit = (nextRaw) => {
    const clean = {};
    for (const [lang, entries] of Object.entries(nextRaw || {})) {
      if (entries && typeof entries === 'object' && Object.keys(entries).length > 0) {
        clean[lang] = { ...entries };
      }
    }
    setDict(clean);
    setJsonText(JSON.stringify({ pronunciations: normalizeDict(clean) }, null, 2));
    setDirty(true);
    setNotice('');
  };

  const handleSelectLanguage = (lang) => {
    setActiveLang(lang);
    const currentDefaultHindi = SAMPLE_PREVIEW_TEXT.Hindi;
    const currentDefaultEn = SAMPLE_PREVIEW_TEXT.English;
    if (!previewText || previewText === currentDefaultHindi || previewText === currentDefaultEn) {
      setPreviewText(SAMPLE_PREVIEW_TEXT[lang] || SAMPLE_PREVIEW_TEXT.Hindi);
    }
  };

  const handleAddLanguage = () => {
    const raw = customLangInput.trim();
    if (!raw) return;
    const formatted = raw.charAt(0).toUpperCase() + raw.slice(1);
    setActiveLang(formatted);
    if (!dict[formatted]) {
      setDict((prev) => ({ ...prev, [formatted]: {} }));
    }
    setCustomLangInput('');
  };

  const handleAddPair = () => {
    const word = newWord.trim();
    const spoken = newSpoken.trim();
    if (!word || !spoken) return;
    commitDictEdit({
      ...dict,
      [activeLang]: {
        ...(dict[activeLang] || {}),
        [word]: spoken
      }
    });
    setNewWord('');
    setNewSpoken('');
  };

  const handleUpdateSpoken = (word, nextSpoken) => {
    setDict((prev) => {
      const next = {
        ...prev,
        [activeLang]: {
          ...(prev[activeLang] || {}),
          [word]: nextSpoken
        }
      };
      setJsonText(JSON.stringify({ pronunciations: normalizeDict(next) }, null, 2));
      return next;
    });
    setDirty(true);
    setNotice('');
  };

  const handleRemovePair = (word) => {
    const nextLang = { ...(dict[activeLang] || {}) };
    delete nextLang[word];
    commitDictEdit({
      ...dict,
      [activeLang]: nextLang
    });
  };

  const handleRestoreDefaults = () => {
    const next = {
      ...dict,
      Hindi: { ...(dict.Hindi || {}), ...DEFAULT_M2W_PRONUNCIATIONS.Hindi },
      English: { ...(dict.English || {}), ...DEFAULT_M2W_PRONUNCIATIONS.English }
    };
    commitDictEdit(next);
    setNotice('M2W Realty Hindi & English default pronunciations restored locally. Click "Save Dictionary" to keep them.');
  };

  const handleApplyJson = () => {
    setJsonError('');
    try {
      const parsed = JSON.parse(jsonText || '{}');
      const normalized = normalizeDict(parsed);
      commitDictEdit(normalized);
      setNotice('JSON imported into editor. Click "Save Dictionary" or "Sync to Sarvam Draft" to apply.');
    } catch (err) {
      setJsonError(err?.message || 'Invalid JSON format.');
    }
  };

  const handleDownloadJson = () => {
    const payload = JSON.stringify({ pronunciations: normalizeDict(dict) }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${agent?.agentId || 'm2w'}-pronunciations-tts.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePlayPreview = async () => {
    if (!sarvamConfigured) {
      setError(humanizeError('AI voice key is not configured on the server yet.'));
      return;
    }
    const text = previewText.trim();
    if (!text) return;
    setPlaying(true);
    setError(null);
    cleanupAudio();
    try {
      const langMeta = LANGUAGE_LABELS[activeLang] || { code: 'hi-IN' };
      const res = await apiFetch('/api/calls/tts', {
        method: 'POST',
        body: JSON.stringify({
          text,
          languageCode: langMeta.code,
          model: voiceSettings.ttsModel || agent?.ttsModel || 'bulbul:v4-flash',
          speaker: voiceSettings.voice || agent?.voice || 'simran_enhi_customer',
          pace: Number(voiceSettings.voicePace ?? agent?.voicePace ?? 1.0),
          agentId: agent?.agentId || '',
          pronunciations: { pronunciations: normalizeDict(dict) }
        })
      });
      const bytes = Uint8Array.from(atob(res.audioBase64), (c) => c.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: res.contentType || 'audio/mp3' }));
      audioUrlRef.current = url;
      const audio = new Audio(url);
      audioRef.current = audio;
      audio.onended = () => cleanupAudio();
      await audio.play();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setPlaying(false);
    }
  };

  const handleSave = async () => {
    if (!agent?.agentId) return;
    setSaving(true);
    setError(null);
    setNotice('');
    try {
      const clean = normalizeDict(dict);
      const res = await apiFetch(`/api/agents/${agent.agentId}/pronunciations`, {
        method: 'PUT',
        body: JSON.stringify({ pronunciations: clean })
      });
      setDict(res.pronunciations || clean);
      setJsonText(JSON.stringify({ pronunciations: res.pronunciations || clean }, null, 2));
      setDirty(false);
      setNotice('Pronunciation dictionary saved! Browser voice & preview apply these rules immediately.');
      await onSaved?.(res.agent);
      if (isAdmin) await loadRemoteStatus();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSyncToSarvam = async () => {
    if (!agent?.agentId || !isAdmin) return;
    setSyncing(true);
    setError(null);
    setNotice('');
    try {
      const clean = normalizeDict(dict);
      const res = await apiFetch(`/api/agents/${agent.agentId}/pronunciations/sync-sarvam`, {
        method: 'POST',
        body: JSON.stringify({
          pronunciations: clean,
          exactReplace: false
        })
      });
      setDict(res.mergedPronunciations || clean);
      setJsonText(JSON.stringify({ pronunciations: res.mergedPronunciations || clean }, null, 2));
      setDirty(false);
      setNotice(
        res.verified
          ? `Uploaded & verified on Sarvam Draft (${res.appId}). Live phone callers stay untouched until you publish a version.`
          : `Uploaded to Sarvam Draft (${res.appId}). Refresh "Test & Publish" before committing a new version.`
      );
      await onSaved?.();
      await loadRemoteStatus();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <Card>
      <CardHeader
        title="Pronunciation Dictionary (Brand & Property Names)"
        subtitle="Teach the AI voice how to pronounce brand words like M2W, M2W Realty, or Bambora naturally without changing written transcripts."
        action={
          <div className="flex flex-wrap items-center gap-2">
            <StatusPill tone="slate">{totalTermsCount} active rule{totalTermsCount === 1 ? '' : 's'}</StatusPill>
            {dirty && <StatusPill tone="amber">Unsaved edits</StatusPill>}
            {isAdmin && remoteState?.connected && (
              <StatusPill tone={remoteState.inSyncWithLocal && !dirty ? 'emerald' : 'amber'}>
                {remoteState.inSyncWithLocal && !dirty ? 'Synced on Sarvam Draft' : 'Sarvam Draft Differs'}
              </StatusPill>
            )}
          </div>
        }
      />

      <div className="p-5 space-y-5">
        {error && <FriendlyErrorNotice error={error} onDismiss={() => setError(null)} />}
        {notice && (
          <StatusNotice type="success" title="Pronunciation Dictionary">
            {notice}
          </StatusNotice>
        )}

      {/* Language Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {languages.map((lang) => {
            const count = Object.keys(dict[lang] || {}).length;
            const selected = activeLang === lang;
            return (
              <button
                key={lang}
                type="button"
                onClick={() => handleSelectLanguage(lang)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                  selected
                    ? 'bg-teal-600 text-white shadow-xs'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                <span>{lang}</span>
                <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${selected ? 'bg-white/20 text-white' : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'}`}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={customLangInput}
              onChange={(e) => setCustomLangInput(e.target.value)}
              placeholder="Other language (e.g. Marathi)"
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs w-44"
            />
            <button
              type="button"
              onClick={handleAddLanguage}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              + Add
            </button>
            <button
              type="button"
              onClick={handleRestoreDefaults}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              Restore M2W Defaults
            </button>
          </div>
        )}
      </div>

      {/* Key-Value Table for Active Language */}
      <div className="space-y-2.5">
        <div className="grid grid-cols-12 gap-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500 px-1">
          <div className="col-span-4 sm:col-span-4">Exact Written Word</div>
          <div className="col-span-7 sm:col-span-7">
            How AI Should Pronounce It ({LANGUAGE_LABELS[activeLang]?.badge || activeLang})
          </div>
          <div className="col-span-1 text-right">Action</div>
        </div>

        {activeEntryRows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 px-4 py-4 text-xs text-slate-500">
            No {activeLang} pronunciation rules added yet. Add one below or click <strong>Restore M2W Defaults</strong>.
          </div>
        ) : (
          <div className="space-y-2">
            {activeEntryRows.map(([word, spoken]) => (
              <div key={word} className="grid grid-cols-12 gap-2 items-center">
                <div className="col-span-4 sm:col-span-4">
                  <div className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/70 px-3 py-2 text-xs font-semibold text-slate-900 dark:text-white truncate">
                    {word}
                  </div>
                </div>
                <div className="col-span-7 sm:col-span-7">
                  <input
                    value={spoken}
                    disabled={!canEdit}
                    onChange={(e) => handleUpdateSpoken(word, e.target.value)}
                    placeholder="Spoken phonetic spelling"
                    className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs disabled:bg-slate-100 dark:disabled:bg-slate-900"
                  />
                </div>
                <div className="col-span-1 flex justify-end">
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => handleRemovePair(word)}
                      aria-label={`Remove ${word}`}
                      className="p-2 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/30 transition"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {canEdit && (
          <div className="grid grid-cols-12 gap-2 items-center pt-1">
            <div className="col-span-4 sm:col-span-4">
              <input
                value={newWord}
                onChange={(e) => setNewWord(e.target.value)}
                placeholder="Word (e.g. Bambora)"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
              />
            </div>
            <div className="col-span-6 sm:col-span-6">
              <input
                value={newSpoken}
                onChange={(e) => setNewSpoken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddPair();
                  }
                }}
                placeholder={activeLang === 'Hindi' ? 'उच्चारण (e.g. बम्बोरा)' : 'Spoken form (e.g. Bam-bo-ra)'}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
              />
            </div>
            <div className="col-span-2 flex justify-end">
              <button
                type="button"
                disabled={!newWord.trim() || !newSpoken.trim()}
                onClick={handleAddPair}
                className="w-full inline-flex items-center justify-center gap-1 rounded-lg bg-slate-900 dark:bg-slate-800 hover:opacity-90 disabled:opacity-40 text-white px-3 py-2 text-xs font-semibold transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Add
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Live Speech Preview */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/50 p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-900 dark:text-white">
            <Volume2 className="w-4 h-4 text-teal-600" />
            Test Pronunciation Live ({activeLang})
          </div>
          <button
            type="button"
            disabled={playing || !previewText.trim()}
            onClick={handlePlayPreview}
            className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white px-3 py-1.5 text-xs font-semibold transition"
          >
            <Play className="w-3.5 h-3.5" />
            {playing ? 'Playing Voice...' : 'Play Spoken Preview'}
          </button>
        </div>
        <input
          value={previewText}
          onChange={(e) => setPreviewText(e.target.value)}
          className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
        />
        <div className="text-[11px] text-slate-600 dark:text-slate-300">
          <span className="font-semibold text-slate-700 dark:text-slate-200">Spoken text sent to AI voice:</span>{' '}
          <span className="font-mono text-teal-700 dark:text-teal-300">{spokenPreviewText}</span>
        </div>
      </div>

      {/* Advanced JSON Import / Export */}
      <CollapsibleSection
        title="Advanced: Import or Export Sarvam Pronunciation JSON (tts.json)"
        subtitle="Paste the Sarvam pronunciations JSON object directly or download your current dictionary"
      >
        <div className="space-y-3 pt-3">
          <textarea
            rows={7}
            value={jsonText}
            onChange={(e) => {
              setJsonText(e.target.value);
              setJsonError('');
            }}
            className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-3 text-xs font-mono leading-relaxed"
          />
          {jsonError && <div className="text-xs text-rose-600">{jsonError}</div>}
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <button
                type="button"
                onClick={handleApplyJson}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
              >
                <FileText className="w-3.5 h-3.5" />
                Apply JSON to Editor
              </button>
            )}
            <button
              type="button"
              onClick={handleDownloadJson}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              <Download className="w-3.5 h-3.5" />
              Download tts.json
            </button>
          </div>
        </div>
      </CollapsibleSection>

      {/* Footer Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100 dark:border-slate-800">
        <div className="text-[11px] text-slate-500 flex items-center gap-2">
          {isAdmin && (
            <button
              type="button"
              disabled={loadingRemote}
              onClick={loadRemoteStatus}
              className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:underline disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${loadingRemote ? 'animate-spin' : ''}`} />
              {loadingRemote ? 'Checking Sarvam Draft...' : 'Check Sarvam Draft'}
            </button>
          )}
          {isAdmin && remoteState?.connected && (
            <span>
              Sarvam Draft: <strong>{remoteState.summary}</strong>
              {remoteState.inSyncWithLocal && !dirty && (
                <CheckCircle2 className="inline w-3.5 h-3.5 ml-1 text-emerald-600" />
              )}
            </span>
          )}
          {isAdmin && remoteState && !remoteState.connected && (
            <span className="text-amber-700 dark:text-amber-300">
              Sarvam SSO not connected — connect in Test &amp; Publish to sync to Sarvam Draft.
            </span>
          )}
        </div>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 dark:bg-slate-800 hover:opacity-90 disabled:opacity-50 text-white px-4 py-2 text-xs font-semibold transition"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? 'Saving...' : 'Save Dictionary'}
            </button>
            {isAdmin && (
              <button
                type="button"
                disabled={syncing || saving}
                onClick={handleSyncToSarvam}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-4 py-2 text-xs font-semibold transition"
              >
                <CloudUpload className="w-3.5 h-3.5" />
                {syncing ? 'Syncing Draft...' : 'Sync to Sarvam Draft'}
              </button>
            )}
          </div>
        )}
      </div>
      </div>
    </Card>
  );
}
