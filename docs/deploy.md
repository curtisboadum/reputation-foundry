# Deployment

The simplest commercially viable deployment is one small VPS running two Node
processes against one SQLite file, behind Caddy for TLS. No container runtime,
no managed database and no build step are required.

Target: 2 vCPU / 2 GB RAM / 40 GB SSD, Ubuntu 24.04 or Debian 12, Node 24+.
That is enough for roughly 100 businesses and 10,000 requests/month based on the
measured 3.3 KB/request and ~2,900 sends/s.

## 1. Install

```bash
# as a deploy user
sudo apt update && sudo apt install -y caddy sqlite3 curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

sudo mkdir -p /srv/reputation-foundry /var/lib/reputation-foundry
sudo chown -R deploy:deploy /srv/reputation-foundry /var/lib/reputation-foundry
cd /srv/reputation-foundry
# copy the project here, then:
npm ci --omit=dev
cp .env.example .env
```

Generate secrets and put them in `.env`:

```bash
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # API_KEY_PEPPER
openssl rand -hex 32   # ENCRYPTION_KEY
openssl rand -hex 32   # ADMIN_TOKEN
```

Production `.env` minimum:

```dotenv
NODE_ENV=production
PORT=8787
APP_URL=https://reviews.example.com
DATABASE_PATH=/var/lib/reputation-foundry/app.db
ADMIN_TOKEN=<random>
SESSION_SECRET=<random>
API_KEY_PEPPER=<random>
ENCRYPTION_KEY=<random 32-byte hex>
GOOGLE_MODE=simulator
SMS_MODE=simulator
EMAIL_MODE=simulator
WHATSAPP_MODE=simulator
STRIPE_MODE=simulator
```

`NODE_ENV=production` refuses to boot without HTTPS `APP_URL`, session secret,
API-key pepper and encryption key.

## 2. First account

```bash
cd /srv/reputation-foundry
npm run migrate
```

Start the service (below), open `https://reviews.example.com/setup`, and create
the first tenant/user. The setup route refuses once any user exists. Do **not**
run `npm run seed` in production; it creates a known demo password.

Add a location with its Google place ID. The QR code appears on the Locations
page. Collection works immediately; review sync and replies wait for Google
OAuth approval.

## 3. systemd

`/etc/systemd/system/reputation-foundry-web.service`

```ini
[Unit]
Description=Reputation Foundry web
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=deploy
Group=deploy
WorkingDirectory=/srv/reputation-foundry
EnvironmentFile=/srv/reputation-foundry/.env
ExecStart=/usr/bin/node src/server.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/reputation-foundry
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/reputation-foundry-worker.service`

```ini
[Unit]
Description=Reputation Foundry worker
After=network-online.target reputation-foundry-web.service
Wants=network-online.target

[Service]
Type=simple
User=deploy
Group=deploy
WorkingDirectory=/srv/reputation-foundry
EnvironmentFile=/srv/reputation-foundry/.env
ExecStart=/usr/bin/node src/worker.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/reputation-foundry

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now reputation-foundry-web reputation-foundry-worker
sudo systemctl status reputation-foundry-web reputation-foundry-worker
```

The worker polls every 30 seconds (configurable in `src/worker.ts`). If you
prefer cron, disable the worker unit and call:

```cron
* * * * * curl -fsS -X POST https://reviews.example.com/internal/tick -H "x-admin-token: $ADMIN_TOKEN" >/dev/null
```

Do not run both the worker unit and a per-minute cron tick; the lease prevents
corruption but the duplicate wakeups are pointless.

## 4. Caddy

`/etc/caddy/Caddyfile`

```
reviews.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8787

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
        X-Frame-Options "DENY"
    }
}
```

```bash
sudo systemctl reload caddy
```

Caddy obtains and renews the certificate. The Node process should bind to
localhost only (default `PORT=8787`; use a firewall to block external access).

## 5. Health and monitoring

| Endpoint | Auth | Use |
|---|---|---|
| `GET /healthz` | none | liveness; process uptime |
| `GET /readyz` | none | readiness; database writable |
| `GET /metrics` | `x-admin-token` | Prometheus text metrics |
| `POST /internal/tick` | `x-admin-token` | force a worker pass |

Minimum alerts:

- `/readyz` non-200 for 2 minutes.
- Worker unit not active, or no tick log for 10 minutes.
- `reputation_foundry_complaints_open` rising without acknowledgement.
- Dead messages > 0 for 15 minutes.
- Disk > 80%.
- TLS expiry (Caddy handles renewal; alert if it fails).

Logs go to journald:

```bash
journalctl -u reputation-foundry-web -f
journalctl -u reputation-foundry-worker -f
```

## 6. Backups

SQLite in WAL mode must be backed up with SQLite's own copy, not `cp` while
writes are in flight. The CLI uses `VACUUM INTO`, which produces a consistent
single-file snapshot:

```bash
cd /srv/reputation-foundry
npm run backup -- --out /var/backups/reputation-foundry/app-$(date +%F).db
```

Create `/usr/local/bin/reputation-foundry-backup`:

```bash
#!/usr/bin/env bash
set -euo pipefail
mkdir -p /var/backups/reputation-foundry
cd /srv/reputation-foundry
exec runuser -u deploy -- npm run backup -- --out "/var/backups/reputation-foundry/app-$(date +%F).db"
```

```bash
sudo chmod 755 /usr/local/bin/reputation-foundry-backup
```

Cron (runs as root so it can switch to the deploy user):

```cron
15 3 * * * /usr/local/bin/reputation-foundry-backup >> /var/log/reputation-foundry-backup.log 2>&1
```

Copy backups off the host (S3, Backblaze B2, rsync) and encrypt them. They
contain customer contact data and review text. Test a restore quarterly:

```bash
sudo systemctl stop reputation-foundry-web reputation-foundry-worker
cp /var/backups/reputation-foundry/app-2026-12-08.db /var/lib/reputation-foundry/app.db
chown deploy:deploy /var/lib/reputation-foundry/app.db
sudo systemctl start reputation-foundry-web reputation-foundry-worker
curl -fsS https://reviews.example.com/readyz
```

Keep 30 daily and 12 monthly snapshots; the 30-day review-content purge means
older backups may still contain purged text, so expire them on the same schedule.

## 7. Google OAuth

1. Create a Google Cloud project and enable the Business Profile APIs.
2. Request access to the Business Profile API (Google reviews the application;
   the stated turnaround is about 14 days).
3. Create an OAuth 2.0 Web client with redirect URI
   `https://reviews.example.com/oauth/google/callback`.
4. Set `GOOGLE_MODE=live`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
   `GOOGLE_REDIRECT_URI`.
5. In Locations, click Connect, choose the account/location, and save.
6. Optional Pub/Sub: create a topic, push subscription to
   `https://reviews.example.com/webhooks/google/pubsub`, set
   `GOOGLE_PUBSUB_TOKEN`, and add the header `x-webhook-token` in the push
   configuration. Without it, polling still works.

The third-party access model is the approval risk. Read
[compliance.md](compliance.md) and discovery.md before applying.

## 8. Messaging providers

**Twilio (SMS).** Buy an AU/US number, register the sender ID / A2P 10DLC
campaign, set `SMS_MODE=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`,
`TWILIO_FROM`. Set the inbound webhook to
`https://reviews.example.com/webhooks/twilio/inbound` and the status callback to
`/webhooks/twilio/status`. The app verifies `X-Twilio-Signature`; live mode
refuses unsigned webhooks if the token is missing.

**Resend (email).** Verify the sending domain, create an API key, set
`EMAIL_MODE=resend`, `RESEND_API_KEY`, `EMAIL_FROM`. Add a webhook to
`https://reviews.example.com/webhooks/resend` and set
`RESEND_WEBHOOK_SECRET` (the `whsec_` value). Live mode refuses webhooks without
the secret.

**Meta WhatsApp.** Create a WhatsApp Business account, a phone number ID, an
approved utility template named `review_request` with body variables for the
customer name, business name, service and link, then set `WHATSAPP_MODE=meta`,
`WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TOKEN`, `WHATSAPP_APP_SECRET`,
`WHATSAPP_VERIFY_TOKEN`. Set the callback URL to `/webhooks/whatsapp`. Template
category (utility vs marketing) changes the price by ~7x; confirm it in review.

**Stripe.** Create products/prices for Starter, Growth and Scale, set
`STRIPE_MODE=live`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and the three
`STRIPE_PRICE_*` IDs. Point the webhook to
`https://reviews.example.com/webhooks/stripe` with
`checkout.session.completed`, `customer.subscription.updated` and
`customer.subscription.deleted`. Live mode rejects unsigned events.

## 9. Upgrades

```bash
cd /srv/reputation-foundry
sudo systemctl stop reputation-foundry-worker
npm run backup -- --out /var/backups/reputation-foundry/pre-upgrade-$(date +%s).db
git pull            # or copy the new release
npm ci --omit=dev
npm run migrate
sudo systemctl restart reputation-foundry-web reputation-foundry-worker
curl -fsS https://reviews.example.com/readyz
```

Migrations are additive and run on startup; `npm run migrate` reports the schema
version. Take a backup before every upgrade. If a release changes the SQLite
schema destructively, it must ship an explicit migration and a rollback note -
none of the current migrations do.

## 10. What is still manual

- Google API approval and OAuth client creation.
- Twilio/Resend/Meta account setup and template approval.
- Stripe product/price creation.
- DNS and TLS (Caddy automates the certificate).
- Legal review of the tenant's privacy notice and consent basis.
- Customer-level erasure requests (manual SQL; see compliance.md).

## 11. Cost of this deployment

| Item | Monthly |
|---|---|
| 2 vCPU / 2 GB VPS | ~$6-12 |
| Off-host backup storage (10 GB) | ~$0.50 |
| Domain | ~$1 |
| TLS | $0 (Caddy/Let's Encrypt) |
| Monitoring | $0 (healthchecks + journald) |
| **Total infrastructure** | **~$7-14** |

At 20 businesses that is under $1/business/month for infrastructure; the cost
model uses $7/month and a 20-business share ($0.35 each). Messaging dominates
variable cost. See [costs.md](costs.md).
