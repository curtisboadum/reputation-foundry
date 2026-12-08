# Runbook

Use this when running the demo, deploying an instance, changing a provider, restoring a backup or responding to a failure. The production path is deliberately small: one VPS, two Node processes and one SQLite file.

## Outcome

A working instance where a completed service event becomes one consent-checked review request, the worker sends it inside quiet hours, the customer lands on the public review or private feedback page, the worker syncs and attributes Google reviews, and every complaint has an owner and an SLA.

**Never send a live message or call a live provider from the test suite.** Passing tests are not permission to contact a customer.

## Before anything

```bash
npm ci
npm run typecheck
npm test
npm run docs:check
```

Stop if anything is red. The test suite uses simulators and temporary databases; it does not need credentials.

## 1. Local demo

```bash
cp .env.example .env
npm run seed
npm run start      # terminal 1
npm run worker     # terminal 2
```

Open <http://localhost:8787>. Sign in with `owner@demo.test` / `demo-password-123`. The seed prints the demo API key and the location ID. If you need them again:

```bash
sqlite3 data/app.db "select id, name from locations; select id, slug from tenants;"
```

The demo uses `GOOGLE_MODE=simulator`, `SMS_MODE=simulator`, `EMAIL_MODE=simulator`, `WHATSAPP_MODE=simulator` and `STRIPE_MODE=simulator`. No outbound request leaves the machine.

### Exercise the loop

```bash
curl -s http://localhost:8787/healthz
curl -s http://localhost:8787/readyz
npm run doctor   # what is configured, what is missing, what only a real call can prove

curl -s -X POST http://localhost:8787/api/v1/service-events \
  -H "Authorization: Bearer rf_REPLACE_ME" \
  -H "Content-Type: application/json" \
  -d '{
    "externalId": "demo-job-001",
    "locationId": "loc_REPLACE_ME",
    "customer": { "name": "Sarah Mitchell", "phone": "0412 345 678" },
    "completedAt": "2026-12-08T02:00:00Z",
    "serviceType": "blocked drain",
    "staffName": "Alex",
    "amountCents": 24000
  }'
```

If the response is `scheduled`, wait for quiet hours or force a tick:

```bash
curl -s -X POST http://localhost:8787/internal/tick \
  -H "x-admin-token: dev-only-admin-token"
```

Find the token:

```bash
sqlite3 data/app.db "select token, status from requests order by created_at desc limit 3;"
```

Open `http://localhost:8787/r/<token>` (redirects to Google), `/f/<token>` (private feedback) and `/u/<token>` (opt-out). Repeat the same `externalId`: the API must return the existing request and must not create a second row.

## 2. Production install

Target: Ubuntu 24.04 or Debian 12, 2 vCPU, 2 GB RAM, 40 GB SSD, Node 24+, Caddy.

```bash
sudo apt update && sudo apt install -y caddy sqlite3 curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs

sudo mkdir -p /srv/reputation-foundry /var/lib/reputation-foundry
sudo chown -R deploy:deploy /srv/reputation-foundry /var/lib/reputation-foundry
cd /srv/reputation-foundry
npm ci --omit=dev
cp .env.example .env
```

Generate independent secrets:

```bash
openssl rand -hex 32   # SESSION_SECRET
openssl rand -hex 32   # API_KEY_PEPPER
openssl rand -hex 32   # ENCRYPTION_KEY
openssl rand -hex 32   # ADMIN_TOKEN
```

Minimum production environment:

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

`NODE_ENV=production` refuses to start without HTTPS `APP_URL`, session secret, API-key pepper, encryption key and admin token. Do not run `npm run seed` in production; it creates a known demo password. Open `/setup` to create the first real account, then add a location with its Google place ID.

The complete systemd, Caddy, health-check and provider setup is in [deploy.md](deploy.md).

## 3. Backup

SQLite WAL must be copied with SQLite, not `cp`, while writes are in flight. The CLI uses `VACUUM INTO`:

```bash
npm run backup -- --out /var/backups/reputation-foundry/app-$(date +%F).db
```

Keep 30 daily and 12 monthly snapshots, encrypt them and copy them off the host. They contain customer contact data and review text. Test a restore quarterly:

```bash
sudo systemctl stop reputation-foundry-web reputation-foundry-worker
cp /var/backups/reputation-foundry/app-2026-12-08.db /var/lib/reputation-foundry/app.db
chown deploy:deploy /var/lib/reputation-foundry/app.db
sudo systemctl start reputation-foundry-web reputation-foundry-worker
curl -fsS https://reviews.example.com/readyz
```

## 4. Upgrade

```bash
cd /srv/reputation-foundry
sudo systemctl stop reputation-foundry-worker
npm run backup -- --out /var/backups/reputation-foundry/pre-upgrade-$(date +%s).db
git pull
npm ci --omit=dev
npm run migrate
sudo systemctl restart reputation-foundry-web reputation-foundry-worker
npm run doctor
curl -fsS https://reviews.example.com/readyz
```

The service refuses to boot when a live provider is enabled without its required
variables. `npm run doctor` lists exactly which ones are missing before a restart
surprises you.

Migrations are additive and run on startup. A destructive migration must ship an explicit rollback note; none of the current migrations are destructive. Take a backup before every upgrade, not only the ones that look risky.

## 5. Health and alerts

| Endpoint | Auth | Use |
|---|---|---|
| `GET /healthz` | none | Liveness and uptime |
| `GET /readyz` | none | Database reachability plus live-provider readiness; returns 503 when a live mode is incomplete |
| `GET /metrics` | `x-admin-token` | Prometheus text metrics |
| `POST /internal/tick` | `x-admin-token` | Force one worker pass |

Alert on `/readyz` failing for two minutes, the worker unit being inactive, no tick log for ten minutes, dead messages, rising unacknowledged complaints, disk above 80% and TLS renewal failure.

```bash
journalctl -u reputation-foundry-web -f
journalctl -u reputation-foundry-worker -f
```

## 6. Incident response

1. **Contain.** Rotate `ADMIN_TOKEN`; set the affected provider to `simulator` or suspend the tenant (`status='suspended'`) to stop outbound traffic.
2. **Preserve.** Keep `audit_log`, `messages`, `webhook_events` and journald logs. Do not delete the database or the WAL.
3. **Assess.** Identify whether the incident is credential exposure, cross-tenant access, a webhook forgery, a messaging fault or data retention. The threat model is in [security.md](security.md).
4. **Rotate.** `SESSION_SECRET` invalidates sessions; `API_KEY_PEPPER` invalidates API keys; `ENCRYPTION_KEY` requires re-encrypting provider tokens. Keep the old encryption key until migration is complete.
5. **Notify.** Follow the tenant contract and the statutory privacy deadline. Restore from a pre-incident backup only after the entry point is found.

## 7. Live provider checklist

Do not flip a mode to live until all of the following are true:

- Google Cloud project approved and OAuth redirect URI matches `APP_URL`.
- `GOOGLE_MODE=live` with client ID, secret, redirect URI and optional Pub/Sub token.
- Twilio sender/A2P registration complete and `TWILIO_AUTH_TOKEN` set.
- Resend domain verified and `RESEND_WEBHOOK_SECRET` set.
- Meta template approved as **utility**; app secret and verify token set.
- Stripe products/prices created and webhook secret set.
- LLM endpoint, if used, has a DPA and no-training terms; `LLM_MODE=http`.
- A test tenant with a real phone/email you control has completed the loop.
- A rollback to simulator has been rehearsed.

## Rules that do not bend

- Never send a live message from a test fixture.
- Never weaken the linter or the retention job to make a demo look better.
- Never mark a reply published when the provider call failed.
- Never turn off signature verification in live mode.
- Never commit `.env`, `data/`, a database, a recording or a customer export.
- Passing every check yields a working reference implementation, not permission to deploy to a customer without the external approvals.
