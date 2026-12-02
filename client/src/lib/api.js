const TOKEN_KEY = 'm2w_auth_token';
const PRODUCTION_API_BASE_URL = 'https://server-production-d072f069.up.railway.app';
const ENV_API_BASE = typeof import.meta !== 'undefined' && import.meta.env
  ? String(import.meta.env.VITE_API_BASE_URL || (import.meta.env.PROD ? PRODUCTION_API_BASE_URL : '')).trim()
  : '';

export function normalizeApiBaseUrl(raw = ENV_API_BASE) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.replace(/\/api$/i, '');
}

export function buildApiUrl(path = '', baseUrl = ENV_API_BASE) {
  const value = String(path || '').trim();
  if (!value) return normalizeApiBaseUrl(baseUrl) || '/';
  if (/^https?:\/\//i.test(value)) return value;
  const normalizedPath = value.startsWith('/') ? value : `/${value}`;
  const base = normalizeApiBaseUrl(baseUrl);
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

export function buildWsUrl(
  path = '/ws/voice',
  baseUrl = ENV_API_BASE,
  locationLike = typeof window !== 'undefined' ? window.location : null
) {
  const normalizedPath = String(path || '/ws/voice').startsWith('/')
    ? String(path || '/ws/voice')
    : `/${String(path || '/ws/voice')}`;
  const base = normalizeApiBaseUrl(baseUrl);
  if (base) {
    try {
      const parsed = new URL(base);
      const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProtocol}//${parsed.host}${normalizedPath}`;
    } catch {
      // Fall back to current location when VITE_API_BASE_URL is malformed
    }
  }
  const protocol = locationLike?.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = locationLike?.host || 'localhost:5173';
  return `${protocol}//${host}${normalizedPath}`;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

let onUnauthorizedHandler = null;
export function setUnauthorizedHandler(fn) {
  onUnauthorizedHandler = fn;
}

function buildAuthHeaders(options = {}) {
  const token = getToken();
  return {
    ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {})
  };
}

export async function apiRawFetch(path, options = {}) {
  const url = buildApiUrl(path);
  const headers = buildAuthHeaders(options);
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401 && !String(path || '').startsWith('/api/auth/login')) {
    setToken('');
    if (onUnauthorizedHandler) onUnauthorizedHandler();
  }
  return response;
}

export async function apiFetch(path, options = {}) {
  const { retryOnNetworkError = true, ...fetchOptions } = options;
  const maxAttempts = retryOnNetworkError ? 3 : 1;
  let response = null;
  let lastErr = null;
  let parsedData = null;
  let hasParsedData = false;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      response = await apiRawFetch(path, fetchOptions);
      lastErr = null;

      // If Vite dev proxy returns 500/502/503/504 with empty/non-JSON body during a 1s backend restart, retry transparently
      if ([500, 502, 503, 504].includes(response.status)) {
        const contentType = response.headers.get('content-type') || '';
        const text = await response.text().catch(() => '');
        let json = {};
        try {
          json = text ? JSON.parse(text) : {};
        } catch {
          json = {};
        }
        const isProxyConnectionDrop =
          !contentType.includes('application/json') ||
          (!json?.error && !json?.code && !json?.ok);
        if (isProxyConnectionDrop && attempt + 1 < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          continue;
        }
        parsedData = json;
        hasParsedData = true;
      }
      break;
    } catch (err) {
      lastErr = err;
      if (attempt + 1 < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
  }
  if (lastErr) {
    lastErr.isBackendUnreachable = true;
    lastErr.code = lastErr.code || 'BACKEND_UNREACHABLE';
    throw lastErr;
  }

  const contentType = response.headers.get('content-type') || '';

  if (contentType.includes('text/csv')) {
    const text = await response.text();
    if (!response.ok) throw new Error(text || 'Export failed.');
    return text;
  }

  const data = hasParsedData ? parsedData : await response.json().catch(() => ({}));
  if (!response.ok) {
    const isEmptyProxyFailure =
      [500, 502, 503, 504].includes(response.status) &&
      !data?.error &&
      !data?.code;
    const err = new Error(
      data?.error ||
        (isEmptyProxyFailure
          ? 'Unable to reach M2W Realty server.'
          : `Request failed (${response.status})`)
    );
    err.status = response.status;
    err.code = data?.code || (isEmptyProxyFailure ? 'BACKEND_UNREACHABLE' : '');
    err.isBackendUnreachable = Boolean(isEmptyProxyFailure);
    err.payload = data;
    throw err;
  }
  return data;
}

export const CLASSIFICATION_BADGES = {
  HOT: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800',
  WARM: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800',
  COLD: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/50 dark:text-sky-300 dark:border-sky-800',
  NOT_INTERESTED: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  DO_NOT_CALL: 'bg-red-100 text-red-800 border-red-300 dark:bg-red-950/70 dark:text-red-300 dark:border-red-800',
  NEEDS_HUMAN: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/50 dark:text-violet-300 dark:border-violet-800',
  UNKNOWN: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
};

export function formatDuration(seconds = 0) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

const NAIVE_ISO_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?)$/;

export function normalizeUtcIsoTimestamp(iso) {
  if (!iso) return '';
  if (iso instanceof Date) {
    return Number.isNaN(iso.getTime()) ? '' : iso.toISOString();
  }
  const str = String(iso).trim();
  if (!str) return '';
  const naiveMatch = str.match(NAIVE_ISO_DATETIME_RE);
  if (naiveMatch) {
    const candidate = `${naiveMatch[1]}T${naiveMatch[2]}Z`;
    const parsed = new Date(candidate);
    return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString();
  }
  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? str : parsed.toISOString();
}

export function formatDateTime(iso) {
  if (!iso) return '—';
  const normalized = normalizeUtcIsoTimestamp(iso);
  const d = new Date(normalized || iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
}

export function formatDateOnly(iso) {
  if (!iso) return '—';
  const str = String(iso).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const dOnly = new Date(`${str}T00:00:00+05:30`);
    if (!Number.isNaN(dOnly.getTime())) {
      return dOnly.toLocaleDateString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      });
    }
  }
  const normalized = normalizeUtcIsoTimestamp(iso);
  const d = new Date(normalized || iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
}

