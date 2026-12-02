/**
 * Asia/Kolkata date range helpers & conservative site-visit date assessment.
 * Never fabricates calendar dates from ambiguous words like "Sunday" or "evening".
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const NAIVE_ISO_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/;

/**
 * Normalizes any timestamp (including Sarvam timezone-unqualified UTC ISO strings like
 * "2026-11-15T14:22:50" or "2026-11-15 14:22:50") into canonical UTC ISO-8601 ("...Z")
 * without double-converting strings that already include Z or an explicit timezone offset.
 */
export function normalizeUtcIsoTimestamp(value, fallback = '') {
  if (value === null || value === undefined) return fallback;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? fallback : value.toISOString();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return fallback;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
  }
  const str = String(value).trim();
  if (!str) return fallback;

  const naiveMatch = str.match(NAIVE_ISO_DATETIME_RE);
  if (naiveMatch) {
    const utcCandidate = `${naiveMatch[1]}T${naiveMatch[2]}Z`;
    const parsed = new Date(utcCandidate);
    return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString();
  }

  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return fallback || str;
  return parsed.toISOString();
}

export function parseUtcEpochMs(value, fallback = 0) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : fallback;
  }
  const normalized = normalizeUtcIsoTimestamp(value, '');
  if (!normalized) return fallback;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : fallback;
}

export function formatIstDateTime(isoOrDate) {
  const normalized = isoOrDate instanceof Date ? isoOrDate : normalizeUtcIsoTimestamp(isoOrDate, '');
  if (!normalized) return '';
  const d = normalized instanceof Date ? normalized : new Date(normalized);
  if (Number.isNaN(d.getTime())) return String(isoOrDate || '');
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Kolkata'
  }).format(d);
}

export function toIstDateKey(isoOrDate = new Date()) {
  if (isoOrDate instanceof Date) {
    if (Number.isNaN(isoOrDate.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(isoOrDate);
  }
  const str = String(isoOrDate ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const normalized = normalizeUtcIsoTimestamp(str, '');
  if (!normalized) return '';
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
}

export function resolveDateRangeWindow({ preset = 'all', dateFrom = '', dateTo = '', now = new Date() } = {}) {
  const todayKey = toIstDateKey(now);
  const shiftDays = (days) => toIstDateKey(new Date(now.getTime() + days * 86_400_000));

  if (preset === 'today') {
    return { preset, startKey: todayKey, endKey: todayKey, label: 'Today' };
  }
  if (preset === 'yesterday') {
    const y = shiftDays(-1);
    return { preset, startKey: y, endKey: y, label: 'Yesterday' };
  }
  if (preset === '7d') {
    return { preset, startKey: shiftDays(-6), endKey: todayKey, label: 'Last 7 Days' };
  }
  if (preset === '30d') {
    return { preset, startKey: shiftDays(-29), endKey: todayKey, label: 'Last 30 Days' };
  }
  if (preset === 'custom' && (dateFrom || dateTo)) {
    return {
      preset: 'custom',
      startKey: dateFrom || '1970-01-01',
      endKey: dateTo || todayKey,
      label: `${dateFrom || '...'} to ${dateTo || todayKey}`
    };
  }
  return { preset: 'all', startKey: '', endKey: '', label: 'All Time' };
}

export function isIsoInIstRange(isoString, range) {
  if (!range || (!range.startKey && !range.endKey)) return true;
  const key = toIstDateKey(isoString);
  if (!key) return false;
  if (range.startKey && key < range.startKey) return false;
  if (range.endKey && key > range.endKey) return false;
  return true;
}

/**
 * Evaluates raw customer wording (e.g. "tomorrow evening 5 PM", "Sunday") against call timestamp.
 * Explicitly refuses to fabricate dates when wording is ambiguous.
 */
export function assessAppointmentDate({
  requestedTime = '',
  referenceDateIso = '',
  confirmedDateIso = '',
  confirmedTimeSlot = ''
} = {}) {
  const raw = String(requestedTime || '').trim();
  if (confirmedDateIso) {
    return {
      resolvedDateIso: confirmedDateIso,
      dateNeedsConfirmation: false,
      ambiguityReason: '',
      displaySummary: confirmedTimeSlot ? `${confirmedDateIso} · ${confirmedTimeSlot}` : confirmedDateIso
    };
  }

  const explicitIsoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  if (explicitIsoMatch) {
    return {
      resolvedDateIso: explicitIsoMatch[1],
      dateNeedsConfirmation: false,
      ambiguityReason: '',
      displaySummary: raw
    };
  }

  const lower = raw.toLowerCase();
  const normalizedRef = referenceDateIso ? normalizeUtcIsoTimestamp(referenceDateIso, '') : '';
  const refDate = normalizedRef ? new Date(normalizedRef) : null;
  const refValid = refDate && !Number.isNaN(refDate.getTime());

  // Unambiguous "today" or "tomorrow" relative to a recorded call timestamp
  if (refValid && /\b(today|tomorrow)\b/i.test(lower)) {
    const offsetDays = /\btomorrow\b/i.test(lower) ? 1 : 0;
    const istRef = new Date(refDate.getTime() + IST_OFFSET_MS);
    const suggestedDate = new Date(istRef.getTime() + offsetDays * 86_400_000).toISOString().slice(0, 10);
    const timePart = raw.match(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i)?.[0] || '';
    return {
      resolvedDateIso: suggestedDate,
      dateNeedsConfirmation: true,
      ambiguityReason: timePart
        ? `Customer said "${raw}" — verify exact date (${suggestedDate}) with customer before confirming.`
        : `Customer said "${raw}" — confirm both exact date (${suggestedDate}) and exact time slot.`,
      displaySummary: `Suggested: ${suggestedDate}${timePart ? ` at ${timePart}` : ''} (Needs Confirmation)`
    };
  }

  // Weekday names ("Sunday", "next Saturday", "evening", etc.) cannot safely resolve without customer confirmation
  return {
    resolvedDateIso: '',
    dateNeedsConfirmation: true,
    ambiguityReason: raw
      ? `Relative or incomplete wording ("${raw}") — confirm exact calendar date and time before confirming visit.`
      : 'No date/time recorded — coordinator must confirm exact date and time.',
    displaySummary: raw ? `${raw} — Date & time need confirmation` : 'Date not confirmed'
  };
}

