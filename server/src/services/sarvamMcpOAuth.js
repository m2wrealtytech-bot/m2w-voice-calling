import crypto from 'node:crypto';
import { createSeedData } from '../db/seedData.js';

export const DEFAULT_SARVAM_MCP_URL = 'https://mcp.sarvam.ai/voice-agents';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const EXPIRY_REFRESH_BUFFER_MS = 60 * 1000;
const DEFAULT_TOKEN_TTL_SECONDS = 24 * 60 * 60;

// In-memory store for in-flight PKCE OAuth transactions (10-minute TTL, one-time use)
const pendingOAuthTransactions = new Map();

function prunePendingTransactions() {
  const now = Date.now();
  for (const [state, entry] of pendingOAuthTransactions.entries()) {
    if (!entry || entry.expiresAt <= now) {
      pendingOAuthTransactions.delete(state);
    }
  }
  if (pendingOAuthTransactions.size > 50) {
    const oldest = [...pendingOAuthTransactions.entries()]
      .sort((a, b) => (a[1]?.createdAt || 0) - (b[1]?.createdAt || 0));
    for (const [state] of oldest.slice(0, pendingOAuthTransactions.size - 50)) {
      pendingOAuthTransactions.delete(state);
    }
  }
}

export function buildAllowedOAuthOrigins(config) {
  const allowed = new Set(
    String(config?.clientOrigin || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean)
  );
  if (!config?.isProd) {
    allowed.add('http://localhost:5173');
    allowed.add('http://127.0.0.1:5173');
    allowed.add('http://localhost:4000');
    allowed.add('http://127.0.0.1:4000');
  }
  return allowed;
}

export function normalizeSafeOrigin(rawOrigin, config) {
  const cleaned = String(rawOrigin || '').trim().replace(/\/+$/, '');
  const allowed = buildAllowedOAuthOrigins(config);
  if (cleaned && allowed.has(cleaned)) {
    return cleaned;
  }
  if (cleaned && !config?.isProd) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed local return origins.
    }
  }
  const fallback = String(config?.clientOrigin || '').split(',')[0]?.trim().replace(/\/+$/, '');
  if (fallback && allowed.has(fallback)) return fallback;
  return config?.isProd ? '' : 'http://localhost:5173';
}

export function normalizeCallbackOrigin(rawOrigin = '', config = {}, { allowLoopbackCallback = false } = {}) {
  const candidates = config?.isProd && allowLoopbackCallback
    ? [rawOrigin]
    : config?.isProd
      ? [rawOrigin, config?.publicWebhookBaseUrl]
      : [rawOrigin];
  for (const candidate of candidates) {
    const cleaned = String(candidate || '').trim().replace(/\/+$/, '');
    if (!cleaned) continue;
    try {
      const parsed = new URL(cleaned);
      if (config?.isProd && parsed.protocol === 'https:') {
        return parsed.origin;
      }
      if ((!config?.isProd || allowLoopbackCallback) && parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)) {
        return parsed.origin;
      }
    } catch {
      // ignore invalid callback origin
    }
  }
  return '';
}

function generatePkcePair() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

function decodeJwtExpiryMs(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (Number.isFinite(Number(payload?.exp)) && Number(payload.exp) > 0) {
      return Number(payload.exp) * 1000;
    }
  } catch {
    // Opaque or non-JWT token; ignore
  }
  return null;
}

export function computeTokenExpiryIso(tokenPayload = {}, nowMs = Date.now()) {
  const expiresIn = Number(tokenPayload.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    return new Date(nowMs + expiresIn * 1000).toISOString();
  }
  const jwtExpMs = decodeJwtExpiryMs(tokenPayload.access_token);
  if (jwtExpMs && jwtExpMs > nowMs) {
    return new Date(jwtExpMs).toISOString();
  }
  return new Date(nowMs + DEFAULT_TOKEN_TTL_SECONDS * 1000).toISOString();
}

export function isIsoExpired(isoString, bufferMs = 0) {
  if (!isoString) return false;
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return false;
  return ts - bufferMs <= Date.now();
}

function buildWellKnownCandidates(mcpUrl) {
  const u = new URL(mcpUrl || DEFAULT_SARVAM_MCP_URL);
  const pathSuffix = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '';
  return {
    origin: u.origin,
    pathSuffix,
    protectedResourceUrl: `${u.origin}/.well-known/oauth-protected-resource${pathSuffix}`,
    authServerCandidates: [
      `${u.origin}/.well-known/oauth-authorization-server${pathSuffix}`,
      `${u.origin}${pathSuffix}/.well-known/oauth-authorization-server`
    ]
  };
}

/**
 * Discovers Sarvam MCP OAuth 2.1 endpoints using RFC 9728 Protected Resource Metadata
 * and RFC 8414 Authorization Server Metadata (falls back safely if discovery path varies).
 */
export async function discoverSarvamMcpOAuth({ mcpUrl = DEFAULT_SARVAM_MCP_URL } = {}) {
  const targetUrl = mcpUrl || DEFAULT_SARVAM_MCP_URL;
  const { origin, pathSuffix, protectedResourceUrl, authServerCandidates } = buildWellKnownCandidates(targetUrl);

  let resourceMetadataUrl = protectedResourceUrl;
  let resourceDoc = null;

  // Optional unauth probe header check for RFC 9728 resource_metadata
  try {
    const res = await fetch(resourceMetadataUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000)
    });
    if (res.ok) {
      resourceDoc = await res.json().catch(() => null);
    }
  } catch {
    // Continue with direct AS metadata discovery
  }

  const candidateAsList = [];
  if (Array.isArray(resourceDoc?.authorization_servers)) {
    for (const issuerUrl of resourceDoc.authorization_servers) {
      try {
        const parsed = new URL(issuerUrl);
        const sfx = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
        candidateAsList.push(`${parsed.origin}/.well-known/oauth-authorization-server${sfx}`);
        candidateAsList.push(`${parsed.origin}${sfx}/.well-known/oauth-authorization-server`);
      } catch {
        // ignore invalid issuer URI
      }
    }
  }
  candidateAsList.push(...authServerCandidates);

  let authMeta = null;
  for (const url of [...new Set(candidateAsList)]) {
    try {
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(10_000)
      });
      if (res.ok) {
        const json = await res.json().catch(() => null);
        if (json?.authorization_endpoint && json?.token_endpoint) {
          authMeta = json;
          break;
        }
      }
    } catch {
      // try next candidate
    }
  }

  if (!authMeta) {
    return {
      ok: false,
      mcpUrl: targetUrl,
      resource: `${origin}${pathSuffix}`,
      issuer: `${origin}${pathSuffix}`,
      authorization_endpoint: `${origin}${pathSuffix}/authorize`,
      token_endpoint: `${origin}${pathSuffix}/token`,
      registration_endpoint: `${origin}${pathSuffix}/register`,
      discoveryFallback: true
    };
  }

  return {
    ok: true,
    mcpUrl: targetUrl,
    resource: resourceDoc?.resource || targetUrl,
    issuer: authMeta.issuer || `${origin}${pathSuffix}`,
    authorization_endpoint: authMeta.authorization_endpoint,
    token_endpoint: authMeta.token_endpoint,
    registration_endpoint: authMeta.registration_endpoint || '',
    grant_types_supported: authMeta.grant_types_supported || ['authorization_code'],
    code_challenge_methods_supported: authMeta.code_challenge_methods_supported || ['S256'],
    token_endpoint_auth_methods_supported: authMeta.token_endpoint_auth_methods_supported || ['none']
  };
}

/**
 * Registers or reuses an RFC 7591 Dynamic OAuth Public PKCE client for the active callback URI.
 */
export async function ensureSarvamOAuthClient({ config, store, discovery, redirectUri }) {
  const settings = store ? await store.getSettings() : null;
  const cachedClients = settings?.sarvamMcpAuth?.oauthClients || {};
  const cached = cachedClients[redirectUri];
  if (cached?.clientId && Date.now() - Date.parse(cached.registeredAt || 0) < 30 * 86400_000) {
    return { clientId: cached.clientId, cached: true };
  }

  if (!discovery?.registration_endpoint) {
    const err = new Error('Sarvam OAuth server did not publish a Dynamic Client Registration endpoint.');
    err.statusCode = 502;
    err.code = 'SARVAM_OAUTH_NO_DCR';
    throw err;
  }

  const regRes = await fetch(discovery.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'M2W Realty AI Calling Studio',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    }),
    signal: AbortSignal.timeout(15_000)
  });

  const regBody = await regRes.json().catch(() => null);
  if (!regRes.ok || !regBody?.client_id) {
    const err = new Error(
      regBody?.error_description || regBody?.error || `Sarvam OAuth client registration failed (HTTP ${regRes.status}).`
    );
    err.statusCode = 502;
    err.code = 'SARVAM_OAUTH_REGISTRATION_FAILED';
    throw err;
  }

  if (store) {
    await store.updateSettings({
      sarvamMcpAuth: {
        oauthClients: {
          [redirectUri]: {
            clientId: regBody.client_id,
            registeredAt: new Date().toISOString()
          }
        }
      }
    });
  }

  return { clientId: regBody.client_id, cached: false };
}

/**
 * Starts an Administrator "Connect Sarvam Account" OAuth 2.1 + PKCE transaction.
 * Never requests passwords or scrapes browser cookies/tokens.
 */
export async function startSarvamOAuthFlow({
  config,
  store,
  redirectOrigin = '',
  callbackOrigin = '',
  allowLoopbackCallback = false,
  returnPath = '/agents',
  initiatedBy = 'Admin'
}) {
  prunePendingTransactions();
  const mcpUrl = config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL;
  const safeOrigin = normalizeSafeOrigin(redirectOrigin, config);
  const safeCallbackOrigin = normalizeCallbackOrigin(callbackOrigin, config, { allowLoopbackCallback }) ||
    (!config?.isProd ? normalizeCallbackOrigin(redirectOrigin, config) : '');
  if (!safeOrigin || !safeCallbackOrigin) {
    throw new Error('Configure the Sarvam OAuth callback origin before starting sign-in.');
  }
  const safeReturnPath = returnPath === '/integrations' ? '/integrations' : '/agents';
  const redirectUri = `${safeCallbackOrigin}/api/integrations/sarvam-oauth/callback`;

  const discovery = await discoverSarvamMcpOAuth({ mcpUrl });
  const { clientId } = await ensureSarvamOAuthClient({ config, store, discovery, redirectUri });

  const state = crypto.randomBytes(24).toString('base64url');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const createdAt = Date.now();
  const expiresAtMs = createdAt + OAUTH_STATE_TTL_MS;

  pendingOAuthTransactions.set(state, {
    state,
    codeVerifier,
    clientId,
    redirectUri,
    returnOrigin: safeOrigin,
    returnPath: safeReturnPath,
    tokenEndpoint: discovery.token_endpoint,
    issuer: discovery.issuer,
    resource: discovery.resource || mcpUrl,
    mcpUrl,
    initiatedBy,
    createdAt,
    expiresAt: expiresAtMs
  });

  const authUrl = new URL(discovery.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('resource', discovery.resource || mcpUrl);

  return {
    ok: true,
    state,
    authorizationUrl: authUrl.toString(),
    redirectUri,
    clientId,
    expiresAt: new Date(expiresAtMs).toISOString(),
    oauthIssuer: discovery.issuer
  };
}

/**
 * Completes Sarvam OAuth 2.1 callback by exchanging authorization code + PKCE verifier
 * server-side, verifying workspace & existing agent access, and storing tokens safely.
 */
export async function completeSarvamOAuthCallback({
  config,
  store,
  code = '',
  state = '',
  error = '',
  errorDescription = '',
  iss = '',
  verifyConnectionFn = null
}) {
  prunePendingTransactions();
  const pending = state ? pendingOAuthTransactions.get(state) : null;
  if (state) pendingOAuthTransactions.delete(state);

  const fallbackOrigin = normalizeSafeOrigin('', config);
  if (!pending) {
    return {
      ok: false,
      statusCode: 400,
      returnOrigin: fallbackOrigin,
      returnPath: '/agents',
      error: 'OAuth sign-in state expired or already used. Please click Connect Sarvam Account again.'
    };
  }

  if (iss && pending.issuer && iss.replace(/\/+$/, '') !== pending.issuer.replace(/\/+$/, '')) {
    return {
      ok: false,
      statusCode: 400,
      returnOrigin: pending.returnOrigin,
      returnPath: pending.returnPath,
      error: 'Sarvam OAuth issuer verification failed.'
    };
  }

  if (error) {
    const cleanErr = errorDescription || error || 'Sarvam authorization was cancelled.';
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'error',
        lastError: cleanErr
      }
    });
    return {
      ok: false,
      statusCode: 400,
      returnOrigin: pending.returnOrigin,
      returnPath: pending.returnPath,
      error: cleanErr
    };
  }

  if (!code) {
    return {
      ok: false,
      statusCode: 400,
      returnOrigin: pending.returnOrigin,
      returnPath: pending.returnPath,
      error: 'Authorization code was missing in Sarvam callback.'
    };
  }

  try {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      client_id: pending.clientId,
      code_verifier: pending.codeVerifier,
      resource: pending.resource
    });

    const tokenRes = await fetch(pending.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString(),
      signal: AbortSignal.timeout(20_000)
    });

    const tokenJson = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenJson?.access_token) {
      const msg = tokenJson?.error_description || tokenJson?.error || `Sarvam token exchange failed (HTTP ${tokenRes.status}).`;
      await store.updateSettings({
        sarvamMcpAuth: {
          status: 'error',
          lastError: msg
        }
      });
      return {
        ok: false,
        statusCode: 401,
        returnOrigin: pending.returnOrigin,
        returnPath: pending.returnPath,
        error: msg
      };
    }

    const nowIso = new Date().toISOString();
    const expiresAt = computeTokenExpiryIso(tokenJson);

    let verifiedWorkspace = null;
    if (typeof verifyConnectionFn === 'function') {
      verifiedWorkspace = await verifyConnectionFn({
        config,
        accessToken: tokenJson.access_token
      }).catch((err) => ({
        ok: false,
        error: err?.message || 'Workspace check failed after login.'
      }));
    }

    const savedSettings = {
      status: 'connected',
      authMethod: 'sarvam_oauth_pkce',
      mcpUrl: pending.mcpUrl,
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token || '',
      tokenType: tokenJson.token_type || 'Bearer',
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      obtainedAt: nowIso,
      expiresAt,
      lastVerifiedAt: nowIso,
      lastError: verifiedWorkspace && verifiedWorkspace.ok === false
        ? (verifiedWorkspace.error || 'Signed in, but could not verify Sarvam workspace.')
        : '',
      verifiedWorkspace: verifiedWorkspace || null
    };

    await store.updateSettings({ sarvamMcpAuth: savedSettings });
    await store.logActivity({
      type: 'sarvam_oauth',
      title: 'Administrator connected Sarvam account via OAuth',
      detail: verifiedWorkspace?.agentFound
        ? `Verified existing agent ${verifiedWorkspace.appId} (${verifiedWorkspace.agentName || 'Bambora Farms Sales Agent'}).`
        : 'Sarvam SSO OAuth session connected.',
      entityId: config?.samvaadExpectedAppId || 'm2wRealtyag-7f5317ef-b9aa'
    });

    return {
      ok: true,
      statusCode: 200,
      returnOrigin: pending.returnOrigin,
      returnPath: pending.returnPath,
      verifiedWorkspace
    };
  } catch (err) {
    const msg = err?.message || 'Unable to complete Sarvam OAuth token exchange.';
    await store.updateSettings({
      sarvamMcpAuth: { status: 'error', lastError: msg }
    });
    return {
      ok: false,
      statusCode: 502,
      returnOrigin: pending.returnOrigin,
      returnPath: pending.returnPath,
      error: msg
    };
  }
}

/**
 * Refreshes an expiring/expired Sarvam OAuth session using stored refresh_token if supported.
 * Marks status='expired' cleanly when no refresh_token exists or refresh fails.
 */
export async function refreshSarvamMcpAccessToken({ config, store }) {
  if (!store) {
    return { ok: false, expired: true, error: 'Store unavailable for OAuth token refresh.' };
  }
  const settings = await store.getSettings();
  const auth = settings?.sarvamMcpAuth || {};
  if (!auth.refreshToken || !auth.clientId) {
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'expired',
        accessToken: '',
        lastError: 'Your 24-hour Sarvam SSO session expired. Click "Connect Sarvam Account" to sign in again.'
      }
    });
    return {
      ok: false,
      expired: true,
      error: 'Your 24-hour Sarvam SSO session expired. Click "Connect Sarvam Account" to sign in again.'
    };
  }

  try {
    const discovery = await discoverSarvamMcpOAuth({ mcpUrl: auth.mcpUrl || config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL });
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
      client_id: auth.clientId,
      resource: discovery.resource || config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL
    });
    const res = await fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000)
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.access_token) {
      const msg = json?.error_description || json?.error || 'Sarvam refresh token expired. Please click "Connect Sarvam Account" again.';
      await store.updateSettings({
        sarvamMcpAuth: {
          status: 'expired',
          accessToken: '',
          refreshToken: '',
          lastError: msg
        }
      });
      return { ok: false, expired: true, error: msg };
    }

    const nowIso = new Date().toISOString();
    const expiresAt = computeTokenExpiryIso(json);
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'connected',
        accessToken: json.access_token,
        refreshToken: json.refresh_token || auth.refreshToken,
        obtainedAt: nowIso,
        expiresAt,
        lastVerifiedAt: nowIso,
        lastError: ''
      }
    });
    return {
      ok: true,
      refreshed: true,
      accessToken: json.access_token,
      expiresAt,
      authMethod: auth.authMethod || 'sarvam_oauth_pkce'
    };
  } catch (err) {
    const msg = err?.message || 'Unable to refresh Sarvam OAuth token.';
    await store.updateSettings({
      sarvamMcpAuth: {
        status: 'expired',
        accessToken: '',
        lastError: msg
      }
    });
    return { ok: false, expired: true, error: msg };
  }
}

export async function markSarvamMcpTokenExpired({ store, error = '' }) {
  if (!store) return;
  await store.updateSettings({
    sarvamMcpAuth: {
      status: 'expired',
      accessToken: '',
      lastError: error || 'Sarvam session expired or revoked (401/403). Click "Connect Sarvam Account" to reconnect.'
    }
  });
}

export async function disconnectSarvamMcpAccount({ store, reason = 'Disconnected by administrator.' }) {
  if (!store) return null;
  const updated = await store.updateSettings({ clearSarvamMcpAuth: true });
  await store.logActivity({
    type: 'sarvam_oauth',
    title: 'Disconnected Sarvam publishing account',
    detail: reason,
    entityId: 'sarvam-mcp-auth'
  });
  return updated?.sarvamMcpAuth || createSeedData().settings.sarvamMcpAuth;
}

/**
 * Resolves the highest-precedence valid MCP Bearer token safely:
 * 1) explicit admin override token (session-only / test)
 * 2) stored OAuth token in PlatformSettings (auto-refreshes if expiring within 60s)
 * 3) optional SARVAM_MCP_ACCESS_TOKEN from server/.env
 */
export async function resolveValidSarvamMcpToken({ config, store = null, overrideAccessToken = '' } = {}) {
  const manualOverride = String(overrideAccessToken || '').trim();
  if (manualOverride) {
    return {
      ok: true,
      accessToken: manualOverride,
      authMethod: 'session_override',
      expired: false,
      requiresSarvamSso: false,
      expiresAt: ''
    };
  }

  const settings = store ? await store.getSettings() : null;
  const auth = settings?.sarvamMcpAuth || {};
  if (auth.accessToken && auth.status === 'connected') {
    if (isIsoExpired(auth.expiresAt, EXPIRY_REFRESH_BUFFER_MS)) {
      const refreshed = await refreshSarvamMcpAccessToken({ config, store });
      if (refreshed.ok) {
        return {
          ok: true,
          accessToken: refreshed.accessToken,
          authMethod: refreshed.authMethod,
          refreshed: true,
          expired: false,
          requiresSarvamSso: false,
          expiresAt: refreshed.expiresAt
        };
      }
      const envFallback = String(config?.sarvamMcpAccessToken || '').trim();
      if (envFallback) {
        return {
          ok: true,
          accessToken: envFallback,
          authMethod: 'env_token',
          expired: false,
          requiresSarvamSso: false,
          expiresAt: ''
        };
      }
      return {
        ok: false,
        accessToken: '',
        authMethod: 'sarvam_oauth_pkce',
        expired: true,
        requiresSarvamSso: true,
        error: refreshed.error
      };
    }

    return {
      ok: true,
      accessToken: auth.accessToken,
      authMethod: auth.authMethod || 'sarvam_oauth_pkce',
      expired: false,
      requiresSarvamSso: false,
      expiresAt: auth.expiresAt || ''
    };
  }

  const envToken = String(config?.sarvamMcpAccessToken || '').trim();
  if (envToken) {
    return {
      ok: true,
      accessToken: envToken,
      authMethod: 'env_token',
      expired: false,
      requiresSarvamSso: false,
      expiresAt: ''
    };
  }

  const isExpiredState = auth.status === 'expired';
  return {
    ok: false,
    accessToken: '',
    authMethod: 'none',
    expired: isExpiredState,
    requiresSarvamSso: true,
    error: isExpiredState
      ? (auth.lastError || 'Your Sarvam login session expired. Click "Connect Sarvam Account" to reconnect.')
      : 'Connect your Sarvam Administrator account to upload and commit drafts safely.'
  };
}

/**
 * Produces strictly secret-free connection metadata safe for UI and API responses.
 */
export async function buildPublicSarvamMcpAuthState({ config, store = null } = {}) {
  const settings = store ? await store.getSettings() : null;
  const auth = settings?.sarvamMcpAuth || {};
  const envTokenPresent = Boolean(String(config?.sarvamMcpAccessToken || '').trim());
  const storedConnected = Boolean(auth.accessToken && auth.status === 'connected');
  const expired = storedConnected ? isIsoExpired(auth.expiresAt, 0) : auth.status === 'expired';
  const expiresAtMs = auth.expiresAt ? Date.parse(auth.expiresAt) : NaN;
  const expiresInSeconds = Number.isFinite(expiresAtMs)
    ? Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000))
    : null;

  let status = 'not_connected';
  if (storedConnected && !expired) status = 'connected';
  else if (envTokenPresent && auth.status !== 'expired') status = 'connected';
  else if (expired || auth.status === 'expired') status = 'expired';
  else if (auth.status === 'error') status = 'error';

  return {
    connected: status === 'connected',
    sessionConnected: status === 'connected',
    status: status === 'connected' && auth.verifiedWorkspace?.agentFound === false ? 'workspace_mismatch' : status,
    authMethod: storedConnected
      ? (auth.authMethod || 'sarvam_oauth_pkce')
      : envTokenPresent
        ? 'env_token'
        : 'none',
    mcpUrl: auth.mcpUrl || config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL,
    oauthSupported: true,
    obtainedAt: auth.obtainedAt || '',
    expiresAt: auth.expiresAt || '',
    expiresInSeconds,
    isExpiringSoon: Boolean(status === 'connected' && expiresInSeconds !== null && expiresInSeconds <= 3600),
    expired: status === 'expired',
    isExpired: status === 'expired',
    hasRefreshToken: Boolean(auth.refreshToken),
    workspaceVerified: auth.verifiedWorkspace?.agentFound === true,
    workspaceMismatch: auth.verifiedWorkspace?.agentFound === false,
    lastVerifiedAt: auth.lastVerifiedAt || '',
    lastError: status === 'not_connected' ? '' : (auth.lastError || ''),
    verifiedWorkspace: auth.verifiedWorkspace || null,
    pendingOAuthTransactions: pendingOAuthTransactions.size
  };
}

