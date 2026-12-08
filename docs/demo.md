# Demo

A five-minute offline walkthrough of the whole loop. No Google project, Twilio account, email domain or Stripe key is required.

## Setup

```bash
npm ci
cp .env.example .env
npm run seed
npm run start      # terminal 1
npm run worker     # terminal 2
```

Open <http://localhost:8787> and sign in as `owner@demo.test` / `demo-password-123`.

The seed prints the demo API key and location ID. If you lose them:

```bash
sqlite3 data/app.db "select id, name from locations; select id, slug from tenants;"
```

## 1. Create one request

```bash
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

Expected: `created: true`, a request ID and status `scheduled` (or `queued` if it is already inside the location's quiet hours).

Send the same request again with the same `externalId`. Expected: `created: false`, the same request ID, and no second row.

## 2. Run the worker

Either let the worker tick or force one:

```bash
curl -s -X POST http://localhost:8787/internal/tick \
  -H "x-admin-token: dev-only-admin-token"
```

Expected: a JSON tick report with `sent` incremented, not `dead`.

## 3. Open the customer experience

```bash
sqlite3 data/app.db "select token, status from requests order by created_at desc limit 1;"
```

| URL | What it proves |
|---|---|
| `http://localhost:8787/r/<token>` | Records the click and redirects to Google. There is no rating question before it. |
| `http://localhost:8787/f/<token>` | Collects private feedback from anyone, not just filtered customers. |
| `http://localhost:8787/u/<token>` | Opts out and suppresses future messages across every channel. |

The demo location is fictional, so the redirect lands on a Google search rather than a real review form. Add a real place ID in **Locations** to use a real link.

## 4. Inspect the admin

- **Dashboard** — funnel, rating mix, topics, complaint count and holdout state.
- **Requests** — status, scheduled time, channel, blockers and message attempts.
- **Reviews** — simulator reviews, sentiment, draft and reply controls.
- **Complaints** — SLA, acknowledgement and resolution.
- **Locations** — timezone, quiet hours, daily cap, QR download and Google connection.
- **Settings** — plan, API keys, tenant settings and billing simulator.
- **Onboarding** — the three-step activation path.

## 5. Prove the policy

Open the source, not just the UI:

- `src/policy.ts` — no rating branch; linter rules.
- `tests/policy.test.ts` — 3am, 9am and DST cases; gate and incentive rejection.
- `tests/flow.test.ts` — duplicate prevention, one follow-up, opt-out.
- `tests/failures.test.ts` — lease recovery, provider outage, strict retention.
- `tests/security.test.ts` — tenant isolation, CSRF/Origin, webhook signatures.

## Reset

```bash
rm -rf data
npm run seed
```

`data/` is ignored by Git. Do not point a demo at a production database.
