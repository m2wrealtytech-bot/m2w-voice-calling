# Production Deployment Status

Checked on 2026-12-02. This report records live checks and local source changes; it does not claim an unobserved deployment succeeded.

## Existing services

- Frontend: `https://m2w-voice-calling.vercel.app` responds over HTTPS.
- Backend: `https://server-production-d072f069.up.railway.app` is reachable.
- Backend health check: `https://server-production-d072f069.up.railway.app/api/health` returned HTTP 503.
- Backend authentication status returned HTTP 503 with `DATABASE_UNAVAILABLE`.
- Frontend `/api/auth/status` returned the Vercel HTML page instead of JSON. That explains the misleading initial-admin screen and the setup request's HTTP 405.

## Changes prepared locally

- Added a Vercel `/api/*` rewrite to the existing Railway backend.
- Added a production API-base fallback to the existing Railway host when `VITE_API_BASE_URL` is unset, covering API and WebSocket URL construction while preserving a configured override.
- Made application startup reject an invalid authentication-status response instead of treating it as an empty user database.
- Added `.gitignore` rules for local environment files and removed `server/.env` from the Git index while retaining the local file.
- The existing backend CORS preflight check allowed the production Vercel origin.

These changes have not been pushed or deployed.

## Database and authentication

Railway health reports MongoDB Atlas terminated its TLS handshake before authentication, categorized as `network_or_cluster_blocked`. The service says CRM writes remain disabled until MongoDB is verified. Check that the Atlas cluster is active and allow the Railway service's outbound IP in Atlas Network Access.

Because the database is unavailable, the production auth status and initial-admin seed cannot be verified. Values pasted in chat have not been applied to Railway. Once MongoDB is reachable, set the intended initial-admin credentials in Railway and confirm that the account is seeded before relying on login.

The repository's current `origin/main` includes a tracked `server/.env`. The file is now staged for removal from the index and ignored for future changes, but older Git history remains. Rotate the credentials stored there; do not add their replacement values to this report or Git.

## n8n and workflows

The repository contains four production workflow definitions (call analysis, lead follow-up, site visit, and campaign analytics), plus a sample call file. All four production JSON files pass `npm run check:workflow`. Their JSON says `active: false`; no deployed Railway n8n service, dashboard URL, active workflow, or production webhook URL could be verified from this environment. The local setup documentation describes loopback n8n, and the local environment references n8n Cloud.

## Verification

- `npm run build`: passed; Vite reports a bundle-size warning for a chunk larger than 500 kB.
- `npm run check`: passed.
- `npm run check:workflow`: passed for all four workflow definitions.
- `npm test`: 82 passed, 8 failed. Failures include production-route expectations returning 503, a CRM runtime status expectation, a knowledge-base sync assertion, and a Sarvam workspace-mismatch fixture.
- Live login, database writes, n8n execution, Sarvam calls, and end-to-end calling were not verified.

## Deployment access still needed

The authenticated browser host is unavailable, Railway and Vercel CLIs are not installed, and GitHub's HTTPS remote rejected a push dry run because no username credentials are available. The local changes remain unpushed. Restore an authenticated deployment session or authenticate the required CLIs to continue with Railway/Atlas configuration, GitHub push, Vercel redeploy, n8n provisioning, and live verification.
