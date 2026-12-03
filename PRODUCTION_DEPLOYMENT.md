# Production Deployment Status

Checked on 2026-12-03. This report separates verified production checks from remaining setup and approval steps.

## Production state

- Vercel frontend `https://m2w-voice-calling.vercel.app` responds with HTTP 200. Its live JavaScript bundle contains the loopback OAuth relay UI and the outbound readiness gate from commit `1d044225`.
- Railway `/health`, `/ready`, and `/api/health` respond with HTTP 200. The backend reports production mode, MongoDB connected, and verified ping and read/write operations; local storage fallback is off.
- `/api/health` reports Sarvam and n8n configured, persistent queue mode, zero pending and failed events, and current CRM data sync. This confirms configuration and backend health, not an end-to-end n8n workflow execution.
- The signed call-webhook credential is configured, but `/api/health` still reports `publicWebhookReady: false` and `crmRuntimeReady: false`.
- Sarvam SSO can read the existing Riya agent on the active v7 deployment. The production script audit showed that the saved v49 draft still targeted the retired Sarvam agent and deployment. The draft's two target fields were corrected in Atlas. The script and existing version history were preserved.
- No agent version was published and no live call was initiated during this verification run.
- No Railway billing plan or Atlas network-access setting was changed during this work.

## Root cause and callback fix

The code used `PUBLIC_WEBHOOK_BASE_URL` for both webhooks and Sarvam's OAuth redirect. That made the provider receive a callback URL that was not registered for OAuth. The webhook URL and OAuth callback are now separate. For hosted sign-in without a provider-allowlisted HTTPS callback, the admin UI can use a local relay bound to `127.0.0.1:4010`; the relay forwards only the OAuth callback parameters to Railway and does not log authorization codes or tokens.

The relay must be running on the computer completing a relay sign-in. The current production Sarvam MCP session can read the active agent. Sarvam MCP publishing uses its own SSO session alongside the workspace API key used by the call runtime.

## Railway variables

The seven requested variable names are present in the Railway `server` service, and saved values were checked against the values supplied for deployment. Secret values are intentionally omitted:

- `MONGODB_URI`
- `SARVAM_API_KEY`
- `SAMVAAD_API_KEY`
- `SAMVAAD_WEBHOOK_SECRET`
- `CRM_LOOKUP_TOKEN`
- `INITIAL_ADMIN_EMAIL`
- `INITIAL_ADMIN_PASSWORD`

`PUBLIC_WEBHOOK_BASE_URL` remains reserved for CRM and Sarvam call webhooks. `SARVAM_OAUTH_CALLBACK_BASE_URL` is optional and should only be set when that exact hosted callback origin is allowlisted by Sarvam.

## Deployed code and Git

- Commit `786e4381` (`Fix Sarvam OAuth callback with loopback relay`) and commit `1d044225` (`Gate outbound calls on CRM runtime readiness`) are on `origin/main`.
- The OAuth commit separates webhook and callback configuration, adds the fixed local relay and UI flow, and adds relay/OAuth tests. The readiness commit keeps the Call Now confirmation closed unless the Sarvam line, public webhook, and CRM on_start runtime are verified. The Railway call endpoint also fails closed on a missing CRM runtime.
- Local MongoDB snapshots and backup JSON files were removed from the current Git tree and added to ignore rules. Their local copies were retained.
- Older public Git history still contains historical backup files with credential-related fields. This commit removes them from the current tree but does not rewrite published history. Scrubbing old history requires an explicitly approved force-push; rotate any historical credential that may still be active.

## Verification results

- `npm run check`: passed.
- `npm run check:workflow`: passed.
- `npm run build -w client -- --outDir /tmp/m2w-client-build --emptyOutDir`: passed.
- New OAuth relay tests: 4 passed.
- Full test suite: 88 passed, 8 failed. The same 8 tests also failed against the pre-change baseline, so these failures are not introduced by commit `786e4381`.
- Client production build passed after the outbound button gate change; the existing large-bundle warning remains.
- The server regression test `Sarvam Voice Agents can verify while Instant Outbound fails closed without CRM on_start verification` passed.
- Production frontend: HTTP 200; the deployed asset includes the relay UI and outbound readiness gate.
- Railway `/health`, `/ready`, and `/api/health`: HTTP 200; MongoDB verified with read/write checks.
- Draft authoring tests verify that production uses the configured Sarvam agent and deployment when an older draft carries retired IDs. The client production build and the MongoDB health and outbound runtime regression tests passed.
- Production draft sync passed after the target was corrected. The quality check then hit an existing unique customer-memory record because it wrote its practice caller to Atlas. The check now runs against a temporary practice caller without writing customer data, and a regression test passed. The live deployment still needs a successful quality run and publish approval.
- The n8n service answered `/healthz` with HTTP 200. Workflow execution still needs verification.

## Remaining steps

1. Retry preparation using the corrected v49 draft and verify the runtime mapping against the active Sarvam agent.
2. Obtain administrator approval for the prepared revision at the live publish screen.
3. After an approved publish, recheck CRM `on_start`, webhook delivery, and n8n execution. Place a live test call only after readiness passes and to the previously approved test recipient.
4. Decide whether to authorize a force-push that removes the historical backup files from public Git history; preserve a backup first and coordinate if anyone else uses the repository.
