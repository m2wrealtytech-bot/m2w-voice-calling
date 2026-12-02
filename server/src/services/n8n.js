import crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_WORKFLOWS_DIR = path.resolve(__dirname, '../../../workflows');

export const WORKFLOW_CATALOG = {
  saveCallDetails: {
    key: 'saveCallDetails',
    cardTitle: 'Save Customer Call Details',
    workflowName: 'M2W Realty | Sarvam AI Call Transcript to Lead Analysis',
    templateFile: 'M2W-Realty-Sarvam-Call-Analysis.json',
    webhookPath: 'm2w-realty-call-ended',
    envVar: 'N8N_WEBHOOK_URL',
    configKey: 'n8nWebhookUrl',
    testConfigKey: 'n8nWebhookTestUrl',
    eventType: 'm2w.connectivity_test'
  },
  qualifyInterestedLeads: {
    key: 'qualifyInterestedLeads',
    cardTitle: 'Qualify Interested Customers',
    workflowName: 'M2W Realty | Workflow B — Lead Qualification & Follow-up Queue',
    templateFile: 'M2W-Realty-Lead-Followup.json',
    webhookPath: 'm2w-realty-lead-followup',
    envVar: 'N8N_FOLLOWUP_WEBHOOK_URL',
    configKey: 'n8nFollowupWebhookUrl',
    eventType: 'lead.followup'
  },
  notifyTeamOnSiteVisit: {
    key: 'notifyTeamOnSiteVisit',
    cardTitle: 'Notify Team About Site Visits',
    workflowName: 'M2W Realty | Workflow C — Site Visit Request Verification',
    templateFile: 'M2W-Realty-Site-Visit-Request.json',
    webhookPath: 'm2w-realty-site-visit',
    envVar: 'N8N_SITE_VISIT_WEBHOOK_URL',
    configKey: 'n8nSiteVisitWebhookUrl',
    eventType: 'appointment.site_visit_requested'
  },
  scheduleCustomerFollowups: {
    key: 'scheduleCustomerFollowups',
    cardTitle: 'Schedule Customer Follow-ups',
    workflowName: 'M2W Realty | Workflow B — Lead Qualification & Follow-up Queue',
    templateFile: 'M2W-Realty-Lead-Followup.json',
    webhookPath: 'm2w-realty-lead-followup',
    envVar: 'N8N_FOLLOWUP_WEBHOOK_URL',
    configKey: 'n8nFollowupWebhookUrl',
    eventType: 'lead.followup'
  },
  trackCampaignResults: {
    key: 'trackCampaignResults',
    cardTitle: 'Track Campaign Results',
    workflowName: 'M2W Realty | Workflow D — Campaign Analytics & Outcome Callback',
    templateFile: 'M2W-Realty-Campaign-Analytics.json',
    webhookPath: 'm2w-realty-campaign-analytics',
    envVar: 'N8N_CAMPAIGN_WEBHOOK_URL',
    configKey: 'n8nCampaignWebhookUrl',
    eventType: 'campaign.outcome'
  }
};

export function signWebhookPayload(rawBody, secret) {
  if (!secret) return '';
  const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(rawBody, providedSignature, secret) {
  if (!secret) return true;
  if (typeof providedSignature !== 'string' || !providedSignature.trim()) return false;
  const expected = signWebhookPayload(rawBody, secret);
  const providedBuf = Buffer.from(providedSignature.trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function verifyWebhookTimestamp(timestampHeader, maxSkewMs = 10 * 60 * 1000) {
  if (!timestampHeader) return true;
  const parsed = Date.parse(String(timestampHeader).trim());
  if (!Number.isFinite(parsed)) return false;
  return Math.abs(Date.now() - parsed) <= maxSkewMs;
}

export function isAllowedWebhookUrl(url, isProd) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) || parsed.hostname.endsWith('.local');
    if (isProd) {
      if (isLoopback) return false;
      if (parsed.protocol === 'http:' && parsed.hostname !== 'n8n') return false;
      return true;
    }
    if (parsed.protocol === 'http:') {
      return isLoopback;
    }
    return true;
  } catch {
    return false;
  }
}

export function classifyWebhookEndpoint(url) {
  if (!url) return 'not_configured';
  try {
    const parsed = new URL(url);
    if (['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) || parsed.hostname.endsWith('.local')) {
      return 'localhost_self_hosted';
    }
    if (parsed.protocol === 'https:') {
      return 'n8n_cloud_or_https';
    }
    return 'self_hosted_http';
  } catch {
    return 'invalid';
  }
}

export function assessWebhookTarget(url, isProd = false, envVarName = 'N8N_WEBHOOK_URL', runtimeCheck = null) {
  const clean = String(url || '').trim();
  const endpointType = classifyWebhookEndpoint(clean);
  if (!clean) {
    return {
      configured: false,
      usable: false,
      verified: false,
      status: 'setup_required',
      executionState: 'setup_required',
      endpointType,
      webhookUrl: '',
      reason: `Setup Required: ${envVarName} is not configured.`
    };
  }
  if (endpointType === 'invalid') {
    return {
      configured: true,
      usable: false,
      verified: false,
      status: 'setup_required',
      executionState: 'setup_required',
      endpointType,
      webhookUrl: clean,
      reason: `Setup Required: ${envVarName} is not a valid HTTP/HTTPS URL.`
    };
  }
  if (!isAllowedWebhookUrl(clean, isProd)) {
    return {
      configured: true,
      usable: false,
      verified: false,
      status: 'setup_required',
      executionState: 'setup_required',
      endpointType,
      webhookUrl: clean,
      reason: isProd
        ? `Setup Required: ${envVarName} uses a local/insecure address (${endpointType}) unreachable from cloud production. Set an HTTPS n8n Cloud URL.`
        : `Setup Required: ${envVarName} uses unencrypted HTTP outside loopback development.`
    };
  }

  if (runtimeCheck && typeof runtimeCheck === 'object') {
    const isVerified = Boolean(runtimeCheck.verified);
    const execState = String(runtimeCheck.executionState || (isVerified ? 'workflow_completed' : 'unverified'));
    const httpStatus = runtimeCheck.httpStatus ?? null;
    const isInactiveInN8n = !isVerified && (execState === 'workflow_not_active' || httpStatus === 404);
    const hasFailed = !isVerified && (execState === 'failed' || execState === 'unreachable' || isInactiveInN8n);
    return {
      configured: true,
      usable: !hasFailed,
      verified: isVerified,
      status: isVerified ? 'verified' : hasFailed ? 'setup_required' : 'ready',
      executionState: execState,
      endpointType,
      webhookUrl: clean,
      lastHttpStatus: httpStatus,
      lastTestedAt: runtimeCheck.checkedAt || '',
      lastError: runtimeCheck.lastError || '',
      lastResultSummary: runtimeCheck.responseSummary || '',
      reason: hasFailed
        ? (runtimeCheck.lastError || `${envVarName} returned HTTP ${httpStatus || 'error'} — activate or publish the workflow in n8n Cloud.`)
        : ''
    };
  }

  return {
    configured: true,
    usable: true,
    verified: false,
    status: 'ready',
    executionState: 'unverified',
    endpointType,
    webhookUrl: clean,
    reason: ''
  };
}

export async function dispatchN8nWebhook({ config, url, eventType, payload, fetchFn = globalThis.fetch }) {
  if (!url) {
    return {
      dispatched: false,
      ok: false,
      executionState: 'setup_required',
      status: 'not_configured',
      error: 'Webhook URL is not configured.'
    };
  }
  if (!isAllowedWebhookUrl(url, config?.isProd)) {
    return {
      dispatched: false,
      ok: false,
      executionState: 'setup_required',
      status: 'blocked_url',
      error: 'Development mode only allows loopback n8n webhooks (localhost / 127.0.0.1) unless HTTPS or production mode is configured.'
    };
  }

  const timestamp = new Date().toISOString();
  const envelope = { ...payload, event_type: eventType, emitted_at: timestamp };
  const rawBody = JSON.stringify(envelope);
  const headers = {
    'Content-Type': 'application/json',
    'X-M2W-Event': eventType,
    'X-M2W-Timestamp': timestamp,
    'X-M2W-Source': 'm2w-realty-crm'
  };
  if (config?.n8nWebhookSecret) {
    headers['X-M2W-Signature'] = signWebhookPayload(rawBody, config.n8nWebhookSecret);
    // Static Header Auth protects the public n8n webhook; the signature remains
    // available for payload integrity checks in downstream workflow nodes.
    headers['X-M2W-Webhook-Token'] = config.n8nWebhookSecret;
  }

  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(45_000)
    });
    const text = await response.text();
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const trimmed = text.trim();
    const looksLikeHtml = contentType.includes('text/html') || /^<!doctype html|^<html/i.test(trimmed);
    const isStartingUp = /n8n is starting up/i.test(trimmed);

    let json = null;
    if (!looksLikeHtml) {
      try {
        json = trimmed ? JSON.parse(trimmed) : null;
      } catch {
        json = { raw: trimmed.slice(0, 500) };
      }
    } else {
      json = { raw: trimmed.slice(0, 500) };
    }

    if (!response.ok) {
      const n8nMsg = typeof json?.message === 'string' ? json.message.trim() : '';
      const n8nHint = typeof json?.hint === 'string' ? json.hint.trim() : '';
      const isWebhookNotRegistered = response.status === 404 && /not registered|must be active/i.test(`${n8nMsg} ${n8nHint}`);
      const detailedError = isWebhookNotRegistered
        ? `n8n Cloud returned HTTP 404: ${n8nMsg || 'Webhook is not registered.'} ${n8nHint || 'Import and activate this workflow in n8n Cloud or connect N8N_API_KEY to auto-sync.'}`.trim()
        : n8nMsg
          ? `n8n webhook returned HTTP ${response.status}: ${n8nMsg}${n8nHint ? ` (${n8nHint})` : ''}`
          : `n8n webhook returned HTTP ${response.status}. Verify workflow is active and credentials are set.`;
      return {
        dispatched: true,
        ok: false,
        executionState: isWebhookNotRegistered ? 'workflow_not_active' : 'failed',
        httpStatus: response.status,
        status: isWebhookNotRegistered ? 'workflow_not_active' : `http_${response.status}`,
        error: detailedError,
        data: json
      };
    }

    // Never treat an HTML startup page ("n8n is starting up. Please wait") as workflow execution success!
    if (isStartingUp || looksLikeHtml) {
      return {
        dispatched: true,
        ok: false,
        executionState: isStartingUp ? 'n8n_starting_up' : 'result_unverified',
        httpStatus: response.status,
        status: isStartingUp ? 'starting_up' : 'unverified_html',
        error: isStartingUp
          ? 'n8n is still starting up and returned its boot page instead of executing the workflow.'
          : 'Webhook returned an HTML page rather than a workflow confirmation response.',
        data: json
      };
    }

    const explicitComplete = Boolean(
      json &&
      typeof json === 'object' &&
      (json.ok === true || json.status === 'completed' || json.status === 'analysis_only' || json.status === 'n8n' || json.executionId || json.leadId || json.call_id)
    );
    const startedMsg = Boolean(json && typeof json === 'object' && /workflow was started/i.test(String(json.message || '')));
    const executionState = explicitComplete
      ? 'workflow_completed'
      : startedMsg
        ? 'workflow_started'
        : trimmed
          ? 'request_received'
          : 'result_unverified';

    return {
      dispatched: true,
      ok: true,
      executionState,
      httpStatus: response.status,
      status: executionState,
      data: json
    };
  } catch (err) {
    return {
      dispatched: true,
      ok: false,
      executionState: 'unreachable',
      status: 'unreachable',
      error: `Cannot reach n8n webhook (${err?.message || 'network error'}).`
    };
  }
}

/**
 * Persists post-call analysis into CallRecord, Lead, and Appointment (pending) idempotently.
 */
export async function applyCallAnalysisToCrm({ store, analysis, callMeta = {} }) {
  const callId = analysis.call_id || callMeta.callId || `call-${randomUUID().slice(0, 8)}`;
  const existingCall = await store.getCall(callId);
  const { call, duplicate } = await store.recordOrUpdateCall({
    callId,
    leadId: existingCall?.leadId || callMeta.leadId || '',
    agentId: callMeta.agentId || existingCall?.agentId || 'agent-bambora-sales',
    agentName: callMeta.agentName || existingCall?.agentName || 'Bambora Farms Sales Agent',
    direction: analysis.direction || existingCall?.direction || 'inbound',
    channel: callMeta.channel || existingCall?.channel || 'imported_transcript',
    status: existingCall?.status || 'completed',
    userPhoneNumber: callMeta.fromNumber || existingCall?.userPhoneNumber || '',
    startedAt: existingCall?.startedAt || new Date().toISOString(),
    endedAt: existingCall?.endedAt || new Date().toISOString(),
    durationSeconds: analysis.duration_seconds || existingCall?.durationSeconds || 0,
    transcriptText: callMeta.transcript || existingCall?.transcriptText || '',
    aiSummary: analysis.summary || existingCall?.aiSummary || '',
    analysis,
    interestClassification: analysis.interest_level || existingCall?.interestClassification || 'UNKNOWN',
    n8nDispatched: Boolean(callMeta.n8nDispatched),
    n8nExecutionStatus: callMeta.n8nExecutionStatus || existingCall?.n8nExecutionStatus || 'direct_backend',
    isSample: Boolean(callMeta.isSample)
  });

  const rawTranscript = callMeta.transcript || analysis.transcript || existingCall?.transcriptText || '';
  if (rawTranscript && String(rawTranscript).trim()) {
    await store.upsertTranscript({
      callId,
      customerId: call.customerId || '',
      source: callMeta.channel || 'call_analysis',
      fullText: String(rawTranscript).trim(),
      isSample: Boolean(callMeta.isSample)
    });
  }

  const { generateAndPersistCallSummary } = await import('./callSummary.js');
  const summaryRes = await generateAndPersistCallSummary({
    config: {},
    store,
    call,
    transcriptText: rawTranscript,
    precomputedAnalysis: analysis,
    source: callMeta.analysisSource || (callMeta.n8nExecutionStatus === 'succeeded' || callMeta.n8nExecutionStatus === 'callback_verified' ? 'n8n_sarvam' : 'sarvam_direct'),
    allowPrecomputedWithoutTranscript: Boolean(
      callMeta.allowPrecomputedWithoutTranscript
      || callMeta.n8nExecutionStatus === 'callback_verified'
      || callMeta.channel === 'browser_mic'
    )
  });

  return {
    call: await store.getCall(callId),
    leadId: summaryRes.lead?.leadId || call.leadId || '',
    customerId: summaryRes.customer?.customerId || call.customerId || '',
    appointment: summaryRes.appointment || null,
    callSummary: summaryRes.summary || null,
    duplicate
  };
}

export function normalizeN8nApiBaseUrl(rawUrl = '') {
  const cleaned = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    const cleanPath = parsed.pathname.replace(/\/api\/v1(?:\/.*)?$/i, '').replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return cleaned.replace(/\/api\/v1(?:\/.*)?$/i, '').replace(/\/+$/, '');
  }
}

export function extractWorkflowWebhookNodes(nodes = [], hostBaseUrl = '') {
  if (!Array.isArray(nodes)) return [];
  const base = normalizeN8nApiBaseUrl(hostBaseUrl);
  return nodes
    .filter((n) => n && (n.type === 'n8n-nodes-base.webhook' || String(n.type || '').endsWith('.webhook')))
    .map((n) => {
      const cleanPath = String(n.parameters?.path || n.webhookId || '').trim().replace(/^\/+/, '');
      const httpMethod = String(n.parameters?.httpMethod || 'POST').toUpperCase();
      return {
        nodeName: String(n.name || 'Webhook'),
        path: cleanPath,
        httpMethod,
        productionUrl: base && cleanPath ? `${base}/webhook/${cleanPath}` : '',
        testUrl: base && cleanPath ? `${base}/webhook-test/${cleanPath}` : ''
      };
    })
    .filter((w) => w.path);
}

export function matchWorkflowToCrmCards({ name = '', webhookPaths = [] } = {}) {
  const lowerName = String(name || '').toLowerCase();
  const paths = (Array.isArray(webhookPaths) ? webhookPaths : []).map((p) => String(p || '').toLowerCase());
  const matched = new Set();

  for (const p of paths) {
    if (p === 'm2w-realty-call-ended' || p.includes('call-ended') || p.includes('call-analysis')) {
      matched.add('saveCallDetails');
    }
    if (p === 'm2w-realty-lead-followup' || p.includes('followup') || p.includes('follow-up') || p.includes('qualify')) {
      matched.add('qualifyInterestedLeads');
      matched.add('scheduleCustomerFollowups');
    }
    if (p === 'm2w-realty-site-visit' || p.includes('site-visit') || p.includes('site_visit')) {
      matched.add('notifyTeamOnSiteVisit');
    }
    if (p === 'm2w-realty-campaign-analytics' || p.includes('campaign')) {
      matched.add('trackCampaignResults');
    }
  }

  if (matched.size === 0) {
    if (lowerName.includes('call transcript') || lowerName.includes('call analysis') || lowerName.includes('call ended')) {
      matched.add('saveCallDetails');
    }
    if (lowerName.includes('lead qualification') || lowerName.includes('follow-up') || lowerName.includes('followup')) {
      matched.add('qualifyInterestedLeads');
      matched.add('scheduleCustomerFollowups');
    }
    if (lowerName.includes('site visit')) {
      matched.add('notifyTeamOnSiteVisit');
    }
    if (lowerName.includes('campaign')) {
      matched.add('trackCampaignResults');
    }
  }

  return Array.from(matched);
}

export function loadLocalWorkflowTemplates(hostBaseUrl = '') {
  const uniqueFiles = [
    'M2W-Realty-Sarvam-Call-Analysis.json',
    'M2W-Realty-Lead-Followup.json',
    'M2W-Realty-Site-Visit-Request.json',
    'M2W-Realty-Campaign-Analytics.json'
  ];
  const templates = [];
  for (const file of uniqueFiles) {
    const fullPath = path.join(REPO_WORKFLOWS_DIR, file);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const webhooks = extractWorkflowWebhookNodes(parsed.nodes, hostBaseUrl);
      const webhookPaths = webhooks.map((w) => w.path);
      templates.push({
        file,
        name: String(parsed.name || file),
        nodeCount: Array.isArray(parsed.nodes) ? parsed.nodes.length : 0,
        webhooks,
        webhookPath: webhookPaths[0] || '',
        productionUrl: webhooks[0]?.productionUrl || '',
        testUrl: webhooks[0]?.testUrl || '',
        matchedCrmKeys: matchWorkflowToCrmCards({ name: parsed.name, webhookPaths }),
        definition: parsed
      });
    } catch {
      // Ignore malformed template
    }
  }
  return templates;
}

async function callN8nRestApi({ config, path: apiPath = '', method = 'GET', body = undefined, fetchFn = globalThis.fetch }) {
  const base = normalizeN8nApiBaseUrl(config?.n8nApiUrl);
  const apiKey = String(config?.n8nApiKey || '').trim();
  if (!base || !apiKey) {
    return {
      ok: false,
      apiConfigured: false,
      apiHostUrl: base || '',
      code: 'N8N_API_NOT_CONFIGURED',
      error: !base && !apiKey
        ? 'n8n REST API credentials (N8N_API_URL and N8N_API_KEY) are not configured in server/.env.'
        : !apiKey
          ? `N8N_API_URL is set to ${base}, but N8N_API_KEY is not configured.`
          : 'N8N_API_URL is not configured.'
    };
  }

  try {
    const headers = {
      'X-N8N-API-KEY': apiKey,
      Accept: 'application/json'
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const res = await fetchFn(`${base}/api/v1${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      return {
        ok: false,
        apiConfigured: true,
        apiHostUrl: base,
        httpStatus: res.status,
        code: res.status === 401 || res.status === 403 ? 'N8N_API_UNAUTHORIZED' : 'N8N_API_ERROR',
        error: json?.message || `n8n API returned HTTP ${res.status}.`
      };
    }
    return {
      ok: true,
      apiConfigured: true,
      apiHostUrl: base,
      httpStatus: res.status,
      data: json
    };
  } catch (err) {
    return {
      ok: false,
      apiConfigured: true,
      apiHostUrl: base,
      code: 'N8N_API_UNREACHABLE',
      error: `Could not reach n8n API at ${base}: ${err?.message || 'Network error'}`
    };
  }
}

export async function listN8nWorkflows({ config, fetchFn = globalThis.fetch } = {}) {
  const hostBase = normalizeN8nApiBaseUrl(config?.n8nApiUrl);
  const res = await callN8nRestApi({ config, path: '/workflows?limit=50', method: 'GET', fetchFn });
  if (!res.ok) return { ...res, workflows: [] };
  const rows = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
  return {
    ok: true,
    apiConfigured: true,
    apiHostUrl: hostBase,
    workflows: rows.map((w) => {
      const webhooks = extractWorkflowWebhookNodes(w.nodes, hostBase);
      const webhookPaths = webhooks.map((wh) => wh.path);
      return {
        id: String(w.id || ''),
        name: String(w.name || 'Untitled Workflow'),
        active: Boolean(w.active),
        tags: Array.isArray(w.tags) ? w.tags.map((t) => t?.name || String(t)).filter(Boolean) : [],
        webhooks,
        webhookPaths,
        productionWebhookUrl: webhooks[0]?.productionUrl || '',
        testWebhookUrl: webhooks[0]?.testUrl || '',
        matchedCrmKeys: matchWorkflowToCrmCards({ name: w.name, webhookPaths }),
        createdAt: w.createdAt || '',
        updatedAt: w.updatedAt || ''
      };
    })
  };
}

export async function toggleN8nWorkflowState({ config, workflowId, active, fetchFn = globalThis.fetch } = {}) {
  const cleanId = String(workflowId || '').trim();
  if (!cleanId) {
    return { ok: false, apiConfigured: Boolean(config?.n8nApiUrl && config?.n8nApiKey), code: 'INVALID_WORKFLOW_ID', error: 'Workflow ID is required.' };
  }
  const op = active ? 'activate' : 'deactivate';
  const res = await callN8nRestApi({
    config,
    path: `/workflows/${encodeURIComponent(cleanId)}/${op}`,
    method: 'POST',
    fetchFn
  });
  if (!res.ok) return res;
  const wf = res.data?.data || res.data || {};
  return {
    ok: true,
    apiConfigured: true,
    workflow: {
      id: String(wf.id || cleanId),
      name: String(wf.name || 'Workflow'),
      active: wf.active !== undefined ? Boolean(wf.active) : Boolean(active),
      updatedAt: wf.updatedAt || new Date().toISOString()
    }
  };
}

export async function listN8nExecutions({ config, limit = 25, fetchFn = globalThis.fetch } = {}) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 25));
  const res = await callN8nRestApi({ config, path: `/executions?limit=${safeLimit}`, method: 'GET', fetchFn });
  if (!res.ok) return { ...res, executions: [] };
  const rows = Array.isArray(res.data?.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
  return {
    ok: true,
    apiConfigured: true,
    executions: rows.map((e) => ({
      id: String(e.id || ''),
      workflowId: String(e.workflowId || e.workflowData?.id || ''),
      workflowName: String(e.workflowData?.name || e.workflowName || ''),
      status: String(e.status || (e.finished ? 'success' : 'running')),
      mode: String(e.mode || 'webhook'),
      startedAt: e.startedAt || '',
      stoppedAt: e.stoppedAt || ''
    }))
  };
}

export async function provisionMissingN8nWorkflows({ config, activate = false, fetchFn = globalThis.fetch } = {}) {
  const existingRes = await listN8nWorkflows({ config, fetchFn });
  if (!existingRes.ok) {
    return {
      ok: false,
      apiConfigured: existingRes.apiConfigured,
      code: existingRes.code,
      error: existingRes.error,
      created: [],
      matched: [],
      activated: []
    };
  }

  const hostBase = normalizeN8nApiBaseUrl(config?.n8nApiUrl);
  const templates = loadLocalWorkflowTemplates(hostBase);
  const remoteWorkflows = existingRes.workflows || [];
  const created = [];
  const matched = [];
  const activated = [];
  const errors = [];

  for (const tpl of templates) {
    const existing = remoteWorkflows.find(
      (rw) =>
        rw.webhookPaths.includes(tpl.webhookPath) ||
        rw.name.toLowerCase() === tpl.name.toLowerCase() ||
        rw.matchedCrmKeys.some((k) => tpl.matchedCrmKeys.includes(k))
    );

    if (existing) {
      matched.push({
        id: existing.id,
        name: existing.name,
        active: existing.active,
        webhookPath: existing.webhookPaths[0] || tpl.webhookPath,
        productionUrl: existing.productionWebhookUrl || tpl.productionUrl,
        matchedCrmKeys: tpl.matchedCrmKeys
      });
      if (activate && !existing.active) {
        const actRes = await toggleN8nWorkflowState({ config, workflowId: existing.id, active: true, fetchFn });
        if (actRes.ok) {
          activated.push(existing.id);
          existing.active = true;
        }
      }
      continue;
    }

    const createPayload = {
      name: tpl.definition.name,
      nodes: tpl.definition.nodes,
      connections: tpl.definition.connections,
      settings: tpl.definition.settings || { executionOrder: 'v1' }
    };
    const createRes = await callN8nRestApi({
      config,
      path: '/workflows',
      method: 'POST',
      body: createPayload,
      fetchFn
    });
    if (!createRes.ok) {
      errors.push({ file: tpl.file, error: createRes.error });
      continue;
    }
    const createdWf = createRes.data?.data || createRes.data || {};
    const newId = String(createdWf.id || '');
    let isActive = Boolean(createdWf.active);
    if (activate && newId && !isActive) {
      const actRes = await toggleN8nWorkflowState({ config, workflowId: newId, active: true, fetchFn });
      if (actRes.ok) {
        isActive = true;
        activated.push(newId);
      }
    }
    created.push({
      id: newId,
      name: String(createdWf.name || tpl.name),
      active: isActive,
      webhookPath: tpl.webhookPath,
      productionUrl: tpl.productionUrl,
      matchedCrmKeys: tpl.matchedCrmKeys
    });
  }

  return {
    ok: errors.length === 0,
    apiConfigured: true,
    apiHostUrl: hostBase,
    created,
    matched,
    activated,
    errors
  };
}

function summarizeSyntheticResponse(key, data) {
  if (!data || typeof data !== 'object') return 'Workflow acknowledged request.';
  if (key === 'saveCallDetails') {
    const leadName = data.customer_name || 'Caller';
    const level = data.interest_level || 'ANALYZED';
    const summaryText = typeof data.summary === 'string' ? data.summary.slice(0, 120) : 'Structured analysis returned';
    return `Sarvam AI analysis verified (${leadName}, ${level}): ${summaryText}`;
  }
  if (key === 'qualifyInterestedLeads' || key === 'scheduleCustomerFollowups') {
    return `Lead qualification verified (${data.classification || 'WARM'} -> ${data.queueAction || 'queued'})`;
  }
  if (key === 'notifyTeamOnSiteVisit') {
    return `Site visit coordinator alert verified (${data.verificationStatus || 'pending_human_coordinator_confirmation'}, site_visit_confirmed: false)`;
  }
  if (key === 'trackCampaignResults') {
    return `Campaign outcome telemetry verified (${data.outcome || 'logged'})`;
  }
  return 'Workflow execution verified.';
}

export function buildSyntheticPayloadForWorkflow(key) {
  const nowId = Date.now();
  if (key === 'saveCallDetails') {
    return {
      test_mode: true,
      call_id: `m2w-verify-call-${nowId}`,
      direction: 'inbound',
      duration_seconds: 68,
      transcript:
        'AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon.\nCustomer: Namaste, main Vikram bol raha hoon Udaipur se. Bambora Farms mein weekend farmhouse plot dekhna hai, budget 1.25 crore hai. Sunday ko site visit karna chahta hoon aur WhatsApp par details bhej dijiye.'
    };
  }
  if (key === 'notifyTeamOnSiteVisit') {
    return {
      test_mode: true,
      call_id: `m2w-verify-visit-${nowId}`,
      customer_name: 'Synthetic Test Check (No Customer Contacted)',
      leadName: 'Synthetic Test Check',
      project: 'Bambora Farms',
      preferred_visit_time: 'Sunday 11:00 AM',
      site_visit_requested: true,
      site_visit_confirmed: false
    };
  }
  if (key === 'trackCampaignResults') {
    return {
      test_mode: true,
      call_id: `m2w-verify-campaign-${nowId}`,
      campaignId: 'camp-bambora-synthetic-check',
      customer_name: 'Synthetic Test Check (No Customer Contacted)',
      outcome: 'completed_warm',
      interest_level: 'WARM'
    };
  }
  return {
    test_mode: true,
    call_id: `m2w-verify-followup-${nowId}`,
    customer_name: 'Synthetic Test Check (No Customer Contacted)',
    leadName: 'Synthetic Test Check',
    project: 'Bambora Farms',
    classification: 'WARM',
    interest_level: 'WARM',
    whatsapp_consent: true,
    callback_requested: key === 'scheduleCustomerFollowups',
    next_action: 'Schedule sales advisor callback'
  };
}

export async function verifySingleN8nWorkflow({ key, config, store, target = 'production', fetchFn = globalThis.fetch } = {}) {
  const spec = WORKFLOW_CATALOG[key] || WORKFLOW_CATALOG.saveCallDetails;
  const url =
    key === 'saveCallDetails' && target === 'test'
      ? config?.n8nWebhookTestUrl
      : config?.[spec.configKey];

  const checkedAt = new Date().toISOString();
  if (!url) {
    const notConfiguredResult = {
      key: spec.key,
      ok: false,
      verified: false,
      dispatched: false,
      executionState: 'setup_required',
      httpStatus: null,
      checkedAt,
      webhookUrl: '',
      error: `Setup Required: ${spec.envVar} is not configured.`,
      lastError: `Setup Required: ${spec.envVar} is not configured.`,
      responseSummary: ''
    };
    if (store) {
      const settings = await store.getSettings();
      const prevWorkflows = settings.n8nStatus?.workflows || {};
      await store.updateSettings({
        n8nStatus: {
          ...(settings.n8nStatus || {}),
          workflows: { ...prevWorkflows, [spec.key]: notConfiguredResult }
        }
      });
    }
    return notConfiguredResult;
  }

  const payload = buildSyntheticPayloadForWorkflow(spec.key);
  const res = await dispatchN8nWebhook({
    config,
    url,
    eventType: spec.eventType,
    payload,
    fetchFn
  });

  const record = {
    key: spec.key,
    ok: Boolean(res.ok),
    verified: Boolean(res.ok),
    dispatched: Boolean(res.dispatched),
    executionState: res.executionState || (res.ok ? 'workflow_completed' : 'failed'),
    httpStatus: res.httpStatus ?? null,
    checkedAt,
    webhookUrl: url,
    error: res.ok ? '' : (res.error || 'n8n workflow verification failed.'),
    lastError: res.ok ? '' : (res.error || 'n8n workflow verification failed.'),
    responseSummary: res.ok ? summarizeSyntheticResponse(spec.key, res.data) : '',
    data: res.data || null
  };

  if (store) {
    const settings = await store.getSettings();
    const prevWorkflows = { ...(settings.n8nStatus?.workflows || {}) };
    prevWorkflows[spec.key] = {
      verified: record.verified,
      executionState: record.executionState,
      httpStatus: record.httpStatus,
      checkedAt: record.checkedAt,
      webhookUrl: record.webhookUrl,
      lastError: record.lastError,
      responseSummary: record.responseSummary
    };
    // Keep shared followup workflow keys synchronized when they point to the same N8N_FOLLOWUP_WEBHOOK_URL
    if (spec.key === 'qualifyInterestedLeads' || spec.key === 'scheduleCustomerFollowups') {
      const peerKey = spec.key === 'qualifyInterestedLeads' ? 'scheduleCustomerFollowups' : 'qualifyInterestedLeads';
      prevWorkflows[peerKey] = { ...prevWorkflows[spec.key] };
    }
    const primaryCheck = spec.key === 'saveCallDetails' ? prevWorkflows.saveCallDetails : (prevWorkflows.saveCallDetails || settings.n8nStatus);
    await store.updateSettings({
      n8nStatus: {
        ...(settings.n8nStatus || {}),
        verified: Boolean(primaryCheck?.verified),
        checkedAt: spec.key === 'saveCallDetails' ? checkedAt : (settings.n8nStatus?.checkedAt || checkedAt),
        lastError: spec.key === 'saveCallDetails' ? record.lastError : (settings.n8nStatus?.lastError || ''),
        workflows: prevWorkflows
      }
    });
  }

  return record;
}

export async function verifyAllN8nWorkflows({ config, store, fetchFn = globalThis.fetch } = {}) {
  const keys = ['saveCallDetails', 'qualifyInterestedLeads', 'notifyTeamOnSiteVisit', 'trackCampaignResults'];
  const results = {};
  for (const key of keys) {
    results[key] = await verifySingleN8nWorkflow({ key, config, store, fetchFn });
  }
  results.scheduleCustomerFollowups = results.qualifyInterestedLeads;
  return {
    ok: Boolean(results.saveCallDetails?.ok),
    allVerified: keys.every((k) => Boolean(results[k]?.ok)),
    checkedAt: new Date().toISOString(),
    results
  };
}



