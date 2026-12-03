import { createHash, randomUUID } from 'node:crypto';
import {
  arePronunciationsEqual,
  countPronunciationTerms,
  formatSarvamTtsPronunciationsPayload,
  mergePronunciations,
  normalizePronunciationsMap,
  resolveAgentPronunciations
} from '../utils/pronunciations.js';
import {
  DEFAULT_SARVAM_MCP_URL,
  buildPublicSarvamMcpAuthState,
  markSarvamMcpTokenExpired,
  refreshSarvamMcpAccessToken,
  resolveValidSarvamMcpToken
} from './sarvamMcpOAuth.js';
import { resolveSarvamVoiceMetadata } from './sarvam.js';

const DEFAULT_APP_ID = 'm2wRealtyag-7f5317ef-b9aa';

function parseMcpResponseBody(rawText, contentType = '') {
  const text = String(rawText || '').trim();
  if (!text) return null;
  if (contentType.includes('text/event-stream') || text.startsWith('event:') || text.includes('\ndata:')) {
    const dataLines = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter((line) => line && line !== '[DONE]');
    const parsedEvents = [];
    for (const dl of dataLines) {
      try {
        parsedEvents.push(JSON.parse(dl));
      } catch {
        // Ignore non-JSON SSE keepalive/comment payloads
      }
    }
    return parsedEvents[parsedEvents.length - 1] || null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

async function sendMcpJsonRpc({ mcpUrl, accessToken = '', sessionId = '', method, params = {}, isNotification = false }) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream'
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  if (sessionId) {
    headers['mcp-session-id'] = sessionId;
  }

  const body = isNotification
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id: `m2w-${randomUUID().slice(0, 8)}`, method, params };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const resp = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const raw = await resp.text();
    const contentType = resp.headers.get('content-type') || '';
    const wwwAuth = resp.headers.get('www-authenticate') || '';
    const nextSessionId = resp.headers.get('mcp-session-id') || sessionId || '';
    const data = parseMcpResponseBody(raw, contentType);
    return {
      ok: resp.ok,
      status: resp.status,
      sessionId: nextSessionId,
      wwwAuth,
      data,
      raw
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeSarvamMcp({ config, store = null, accessToken = '', allowRefreshRetry = true } = {}) {
  const mcpUrl = config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL;
  const resolved = await resolveValidSarvamMcpToken({
    config,
    store,
    overrideAccessToken: accessToken
  });
  const token = resolved.accessToken || '';

  if (!token) {
    try {
      const unauthProbe = await sendMcpJsonRpc({
        mcpUrl,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'm2w-ai-calling-starter', version: '1.0.0' }
        }
      });
      return {
        ok: false,
        mcpUrl,
        reachable: unauthProbe.status === 401 || unauthProbe.ok,
        httpStatus: unauthProbe.status,
        authStatus: resolved.expired ? 'sarvam_sso_expired_or_invalid' : 'requires_sarvam_sso',
        expired: Boolean(resolved.expired),
        requiresSarvamSso: true,
        oauthSupported: true,
        oauthChallenge: Boolean(unauthProbe.wwwAuth),
        wwwAuth: unauthProbe.wwwAuth || '',
        message: resolved.error ||
          'Sarvam Voice Agents MCP (https://mcp.sarvam.ai/voice-agents) requires a Sarvam SSO OAuth Bearer token. Click Connect Sarvam Account to authorize safely.'
      };
    } catch (err) {
      return {
        ok: false,
        mcpUrl,
        reachable: false,
        authStatus: resolved.expired ? 'sarvam_sso_expired_or_invalid' : 'network_error',
        expired: Boolean(resolved.expired),
        requiresSarvamSso: true,
        oauthSupported: true,
        message: err?.message || 'Unable to reach Sarvam Voice Agents MCP.'
      };
    }
  }

  try {
    const init = await sendMcpJsonRpc({
      mcpUrl,
      accessToken: token,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'm2w-ai-calling-starter', version: '1.0.0' }
      }
    });

    if (init.status === 401 || init.status === 403) {
      if (allowRefreshRetry && !accessToken && store && resolved.authMethod === 'sarvam_oauth_pkce') {
        const refreshed = await refreshSarvamMcpAccessToken({ config, store });
        if (refreshed.ok && refreshed.accessToken) {
          return probeSarvamMcp({ config, store, accessToken: '', allowRefreshRetry: false });
        }
      }
      if (!accessToken && store && resolved.authMethod === 'sarvam_oauth_pkce') {
        await markSarvamMcpTokenExpired({
          store,
          error: 'Sarvam OAuth session expired or was revoked (HTTP 401/403). Click Connect Sarvam Account to reconnect.'
        });
      }
      return {
        ok: false,
        mcpUrl,
        reachable: true,
        httpStatus: init.status,
        authStatus: 'sarvam_sso_expired_or_invalid',
        expired: true,
        requiresSarvamSso: true,
        oauthSupported: true,
        message: 'Your Sarvam SSO session expired or was rejected (401/403). Click Connect Sarvam Account to sign in again.'
      };
    }

    if (!init.ok || init.data?.error) {
      return {
        ok: false,
        mcpUrl,
        reachable: true,
        httpStatus: init.status,
        authStatus: 'mcp_error',
        requiresSarvamSso: false,
        oauthSupported: true,
        message: init.data?.error?.message || `Sarvam MCP returned HTTP ${init.status}.`
      };
    }

    await sendMcpJsonRpc({
      mcpUrl,
      accessToken: token,
      sessionId: init.sessionId,
      method: 'notifications/initialized',
      params: {},
      isNotification: true
    }).catch(() => { });

    const toolsResp = await sendMcpJsonRpc({
      mcpUrl,
      accessToken: token,
      sessionId: init.sessionId,
      method: 'tools/list',
      params: {}
    });

    const tools = toolsResp.data?.result?.tools || [];
    return {
      ok: true,
      mcpUrl,
      reachable: true,
      httpStatus: toolsResp.status,
      sessionId: init.sessionId,
      authStatus: 'connected',
      authMethod: resolved.authMethod,
      expiresAt: resolved.expiresAt || '',
      requiresSarvamSso: false,
      oauthSupported: true,
      tools,
      toolNames: tools.map((t) => t.name)
    };
  } catch (err) {
    return {
      ok: false,
      mcpUrl,
      reachable: false,
      authStatus: 'mcp_request_failed',
      requiresSarvamSso: !token,
      oauthSupported: true,
      message: err?.message || 'Sarvam MCP connection failed.'
    };
  }
}

export async function callSarvamMcpTool({
  config,
  store = null,
  accessToken = '',
  sessionId = '',
  toolName,
  args = {},
  allowRefreshRetry = true
}) {
  const mcpUrl = config?.sarvamMcpUrl || DEFAULT_SARVAM_MCP_URL;
  const resolved = await resolveValidSarvamMcpToken({
    config,
    store,
    overrideAccessToken: accessToken
  });
  const token = resolved.accessToken || '';
  if (!token) {
    return {
      ok: false,
      authStatus: resolved.expired ? 'sarvam_sso_expired_or_invalid' : 'requires_sarvam_sso',
      expired: Boolean(resolved.expired),
      requiresSarvamSso: true,
      error: resolved.error || 'Sarvam Administrator account connection is required for MCP authoring.'
    };
  }

  let activeSession = sessionId;
  if (!activeSession) {
    const probe = await probeSarvamMcp({ config, store, accessToken });
    if (!probe.ok) return probe;
    activeSession = probe.sessionId || '';
  }

  const resp = await sendMcpJsonRpc({
    mcpUrl,
    accessToken: token,
    sessionId: activeSession,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: args
    }
  });

  if (resp.status === 401 || resp.status === 403) {
    if (allowRefreshRetry && !accessToken && store && resolved.authMethod === 'sarvam_oauth_pkce') {
      const refreshed = await refreshSarvamMcpAccessToken({ config, store });
      if (refreshed.ok && refreshed.accessToken) {
        return callSarvamMcpTool({
          config,
          store,
          accessToken: '',
          sessionId: '',
          toolName,
          args,
          allowRefreshRetry: false
        });
      }
    }
    if (!accessToken && store && resolved.authMethod === 'sarvam_oauth_pkce') {
      await markSarvamMcpTokenExpired({
        store,
        error: 'Sarvam OAuth session expired (401/403). Click Connect Sarvam Account to reconnect.'
      });
    }
    return {
      ok: false,
      httpStatus: resp.status,
      authStatus: 'sarvam_sso_expired_or_invalid',
      expired: true,
      requiresSarvamSso: true,
      error: 'Your Sarvam session expired (401/403). Click Connect Sarvam Account to reconnect.'
    };
  }

  const textBlocks = resp.data?.result?.content?.map((c) => c.text).filter(Boolean).join('\n') || '';
  let parsedContent = null;
  try {
    parsedContent = textBlocks ? JSON.parse(textBlocks) : resp.data?.result?.structuredContent || null;
  } catch {
    parsedContent = { text: textBlocks };
  }

  // MCP can return HTTP 200 with a structured { ok: false } tool result.
  // Treat that as a failed operation; otherwise missing resources look verified.
  if (!resp.ok || resp.data?.error || resp.data?.result?.isError || parsedContent?.ok === false) {
    const innerError = parsedContent?.error;
    const errText = resp.data?.error?.message
      || (typeof innerError === 'string' ? innerError : innerError?.detail || innerError?.message || innerError?.code)
      || resp.data?.result?.content?.map((c) => c.text).join('\n')
      || `Sarvam MCP tool ${toolName} failed (HTTP ${resp.status}).`;
    return {
      ok: false,
      httpStatus: resp.status,
      authStatus: 'mcp_tool_error',
      requiresSarvamSso: false,
      error: String(errText),
      result: parsedContent || resp.data?.result || null
    };
  }

  return {
    ok: true,
    httpStatus: resp.status,
    sessionId: activeSession,
    authStatus: 'connected',
    result: parsedContent || resp.data?.result || null,
    rawText: textBlocks
  };
}

function unwrapAgentObject(rawResult) {
  if (!rawResult || typeof rawResult !== 'object') return null;
  const candidate = rawResult.agent || rawResult.app || rawResult.data?.agent || rawResult.data || rawResult;
  if (!candidate || typeof candidate !== 'object') return null;
  return candidate;
}

export function buildSarvamCallTransferPayload(humanTransferConfig = null) {
  if (!humanTransferConfig || !humanTransferConfig.enabled) return null;
  const phone = String(humanTransferConfig.executivePhone || '').trim();
  if (!phone) return null;
  return {
    type: humanTransferConfig.transferMode === 'warm' ? 'warm' : 'blind',
    destination: {
      type: 'phone',
      phone_number: {
        type: 'static',
        value: phone
      }
    }
  };
}

export function extractCallTransferFromSarvamAgent(rawAgent = null) {
  if (!rawAgent || typeof rawAgent !== 'object') {
    return {
      configured: false,
      type: '',
      destinationType: '',
      destinationPhone: '',
      rawConfig: null
    };
  }
  const ch = rawAgent.call_handling || rawAgent.config?.interaction_config || rawAgent.interaction_config || {};
  const cfg = ch.call_transfer_config || rawAgent.call_transfer_config || null;
  if (!cfg || typeof cfg !== 'object') {
    return {
      configured: false,
      type: '',
      destinationType: '',
      destinationPhone: '',
      rawConfig: null
    };
  }
  const dest = cfg.destination || {};
  const phoneVal = dest.phone_number?.value || dest.sip_uri?.value || dest.value?.value || '';
  return {
    configured: Boolean(phoneVal || dest.type),
    type: String(cfg.type || 'blind'),
    destinationType: String(dest.type || 'phone'),
    destinationPhone: String(phoneVal || '').trim(),
    rawConfig: cfg
  };
}

export function extractExistingAgentSummary(rawAgent = null, expectedAppId = DEFAULT_APP_ID) {
  if (!rawAgent || typeof rawAgent !== 'object') {
    return {
      hasDetailedFields: false,
      appId: expectedAppId,
      name: '',
      language: '',
      supportedLanguages: [],
      voice: '',
      voicePace: null,
      inboundGreeting: '',
      outboundGreeting: '',
      systemPrompt: '',
      promptSha: '',
      initialStateName: 'start',
      outboundSystemPrompt: '',
      knowledgeBases: [],
      variables: [],
      tools: [],
      versions: [],
      committedVersions: [],
      draftVersionNumber: null,
      liveVersionNumber: null,
      actionsAvailable: [],
      callTransfer: extractCallTransferFromSarvamAgent(null),
      globalToolNames: [],
      stateToolNames: [],
      nativeCallTransferToolEnabled: null,
      nativeCallTransferRegistryEnabled: null,
      hasNativeCallTransferTool: false,
      promptHasCallTransfer: false,
      pronunciations: {},
      hasTtsSection: false,
      unrelatedSettingsKeys: []
    };
  }

  const configLayer = rawAgent.agent_config || rawAgent.config || rawAgent.draft || {};
  const ttsLayer = rawAgent.voice || rawAgent.tts_config || configLayer.tts_config || configLayer.text_to_speech_config || {};
  const ttsSection = rawAgent.tts && typeof rawAgent.tts === 'object' ? rawAgent.tts : null;
  const rawPronunciations =
    ttsSection?.pronunciations ||
    configLayer.tts?.pronunciations ||
    rawAgent.pronunciations ||
    configLayer.text_to_speech_config?.pronunciations ||
    null;
  const pronunciations = rawPronunciations ? normalizePronunciationsMap(rawPronunciations) : {};
  const promptTextLayer = rawAgent.prompt_text || {};
  const initialStateName = String(
    promptTextLayer.initial_state_name ||
    rawAgent.prompt?.initial_state_name ||
    configLayer.llm_config?.agent_config?.initial_state_name ||
    'start'
  ).trim();
  const statePromptEntry = promptTextLayer.states?.[initialStateName] || promptTextLayer.states?.start || null;
  const statePromptSha = statePromptEntry?.prompt_sha ||
    rawAgent.prompt?.state_prompt_sha?.[initialStateName] ||
    rawAgent.prompt?.state_prompt_sha?.start ||
    promptTextLayer.global_prompt_sha ||
    '';

  const rawIntroAudio = String(
    rawAgent.intro?.audio ||
    configLayer.intro_message_config?.audio ||
    rawAgent.inbound_greeting ||
    rawAgent.welcome_message ||
    configLayer.inbound_greeting ||
    configLayer.welcome_message ||
    rawAgent.greeting ||
    ''
  ).trim();
  const rawIntroHindi = String(
    rawAgent.intro?.multilingual_audio_female?.language_text_mapping?.Hindi ||
    configLayer.intro_message_config?.multilingual_audio_female?.language_text_mapping?.Hindi ||
    rawAgent.intro?.multilingual_audio?.language_text_mapping?.Hindi ||
    configLayer.intro_message_config?.multilingual_audio?.language_text_mapping?.Hindi ||
    ''
  ).trim();
  const rawVarsMap = (rawAgent.variables && !Array.isArray(rawAgent.variables) && typeof rawAgent.variables === 'object')
    ? rawAgent.variables
    : (configLayer.llm_config?.agent_config?.agent_variables || {});
  const initialGreetingVarEntry = rawVarsMap?.initial_greeting ||
    (Array.isArray(rawAgent.variables) ? rawAgent.variables.find((v) => v?.name === 'initial_greeting') : null);
  const initialGreetingVariableValue = String(initialGreetingVarEntry?.value || '').trim();
  const introUsesInitialGreetingVar = /^\{\{\s*initial_greeting\s*\}\}$/i.test(rawIntroAudio);
  const inboundGreeting = introUsesInitialGreetingVar && initialGreetingVariableValue
    ? initialGreetingVariableValue
    : rawIntroAudio;
  const inboundGreetingHindi = /^\{\{\s*initial_greeting\s*\}\}$/i.test(rawIntroHindi) && initialGreetingVariableValue
    ? initialGreetingVariableValue
    : rawIntroHindi;
  const outboundGreeting = String(
    rawAgent.outbound_greeting ||
    configLayer.outbound_greeting ||
    ''
  ).trim();
  const rawPromptString = typeof rawAgent.prompt === 'string' ? rawAgent.prompt : '';
  const configPromptString = typeof configLayer.prompt === 'string' ? configLayer.prompt : '';
  const systemPrompt = String(
    statePromptEntry?.instructions ||
    statePromptEntry?.prompt ||
    rawAgent.system_prompt ||
    rawPromptString ||
    rawAgent.instructions ||
    configLayer.system_prompt ||
    configPromptString ||
    configLayer.instructions ||
    ''
  ).trim();
  const outboundSystemPrompt = String(
    rawAgent.outbound_system_prompt ||
    configLayer.outbound_system_prompt ||
    ''
  ).trim();

  const kbRaw =
    rawAgent.knowledge_bases ||
    rawAgent.knowledge_base_ids ||
    configLayer.knowledge_bases ||
    configLayer.knowledge_base_ids ||
    configLayer.knowledge_base_config?.knowledge_bases ||
    [];
  const varsObj = rawAgent.variables && !Array.isArray(rawAgent.variables)
    ? Object.values(rawAgent.variables)
    : (rawAgent.user_variables || rawAgent.user_variables_schema || rawAgent.input_variables || rawAgent.output_variables || rawAgent.variables || configLayer.user_variables || []);
  const toolsFromRunner =
    configLayer.tool_runner_parameters?.parameters &&
      typeof configLayer.tool_runner_parameters.parameters === 'object'
      ? Object.entries(configLayer.tool_runner_parameters.parameters).map(([name, val]) => ({
        name,
        ...(val && typeof val === 'object' ? val : {})
      }))
      : [];
  const toolsRaw =
    (Array.isArray(rawAgent.tools) && rawAgent.tools.length > 0 ? rawAgent.tools : null) ||
    (Array.isArray(rawAgent.http_tools) && rawAgent.http_tools.length > 0 ? rawAgent.http_tools : null) ||
    (Array.isArray(configLayer.tools) && configLayer.tools.length > 0 ? configLayer.tools : null) ||
    toolsFromRunner;
  const voicemailConfig = rawAgent.call_handling
    ? {
      enabled: Boolean(rawAgent.call_handling.enable_voicemail_detection),
      message: String(rawAgent.call_handling.voicemail_message || '')
    }
    : (configLayer.tool_runner_parameters?.parameters?.handle_voicemail_tool
      ? {
        enabled: Boolean(configLayer.interaction_config?.enable_voicemail_detection ?? true),
        message: String(configLayer.tool_runner_parameters.parameters.handle_voicemail_tool.voicemail_message || '')
      }
      : null);
  const outboundSectionMatch = systemPrompt.match(/(?:^|\n)#{1,4}\s*[^\n]*OUTBOUND[^\n]*GREETING[^\n]*\n+[\s\S]{0,600}?"([^"]{15,500})"/i);
  const outboundGreetingFromPrompt = outboundSectionMatch ? String(outboundSectionMatch[1] || '').trim() : '';
  const versions = Array.isArray(rawAgent.versions) ? rawAgent.versions : [];
  const draftEntry = versions.find((v) => String(v?.status || '').toLowerCase() === 'draft');
  const committedEntries = versions
    .filter((v) => ['committed', 'published', 'live'].includes(String(v?.status || '').toLowerCase()))
    .sort((a, b) => Number(b?.app_version ?? b?.version ?? 0) - Number(a?.app_version ?? a?.version ?? 0));
  const committedVersions = committedEntries
    .map((v) => ({
      appVersion: Number(v?.app_version ?? v?.version),
      status: String(v?.status || 'committed').toLowerCase(),
      description: String(v?.app_version_description || v?.description || ''),
      createdAt: v?.created_at || '',
      updatedAt: v?.updated_at || '',
      createdBy: v?.created_by || '',
      updatedBy: v?.updated_by || ''
    }))
    .filter((v) => Number.isInteger(v.appVersion) && v.appVersion >= 1);
  const liveVersionNumber = committedVersions[0]?.appVersion ?? null;
  const draftVersionNumber = draftEntry
    ? Number(draftEntry.app_version ?? draftEntry.version)
    : null;
  const callTransfer = extractCallTransferFromSarvamAgent(rawAgent);
  const globalToolNames = Array.isArray(configLayer.llm_config?.agent_config?.global_tool_names)
    ? configLayer.llm_config.agent_config.global_tool_names
    : [];
  const stateToolNames = Array.isArray(configLayer.llm_config?.agent_config?.states?.[initialStateName]?.tool_names)
    ? configLayer.llm_config.agent_config.states[initialStateName].tool_names
    : [];
  // Core tools' registry `enabled` flags can be false even on a version with a
  // verified real transfer. The executable config's tool lists are authoritative;
  // a destination alone never proves that the native action is linked.
  const nativeCallTransferTool = toolsRaw.find((tool) =>
    tool?.id === 'core:call_transfer' ||
    (tool?.name === 'call_transfer' &&
      (tool?.tool_kind === 'core' || tool?.connector_type === 'core'))
  );
  const nativeCallTransferRegistryEnabled = typeof nativeCallTransferTool?.enabled === 'boolean'
    ? nativeCallTransferTool.enabled
    : null;
  const hasNativeCallTransferTool = globalToolNames.includes('call_transfer') || stateToolNames.includes('call_transfer');
  const nativeCallTransferToolEnabled =
    Array.isArray(configLayer.llm_config?.agent_config?.global_tool_names) ||
    Array.isArray(configLayer.llm_config?.agent_config?.states?.[initialStateName]?.tool_names)
      ? hasNativeCallTransferTool
      : null;
  // Sarvam's @ picker serializes a tool reference as `call tool:<name>`.
  const promptHasCallTransfer = /\bcall tool:call_transfer(?=\s|$)/.test(systemPrompt);
  const rawSupportedLangs =
    rawAgent.languages?.supported_languages ||
    configLayer.language_config?.supported_languages ||
    [];
  const rawPace = Number(ttsLayer?.speech_settings?.pace ?? rawAgent.voice_pace ?? configLayer.text_to_speech_config?.speech_settings?.pace ?? 0);
  const ttsSilenceDuration = Number(
    ttsLayer?.silence_duration ?? configLayer.text_to_speech_config?.silence_duration ?? 0
  );
  const rawAllowInterrupt =
    rawAgent.call_handling?.allow_interrupt_during_playback ??
    configLayer.interaction_config?.allow_interrupt_during_playback;
  const interruptionEnabled = typeof rawAllowInterrupt === 'boolean' ? rawAllowInterrupt : null;
  const vadConfig =
    rawAgent.call_handling?.vad_config ??
    configLayer.interaction_config?.vad_config ??
    null;
  const silenceNudges =
    rawAgent.call_handling?.silence_nudges ??
    rawAgent.silence_nudges ??
    configLayer.interaction_config?.nudge_config ??
    null;

  const ignoredKeys = new Set([
    'ok', 'app_id', 'id', 'name', 'agent_name', 'inbound_greeting', 'outbound_greeting',
    'welcome_message', 'system_prompt', 'outbound_system_prompt', 'prompt', 'instructions'
  ]);
  const unrelatedSettingsKeys = Object.keys(rawAgent).filter((k) => !ignoredKeys.has(k));
  const hasDetailedFields = Boolean(
    rawAgent.app_id ||
    rawAgent.id ||
    rawAgent.name ||
    rawAgent.agent_name ||
    rawAgent.call_handling ||
    systemPrompt ||
    inboundGreeting ||
    outboundGreeting ||
    kbRaw.length ||
    varsObj.length ||
    toolsRaw.length ||
    versions.length ||
    unrelatedSettingsKeys.length > 0
  );

  return {
    hasDetailedFields,
    appId: rawAgent.app_id || rawAgent.id || configLayer.app_id || expectedAppId,
    name: rawAgent.agent_name || rawAgent.name || rawAgent.app_name || configLayer.app_name || '',
    appVersion: Number.isInteger(Number(configLayer.app_version)) ? Number(configLayer.app_version) : null,
    versionStatus: String(configLayer.status || ''),
    language: rawAgent.languages?.initial_language_name || rawAgent.language || configLayer.language_config?.initial_language_name || configLayer.language || '',
    supportedLanguages: Array.isArray(rawSupportedLangs) ? rawSupportedLangs : [],
    voice: rawAgent.tts_speaker || ttsLayer.speaker || ttsLayer.internal_id || (typeof rawAgent.voice === 'string' ? rawAgent.voice : '') || '',
    voiceName: rawAgent.voice?.name || rawAgent.voice?.tgt_speaker || '',
    voicePace: Number.isFinite(rawPace) && rawPace > 0 ? rawPace : null,
    ttsSilenceDuration: Number.isFinite(ttsSilenceDuration) && ttsSilenceDuration > 0 ? ttsSilenceDuration : null,
    interruptionEnabled,
    vadConfig,
    silenceNudges,
    voicemailConfig,
    inboundGreeting,
    inboundGreetingHindi,
    introUsesInitialGreetingVar,
    initialGreetingVariableValue,
    outboundGreeting,
    outboundGreetingFromPrompt,
    systemPrompt,
    promptSha: String(statePromptSha || ''),
    initialStateName,
    outboundSystemPrompt,
    knowledgeBases: Array.isArray(kbRaw) ? kbRaw : [],
    variables: Array.isArray(varsObj) ? varsObj : [],
    tools: Array.isArray(toolsRaw) ? toolsRaw : [],
    versions,
    committedVersions,
    draftVersionNumber: Number.isInteger(draftVersionNumber) ? draftVersionNumber : null,
    liveVersionNumber: Number.isInteger(liveVersionNumber) ? liveVersionNumber : null,
    actionsAvailable: Array.isArray(rawAgent.actions_available) ? rawAgent.actions_available : [],
    callTransfer,
    globalToolNames,
    stateToolNames,
    nativeCallTransferToolEnabled,
    nativeCallTransferRegistryEnabled,
    hasNativeCallTransferTool,
    promptHasCallTransfer,
    pronunciations,
    hasTtsSection: Boolean(ttsSection || rawPronunciations),
    unrelatedSettingsKeys
  };
}

/**
 * Inspects authenticated Sarvam MCP workspace, tool schemas, and the existing agent draft
 * (read-only; NEVER creates a new agent).
 */
export async function verifySarvamMcpWorkspaceAndAgent({ config, store = null, accessToken = '', appId = '', deployedAppVersion = null, probeResult = null } = {}) {
  const targetAppId = appId || config?.samvaadExpectedAppId || DEFAULT_APP_ID;
  const probe = probeResult?.ok ? probeResult : await probeSarvamMcp({ config, store, accessToken });
  if (!probe.ok) {
    return {
      ok: false,
      agentFound: false,
      appId: targetAppId,
      toolNames: [],
      authStatus: probe.authStatus,
      requiresSarvamSso: Boolean(probe.requiresSarvamSso),
      expired: Boolean(probe.expired),
      error: probe.message
    };
  }

  const tools = probe.tools || [];
  const toolNames = probe.toolNames || [];
  const agentsTool = tools.find((t) => t.name === 'agents');
  const getAgentTool = tools.find((t) => t.name === 'get_agent' || t.name === 'inspect_agent');
  const usesOperationApi = Boolean(agentsTool?.inputSchema?.properties?.operation);

  let existingAgent = null;
  let agentFound = null;
  let readMethod = 'none';
  let workspaceAgentsList = [];
  let readError = '';
  let liveAgentSnapshot = null;

  if (getAgentTool) {
    readMethod = getAgentTool.name;
    const res = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: probe.sessionId,
      toolName: getAgentTool.name,
      args: { app_id: targetAppId }
    });
    if (res.ok) {
      existingAgent = unwrapAgentObject(res.result);
      agentFound = true;
    } else {
      agentFound = false;
      readError = res.error || '';
    }
  } else if (agentsTool && usesOperationApi) {
    readMethod = 'agents:operation:get';
    // Request safe include set ('tools' array comes via 'config' or fetchRemoteSarvamScriptSnapshot fallback).
    let includeFields = ['config', 'call_handling', 'intro', 'languages', 'voice', 'versions', 'prompt_text', 'variables', 'tts'];
    let getRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: probe.sessionId,
      toolName: 'agents',
      args: {
        operation: 'get',
        id: targetAppId,
        params: { include: includeFields }
      }
    });
    if (!getRes.ok && /\b(tools|config|tts)\b|forbidden|not enabled/i.test(String(getRes.error || ''))) {
      includeFields = ['call_handling', 'intro', 'languages', 'voice', 'versions', 'prompt_text', 'variables'];
      getRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'agents',
        args: {
          operation: 'get',
          id: targetAppId,
          params: { include: includeFields }
        }
      });
    }
    if (getRes.ok) {
      existingAgent = unwrapAgentObject(getRes.result);
      const returnedId = existingAgent?.app_id || existingAgent?.id || '';
      if (returnedId && returnedId !== targetAppId) {
        agentFound = false;
        readError = `Authenticated workspace returned agent ${returnedId} instead of ${targetAppId}.`;
      } else if (returnedId !== targetAppId) {
        agentFound = false;
        readError = `Sarvam did not return the target agent ID ${targetAppId}; workspace membership could not be verified.`;
      } else {
        agentFound = true;
      }
    } else {
      readError = getRes.error || '';
      const listRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'agents',
        args: { operation: 'list', params: {} }
      });
      if (listRes.ok) {
        const listArr = Array.isArray(listRes.result)
          ? listRes.result
          : (listRes.result?.agents || listRes.result?.apps || listRes.result?.items || []);
        workspaceAgentsList = Array.isArray(listArr)
          ? listArr.map((a) => ({ appId: a?.app_id || a?.id || '', name: a?.name || a?.agent_name || '' }))
          : [];
        const matched = listArr.find((a) => (a?.app_id || a?.id) === targetAppId);
        if (matched) {
          existingAgent = matched;
          agentFound = true;
        } else {
          agentFound = false;
          readError =
            listArr.length === 0
              ? `Authenticated Sarvam workspace contains 0 agents — existing agent ${targetAppId} was not found.`
              : `Agent ${targetAppId} was not found in the authenticated Sarvam workspace.`;
        }
      } else if (/not\s*found|does\s*not\s*exist|404/i.test(readError || listRes?.error || '')) {
        agentFound = false;
      }
    }
    if (
      agentFound &&
      !config?.isTest &&
      !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\b/i.test(String(probe?.mcpUrl || config?.sarvamMcpUrl || '')) &&
      !Array.isArray(existingAgent?.tools)
    ) {
      const toolsRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'agents',
        args: {
          operation: 'get',
          id: targetAppId,
          params: { include: ['tools'] }
        }
      }).catch(() => null);
      if (toolsRes?.ok) {
        const unwrappedTools = unwrapAgentObject(toolsRes.result);
        if (Array.isArray(unwrappedTools?.tools)) {
          existingAgent = { ...existingAgent, tools: unwrappedTools.tools };
        }
      }
    }
  } else if (agentsTool) {
    readMethod = 'agents:get';
    const actionProp = agentsTool.inputSchema?.properties?.action;
    const allowedActions = Array.isArray(actionProp?.enum) ? actionProp.enum : null;
    const getAction = allowedActions
      ? (allowedActions.find((a) => ['get', 'fetch', 'inspect', 'read', 'view'].includes(String(a))) || 'get')
      : 'get';

    const getRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: probe.sessionId,
      toolName: 'agents',
      args: { action: getAction, app_id: targetAppId }
    });
    if (getRes.ok) {
      existingAgent = unwrapAgentObject(getRes.result);
      const returnedId = existingAgent?.app_id || existingAgent?.id || '';
      if (returnedId && returnedId !== targetAppId) {
        agentFound = false;
        readError = `Authenticated workspace returned agent ${returnedId} instead of ${targetAppId}.`;
      } else if (returnedId !== targetAppId) {
        agentFound = false;
        readError = `Sarvam did not return the target agent ID ${targetAppId}; workspace membership could not be verified.`;
      } else {
        agentFound = true;
      }
    } else {
      readError = getRes.error || '';
      const listAction = allowedActions?.includes('list') ? 'list' : 'list';
      const listRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'agents',
        args: { action: listAction }
      });
      if (listRes.ok) {
        const listArr = Array.isArray(listRes.result)
          ? listRes.result
          : (listRes.result?.agents || listRes.result?.apps || listRes.result?.items || []);
        workspaceAgentsList = Array.isArray(listArr)
          ? listArr.map((a) => ({ appId: a?.app_id || a?.id || '', name: a?.name || a?.agent_name || '' }))
          : [];
        const matched = listArr.find((a) => (a?.app_id || a?.id) === targetAppId);
        if (matched) {
          existingAgent = matched;
          agentFound = true;
        } else {
          agentFound = false;
          readError =
            listArr.length === 0
              ? `Authenticated Sarvam workspace contains 0 agents — existing agent ${targetAppId} was not found.`
              : `Agent ${targetAppId} was not found in the authenticated Sarvam workspace.`;
        }
      } else if (/not\s*found|does\s*not\s*exist|404/i.test(readError || listRes?.error || '')) {
        agentFound = false;
      }
    }
  }

  const summary = extractExistingAgentSummary(existingAgent, targetAppId);
  const targetLiveVersion = Number.isInteger(Number(deployedAppVersion)) && Number(deployedAppVersion) >= 1
    ? Number(deployedAppVersion)
    : summary.liveVersionNumber;
  let liveSnapshotFetchError = '';
  if (usesOperationApi && agentFound && targetLiveVersion) {
    try {
      let liveRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'agents',
        args: {
          operation: 'get',
          id: targetAppId,
          params: {
            app_version: targetLiveVersion,
            include: ['config', 'variables', 'call_handling', 'prompt_text']
          }
        }
      });
      // Mirror the draft-read fallback: if 'config' is forbidden or the first MCP read transiently fails,
      // retry once with the lighter include list so outbound runtime verification does not false-fail.
      if (!liveRes?.ok) {
        liveSnapshotFetchError = String(liveRes?.error || 'Committed version read failed.');
        const fallbackRes = await callSarvamMcpTool({
          config,
          store,
          accessToken,
          sessionId: probe.sessionId,
          toolName: 'agents',
          args: {
            operation: 'get',
            id: targetAppId,
            params: {
              app_version: targetLiveVersion,
              include: ['variables', 'call_handling', 'prompt_text']
            }
          }
        }).catch((err) => ({ ok: false, error: err?.message || 'Fallback read failed.' }));
        if (fallbackRes?.ok) {
          liveRes = fallbackRes;
          liveSnapshotFetchError = '';
        }
      }
      if (liveRes?.ok) {
        let liveObj = unwrapAgentObject(liveRes.result);
        if (
          !config?.isTest &&
          !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\b/i.test(String(probe?.mcpUrl || config?.sarvamMcpUrl || '')) &&
          !Array.isArray(liveObj?.tools)
        ) {
          const liveToolsRes = await callSarvamMcpTool({
            config,
            store,
            accessToken,
            sessionId: probe.sessionId,
            toolName: 'agents',
            args: {
              operation: 'get',
              id: targetAppId,
              params: {
                app_version: targetLiveVersion,
                include: ['tools']
              }
            }
          }).catch(() => null);
          if (liveToolsRes?.ok) {
            const unwrappedLiveTools = unwrapAgentObject(liveToolsRes.result);
            if (Array.isArray(unwrappedLiveTools?.tools)) {
              liveObj = { ...liveObj, tools: unwrappedLiveTools.tools };
            }
          }
        }
        liveAgentSnapshot = extractExistingAgentSummary(liveObj, targetAppId);
      }
    } catch (err) {
      liveSnapshotFetchError = String(err?.message || 'Committed version inspection threw an error.');
    }
  }

  const crmScriptVariableNames = [
    'crm_script_available',
    'crm_script_context',
    'crm_script_inbound_greeting',
    'crm_script_outbound_greeting',
    'crm_script_version_id',
    'crm_script_version_number',
    'crm_script_revision',
    'crm_script_content_checksum',
    'crm_script_sync_status'
  ];
  const liveVariableNames = new Set((liveAgentSnapshot?.variables || [])
    .map((variable) => String(variable?.name || variable?.key || variable?.variable_name || '').trim())
    .filter(Boolean));
  const livePromptText = String(liveAgentSnapshot?.systemPrompt || '');
  const liveCrmTool = (liveAgentSnapshot?.tools || []).find((tool) =>
    String(tool?.name || tool?.tool_name || '').trim() === 'm2w_crm_on_start_memory'
  ) || null;
  const liveCrmToolJson = liveCrmTool ? JSON.stringify(liveCrmTool).toLowerCase() : '';
  const expectedCrmLookupUrl = `${String(config?.publicWebhookBaseUrl || '').replace(/\/+$/, '')}/api/crm/on-start`;
  const liveCrmScriptRuntime = {
    verified: false,
    liveSnapshotFetchOk: Boolean(liveAgentSnapshot),
    ...(liveSnapshotFetchError ? { liveSnapshotFetchError } : {}),
    appId: targetAppId,
    appVersion: targetLiveVersion ?? null,
    onStartToolPresent: Boolean(liveCrmTool),
    onStartLifecycleConfigured: /on_start|on-start/.test(liveCrmToolJson),
    endpointMatches: Boolean(expectedCrmLookupUrl !== '/api/crm/on-start' && liveCrmToolJson.includes(expectedCrmLookupUrl.toLowerCase())),
    tokenHeaderConfigured: liveCrmToolJson.includes('x-crm-lookup-token'),
    outboundContactPassedToLookup: /user_phone_number|caller_phone|user identifier|user_identifier/.test(liveCrmToolJson),
    promptReferencesRuntimeVariables: crmScriptVariableNames.every((name) => livePromptText.includes(name)),
    runtimeVariablesPresent: crmScriptVariableNames.every((name) => liveVariableNames.has(name)),
    responseVariablesMapped: Boolean(liveCrmTool && crmScriptVariableNames.every((name) => liveCrmToolJson.includes(name)))
  };
  liveCrmScriptRuntime.verified = Boolean(
    liveAgentSnapshot &&
    liveCrmScriptRuntime.onStartToolPresent &&
    liveCrmScriptRuntime.onStartLifecycleConfigured &&
    liveCrmScriptRuntime.endpointMatches &&
    liveCrmScriptRuntime.tokenHeaderConfigured &&
    liveCrmScriptRuntime.promptReferencesRuntimeVariables &&
    liveCrmScriptRuntime.runtimeVariablesPresent &&
    liveCrmScriptRuntime.responseVariablesMapped
  );

  const configureTool = tools.find((t) => t.name === 'configure_agent') || null;
  const ok = agentFound === true;

  if (store && !accessToken) {
    await store.updateSettings({
      sarvamMcpAuth: {
        lastVerifiedAt: new Date().toISOString(),
        lastError: ok ? '' : (readError || `Configured Sarvam agent ${targetAppId} was not verified in the connected workspace.`),
        verifiedWorkspace: {
          orgId: config?.sarvamOrgId || '',
          workspaceId: config?.sarvamWorkspaceId || '',
          appId: targetAppId,
          agentName: summary.name || 'Bambora Farms Sales Agent',
          agentFound: Boolean(agentFound),
          toolNames,
          liveVersionNumber: summary.liveVersionNumber,
          draftVersionNumber: summary.draftVersionNumber,
          committedVersions: summary.committedVersions || [],
          checkedAt: new Date().toISOString()
        }
      }
    }).catch(() => { });
  }

  return {
    ok,
    sessionId: probe.sessionId,
    mcpUrl: probe.mcpUrl,
    authStatus: ok ? 'connected' : 'workspace_mismatch',
    authMethod: probe.authMethod,
    expiresAt: probe.expiresAt || '',
    appId: targetAppId,
    agentName: summary.name || 'Bambora Farms Sales Agent',
    agentFound,
    workspaceMismatch: agentFound === false,
    workspaceAgentsList,
    tools,
    toolNames,
    configureTool,
    readMethod,
    readError,
    existingAgent,
    existingSummary: summary,
    liveState: {
      liveVersionNumber: targetLiveVersion ?? summary.liveVersionNumber ?? null,
      draftVersionNumber: summary.draftVersionNumber ?? null,
      committedVersions: summary.committedVersions || [],
      versions: summary.versions || [],
      actionsAvailable: summary.actionsAvailable || [],
      promptLen: summary.systemPrompt?.length || 0,
      draftCallTransfer: summary.callTransfer,
      draftGlobalToolNames: summary.globalToolNames || [],
      draftStateToolNames: summary.stateToolNames || [],
      draftNativeCallTransferToolEnabled: summary.nativeCallTransferToolEnabled,
      draftNativeCallTransferRegistryEnabled: summary.nativeCallTransferRegistryEnabled,
      draftHasNativeCallTransferTool: Boolean(summary.hasNativeCallTransferTool),
      draftPromptHasCallTransfer: summary.promptHasCallTransfer,
      liveCallTransfer: liveAgentSnapshot?.callTransfer || null,
      liveGlobalToolNames: liveAgentSnapshot?.globalToolNames || [],
      liveStateToolNames: liveAgentSnapshot?.stateToolNames || [],
      liveNativeCallTransferToolEnabled: liveAgentSnapshot?.nativeCallTransferToolEnabled ?? null,
      liveNativeCallTransferRegistryEnabled: liveAgentSnapshot?.nativeCallTransferRegistryEnabled ?? null,
      liveHasNativeCallTransferTool: liveAgentSnapshot ? Boolean(liveAgentSnapshot.hasNativeCallTransferTool) : null,
      livePromptHasCallTransfer: liveAgentSnapshot ? liveAgentSnapshot.promptHasCallTransfer : null,
      crmScriptRuntime: liveCrmScriptRuntime
    },
    error: ok ? '' : (readError || `Existing Sarvam agent ${targetAppId} could not be verified in your authenticated workspace.`)
  };
}

const TRANSFER_PROMPT_SECTION_RE =
  /##\s*(?:LIVE HUMAN CALL TRANSFER RULES|HUMAN CALLBACK HANDLING|HUMAN ESCALATION & CALLBACKS)[\s\S]*?(?=\n#{1,6}[ \t]|$)/i;

const SARVAM_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapSarvamLanguageName(rawLang = '') {
  const normalized = String(rawLang || '').trim().toLowerCase();
  if (!normalized || normalized.includes('sanskrit')) return '';
  if (normalized === 'en-in' || normalized === 'english') return 'English';
  if (normalized === 'hi-in' || normalized === 'hindi' || normalized === 'en-hi' || normalized === 'hinglish') {
    return 'Hindi';
  }
  return '';
}

export async function lookupWorkspaceVoiceMatch({
  config,
  store = null,
  accessToken = '',
  sessionId = '',
  desiredSpeaker = ''
} = {}) {
  const cleanDesired = String(desiredSpeaker || '').trim();
  if (!cleanDesired) return null;
  try {
    const voicesRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId,
      toolName: 'agents',
      args: {
        operation: 'list_voices',
        params: { search: cleanDesired, limit: 25 }
      }
    });
    if (!voicesRes.ok) return null;
    const list = Array.isArray(voicesRes.result)
      ? voicesRes.result
      : (voicesRes.result?.voices || voicesRes.result?.items || voicesRes.result?.data || []);
    if (!Array.isArray(list) || list.length === 0) return null;

    const needle = cleanDesired.toLowerCase();
    const matched = list.find((v) => {
      const id = String(v?.internal_id || v?.id || '').trim().toLowerCase();
      const names = [v?.name, v?.speaker, v?.speaker_name, v?.display_name, v?.voice_name]
        .filter(Boolean)
        .map((s) => String(s).trim().toLowerCase());
      return id === needle || names.some((n) => n === needle || n.startsWith(`${needle} `) || n.includes(needle));
    });
    if (!matched) return null;
    return {
      internalId: String(matched.internal_id || matched.id || '').trim(),
      displayName: String(matched.speaker || matched.name || matched.display_name || matched.voice_name || cleanDesired).trim()
    };
  } catch {
    return null;
  }
}

async function resolveWorkspaceVoiceInternalId({
  config,
  store,
  accessToken,
  sessionId,
  usesOperationApi,
  desiredSpeaker,
  preferredInternalId = '',
  ttsModel = 'bulbul:v4-flash',
  currentVoiceId
}) {
  const explicitUuid = String(preferredInternalId || '').trim();
  if (SARVAM_UUID_RE.test(explicitUuid)) {
    return explicitUuid === String(currentVoiceId || '').trim() ? '' : explicitUuid;
  }
  const cleanDesired = String(desiredSpeaker || '').trim();
  if (!cleanDesired || cleanDesired === String(currentVoiceId || '').trim()) {
    return '';
  }
  if (SARVAM_UUID_RE.test(cleanDesired)) {
    return cleanDesired;
  }
  const localMeta = resolveSarvamVoiceMetadata(ttsModel || 'bulbul:v4-flash', cleanDesired);
  if (localMeta?.internalId && SARVAM_UUID_RE.test(localMeta.internalId)) {
    return localMeta.internalId === String(currentVoiceId || '').trim() ? '' : localMeta.internalId;
  }
  if (!usesOperationApi) return '';

  const matched = await lookupWorkspaceVoiceMatch({
    config,
    store,
    accessToken,
    sessionId,
    desiredSpeaker: cleanDesired
  });
  const resolvedId = String(matched?.internalId || '').trim();
  if (!resolvedId || resolvedId === String(currentVoiceId || '').trim()) {
    return '';
  }
  return resolvedId;
}

function buildDesiredVadConfig(baseArgs = {}) {
  const silenceMs = Math.min(2500, Math.max(300, Number(baseArgs.silence_detection_ms) || 850));
  // Sarvam MCP agent editor enforces primary_vad='basic-vad', silence_duration_frames in [4,6,9,12],
  // and analysis_frame_size = silence_duration_frames + 2.
  const silenceFrames = silenceMs <= 500 ? 4 : silenceMs <= 700 ? 6 : silenceMs <= 1050 ? 9 : 12;
  return {
    config_version: '1.0',
    primary_vad: 'basic-vad',
    speech_frame_config: {
      silence_duration_frames: silenceFrames,
      analysis_frame_size: silenceFrames + 2
    }
  };
}

function buildModernConfigureArgs({ summary, authoringBundle, baseArgs, preservedSummary, resolvedVoiceInternalId = '' }) {
  const targetAgentId = summary.appId || baseArgs.app_id || DEFAULT_APP_ID;
  const configureArgs = {
    agent_id: targetAgentId,
    dry_run: Boolean(authoringBundle?.dryRun)
  };

  const configObj = {};
  if (
    !authoringBundle?.humanTransferSyncOnly &&
    baseArgs.inbound_greeting &&
    (summary.inboundGreeting !== baseArgs.inbound_greeting ||
      (summary.inboundGreetingHindi && summary.inboundGreetingHindi !== baseArgs.inbound_greeting))
  ) {
    configObj.intro_message_config = { audio: baseArgs.inbound_greeting };
  }

  // Non-destructive guard: script sync MUST NOT erase existing Sarvam call forwarding unless explicitly disabled
  const shouldWriteCallTransfer = Boolean(
    authoringBundle?.humanTransferSyncOnly
      ? authoringBundle?.callTransferPayload !== undefined
      : (authoringBundle?.callTransferPayload || authoringBundle?.explicitTransferDisable === true)
  );
  const interactionConfig = {};
  if (shouldWriteCallTransfer) {
    interactionConfig.call_transfer_config = authoringBundle.callTransferPayload ?? null;
  }
  if (!authoringBundle?.humanTransferSyncOnly) {
    if (typeof baseArgs.interruption_enabled === 'boolean' && summary.interruptionEnabled !== baseArgs.interruption_enabled) {
      interactionConfig.allow_interrupt_during_playback = baseArgs.interruption_enabled;
    }
    if (baseArgs.silence_detection_ms) {
      const desiredVad = buildDesiredVadConfig(baseArgs);
      const curVad = summary.vadConfig;
      const vadDiffers = !curVad ||
        curVad.primary_vad !== desiredVad.primary_vad ||
        curVad.speech_frame_config?.silence_duration_frames !== desiredVad.speech_frame_config.silence_duration_frames ||
        curVad.speech_frame_config?.analysis_frame_size !== desiredVad.speech_frame_config.analysis_frame_size;
      if (vadDiffers) {
        interactionConfig.vad_config = desiredVad;
      }
    }
  }
  if (Object.keys(interactionConfig).length > 0) {
    configObj.interaction_config = interactionConfig;
  }

  if (!authoringBundle?.humanTransferSyncOnly) {
    const targetLanguage = mapSarvamLanguageName(baseArgs.language);
    if (targetLanguage && summary.language !== targetLanguage) {
      const mergedSupported = [...new Set([targetLanguage, ...(summary.supportedLanguages || []), 'Hindi', 'English'])]
        .filter((l) => l && !/^sanskrit$/i.test(String(l)));
      configObj.language_config = {
        initial_language_name: targetLanguage,
        supported_languages: mergedSupported
      };
    }

    const rawPace = Number(baseArgs.voice_pace);
    const clampedPace = Number.isFinite(rawPace) && rawPace > 0
      ? Number(Math.min(1.5, Math.max(0.7, rawPace)).toFixed(2))
      : null;
    const paceChanged = Boolean(clampedPace && summary.voicePace !== clampedPace);
    const voiceIdChanged = Boolean(resolvedVoiceInternalId && resolvedVoiceInternalId !== summary.voice);
    const targetSilenceDuration = 280;
    const silenceChanged = summary.ttsSilenceDuration !== targetSilenceDuration;
    if (voiceIdChanged || paceChanged || silenceChanged) {
      configObj.text_to_speech_config = {
        config_version: '2.0',
        ...(voiceIdChanged ? { internal_id: resolvedVoiceInternalId } : {}),
        ...(paceChanged ? { speech_settings: { pace: clampedPace } } : {}),
        ...(silenceChanged ? { silence_duration: targetSilenceDuration } : {})
      };
    }
  }

  if (Object.keys(configObj).length > 0) {
    configureArgs.config = configObj;
  }

  if (authoringBundle?.humanTransferSyncOnly) {
    const transferBlock = String(authoringBundle.humanTransferPromptBlock || '').trim();
    const existingSection = summary.systemPrompt ? summary.systemPrompt.match(TRANSFER_PROMPT_SECTION_RE)?.[0] : null;
    if (existingSection) {
      if (existingSection.trim() !== transferBlock) {
        configureArgs.prompt_edits = [{
          old_text: existingSection,
          new_text: transferBlock + existingSection.slice(existingSection.trimEnd().length)
        }];
        configureArgs.prompt_scope = 'state';
        if (summary.promptSha) configureArgs.expected_prompt_sha = summary.promptSha;
      }
    } else if (transferBlock && !summary.promptHasCallTransfer) {
      configureArgs.prompt_append = transferBlock;
      configureArgs.prompt_scope = 'state';
      if (summary.systemPrompt && summary.promptSha) {
        configureArgs.expected_prompt_sha = summary.promptSha;
      }
    }
  } else {
    const targetPrompt = String(baseArgs.system_prompt || '').trim();
    if (targetPrompt && summary.systemPrompt !== targetPrompt) {
      if (summary.systemPrompt) {
        configureArgs.prompt_edits = [{ old_text: summary.systemPrompt, new_text: targetPrompt }];
        configureArgs.prompt_scope = 'state';
        if (summary.promptSha) configureArgs.expected_prompt_sha = summary.promptSha;
      } else {
        configureArgs.prompt_append = targetPrompt;
        configureArgs.prompt_scope = 'state';
      }
    }
  }

  return {
    configureArgs,
    preservedSummary: {
      ...preservedSummary,
      callTransferPreservedUntouched: !shouldWriteCallTransfer && Boolean(summary?.callTransfer?.configured ?? summary?.callTransfer?.enabled),
      mode: 'sarvam_mcp_v2_non_destructive_merge'
    }
  };
}

/**
 * Builds non-destructive `configure_agent` arguments targeting the existing agent ONLY,
 * preserving unrelated knowledge bases, variables, tools, and settings.
 */
export function buildNonDestructiveConfigureArgs({
  existingAgent = null,
  existingSummary = null,
  configureTool = null,
  authoringBundle,
  resolvedVoiceInternalId = ''
}) {
  const baseArgs = { ...(authoringBundle?.mcpConfigureAgentArgs || {}) };
  const schemaProps = configureTool?.inputSchema?.properties
    ? Object.keys(configureTool.inputSchema.properties)
    : [];
  const summary = existingSummary || extractExistingAgentSummary(existingAgent, baseArgs.app_id);

  // Mocked/minimal tool schema with no existing remote fields: keep standard bundle minus destructive overrides if any
  if (schemaProps.length === 0 && !summary.hasDetailedFields) {
    return {
      configureArgs: baseArgs,
      preservedSummary: {
        mode: 'standard_authoring_payload',
        knowledgeBasesPreservedCount: 0,
        variablesPreservedCount: 0,
        toolsPreservedCount: 0,
        unrelatedSettingsPreserved: true
      }
    };
  }

  const preservedSummary = {
    mode: 'non_destructive_partial_merge',
    knowledgeBasesPreservedCount: summary.knowledgeBases.length,
    variablesPreservedCount: summary.variables.length,
    toolsPreservedCount: summary.tools.length,
    preservedSettingKeys: summary.unrelatedSettingsKeys.slice(0, 20),
    unrelatedSettingsPreserved: true
  };

  const usesModernConfigure =
    schemaProps.includes('config') ||
    schemaProps.includes('agent_id') ||
    schemaProps.includes('prompt_edits');

  if (usesModernConfigure) {
    return buildModernConfigureArgs({
      summary,
      authoringBundle,
      baseArgs,
      preservedSummary,
      resolvedVoiceInternalId
    });
  }

  const configureArgs = {
    app_id: baseArgs.app_id
  };

  const allowKey = (key) => schemaProps.length === 0 || schemaProps.includes(key);

  if (allowKey('agent_name') && baseArgs.agent_name) configureArgs.agent_name = baseArgs.agent_name;
  else if (allowKey('name') && baseArgs.agent_name) configureArgs.name = baseArgs.agent_name;

  if (allowKey('inbound_greeting') && baseArgs.inbound_greeting) {
    configureArgs.inbound_greeting = baseArgs.inbound_greeting;
  } else if (allowKey('welcome_message') && baseArgs.inbound_greeting) {
    configureArgs.welcome_message = baseArgs.inbound_greeting;
  }

  if (allowKey('outbound_greeting') && baseArgs.outbound_greeting) {
    configureArgs.outbound_greeting = baseArgs.outbound_greeting;
  }

  if (allowKey('system_prompt') && baseArgs.system_prompt) {
    configureArgs.system_prompt = baseArgs.system_prompt;
  } else if (allowKey('prompt') && baseArgs.system_prompt) {
    configureArgs.prompt = baseArgs.system_prompt;
  } else if (allowKey('instructions') && baseArgs.system_prompt) {
    configureArgs.instructions = baseArgs.system_prompt;
  }

  if (allowKey('outbound_system_prompt') && baseArgs.outbound_system_prompt) {
    configureArgs.outbound_system_prompt = baseArgs.outbound_system_prompt;
  }

  // Only set language / tts if existing agent doesn't conflict or schema explicitly accepts them
  if (allowKey('language') && !summary.language && baseArgs.language) configureArgs.language = baseArgs.language;
  if (allowKey('tts_model') && baseArgs.tts_model) configureArgs.tts_model = baseArgs.tts_model;
  if (allowKey('tts_speaker') && baseArgs.tts_speaker) configureArgs.tts_speaker = baseArgs.tts_speaker;

  // CRITICAL: Never send replacing arrays for knowledge_bases, tools, or user_variables when preserving remote setup!
  // Only preserve existing arrays untouched by omitting those keys from partial draft update.
  return {
    configureArgs,
    preservedSummary
  };
}

function buildDraftVerificationReport({
  authoringBundle,
  afterSummary,
  preservedSummary,
  hadDetailedBefore = false,
  changedPaths = [],
  notApplied = [],
  expectedPronunciations = null,
  pronunciationsSync = null
}) {
  const targetInbound = String(authoringBundle?.mcpConfigureAgentArgs?.inbound_greeting || '').trim();
  const targetOutbound = String(authoringBundle?.mcpConfigureAgentArgs?.outbound_greeting || '').trim();
  const targetPrompt = String(authoringBundle?.mcpConfigureAgentArgs?.system_prompt || '').trim();

  const contentVerifiedOnReadback = Boolean(afterSummary?.hasDetailedFields);
  const inboundGreetingMatched = contentVerifiedOnReadback && afterSummary.inboundGreeting && targetInbound
    ? (afterSummary.inboundGreeting === targetInbound &&
      (!afterSummary.inboundGreetingHindi || afterSummary.inboundGreetingHindi === targetInbound))
    : null;
  const outboundGreetingMatched = contentVerifiedOnReadback && targetOutbound
    ? ((afterSummary.outboundGreeting && afterSummary.outboundGreeting === targetOutbound) ||
      (afterSummary.outboundGreetingFromPrompt && afterSummary.outboundGreetingFromPrompt === targetOutbound) ||
      null)
    : null;
  const promptMatched = contentVerifiedOnReadback && targetPrompt
    ? afterSummary.systemPrompt === targetPrompt
    : null;

  const expectedTransferPhone = authoringBundle?.callTransferPayload?.destination?.phone_number?.value || '';
  const afterTransferConfigured = Boolean(afterSummary?.callTransfer?.configured ?? afterSummary?.callTransfer?.enabled);
  const callTransferMatched = authoringBundle?.callTransferPayload === undefined
    ? null
    : authoringBundle?.callTransferPayload === null
      ? (contentVerifiedOnReadback && (authoringBundle?.humanTransferSyncOnly || authoringBundle?.explicitTransferDisable)
        ? !afterTransferConfigured
        : null)
      : expectedTransferPhone
        ? (contentVerifiedOnReadback
          ? Boolean(afterTransferConfigured && afterSummary?.callTransfer?.destinationPhone === expectedTransferPhone)
          : null)
        : null;

  const requiresCallTransferTool = authoringBundle?.callTransferPayload !== null &&
    Boolean(authoringBundle?.callTransferPayload || afterTransferConfigured);
  const callTransferToolMatched = requiresCallTransferTool
    ? Boolean(contentVerifiedOnReadback && afterSummary?.hasNativeCallTransferTool)
    : null;
  const callTransferPromptReferenceMatched = requiresCallTransferTool
    ? Boolean(contentVerifiedOnReadback && afterSummary?.promptHasCallTransfer)
    : null;

  const pronunciationsMatched = expectedPronunciations
    ? Boolean(
      (!pronunciationsSync || pronunciationsSync.ok) && contentVerifiedOnReadback && afterSummary?.hasTtsSection &&
      arePronunciationsEqual(afterSummary.pronunciations, expectedPronunciations)
    )
    : null;

  const targetPace = Number(authoringBundle?.mcpConfigureAgentArgs?.voice_pace);
  const voicePaceMatched = contentVerifiedOnReadback && Number.isFinite(targetPace) && afterSummary?.voicePace
    ? Math.abs(Number(afterSummary.voicePace) - Number(targetPace)) < 0.03
    : null;
  const targetVoiceUuid = String(
    authoringBundle?.mcpConfigureAgentArgs?.tts_voice_internal_id || ''
  ).trim();
  const voiceMatched = contentVerifiedOnReadback && SARVAM_UUID_RE.test(targetVoiceUuid) && afterSummary?.voice
    ? afterSummary.voice === targetVoiceUuid
    : null;
  const targetInterrupt = authoringBundle?.mcpConfigureAgentArgs?.interruption_enabled;
  const interruptionMatched = contentVerifiedOnReadback && typeof targetInterrupt === 'boolean' && typeof afterSummary?.interruptionEnabled === 'boolean'
    ? afterSummary.interruptionEnabled === targetInterrupt
    : null;

  const unsupportedSarvamCapabilities = [];
  if (targetOutbound) {
    unsupportedSarvamCapabilities.push(
      'Sarvam remote intro_message_config stores only a single inbound audio greeting; separate outbound greeting lives in M2W WebSocket/local runtime and the remote system prompt.'
    );
  }
  if (authoringBundle?.mcpConfigureAgentArgs?.tts_model === 'bulbul:v4-flash' || String(authoringBundle?.mcpConfigureAgentArgs?.tts_model || '') === 'bulbul:v3') {
    unsupportedSarvamCapabilities.push(
      'Sarvam Bulbul v4/v3 personas manage vocal pitch and loudness automatically; explicit pitch/loudness sliders apply only on legacy bulbul:v2.'
    );
  }
  if (authoringBundle?.mcpConfigureAgentArgs?.silence_detection_ms || authoringBundle?.mcpConfigureAgentArgs?.interruption_sensitivity) {
    unsupportedSarvamCapabilities.push(
      'Sarvam MCP agent editor enforces primary_vad=basic-vad with discrete silence_duration_frames steps (4, 6, 9, 12) and fixed probability modulator thresholds; granular ms/sensitivity settings apply in M2W Realtime STT WebSocket sessions.'
    );
  }

  const checks = [inboundGreetingMatched, outboundGreetingMatched, promptMatched, callTransferMatched,
    callTransferToolMatched, callTransferPromptReferenceMatched, pronunciationsMatched].filter((v) => v !== null);
  const verified = Boolean(
    (contentVerifiedOnReadback || !hadDetailedBefore) &&
    checks.every((v) => v === true)
  );

  return {
    verified,
    verifiedAt: new Date().toISOString(),
    appId: afterSummary?.appId || authoringBundle?.sanitizedForStorage?.sarvamAppId || DEFAULT_APP_ID,
    contentVerifiedOnReadback,
    hadExistingRemoteAgentState: hadDetailedBefore,
    inboundGreetingMatched,
    outboundGreetingMatched,
    promptMatched,
    callTransferMatched,
    callTransferToolMatched,
    callTransferPromptReferenceMatched,
    pronunciationsMatched,
    voiceMatched,
    voicePaceMatched,
    interruptionMatched,
    unsupportedSarvamCapabilities,
    pronunciationsSummary: afterSummary?.hasTtsSection
      ? normalizePronunciationsMap(afterSummary.pronunciations || {})
      : null,
    promptHasCallTransfer: Boolean(afterSummary?.promptHasCallTransfer),
    nativeCallTransferToolEnabled: afterSummary?.nativeCallTransferToolEnabled ?? null,
    nativeCallTransferRegistryEnabled: afterSummary?.nativeCallTransferRegistryEnabled ?? null,
    hasNativeCallTransferTool: Boolean(afterSummary?.hasNativeCallTransferTool),
    globalToolNames: afterSummary?.globalToolNames || [],
    stateToolNames: afterSummary?.stateToolNames || [],
    promptSha: afterSummary?.promptSha || '',
    promptLen: afterSummary?.systemPrompt?.length || 0,
    callTransfer: afterSummary?.callTransfer || extractCallTransferFromSarvamAgent(null),
    draftVersionNumber: afterSummary?.draftVersionNumber ?? null,
    liveVersionNumber: afterSummary?.liveVersionNumber ?? null,
    committedVersions: afterSummary?.committedVersions || [],
    changedPaths: Array.isArray(changedPaths) ? changedPaths : [],
    notApplied: Array.isArray(notApplied) ? notApplied : [],
    preserved: preservedSummary,
    remotePreview: {
      name: afterSummary?.name || authoringBundle?.mcpConfigureAgentArgs?.agent_name || '',
      voice: afterSummary?.voice || '',
      voiceName: afterSummary?.voiceName || '',
      voicePace: afterSummary?.voicePace ?? null,
      interruptionEnabled: afterSummary?.interruptionEnabled ?? null,
      vadConfig: afterSummary?.vadConfig || null,
      inboundGreeting: afterSummary?.inboundGreeting || targetInbound,
      outboundGreeting: afterSummary?.outboundGreeting || targetOutbound,
      systemPromptPreview: (afterSummary?.systemPrompt || targetPrompt).slice(0, 320),
      knowledgeBasesCount: afterSummary?.knowledgeBases?.length ?? preservedSummary.knowledgeBasesPreservedCount ?? 0,
      variablesCount: afterSummary?.variables?.length ?? preservedSummary.variablesPreservedCount ?? 0,
      toolsCount: afterSummary?.tools?.length ?? preservedSummary.toolsPreservedCount ?? 0
    }
  };
}

export async function verifySarvamDraftViaMcp({ config, store = null, accessToken = '', authoringBundle }) {
  const inspection = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: authoringBundle?.sanitizedForStorage?.sarvamAppId || config?.samvaadExpectedAppId
  });
  if (!inspection.ok) {
    return inspection;
  }
  const verification = buildDraftVerificationReport({
    authoringBundle,
    afterSummary: inspection.existingSummary,
    preservedSummary: {
      mode: 'read_verification',
      knowledgeBasesPreservedCount: inspection.existingSummary.knowledgeBases.length,
      variablesPreservedCount: inspection.existingSummary.variables.length,
      toolsPreservedCount: inspection.existingSummary.tools.length,
      preservedSettingKeys: inspection.existingSummary.unrelatedSettingsKeys.slice(0, 20),
      unrelatedSettingsPreserved: true
    },
    hadDetailedBefore: inspection.existingSummary.hasDetailedFields
  });
  return {
    ok: true,
    draftVerification: verification,
    inspection
  };
}

export async function syncAuthoringBundleViaSarvamMcp({ config, store = null, accessToken = '', authoringBundle }) {
  const inspection = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: authoringBundle?.sanitizedForStorage?.sarvamAppId || config?.samvaadExpectedAppId
  });
  if (!inspection.ok) {
    return {
      ok: false,
      synced: false,
      requiresSarvamSso: Boolean(inspection.requiresSarvamSso),
      expired: Boolean(inspection.expired),
      workspaceMismatch: Boolean(inspection.workspaceMismatch),
      authStatus: inspection.authStatus,
      error: inspection.error
    };
  }

  // Strictly enforce Task 6: NEVER create another agent
  if (inspection.agentFound === false) {
    return {
      ok: false,
      synced: false,
      workspaceMismatch: true,
      authStatus: 'agent_not_found_no_create',
      error: `Existing Sarvam agent ${inspection.appId} was not found in this workspace. Aborted safely without creating a new agent.`
    };
  }

  const usesOperationApi = Boolean(
    inspection.tools?.find((t) => t.name === 'agents')?.inputSchema?.properties?.operation
  );
  const resolvedVoiceInternalId = !authoringBundle?.humanTransferSyncOnly
    ? await resolveWorkspaceVoiceInternalId({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      usesOperationApi,
      desiredSpeaker: authoringBundle?.mcpConfigureAgentArgs?.tts_speaker,
      preferredInternalId: authoringBundle?.mcpConfigureAgentArgs?.tts_voice_internal_id,
      ttsModel: authoringBundle?.mcpConfigureAgentArgs?.tts_model,
      currentVoiceId: inspection.existingSummary?.voice
    })
    : '';

  const { configureArgs, preservedSummary } = buildNonDestructiveConfigureArgs({
    existingAgent: inspection.existingAgent,
    existingSummary: inspection.existingSummary,
    configureTool: inspection.configureTool,
    authoringBundle,
    resolvedVoiceInternalId
  });

  const hasModernConfigurePayload =
    !configureArgs.agent_id ||
    Boolean(
      (configureArgs.config && Object.keys(configureArgs.config).length > 0) ||
      configureArgs.prompt_edits ||
      configureArgs.prompt_append ||
      configureArgs.name
    );

  const agentCall = hasModernConfigurePayload
    ? await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      toolName: 'configure_agent',
      args: configureArgs
    })
    : {
      ok: true,
      result: {
        ok: true,
        alreadyInSync: true,
        changed: [],
        not_applied: []
      }
    };
  if (!agentCall.ok) {
    return {
      ok: false,
      synced: false,
      requiresSarvamSso: Boolean(agentCall.requiresSarvamSso),
      expired: Boolean(agentCall.expired),
      authStatus: agentCall.authStatus,
      error: agentCall.error
    };
  }

  // Ensure Sarvam's intro_message_config uses {{initial_greeting}} backed by agent_variables.initial_greeting
  // (defaulting to the CRM inbound greeting for incoming calls, and overridden per call on outgoing calls).
  const desiredInboundGreeting = String(authoringBundle?.mcpConfigureAgentArgs?.inbound_greeting || '').trim();
  const hasRemoteVariablesMap = Boolean(
    inspection.existingAgent?.variables &&
    !Array.isArray(inspection.existingAgent.variables) &&
    typeof inspection.existingAgent.variables === 'object'
  );
  const hasRemoteMultilingualIntro = Boolean(
    hasRemoteVariablesMap ||
    inspection.existingAgent?.intro?.multilingual_audio_female ||
    inspection.existingAgent?.intro?.multilingual_audio ||
    inspection.existingAgent?.config?.intro_message_config?.multilingual_audio_female ||
    inspection.existingAgent?.config?.intro_message_config?.multilingual_audio ||
    agentCall.result?.applied?.['config.intro_message_config.multilingual_audio_female.language_text_mapping.Hindi']
  );
  const remoteIntroAlreadyParameterized =
    !configureArgs.config?.intro_message_config &&
    String(inspection.existingAgent?.intro?.audio || '').trim() === '{{initial_greeting}}' &&
    String(inspection.existingAgent?.variables?.initial_greeting?.value || '').trim() === desiredInboundGreeting;
  if (
    !authoringBundle?.dryRun &&
    !authoringBundle?.humanTransferSyncOnly &&
    desiredInboundGreeting &&
    hasRemoteMultilingualIntro &&
    !remoteIntroAlreadyParameterized &&
    Boolean(inspection.tools?.find((t) => t.name === 'configure_agent')?.inputSchema?.properties?.config)
  ) {
    await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      toolName: 'configure_agent',
      args: {
        agent_id: inspection.appId,
        dry_run: false,
        config: {
          llm_config: {
            agent_config: {
              agent_variables: {
                initial_greeting: {
                  name: 'initial_greeting',
                  value: desiredInboundGreeting,
                  description: 'Initial call greeting (defaults to inbound greeting; overridden on outbound calls)',
                  is_agent_updatable: false,
                  needs_initial_value: true,
                  update_post_interaction: false,
                  post_interaction_prompt: null,
                  type: 'string',
                  one_of: [],
                  webhook_config: null
                }
              }
            }
          },
          intro_message_config: {
            audio: '{{initial_greeting}}',
            multilingual_audio: {
              language_text_mapping: {
                Hindi: '{{initial_greeting}}',
                English: '{{initial_greeting}}'
              }
            },
            multilingual_audio_female: {
              language_text_mapping: {
                Hindi: '{{initial_greeting}}',
                English: '{{initial_greeting}}'
              }
            }
          }
        }
      }
    });
  }

  const existingTools = inspection.existingSummary?.tools || [];
  const existingOnStartTool = existingTools.find((tool) =>
    String(tool?.name || tool?.tool_name || '').trim() === 'm2w_crm_on_start_memory'
  ) || null;
  let onStartToolPresent = Boolean(existingOnStartTool);
  let onStartToolSyncResult = null;
  const publicBase = String(config?.publicWebhookBaseUrl || '').replace(/\/+$/, '');
  const canAutoConfigureOnStart = Boolean(
    !authoringBundle?.dryRun &&
    !authoringBundle?.humanTransferSyncOnly &&
    (inspection.toolNames || []).includes('configure_app_tool') &&
    publicBase.startsWith('https://') &&
    config?.crmLookupToken
  );

  if (canAutoConfigureOnStart) {
    const knownVarNames = new Set(
      (inspection.existingSummary?.variables || [])
        .map((v) => String(v?.name || v?.key || v?.variable_name || '').trim())
        .filter(Boolean)
    );
    const desiredVariableMappings = [
      ['crm_script_available', 'crm_script_available'],
      ['crm_script_context', 'crm_script_context'],
      ['crm_script_inbound_greeting', 'crm_script_inbound_greeting'],
      ['crm_script_outbound_greeting', 'crm_script_outbound_greeting'],
      ['crm_script_version_id', 'crm_script_version_id'],
      ['crm_script_version_number', 'crm_script_version_number'],
      ['crm_script_revision', 'crm_script_revision'],
      ['crm_script_content_checksum', 'crm_script_content_checksum'],
      ['crm_script_sync_status', 'crm_script_sync_status'],
      ['initial_greeting', 'initial_greeting'],
      ['customer_name', 'customer_name'],
      ['user_name', 'user_name'],
      ['budget', 'budget_range'],
      ['property_preference', 'preferred_configuration'],
      ['call_purpose', 'property_purpose'],
      ['interested_project', 'interested_project'],
      ['site_visit_status', 'site_visit_interest'],
      ['preferred_visit_time', 'preferred_visit_time']
    ];
    const saveToVariables = desiredVariableMappings
      .filter(([respPath, varName]) => respPath.startsWith('crm_script_') || knownVarNames.has(varName))
      .map(([response_path, variable_name]) => ({ response_path, variable_name }));

    const toolArgs = {
      agent_id: inspection.appId,
      tool_type: 'webhook_on_start',
      name: 'm2w_crm_on_start_memory',
      description: 'Fetch the currently published M2W Realty CRM calling script, verified Bambora Farms facts, customer context, call purpose, and Do-Not-Call flag at call start.',
      ...(existingOnStartTool?.id ? { tool_id: existingOnStartTool.id } : {}),
      connector_config: {
        url: `${publicBase}/api/crm/on-start`,
        method: 'POST',
        lifecycle: 'on_start',
        timeout_seconds: 10,
        headers: [
          { name: 'X-CRM-Lookup-Token', type: 'static', value: config.crmLookupToken }
        ],
        body: [
          { name: 'app_id', type: 'static', value: inspection.appId, vtype: 'Text' },
          {
            name: 'deployment_id',
            type: 'static',
            value: authoringBundle?.sanitizedForStorage?.sarvamDeploymentId || config?.samvaadExpectedDeploymentId || 'M2W-Bambora-4b37214a-9912',
            vtype: 'Text'
          },
          { name: 'caller_phone', type: 'system_variable', value: { variable_name: 'user_identifier' } },
          { name: 'attempt_id', type: 'system_variable', value: { variable_name: 'attempt_id' } },
          { name: 'interaction_id', type: 'system_variable', value: { variable_name: 'interaction_id' } }
        ],
        save_to_variables: saveToVariables
      }
    };

    onStartToolSyncResult = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      toolName: 'configure_app_tool',
      args: toolArgs
    }).catch((err) => ({ ok: false, error: err?.message || 'Failed to configure Sarvam on_start tool.' }));
    if (onStartToolSyncResult?.ok) {
      onStartToolPresent = true;
    }
  }

  const onStartToolSync = authoringBundle?.onStartHttpToolSpec
    ? {
      ok: Boolean(onStartToolSyncResult?.ok),
      status: onStartToolSyncResult?.ok
        ? 'on_start_configured'
        : (onStartToolPresent ? 'on_start_mapping_requires_verification' : 'on_start_setup_required'),
      toolPresent: onStartToolPresent,
      configuredPublicUrl: Boolean(authoringBundle.onStartHttpToolSpec.configuredPublicUrl),
      tokenConfiguredInEnv: Boolean(authoringBundle.onStartHttpToolSpec.tokenConfiguredInEnv),
      setupRequirement: authoringBundle.onStartHttpToolSpec.setupRequirement,
      ...(onStartToolSyncResult && !onStartToolSyncResult.ok && onStartToolSyncResult.error
        ? { error: String(onStartToolSyncResult.error).slice(0, 300) }
        : {})
    }
    : null;

  let silenceNudgesSync = null;
  if (
    !authoringBundle?.dryRun &&
    !authoringBundle?.humanTransferSyncOnly &&
    Array.isArray(authoringBundle?.sarvamSilenceNudges) &&
    authoringBundle.sarvamSilenceNudges.length > 0 &&
    (inspection.toolNames || []).includes('configure_silence_nudges')
  ) {
    silenceNudgesSync = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      toolName: 'configure_silence_nudges',
      args: {
        agent_id: inspection.appId,
        enabled: true,
        end_call_after_nudges: true,
        nudges: authoringBundle.sarvamSilenceNudges
      }
    });
  }

  let pronunciationsSync = null;
  if (
    !authoringBundle?.dryRun &&
    !authoringBundle?.humanTransferSyncOnly &&
    authoringBundle?.pronunciations &&
    countPronunciationTerms(authoringBundle.pronunciations) > 0 &&
    (inspection.toolNames || []).includes('upload_agent_code')
  ) {
    pronunciationsSync = await uploadPronunciationsInSession({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      appId: inspection.appId,
      toolNames: inspection.toolNames,
      existingPronunciations: inspection.existingSummary?.pronunciations || {},
      pronunciations: authoringBundle.pronunciations,
      exactReplace: false
    });
  }

  // Re-fetch remote draft content immediately after sync to verify before offering Commit
  const readBack = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: inspection.appId
  });
  const afterSummary = readBack.ok ? readBack.existingSummary : null;
  const draftVerification = buildDraftVerificationReport({
    authoringBundle,
    afterSummary,
    preservedSummary,
    hadDetailedBefore: inspection.existingSummary.hasDetailedFields,
    changedPaths: agentCall.result?.changed || agentCall.result?.data?.changed || [],
    notApplied: agentCall.result?.not_applied || agentCall.result?.data?.not_applied || [],
    expectedPronunciations: pronunciationsSync?.targetPronunciations || null,
    pronunciationsSync
  });

  return {
    ok: true,
    synced: !authoringBundle?.dryRun,
    dryRun: Boolean(authoringBundle?.dryRun),
    authStatus: 'connected',
    syncedAt: new Date().toISOString(),
    agentResult: agentCall.result,
    onStartToolSync,
    silenceNudgesSync,
    pronunciationsSync,
    preservedSummary,
    draftVerification,
    liveState: readBack.ok ? readBack.liveState : inspection.liveState
  };
}

async function uploadPronunciationsInSession({
  config,
  store = null,
  accessToken = '',
  sessionId = '',
  appId,
  toolNames = [],
  existingPronunciations = {},
  pronunciations = null,
  exactReplace = false,
  dryRun = false
}) {
  const remoteBefore = normalizePronunciationsMap(existingPronunciations || {});
  const localNormalized = resolveAgentPronunciations(pronunciations);
  const targetPronunciations = mergePronunciations(remoteBefore, localNormalized, { exactReplace });
  const payload = formatSarvamTtsPronunciationsPayload(targetPronunciations);
  const uploadArgs = {
    agent_id: appId,
    kind: 'tts',
    content: JSON.stringify(payload, null, 2),
    file_name: 'tts.json'
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      skipped: false,
      remoteBefore,
      targetPronunciations,
      uploadArgs
    };
  }

  if (!toolNames.includes('upload_agent_code')) {
    return {
      ok: false,
      skipped: true,
      code: 'SARVAM_TTS_UPLOAD_UNSUPPORTED',
      error: 'Connected Sarvam MCP server does not expose upload_agent_code(kind="tts").',
      remoteBefore,
      targetPronunciations,
      uploadArgs
    };
  }

  const uploadRes = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId,
    toolName: 'upload_agent_code',
    args: uploadArgs
  });

  if (!uploadRes.ok) {
    return {
      ok: false,
      skipped: false,
      requiresSarvamSso: Boolean(uploadRes.requiresSarvamSso),
      expired: Boolean(uploadRes.expired),
      authStatus: uploadRes.authStatus,
      error: uploadRes.error || 'Sarvam upload_agent_code(kind="tts") failed.',
      remoteBefore,
      targetPronunciations,
      uploadArgs
    };
  }

  return {
    ok: true,
    skipped: false,
    result: uploadRes.result,
    remoteBefore,
    targetPronunciations,
    uploadArgs
  };
}

/**
 * Reads remote Sarvam `tts.pronunciations`, merges local entries non-destructively,
 * uploads `kind='tts'` via Sarvam MCP, and reads back `include: ['tts']` to verify
 * without creating a new agent or committing a live version.
 */
export async function syncPronunciationsViaSarvamMcp({
  config,
  store = null,
  accessToken = '',
  appId = '',
  pronunciations = null,
  exactReplace = false,
  dryRun = false
} = {}) {
  const inspection = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: appId || config?.samvaadExpectedAppId
  });
  if (!inspection.ok) {
    return {
      ok: false,
      synced: false,
      requiresSarvamSso: Boolean(inspection.requiresSarvamSso),
      expired: Boolean(inspection.expired),
      workspaceMismatch: Boolean(inspection.workspaceMismatch),
      authStatus: inspection.authStatus,
      error: inspection.error
    };
  }

  if (inspection.agentFound === false) {
    return {
      ok: false,
      synced: false,
      workspaceMismatch: true,
      authStatus: 'agent_not_found_no_create',
      error: `Existing Sarvam agent ${inspection.appId} was not found in this workspace. Aborted safely without creating a new agent.`
    };
  }

  const uploadStep = await uploadPronunciationsInSession({
    config,
    store,
    accessToken,
    sessionId: inspection.sessionId,
    appId: inspection.appId,
    toolNames: inspection.toolNames || [],
    existingPronunciations: inspection.existingSummary?.pronunciations || {},
    pronunciations,
    exactReplace,
    dryRun
  });

  if (!uploadStep.ok) {
    return {
      ok: false,
      synced: false,
      requiresSarvamSso: Boolean(uploadStep.requiresSarvamSso),
      expired: Boolean(uploadStep.expired),
      code: uploadStep.code || 'SARVAM_TTS_UPLOAD_FAILED',
      error: uploadStep.error,
      remoteBefore: uploadStep.remoteBefore,
      mergedPronunciations: uploadStep.targetPronunciations
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      synced: false,
      appId: inspection.appId,
      remoteBefore: uploadStep.remoteBefore,
      mergedPronunciations: uploadStep.targetPronunciations,
      uploadArgs: uploadStep.uploadArgs
    };
  }

  const readBack = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: inspection.appId
  });
  const readbackPronunciations = readBack.ok
    ? (readBack.existingSummary?.pronunciations || {})
    : null;
  const verified = Boolean(
    readBack.ok &&
    readBack.existingSummary?.hasTtsSection &&
    arePronunciationsEqual(readbackPronunciations, uploadStep.targetPronunciations)
  );

  return {
    ok: verified,
    synced: verified,
    verified,
    ...(verified ? {} : { error: readBack.error || 'Sarvam did not return the updated pronunciation dictionary on readback.' }),
    appId: inspection.appId,
    syncedAt: new Date().toISOString(),
    remoteBefore: uploadStep.remoteBefore,
    mergedPronunciations: uploadStep.targetPronunciations,
    readbackPronunciations,
    changed: uploadStep.result?.changed || ['tts'],
    validation: uploadStep.result?.validation || [],
    draftVersionNumber: readBack.ok ? readBack.existingSummary?.draftVersionNumber ?? null : inspection.existingSummary?.draftVersionNumber ?? null,
    liveVersionNumber: readBack.ok ? readBack.existingSummary?.liveVersionNumber ?? null : inspection.existingSummary?.liveVersionNumber ?? null,
    liveState: readBack.ok ? readBack.liveState : inspection.liveState
  };
}

export async function syncHumanTransferToSarvamViaMcp({
  config,
  store = null,
  accessToken = '',
  agent,
  transferConfig,
  humanTransferPromptBlock = '',
  dryRun = false
}) {
  const callTransferPayload = buildSarvamCallTransferPayload(transferConfig);
  const appId = config?.samvaadExpectedAppId || agent?.sarvamAppId || DEFAULT_APP_ID;
  return syncAuthoringBundleViaSarvamMcp({
    config,
    store,
    accessToken,
    authoringBundle: {
      humanTransferSyncOnly: true,
      dryRun: Boolean(dryRun),
      callTransferPayload,
      humanTransferPromptBlock: transferConfig?.enabled ? humanTransferPromptBlock : '',
      sanitizedForStorage: { sarvamAppId: appId },
      mcpConfigureAgentArgs: {
        app_id: appId,
        agent_name: agent?.name || 'Bambora Farms Sales Agent',
        inbound_greeting: '',
        outbound_greeting: '',
        system_prompt: ''
      }
    }
  });
}

export async function commitDraftViaSarvamMcp({ config, store = null, accessToken = '', appId, commitNotes = '' }) {
  const inspection = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId: appId || config?.samvaadExpectedAppId
  });
  if (!inspection.ok) {
    return {
      ok: false,
      committed: false,
      requiresSarvamSso: Boolean(inspection.requiresSarvamSso),
      expired: Boolean(inspection.expired),
      workspaceMismatch: Boolean(inspection.workspaceMismatch),
      authStatus: inspection.authStatus,
      error: inspection.error
    };
  }

  const agentsTool = inspection.tools?.find((t) => t.name === 'agents');
  const usesOperationApi = Boolean(agentsTool?.inputSchema?.properties?.operation);
  const commitArgs = usesOperationApi
    ? {
      operation: 'commit',
      id: inspection.appId,
      params: {
        app_version_description: commitNotes || 'Committed from M2W Realty Agent Builder'
      }
    }
    : {
      action: 'commit',
      app_id: inspection.appId,
      commit_message: commitNotes || 'Committed from M2W Realty Agent Builder'
    };

  const prevCommittedSet = new Set(
    (inspection.existingSummary?.committedVersions || []).map((v) => Number(v.appVersion))
  );

  const commitCall = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId: inspection.sessionId,
    toolName: 'agents',
    args: commitArgs
  });

  if (!commitCall.ok) {
    const errText = String(commitCall.error || '');
    const existingCommitted = inspection.existingSummary?.committedVersions || [];
    if (
      /no\s+changes|nothing\s+to\s+commit|already\s+committed|unchanged/i.test(errText) &&
      existingCommitted.length > 0
    ) {
      const latestVer = existingCommitted[0].appVersion;
      return {
        ok: true,
        committed: true,
        alreadyCommitted: true,
        verifiedOnSarvam: true,
        requiresSarvamSso: false,
        authStatus: 'connected',
        appId: inspection.appId,
        committedAppVersion: latestVer,
        committedVersions: existingCommitted,
        versions: inspection.existingSummary?.versions || [],
        committedAt: new Date().toISOString(),
        result: commitCall.result
      };
    }
    return {
      ok: false,
      committed: false,
      requiresSarvamSso: Boolean(commitCall.requiresSarvamSso),
      expired: Boolean(commitCall.expired),
      authStatus: commitCall.authStatus,
      error: commitCall.error
    };
  }

  const rawTextVersionMatch = String(commitCall.rawText || '').match(/(?:app_version|version(?:\s+number)?)\s*[:=#v]?\s*(\d+)/i);
  let versionCandidate = Number(
    commitCall.result?.app_version
    ?? commitCall.result?.version
    ?? commitCall.result?.committed_version
    ?? commitCall.result?.version_number
    ?? commitCall.result?.data?.app_version
    ?? commitCall.result?.data?.version
    ?? commitCall.result?.data?.committed_version
    ?? (rawTextVersionMatch ? rawTextVersionMatch[1] : NaN)
  );

  // Requirement 4: Re-read Sarvam versions to verify the committed version exists cleanly
  let verifiedOnSarvam = false;
  let afterSummary = null;
  try {
    const readArgs = usesOperationApi
      ? { operation: 'get', id: inspection.appId, params: { include: ['versions'] } }
      : { action: 'get', app_id: inspection.appId };
    const afterCall = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: inspection.sessionId,
      toolName: 'agents',
      args: readArgs
    });
    if (afterCall.ok) {
      afterSummary = extractExistingAgentSummary(unwrapAgentObject(afterCall.result), inspection.appId);
    }
  } catch {
    // Checked below against versionCandidate
  }

  if (afterSummary?.versions?.length > 0) {
    const newlyCommitted = afterSummary.committedVersions.filter((v) => !prevCommittedSet.has(v.appVersion));
    if (
      newlyCommitted.length >= 1 &&
      (!Number.isInteger(versionCandidate) ||
        versionCandidate < 1 ||
        !afterSummary.committedVersions.some((v) => v.appVersion === versionCandidate))
    ) {
      versionCandidate = newlyCommitted[newlyCommitted.length - 1].appVersion;
    }
    const matchingCommitted = afterSummary.committedVersions.find((v) => v.appVersion === versionCandidate);
    if (!matchingCommitted) {
      return {
        ok: false,
        committed: false,
        requiresSarvamSso: false,
        authStatus: 'commit_verification_failed',
        error: Number.isInteger(versionCandidate) && versionCandidate >= 1
          ? `Sarvam commit reported v${versionCandidate}, but read-back of agent versions did not confirm v${versionCandidate} with status "committed".`
          : 'Sarvam commit completed, but no new committed app_version was found in read-back of agent versions.',
        result: commitCall.result,
        versions: afterSummary.versions
      };
    }
    verifiedOnSarvam = true;
  }

  if (!Number.isInteger(versionCandidate) || versionCandidate < 1) {
    return {
      ok: false,
      committed: false,
      requiresSarvamSso: false,
      authStatus: 'commit_version_unconfirmed',
      error: 'Sarvam MCP did not confirm a numeric committed app_version.',
      result: commitCall.result
    };
  }

  if (store && !accessToken) {
    await store.updateSettings({
      sarvamMcpAuth: {
        lastVerifiedAt: new Date().toISOString(),
        verifiedWorkspace: {
          liveVersionNumber: afterSummary?.liveVersionNumber ?? versionCandidate,
          draftVersionNumber: afterSummary?.draftVersionNumber ?? inspection.existingSummary?.draftVersionNumber ?? null,
          committedVersions: afterSummary?.committedVersions || inspection.existingSummary?.committedVersions || [],
          checkedAt: new Date().toISOString()
        }
      }
    }).catch(() => { });
  }

  return {
    ok: true,
    committed: true,
    verifiedOnSarvam,
    committedAppVersion: versionCandidate,
    committedVersions: afterSummary?.committedVersions || [],
    draftVersionNumber: afterSummary?.draftVersionNumber ?? null,
    committedAt: new Date().toISOString(),
    result: commitCall.result
  };
}

export { buildPublicSarvamMcpAuthState };

const DEFAULT_KB_NAME = 'M2W Bambora Farms Verified Facts';

export function buildVerifiedKnowledgeMarkdown({ projectName = 'Bambora Farms', knowledgeItems = [] } = {}) {
  const safeItems = Array.isArray(knowledgeItems) ? knowledgeItems : [];
  const verifiedItems = safeItems.filter(
    (k) => k && k.verificationStatus === 'verified' && k.allowedToStateOnCall === true
  );
  const excludedCount = safeItems.length - verifiedItems.length;

  const grouped = new Map();
  for (const item of verifiedItems) {
    const cat = String(item.category || 'general').trim() || 'general';
    if (!grouped.has(cat)) grouped.set(cat, []);
    grouped.get(cat).push(item);
  }

  const lines = [
    `# ${projectName} — Manager-Approved Knowledge Base (M2W Realty)`,
    '',
    '> Source of truth: M2W Realty Dashboard (`Approved for Calls` items only).',
    '> Rule: If a price, RERA/legal number, plot availability, or discount is NOT listed here, do NOT guess or invent it — politely offer a callback or transfer to an M2W Realty Advisor.',
    ''
  ];

  for (const [cat, entries] of grouped.entries()) {
    lines.push(`## ${cat.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}`);
    lines.push('');
    for (const item of entries) {
      lines.push(`- **${String(item.title || 'Fact').trim()}**: ${String(item.claim || '').trim()}`);
      if (item.sourceReference) {
        lines.push(`  - Source: ${String(item.sourceReference).trim()}`);
      }
    }
    lines.push('');
  }

  const markdown = lines.join('\n').trim() + '\n';
  const buffer = Buffer.from(markdown, 'utf8');
  const sha256 = createHash('sha256').update(buffer).digest('hex');

  return {
    markdown,
    buffer,
    sizeBytes: buffer.length,
    sha256,
    verifiedCount: verifiedItems.length,
    excludedCount
  };
}

function unwrapMcpPayload(res) {
  const r = res?.result;
  if (r && typeof r === 'object') return r;
  return {};
}

export async function inspectSarvamKnowledgeBaseState({
  config,
  store = null,
  accessToken = '',
  appId = ''
} = {}) {
  const inspection = await verifySarvamMcpWorkspaceAndAgent({
    config,
    store,
    accessToken,
    appId
  });
  if (!inspection.ok) {
    return {
      ok: false,
      connected: false,
      requiresSarvamSso: Boolean(inspection.requiresSarvamSso),
      expired: Boolean(inspection.expired),
      error: inspection.error || 'Sarvam OAuth connection required to inspect Sarvam Knowledge Bases.',
      kbs: [],
      attachedKbs: [],
      files: []
    };
  }

  const listCall = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId: inspection.sessionId,
    toolName: 'knowledge_base',
    args: { operation: 'list', fetch_all: true }
  });
  if (!listCall.ok) {
    return {
      ok: false,
      connected: true,
      requiresSarvamSso: Boolean(listCall.requiresSarvamSso),
      expired: false,
      error: listCall.error || 'Failed to read Knowledge Bases from Sarvam MCP.',
      kbs: [],
      attachedKbs: inspection.existingSummary?.knowledgeBases || [],
      files: []
    };
  }

  const listData = unwrapMcpPayload(listCall);
  const kbs = Array.isArray(listData.items) ? listData.items : [];
  const attachedKbs = inspection.existingSummary?.knowledgeBases || [];
  const matchedKb =
    kbs.find((kb) => String(kb?.name || '').trim() === DEFAULT_KB_NAME) ||
    kbs.find((kb) => attachedKbs.some((a) => (typeof a === 'string' ? a === kb.id : (a?.kb_id || a?.id) === kb.id))) ||
    null;

  let files = [];
  if (matchedKb?.kb_id || matchedKb?.id) {
    const kbId = matchedKb.kb_id || matchedKb.id;
    const getCall = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: listCall.sessionId || inspection.sessionId,
      toolName: 'knowledge_base',
      args: { operation: 'get', id: kbId, params: { include: ['files'] } }
    }).catch(() => null);
    if (getCall?.ok) {
      const kbDetail = unwrapMcpPayload(getCall);
      files = Array.isArray(kbDetail.files) ? kbDetail.files : [];
    }
  }

  return {
    ok: true,
    connected: true,
    requiresSarvamSso: false,
    expired: false,
    appId: inspection.appId,
    kbs,
    attachedKbs,
    matchedKb,
    files
  };
}

export async function syncVerifiedKnowledgeBaseToSarvam({
  config,
  store = null,
  accessToken = '',
  appId = '',
  knowledgeItems = [],
  attachToAgent = true,
  fetchFn = globalThis.fetch
} = {}) {
  const doc = buildVerifiedKnowledgeMarkdown({
    projectName: 'Bambora Farms',
    knowledgeItems
  });
  if (doc.verifiedCount === 0) {
    return {
      ok: false,
      code: 'NO_VERIFIED_FACTS',
      error: 'No Approved-for-Calls (verified) property facts exist yet. Approve at least one verified fact before syncing to Sarvam.'
    };
  }

  const state = await inspectSarvamKnowledgeBaseState({ config, store, accessToken, appId });
  if (!state.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(state.requiresSarvamSso),
      expired: Boolean(state.expired),
      code: state.requiresSarvamSso ? 'SARVAM_SSO_REQUIRED' : 'SARVAM_KB_INSPECT_FAILED',
      error: state.error
    };
  }

  let kbId = state.matchedKb?.kb_id || state.matchedKb?.id || '';
  let kbName = state.matchedKb?.name || DEFAULT_KB_NAME;
  let sessionId = '';

  if (!kbId) {
    const createRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      toolName: 'configure_kb',
      args: {
        name: DEFAULT_KB_NAME,
        description: 'Manager-approved Bambora Farms facts synced from M2W Realty Dashboard (never includes unverified claims).'
      }
    });
    if (!createRes.ok) {
      return {
        ok: false,
        requiresSarvamSso: Boolean(createRes.requiresSarvamSso),
        code: 'SARVAM_KB_CREATE_FAILED',
        error: createRes.error || 'Sarvam MCP refused Knowledge Base creation.'
      };
    }
    const created = unwrapMcpPayload(createRes);
    kbId = created.kb_id || created.id || created.knowledge_base?.kb_id || created.knowledge_base?.id || '';
    sessionId = createRes.sessionId || '';
    if (!kbId) {
      return {
        ok: false,
        code: 'SARVAM_KB_ID_MISSING',
        error: 'Sarvam created Knowledge Base but did not return kb_id.'
      };
    }
  }

  const fileName = 'bambora-verified-facts.md';
  const beginRes = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId,
    toolName: 'kb_file_upload_begin',
    args: {
      kb_id: kbId,
      file_name: fileName,
      size_bytes: doc.sizeBytes,
      sha256: doc.sha256,
      mime_type: 'text/markdown'
    }
  });
  if (!beginRes.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(beginRes.requiresSarvamSso),
      code: 'SARVAM_KB_UPLOAD_BEGIN_FAILED',
      error: beginRes.error || 'Could not start Knowledge Base file upload on Sarvam.'
    };
  }

  const beginData = unwrapMcpPayload(beginRes);
  sessionId = beginRes.sessionId || sessionId;
  const fileId = beginData.file_id || beginData.id || '';
  const isDuplicate = Boolean(beginData.duplicate);
  let fileStatus = 'uploaded';

  if (!isDuplicate) {
    const uploadUrl = beginData.upload_url || beginData.url || beginData.presigned_url || '';
    const uploadMethod = String(beginData.method || 'PUT').toUpperCase();
    const uploadHeaders = {
      'Content-Type': 'text/markdown',
      ...(beginData.headers && typeof beginData.headers === 'object' ? beginData.headers : {})
    };
    const uploadToken = beginData.upload_token || beginData.token || '';

    if (!uploadUrl || !uploadToken || !fileId) {
      return {
        ok: false,
        code: 'SARVAM_KB_UPLOAD_URL_MISSING',
        error: 'Sarvam did not return an upload URL or upload_token for the Knowledge Base file.'
      };
    }

    const putRes = await fetchFn(uploadUrl, {
      method: uploadMethod,
      headers: uploadHeaders,
      body: doc.buffer
    });
    if (!putRes.ok) {
      return {
        ok: false,
        code: 'SARVAM_KB_PUT_FAILED',
        error: `Knowledge Base file PUT upload failed (HTTP ${putRes.status}).`
      };
    }

    const commitRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId,
      toolName: 'kb_file_upload_commit',
      args: {
        kb_id: kbId,
        file_id: fileId,
        upload_token: uploadToken,
        wait_seconds: 5
      }
    });
    if (!commitRes.ok) {
      return {
        ok: false,
        code: 'SARVAM_KB_COMMIT_FAILED',
        error: commitRes.error || 'Could not finalize Knowledge Base upload on Sarvam.'
      };
    }
    sessionId = commitRes.sessionId || sessionId;
    const commitPayload = unwrapMcpPayload(commitRes);
    fileStatus = commitPayload.status || 'processing';
  }

  if (fileId) {
    const getFileRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId,
      toolName: 'knowledge_base',
      args: {
        operation: 'get_file',
        id: fileId,
        params: { kb_id: kbId }
      }
    }).catch(() => null);
    if (getFileRes?.ok) {
      const f = unwrapMcpPayload(getFileRes);
      fileStatus = f.status || f.ingestion_status || fileStatus;
    }
  }

  let attached = false;
  let attachError = '';
  if (attachToAgent && state.appId) {
    const attachRes = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId,
      toolName: 'knowledge_base',
      args: {
        operation: 'attach',
        id: state.appId,
        params: {
          kb_id: kbId,
          clause: 'Use the M2W Bambora Farms Verified Facts knowledge base only for approved property facts; never guess prices, approvals, or plot availability.',
          replace: false
        }
      }
    });
    if (attachRes.ok) {
      attached = true;
    } else {
      attachError = attachRes.error || 'Could not attach KB to Sarvam agent draft.';
    }
  }

  const syncedAt = new Date().toISOString();
  const syncRecord = {
    kbId,
    kbName,
    fileId,
    fileName,
    sha256: doc.sha256,
    duplicate: isDuplicate,
    fileStatus,
    verifiedCount: doc.verifiedCount,
    excludedCount: doc.excludedCount,
    attached,
    attachError,
    syncedAt
  };

  if (store) {
    await store.updateSettings({ sarvamKbSync: syncRecord });
    await store.logActivity({
      type: 'sarvam_kb_sync',
      title: `Synced ${doc.verifiedCount} verified facts to Sarvam KB`,
      detail: `KB ${kbId} (${fileStatus}) · ${doc.excludedCount} unverified/blocked facts excluded.`,
      entityId: kbId
    });
  }

  return {
    ok: true,
    ...syncRecord,
    note: 'Synced verified facts to Sarvam Draft KB only. Commit & Go Live from Test & Publish to activate on live callers.'
  };
}

/**
 * Fetches full un-truncated Sarvam agent script & configuration (draft or specific app_version)
 * via official MCP `agents(operation='get')`, returning structured connection/permission diagnostics.
 */
export async function fetchRemoteSarvamScriptSnapshot({
  config,
  store = null,
  accessToken = '',
  appId = '',
  appVersion = null
} = {}) {
  const targetAppId = appId || config?.samvaadExpectedAppId || DEFAULT_APP_ID;
  const targetAppVer = Number.isInteger(Number(appVersion)) && Number(appVersion) >= 1
    ? Number(appVersion)
    : null;

  if (!targetAppVer) {
    const verified = await verifySarvamMcpWorkspaceAndAgent({
      config,
      store,
      accessToken,
      appId: targetAppId
    });
    if (!verified.ok || !verified.existingAgent) {
      const errText = String(verified.readError || verified.error || 'Sarvam returned no agent configuration.');
      return {
        ok: false,
        requiresSarvamSso: Boolean(verified.requiresSarvamSso),
        expired: Boolean(verified.expired),
        unsupportedOperation: /forbidden|not_implemented|unsupported|not enabled|unknown tool/i.test(errText),
        authStatus: verified.authStatus || (verified.ok ? 'unsupported_operation' : 'requires_sarvam_sso'),
        error: errText
      };
    }
    return {
      ok: true,
      appId: targetAppId,
      appVersion: verified.existingSummary?.draftVersionNumber ?? verified.existingSummary?.appVersion ?? null,
      versionStatus: 'draft',
      summary: verified.existingSummary,
      rawAgent: verified.existingAgent,
      liveState: verified.liveState,
      toolNames: verified.toolNames || []
    };
  }

  const probe = await probeSarvamMcp({ config, store, accessToken });
  if (!probe.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(probe.requiresSarvamSso),
      expired: Boolean(probe.expired),
      authStatus: probe.authStatus || 'requires_sarvam_sso',
      error: probe.message || 'Sarvam Connection Required'
    };
  }

  const agentsTool = probe.tools?.find((t) => t.name === 'agents');
  const usesOperationApi = Boolean(agentsTool?.inputSchema?.properties?.operation);
  const fullIncludes = ['config', 'call_handling', 'intro', 'languages', 'voice', 'versions', 'prompt_text', 'variables', 'tts', 'tools'];

  let res = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId: probe.sessionId,
    toolName: usesOperationApi ? 'agents' : 'get_agent',
    args: usesOperationApi
      ? {
        operation: 'get',
        id: targetAppId,
        params: { app_version: targetAppVer, include: fullIncludes }
      }
      : { app_id: targetAppId, app_version: targetAppVer }
  });

  if (!res.ok && usesOperationApi && /\b(tools|config|tts)\b|forbidden|not enabled/i.test(String(res.error || ''))) {
    res = await callSarvamMcpTool({
      config,
      store,
      accessToken,
      sessionId: probe.sessionId,
      toolName: 'agents',
      args: {
        operation: 'get',
        id: targetAppId,
        params: {
          app_version: targetAppVer,
          include: ['call_handling', 'intro', 'languages', 'voice', 'versions', 'prompt_text', 'variables']
        }
      }
    });
  }

  if (!res.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(res.requiresSarvamSso),
      expired: Boolean(res.expired),
      unsupportedOperation: /forbidden|not_implemented|unsupported/i.test(String(res.error || '')),
      authStatus: res.authStatus || 'mcp_tool_error',
      error: res.error || `Unable to fetch Sarvam agent version v${targetAppVer}.`
    };
  }

  const rawAgent = unwrapAgentObject(res.result);
  const summary = extractExistingAgentSummary(rawAgent, targetAppId);
  return {
    ok: true,
    appId: targetAppId,
    appVersion: targetAppVer,
    versionStatus: summary.versionStatus || (summary.draftVersionNumber === targetAppVer ? 'draft' : 'committed'),
    summary,
    rawAgent,
    toolNames: probe.toolNames || []
  };
}

/**
 * Runs a real Sarvam text conversation turn against the remote draft or committed version
 * via MCP `send_chat` WITHOUT placing any paid telephony call.
 */
export async function testAgentTurnViaSarvamMcp({
  config,
  store = null,
  accessToken = '',
  appId = '',
  appVersion = null,
  text = '',
  interactionId = '',
  startInteraction = false,
  endInteraction = false,
  saveLogs = false
} = {}) {
  const targetAppId = appId || config?.samvaadExpectedAppId || DEFAULT_APP_ID;
  const probe = await probeSarvamMcp({ config, store, accessToken });
  if (!probe.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(probe.requiresSarvamSso),
      expired: Boolean(probe.expired),
      authStatus: probe.authStatus || 'requires_sarvam_sso',
      error: probe.message || 'Sarvam Connection Required'
    };
  }

  const hasSendChat = (probe.toolNames || []).includes('send_chat');
  if (!hasSendChat) {
    return {
      ok: false,
      unsupportedOperation: true,
      authStatus: 'unsupported_operation',
      error: 'Unsupported Operation: Sarvam MCP server in this workspace does not expose send_chat.'
    };
  }

  const args = {
    app_id: targetAppId,
    text: String(text || '').trim(),
    start_interaction: interactionId ? false : Boolean(startInteraction || !interactionId),
    end_interaction: Boolean(endInteraction && interactionId),
    save_logs: Boolean(saveLogs)
  };
  if (interactionId) args.interaction_id = interactionId;
  if (Number.isInteger(Number(appVersion)) && Number(appVersion) >= 1) {
    args.app_version = Number(appVersion);
  }

  const res = await callSarvamMcpTool({
    config,
    store,
    accessToken,
    sessionId: probe.sessionId,
    toolName: 'send_chat',
    args
  });

  if (!res.ok) {
    return {
      ok: false,
      requiresSarvamSso: Boolean(res.requiresSarvamSso),
      expired: Boolean(res.expired),
      unsupportedOperation: /forbidden|not_implemented|unsupported/i.test(String(res.error || '')),
      authStatus: res.authStatus || 'mcp_tool_error',
      error: res.error || 'Sarvam agent test turn failed.'
    };
  }

  const reply = String(res.result?.text || res.result?.reply || res.rawText || '').trim();
  const nextInteractionId = String(res.result?.id || res.result?.interaction_id || interactionId || '').trim();
  let toolCalls = [];
  let callTransferInvoked = false;
  if (saveLogs && nextInteractionId && (probe.toolNames || []).includes('analytics')) {
    try {
      const traceRes = await callSarvamMcpTool({
        config,
        store,
        accessToken,
        sessionId: probe.sessionId,
        toolName: 'analytics',
        args: {
          operation: 'interaction',
          id: nextInteractionId,
          params: { app_id: targetAppId, include_trace: true }
        }
      });
      if (traceRes.ok) {
        const turns = Array.isArray(traceRes.result?.turns) ? traceRes.result.turns : [];
        for (const turn of turns) {
          const events = Array.isArray(turn?.events) ? turn.events : [];
          for (const ev of events) {
            const evType = String(ev?.event_type || '');
            if (evType.startsWith('ServerToolEvent.') && evType !== 'ServerToolEvent.on_start') {
              const toolName = ev?.tool_name || evType.replace(/^ServerToolEvent\./, '');
              toolCalls.push({ name: toolName, status: ev?.status || 'invoked', output: ev?.output?.text || ev?.tool_output || null });
            }
            const llmTools = ev?.output?.text?.tool_calls || ev?.output_message?.tool_calls;
            if (Array.isArray(llmTools)) {
              for (const tc of llmTools) {
                const fnName = tc?.function?.name || tc?.name || '';
                if (fnName) {
                  toolCalls.push({
                    name: fnName,
                    id: tc?.id || '',
                    arguments: tc?.function?.arguments || '{}',
                    spokenBeforeTool: String(ev?.output?.text?.audio || '').trim()
                  });
                }
              }
            }
          }
        }
        callTransferInvoked = toolCalls.some((t) => t.name === 'call_transfer');
      }
    } catch {
      // Non-fatal trace enrichment
    }
  }
  return {
    ok: true,
    reply,
    interactionId: nextInteractionId,
    appId: targetAppId,
    appVersionTested: Number.isInteger(Number(appVersion)) && Number(appVersion) >= 1 ? Number(appVersion) : null,
    toolCalls,
    callTransferInvoked,
    raw: res.result || null
  };
}
