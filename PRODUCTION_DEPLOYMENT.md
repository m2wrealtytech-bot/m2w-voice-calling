# Production Deployment Status

Checked on 2026-12-02. This report records live observations; it does not claim an unverified login or database write succeeded.

## Current production state

- Frontend: `https://m2w-voice-calling.vercel.app` responds with HTTP 200.
- Backend: `https://server-production-d072f069.up.railway.app` is online, but its health and auth-status endpoints return HTTP 503.
- The latest Vercel deployment is Ready and serves the pushed `main` changes. The Vercel `/api/auth/status` route now reaches Railway and returns JSON `DATABASE_UNAVAILABLE`, rather than returning the frontend HTML.
- The app reports that MongoDB Atlas terminated the TLS handshake before authentication (`network_or_cluster_blocked`). The database has not passed its connection, ping, or write/read checks. Production login, reads, and writes therefore remain unavailable.
- The Atlas free cluster is active and the database user exists. The Atlas project access list contains specific IPs but not a confirmed Railway egress IP. No access-list changes have been made.
- Railway's Static Outbound IP feature is limited to the Pro plan. It is not enabled for this service. No plan upgrade or open-to-all-IP Atlas rule has been applied.

## Railway variables

All seven requested variable names are present in the Railway `server` service, and their saved values were checked against the values supplied for this deployment:

- `MONGODB_URI`
- `SARVAM_API_KEY`
- `SAMVAAD_API_KEY`
- `SAMVAAD_WEBHOOK_SECRET`
- `CRM_LOOKUP_TOKEN`
- `INITIAL_ADMIN_EMAIL`
- `INITIAL_ADMIN_PASSWORD`

Secret values are intentionally omitted from this report and from Git.

## Deployed code

The pushed changes include:

- A Vercel `/api/*` rewrite to the Railway backend.
- A production API-base fallback to the Railway host when `VITE_API_BASE_URL` is unset.
- Startup validation that rejects an invalid authentication-status response instead of presenting it as an empty user database.
- `.gitignore` rules for local environment files and removal of `server/.env` from the Git index while retaining the local file.

These changes are pushed to `main`; the latest known production commit is `adaedcca03db2ebb249eb4617793282a7681ce4f`.

## n8n and workflows

- The live backend health response reports `n8nConfigured: false`. No separate Railway n8n service was visible in the project.
- Four production workflow JSON files exist (call analysis, lead follow-up, site visit, and campaign analytics), plus a sample call file. Their JSON has `active: false`; no import or execution was verified.

## Live verification

- Frontend root: HTTP 200.
- Railway `/api/health`: HTTP 503; MongoDB is unverified and backend data mode is `local-json`.
- Railway `/api/auth/status`: HTTP 503 with `DATABASE_UNAVAILABLE`.
- Vercel `/api/auth/status`: HTTP 503 JSON from the backend, confirming the proxy path is working.
- Live login, database persistence, n8n execution, Sarvam calls, and end-to-end calling remain unverified because Atlas connectivity is blocked.
- No test suite was run during this deployment-status update.
