# M2W Realty AI Calling Studio — Production Go-Live Guide (Vercel + Railway + MongoDB Atlas + Sarvam + n8n Cloud)

This architecture keeps all provider keys, database credentials, webhook verification, and Sarvam / n8n traffic on the **Railway Express backend**. The **Vercel Vite React app** receives only `VITE_API_BASE_URL`.

---

## 1. MongoDB Atlas Network Access & Database Verification
1. Open **MongoDB Atlas → Network Access**.
2. Add your Railway deployment egress IP(s) or `0.0.0.0/0` (or Railway static egress IP if enabled) so Railway containers can complete the TLS handshake cleanly (blocks show up as `SSL alert 80` / `network_or_cluster_blocked`).
3. Verify `MONGODB_URI` targets the M2W Realty cluster and database (`m2w_calling_studio`).
4. Before syncing local records to MongoDB Atlas from a trusted machine with Atlas access, preview with dry-run and run safe backup + idempotent migration:
   ```bash
   npm run migrate:mongo -- --dry-run
   npm run migrate:mongo
   ```
   Local JSON backups remain intact under `server/data/backups/`.

---

## 2. Deploy Backend to Railway
- **Repository Root:** `/` (uses [`railway.toml`](./railway.toml))
- **Start Command:** `npm run start -w server`
- **Health Check Path:** `/health` (fast HTTP 200 liveness) and `/ready` (HTTP 200 only when primary database is verified in production)
- **WebSocket Support:** Enabled on `/ws/voice` for the authenticated Voice Playground

### Required Railway Environment Variable Names (Server Only)
| Group | Variable Names |
| --- | --- |
| Core Server | `NODE_ENV=production`, `HOST=0.0.0.0`, `CLIENT_ORIGIN` (comma-separated Vercel URLs), `PUBLIC_WEBHOOK_BASE_URL` (your `https://<app>.up.railway.app` URL) |
| Auth & Security | `JWT_SECRET` (>=32 random chars), `ALLOW_DEV_AUTH=false`, `INITIAL_ADMIN_NAME`, `INITIAL_ADMIN_EMAIL`, `INITIAL_ADMIN_PASSWORD` (or `ADMIN_SETUP_TOKEN` + `DISABLE_PUBLIC_SETUP`) |
| Database & Queue | `MONGODB_URI`, `REDIS_URL` (optional; falls back cleanly if omitted) |
| Sarvam Models & Voice | `SARVAM_API_KEY`, `SARVAM_CHAT_MODEL`, `SARVAM_ANALYSIS_MODEL`, `SARVAM_STT_MODEL`, `SARVAM_TTS_MODEL`, `SARVAM_TTS_SPEAKER` |
| Sarvam Voice Agents (+917965860856) | `SAMVAAD_API_KEY`, `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID`, `SARVAM_SAMVAAD_APP_ID`, `SARVAM_SAMVAAD_DEPLOYMENT_ID`, `SAMVAAD_PHONE_NUMBER=+917965860856`, `SARVAM_AGENT_PHONE_NUMBER=+917965860856`, `SAMVAAD_CONNECTION_ID`, `SAMVAAD_WEBHOOK_SECRET`, `CRM_LOOKUP_TOKEN`, `SARVAM_MCP_URL` |
| n8n Cloud Webhooks | `N8N_WEBHOOK_URL`, `N8N_FOLLOWUP_WEBHOOK_URL`, `N8N_SITE_VISIT_WEBHOOK_URL`, `N8N_CAMPAIGN_WEBHOOK_URL`, `N8N_WEBHOOK_SECRET`, `N8N_API_URL`, `N8N_API_KEY` |

---

## 3. Deploy Frontend to Vercel
- **Root Directory:** `client` (uses [`client/vercel.json`](./client/vercel.json))
- **Framework Preset:** `Vite`
- **Build Command:** `npm run build`
- **Output Directory:** `dist`
- **Environment Variable:** `VITE_API_BASE_URL=https://<your-railway-service>.up.railway.app` (no trailing `/api` or `/`)

After Vercel assigns your production domain:
1. Add that exact `https://...` domain to Railway `CLIENT_ORIGIN`.
2. Verify `https://<your-vercel-domain>/agents` refreshes cleanly (SPA rewrite via `client/vercel.json`) and signs in via JWT (`ALLOW_DEV_AUTH=false`).

---

## 4. Sarvam Voice Agents & n8n Cloud Cutover
- Update Sarvam webhook / CRM tool endpoints only after Railway HTTPS URL is live:
  - Call End Webhook: `https://<railway-domain>/api/webhooks/samvaad`
  - Returning Caller CRM Tool (`on_start`): `https://<railway-domain>/api/crm/on-start`
- Activate workflows in n8n Cloud, copy their **Production HTTPS Webhook URLs** into Railway (`N8N_*_WEBHOOK_URL`), update `workflows/*.json` callback targets (`http://server:4000/...`) to `https://<railway-domain>/api/webhooks/n8n/callback`, and verify `X-M2W-Signature` / `N8N_WEBHOOK_SECRET`.

