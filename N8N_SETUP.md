# M2W Realty — n8n Automation Setup (Workflows A–D)

All four automation workflows under `workflows/` process **completed call outcomes, CRM follow-ups, site visit requests, and campaign telemetry**. Live microphone audio and WebSocket speech streaming run strictly in the Node.js Voice Orchestrator (`server/src/services/voiceOrchestrator.js`), never inside n8n.

---

## Workflows Included

| Workflow | File | Webhook Path | Purpose |
|---|---|---|---|
| **A** | `workflows/M2W-Realty-Sarvam-Call-Analysis.json` | `/webhook/m2w-realty-call-ended` | Analyze completed transcript via `sarvam-105b` and return structured M2W Realty lead fields (`site_visit_confirmed: false`) |
| **B** | `workflows/M2W-Realty-Lead-Followup.json` | `/webhook/m2w-realty-lead-followup` | Evaluate DNC + explicit `whatsapp_consent` rules and route `suppress_dnc`, `human_callback_only`, or `ready_for_approved_whatsapp_template` |
| **C** | `workflows/M2W-Realty-Site-Visit-Request.json` | `/webhook/m2w-realty-site-visit` | Enforce `site_visit_confirmed: false` and emit a human coordinator alert for Bambora Farms verification |
| **D** | `workflows/M2W-Realty-Campaign-Analytics.json` | `/webhook/m2w-realty-campaign-analytics` | Record campaign telemetry and document optional signed callback back into M2W CRM |

Validate all workflow JSON files anytime:

```bash
npm run check:workflow
```

---

## Local n8n Quick Start

Start loopback-only n8n alongside the app (`infra/compose.yml` or root `docker-compose.yml`):

```bash
npm run n8n:up
```

Open `http://127.0.0.1:5678`, import each JSON file in `workflows/` via **Import from File**, add a Header Auth credential on Workflow A (`api-subscription-key` = your Sarvam Model API key), save, and toggle **Active** for each workflow.

---

## Server Environment Variables (`server/.env` or root `.env`)

```dotenv
N8N_WEBHOOK_URL=http://127.0.0.1:5678/webhook/m2w-realty-call-ended
N8N_WEBHOOK_TEST_URL=http://127.0.0.1:5678/webhook-test/m2w-realty-call-ended
N8N_FOLLOWUP_WEBHOOK_URL=http://127.0.0.1:5678/webhook/m2w-realty-lead-followup
N8N_SITE_VISIT_WEBHOOK_URL=http://127.0.0.1:5678/webhook/m2w-realty-site-visit
N8N_CAMPAIGN_WEBHOOK_URL=http://127.0.0.1:5678/webhook/m2w-realty-campaign-analytics
N8N_WEBHOOK_SECRET=your_random_hex_secret
```

When `N8N_WEBHOOK_SECRET` is configured:
- Outbound dispatches from Node include `x-m2w-signature` (`HMAC-SHA256` over JSON body).
- Inbound callbacks to `POST /api/webhooks/n8n/callback` require a valid `x-m2w-signature` header and deduplicate CRM updates idempotently by `call_id`.

---

## Safety Rules

- Do **not** bind n8n port `5678` to `0.0.0.0` in production; keep it loopback-only (`127.0.0.1:5678`) behind SSH tunneling or authenticated reverse proxy.
- Never place live audio streams or Sarvam WebSockets inside n8n nodes.
- Never allow an automated workflow to flip `site_visit_confirmed` to `true` or infer WhatsApp consent.
