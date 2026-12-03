/**
 * Business-friendly labels, error translation, and display formatting
 * shared across Simple Mode and Advanced Mode (Admin Only).
 */

export const HUMAN_HANDOFF_CHOICES = [
  {
    value: 'schedule_callback',
    label: 'Offer callback from sales team',
    helper: 'Sales team aaj hi call karegi — politely note details and promise a callback.'
  },
  {
    value: 'polite_close',
    label: "Take customer's name and preferred time",
    helper: 'Naam aur call time note karega — ask for name & convenient slot without guessing.'
  },
  {
    value: 'warm_transfer_when_connected',
    label: 'Connect or schedule senior sales advisor',
    helper: 'Senior advisor se connect karega — transfer when available or schedule callback.'
  }
];

export const VOICE_PREVIEW_SAMPLE_TEXT =
  'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?';

export const SIMPLE_VERSION_STATUS = {
  live: { label: 'Published (Runtime Check Pending)', tone: 'amber' },
  tested: { label: 'Ready to Publish', tone: 'teal' },
  committed: { label: 'Ready for Test', tone: 'indigo' },
  synced_draft: { label: 'Synced to Sarvam Draft', tone: 'sky' },
  local_draft: { label: 'Saved Locally', tone: 'amber' },
  archived: { label: 'Previous Version', tone: 'slate' },
  rolled_back: { label: 'Restored Previous Version', tone: 'slate' }
};

export function computeDetailedScriptStatus({
  version = null,
  liveState = null,
  statusSummary = null,
  isDirty = false,
  saving = false,
  syncing = false,
  publishing = false,
  persistence = null
} = {}) {
  const actualLiveVer = liveState?.ok && liveState?.summary?.appVersion != null
    ? Number(liveState.summary.appVersion)
    : (statusSummary?.verifiedLive ? Number(statusSummary.actualLiveDeploymentVersion) : null);
  const verifiedLive = Boolean(statusSummary?.verifiedLive);
  const deploymentReadbackVerified = Boolean(
    statusSummary?.deploymentReadbackVerified || (liveState?.ok && Number.isInteger(actualLiveVer))
  );
  const crmRuntimeConfigured = Boolean(statusSummary?.crmRuntimeConfigured);
  const lastPublishResult = version?.lastPublishResult || statusSummary?.lastPublishResult || null;
  const lastSyncError = version?.sarvamSyncMeta?.lastError || statusSummary?.lastSyncError || '';
  const mcpAuth = liveState?.mcpAuth || {};
  const expired = Boolean(mcpAuth.expired || mcpAuth.isExpired);

  let sarvamConnectionStatus = statusSummary?.sarvamConnectionStatus || 'connection_required';
  if (expired) sarvamConnectionStatus = 'expired';
  else if (mcpAuth.connected && liveState?.ok) sarvamConnectionStatus = 'connected';
  else if (liveState && !liveState.ok) sarvamConnectionStatus = 'error';

  let sarvamConnectionLabel = 'Sarvam Connection Required';
  if (sarvamConnectionStatus === 'connected') sarvamConnectionLabel = 'Connected';
  else if (sarvamConnectionStatus === 'expired') sarvamConnectionLabel = 'Token Expired — Reconnect';
  else if (sarvamConnectionStatus === 'error') sarvamConnectionLabel = 'Connection Error';

  let label = 'Saved Locally';
  let tone = 'amber';
  if (publishing) {
    label = 'Publishing';
    tone = 'indigo';
  } else if (syncing) {
    label = 'Syncing';
    tone = 'sky';
  } else if (isDirty || saving) {
    label = 'Unsaved Changes';
    tone = 'amber';
  } else if (lastPublishResult?.status === 'failed' && version?.lifecycleStatus !== 'live') {
    label = 'Publish Failed';
    tone = 'rose';
  } else if (version?.lifecycleStatus === 'live') {
    if (verifiedLive) {
      label = 'Live and Verified';
      tone = 'emerald';
    } else if (crmRuntimeConfigured) {
      label = 'CRM Runtime Ready — Call Readback Pending';
      tone = 'amber';
    } else if (deploymentReadbackVerified) {
      label = 'CRM Runtime Setup Required';
      tone = 'amber';
    } else {
      label = 'Live Unverified (Check Sarvam)';
      tone = 'amber';
    }
  } else if (version?.lifecycleStatus === 'tested' && version?.testReport?.passed) {
    label = 'Ready to Publish';
    tone = 'teal';
  } else if (version?.lifecycleStatus === 'committed') {
    label = 'Ready for Test';
    tone = 'indigo';
  } else if (version?.lifecycleStatus === 'synced_draft') {
    label = 'Synced to Sarvam Draft';
    tone = 'sky';
  } else if (lastSyncError) {
    label = 'Sync Failed';
    tone = 'rose';
  } else if (!version && verifiedLive) {
    label = 'Live and Verified';
    tone = 'emerald';
  }

  return {
    label,
    tone,
    crmDraftVersion: version
      ? `${version.label} (rev ${version.revision || 1})`
      : (statusSummary?.crmDraftVersion || 'None'),
    saveState: isDirty ? 'Unsaved Changes' : (persistence?.mode === 'offline' ? 'Storage Offline' : 'Saved Locally'),
    sarvamConnectionStatus,
    sarvamConnectionLabel,
    lastSyncedAt: version?.sarvamSyncMeta?.syncedAt || statusSummary?.lastSyncedAt || '',
    remoteDraftVersion: liveState?.mcpAgentInspection?.draftVersionNumber ?? version?.remoteDraftVersion ?? statusSummary?.remoteDraftVersion ?? null,
    latestCommittedVersion: liveState?.mcpAgentInspection?.latestCommittedVersion ?? version?.latestCommittedVersion ?? statusSummary?.latestCommittedVersion ?? actualLiveVer ?? null,
    actualLiveDeploymentVersion: actualLiveVer,
    deploymentReadbackVerified,
    verifiedLive,
    crmRuntimeConfigured,
    lastPublishResult,
    lastSyncError
  };
}

export const SARVAM_PUBLISH_STAGES = [
  { key: 'connect', label: 'Connect Account', helper: 'Sign in with Sarvam SSO' },
  { key: 'upload', label: 'Upload Draft', helper: 'Sync & verify on Sarvam' },
  { key: 'test', label: 'Test', helper: 'Verify committed version' },
  { key: 'ready', label: 'Ready to Publish', helper: 'Approved for +917971414478' },
  { key: 'live', label: 'Live', helper: 'Active on phone line' }
];

export function computeSarvamPublishProgress({ version, mcpAuth } = {}) {
  const lifecycle = version?.lifecycleStatus || 'local_draft';
  const accountExpired = Boolean(mcpAuth?.isExpired || mcpAuth?.expired);
  const accountConnected = Boolean(mcpAuth?.connected && !accountExpired);
  const sarvamAppVersion = Number(version?.sarvamAppVersion ?? version?.sarvamSyncMeta?.sarvamAppVersion ?? 0);
  const uploaded = ['synced_draft', 'committed', 'tested', 'live'].includes(lifecycle);
  const draftVerified = Boolean(version?.sarvamSyncMeta?.draftVerification?.verified);
  const committed = ['committed', 'tested', 'live'].includes(lifecycle) && sarvamAppVersion > 0;

  const report = version?.testReport || null;
  const totalChecks = Number(report?.total || 0);
  const passedChecks = Number(report?.passedCount || 0);
  const explicitFailed = report?.failed != null
    ? Number(report.failed)
    : Math.max(0, totalChecks - passedChecks);
  const localChecksPassed = Boolean(report?.passed) && explicitFailed === 0 && totalChecks > 0;
  const testedSarvamAppVersion = Number(report?.testedSarvamAppVersion || 0);

  const testedPostCommit =
    ['tested', 'live'].includes(lifecycle) &&
    localChecksPassed &&
    committed &&
    testedSarvamAppVersion === sarvamAppVersion;
  const readyToPublish = committed && testedPostCommit;
  const isLive = lifecycle === 'live';

  let currentKey = 'connect';
  let blockingStep = 'connect';
  let blockingReason = 'Connect your Sarvam Administrator account above to upload & commit updates.';

  if (isLive) {
    currentKey = 'live';
    blockingStep = '';
    blockingReason = '';
  } else if (!accountConnected && !committed) {
    currentKey = 'connect';
    blockingStep = 'connect';
    blockingReason = accountExpired
      ? 'Your Sarvam Administrator session expired. Click Reconnect above.'
      : 'Connect your Sarvam Administrator account above to upload this draft and commit a new Sarvam version.';
  } else if (!uploaded) {
    currentKey = 'upload';
    blockingStep = 'upload';
    blockingReason = localChecksPassed
      ? 'Local 8/8 checks passed! Next click "1. Upload Draft to Existing Agent" below.'
      : 'Click "1. Upload Draft to Existing Agent" below to push this script into your Sarvam draft.';
  } else if (!draftVerified && !committed) {
    currentKey = 'upload';
    blockingStep = 'verify_draft';
    blockingReason = 'Click "2. Verify Uploaded Draft" below to confirm your Sarvam draft matches before committing.';
  } else if (!committed) {
    currentKey = 'upload';
    blockingStep = 'commit';
    blockingReason = 'Click "3. Review & Approve Commit" below to lock this draft as a numbered Sarvam version.';
  } else if (!testedPostCommit) {
    currentKey = 'test';
    blockingStep = 'test_post_commit';
    blockingReason = `Click "Verify Committed v${sarvamAppVersion} (Run All 8 Checks)" above to test the committed Sarvam version before Go Live.`;
  } else {
    currentKey = 'ready';
    blockingStep = '';
    blockingReason = '';
  }

  return {
    currentKey,
    blockingStep,
    blockingReason,
    sarvamAppVersion: sarvamAppVersion > 0 ? sarvamAppVersion : null,
    accountConnected,
    accountExpired,
    uploaded,
    draftVerified,
    committed,
    localChecksPassed,
    testedPostCommit,
    readyToPublish,
    isLive,
    stages: [
      { key: 'connect', label: 'Connect Account', done: accountConnected || isLive, active: currentKey === 'connect', expired: accountExpired },
      { key: 'upload', label: 'Upload & Commit Draft', done: uploaded && draftVerified && committed, active: currentKey === 'upload' },
      { key: 'test', label: 'Verify Committed Version', done: testedPostCommit, active: currentKey === 'test' },
      { key: 'ready', label: 'Ready to Publish', done: readyToPublish, active: currentKey === 'ready' },
      { key: 'live', label: 'Live', done: isLive, active: currentKey === 'live' }
    ]
  };
}

export const SIMPLE_KB_CATEGORIES = [
  { value: 'location', label: 'Location', hint: 'Distance, roads, Udaipur & nearby landmarks' },
  { value: 'project_overview', label: 'Project Overview', hint: 'Farmhouse concept, layout, gated campus' },
  { value: 'amenities', label: 'Amenities', hint: 'Clubhouse, security, power, water, roads' },
  { value: 'pricing', label: 'Pricing', hint: 'Rates, payment plans, booking amounts' },
  { value: 'availability', label: 'Availability', hint: 'Available plots, plot sizes, inventory' },
  { value: 'legal_documents', label: 'Legal Documents', hint: 'RERA, CLU, registry, title approvals' },
  { value: 'site_visits', label: 'Site Visits', hint: 'Visit timings, cab/coordinator details' },
  { value: 'common_questions', label: 'Common Questions', hint: 'Frequently asked customer questions' }
];

const LEGACY_CATEGORY_MAP = {
  approvals: 'legal_documents',
  objections: 'common_questions',
  general: 'project_overview'
};

export function normalizeKbCategory(raw) {
  const clean = String(raw || 'project_overview').toLowerCase().trim();
  return LEGACY_CATEGORY_MAP[clean] || clean;
}

export function getKbCategoryLabel(raw) {
  const normalized = normalizeKbCategory(raw);
  const found = SIMPLE_KB_CATEGORIES.find((c) => c.value === normalized);
  return found?.label || normalized.replace(/_/g, ' ');
}

export const SIMPLE_KB_STATUS = {
  verified: {
    label: 'Approved for Calls',
    tone: 'emerald',
    description: 'AI can confidently share this on live calls.'
  },
  unverified: {
    label: 'Needs Review',
    tone: 'amber',
    description: 'Not yet approved — AI will offer a human callback instead.'
  },
  disputed: {
    label: 'Do Not Use',
    tone: 'rose',
    description: 'Outdated or incorrect — blocked from AI answers.'
  },
  quarantined: {
    label: 'Hidden Technical Text',
    tone: 'slate',
    description: 'Invalid code/workflow line filtered out so customers never hear it.'
  }
};

export function formatHumanDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (!s) return 'Not available';
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  if (mins === 0) return `${rem} ${rem === 1 ? 'second' : 'seconds'}`;
  if (rem === 0) return `${mins} ${mins === 1 ? 'minute' : 'minutes'}`;
  return `${mins} ${mins === 1 ? 'minute' : 'minutes'} ${rem} ${rem === 1 ? 'second' : 'seconds'}`;
}

export function formatLeadStatusLabel(value) {
  const key = String(value || '').toUpperCase().trim();
  const map = {
    HOT: 'Highly Interested',
    WARM: 'Interested',
    COLD: 'Not Interested Yet',
    UNKNOWN: 'Not Assessed',
    NEEDS_HUMAN: 'Human Assistance Needed',
    CALLBACK_REQUESTED: 'Callback Requested',
    SITE_VISIT_INTERESTED: 'Site Visit Requested',
    SITE_VISIT_SCHEDULED: 'Site Visit Planned',
    NOT_INTERESTED: 'Not Interested',
    DO_NOT_CALL: 'Do Not Call',
    NEW: 'New Enquiry'
  };
  return map[key] || (key ? key.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : 'Not Assessed');
}

export function formatChannelLabel(channel) {
  const key = String(channel || '').toLowerCase().trim();
  const map = {
    samvaad_inbound: 'Incoming',
    samvaad_outbound: 'Outgoing',
    browser_mic: 'Browser Test',
    imported_transcript: 'Imported Conversation',
    web_widget: 'Website Enquiry'
  };
  return map[key] || 'Phone Call';
}

export function formatRecordingReason(rec) {
  if (!rec) return 'Transcript saved without audio file';
  if (rec.status === 'stored') return 'Recording ready';
  if (rec.status === 'blocked_no_consent') return 'Recording skipped — recording consent was not confirmed';
  if (rec.status === 'no_audio') return 'Transcript only — no audio file stored';
  if (rec.status === 'failed') return rec.reason || 'Audio could not be retrieved';
  return rec.reason || 'Transcript only — no audio file stored';
}

export function formatAutomationState(state) {
  const key = String(state || '').toLowerCase().trim();
  const map = {
    workflow_completed: 'Completed',
    callback_verified: 'Completed',
    workflow_started: 'Started',
    request_received: 'Request Received',
    n8n_starting_up: 'Automation Server Starting Up',
    result_unverified: 'Connected, Result Unverified',
    unreachable: 'Not Reachable',
    disabled: 'Paused',
    paused: 'Paused'
  };
  return map[key] || 'Not Verified';
}

export function formatRoleLabel(role) {
  const key = String(role || '').toLowerCase().trim();
  if (key === 'admin' || key === 'super_admin') return 'Super Admin';
  if (key === 'manager') return 'Manager';
  return 'Sales Executive';
}

export function formatAppointmentStatus(status) {
  const key = String(status || '').toLowerCase().trim();
  const map = {
    requested: 'Waiting for Confirmation',
    needs_confirmation: 'Date Needs Confirmation',
    pending_verification: 'Waiting for Confirmation',
    confirmed: 'Confirmed',
    rescheduled: 'Rescheduled',
    completed: 'Completed',
    cancelled: 'Cancelled'
  };
  return map[key] || 'Waiting for Confirmation';
}

export function formatCampaignStatus(status) {
  const key = String(status || '').toLowerCase().trim();
  const map = {
    draft: 'Saved Draft',
    scheduled: 'Scheduled',
    running: 'Calling in Progress',
    paused: 'Paused',
    completed: 'Finished',
    failed: 'Needs Attention',
    cancelled: 'Cancelled'
  };
  return map[key] || 'Saved Draft';
}

export function formatQueueItemStatus(status) {
  const key = String(status || '').toLowerCase().trim();
  const map = {
    queued: 'Ready to Call',
    in_progress: 'Calling Now',
    completed: 'Called',
    failed: 'Could Not Connect',
    blocked_dnc: 'Skipped (Do Not Call)',
    blocked_no_consent: 'Skipped (Consent Needed)',
    blocked_invalid_phone: 'Blocked (Missing / Invalid Phone)',
    blocked_no_telephony: 'Waiting for Calling Connection',
    cancelled: 'Cancelled'
  };
  return map[key] || status;
}

export function formatCallOutcomeLabel(call = {}, lead = null) {
  if (call?.transferRequested) {
    if (call.transferStatus === 'connected_to_executive') return 'Transferred · Connected';
    if (['no_answer', 'failed', 'callback_required'].includes(call.transferStatus)) {
      return 'Transferred · Callback Needed';
    }
    if (call.transferStatus === 'requested' || call.transferStatus === 'transfer_attempted') {
      return 'Transferred · Attempted';
    }
    return 'Transferred · Not Confirmed';
  }
  const status = String(call?.status || '').toLowerCase();
  const cls = String(call?.interestClassification || call?.classification || lead?.classification || '').toUpperCase();
  if (cls === 'DO_NOT_CALL') return 'Requested Do Not Call';
  if (cls === 'NOT_INTERESTED') return 'Not Interested';
  if (cls === 'NEEDS_HUMAN' || lead?.leadStatus === 'CALLBACK_REQUESTED') return 'Human Assistance Needed';
  if (lead?.siteVisitRequested) return 'Site Visit Discussed';
  if (cls === 'HOT') return 'Highly Interested';
  if (cls === 'WARM') return 'Interested';
  if (status === 'completed' || status === 'ended') return 'Completed';
  if (status === 'no_answer' || status === 'missed' || status === 'unanswered') return 'No Answer';
  if (status === 'busy') return 'Line Busy';
  if (status === 'failed' || status === 'error') return 'Could Not Connect';
  if (status === 'active' || status === 'in_progress') return 'In Progress';
  if (status === 'queued') return 'Dial Initiated';
  return 'Completed';
}

export function maskPhoneDisplay(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return 'Not available';
  if (clean.includes('*')) return clean;
  if (clean.length <= 4) return '****';
  return `${clean.slice(0, Math.min(4, clean.length - 4))}****${clean.slice(-4)}`;
}

/**
 * Translates backend / Sarvam errors into clear, calm business language
 * while keeping real technical diagnostics only inside `technicalDetail` (Admin Only).
 */
export function humanizeError(err) {
  const rawMessage = typeof err === 'string' ? err : err?.message || 'Something went wrong.';
  const code = String(err?.code || err?.payload?.code || '').toUpperCase();
  const status = Number(err?.status || 0);
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes('no redirect_uri may be registered') ||
    (lower.includes('redirect_uri') && lower.includes('allow-list'))
  ) {
    return {
      title: 'Sarvam OAuth callback needs allowlisting',
      message: 'Sarvam rejected the production sign-in callback before login. No agent or phone deployment was changed.',
      actionHint: 'Ask Sarvam to allowlist the exact callback URI shown in Technical Details, then reconnect the correct workspace.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'SARVAM_OAUTH_EXPIRED' || err?.payload?.expired) {
    return {
      title: 'Sarvam login session expired',
      message: 'Your 24-hour Sarvam connection expired. Your local draft and live phone line (+917971414478) remain safe and untouched.',
      actionHint: 'Click "Connect Sarvam Account" to sign in again with Sarvam SSO and continue.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'WORKSPACE_MISMATCH' || err?.payload?.workspaceMismatch || lower.includes('was not found in this workspace')) {
    return {
      title: 'Wrong Sarvam workspace or agent missing',
      message: 'The signed-in Sarvam account does not see Bambora Farms Sales Agent. M2W Realty stopped safely without creating another agent.',
      actionHint: 'Click "Connect Sarvam Account" and approve using your Bambora Farms Sarvam workspace, then verify again.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'PAID_SARVAM_EVAL_APPROVAL_REQUIRED' || code === 'SARVAM_PAID_EVAL_APPROVAL_REQUIRED') {
    return {
      title: 'Credit confirmation required for Sarvam Cloud Evals',
      message: 'Running Sarvam Cloud Evals uses paid Sarvam account credits.',
      actionHint: 'Review the confirmation box and explicitly approve Sarvam Cloud Evals before running them.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'EXPLICIT_COMMIT_APPROVAL_REQUIRED' || code === 'SARVAM_COMMIT_APPROVAL_REQUIRED') {
    return {
      title: 'Approval needed before committing new version',
      message: 'Please review the verified draft summary on Sarvam before committing a new version number.',
      actionHint: 'Click "Review & Approve Commit" after verifying the uploaded draft.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'CONCURRENT_EDIT_CONFLICT') {
    return {
      title: 'Draft updated in another session',
      message: rawMessage || 'Another administrator modified this draft. Reload the latest revision before saving or syncing so no changes are lost.',
      actionHint: 'Click Reload Latest Draft to review the newer revision.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'UNSAVED_CHANGES_BLOCK_PUBLISH' || code === 'UNSAVED_CHANGES_BLOCK_SYNC') {
    return {
      title: 'Unsaved edits must be saved first',
      message: rawMessage || 'Save your edits locally in the CRM before syncing to Sarvam or publishing live.',
      actionHint: 'Click "Save Draft" first, then retry.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'PERSISTENCE_UNAVAILABLE') {
    return {
      title: 'Reliable script backup storage unavailable',
      message: rawMessage || 'The backend could not verify durable backup/audit storage, so this change was blocked to protect your script revisions.',
      actionHint: 'Check server storage & MongoDB connection health before retrying.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'OVERWRITE_CONFIRMATION_REQUIRED') {
    return {
      title: 'Existing CRM draft detected',
      message: rawMessage || 'Review the side-by-side comparison and confirm whether to overwrite the existing CRM draft or import as a new draft.',
      actionHint: 'Choose "Overwrite Current Draft" or "Import as New Draft" in the comparison modal.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'REMOTE_DRAFT_CONFLICT') {
    return {
      title: 'Remote Sarvam draft changed outside CRM',
      message: rawMessage || 'The Sarvam draft was modified externally after your last CRM import/sync.',
      actionHint: 'Import & compare remote changes first, or confirm overwriting the remote draft.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'PRONUNCIATION_RULE_VIOLATION') {
    return {
      title: 'Brand pronunciation rule violated',
      message: rawMessage || 'Keep "M2W Realty = एम टू डब्ल्यू रियल्टी" and never use "एम दो डब्ल्यू".',
      actionHint: 'Replace "एम दो डब्ल्यू" with "एम टू डब्ल्यू रियल्टी" and save again.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'SARVAM_UNSUPPORTED_OPERATION') {
    return {
      title: 'Unsupported Operation in current Sarvam workspace',
      message: rawMessage || 'Sarvam reported that this authoring operation or include field is not enabled for this workspace.',
      actionHint: 'Review the diagnostic message — CRM kept your local draft safe without faking success.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'SARVAM_SSO_REQUIRED' || code === 'SARVAM_CONNECTION_REQUIRED' || err?.payload?.requiresSarvamSso || lower.includes('sso') || lower.includes('access token') || (status === 401 && lower.includes('sarvam'))) {
    return {
      title: 'Sarvam Connection Required',
      message: 'Your draft changes are saved safely in M2W Realty, and live callers on +917971414478 remain untouched until your Sarvam administrator account is connected.',
      actionHint: 'Click "Connect Sarvam Account" right here to authorize M2W Realty with Sarvam OAuth 2.1.',
      technicalDetail: rawMessage
    };
  }

  if (lower.includes('samvaad_api_key') || lower.includes('x-api-key') || lower.includes('voice agents api key') || lower.includes('api authentication failed')) {
    return {
      title: 'AI Calling Connection Needs Attention',
      message: 'Your draft and AI chats work normally, but the calling service authentication needs attention.',
      actionHint: 'Ask your Super Admin to verify the AI calling connection in System Health.',
      technicalDetail: rawMessage
    };
  }

  if (lower.includes('webhook not reachable') || lower.includes('n8n webhook') || lower.includes('automation webhook')) {
    return {
      title: 'Automatic Follow-up Needs Setup',
      message: 'Call records and leads are saved safely in your CRM, but the background follow-up automation is not connected yet.',
      actionHint: 'Open Automations or ask your Super Admin to enable the follow-up workflow.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'UNCOMMITTED_SCRIPT_VERSION' || lower.includes('commit a real sarvam') || lower.includes('uncommitted') || lower.includes('sarvam draft not committed')) {
    return {
      title: 'Changes Not Published',
      message: 'You can test this draft safely here first, then publish it so customers hear your updated script on phone calls.',
      actionHint: 'Go to "Test & Publish" to complete the checks and click "Publish Changes".',
      technicalDetail: rawMessage
    };
  }

  if (lower.includes('all 8 automated tests') || lower.includes('8 quality') || lower.includes('must pass')) {
    return {
      title: 'Please finish checking your AI first',
      message: 'For customer safety, every new version must pass the 8 quick quality checks before going live.',
      actionHint: 'Open "Test & Publish" and click "Run All 8 Checks".',
      technicalDetail: rawMessage
    };
  }

  if (code === 'TECHNICAL_CLAIM_BLOCKED' || lower.includes('technical or workflow content') || lower.includes('cannot be approved for customers')) {
    return {
      title: 'Technical text blocked from customer calls',
      message: 'This line looks like system setup or code text instead of real property information, so M2W Realty protected customers from hearing it.',
      actionHint: 'Replace it with verified property details in plain customer language.',
      technicalDetail: rawMessage
    };
  }

  if (status === 403 || lower.includes('only authorised') || lower.includes('administrator') || lower.includes('role')) {
    return {
      title: 'Permission required for this action',
      message: 'Your draft changes are saved locally, but this approval or publishing step is restricted to Sales Managers or Administrators.',
      actionHint: 'Ask your Manager or Admin to review and approve.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'MONGODB_UNREACHABLE' || lower.includes('local json fallback') || err?.payload?.errorCategory) {
    return {
      title: 'Customer Data Storage Issue',
      message: rawMessage || 'Primary cloud database is temporarily unavailable; your records are being saved in local backup storage.',
      actionHint: err?.payload?.actionHint || 'Open System Health to check cloud database status.',
      technicalDetail: err?.payload?.detail || rawMessage
    };
  }

  if (code === 'DUPLICATE_OUTBOUND_CALL_PREVENTED') {
    return {
      title: 'Duplicate Outbound Call Prevented',
      message: rawMessage || 'An outbound call to this customer is already in progress.',
      actionHint: 'Wait for the active call attempt to complete or click Check Call Result before redialing.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'CRM_SCRIPT_RUNTIME_NOT_VERIFIED') {
    const runtimeStatus = err?.payload?.crmScriptRuntime?.status || '';
    const needsTunnel = runtimeStatus === 'configuration_required' || lower.includes('public_webhook_base_url') || lower.includes('https tunnel');
    return {
      title: needsTunnel ? 'Public HTTPS URL Required for Outbound Calls' : 'CRM Script Runtime Verification Required',
      message: rawMessage || 'Outbound calls require Sarvam cloud to verify the published CRM on_start runtime over HTTPS.',
      actionHint: needsTunnel
        ? 'Expose port 4000 via an HTTPS tunnel (e.g. cloudflared tunnel --url http://127.0.0.1:4000), set PUBLIC_WEBHOOK_BASE_URL=https://... in server/.env, restart the server, and verify CRM runtime setup before dialing.'
        : 'Publish/configure the CRM on_start runtime on the active Sarvam deployment in System Health / Agents, then retry.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'CALL_TRANSFER_NOT_READY_ON_TARGET') {
    return {
      title: 'Call Forwarding Not Ready on Sarvam',
      message: rawMessage || 'Call forwarding is enabled but the Sarvam version to go live cannot execute it.',
      actionHint: 'Open Human Call Transfer, sync it to the Sarvam draft, then Publish Changes again.',
      technicalDetail: rawMessage
    };
  }

  if (
    code === 'CRM_SCRIPT_NOT_PUBLISHED' ||
    code === 'CRM_SCRIPT_NOT_CURRENT' ||
    code === 'CRM_SCRIPT_REVISION_INVALID' ||
    code === 'CRM_SCRIPT_RUNTIME_STALE' ||
    code === 'CRM_SCRIPT_CHECKSUM_MISMATCH' ||
    code === 'APP_VERSION_NOT_ACTIVE'
  ) {
    return {
      title: 'Published Script Runtime Mismatch',
      message: rawMessage || 'The selected CRM script version does not match the active verified Sarvam deployment.',
      actionHint: 'Verify your live script version in AI Assistant -> Test & Publish and check System Health before dialing.',
      technicalDetail: rawMessage
    };
  }

  if (code === 'SARVAM_OUTBOUND_FAILED') {
    return {
      title: 'Sarvam Rejected Outbound Call Request',
      message: rawMessage || 'Sarvam Instant Outbound API rejected the call request.',
      actionHint: 'Check the diagnostic details below and verify your Sarvam workspace connection, phone endpoint, and app version.',
      technicalDetail: rawMessage
    };
  }

  if (lower.includes('deployment id mismatch') || lower.includes('sarvam')) {
    return {
      title: 'Could not reach the phone calling server',
      message: 'The phone system did not confirm this update yet. Nothing on your live number (+917971414478) was changed.',
      actionHint: 'Wait a moment and try again, or ask your Administrator to inspect connection status.',
      technicalDetail: rawMessage
    };
  }

  if (
    err?.isBackendUnreachable ||
    code === 'BACKEND_UNREACHABLE' ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('unable to reach m2w realty server') ||
    /^request failed \(50[0234]\)$/i.test(rawMessage.trim())
  ) {
    return {
      title: 'Unable to reach M2W Realty server',
      message: 'The server could not respond right now. Your recent unsaved edits are still visible on this screen.',
      actionHint: 'Check your connection and retry in a few seconds.',
      technicalDetail: rawMessage
    };
  }

  return {
    title: 'Could not complete that action',
    message: rawMessage.replace(/`+/g, ''),
    actionHint: 'Review the highlighted fields and try again.',
    technicalDetail: rawMessage
  };
}

export const SARVAM_OAUTH_CHANNEL = 'm2w-sarvam-oauth';

/**
 * Reads and clears ?sarvam_oauth=connected|error from the URL on callback redirect,
 * broadcasts completion to the opener tab if opened via popup, and returns an event object.
 */
export function consumeSarvamOAuthQuerySignal() {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const status = url.searchParams.get('sarvam_oauth');
  if (!status) return null;

  const reason = url.searchParams.get('reason') || '';
  url.searchParams.delete('sarvam_oauth');
  url.searchParams.delete('reason');
  const nextUrl = `${url.pathname}${url.searchParams.toString() ? `?${url.searchParams.toString()}` : ''}${url.hash}`;
  window.history.replaceState({}, document.title, nextUrl);

  const payload = {
    type: 'sarvam_oauth_complete',
    ok: status === 'connected',
    reason
  };

  try {
    if ('BroadcastChannel' in window) {
      const ch = new BroadcastChannel(SARVAM_OAUTH_CHANNEL);
      ch.postMessage(payload);
      ch.close();
    }
  } catch {
    // Ignore BroadcastChannel errors in restricted browsers
  }

  return payload;
}

export const TRANSFER_STATUS_META = {
  requested: {
    label: 'Transfer Requested',
    tone: 'amber',
    summary: 'Customer asked to speak with a senior human advisor.'
  },
  transfer_attempted: {
    label: 'Transfer Attempted',
    tone: 'blue',
    summary: 'AI handed the phone call over to your senior executive line.'
  },
  connected_to_executive: {
    label: 'Connected to Executive',
    tone: 'emerald',
    summary: 'Phone records confirm an executive answered the transferred call.'
  },
  no_answer: {
    label: 'No Answer — Callback Needed',
    tone: 'rose',
    summary: 'Executive phone did not answer. Team follow-up callback is required.'
  },
  failed: {
    label: 'Transfer Could Not Connect',
    tone: 'rose',
    summary: 'Phone forwarding could not connect. Team follow-up callback is required.'
  },
  callback_required: {
    label: 'Callback Required',
    tone: 'amber',
    summary: 'Queued for a priority callback by a human advisor.'
  },
  status_not_confirmed: {
    label: 'Not Confirmed',
    tone: 'amber',
    summary: 'AI ended to transfer, but telephony records did not confirm whether an executive answered.'
  }
};

export function formatTransferStatusLabel(status) {
  const key = String(status || '').toLowerCase().trim();
  return TRANSFER_STATUS_META[key]?.label || 'Not Confirmed';
}

export const HUMAN_TRANSFER_TRIGGER_ITEMS = [
  { id: 'explicit_request', label: 'Customer asks to speak with a human advisor' },
  { id: 'pricing_legal_negotiation', label: 'Customer asks for verified pricing, discounts, or legal/RERA details' },
  { id: 'ready_site_visit', label: 'Customer wants immediate site visit or booking confirmation' },
  { id: 'ai_unable_to_answer', label: 'AI is unsure or cannot answer safely' }
];

export const UNANSWERED_TRANSFER_CHOICES = [
  { value: 'callback_task_and_notify', label: 'Create Urgent Callback Task & Alert Team' },
  { value: 'log_preferred_slot', label: 'Ask Caller for Convenient Time & Log Callback' },
  { value: 'polite_close', label: 'Polite Apology & Standard CRM Queue' }
];

export const CALLBACK_OPTION_CHOICES = [
  { value: 'offer_human_callback', label: 'Offer Human Callback Without Inventing Exact Timing' },
  { value: 'collect_preferred_time', label: 'Ask Caller Preferred Time Window' },
  { value: 'notify_team_immediately', label: 'Priority Callback + Immediate Team Notification' }
];

export const DEFAULT_VOICE_SPEAKERS = [
  { id: 'simran_enhi_customer', internalId: '01a0cf17-12bd-7de3-9df0-f607db604d52', label: 'Simran — Hinglish Support (Warm & Natural, Recommended)', style: 'enhi_customer', recommended: true },
  { id: 'simran_hi_conversation', internalId: '01a0cf16-c253-72de-a0e3-d99c8127a4bd', label: 'Simran — Hindi Conversational', style: 'hi_conversation' },
  { id: 'ritu_hi_sales', internalId: '01a0cf16-dd5f-77fa-8a45-4a6c01663eb1', label: 'Ritu — Hindi Sales Agent', style: 'hi_sales' },
  { id: 'kavya_hi_conversational', internalId: '01a0cf17-17b8-7952-ab5c-ed9ea97a6925', label: 'Kavya — Hindi Conversational', style: 'hi_conversational' }
];

/**
 * Normalizes `/api/agents/voices` catalog responses whether `models` is an array of
 * `{ model, speakers }` objects or a legacy `{ [model]: speakers[] }` map.
 */
export function normalizeVoiceModelsCatalog(catalog) {
  const rawModels = catalog?.models ?? catalog?.byModel ?? catalog;
  if (Array.isArray(rawModels)) {
    return rawModels
      .filter((item) => item && typeof item.model === 'string')
      .map((item) => ({
        model: item.model,
        label: item.label || item.model,
        recommended: Boolean(item.recommended),
        capabilities: item.capabilities || null,
        speakers: Array.isArray(item.speakers) ? item.speakers : []
      }));
  }
  if (rawModels && typeof rawModels === 'object') {
    return Object.entries(rawModels)
      .filter(([, speakers]) => Array.isArray(speakers))
      .map(([model, speakers]) => ({ model, label: model, recommended: model === 'bulbul:v4-flash', capabilities: null, speakers }));
  }
  return [];
}

export const ANALYSIS_STATUS_META = {
  'Summary Ready': {
    label: 'Summary Ready',
    tone: 'emerald',
    description: 'AI call summary and customer property requirements extracted.'
  },
  'Pending Transcript': {
    label: 'Pending Transcript',
    tone: 'amber',
    description: 'Waiting for final transcript from telephony before AI summary runs.'
  },
  Processing: {
    label: 'Processing',
    tone: 'sky',
    description: 'Generating AI call summary and lead details...'
  },
  'Analysis Failed': {
    label: 'Analysis Failed',
    tone: 'rose',
    description: 'Summary generation failed. Retry from Call Details using Regenerate Summary.'
  },
  'Transcript Unavailable': {
    label: 'Transcript Unavailable',
    tone: 'slate',
    description: 'No usable conversation transcript was produced on this call.'
  }
};

export function formatAnalysisStatusMeta(status) {
  return ANALYSIS_STATUS_META[status] || {
    label: status || 'Pending Summary',
    tone: 'slate',
    description: 'Summary status not recorded yet.'
  };
}

export const SENTIMENT_META = {
  Positive: { label: 'Positive', tone: 'emerald' },
  Neutral: { label: 'Neutral', tone: 'slate' },
  Skeptical: { label: 'Skeptical', tone: 'amber' },
  Concerned: { label: 'Concerned', tone: 'amber' },
  Negative: { label: 'Negative', tone: 'rose' },
  Unavailable: { label: 'Unavailable', tone: 'slate' }
};

export function formatSentimentMeta(sentiment) {
  return SENTIMENT_META[sentiment] || SENTIMENT_META.Unavailable;
}

const BUYING_PURPOSE_LABELS = {
  weekend_home: 'Weekend / Holiday Home',
  investment: 'Investment',
  farming: 'Farming / Agriculture',
  retirement: 'Retirement Living',
  both: 'Weekend Home + Investment',
  resale: 'Resale',
  other: 'Other',
  not_discussed: 'Not discussed'
};

export function formatBuyingPurposeLabel(purpose) {
  return BUYING_PURPOSE_LABELS[String(purpose || 'not_discussed').toLowerCase()] || 'Not discussed';
}
