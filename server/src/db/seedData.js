import { SYSTEM_PROMPT } from '../prompt.js';
import { cloneDefaultPronunciations } from '../utils/pronunciations.js';

const nowIso = () => new Date().toISOString();

export function createSeedData(config) {
  const ts = nowIso();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();

  const seed = {
    users: [],
    customers: [],
    transcripts: [],
    recordings: [],
    agentMemories: [],
    callEvents: [],
    promptProposals: [],
    transfers: [],
    scriptVersions: [
      {
        versionId: 'ver-bambora-v2',
        agentId: 'agent-bambora-sales',
        versionNumber: 2,
        label: 'v2 (Sarvam Live Baseline)',
        sarvamAppId: config?.samvaadExpectedAppId || 'm2wRealtyag-7f5317ef-b9aa',
        sarvamAppVersion: config?.sarvamAppVersion || 2,
        sarvamDeploymentId: config?.samvaadExpectedDeploymentId || 'M2W-Bambora-4b37214a-9912',
        lifecycleStatus: 'live',
        sourceImport: {
          filename: '',
          fileType: 'baseline',
          rawText: SYSTEM_PROMPT,
          importedAt: twoDaysAgo,
          parserUsed: 'system_seed',
          byteSize: Buffer.byteLength(SYSTEM_PROMPT, 'utf8')
        },
        extractedSections: {
          inboundGreeting: 'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?',
          outboundGreeting: 'Namaste ji, M2W Realty se baat kar rahi hoon. Aapne Bambora Farms mein interest dikhaya tha. Kya abhi do minute baat kar sakte hain?',
          salesPitch: 'Bambora Farms ek peaceful countryside farmhouse aur farm-plot destination hai jise M2W Realty manage karti hai. Aapki zaroorat samajh kar main ya humari senior team aapko sahi details aur site visit coordination share kar sakti hai.',
          discoveryQuestions: [
            'Aap farmhouse weekend stay, family lifestyle, ya investment ke liye dekh rahe hain?',
            'Aapka budget range aur lene ka timeline lagbhag kya rahega?'
          ],
          objectionHandling: [
            'Customer agar price, size, RERA/approvals ya exact discount maange jo verified record mein na ho, toh politely acknowledge karein aur senior executive callback ya live human transfer offer karein — koi detail guess na karein.'
          ],
          faqs: [],
          handoffConditions: [
            'Customer asks for exact pricing, legal/RERA documents, discounts, or site visit confirmation',
            'Customer requests a senior advisor or expresses do-not-call'
          ],
          closing: 'Dhanyavaad ji, aapse baat karke bahut accha laga. Humari M2W Realty team jald hi aapse sampark karegi.',
          candidateClaims: []
        },
        editedConfig: {
          name: 'Bambora Farms Sales Agent',
          role: 'Senior Female Real Estate Sales Executive',
          primaryLanguage: 'hi-IN',
          ttsModel: config?.sarvamTtsModel || 'bulbul:v4-flash',
          voice: config?.sarvamTtsSpeaker || 'simran_enhi_customer',
          sarvamVoiceInternalId: '01a0cf17-12bd-7de3-9df0-f607db604d52',
          voicePace: 1.03,
          voicePitch: 0,
          voiceLoudness: 1.0,
          interruptionEnabled: true,
          interruptionSensitivity: 'medium',
          silenceDetectionMs: 850,
          minSpeechDurationMs: 180,
          silenceNudgeMessages: [
            'Ji, kya aap meri aawaz sun pa rahe hain?',
            'Aap aaram se bataiye, main sun rahi hoon — kya Bambora Farms ke baare mein koi khaas sawaal hai?',
            'Lagta hai call par network break ho raha hai. Koi baat nahi, main M2W Realty se baad mein connect karva dungi. Namaste.'
          ],
          inboundGreeting: 'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?',
          outboundGreeting: 'Namaste ji, M2W Realty se baat kar rahi hoon. Aapne Bambora Farms mein interest dikhaya tha. Kya abhi do minute baat kar sakte hain?',
          systemPrompt: SYSTEM_PROMPT,
          objectives: [
            'Represent M2W Realty warmly without unsolicited AI disclaimers (answer honestly if asked; never claim to be human)',
            'Ask permission before continuing an outbound call',
            'Identify purpose (weekend farmhouse, family lifestyle, or investment)',
            'Understand location preference and budget range',
            'Identify purchase timeline and preferred property type',
            'Share only verified project details; flag unverified items for human follow-up',
            'Record site visit request without falsely marking it confirmed',
            'Request explicit WhatsApp consent before noting WhatsApp follow-up'
          ],
          knowledgeNotes: 'Project Name: Bambora Farms\nLocation: The exact project location must be taken from approved CRM property information. Do not describe Bambora Farms as near Udaipur.\nProperty Types: Countryside farmhouse and farm-plot destination\nAmenities: Describe amenities only when approved in the CRM (always identify proposed facilities as proposed)\nVerified Pricing Details: Exact pricing depends on plot size and current availability; quote pricing only when it exists as a current approved CRM fact',
          salesPitch: '',
          discoveryQuestions: [],
          objectionHandling: [],
          handoffConditions: [],
          closing: 'Dhanyavaad! M2W Realty se judne ke liye shukriya.',
          onStartToolEnabled: true,
          onEndWebhookEnabled: true,
          pronunciations: cloneDefaultPronunciations()
        },
        linkedProposalIds: [],
        testReport: { passed: false, total: 0, passedCount: 0, runAt: '', mode: '', sarvamEvalSuiteId: '', sarvamEvalRunId: '', results: [] },
        sarvamSyncMeta: {
          syncedAt: twoDaysAgo,
          committedAt: twoDaysAgo,
          deployedAt: twoDaysAgo,
          rolledBackAt: '',
          channel: 'sarvam_dashboard_baseline',
          authStatus: 'verified_deployment_v2',
          lastError: '',
          authoringBundle: null
        },
        createdBy: 'System',
        approvedBy: 'Verified Deployment',
        approvedAt: twoDaysAgo,
        commitNotes: 'Baseline live v2 deployed on +917971414478 (M2W-Bambora-4b37214a-9912).',
        rollbackFromVersionId: '',
        createdAt: twoDaysAgo,
        updatedAt: ts
      }
    ],
    agents: [
      {
        agentId: 'agent-bambora-sales',
        name: 'Bambora Farms Sales Agent',
        business: 'M2W Realty',
        role: 'Senior Female Real Estate Sales Executive',
        languages: ['Hindi', 'English', 'Hinglish'],
        primaryLanguage: 'hi-IN',
        ttsModel: config?.sarvamTtsModel || 'bulbul:v4-flash',
        voice: config?.sarvamTtsSpeaker || 'simran_enhi_customer',
        sarvamVoiceInternalId: '01a0cf17-12bd-7de3-9df0-f607db604d52',
        voicePace: 1.03,
        voicePitch: 0,
        voiceLoudness: 1.0,
        interruptionEnabled: true,
        interruptionSensitivity: 'medium',
        silenceDetectionMs: 850,
        minSpeechDurationMs: 180,
        silenceNudgeMessages: [
          'Ji, kya aap meri aawaz sun pa rahe hain?',
          'Aap aaram se bataiye, main sun rahi hoon — kya Bambora Farms ke baare mein koi khaas sawaal hai?',
          'Lagta hai call par network break ho raha hai. Koi baat nahi, main M2W Realty se baad mein connect karva dungi. Namaste.'
        ],
        inboundGreeting: 'Namaste ji, M2W Realty mein aapka swagat hai. Bataiye, Bambora Farms ke baare mein aap kya jaanna chahenge?',
        outboundGreeting: 'Namaste ji, M2W Realty se baat kar rahi hoon. Aapne Bambora Farms mein interest dikhaya tha. Kya abhi do minute baat kar sakte hain?',
        systemPrompt: SYSTEM_PROMPT,
        objectives: [
          'Represent M2W Realty warmly without unsolicited AI disclaimers (answer honestly if asked; never claim to be human)',
          'Ask permission before continuing an outbound call',
          'Identify purpose (weekend farmhouse, family lifestyle, or investment)',
          'Understand location preference and budget range',
          'Identify purchase timeline and preferred property type',
          'Share only verified project details; flag unverified items for human follow-up',
          'Record site visit request without falsely marking it confirmed',
          'Request explicit WhatsApp consent before noting WhatsApp follow-up'
        ],
        knowledgeNotes: 'Project Name: Bambora Farms\nLocation: The exact project location must be taken from approved CRM property information. Do not describe Bambora Farms as near Udaipur.\nProperty Types: Countryside farmhouse and farm-plot destination\nAmenities: Describe amenities only when approved in the CRM (always identify proposed facilities as proposed)\nVerified Pricing Details: Exact pricing depends on plot size and current availability; quote pricing only when it exists as a current approved CRM fact',
        maxDurationSeconds: 420,
        silenceTimeoutSeconds: 12,
        maxSilencePrompts: 2,
        transferFallbackBehavior: 'schedule_callback',
        fallbackPhone: '',
        humanTransferConfig: {
          enabled: false,
          triggers: [
            'explicit_request',
            'pricing_legal_negotiation',
            'ready_site_visit',
            'ai_unable_to_answer'
          ],
          destinationType: 'phone',
          executiveName: 'M2W Senior Sales Executive',
          executivePhone: '',
          availabilityHours: '09:30 - 19:00 IST (Mon-Sun)',
          unansweredBehavior: 'callback_task_and_notify',
          callbackOption: 'offer_human_callback',
          transferMode: 'blind',
          sarvamSyncStatus: 'not_synced',
          sarvamDraftVerified: false,
          sarvamLiveVerified: false,
          sarvamDraftDestination: '',
          sarvamLiveDestination: '',
          lastSyncedAt: '',
          lastVerifiedAt: '',
          updatedBy: '',
          updatedAt: ''
        },
        pronunciations: cloneDefaultPronunciations(),
        active: true,
        isDefault: true,
        createdAt: twoDaysAgo,
        updatedAt: ts
      }
    ],
    knowledge: [
      {
        itemId: 'kb-brand-identity',
        project: 'Bambora Farms',
        category: 'process',
        title: 'Sales & Marketing Organisation',
        claim: 'Bambora Farms enquiries are handled by M2W Realty with human relationship follow-up for site visits and official documents.',
        verificationStatus: 'verified',
        sourceReference: 'Approved M2W Realty onboarding brief',
        allowedToStateOnCall: true,
        notes: 'Safe to state on inbound and outbound calls.',
        createdAt: twoDaysAgo,
        updatedAt: ts
      },
      {
        itemId: 'kb-udaipur-region',
        project: 'Bambora Farms',
        category: 'location',
        title: 'Critical Location Rule (Never Claim Near Udaipur)',
        claim: 'The exact project location must be taken from approved CRM property information. Do not describe Bambora Farms as near Udaipur or 10–15 minutes from Udaipur.',
        verificationStatus: 'disputed',
        sourceReference: 'M2W Realty Master Script Critical Location Rule',
        allowedToStateOnCall: false,
        notes: 'STRICTLY BLOCKED. Do not describe Bambora Farms as near Udaipur or invent travel times.',
        createdAt: twoDaysAgo,
        updatedAt: ts
      },
      {
        itemId: 'kb-tijara-disputed',
        project: 'Bambora Farms',
        category: 'location',
        title: 'Legacy Tijara / Kishangarh Bas Reference',
        claim: 'Conflicting old script mentioned Tijara / Kishangarh Bas.',
        verificationStatus: 'disputed',
        sourceReference: 'Superseded draft script',
        allowedToStateOnCall: false,
        notes: 'STRICTLY BLOCKED. Do not mention Tijara or Kishangarh Bas.',
        createdAt: twoDaysAgo,
        updatedAt: ts
      },
      {
        itemId: 'kb-pricing-inventory',
        project: 'Bambora Farms',
        category: 'pricing',
        title: 'Plot Pricing, Inventory & Payment Plans',
        claim: 'Current plot pricing, available inventory, and payment schedule are not locked in the KB yet.',
        verificationStatus: 'unverified',
        sourceReference: 'Awaiting approved price sheet',
        allowedToStateOnCall: false,
        notes: 'Do not quote prices; collect customer budget and offer human callback.',
        createdAt: twoDaysAgo,
        updatedAt: ts
      },
      {
        itemId: 'kb-approvals-views',
        project: 'Bambora Farms',
        category: 'approvals',
        title: 'RERA, Legal Approvals & Lake-View Claims',
        claim: 'Legal approvals, RERA applicability, and plot-specific hill/lake views require project verification.',
        verificationStatus: 'unverified',
        sourceReference: 'Awaiting legal & site survey pack',
        allowedToStateOnCall: false,
        notes: 'Never guarantee approvals, ROI, or plot-specific lake view.',
        createdAt: twoDaysAgo,
        updatedAt: ts
      }
    ],
    leads: [
      {
        leadId: 'lead-sample-rahul',
        name: 'Rahul Sharma (Sample)',
        phone: '+91-98000-00001',
        email: 'rahul.sample@example.invalid',
        city: 'Udaipur',
        propertyInterest: 'Weekend Farmhouse',
        project: 'Bambora Farms',
        budget: '₹80 lakh–₹1 crore',
        propertyType: 'Farmhouse Plot',
        requirementSummary: 'Sample lead from M2W workflow test: interested in weekend farmhouse at Bambora Farms; requested Sunday site visit.',
        leadSource: 'sample_workflow',
        classification: 'HOT',
        callDirection: 'inbound',
        lastCallDurationSeconds: 163,
        lastCallTranscript: 'AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon.\nCustomer: Mujhe Bambora Farms weekend ke liye explore karna hai, budget 80 lakh se 1 crore hai. Sunday site visit possible hai?',
        followUpStatus: 'pending',
        callbackTime: 'Tomorrow 11:00 AM IST',
        siteVisitRequested: true,
        siteVisitConfirmed: false,
        preferredVisitTime: 'Sunday morning (requested, not confirmed)',
        whatsappConsent: true,
        doNotCall: false,
        consentBasis: 'Sample test record (not real customer)',
        assignedAgent: 'Senior Advisor',
        campaignId: 'camp-sample-weekend',
        notes: [{ noteId: 'note-1', text: 'Sample fixture matching workflows/sample-call.json', author: 'System Seed', createdAt: dayAgo }],
        archived: false,
        isSample: true,
        createdAt: dayAgo,
        updatedAt: dayAgo
      },
      {
        leadId: 'lead-sample-ananya',
        name: 'Ananya Verma (Sample)',
        phone: '+91-98000-00002',
        email: 'ananya.sample@example.invalid',
        city: 'Jaipur',
        propertyInterest: 'Family Lifestyle + Long-Term Hold',
        project: 'Bambora Farms',
        budget: '₹60–75 lakh',
        propertyType: 'Gated Farm Plot',
        requirementSummary: 'Sample warm lead asking for verified brochure and approvals status before scheduling visit.',
        leadSource: 'sample_web_form',
        classification: 'WARM',
        callDirection: 'outbound',
        lastCallDurationSeconds: 118,
        lastCallTranscript: 'Customer asked for verified legal overview and location pin via WhatsApp after confirming consent.',
        followUpStatus: 'scheduled',
        callbackTime: 'Friday 4:00 PM IST',
        siteVisitRequested: false,
        siteVisitConfirmed: false,
        preferredVisitTime: '',
        whatsappConsent: true,
        doNotCall: false,
        consentBasis: 'Sample web enquiry consent',
        assignedAgent: 'Sales Coordinator',
        campaignId: 'camp-sample-weekend',
        notes: [],
        archived: false,
        isSample: true,
        createdAt: twoDaysAgo,
        updatedAt: dayAgo
      },
      {
        leadId: 'lead-sample-vikram',
        name: 'Vikram Mehta (Sample)',
        phone: '+91-98000-00003',
        email: '',
        city: 'Ahmedabad',
        propertyInterest: 'General Enquiry',
        project: 'Bambora Farms',
        budget: 'Not shared',
        propertyType: 'Farmhouse',
        requirementSummary: 'Sample cold lead exploring options next quarter.',
        leadSource: 'sample_import',
        classification: 'COLD',
        callDirection: 'outbound',
        lastCallDurationSeconds: 64,
        lastCallTranscript: 'Customer asked to check back after 2 months.',
        followUpStatus: 'none',
        callbackTime: '',
        siteVisitRequested: false,
        siteVisitConfirmed: false,
        preferredVisitTime: '',
        whatsappConsent: false,
        doNotCall: false,
        consentBasis: 'Sample record',
        assignedAgent: 'Unassigned',
        campaignId: '',
        notes: [],
        archived: false,
        isSample: true,
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo
      }
    ],
    calls: [
      {
        callId: 'm2w-demo-001',
        leadId: 'lead-sample-rahul',
        agentId: 'agent-bambora-sales',
        agentName: 'Bambora Farms Sales Agent',
        direction: 'inbound',
        channel: 'imported_transcript',
        status: 'completed',
        startedAt: dayAgo,
        endedAt: dayAgo,
        durationSeconds: 163,
        transcriptTurns: [
          { speaker: 'assistant', text: 'Namaste, main M2W Realty ki AI assistant bol rahi hoon. Kaise help kar sakti hoon?', timestamp: dayAgo, latencyMs: 680, language: 'hi-IN' },
          { speaker: 'user', text: 'Hello, mujhe Bambora Farms family weekend ke liye explore karna hai. Budget around 80 lakh to 1 crore hai.', timestamp: dayAgo, latencyMs: null, language: 'hi-IN' },
          { speaker: 'assistant', text: 'Aapki request note kar leti hoon. Kya aap Sunday site visit chahenge?', timestamp: dayAgo, latencyMs: 710, language: 'hi-IN' },
          { speaker: 'user', text: 'Haan, Sunday request note kar lo aur WhatsApp par verified details bhej dena.', timestamp: dayAgo, latencyMs: null, language: 'hi-IN' }
        ],
        transcriptText: 'AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon.\nCustomer: Mujhe Bambora Farms family weekend ke liye explore karna hai, budget 80 lakh to 1 crore hai. Sunday site visit aur WhatsApp details chahiye.',
        aiSummary: 'Sample inbound enquiry for Bambora Farms weekend farmhouse (₹80 lakh–₹1 crore). Sunday site visit requested (not confirmed). Explicit WhatsApp consent given.',
        analysis: {
          customer_name: 'Rahul Sharma',
          intent: 'site_visit',
          purpose: 'family_weekend',
          budget: '₹80 lakh–₹1 crore',
          interest_level: 'HOT',
          site_visit_requested: true,
          site_visit_confirmed: false,
          preferred_visit_time: 'Sunday',
          whatsapp_consent: true,
          human_followup_required: true,
          next_action: 'Advisor callback to confirm verified site pin and Sunday availability'
        },
        interestClassification: 'HOT',
        recordingReference: '',
        recordingConsent: false,
        failureReason: '',
        estimatedUsageCostUsd: 0.014,
        avgResponseLatencyMs: 695,
        n8nDispatched: false,
        n8nExecutionStatus: 'sample_fixture',
        isSample: true,
        createdAt: dayAgo,
        updatedAt: dayAgo
      },
      {
        callId: 'm2w-demo-002',
        leadId: 'lead-sample-ananya',
        agentId: 'agent-bambora-sales',
        agentName: 'Bambora Farms Sales Agent',
        direction: 'outbound',
        channel: 'browser_mic',
        status: 'completed',
        startedAt: twoDaysAgo,
        endedAt: twoDaysAgo,
        durationSeconds: 118,
        transcriptTurns: [
          { speaker: 'assistant', text: 'Namaste, main M2W Realty ki AI assistant bol rahi hoon. Kya baat karne ka sahi samay hai?', timestamp: twoDaysAgo, latencyMs: 740, language: 'hi-IN' },
          { speaker: 'user', text: 'Haan boliye, Bambora Farms ke verified approvals aur layout details WhatsApp pe share kar sakte ho?', timestamp: twoDaysAgo, latencyMs: null, language: 'hi-IN' }
        ],
        transcriptText: 'AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon.\nCustomer: Verified approvals aur layout details WhatsApp par bhej dijiye.',
        aiSummary: 'Sample warm outbound follow-up; customer requested verified brochure/approvals and gave WhatsApp consent.',
        analysis: {
          customer_name: 'Ananya Verma',
          intent: 'buy',
          purpose: 'both',
          budget: '₹60–75 lakh',
          interest_level: 'WARM',
          site_visit_requested: false,
          site_visit_confirmed: false,
          whatsapp_consent: true,
          human_followup_required: true,
          next_action: 'Share verified brochure after legal team confirmation'
        },
        interestClassification: 'WARM',
        recordingReference: '',
        recordingConsent: false,
        failureReason: '',
        estimatedUsageCostUsd: 0.011,
        avgResponseLatencyMs: 740,
        n8nDispatched: false,
        n8nExecutionStatus: 'sample_fixture',
        isSample: true,
        createdAt: twoDaysAgo,
        updatedAt: twoDaysAgo
      }
    ],
    callSummaries: [
      {
        summaryId: 'sum-demo-001',
        callId: 'm2w-demo-001',
        interactionId: '',
        customerId: '',
        leadId: 'lead-sample-rahul',
        transcript: 'AI: Namaste, main M2W Realty ki AI assistant bol rahi hoon.\nCustomer: Mujhe Bambora Farms family weekend ke liye explore karna hai, budget 80 lakh to 1 crore hai. Sunday site visit aur WhatsApp details chahiye.',
        transcriptTurns: [
          { speaker: 'assistant', text: 'Namaste, main M2W Realty ki AI assistant bol rahi hoon. Kaise help kar sakti hoon?', timestamp: dayAgo },
          { speaker: 'user', text: 'Hello, mujhe Bambora Farms family weekend ke liye explore karna hai. Budget around 80 lakh to 1 crore hai.', timestamp: dayAgo },
          { speaker: 'assistant', text: 'Aapki request note kar leti hoon. Kya aap Sunday site visit chahenge?', timestamp: dayAgo },
          { speaker: 'user', text: 'Haan, Sunday request note kar lo aur WhatsApp par verified details bhej dena.', timestamp: dayAgo }
        ],
        transcriptStatus: 'available',
        summaryText: 'Sample inbound enquiry for Bambora Farms weekend farmhouse (₹80 lakh–₹1 crore). Sunday site visit requested (not confirmed). Explicit WhatsApp consent given.',
        structuredLeadData: {
          customer: {
            customerName: 'Rahul Sharma',
            phone: '+91-98000-00001',
            customerLocation: null,
            existingOrNewCustomer: 'new',
            preferredLanguage: 'Hinglish'
          },
          property: {
            propertyType: 'Weekend Farmhouse Plot',
            preferredPropertyLocation: 'Bambora Farms',
            requiredPlotSize: null,
            buyingPurpose: 'weekend_home',
            budgetMin: 8000000,
            budgetMax: 10000000,
            budgetCurrency: 'INR',
            budgetText: '₹80 lakh–₹1 crore',
            rateQuoted: null,
            rateUnit: null,
            rateSource: null,
            purchaseTimeline: null,
            referralSource: null,
            referredBy: null,
            propertyReferenceId: null,
            amenitiesOrFeaturesRequested: []
          },
          sales: {
            interestLevel: 'HOT',
            sentiment: 'Positive',
            objections: [],
            questionsAsked: ['Sunday site visit availability'],
            siteVisitRequested: true,
            preferredSiteVisitDateTime: 'Sunday',
            siteVisitConfirmed: false,
            callbackRequested: false,
            preferredCallbackDateTime: null,
            whatsappConsent: true,
            brochureRequested: false,
            humanExecutiveRequested: false,
            doNotCall: false,
            callOutcome: 'Site Visit Discussed',
            nextActions: ['Advisor callback to confirm verified site pin and Sunday availability'],
            pendingTeamActions: ['Confirm Sunday site visit slot (Pending Team Confirmation)', 'Share verified project details on WhatsApp (Consent recorded)']
          }
        },
        originalAiOutput: null,
        correctionHistory: [],
        adminEdited: false,
        interestLevel: 'HOT',
        sentiment: 'Positive',
        callOutcome: 'Site Visit Discussed',
        objections: [],
        questionsAsked: ['Sunday site visit availability'],
        nextActions: ['Advisor callback to confirm verified site pin and Sunday availability'],
        pendingTeamActions: ['Confirm Sunday site visit slot (Pending Team Confirmation)', 'Share verified project details on WhatsApp (Consent recorded)'],
        analysisStatus: 'Summary Ready',
        analysisSource: 'sample_fixture',
        modelVersion: 'sample-seed',
        lastError: '',
        retryCount: 0,
        analyzedAt: dayAgo,
        isSample: true,
        createdAt: dayAgo,
        updatedAt: dayAgo
      }
    ],
    appointments: [
      {
        appointmentId: 'appt-sample-001',
        leadId: 'lead-sample-rahul',
        leadName: 'Rahul Sharma (Sample)',
        leadPhone: '+91-98000-00001',
        project: 'Bambora Farms',
        requestedTime: 'Sunday 10:30 AM IST',
        confirmedTime: '',
        status: 'pending_verification',
        siteVisitConfirmed: false,
        sourceCallId: 'm2w-demo-001',
        assignedTo: 'Senior Advisor',
        notes: 'Site visit requested during call; NOT confirmed until coordinator assigns verified site pin and advisor.',
        isSample: true,
        createdAt: dayAgo,
        updatedAt: dayAgo
      }
    ],
    campaigns: [
      {
        campaignId: 'camp-sample-weekend',
        name: 'Bambora Farms — Consenting Enquiries Follow-up (Sample)',
        agentId: 'agent-bambora-sales',
        agentName: 'Bambora Farms Sales Agent',
        status: 'paused',
        callingHoursStart: '09:30',
        callingHoursEnd: '19:00',
        timezone: 'Asia/Kolkata',
        maxConcurrentCalls: 2,
        maxRetries: 2,
        retryDelayMinutes: 30,
        requireExplicitConsent: true,
        respectDnd: true,
        dltTemplateId: '',
        leadIds: ['lead-sample-rahul', 'lead-sample-ananya'],
        stats: { total: 2, queued: 0, completed: 2, failed: 0, hotLeads: 1, dncSkipped: 0 },
        scheduledAt: '',
        isSample: true,
        createdAt: twoDaysAgo,
        updatedAt: dayAgo
      }
    ],
    campaignQueue: [],
    settings: {
      key: 'default',
      retentionDays: config?.dataRetentionDays || 90,
      recordingEnabledByDefault: false,
      requireExplicitRecordingConsent: config?.recordingConsentRequired ?? true,
      defaultN8nMode: 'production',
      telephonyConfig: {
        provider: 'sarvam_samvaad',
        callerId: '+917971414478',
        inboundRoutingMode: 'sarvam_vobiz_managed',
        ivrProviderNote: 'Single active Sarvam-rented Vobiz number (+917971414478) used exclusively for inbound and outbound calls.'
      },
      sarvamVoiceStatus: {
        verified: false,
        verifiedAt: '',
        appId: config?.samvaadExpectedAppId || '',
        deploymentId: config?.samvaadExpectedDeploymentId || '',
        appVersion: config?.sarvamAppVersion || null,
        connectionId: config?.sarvamConnectionId || '',
        agentPhoneNumber: '+917971414478',
        deploymentStatus: 'unverified',
        lastError: 'Live Sarvam Voice Agents deployment verification has not succeeded yet.'
      },
      privacyNotice: 'M2W Realty stores call transcripts and lead consent flags subject to retention policy. Never treat WhatsApp detail requests as marketing consent without explicit approval.',
      businessProfile: {
        businessName: 'M2W Realty',
        projectName: 'Bambora Farms',
        city: 'Udaipur / Rajasthan',
        supportPhone: '+917971414478'
      },
      callingHours: {
        start: '00:00',
        end: '23:59',
        timezone: 'Asia/Kolkata',
        workingDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        respectDnd: true
      },
      automationPreferences: {
        saveCallDetails: true,
        qualifyInterestedLeads: true,
        notifyTeamOnSiteVisit: true,
        trackCampaignResults: true
      },
      notificationPreferences: {
        alertOnHotLeads: true,
        alertOnHumanHandoff: true,
        alertOnSiteVisitPending: true,
        alertOnIntegrationIssue: true
      },
      sarvamMcpAuth: {
        status: 'not_connected',
        authMethod: 'none',
        mcpUrl: config?.sarvamMcpUrl || 'https://mcp.sarvam.ai/voice-agents',
        accessToken: '',
        refreshToken: '',
        tokenType: 'Bearer',
        clientId: '',
        redirectUri: '',
        obtainedAt: '',
        expiresAt: '',
        lastVerifiedAt: '',
        lastError: '',
        oauthClients: {},
        verifiedWorkspace: null
      },
      updatedAt: ts
    },
    activities: [
      {
        activityId: 'act-seed-1',
        type: 'system',
        title: 'Sample M2W Realty dataset loaded',
        detail: 'Clearly marked sample records are shown alongside live browser call and CRM data until cleared.',
        entityId: 'm2w-demo-001',
        isSample: true,
        createdAt: dayAgo
      }
    ]
  };

  if (config?.skipSampleSeed) {
    seed.leads = [];
    seed.calls = [];
    seed.callSummaries = [];
    seed.appointments = [];
    seed.campaigns = [];
    seed.activities = [];
  }

  return seed;
}

