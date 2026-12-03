import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Unlink
} from 'lucide-react';
import { apiFetch, formatDateTime } from '../../lib/api.js';
import { SARVAM_OAUTH_CHANNEL, humanizeError } from '../../lib/friendlyErrors.js';
import { Card, CollapsibleSection, FriendlyErrorNotice, Modal, StatusNotice, StatusPill } from '../UI.jsx';

function formatExpiryRemaining(auth) {
  if (!auth?.expiresAt) return 'Session duration depends on Sarvam SSO (usually 24 hours)';
  const seconds = Number(auth.expiresInSeconds);
  if (Number.isFinite(seconds) && seconds <= 0) return 'Expired — reconnect required';
  if (Number.isFinite(seconds) && seconds > 0) {
    const hours = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const timeText = hours > 0 ? `${hours}h ${mins}m remaining` : `${Math.max(1, mins)}m remaining`;
    return `${formatDateTime(auth.expiresAt)} (${timeText})`;
  }
  return formatDateTime(auth.expiresAt);
}

export default function SarvamOAuthCard({
  user,
  returnPath = '/agents',
  mcpAuth: initialMcpAuth = null,
  onAuthChange,
  compact = false
}) {
  const isAdmin = (user?.role || '').toLowerCase() === 'admin';
  const [mcpAuth, setMcpAuth] = useState(initialMcpAuth);
  const [workspaceCheck, setWorkspaceCheck] = useState(initialMcpAuth?.verifiedWorkspace || null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [useLoopbackRelay, setUseLoopbackRelay] = useState(() =>
    typeof window !== 'undefined' && window.location.hostname === 'm2w-voice-calling.vercel.app'
  );
  const [probing, setProbing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [waitingModalOpen, setWaitingModalOpen] = useState(false);
  const [pendingAuthUrl, setPendingAuthUrl] = useState('');
  const [popupBlocked, setPopupBlocked] = useState(false);

  const [banner, setBanner] = useState(null);
  const [errorObj, setErrorObj] = useState(null);

  const pollTimerRef = useRef(null);
  const popupRef = useRef(null);
  const onAuthChangeRef = useRef(onAuthChange);
  const statusInFlightRef = useRef(null);

  useEffect(() => {
    onAuthChangeRef.current = onAuthChange;
  }, [onAuthChange]);

  useEffect(() => {
    if (initialMcpAuth) {
      setMcpAuth(initialMcpAuth);
      if (initialMcpAuth.verifiedWorkspace) {
        setWorkspaceCheck(initialMcpAuth.verifiedWorkspace);
      }
    }
  }, [initialMcpAuth]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => stopPolling(), [stopPolling]);

  const fetchAuthStatus = useCallback(
    async (probe = false, { notifyParent = Boolean(probe) } = {}) => {
      if (!isAdmin) return null;
      if (!probe && statusInFlightRef.current) {
        return statusInFlightRef.current;
      }
      const run = (async () => {
        try {
          if (probe) setProbing(true);
          else setLoadingStatus(true);
          const res = await apiFetch(`/api/integrations/sarvam-oauth/status${probe ? '?probe=1' : ''}`);
          if (res?.mcpAuth) {
            setMcpAuth(res.mcpAuth);
          }
          if (res?.workspaceVerification) {
            setWorkspaceCheck(res.workspaceVerification);
          } else if (res?.mcpAuth?.verifiedWorkspace) {
            setWorkspaceCheck(res.mcpAuth.verifiedWorkspace);
          }
          if (notifyParent) {
            onAuthChangeRef.current?.(res.mcpAuth, res.workspaceVerification || null);
          }
          return res;
        } catch (err) {
          if (probe) setErrorObj(humanizeError(err));
          return null;
        } finally {
          setLoadingStatus(false);
          setProbing(false);
          if (!probe) statusInFlightRef.current = null;
        }
      })();
      if (!probe) statusInFlightRef.current = run;
      return run;
    },
    [isAdmin]
  );

  // Sync status once on mount for admins without triggering parent reload loops
  useEffect(() => {
    if (isAdmin) {
      fetchAuthStatus(false, { notifyParent: false });
    }
  }, [isAdmin, fetchAuthStatus]);

  // Listen for OAuth completion from popup/callback tab
  useEffect(() => {
    if (typeof window === 'undefined' || !('BroadcastChannel' in window)) return undefined;
    const ch = new BroadcastChannel(SARVAM_OAUTH_CHANNEL);
    ch.onmessage = async (event) => {
      const msg = event?.data;
      if (!msg || msg.type !== 'sarvam_oauth_complete') return;
      stopPolling();
      setWaitingModalOpen(false);
      setConnecting(false);
      try {
        popupRef.current?.close();
      } catch {
        // Ignore cross-window close issues
      }
      if (msg.ok) {
        setErrorObj(null);
        const updated = await fetchAuthStatus(true);
        const verified = updated?.workspaceVerification?.ok;
        setBanner(
          verified
            ? 'Sarvam account connected and Bambora Farms Sales Agent verified.'
            : 'Sarvam account signed in. Verify workspace status below before syncing.'
        );
      } else {
        setErrorObj(
          humanizeError({
            message: msg.reason || 'Sarvam authorization did not complete.',
            code: 'SARVAM_SSO_REQUIRED'
          })
        );
      }
    };
    return () => ch.close();
  }, [fetchAuthStatus, stopPolling]);

  const startPollingStatus = useCallback(() => {
    stopPolling();
    let ticks = 0;
    pollTimerRef.current = setInterval(async () => {
      ticks += 1;
      if (ticks > 120) {
        stopPolling();
        return;
      }
      const res = await apiFetch('/api/integrations/sarvam-oauth/status').catch(() => null);
      const auth = res?.mcpAuth;
      if (!auth) return;
      const authExpired = Boolean(auth.isExpired || auth.expired);
      if (auth.connected && !authExpired) {
        stopPolling();
        setWaitingModalOpen(false);
        setConnecting(false);
        setMcpAuth(auth);
        const verifiedRes = await fetchAuthStatus(true);
        setErrorObj(null);
        setBanner(
          verifiedRes?.workspaceVerification?.ok
            ? 'Sarvam account connected and Bambora Farms Sales Agent verified.'
            : 'Sarvam account connected successfully.'
        );
      } else if (auth.status === 'error' && auth.lastError) {
        stopPolling();
        setWaitingModalOpen(false);
        setConnecting(false);
        setMcpAuth(auth);
        setErrorObj(humanizeError({ message: auth.lastError, code: 'SARVAM_SSO_REQUIRED' }));
      }
    }, 2500);
  }, [fetchAuthStatus, stopPolling]);

  const handleConnectSarvam = async () => {
    if (!isAdmin) return;
    setErrorObj(null);
    setBanner(null);
    setConnecting(true);
    setPopupBlocked(false);

    // Open blank window synchronously during click gesture so browser popup blockers do not suppress SSO
    let popup = null;
    try {
      popup = window.open('about:blank', 'm2w_sarvam_oauth', 'width=640,height=780,menubar=no,toolbar=no,scrollbars=yes');
      popupRef.current = popup;
    } catch {
      popup = null;
    }

    try {
      const res = await apiFetch('/api/integrations/sarvam-oauth/start', {
        method: 'POST',
        body: JSON.stringify({
          redirectOrigin: window.location.origin,
          returnPath: returnPath === '/integrations' ? '/integrations' : '/agents',
          loopbackRelay: useLoopbackRelay
        })
      });

      const authUrl = res?.authorizationUrl;
      if (!authUrl) {
        throw new Error('Server did not return a Sarvam sign-in URL.');
      }
      setPendingAuthUrl(authUrl);
      setWaitingModalOpen(true);

      if (popup && !popup.closed) {
        popup.location.href = authUrl;
        popup.focus?.();
      } else {
        setPopupBlocked(true);
      }

      startPollingStatus();
    } catch (err) {
      if (popup && !popup.closed) {
        try {
          popup.close();
        } catch {
          // Ignore close failure
        }
      }
      setErrorObj(humanizeError(err));
      setWaitingModalOpen(false);
    } finally {
      setConnecting(false);
    }
  };

  const handleVerifyWorkspace = async () => {
    setErrorObj(null);
    setBanner(null);
    const res = await fetchAuthStatus(true);
    if (res?.workspaceVerification?.ok) {
      setBanner(
        `Verified Sarvam workspace and existing agent "${res.workspaceVerification.existingSummary?.name || 'Bambora Farms Sales Agent'}" (${res.workspaceVerification.appId}).`
      );
    } else if (res?.workspaceVerification?.error) {
      setErrorObj(
        humanizeError({
          message: res.workspaceVerification.error,
          code: res.workspaceVerification.workspaceMismatch
            ? 'WORKSPACE_MISMATCH'
            : res.workspaceVerification.expired
              ? 'SARVAM_OAUTH_EXPIRED'
              : 'SARVAM_SSO_REQUIRED',
          payload: res.workspaceVerification
        })
      );
    }
  };

  const handleRefreshSession = async () => {
    setErrorObj(null);
    setBanner(null);
    setRefreshing(true);
    try {
      const res = await apiFetch('/api/integrations/sarvam-oauth/refresh', { method: 'POST' });
      if (res?.mcpAuth) setMcpAuth(res.mcpAuth);
      if (res?.workspaceVerification) setWorkspaceCheck(res.workspaceVerification);
      onAuthChangeRef.current?.(res.mcpAuth, res.workspaceVerification || null);
      setBanner('Sarvam OAuth session refreshed.');
    } catch (err) {
      const statusRes = await fetchAuthStatus(false, { notifyParent: false });
      if (statusRes?.mcpAuth) setMcpAuth(statusRes.mcpAuth);
      setErrorObj(humanizeError(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleDisconnect = async () => {
    setErrorObj(null);
    setBanner(null);
    setDisconnecting(true);
    try {
      const res = await apiFetch('/api/integrations/sarvam-oauth/disconnect', { method: 'POST' });
      setMcpAuth(res.mcpAuth || null);
      setWorkspaceCheck(null);
      onAuthChangeRef.current?.(res.mcpAuth || null, null);
      setBanner('Disconnected Sarvam publishing account. Live phone calling (+917971414478) remains unchanged.');
    } catch (err) {
      setErrorObj(humanizeError(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const expired = Boolean(mcpAuth?.isExpired || mcpAuth?.expired);
  const sessionConnected = Boolean(mcpAuth?.sessionConnected ?? mcpAuth?.connected) && !expired;
  const workspaceMismatch = Boolean(mcpAuth?.workspaceMismatch || (workspaceCheck && workspaceCheck.agentFound === false));
  const connected = sessionConnected && !workspaceMismatch;

  return (
    <>
      <Card className={compact ? 'p-4' : 'p-5'}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 max-w-2xl">
            <div className="flex items-center gap-2 flex-wrap">
              <ShieldCheck className={`w-4 h-4 ${connected ? 'text-emerald-600' : expired ? 'text-amber-600' : 'text-slate-500'}`} />
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Sarvam Publishing Account (Admin SSO)
              </h3>
              {workspaceMismatch ? (
                <StatusPill tone="amber">Wrong Workspace</StatusPill>
              ) : connected ? (
                <StatusPill tone="emerald">Connected</StatusPill>
              ) : expired ? (
                <StatusPill tone="amber">Session Expired</StatusPill>
              ) : (
                <StatusPill tone="slate">Not Connected</StatusPill>
              )}
              {mcpAuth?.authMethod === 'env_token' && <StatusPill tone="sky">Env Token</StatusPill>}
            </div>

            <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
              {connected
                ? 'Your M2W Realty workspace is linked to Sarvam SSO via official OAuth 2.1. Existing live callers on +917971414478 stay untouched on your active live version until you explicitly approve Go Live.'
                : workspaceMismatch
                  ? 'Sarvam SSO is active, but its workspace cannot verify the configured M2W agent. Reconnect with the Sarvam account that owns the configured agent, deployment, and Vobiz number. Live calling stays unchanged.'
                  : expired
                  ? 'Your previous Sarvam SSO login expired (Sarvam sessions expire automatically for security). Reconnect to upload drafts, sync knowledge, or publish updates.'
                  : 'Connect your Sarvam administrator account using official browser OAuth 2.1 so M2W Realty can inspect drafts, sync scripts, and publish updates into Bambora Farms Sales Agent without passwords or manual tokens.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {isAdmin ? (
              <>
                {(!connected || expired || workspaceMismatch) && (
                  <button
                    type="button"
                    disabled={connecting}
                    onClick={handleConnectSarvam}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 text-xs font-semibold shadow-xs disabled:opacity-50 transition"
                  >
                    {connecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />}
                    {expired || workspaceMismatch ? 'Reconnect Correct Workspace' : 'Connect Sarvam Account'}
                  </button>
                )}

                {(!connected || expired || workspaceMismatch) && (
                  <div className="basis-full space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                    <label className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useLoopbackRelay}
                        onChange={(event) => setUseLoopbackRelay(event.target.checked)}
                        className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                      />
                      Use this computer’s callback relay for hosted sign-in
                    </label>
                    {useLoopbackRelay && (
                      <p>Before connecting, run <code className="rounded bg-slate-100 dark:bg-slate-800 px-1">npm run sarvam:oauth-relay</code> from the project folder and keep it running until sign-in returns here.</p>
                    )}
                  </div>
                )}

                {connected && (
                  <>
                    <button
                      type="button"
                      disabled={probing}
                      onClick={handleVerifyWorkspace}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                    >
                      {probing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />}
                      Verify Workspace
                    </button>

                    {mcpAuth?.hasRefreshToken && (
                      <button
                        type="button"
                        disabled={refreshing}
                        onClick={handleRefreshSession}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                        Refresh Session
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={disconnecting}
                      onClick={handleDisconnect}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 dark:border-rose-800 px-3 py-2 text-xs font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/40 disabled:opacity-50"
                    >
                      <Unlink className="w-3.5 h-3.5" />
                      Disconnect
                    </button>
                  </>
                )}
              </>
            ) : (
              <StatusPill tone="amber">Administrator Action Required</StatusPill>
            )}
          </div>
        </div>

        {(connected || expired || workspaceCheck) && (
          <div className="mt-3 grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs rounded-xl bg-slate-50/80 dark:bg-slate-950/40 border border-slate-200/80 dark:border-slate-800 p-3">
            <div>
              <div className="text-[11px] text-slate-500">Target Agent (No Duplicate Created)</div>
              <div className="font-semibold text-slate-800 dark:text-slate-200 mt-0.5 flex items-center gap-1.5">
                {workspaceCheck?.agentFound ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                )}
                <span className="truncate">
                  {workspaceCheck?.existingSummary?.name || 'Bambora Farms Sales Agent'} ({workspaceCheck?.appId || 'm2wRealtyag-7f5317ef-b9aa'})
                </span>
              </div>
            </div>

            <div>
              <div className="text-[11px] text-slate-500 flex items-center gap-1">
                <Clock className="w-3 h-3" /> Session Lifetime
              </div>
              <div className="font-medium text-slate-700 dark:text-slate-300 mt-0.5">
                {formatExpiryRemaining(mcpAuth)}
              </div>
            </div>

            <div>
              <div className="text-[11px] text-slate-500">Last Verified</div>
              <div className="font-medium text-slate-700 dark:text-slate-300 mt-0.5">
                {mcpAuth?.lastVerifiedAt ? formatDateTime(mcpAuth.lastVerifiedAt) : loadingStatus ? 'Checking...' : 'Pending verification'}
              </div>
            </div>
          </div>
        )}

        {banner && (
          <div className="mt-3">
            <StatusNotice type="success">{banner}</StatusNotice>
          </div>
        )}

        {errorObj && (
          <div className="mt-3">
            <FriendlyErrorNotice error={errorObj} showAdvanced={isAdmin} onDismiss={() => setErrorObj(null)} />
          </div>
        )}

        {isAdmin && (
          <CollapsibleSection
            className="mt-3"
            title="Security & Official OAuth Flow Details"
            subtitle="Official Sarvam MCP OAuth 2.1 + PKCE session details"
            defaultOpen={false}
          >
            <div className="space-y-2 text-xs text-slate-600 dark:text-slate-300 pt-2">
              <p className="leading-relaxed">
                <strong>How OAuth 2.1 + PKCE works:</strong> Clicking <strong>Connect Sarvam Account</strong> redirects you exclusively to Sarvam&apos;s official authorization screen for <span className="font-mono">https://mcp.sarvam.ai/voice-agents</span> (<span className="font-mono">indus.sarvam.ai/device</span>). M2W Realty never asks for your Sarvam password, reads browser cookies, or asks you to copy a manual bearer token.
              </p>
              <p className="leading-relaxed text-slate-500 dark:text-slate-400">
                <strong>Known session behavior:</strong> Sarvam SSO tokens typically expire after 24 hours; when a session expires, M2W Realty asks you to click <strong>Reconnect Sarvam Account</strong>.
              </p>
            </div>
          </CollapsibleSection>
        )}
      </Card>

      <Modal
        open={waitingModalOpen}
        onClose={() => {
          stopPolling();
          setWaitingModalOpen(false);
        }}
        maxWidth="max-w-md"
        title="Approve Connection on Sarvam SSO"
        subtitle="Finish signing in using your Sarvam browser window — M2W Realty will detect approval automatically."
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                stopPolling();
                setWaitingModalOpen(false);
              }}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold"
            >
              Close
            </button>
            <button
              type="button"
              onClick={async () => {
                const res = await fetchAuthStatus(true);
                if (res?.mcpAuth?.connected && !res?.mcpAuth?.isExpired && !res?.mcpAuth?.expired) {
                  stopPolling();
                  setWaitingModalOpen(false);
                  setBanner('Sarvam account connected and workspace verified.');
                }
              }}
              className="rounded-lg bg-teal-600 hover:bg-teal-700 text-white px-4 py-1.5 text-xs font-semibold"
            >
              I Approved — Check Status
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300">
          {popupBlocked && (
            <StatusNotice type="warning" title="Browser popup was blocked">
              Click the button below to open Sarvam&apos;s official login page in a new tab.
            </StatusNotice>
          )}
          <div className="flex items-center gap-2 rounded-xl border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/30 px-3.5 py-3 text-indigo-900 dark:text-indigo-200">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            <span>Waiting for approval on Sarvam SSO (checking automatically every few seconds)...</span>
          </div>
          {pendingAuthUrl && (
            <a
              href={pendingAuthUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2.5 text-xs font-semibold shadow-xs transition"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              Open Sarvam Login Page
            </a>
          )}
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Make sure you sign in with the Sarvam account that owns <strong>Bambora Farms Sales Agent</strong> (<span className="font-mono">+917971414478</span>). Once approved, Sarvam redirects back automatically.
          </p>
        </div>
      </Modal>
    </>
  );
}
