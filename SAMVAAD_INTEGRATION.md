# M2W Realty — Sarvam Samvaad Integration & Live Deployment Guide

This guide covers connecting your active **Sarvam Samvaad Inbound Voice Agent** (`App ID: M2w-real-es-1ca006c2-df81`, `Deployment ID: M2W-Realty--9492d89e-2e05`, Vobiz number `+917965860856`) to your self-hosted **M2W Realty — AI Calling Studio** backend.

> **Important:** Do **not** point Sarvam's cloud `webhook_config` or `on_start` tool to `http://localhost:4000` or `http://127.0.0.1:4000`. Sarvam servers cannot reach your laptop loopback address. First deploy behind HTTPS on your VPS (see [DEPLOYMENT_UBUNTU_VPS.md](./DEPLOYMENT_UBUNTU_VPS.md)) or use an authenticated temporary HTTPS tunnel strictly during staging tests.

---

## 1. Environment Variables & Secret Hygiene

1. **Secrets rotated locally:** `JWT_SECRET`, `N8N_WEBHOOK_SECRET`, `SAMVAAD_WEBHOOK_SECRET`, and `CRM_LOOKUP_TOKEN` were freshly generated into `server/.env` (untracked in `.gitignore`, never printed or committed).
2. **Action required before go-live:** Rotate your `SARVAM_API_KEY` in the Sarvam Dashboard because the test key previously shared in chat should be treated as exposed, then paste the fresh key into `server/.env` (local) and `.env` (VPS production).
3. Required production values in `.env`:
   ```env
   M2W_DOMAIN=calling.yourdomain.com
   CLIENT_ORIGIN=https://calling.yourdomain.com
   ALLOW_DEV_AUTH=false
   SKIP_SAMPLE_SEED=true
   SARVAM_SAMVAAD_APP_ID=M2w-real-es-1ca006c2-df81
   SARVAM_SAMVAAD_DEPLOYMENT_ID=M2W-Realty--9492d89e-2e05
   SAMVAAD_WEBHOOK_SECRET=<strong 64-char hex>
   CRM_LOOKUP_TOKEN=<strong 64-char hex>
   ```

---

## 2. Database Persistence & Migration (Phase 1)

- **MongoDB privacy:** `docker-compose.yml` keeps `mongodb:27017` isolated inside the Docker bridge network with **zero public ports** published to the internet.
- **Collections & Deduplication:** Mongoose schemas store `Customer`, `Lead`, `CallRecord`, `Transcript`, `Recording`, `Appointment`, `AgentMemory`, and `CallEvent`. `CallRecord`, `Transcript`, and `Recording` enforce sparse unique indexes on `interactionId` so duplicate Samvaad webhook deliveries never create duplicate records.
- **Local JSON → MongoDB Migration:** Existing local accounts (e.g. admin user `usr-ff4cf706` in `server/data/m2w-local-db.json`) and live records are preserved untouched and can be imported idempotently anytime:
  ```bash
  npm run migrate:mongo -- --dry-run
  npm run migrate:mongo
  ```

---

## 3. Configure Live Samvaad `webhook_config` (Phase 2 & 3)

Do **not** modify the live agent deployment programmatically; update it deliberately in Sarvam Indus (`indus.sarvam.ai`) when your HTTPS backend is online:

1. In Sarvam Samvaad → **Settings → Secrets**, create a secret holding the exact value of `SAMVAAD_WEBHOOK_SECRET` from your VPS `.env`.
2. Navigate to **Deploy → Inbound calls → `M2W-Realty--9492d89e-2e05` → Pause to edit → Webhook (`webhook_config`)**.
3. Configure:
   - **Webhook URL:** `https://calling.yourdomain.com/api/webhooks/samvaad`
   - **Method:** `POST`
   - **Authentication Header:**
     - `X-Samvaad-Secret: <secret from Settings -> Secrets>` (also accepts `Authorization: Bearer <secret>`, `X-Webhook-Secret`, `X-API-Key`, or HMAC `X-Samvaad-Signature: sha256=...`)
4. **Resilience & Guarantees:**
   - The server validates `app_id`, `deployment_id`, schema (Zod), header authentication, optional timestamp/nonce replay headers, and unique `interaction_id`.
   - It creates/updates `Customer`, `Lead`, `CallRecord`, `Transcript`, `Recording`, `Appointment` (`siteVisitConfirmed: false`), and `AgentMemory` **first**, then dispatches to n8n (`N8N_FOLLOWUP_WEBHOOK_URL` / `N8N_WEBHOOK_URL`).
   - If `n8n` is offline, the call and CRM data stay saved, and a `retry_pending` `CallEvent` is logged so you can click **Retry Pending n8n Events** in **Integrations** (or call `POST /api/integrations/retry-events`).

---

## 4. Configure Persistent Customer Memory `on_start` Tool (Phase 5)

To give `M2W Realty - Bambora Inbound AI` returning-caller context without changing your agent system prompt or verified Bambora KB automatically:

1. In Sarvam Samvaad → **Settings → Secrets**, store your `CRM_LOOKUP_TOKEN`.
2. In your agent **Tools / Workflow Lifecycle → `on_start` API Tool**, configure an HTTP request:
   - **URL:** `https://calling.yourdomain.com/api/crm/on-start`
   - **Method:** `POST` (or `GET` with `?caller_phone={{user_phone_number}}`)
   - **Headers:** `X-API-Key: <CRM_LOOKUP_TOKEN>` (or `Authorization: Bearer <CRM_LOOKUP_TOKEN>`)
   - **JSON Body:**
     ```json
     {
       "caller_phone": "{{user_phone_number}}",
       "interaction_id": "{{interaction_id}}",
       "deployment_id": "M2W-Realty--9492d89e-2e05"
     }
     ```
3. Map returned response fields into Samvaad agent variables:
   - `found`
   - `customer_name`
   - `previous_summary`
   - `budget`
   - `property_preference`
   - `preferred_location`
   - `previous_objections`
   - `previous_requests`
   - `follow_up_history`
   - `do_not_call`
   - `prompt_context` (safe read-only context note summarizing verified CRM history)

---

## 5. Sarvam Analytics API Backfill & Recordings

To import past calls, outbound attempts, and consent-approved WAV recordings directly from Sarvam:

1. Add `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID`, and `SAMVAAD_API_KEY` (the Voice Agents Workspace `X-API-Key` from **Sarvam Indus → Settings → API Key**, separate from the Model API `SARVAM_API_KEY`) to `server/.env` (local) / `.env` (VPS).
2. Open **Integrations → Sarvam Samvaad Live Agent, Analytics Sync & n8n Retry Queue** (or **Call History → Sync Sarvam Calls**) and click **Sync Historical Interactions** (`POST /api/integrations/samvaad/sync`) or **Sync Outbound Attempts** (`POST /api/integrations/samvaad/sync-attempts`).
3. Recordings are only stored on disk (`RECORDINGS_DIR`) and playable over authenticated `GET /api/recordings/:id/audio` when consent policy allows (`RECORDING_CONSENT_REQUIRED=true`).

---

## 6. Sarvam Voice Agents Instant Outbound (`+917965860856` Only)

M2W Realty uses **one active Sarvam-rented Vobiz number (`+917965860856`)** exclusively for both inbound and outbound calls—no Twilio, Exotel, Airtel, Asterisk, or SIP trunks.

1. Find your **Org ID** and **Workspace ID** in your Sarvam Voice Agents dashboard (`indus.sarvam.ai`) URL / Settings and generate/copy your **Voice Agents Workspace API Key** (`X-API-Key`) into `SAMVAAD_API_KEY`.
2. Add these to `server/.env` (and `.env` on Ubuntu VPS):
   ```env
   SAMVAAD_PHONE_NUMBER=+917965860856
   SARVAM_AGENT_PHONE_NUMBER=+917965860856
   SARVAM_SAMVAAD_APP_ID=M2w-real-es-1ca006c2-df81
   SARVAM_SAMVAAD_DEPLOYMENT_ID=M2W-Realty--9492d89e-2e05
   SARVAM_ORG_ID=019f7b9e-a1fc-7890-bb24-6e325f4482cb
   SARVAM_WORKSPACE_ID=019f7b9e-a215-7483-87dd-c6f479206669
   SAMVAAD_API_KEY=<your-voice-agents-workspace-x-api-key>
   SARVAM_CONNECTION_ID=<optional-verified-connection-id-auto-discovered-from-deployment>
   PUBLIC_WEBHOOK_BASE_URL=https://calling.yourdomain.com
   CALLING_HOURS_START=09:30
   CALLING_HOURS_END=19:00
   CALLING_HOURS_TIMEZONE=Asia/Kolkata
   ```
3. In the M2W Dashboard, open **Outbound Calls → Verify Integration Now** or **Integrations → Verify Live Sarvam Deployment** (`POST /api/integrations/verify-sarvam-voice`). This performs the read-only two-step authenticated discovery flow (`GET .../deployments` → `GET .../deployments/:deployment_id`) to dynamically verify:
   - `app_id` matches `M2w-real-es-1ca006c2-df81` (`Bambora Farms Sales Agent`)
   - Exact live `app_version` (never guessed)
   - `connection_id` tied to `+917965860856`
   - Deployment `status === "active"`
4. Once verified (`Outbound Calling: Ready`), clicking **Call Customer** in **Leads / CRM** or **Outbound Calls** triggers `POST /api/telephony/outbound`, which verifies JWT auth, DNC suppression, lead consent, E.164 phone format, India calling hours (`09:30–19:00 Asia/Kolkata`), and live deployment readiness before calling `POST https://apps.sarvam.ai/api/outbounds/v1/orgs/:org_id/workspaces/:workspace_id/outbounds`.
5. The backend saves the returned `attempt_id` with `status: "initiated"` and **never** claims the customer answered until Sarvam delivers a `connected` / completed callback on `POST /api/webhooks/samvaad` or `/attempts` sync (`connected`, `no_answer`, `busy`, `failed`, `completed`).

---

## 7. Public HTTPS Webhooks (Local Tunnel vs Ubuntu VPS)

- **Ubuntu VPS Production (Recommended):** Follow [DEPLOYMENT_UBUNTU_VPS.md](./DEPLOYMENT_UBUNTU_VPS.md) so Caddy / Nginx terminates TLS at `https://calling.yourdomain.com` and forwards `/api/webhooks/samvaad` to Express. Set `PUBLIC_WEBHOOK_BASE_URL=https://calling.yourdomain.com`.
- **Temporary Local Staging Tunnel:** While developing locally on `:4000`, expose an HTTPS tunnel:
  ```bash
  cloudflared tunnel --url http://127.0.0.1:4000
  ```
  Then temporarily set `PUBLIC_WEBHOOK_BASE_URL=https://<your-trycloudflare-url>` in `server/.env` (never point Sarvam cloud webhooks to `http://localhost:4000`).


