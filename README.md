# Reputation Foundry

[![CI](https://github.com/curtisboadum/reputation-foundry/actions/workflows/ci.yml/badge.svg)](https://github.com/curtisboadum/reputation-foundry/actions/workflows/ci.yml)
![Node 24+](https://img.shields.io/badge/node-24%2B-339933)
![SQLite WAL](https://img.shields.io/badge/sqlite-WAL-003B57)
![Tests 58/58](https://img.shields.io/badge/tests-58%2F58-2ea44f)
![Status reference implementation](https://img.shields.io/badge/status-v0.1%20reference-E7B75F)
![Licence MIT](https://img.shields.io/badge/licence-MIT-2ea44f)

**A production-shaped template for building an AI reputation management system.** It is Google-first, multi-tenant, and built around a policy engine that makes review gating, incentives, staff quotas and duplicate asks structurally impossible. The full request, review, complaint and billing loop runs offline against simulators, with measured tests and a real benchmark behind it.

[Case study](docs/case-study.md) · [Architecture](docs/architecture.md) · [Engineering notes](docs/engineering-notes.md) · [Runbook](docs/runbook.md) · [Project page](https://curtisboadum.github.io/reputation-foundry/)

> **What this is:** a working reference implementation and starting point for a reputation product. It gives you the data model, policy layer, request lifecycle, provider boundaries, AI-assisted reply workflow, worker, admin UI, API, billing model, tests and operating documentation.
>
> **What this is not:** a turnkey SaaS, a multi-platform review suite, or proof of live Google approval. Google Business Profile access, messaging accounts, Stripe and an LLM endpoint require credentials or approval. Conversion and holdout lift require real tenants. Every one of those limits is stated below and in the [case study](docs/case-study.md).

![Reputation Foundry architecture](docs/assets/architecture.svg)

## Why this repository exists

Most reputation tools are sold as a feature list. The hard part is not the list. It is making a system that can ask every customer the same way, survive a platform policy review, avoid messaging the same person twice, retain review data for exactly as long as the API allows, and prove whether the ask actually caused a review.

This repository is the foundation for that system, not a mock-up of one:

- **The policy is executable.** Rating gates, incentive language, staff quotas and duplicate requests are not settings that can be switched off. The paths do not exist.
- **Attribution has a control group.** Click-through is exact, name matching is labelled heuristically, and a randomised 10% holdout supports a two-proportion test. The system can say “not enough data” instead of inventing a win.
- **The critical path is small.** Two Node processes, one SQLite file in WAL mode, and two runtime dependencies. No n8n, Supabase, Next.js, container runtime or managed queue is required for v1.
- **The providers are swappable.** Google, SMS, email, WhatsApp, billing and LLM calls sit behind explicit adapters. Simulators are the default; live mode is configuration plus credentials.
- **The evidence is reproducible.** `npm test`, `npm run bench`, `npm run typecheck` and `npm audit --omit=dev` produce the numbers quoted here.

## What is implemented

| Area | Behaviour |
|---|---|
| Tenant model | Hard tenant isolation across users, locations, customers, requests, reviews, complaints, usage and audit rows |
| Customer intake | Idempotent service events keyed by tenant + external ID; E.164 phone normalisation; existing-customer consent basis |
| Channels | Twilio SMS, Resend email, Meta WhatsApp utility template, per-location QR code |
| Policy engine | Consent, suppression, cooldown, plan cap, daily cap, quiet hours, holdout, message linter, reply linter |
| Timing | Completion + 2 hours, shifted into the location's local 09:00–19:00 window; one reminder at day 5 |
| Duplicate prevention | One request per service event; queue guard prevents retry duplication; global opt-out by channel + address hash |
| Review sync | Google Business Profile v4 read/reply adapter, incremental and forced sync, per-location failure isolation |
| Attribution | Token click-through, first-name match, randomised holdout, significance test, honest “insufficient data” state |
| AI | Local sentiment/topic extraction; template drafts or OpenAI-compatible HTTP drafts; human approval by default |
| Complaints | Auto-open from 1–2 star public reviews or private negative feedback; SLA, acknowledgement, escalation, resolution |
| Reporting | Funnel, source mix, ratings, topics, complaint load and holdout lift, all tenant/location scoped |
| Billing | Trial, Starter, Growth and Scale plans; request/location caps; Stripe Checkout and signed webhooks; simulator |
| Operations | Lease-based worker, retry/backoff, dead-letter state, `/healthz`, `/readyz`, `/metrics`, audit log, `VACUUM INTO` backup |
| Security | scrypt passwords, hashed sessions, CSRF + Origin checks, API-key pepper, AES-256-GCM provider tokens, webhook HMACs |

## The five design decisions that matter

### 1. Compliance is a code path, not a checkbox

Every customer receives the same `/r/:token` link. There is no satisfaction question before Google, no rating branch, no reward field and no staff leaderboard. The private feedback page is offered to everyone, including customers who later leave a low public rating. The outbound and reply linters block incentive, conditional, pressure and rating-influence language. See [compliance.md](docs/compliance.md) for the policy mapping.

### 2. Attribution without a Google parameter

Google does not tell a business which request produced a review. The build records three separate signals instead of pretending one is exact:

1. **Click-through** — the first-party token link records the click before redirecting to Google.
2. **Name match** — a new review can be matched to the most recent eligible customer with the same first name, but it is labelled heuristic.
3. **Randomised holdout** — 10% of eligible customers are not asked. The reporting layer compares review rates and runs a two-proportion z-test.

The benchmark runs equal organic review rates in both arms and returns a null result (latest run: +0.21 pp, p = 0.87). That is deliberate: the measurement must not manufacture significance.

### 3. Idempotency at the schema and queue layers

A repeated `POST /api/v1/service-events` returns the existing event and never creates a second request. The queue only selects requests with no message, so a provider timeout cannot spawn a duplicate on the next tick. Global suppression is keyed by channel and normalised address hash, not by tenant.

### 4. Retention that matches the API terms

Google review text and reviewer names are purged after 30 days by default. Complaint summaries never copy the review text. Strict mode deletes the review row rather than inventing a neutral rating. Daily rating aggregates are kept for 90 days. The reasoning and the trade-off are documented in [compliance.md](docs/compliance.md).

### 5. AI with a narrow licence

Sentiment and topics are computed locally; no customer text leaves the deployment unless `LLM_MODE=http` is explicitly configured. The default reply engine is deterministic templates. When a tenant opts into auto-publishing, a reply may publish only if the rating is at least 4, there is no open complaint, the reply linter passes, and the review has not already been answered. Everything else waits for a person.

## How it works

```mermaid
flowchart LR
  A[Service event API] --> B[Eligibility + policy]
  Q[QR / public link] --> C[Tokenised request]
  B -->|blocked| X[Return blockers]
  B -->|holdout| H[Control group]
  B -->|scheduled| C
  C --> D[Worker queue]
  D --> E[SMS / email / WhatsApp]
  C --> F[Click → Google]
  F --> G[Google review sync]
  G --> I[Attribution + sentiment + complaint]
  I --> J[AI draft or template]
  J --> K{Human approval}
  K -->|approved| L[Google reply]
  C --> M[Private feedback]
  M --> N[Complaint SLA]
```

The HTTP service and worker are separate processes sharing one SQLite database. The HTTP process keeps a 30-second fallback tick so a missing worker does not stop the queue; the lease makes it a standby, not a second worker. Provider adapters default to simulators, so the whole loop is testable without a Google project, a Twilio account or an email domain. A deeper walkthrough, including the state machine and the rejected alternatives, is in [architecture.md](docs/architecture.md).

## Evidence, not assertions

| Check | Result |
|---|---|
| `npm test` | **58/58 pass**, including policy, flow, security, billing, reporting, messaging and failure injection |
| `npm run typecheck` | Pass (`tsc --noEmit`, strict) |
| `npm audit --omit=dev` | **0 vulnerabilities** on 2026-12-08 |
| Load benchmark | 3,000 requests at **~2,000 creations/s**, **~2,900–3,140 sends/s**, 147–150 reviews synced and attributed in **~2.3 s**, **9.4 MB** database |
| Reporting query | **4 ms** over 30 days at benchmark size |
| Live HTTP smoke | Login, dashboard, worker tick, review redirect, private feedback and unsubscribe paths exercised on localhost |
| Migration + backup | v1→v2 migration and `VACUUM INTO` snapshot verified |
| Holdout sanity | Equal synthetic rates produced a null result, not a fake lift |

These are local measurements, not production SLAs. The benchmark uses an in-memory transport and simulator, so real provider latency will dominate throughput. Method, caveats and capacity envelope: [benchmarks.md](docs/benchmarks.md).

## Quick start

Requires **Node 24+** (tested on Node 26.13.1). SQLite is built into Node; no database server is needed.

```bash
npm ci
cp .env.example .env
npm run seed
npm run start      # terminal 1 — http://localhost:8787
npm run worker     # terminal 2
```

Demo login: `owner@demo.test` / `demo-password-123`. `npm run seed` prints an API key for the demo tenant. The default modes are simulators, so no external account is required.

Create a request:

```bash
curl -X POST http://localhost:8787/api/v1/service-events \
  -H "Authorization: Bearer rf_..." \
  -H "Content-Type: application/json" \
  -d '{
    "externalId": "job-1042",
    "locationId": "loc_...",
    "customer": { "name": "Sarah Mitchell", "phone": "0412 345 678" },
    "completedAt": "2026-12-08T02:00:00Z",
    "serviceType": "blocked drain",
    "staffName": "Alex",
    "amountCents": 24000
  }'
```

Repeating the same `externalId` returns the existing event and does not create a second request. The response includes the request ID, status (`scheduled`, `holdout`, `queued` or `blocked`), blocker codes and scheduled time.

Force a worker pass without starting the worker:

```bash
curl -X POST http://localhost:8787/internal/tick \
  -H "x-admin-token: dev-only-admin-token"
```

The seeded demo uses a fictional location, so the token redirect goes to a Google search page rather than a real business. Add a real place ID in **Locations** to use a live review link.

## Repository map

```text
src/                  HTTP service, worker, policy, providers, billing, reporting, CLI
tests/                58 tests against real SQLite, HTTP and provider simulators
bench/                Reproducible load/measurement benchmark and committed result
discovery/            REA capture scenario and public-evidence artifact
docs/                 Architecture, case study, engineering notes, runbook, security, costs
scripts/              Documentation link checker
AGENTS.md             Agent routing file (read this first)
CONTEXT.md            Project contract: identity, invariants, status, check
```

Each working folder has its own `CONTEXT.md` naming its inputs, job, output and check. That is the ICM structure used here: the repository itself explains where work enters, where it is processed and how it is verified.

## Documentation

| Read this | For |
|---|---|
| [Case study](docs/case-study.md) | The brief, the build, the evidence, the defects and what it does not prove |
| [Architecture](docs/architecture.md) | Components, data model, lifecycle, attribution maths, failure model and scaling path |
| [Engineering notes](docs/engineering-notes.md) | The bugs that changed the design and the tests that pin them |
| [Runbook](docs/runbook.md) | Local demo, deployment, backup, upgrade and incident sequence |
| [Discovery](docs/discovery.md) | Google/FTC/privacy evidence, competitor teardown and the decisions it forced |
| [Compliance](docs/compliance.md) | Policy mapping, consent, retention, AI use and data-subject requests |
| [Security](docs/security.md) | Threat model, controls, verified tests and residual risk |
| [Benchmarks](docs/benchmarks.md) | Method, measured throughput, storage, capacity and caveats |
| [Costs](docs/costs.md) | Cost per request, review, location and business; plan margins |
| [Comparison](docs/comparison.md) | Competitor mechanisms and the narrower v1 bet |
| [Reviews](docs/reviews.md) | Six adversarial review passes and the defects they found |
| [Deployment](docs/deploy.md) | Single-VPS systemd/Caddy deployment, health checks and backups |

## Status and deliberate limits

- **Google live mode is not tested.** The adapter and simulator are implemented; Google Business Profile API approval and OAuth credentials are external dependencies. Link and QR collection work without them; sync and replies do not.
- **Twilio, Resend, Meta WhatsApp, Stripe and LLM calls are not live-tested.** Contract tests and simulators cover the application side. No live account was used.
- **Conversion, click-through and holdout lift are modelled, not measured on customers.** The benchmark tests the measurement machinery, not the market.
- **Google only.** No Facebook, Yelp, TripAdvisor or listings aggregation.
- **No agency console.** Multi-tenant isolation is complete, but one login cannot switch across client businesses.
- **No MFA, SSO or customer self-service erasure.** Documented gaps, not solved controls.
- **No external penetration test.** The security evidence is automated tests and code review, not a third-party assessment.

This is a template because those boundaries are explicit. It is useful precisely because it does not pretend an approval, a credential or a customer pilot has already happened.

## Licence

**MIT.** See [LICENSE](LICENSE). You can use, fork, modify and ship this commercially, provided the copyright and permission notice stay with it.

The Reputation Foundry and FlowAudit names, marks and brand assets are outside that grant. If you fork this for a product or a client, replace them with your own brand.

If you build on it, the most useful pull requests are the unglamorous ones: another provider adapter, a policy or retention edge case, or a benchmark that keeps the holdout honest. Run `npm run check` before opening one; it is the same gate CI uses.
