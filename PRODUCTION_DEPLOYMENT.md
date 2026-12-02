# Production Deployment Status

Checked on 2026-12-02. This records observed live state and local changes without claiming unverified steps succeeded.

## Current production state

- Frontend: `https://m2w-voice-calling.vercel.app` responds over HTTPS.
- Backend: `https://server-production-d072f069.up.railway.app` is reachable but returns HTTP 503 for health and authentication status.
- Railway health reports MongoDB Atlas terminated the TLS handshake before authentication (`network_or_cluster_blocked`). Production CRM writes remain disabled until MongoDB connects and verifies.
- The Vercel project has `VITE_API_BASE_URL` set to the Railway backend and its latest manual production redeploy is Ready. The live page now reports it cannot reach the server because Railway is read-only while MongoDB is unavailable.
- The Vercel `/api/auth/status` path still returns the frontend HTML. The current bundle calls Railway directly through `VITE_API_BASE_URL`; the proxy rewrite below is prepared locally but not deployed.

## Local changes

- Added a Vercel `/api/*` rewrite to the existing Railway backend.
- Added a production API-base fallback to the existing Railway host when `VITE_API_BASE_URL` is unset, covering API and WebSocket URL construction while preserving a configured override.
- Made application startup reject an invalid authentication-status response instead of treating it as an empty user database.
- Added `.gitignore` rules for local environment files and removed `server/.env` from the Git index while retaining the local file.
- Added this deployment status report.
- Changes are committed locally on `main` after rebasing on the latest `origin/main`; they have not yet been pushed.

## Railway variables and Atlas

- The seven requested variable names are present in the Railway service. Railway masks their values, so the exact values supplied in chat have not been independently confirmed or replaced.
- Atlas must allow the Railway service's outbound IP and the cluster must be active. Atlas currently requires a fresh sign-in, so its Network Access allowlist has not been inspected or changed.
- The MongoDB URI and other credentials have appeared in conversation and in older repository history. Rotate exposed credentials in their respective providers, then update Railway. Do not commit replacement values.

## n8n and workflows

- Railway health reports n8n credentials/configuration as present, but no separate Railway n8n service was visible in the project's service list.
- Four production workflow JSON files exist (call analysis, lead follow-up, site visit, campaign analytics), plus a sample call file. Their JSON has `active: false`; no import or workflow execution was verified.

## Verification

- The last local verification run reported `npm run build`, `npm run check`, and `npm run check:workflow` passing; Vite warned about a chunk larger than 500 kB.
- `npm test` reported 82 passed and 8 failed. Failures included production-route expectations returning 503, a CRM runtime status expectation, a knowledge-base sync assertion, and a Sarvam workspace-mismatch fixture.
- Live API checks still return 503 because MongoDB is unavailable. Live login, database writes, n8n execution, Sarvam calls, and end-to-end calling remain unverified.
