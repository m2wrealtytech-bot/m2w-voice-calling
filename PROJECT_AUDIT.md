# M2W Realty AI Calling Studio — Existing Codebase Audit

**Audit Timestamp:** 2026-11-13  
**Repository Root:** `/Users/sumitthakur/Desktop/m2w-ai-calling-starter`  
**Starter Version:** `0.2.0` (`m2w-realty-calling-studio`)

---

## 1. Repository Structure & Scripts

Root workspace (`package.json`):
- Workspaces: `client`, `server` (`"type": "module"`, Node engine `>=20.19.0`; local Node observed: `v20.20.2`, npm `10.8.2`).
- Existing npm scripts:
  - `dev`: `concurrently -n API,WEB -c green,cyan "npm run dev -w server" "npm run dev -w client"`
  - `n8n:up`: `docker compose -f infra/compose.yml up -d`
  - `n8n:down`: `docker compose -f infra/compose.yml down`
  - `n8n:logs`: `docker compose -f infra/compose.yml logs -f --tail=50`
  - `check`: `node --check server/src/index.js`
  - `check:workflow`: `node scripts/validate-workflow.mjs`

Existing directories and files inspected:
- `client/`: `index.html`, `package.json`, `vite.config.js`, `src/main.jsx`, `src/App.jsx`, `src/CallAnalysis.jsx`, `src/styles.css`
- `server/`: `package.json`, `.env.example`, `src/index.js`, `src/prompt.js`
- `infra/`: `compose.yml`
- `scripts/`: `validate-workflow.mjs`
- `workflows/`: `M2W-Realty-Sarvam-Call-Analysis.json`, `sample-call.json`
- Docs: `README.md`, `N8N_SETUP.md`

---

## 2. Frontend Audit (`client/`)

- **Stack:** React 19 (`^19.0.0`), Vite 7 (`^7.0.0`), `lucide-react` (`^0.468.0`). No React Router, Tailwind CSS, or Recharts configured yet.
- **Dev Server (`client/vite.config.js`):** Bound to `127.0.0.1:5173` (`strictPort: true`), proxies `/api` to `http://127.0.0.1:4000`.
- **UI State (`client/src/App.jsx`, `client/src/CallAnalysis.jsx`):**
  - Sidebar has 2 active tabs (`Agent Playground`, `Call Analysis`) and 5 locked placeholder items (`Call Center`, `Campaigns`, `Leads & CRM`, `Automations`, `Settings`).
  - `Agent Playground`: Text-only chat calling `POST /api/agent/chat` with `sessionId` state, displaying health status for `API Server` and `Sarvam API`.
  - `Call Analysis`: Form with call direction (`inbound` / `outbound`) and transcript textarea posting to `POST /api/calls/analyze` (`call_id: 'm2w-browser-demo'`, `duration_seconds: 150`).
  - No voice capture/playback UI, no Agent Builder, no CRM/Leads views, no Overview analytics, no Campaign manager, no Auth login screen.

---

## 3. Backend Audit (`server/`)

- **Stack:** Express 5 (`^5.1.0`), `cors`, `helmet`, `dotenv`, `express-rate-limit`. No WebSocket server, Mongoose/MongoDB, Redis/BullMQ, JWT auth, or Zod validation yet.
- **Endpoints (`server/src/index.js`):**
  - `GET /api/health`: Returns `{ ok: true, sarvamConfigured, mode: 'local-development', n8nConfigured }`.
  - `POST /api/agent/chat`: Validates `message` (1–1500 chars) and optional UUID `sessionId`. Stores up to `12` messages in an ephemeral in-memory `Map` (`SESSION_TTL = 1 hour`). Calls `POST https://api.sarvam.ai/v1/chat/completions` with `api-subscription-key`, `model: process.env.SARVAM_MODEL || 'sarvam-105b-conversations'`, `reasoning_effort: 'none'`, `max_tokens: 350`, `temperature: 0.5`.
  - `POST /api/calls/analyze`: Rate-limited (6 req/min), validates `transcript` (10–20,000 chars) and `direction`, restricts `N8N_WEBHOOK_URL` to `http://localhost:5678/...` or `http://127.0.0.1:5678/...`, forwards payload to n8n webhook without webhook signature/secret headers.
- **Prompt (`server/src/prompt.js`):** Hardcoded `SYSTEM_PROMPT` for M2W Realty / Bambora Farms (Udaipur region unverified facts, explicitly blocks old Tijara/Kishangarh Bas location claims, prohibits inventing prices/approvals/availability/WhatsApp/site-visit confirmations).

---

## 4. Environment & Infrastructure Audit

- **Environment (`server/.env.example` vs `server/.env`):**
  - `server/.env` was **missing** at audit time.
  - `server/.env.example` only listed `SARVAM_API_KEY`, `PORT`, `CLIENT_ORIGIN`, `SARVAM_MODEL`, and `N8N_WEBHOOK_URL`. Missing variables needed for full platform: `SARVAM_CHAT_MODEL` (backwards-compatible with `SARVAM_MODEL`), `MONGODB_URI`, `REDIS_URL`, `JWT_SECRET`, `N8N_WEBHOOK_SECRET`, `TELEPHONY_PROVIDER`, `SIP_SERVER`, `SIP_USERNAME`, `SIP_PASSWORD`.
- **Docker & Local Services:**
  - `infra/compose.yml` only defines `n8n` (`n8nio/n8n:latest`, `127.0.0.1:5678:5678`, `TZ=Asia/Kolkata`, volume `n8n_data`). Does not yet include MongoDB, Redis, backend, or frontend services.
  - System checks at audit time: Docker CLI present (`/Users/sumitthakur/.docker/bin/docker`) but Docker daemon was **not running**; native `mongod`, `mongosh`, `redis-server`, and `ffmpeg` were **not installed**.
- **Running Processes / Ports at Audit Time:**
  - Stale `npm run dev` task (`task-26`, started prior to v0.2 workspace extraction) had a crashed API process (`ENOENT: uv_cwd`) leaving port `4000` **not listening**, while an orphaned Vite process (`PID 71751`) remained bound to `127.0.0.1:5173`. `task-26` was terminated cleanly before rebuilding.
  - Ports `4000`, `27017`, `6379`, and `5678` were free.

---

## 5. n8n Workflow & Call-Analysis Audit

- `workflows/M2W-Realty-Sarvam-Call-Analysis.json` (6 nodes, passes `npm run check:workflow`):
  1. `Call Completed Webhook` (`POST /webhook/m2w-realty-call-ended`, `authentication: "none"`)
  2. `Prepare Call` (Code node normalising `transcript` string/array, `direction`, `call_id`, `duration_seconds`)
  3. `Sarvam — Analyze Transcript` (HTTP Request to `https://api.sarvam.ai/v1/chat/completions`, model `sarvam-105b`, `httpHeaderAuth` credential `api-subscription-key`, extracts strict JSON schema enforcing `site_visit_confirmed: false` and explicit `whatsapp_consent`)
  4. `Extract M2W Lead Fields` (Code node stripping markdown fences, clamping fields, forcing `site_visit_confirmed: false` and `whatsapp_consent: false` when `interest_level === 'DO_NOT_CALL'`)
  5. `Return Lead Analysis` (`respondToWebhook` JSON)
  6. `Setup Guide` sticky note
- `workflows/sample-call.json`: Sample inbound Bambora Farms transcript (`m2w-demo-001`, 163s).

---

## 6. Working vs Missing Summary

- **Working / Validated in Starter:**
  - `node --check server/src/index.js` passes.
  - `node scripts/validate-workflow.mjs` passes (6 nodes, valid connections).
  - Starter text chat route (`POST /api/agent/chat`) and n8n analysis proxy (`POST /api/calls/analyze`) structurally valid when `server/.env`, `SARVAM_API_KEY`, and local n8n are configured.
- **Missing / Broken at Audit Time:**
  - `server/.env` missing; `SARVAM_API_KEY` not configured.
  - Previous dev server task API crashed on `uv_cwd` after workspace swap; backend port `4000` down.
  - No STT (`Saaras`), no TTS (`Bulbul`), no WebSocket real-time voice orchestrator, no browser microphone playground.
  - No authentication (JWT), no MongoDB/Mongoose persistence, no Redis/BullMQ queues, no CRM Leads, no editable AI Agent Builder, no Knowledge Base verification status, no Call History/Recordings, no Appointments, no Campaigns/DNC enforcement, no Telephony adapters, no full Dashboard UI/Analytics, no automated test suite.

