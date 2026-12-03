# Production Deployment Status

Checked on 2026-12-03. This report separates verified production checks from local development results.

## Current production state

- Frontend: `https://m2w-voice-calling.vercel.app` responds with HTTP 200.
- Railway `/health` and `/ready` respond with HTTP 200. The backend reports production mode, MongoDB connected, ping verified, read/write verified, and no local-storage fallback.
- Production CRM diagnostics authenticate to the Sarvam Voice Agents workspace and find the existing agent, active v7 deployment, and phone line. The signed webhook credential is attached.
- Production CRM diagnostics still report the CRM `on_start` runtime as setup-required and block outbound calling until a published revision reads the current CRM script from the stable Railway URL. A local development session reports `on_start` healthy through a temporary Cloudflare tunnel; that local result does not prove the production callback is ready.
- Production `/api/health` reports n8n configured, but this alone is not a successful workflow execution. The CRM currently shows the last n8n webhook success as 15 Nov 2026.
- Sarvam publishing SSO is expired. Sarvam rejects the hosted HTTPS OAuth callback unless that exact URI is allowlisted. The production call API key and the publishing OAuth session are separate authentication paths.
- No live call was placed during these checks. No agent version was published, and no Railway billing or Atlas network-access settings were changed.

## Railway variables

All seven requested variable names are present in the Railway `server` service, and their saved values were checked against the values supplied for this deployment:

- `MONGODB_URI`
- `SARVAM_API_KEY`
- `SAMVAAD_API_KEY`
- `SAMVAAD_WEBHOOK_SECRET`
- `CRM_LOOKUP_TOKEN`
- `INITIAL_ADMIN_EMAIL`
- `INITIAL_ADMIN_PASSWORD`

`PUBLIC_WEBHOOK_BASE_URL` is for CRM and Sarvam call webhooks; it is not used as the OAuth redirect. If a hosted callback is allowlisted by Sarvam, set `SARVAM_OAUTH_CALLBACK_BASE_URL` to that exact origin. Otherwise, an administrator can use the loopback relay (`npm run sarvam:oauth-relay`) from the computer completing Sarvam sign-in.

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
