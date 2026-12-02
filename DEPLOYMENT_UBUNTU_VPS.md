# M2W Realty — Ubuntu VPS Self-Hosting Guide

This guide describes deploying **M2W Realty — AI Calling Studio** on an Ubuntu 22.04/24.04 VPS with Docker, MongoDB, Redis, n8n, and automatic HTTPS + WebSockets via Caddy.

---

## 1. Server Prerequisites

- Ubuntu 22.04+ VPS (2+ vCPU, 4 GB RAM recommended when running MongoDB, Redis, Node, Nginx, Caddy, and n8n together)
- DNS `A` record pointing your chosen subdomain (e.g. `calling.m2wrealty.example`) to your VPS public IPv4 address
- Docker Engine + Docker Compose plugin installed (`docker compose version`)
- Firewall (`ufw`) allowing only SSH (`22`), HTTP (`80`), and HTTPS (`443`). **Do not expose ports `27017` (MongoDB), `6379` (Redis), or `5678` (n8n) to the public internet.**

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

---

## 2. Configure Production Environment

Copy the root `.env.example` to `.env` and fill in strong secrets:

```bash
cp .env.example .env
```

Generate strong secrets:

```bash
openssl rand -hex 32   # use for JWT_SECRET
openssl rand -hex 32   # use for N8N_WEBHOOK_SECRET
openssl rand -hex 32   # use for SAMVAAD_WEBHOOK_SECRET
openssl rand -hex 32   # use for CRM_LOOKUP_TOKEN
```

Required fields in `.env`:

- `M2W_DOMAIN=calling.yourdomain.com`
- `CLIENT_ORIGIN=https://calling.yourdomain.com`
- `SARVAM_API_KEY=<your live Sarvam Model API key>`
- `JWT_SECRET=<generated 64-char hex>`
- `ALLOW_DEV_AUTH=false`
- `SKIP_SAMPLE_SEED=true`
- `N8N_WEBHOOK_SECRET=<generated 64-char hex>`
- `SAMVAAD_WEBHOOK_SECRET=<generated 64-char hex>`
- `CRM_LOOKUP_TOKEN=<generated 64-char hex>`
- `SARVAM_SAMVAAD_APP_ID=M2w-real-es-1ca006c2-df81`
- `SARVAM_SAMVAAD_DEPLOYMENT_ID=M2W-Realty--9492d89e-2e05`
- Optional for historical sync / WAV download: `SARVAM_ORG_ID`, `SARVAM_WORKSPACE_ID`, `SARVAM_ANALYTICS_API_KEY`

Keep `.env` permissions restricted (`chmod 600 .env`) and never commit it to Git.

---

## 3. Launch Stack with HTTPS (Caddy Overlay)

Run the base compose file together with `docker-compose.production.yml`:

```bash
docker compose -f docker-compose.yml -f docker-compose.production.yml up -d --build
```

Verify container health:

```bash
docker compose ps
docker compose logs -f server caddy
```

Notes:
- `server/Dockerfile` exposes port `4000` inside the Docker network (`docker-compose.production.yml` removes direct host port publishing so traffic routes strictly through Caddy over HTTPS/WSS).
- `infra/Caddyfile` proxies `/api/*` and `/ws/*` to `server:4000`, and `/...` to `client:80`, enabling automatic TLS certificates (required for browser microphone permissions `getUserMedia` on non-localhost origins).
- `n8n` remains bound only to `127.0.0.1:5678`. Manage it securely via an SSH tunnel (`ssh -L 5678:127.0.0.1:5678 user@vps-ip`) rather than opening port `5678` publicly.

---

## 4. Initial Admin Setup & Verification

1. Open `https://calling.yourdomain.com`.
2. Since `ALLOW_DEV_AUTH=false` in production, you will be prompted cleanly on first boot to create your initial Admin account (`POST /api/auth/setup`).
3. Visit **Integrations** in the dashboard:
   - Run **Test Sarvam Connectivity**
   - Verify DB (`mongodb`) and Queue (`bullmq-redis`) show connected
   - Import `workflows/*.json` into local `n8n` via SSH tunnel and activate Workflow A–D.
4. Visit **Settings** → **Remove All Sample Records** before importing real customer leads.

---

## 5. Backups & Upgrades

- **MongoDB backup:**
  ```bash
  docker compose exec mongodb mongodump --db m2w_calling_studio --archive=/tmp/m2w-backup.archive --gzip
  docker cp "$(docker compose ps -q mongodb)":/tmp/m2w-backup.archive ./backups/m2w-$(date +%F).archive
  ```
- **n8n data volume:** Back up the named Docker volume `m2w_n8n_data`.
- **Zero-downtime update:** Pull code and run `docker compose -f docker-compose.yml -f docker-compose.production.yml up -d --build`.
- **Migrating existing local JSON records into MongoDB:** If you recorded users/leads/calls locally in `server/data/m2w-local-db.json` first, copy that file onto the VPS (or mount it) and run:
  ```bash
  docker compose exec server node src/db/migrateLocalToMongo.js --dry-run
  docker compose exec server node src/db/migrateLocalToMongo.js
  ```
- **Connecting your live Sarvam Samvaad deployment over HTTPS:** See [SAMVAAD_INTEGRATION.md](./SAMVAAD_INTEGRATION.md).

