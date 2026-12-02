import { useEffect, useState } from 'react';
import { CheckCircle2, Lock, PhoneForwarded, Play, Save, Volume2 } from 'lucide-react';
import { apiFetch } from '../../lib/api.js';
import { Card, CardHeader, CollapsibleSection, FriendlyErrorNotice, StatusNotice } from '../UI.jsx';
import PronunciationDictionaryCard from './PronunciationDictionaryCard.jsx';
import {
  DEFAULT_VOICE_SPEAKERS,
  HUMAN_HANDOFF_CHOICES,
  VOICE_PREVIEW_SAMPLE_TEXT,
  humanizeError,
  normalizeVoiceModelsCatalog
} from '../../lib/friendlyErrors.js';

export default function BasicSetupTab({
  agent,
  user,
  voicesCatalog = { models: [] },
  sarvamConfigured = false,
  uiMode = 'simple',
  onSaved,
  onDirtyChange,
  onGoToTransferTab
}) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [playingVoice, setPlayingVoice] = useState(false);
  const [savedMessage, setSavedMessage] = useState('');
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!agent) return;
    setForm({
      name: agent.name || '',
      business: agent.business || 'M2W Realty · Bambora Farms',
      role: agent.role || 'Senior Female Real Estate Sales Executive',
      primaryLanguage: agent.primaryLanguage || 'hi-IN',
      ttsModel: agent.ttsModel || 'bulbul:v4-flash',
      voice: agent.voice || 'simran_enhi_customer',
      voicePace: Number(agent.voicePace ?? 1.03),
      voicePitch: Number(agent.voicePitch ?? 0),
      voiceLoudness: Number(agent.voiceLoudness ?? 1.0),
      interruptionEnabled: agent.interruptionEnabled !== false,
      interruptionSensitivity: agent.interruptionSensitivity || 'medium',
      silenceDetectionMs: Number(agent.silenceDetectionMs ?? 850),
      minSpeechDurationMs: Number(agent.minSpeechDurationMs ?? 180),
      inboundGreeting: agent.inboundGreeting || '',
      outboundGreeting: agent.outboundGreeting || '',
      transferFallbackBehavior: agent.transferFallbackBehavior || 'schedule_callback',
      fallbackPhone: agent.fallbackPhone || '',
      maxCallMinutes: Math.max(1, Math.min(30, Math.round((Number(agent.maxDurationSeconds) || 420) / 60))),
      silenceTimeoutSeconds: Number(agent.silenceTimeoutSeconds ?? 12),
      maxSilencePrompts: Number(agent.maxSilencePrompts ?? 2),
      active: agent.active !== false,
      isDefault: Boolean(agent.isDefault),
      systemPrompt: agent.systemPrompt || ''
    });
    setSavedMessage('');
    setError(null);
    onDirtyChange?.(false);
  }, [agent?.agentId]);

  if (!form) return null;

  const isAdvanced = uiMode === 'advanced';
  const isAdmin = user?.role === 'admin';
  const voiceModels = normalizeVoiceModelsCatalog(voicesCatalog);
  const activeModel = voiceModels.find((m) => m.model === form.ttsModel) || voiceModels[0];
  const speakerOptions = activeModel?.speakers?.length ? activeModel.speakers : DEFAULT_VOICE_SPEAKERS;
  const activeCapabilities = activeModel?.capabilities || {
    supportsPace: true,
    supportsPitch: form.ttsModel === 'bulbul:v2',
    supportsLoudness: form.ttsModel === 'bulbul:v2',
    note: 'Bulbul v4 persona voices automatically handle vocal pitch and loudness; tune Speed (1.00x-1.05x) and Persona selection.'
  };

  const updateField = (key, value) => {
    setForm((prev) => {
      if (key === 'ttsModel') {
        const nextModelEntry = voiceModels.find((m) => m.model === value);
        const nextSpeakers = nextModelEntry?.speakers || [];
        const stillValid = nextSpeakers.some((s) => s.id === prev.voice);
        const nextVoice = stillValid ? prev.voice : (nextSpeakers[0]?.id || prev.voice);
        return { ...prev, ttsModel: value, voice: nextVoice };
      }
      return { ...prev, [key]: value };
    });
    setSavedMessage('');
    onDirtyChange?.(true);
  };

  const handlePlayVoicePreview = async () => {
    if (!sarvamConfigured) {
      setError(humanizeError('AI voice key is not configured on the server yet.'));
      return;
    }
    setPlayingVoice(true);
    setError(null);
    try {
      const res = await apiFetch('/api/calls/tts', {
        method: 'POST',
        body: JSON.stringify({
          text: VOICE_PREVIEW_SAMPLE_TEXT,
          model: form.ttsModel,
          speaker: form.voice,
          languageCode: form.primaryLanguage === 'en-IN' ? 'en-IN' : 'hi-IN',
          pace: form.voicePace,
          ...(activeCapabilities.supportsPitch ? { pitch: Number(form.voicePitch) } : {}),
          ...(activeCapabilities.supportsLoudness ? { loudness: Number(form.voiceLoudness) } : {}),
          agentId: agent.agentId
        })
      });
      const bytes = Uint8Array.from(atob(res.audioBase64), (c) => c.charCodeAt(0));
      const audio = new Audio(URL.createObjectURL(new Blob([bytes], { type: res.contentType || 'audio/wav' })));
      await audio.play();
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setPlayingVoice(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setSavedMessage('');
    try {
      const payload = {
        name: form.name.trim(),
        business: form.business.trim(),
        primaryLanguage: form.primaryLanguage,
        ttsModel: form.ttsModel,
        voice: form.voice,
        voicePace: Number(form.voicePace),
        voicePitch: Number(form.voicePitch),
        voiceLoudness: Number(form.voiceLoudness),
        interruptionEnabled: Boolean(form.interruptionEnabled),
        interruptionSensitivity: form.interruptionSensitivity,
        silenceDetectionMs: Number(form.silenceDetectionMs),
        minSpeechDurationMs: Number(form.minSpeechDurationMs),
        inboundGreeting: form.inboundGreeting.trim(),
        outboundGreeting: form.outboundGreeting.trim(),
        transferFallbackBehavior: form.transferFallbackBehavior,
        ...(isAdmin ? { fallbackPhone: form.fallbackPhone.trim() } : {}),
        maxDurationSeconds: Math.max(60, Math.min(1800, Number(form.maxCallMinutes) * 60)),
        silenceTimeoutSeconds: Number(form.silenceTimeoutSeconds),
        maxSilencePrompts: Number(form.maxSilencePrompts),
        active: Boolean(form.active)
      };
      if (isAdvanced) {
        payload.role = form.role.trim();
        payload.systemPrompt = form.systemPrompt;
      }
      const res = await apiFetch(`/api/agents/${agent.agentId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      setSavedMessage('Basic settings saved in M2W Realty. Note: live phone script versions stay unchanged until you publish in "Test & Publish".');
      onDirtyChange?.(false);
      await onSaved?.(res.agent);
    } catch (err) {
      setError(humanizeError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <form onSubmit={handleSave} className="space-y-5">
      {error && <FriendlyErrorNotice error={error} showAdvanced={isAdvanced} onDismiss={() => setError(null)} />}
      {savedMessage && (
        <StatusNotice type="success" title="Saved">
          {savedMessage}
        </StatusNotice>
      )}

      <Card>
        <CardHeader
          title="Basic Assistant Details"
          subtitle="Simple profile, voice, and greetings used when customers speak to this assistant."
          action={
            <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(e) => updateField('active', e.target.checked)}
                className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
              Assistant Enabled
            </label>
          }
        />

        <div className="p-5 space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Assistant Name
              </label>
              <input
                required
                value={form.name}
                onChange={(e) => updateField('name', e.target.value)}
                placeholder="e.g. Bambora Farms Sales Agent"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Project / Business Name
              </label>
              <input
                required
                value={form.business}
                onChange={(e) => updateField('business', e.target.value)}
                placeholder="e.g. Bambora Farms by M2W Realty"
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm focus:border-teal-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-4 items-end">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Primary Language
              </label>
              <select
                value={form.primaryLanguage}
                onChange={(e) => updateField('primaryLanguage', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              >
                <option value="hi-IN">Hindi / Hinglish (Recommended)</option>
                <option value="en-IN">Indian English</option>
                <option value="en-hi">Bilingual (Hindi + English)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Voice Engine Model
              </label>
              <select
                value={form.ttsModel}
                onChange={(e) => updateField('ttsModel', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              >
                {voiceModels.map((m) => (
                  <option key={m.model} value={m.model}>
                    {m.label || m.model}
                  </option>
                ))}
                {!voiceModels.length && <option value="bulbul:v4-flash">Bulbul v4 Flash (Recommended)</option>}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                AI Voice Persona
              </label>
              <select
                value={form.voice}
                onChange={(e) => updateField('voice', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              >
                {speakerOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label || s.id}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <button
                type="button"
                onClick={handlePlayVoicePreview}
                disabled={playingVoice}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50/80 dark:bg-teal-950/40 text-teal-800 dark:text-teal-200 px-3.5 py-2 text-xs font-semibold hover:bg-teal-100 dark:hover:bg-teal-900/60 disabled:opacity-60 transition"
              >
                {playingVoice ? <Volume2 className="w-4 h-4 animate-pulse" /> : <Play className="w-3.5 h-3.5" />}
                {playingVoice ? 'Playing Preview...' : 'Listen to Voice Sample'}
              </button>
            </div>
          </div>

          <p className="text-[11px] text-slate-500 dark:text-slate-400 -mt-2">
            Voice sample plays locally in your browser using your saved M2W pronunciation dictionary — it does not start a live phone call or change your live calling greeting.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Inbound Greeting
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mb-1.5">
                First sentence when a customer calls your number (Pehle namaste aur swagat).
              </p>
              <textarea
                rows={3}
                required
                value={form.inboundGreeting}
                onChange={(e) => updateField('inboundGreeting', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Outbound Greeting
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mb-1.5">
                First sentence when AI calls a lead — politely asks permission to talk.
              </p>
              <textarea
                rows={3}
                required
                value={form.outboundGreeting}
                onChange={(e) => updateField('outboundGreeting', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs leading-relaxed focus:border-teal-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="space-y-2.5">
            <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200">
              What should AI do when it cannot help?
            </label>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {HUMAN_HANDOFF_CHOICES.map((opt) => {
                const selected = form.transferFallbackBehavior === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => updateField('transferFallbackBehavior', opt.value)}
                    className={`text-left rounded-xl border p-3.5 transition ${
                      selected
                        ? 'border-teal-500 bg-teal-50/70 dark:bg-teal-950/40 ring-1 ring-teal-500'
                        : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white">{opt.label}</span>
                      {selected && <CheckCircle2 className="w-4 h-4 text-teal-600 shrink-0" />}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                      {opt.helper}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </Card>

      <CollapsibleSection
        title="Voice Naturalness, Interruption & Turn Timing"
        subtitle={`Speed ${Number(form.voicePace).toFixed(2)}x · Silence Wait ${form.silenceDetectionMs}ms · Interruptions ${form.interruptionEnabled ? form.interruptionSensitivity : 'Off'}`}
      >
        <div className="space-y-4 pt-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Voice Speed ({Number(form.voicePace).toFixed(2)}x)
              </label>
              <input
                type="range"
                min={0.85}
                max={1.25}
                step={0.01}
                value={form.voicePace}
                onChange={(e) => updateField('voicePace', Number(e.target.value))}
                className="w-full accent-teal-600 mt-2"
              />
              <div className="flex justify-between text-[10px] text-slate-400">
                <span>Slower (0.85x)</span>
                <span>Natural (1.00–1.05x)</span>
                <span>Faster (1.25x)</span>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Silence Detection Before Reply ({form.silenceDetectionMs} ms)
              </label>
              <input
                type="range"
                min={400}
                max={1800}
                step={50}
                value={form.silenceDetectionMs}
                onChange={(e) => updateField('silenceDetectionMs', Number(e.target.value))}
                className="w-full accent-teal-600 mt-2"
              />
              <div className="flex justify-between text-[10px] text-slate-400">
                <span>Snappy (400ms)</span>
                <span>Natural (850ms)</span>
                <span>Patient (1800ms)</span>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Customer Interruption Sensitivity
              </label>
              <div className="flex items-center gap-2 mb-2">
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.interruptionEnabled}
                    onChange={(e) => updateField('interruptionEnabled', e.target.checked)}
                    className="rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                  />
                  Allow natural barge-in
                </label>
              </div>
              <select
                value={form.interruptionSensitivity}
                disabled={!form.interruptionEnabled}
                onChange={(e) => updateField('interruptionSensitivity', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs disabled:opacity-50"
              >
                <option value="low">Low (Ignore brief noise / umms)</option>
                <option value="medium">Medium (Balanced &amp; Natural)</option>
                <option value="high">High (Stop speaking immediately)</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-slate-100 dark:border-slate-800 pt-3">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Maximum Call Length (minutes)
              </label>
              <input
                type="number"
                min={1}
                max={30}
                value={form.maxCallMinutes}
                onChange={(e) => updateField('maxCallMinutes', Number(e.target.value) || 7)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              />
              <p className="text-[11px] text-slate-500 mt-1">Recommended: 5–10 minutes per customer call.</p>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Min Speech Trigger ({form.minSpeechDurationMs} ms)
              </label>
              <input
                type="number"
                min={60}
                max={600}
                step={20}
                value={form.minSpeechDurationMs}
                onChange={(e) => updateField('minSpeechDurationMs', Number(e.target.value) || 180)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
              />
              <p className="text-[11px] text-slate-500 mt-1">Filters mic clicks while catching quick customer cues.</p>
            </div>

            <div>
              <label className="flex items-center gap-1 text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Sales Team Callback Phone (Optional)
                {!isAdmin && <Lock className="w-3 h-3 text-slate-400" />}
              </label>
              <input
                value={form.fallbackPhone}
                disabled={!isAdmin}
                onChange={(e) => updateField('fallbackPhone', e.target.value)}
                placeholder="+91..."
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm disabled:bg-slate-100 dark:disabled:bg-slate-900 disabled:text-slate-500"
              />
            </div>
          </div>

          {activeCapabilities.supportsPitch || activeCapabilities.supportsLoudness ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-xl border border-slate-200 dark:border-slate-800 p-3 bg-slate-50/70 dark:bg-slate-950/50">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Pitch ({Number(form.voicePitch).toFixed(2)})
                </label>
                <input
                  type="range"
                  min={-0.75}
                  max={0.75}
                  step={0.05}
                  value={form.voicePitch}
                  onChange={(e) => updateField('voicePitch', Number(e.target.value))}
                  className="w-full accent-teal-600"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                  Volume / Loudness ({Number(form.voiceLoudness).toFixed(2)}x)
                </label>
                <input
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.05}
                  value={form.voiceLoudness}
                  onChange={(e) => updateField('voiceLoudness', Number(e.target.value))}
                  className="w-full accent-teal-600"
                />
              </div>
            </div>
          ) : (
            <p className="text-[11px] rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/50 px-3 py-2 text-slate-600 dark:text-slate-300">
              <strong>Sarvam Model Capability Note ({form.ttsModel}):</strong> {activeCapabilities.note}
            </p>
          )}
        </div>
      </CollapsibleSection>

      <Card className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-slate-50/70 dark:bg-slate-900/60">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-bold text-slate-900 dark:text-white">
            <PhoneForwarded className="w-4 h-4 text-teal-600" />
            Human Call Transfer &amp; Executive Forwarding
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-300">
            Configure executive forwarding rules, fallback behavior, Sarvam draft sync, and live transfer history in the dedicated tab.
          </p>
        </div>
        {onGoToTransferTab && (
          <button
            type="button"
            onClick={onGoToTransferTab}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 dark:bg-teal-600 hover:opacity-90 text-white px-4 py-2 text-xs font-semibold transition"
          >
            <PhoneForwarded className="w-3.5 h-3.5" />
            Open Human Call Transfer
          </button>
        )}
      </Card>

      {isAdvanced && (
        <CollapsibleSection
          title="Advanced AI Controls (Admin Only)"
          subtitle="Direct voice model selection and raw system prompt override"
        >
          <div className="space-y-4 pt-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Max Silence Nudges</label>
                <input
                  type="number"
                  min={0}
                  max={5}
                  value={form.maxSilencePrompts}
                  onChange={(e) => updateField('maxSilencePrompts', Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Silence Wait (seconds)</label>
                <input
                  type="number"
                  min={5}
                  max={60}
                  value={form.silenceTimeoutSeconds}
                  onChange={(e) => updateField('silenceTimeoutSeconds', Number(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">Role Label</label>
                <input
                  value={form.role}
                  onChange={(e) => updateField('role', e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1">
                Base System Prompt (Live changes still require versioned publish in Test &amp; Publish)
              </label>
              <textarea
                rows={5}
                value={form.systemPrompt}
                onChange={(e) => updateField('systemPrompt', e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono leading-relaxed"
              />
            </div>
          </div>
        </CollapsibleSection>
      )}

      <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-5 py-2.5 text-sm font-semibold shadow-xs disabled:opacity-60 transition"
        >
          <Save className="w-4 h-4" />
          {saving ? 'Saving Changes...' : 'Save Changes'}
        </button>
      </div>
      </form>

      <PronunciationDictionaryCard
        agent={agent}
        user={user}
        sarvamConfigured={sarvamConfigured}
        voiceSettings={{
          ttsModel: form.ttsModel,
          voice: form.voice,
          voicePace: form.voicePace
        }}
        onSaved={onSaved}
      />
    </div>
  );
}

