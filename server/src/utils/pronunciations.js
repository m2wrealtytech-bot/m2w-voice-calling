const LEGACY_M2W_PRONUNCIATIONS = Object.freeze({
  Hindi: Object.freeze({
    M2W: 'एम टू डब्ल्यू',
    'M2W Realty': 'एम टू डब्ल्यू रियल्टी'
  }),
  English: Object.freeze({
    M2W: 'M two W',
    'M2W Realty': 'M two W Realty'
  })
});

export const DEFAULT_M2W_PRONUNCIATIONS = Object.freeze({
  ...LEGACY_M2W_PRONUNCIATIONS,
  Hindi: Object.freeze({
    ...LEGACY_M2W_PRONUNCIATIONS.Hindi,
    Bambora: 'बम्बोरा'
  })
});

export function buildSpokenDeliveryGuidance() {
  const hindi = DEFAULT_M2W_PRONUNCIATIONS.Hindi;
  const english = DEFAULT_M2W_PRONUNCIATIONS.English;
  return [
    'Speak in one to three short, conversational sentences. Ask one question at a time and use natural pauses. Leave headings, bullet markers and internal labels out of the spoken reply.',
    'For Hindi or Hinglish, write Hindi words in Devanagari and English words in Latin script. In English, use natural Indian English.',
    `In Hindi or Hinglish, say “${hindi.M2W}” for M2W, “${hindi['M2W Realty']}” for M2W Realty, and “${hindi.Bambora} फार्म्स” for Bambora Farms. In English, say “${english['M2W Realty']}”.`,
    'Say numbers, units, and abbreviations naturally in the language of the reply. Keep the original amounts, dates, and facts.'
  ].join(' ');
}

const LANGUAGE_ALIAS_MAP = new Map([
  ['hi', 'Hindi'],
  ['hi-in', 'Hindi'],
  ['hindi', 'Hindi'],
  ['hinglish', 'Hindi'],
  ['en', 'English'],
  ['en-in', 'English'],
  ['en-us', 'English'],
  ['en-gb', 'English'],
  ['english', 'English'],
  ['bn', 'Bengali'],
  ['bn-in', 'Bengali'],
  ['bengali', 'Bengali'],
  ['gu', 'Gujarati'],
  ['gu-in', 'Gujarati'],
  ['gujarati', 'Gujarati'],
  ['kn', 'Kannada'],
  ['kn-in', 'Kannada'],
  ['kannada', 'Kannada'],
  ['ml', 'Malayalam'],
  ['ml-in', 'Malayalam'],
  ['malayalam', 'Malayalam'],
  ['mr', 'Marathi'],
  ['mr-in', 'Marathi'],
  ['marathi', 'Marathi'],
  ['pa', 'Punjabi'],
  ['pa-in', 'Punjabi'],
  ['punjabi', 'Punjabi'],
  ['ta', 'Tamil'],
  ['ta-in', 'Tamil'],
  ['tamil', 'Tamil'],
  ['te', 'Telugu'],
  ['te-in', 'Telugu'],
  ['telugu', 'Telugu'],
  ['od', 'Odia'],
  ['or', 'Odia'],
  ['od-in', 'Odia'],
  ['or-in', 'Odia'],
  ['odia', 'Odia']
]);

function escapeRegExp(text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAsciiWordChar(ch) {
  return /^[A-Za-z0-9_]$/.test(String(ch || ''));
}

function buildBoundaryPattern(term) {
  const raw = String(term || '');
  const escaped = escapeRegExp(raw);
  const prefix = isAsciiWordChar(raw[0]) ? '(?<![A-Za-z0-9_])' : '(?<![\\p{L}\\p{N}_])';
  const suffix = isAsciiWordChar(raw[raw.length - 1]) ? '(?![A-Za-z0-9_])' : '(?![\\p{L}\\p{N}_])';
  return `${prefix}${escaped}${suffix}`;
}

export function normalizePronunciationLanguage(language = '') {
  const trimmed = String(language || '').trim();
  if (!trimmed) return '';
  const mapped = LANGUAGE_ALIAS_MAP.get(trimmed.toLowerCase());
  if (mapped) return mapped;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function cloneDefaultPronunciations() {
  return Object.fromEntries(
    Object.entries(DEFAULT_M2W_PRONUNCIATIONS).map(([lang, entries]) => [lang, { ...entries }])
  );
}

/**
 * Accepts either `{ pronunciations: { Hindi: {...} } }` or `{ Hindi: {...} }`,
 * normalizes canonical language names, and strips blank entries.
 */
export function normalizePronunciationsMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const source =
    raw.pronunciations && typeof raw.pronunciations === 'object' && !Array.isArray(raw.pronunciations)
      ? raw.pronunciations
      : raw;

  const out = {};
  for (const [rawLang, rawEntries] of Object.entries(source)) {
    const lang = normalizePronunciationLanguage(rawLang);
    if (!lang || !rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
      continue;
    }
    const cleanEntries = {};
    for (const [rawTerm, rawSpoken] of Object.entries(rawEntries)) {
      const term = String(rawTerm ?? '').trim();
      const spoken = String(rawSpoken ?? '').trim();
      if (!term || !spoken) continue;
      cleanEntries[term] = spoken;
    }
    if (Object.keys(cleanEntries).length > 0) {
      out[lang] = { ...(out[lang] || {}), ...cleanEntries };
    }
  }
  return out;
}

/**
 * Updates the original seeded dictionary and preserves custom or cleared dictionaries.
 */
export function resolveAgentPronunciations(raw) {
  if (raw == null || arePronunciationsEqual(raw, LEGACY_M2W_PRONUNCIATIONS)) {
    return cloneDefaultPronunciations();
  }
  return normalizePronunciationsMap(raw);
}

/**
 * Merges remote Sarvam pronunciations with local M2W edits without clobbering
 * unrelated languages or existing remote entries unless `exactReplace` is true.
 */
export function mergePronunciations(remoteRaw = {}, localRaw = {}, { exactReplace = false } = {}) {
  const remoteMap = normalizePronunciationsMap(remoteRaw);
  const localMap = normalizePronunciationsMap(localRaw);
  if (exactReplace) {
    return localMap;
  }

  const merged = {};
  const languages = new Set([...Object.keys(remoteMap), ...Object.keys(localMap)]);
  for (const lang of languages) {
    const entries = {
      ...(remoteMap[lang] || {}),
      ...(localMap[lang] || {})
    };
    if (Object.keys(entries).length > 0) {
      merged[lang] = entries;
    }
  }
  return merged;
}

export function formatSarvamTtsPronunciationsPayload(raw) {
  return {
    pronunciations: normalizePronunciationsMap(raw)
  };
}

export function mapLanguageCodeToPronunciationKey(languageCode = 'hi-IN') {
  const raw = String(languageCode || '').trim().toLowerCase();
  if (!raw || raw === 'auto') return 'Hindi';
  return normalizePronunciationLanguage(languageCode) || 'Hindi';
}

/**
 * Applies language-specific pronunciations in a single longest-key-first pass
 * right before speech synthesis so written transcripts remain readable.
 */
export function applyPronunciationsToSpeechText(
  text,
  { languageCode = 'hi-IN', pronunciations = null } = {}
) {
  const input = String(text || '');
  if (!input.trim()) return input;

  const map = resolveAgentPronunciations(pronunciations);
  const preferredLang = mapLanguageCodeToPronunciationKey(languageCode);
  const fallbackLang = preferredLang === 'English' ? 'Hindi' : 'English';
  const langEntries =
    map[preferredLang] && Object.keys(map[preferredLang]).length > 0
      ? map[preferredLang]
      : (map[fallbackLang] || {});

  const sortedEntries = Object.entries(langEntries)
    .map(([term, spoken]) => [String(term || '').trim(), String(spoken || '').trim()])
    .filter(([term, spoken]) => Boolean(term && spoken))
    .sort((a, b) => b[0].length - a[0].length || a[0].localeCompare(b[0]));

  if (sortedEntries.length === 0) {
    return input;
  }

  const lookupLower = new Map(sortedEntries.map(([term, spoken]) => [term.toLowerCase(), spoken]));
  const pattern = new RegExp(
    sortedEntries.map(([term]) => buildBoundaryPattern(term)).join('|'),
    'giu'
  );
  return input.replace(pattern, (matched) => lookupLower.get(matched.toLowerCase()) ?? matched);
}

/**
 * Strips markdown formatting, headings, and bullet markers before speech synthesis
 * so Sarvam TTS never reads symbols or list syntax aloud.
 */
export function sanitizeTextForSpeech(text) {
  let out = String(text || '');
  if (!out.trim()) return out;

  out = out
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*\d+[.)]\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|[.,!?;।]|$)/g, '$1$2')
    .replace(/\n+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,!?;।])/g, '$1')
    .replace(/,\s*,+/g, ',')
    .trim();

  return out;
}

export function countPronunciationTerms(raw) {
  const map = normalizePronunciationsMap(raw);
  return Object.values(map).reduce((sum, entries) => sum + Object.keys(entries).length, 0);
}

export function summarizePronunciations(raw) {
  const map = normalizePronunciationsMap(raw);
  const parts = Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([lang, entries]) => `${lang}: ${Object.keys(entries).length}`);
  return parts.length > 0 ? parts.join(' · ') : '0 terms configured';
}

export function arePronunciationsEqual(aRaw, bRaw) {
  const a = normalizePronunciationsMap(aRaw);
  const b = normalizePronunciationsMap(bRaw);
  const langsA = Object.keys(a).sort();
  const langsB = Object.keys(b).sort();
  if (langsA.length !== langsB.length) return false;
  for (let i = 0; i < langsA.length; i += 1) {
    const lang = langsA[i];
    if (lang !== langsB[i]) return false;
    const keysA = Object.keys(a[lang]).sort();
    const keysB = Object.keys(b[lang]).sort();
    if (keysA.length !== keysB.length) return false;
    for (let j = 0; j < keysA.length; j += 1) {
      const term = keysA[j];
      if (term !== keysB[j] || a[lang][term] !== b[lang][term]) return false;
    }
  }
  return true;
}

