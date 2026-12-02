# M2W Realty — Telephony, SIP Trunk & Asterisk Integration Notes

## Current Honest Status

- **Working today (Browser Voice Playground):** Live two-way Hindi / English / Hinglish microphone-to-speaker voice calling through `/ws/voice` (`server/src/services/voiceOrchestrator.js`), using Sarvam Saaras Realtime STT, Sarvam 105B Conversations, and Sarvam Bulbul streaming TTS.
- **Explicitly disabled (`telephonyReady: false`):** Real PSTN/mobile inbound and outbound phone dialing (`POST /api/telephony/outbound` returns `503 TELEPHONY_NOT_CONNECTED`, and campaign execution marks eligible leads `blocked_no_telephony` after running DNC and consent checks).

Live phone calling is intentionally blocked rather than simulated until a verified SIP trunk, Asterisk PBX media bridge, or Indian telephony API webhook provider is attached.

---

## Modular Adapter Architecture

Telephony status and guardrails live in `server/src/services/telephony.js` and persist adapter configuration in platform settings (`telephonyConfig` via `PATCH /api/telephony/config` + env variables in `server/.env`).

Supported target architectures:

1. **Self-Hosted Asterisk PBX (`asterisk_ari`)**
   - Inbound DID / SIP trunk arrives at Asterisk (host network or dedicated SIP container).
   - Asterisk ARI + `ExternalMedia` / `AudioSocket` bridges 8kHz/16kHz PCM audio to a dedicated WebSocket/RTP bridge endpoint feeding `voiceOrchestrator.js` (same STT → LLM → TTS state machine as the browser playground).
   - Avoid routing live audio frames through n8n; keep Asterisk ↔ Node Voice Orchestrator direct.

2. **Generic SIP Trunk (`sip_trunk`)**
   - Connect your Indian/international SIP trunk credentials (`SIP_SERVER`, `SIP_PORT`, `SIP_USERNAME`, `SIP_PASSWORD`, `TELEPHONY_CALLER_ID`) into Asterisk or FreeSWITCH as a registrar/peering trunk, then bridge media to `/ws/voice`.

3. **Existing IVR / Cloud Telephony Provider (`webhook_provider`)**
   - If your existing IVR provider supports bidirectional WebSocket Media Streams (e.g., Exotel, Ozonetel, Knowlarity, Twilio Media Streams) or SIP forwarding to Asterisk, connect a thin adapter translating μ-law/8kHz or PCM16/16kHz frames cleanly into the Node orchestrator session.

---

## India Compliance & Outbound Guardrails (Already Enforced in Campaigns)

Before any telephony provider is allowed to dial from `CampaignsPage`:

- **DNC / Opt-out Suppression (`respectDnd`):** Any lead flagged `doNotCall: true` or `classification: "DO_NOT_CALL"` (matched by normalized phone across leads) is marked `blocked_dnc`.
- **Consent / Lawful Basis (`requireExplicitConsent`):** Leads with `consentBasis === "pending_verification"` or opted out are marked `blocked_no_consent`.
- **IST Calling Windows:** Validated via `isWithinCallingHours(callingHoursStart, callingHoursEnd, 'Asia/Kolkata')` (default `09:30`–`19:00` IST).
- **WhatsApp Consent:** Post-call CRM extraction keeps `whatsapp_consent: false` unless the customer explicitly agreed.
- **Site Visit Confirmation:** `site_visit_confirmed` remains `false` until a human coordinator approves it in **Appointments**.

