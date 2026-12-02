import { chatCompletion } from './sarvam.js';

function cleanList(items = [], max = 8) {
  const skip = new Set(['none', 'no', 'n/a', 'na', 'null', 'undefined', '-', 'nil']);
  return [...new Set(
    (Array.isArray(items) ? items : [items])
      .map((item) => (typeof item === 'string' ? item.trim() : ''))
      .filter((item) => item && !skip.has(item.toLowerCase()))
      .map((item) => item.slice(0, 240))
  )].slice(0, max);
}

function parseSarvamProposalJson(rawReply) {
  if (typeof rawReply !== 'string' || !rawReply.trim()) return null;
  const cleaned = rawReply.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      parsed = JSON.parse(cleaned.slice(start, end + 1));
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

export function buildDeterministicProposal(call, transcriptTurns = []) {
  const vars = call.finalAgentVariables || call.outputAgentVariables || {};
  const channelInfo = call.channelInfo || {};
  const duration = Number(call.durationSeconds) || 0;
  const endedBy = String(channelInfo.ended_by || channelInfo.endedBy || '');
  const latencyMs = Number(call.avgResponseLatencyMs) || Math.round((Number(channelInfo.avg_agent_response_time_s) || 0) * 1000);

  const objections = cleanList([
    ...(call.objections || []),
    ...(call.analysis?.objections || []),
    vars.customer_objections,
    vars.objections
  ]);

  const rawQuestions = cleanList([
    vars.customer_questions,
    vars.unanswered_questions
  ]);

  const qualityIssues = [];
  const disposition = String(vars.lead_disposition || vars.classification || call.interestClassification || '').toLowerCase();

  if (disposition === 'needs_human' || call.interestClassification === 'NEEDS_HUMAN') {
    qualityIssues.push('Caller requested human / senior advisor escalation during AI handling.');
  }
  if (duration > 0 && duration <= 20 && endedBy.toUpperCase() === 'USER_ENDS') {
    qualityIssues.push(`Early caller drop-off after ${duration}s (USER_ENDS) — tighten opening hook & early clarity.`);
  }
  if (latencyMs > 2500) {
    qualityIssues.push(`Elevated average AI response latency (${latencyMs}ms > 2500ms) may affect conversational flow.`);
  }
  if (rawQuestions.some((q) => /senior|manager|human|agent|transfer|callback/i.test(q))) {
    qualityIssues.push('Customer specifically asked for a senior sales person; clarify verified advisor callback timeline upfront.');
  }
  if (call.analysis?.site_visit_requested && !call.analysis?.preferred_visit_time) {
    qualityIssues.push('Site visit interest detected without capturing a concrete preferred date/time slot.');
  }

  const unansweredQuestions = cleanList(rawQuestions);
  if (!transcriptTurns.length && (!call.transcriptText || call.transcriptText.trim().length < 15)) {
    qualityIssues.push('Minimal or empty speech captured in transcript.');
  }

  const intent = call.analysis?.intent || vars.lead_disposition || call.interestClassification || 'bambora_enquiry';

  let improvementSummary = 'Review call handling for Bambora Farms qualification and next-step clarity.';
  let suggestedPromptDelta = 'Confirm customer name, budget comfort, and preferred callback/site-visit window politely before closing.';
  let suggestedSalesStrategy = 'Lead with concise Bambora Farms value framing, confirm next step explicitly, and never guess unverified pricing or approvals.';

  if (disposition === 'needs_human' || call.interestClassification === 'NEEDS_HUMAN') {
    improvementSummary = 'Caller requested a senior advisor instead of continuing with automated qualification. Capture reason & preferred callback slot smoothly before ending.';
    suggestedPromptDelta = 'When a caller asks for a senior advisor, acknowledge warmly within one sentence, ask their preferred callback time and key question so the senior advisor calls back prepared.';
    suggestedSalesStrategy = 'Fast-track warm human advisor callback while recording exact question & time preference.';
  } else if (duration > 0 && duration <= 20) {
    improvementSummary = `Short ${duration}s call ended by caller before qualification. Open with direct 1-sentence M2W Realty / Bambora Farms context and an easy yes/no question.`;
    suggestedPromptDelta = 'Keep the first turn under 15 words: greet warmly as Bambora Farms AI assistant from M2W Realty and ask whether they prefer details on plots or a quick callback.';
    suggestedSalesStrategy = 'Reduce intro length and engage caller immediately in simple conversational Hindi/Hinglish.';
  } else if (call.analysis?.site_visit_requested && !call.analysis?.preferred_visit_time) {
    improvementSummary = 'High-intent caller showed site visit interest, so prompt should gently lock in exact day/time window for coordinator confirmation.';
    suggestedPromptDelta = 'Whenever a caller mentions visiting Bambora Farms, follow up with: "Kaunse din aur samay aapke liye convenient rahega so hamare coordinator slot confirm kar sakein?"';
    suggestedSalesStrategy = 'Always capture day + time preference while stating clearly that the sales coordinator will confirm the visit.';
  }

  if (latencyMs > 2500) {
    suggestedPromptDelta += ' Keep sentences crisp (1-2 short clauses) to reduce response wait times.';
  }

  return {
    customerIntent: String(intent).slice(0, 160),
    objections,
    unansweredQuestions,
    qualityIssues,
    improvementSummary,
    suggestedPromptDelta,
    suggestedSalesStrategy
  };
}

export async function generateCallImprovementProposal({ config, store, call, force = false }) {
  const callRecord = typeof call === 'string' ? await store.getCall(call) : call;
  if (!callRecord || (!force && callRecord.isSample)) {
    return null;
  }

  const existing = await store.getPromptProposalByCallId(callRecord.callId);
  if (existing && !force) {
    return existing;
  }

  const [transcriptDoc, knowledge] = await Promise.all([
    store.getTranscriptByCallId(callRecord.callId),
    store.listKnowledge('Bambora Farms')
  ]);

  const turns = transcriptDoc?.turns || callRecord.transcriptTurns || [];
  const transcriptText = transcriptDoc?.fullText || callRecord.transcriptText || '';
  const deterministic = buildDeterministicProposal(callRecord, turns);

  let llmEnhancement = null;
  let source = 'heuristic_review';

  if (config.sarvamApiKey && transcriptText.trim().length >= 20) {
    try {
      const verifiedFacts = knowledge
        .filter((k) => k.verificationStatus === 'verified')
        .map((k) => `- ${k.title}: ${k.claim}`)
        .join('\n');

      const channelInfo = callRecord.channelInfo || {};
      const reviewMessages = [
        {
          role: 'system',
          content: `You are a QA & Voice AI Script Coach reviewing real Bambora Farms (M2W Realty) sales calls.
Analyze the call transcript and telemetry to propose prompt/sales-script improvements for human review in v3.
STRICT RULES:
1. NEVER invent or suggest unverified prices, plot sizes, approvals, discounts, or dates not in Verified Knowledge.
2. Focus ONLY on conversational UX, objection handling, capturing name/budget/visit time cleanly, handling escalation politely, and reducing response length.
3. Output ONLY valid JSON matching this schema (no markdown, no explanation outside JSON):
{
  "customerIntent": "short phrase",
  "objections": ["string"],
  "unansweredQuestions": ["string"],
  "qualityIssues": ["string"],
  "improvementSummary": "1-2 sentence takeaway",
  "suggestedPromptDelta": "concise instruction snippet to add to v3 prompt draft",
  "suggestedSalesStrategy": "1-2 sentence sales coaching note"
}`
        },
        {
          role: 'user',
          content: `Direction: ${callRecord.direction}
Duration: ${callRecord.durationSeconds}s
Classification: ${callRecord.interestClassification || 'UNKNOWN'}
Ended by: ${channelInfo.ended_by || 'unknown'}
Avg AI Latency Ms: ${callRecord.avgResponseLatencyMs || 0}
Vars: ${JSON.stringify(callRecord.finalAgentVariables || callRecord.outputAgentVariables || {})}
Verified Bambora Knowledge (for context ONLY):
${verifiedFacts || 'None listed'}

Transcript:
${transcriptText.slice(0, 5000)}`
        }
      ];

      const completion = await chatCompletion({
        apiKey: config.sarvamApiKey,
        model: config.sarvamAnalysisModel || config.sarvamChatModel || 'sarvam-105b-conversations',
        messages: reviewMessages,
        temperature: 0.2,
        maxTokens: 550
      });

      const parsed = parseSarvamProposalJson(completion?.reply);
      if (parsed) {
        llmEnhancement = parsed;
        source = 'sarvam_105b_review';
      }
    } catch {
      // Keep heuristic proposal if Sarvam Model API call temporarily errors
    }
  }

  const mergedPayload = {
    callId: callRecord.callId,
    interactionId: callRecord.interactionId || '',
    agentId: callRecord.agentId || 'agent-bambora-sales',
    agentName: callRecord.agentName || 'Bambora Farms Sales Agent',
    targetVersion: 'v3-draft',
    customerIntent: (typeof llmEnhancement?.customerIntent === 'string' && llmEnhancement.customerIntent.trim())
      ? llmEnhancement.customerIntent.trim().slice(0, 160)
      : deterministic.customerIntent,
    objections: cleanList([...deterministic.objections, ...(llmEnhancement?.objections || [])]),
    unansweredQuestions: cleanList([...deterministic.unansweredQuestions, ...(llmEnhancement?.unansweredQuestions || [])]),
    qualityIssues: cleanList([...deterministic.qualityIssues, ...(llmEnhancement?.qualityIssues || [])]),
    improvementSummary: (typeof llmEnhancement?.improvementSummary === 'string' && llmEnhancement.improvementSummary.trim())
      ? llmEnhancement.improvementSummary.trim().slice(0, 600)
      : deterministic.improvementSummary,
    suggestedPromptDelta: (typeof llmEnhancement?.suggestedPromptDelta === 'string' && llmEnhancement.suggestedPromptDelta.trim())
      ? llmEnhancement.suggestedPromptDelta.trim().slice(0, 1200)
      : deterministic.suggestedPromptDelta,
    suggestedSalesStrategy: (typeof llmEnhancement?.suggestedSalesStrategy === 'string' && llmEnhancement.suggestedSalesStrategy.trim())
      ? llmEnhancement.suggestedSalesStrategy.trim().slice(0, 800)
      : deterministic.suggestedSalesStrategy,
    source,
    status: 'pending_review',
    isSample: Boolean(callRecord.isSample)
  };

  if (existing && force) {
    return store.updatePromptProposal(existing.proposalId, mergedPayload);
  }
  return store.createPromptProposal(mergedPayload);
}

export async function reviewImprovementProposal({ store, proposalId, user, input }) {
  const proposal = await store.getPromptProposal(proposalId);
  if (!proposal) {
    const err = new Error('Improvement proposal not found.');
    err.statusCode = 404;
    throw err;
  }

  const statusMap = {
    approved: 'approved_for_next_version',
    approved_for_next_version: 'approved_for_next_version',
    applied_to_local_draft: 'applied_to_local_draft',
    rejected: 'rejected',
    pending_review: 'pending_review'
  };
  let nextStatus = statusMap[input.status] || 'pending_review';
  let appliedToAgentId = proposal.appliedToAgentId || '';
  let draftAgent = null;
  let draftScriptVersion = null;

  const isApproved = nextStatus === 'approved_for_next_version' || nextStatus === 'applied_to_local_draft';

  // Connect approved suggestions directly to version management (`local_draft` AgentScriptVersion) without mutating live agent
  if (isApproved && typeof store.listScriptVersions === 'function') {
    const baseAgent = (await store.getAgent(proposal.agentId)) || (await store.getAgent(undefined));
    if (baseAgent) {
      const marker = `[Proposal ${proposal.proposalId}]`;
      const versions = await store.listScriptVersions(baseAgent.agentId);
      const existingVersionDraft = versions.find((v) => v.lifecycleStatus === 'local_draft');

      const draftBasePrompt = existingVersionDraft?.editedConfig?.systemPrompt || baseAgent.systemPrompt || '';
      const nextDraftPrompt = draftBasePrompt.includes(marker)
        ? draftBasePrompt
        : `${draftBasePrompt}\n\n## Approved QA Improvement (${proposal.proposalId} · Draft Only)\n${marker} ${proposal.suggestedPromptDelta}`.slice(0, 50000);
      const prevNotes = existingVersionDraft?.editedConfig?.knowledgeNotes ?? baseAgent.knowledgeNotes ?? '';
      const nextNotes = prevNotes.includes(marker)
        ? prevNotes
        : `${prevNotes ? `${prevNotes}\n` : ''}${marker} ${proposal.suggestedSalesStrategy}`.slice(0, 30000);

      if (existingVersionDraft) {
        draftScriptVersion = await store.updateScriptVersion(existingVersionDraft.versionId, {
          editedConfig: {
            ...(existingVersionDraft.editedConfig || {}),
            systemPrompt: nextDraftPrompt,
            knowledgeNotes: nextNotes
          },
          linkedProposalIds: [...new Set([...(existingVersionDraft.linkedProposalIds || []), proposal.proposalId])],
          testReport: { passed: false, total: 0, passedCount: 0, runAt: '', mode: '', sarvamEvalSuiteId: '', sarvamEvalRunId: '', results: [] }
        });
      } else {
        draftScriptVersion = await store.createScriptVersion({
          agentId: baseAgent.agentId,
          label: proposal.targetVersion || 'v3-draft',
          sarvamAppVersion: null,
          lifecycleStatus: 'local_draft',
          editedConfig: {
            name: baseAgent.name,
            role: baseAgent.role || '',
            primaryLanguage: baseAgent.primaryLanguage || 'hi-IN',
            ttsModel: baseAgent.ttsModel || 'bulbul:v4-flash',
            voice: baseAgent.voice || 'simran_enhi_customer',
            voicePace: Number(baseAgent.voicePace) || 1.0,
            inboundGreeting: baseAgent.inboundGreeting,
            outboundGreeting: baseAgent.outboundGreeting,
            systemPrompt: nextDraftPrompt,
            objectives: baseAgent.objectives || [],
            knowledgeNotes: nextNotes,
            onStartToolEnabled: true,
            onEndWebhookEnabled: true
          },
          linkedProposalIds: [proposal.proposalId],
          commitNotes: `Created from approved QA suggestion ${proposal.proposalId} (live Sarvam agent unchanged).`,
          createdBy: user?.email || user?.name || 'Admin'
        });
      }
      if (input.createLocalDraftVersion && draftScriptVersion) {
        nextStatus = 'applied_to_local_draft';
      }
    }
  }

  // Optionally create a safe, inactive LOCAL draft Agent (NEVER modifies live Sarvam deployment or verified KB)
  if (
    input.createLocalDraftVersion &&
    (nextStatus === 'approved_for_next_version' || nextStatus === 'applied_to_local_draft')
  ) {
    const baseAgent = (await store.getAgent(proposal.agentId)) || (await store.getAgent(undefined));
    if (baseAgent) {
      const marker = `[Proposal ${proposal.proposalId}]`;
      const existingAgents = await store.listAgents();
      const existingDraft = existingAgents.find((a) => !a.isDefault && !a.active && a.name.includes('Local Draft'));

      if (existingDraft) {
        const nextPrompt = existingDraft.systemPrompt.includes(marker)
          ? existingDraft.systemPrompt
          : `${existingDraft.systemPrompt}\n\n${marker} ${proposal.suggestedPromptDelta}`;
        const nextNotes = existingDraft.knowledgeNotes.includes(marker)
          ? existingDraft.knowledgeNotes
          : `${existingDraft.knowledgeNotes ? `${existingDraft.knowledgeNotes}\n` : ''}${marker} ${proposal.suggestedSalesStrategy}`;
        draftAgent = await store.updateAgent(existingDraft.agentId, {
          systemPrompt: nextPrompt.slice(0, 50000),
          knowledgeNotes: nextNotes.slice(0, 30000)
        });
      } else {
        draftAgent = await store.createAgent({
          name: `${baseAgent.name} (Local Draft v3 - Proposed)`,
          business: baseAgent.business || 'M2W Realty',
          role: baseAgent.role || 'Female AI Real Estate Sales Assistant',
          languages: baseAgent.languages || ['Hindi', 'English', 'Hinglish'],
          primaryLanguage: baseAgent.primaryLanguage || 'hi-IN',
          ttsModel: baseAgent.ttsModel || 'bulbul:v4-flash',
          voice: baseAgent.voice || 'simran_enhi_customer',
          voicePace: Number(baseAgent.voicePace) || 1.0,
          inboundGreeting: baseAgent.inboundGreeting,
          outboundGreeting: baseAgent.outboundGreeting,
          systemPrompt: `${baseAgent.systemPrompt}\n\n## Human-Approved Local Script Draft (Unpublished to Sarvam)\n${marker} ${proposal.suggestedPromptDelta}`.slice(0, 50000),
          objectives: baseAgent.objectives || [],
          knowledgeNotes: `${baseAgent.knowledgeNotes ? `${baseAgent.knowledgeNotes}\n` : ''}${marker} ${proposal.suggestedSalesStrategy}`.slice(0, 30000),
          maxDurationSeconds: baseAgent.maxDurationSeconds || 420,
          silenceTimeoutSeconds: baseAgent.silenceTimeoutSeconds || 12,
          maxSilencePrompts: baseAgent.maxSilencePrompts || 2,
          transferFallbackBehavior: baseAgent.transferFallbackBehavior || 'schedule_callback',
          fallbackPhone: baseAgent.fallbackPhone || '',
          active: false,
          isDefault: false
        });
      }
      if (draftAgent) {
        appliedToAgentId = draftAgent.agentId;
        nextStatus = 'applied_to_local_draft';
      }
    }
  }

  const updated = await store.updatePromptProposal(proposalId, {
    status: nextStatus,
    reviewedBy: user?.email || user?.name || 'Admin',
    reviewedAt: new Date().toISOString(),
    reviewNotes: input.reviewNotes || '',
    appliedToAgentId
  });

  return { proposal: updated, draftAgent, draftScriptVersion };
}

