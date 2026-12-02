# M2W Realty — AI Calling Studio

Custom, self-hosted inbound and outbound AI Voice Calling Platform for **M2W Realty** (**Bambora Farms**), built with React + Vite + Tailwind CSS + Recharts, Node.js + Express + WebSockets, MongoDB/Mongoose (with local JSON store dev fallback), Redis/BullMQ (with in-process queue fallback), **Sarvam AI Model APIs**, and **self-hosted n8n**.

---

## Core Architecture & Capabilities

- **Sarvam AI Model APIs Only** (no Vapi, Retell, ElevenLabs, or hosted agent lock-in):
  - **LLM:** `sarvam-105b-conversations` streaming chat & `sarvam-105b` structured post-call JSON extraction
  - **STT:** `saaras:v3-realtime` WebSocket streaming Speech-to-Text (Hindi / English / Hinglish)
  - **TTS:** `bulbul:v3` / `bulbul:v4-flash` Indian female voice streaming Text-to-Speech (server-side MP3 synthesis + barge-in cancellation; no browser `speechSynthesis` fallback)
- **Browser Voice Call Playground:** Real-time mic capture (PCM16 16kHz), live voice activity indicator, user/AI turn transcripts, turn latency tracking, mute/barge-in/end-session, plus text turn fallback and automatic CRM post-call extraction.
- **Full 13-Section Enterprise Dashboard (Light default + Dark mode toggle):**
  1. Overview (live KPIs + charts + Sample vs Live filter)
  2. AI Agents (full Agent Builder persisted in DB + Bambora Farms Knowledge Base with `verified` / `unverified` / `disputed` verification guardrails + live text chat test)
  3. Inbound Calls (Browser Voice Playground)
  4. Outbound Calls (Consent/Script Simulator Playground; live PSTN dialing gated)
  5. Campaigns (IST window check, DNC suppression, consent gating, queue table, CSV export)
  6. Leads / CRM (search, filters, DNC/consent/temperature management, notes, bulk JSON import)
  7. Call History & `/calls/:id` Transcript/Analysis Inspector
  8. Call Recordings (consent-aware audio archive & playback)
  9. Appointments (requested visits kept strictly unconfirmed until human coordinator confirmation)
  10. Automations (n8n Workflows A–D dispatchers + Post-call analyzer)
  11. Analytics (Recharts call volume, classification, latency & campaign charts)
  12. Integrations (live Sarvam API check, n8n ping, DB/Redis status, modular Telephony/SIP adapter config)
  13. Settings (retention days, consent rules, theme toggle, clear sample fixtures)

---

## Local Development Quick Start

1. Install dependencies (already installed in workspace; run if setting up fresh):
   ```bash
   npm install
   ```
2. Configure environment variables:
   ```bash
   cp server/.env.example server/.env
   # Edit server/.env and add your SARVAM_API_KEY
   ```
3. *(Optional)* Start self-hosted n8n locally:
   ```bash
   npm run n8n:up
   ```
4. Start both backend (`:4000`) and Vite frontend (`:5173`):
   ```bash
   npm run dev
   ```
5. Open `http://localhost:5173`.
   - When `ALLOW_DEV_AUTH=true` in development, you can click **Continue with Local Dev Session** or create an admin login account.
   - If MongoDB (`MONGODB_URI`) and Redis (`REDIS_URL`) are unset locally, the platform transparently persists to `server/data/m2w-local-db.json` and runs campaigns with an in-process queue engine.

---

## Verification Commands

```bash
npm run check            # Server syntax checks
npm run check:workflow   # Validate Workflows A-D JSON under workflows/
npm test                 # Run backend automated test suite
npm run build            # Build production Vite React bundle
```

---

## Self-Hosting & Documentation

- [PROJECT_AUDIT.md](PROJECT_AUDIT.md) — Starter audit and architecture baseline
- [N8N_SETUP.md](N8N_SETUP.md) — Workflows A–D setup, HMAC callback verification, and safety rules
- [TELEPHONY_NOTES.md](TELEPHONY_NOTES.md) — Asterisk ARI / SIP Trunk integration architecture & India DNC guardrails
- [DEPLOYMENT_UBUNTU_VPS.md](DEPLOYMENT_UBUNTU_VPS.md) — Docker Compose + Caddy HTTPS production deployment on Ubuntu VPS
