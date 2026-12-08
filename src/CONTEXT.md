# src — contract

## Inputs

- [../.env.example](../.env.example), loaded by Node's `--env-file-if-exists`.
- [../CONTEXT.md](../CONTEXT.md) for the current product boundary.
- [../docs/architecture.md](../docs/architecture.md), [../docs/compliance.md](../docs/compliance.md) and [../docs/security.md](../docs/security.md) for behaviour that must not drift.
- The SQLite database at `DATABASE_PATH`.

## Process

`server.ts` owns only the request lifecycle (body limit, rate-limit gate, auth lookup, error rendering) and startup. Route modules under `routes/` own one surface each: health, auth/setup, dashboard, reviews, requests, complaints, locations, settings, onboarding, public token pages, OAuth, the JSON API, provider webhooks and internal metrics. `http/` holds the shared context, router, responses, views, session handling, metrics and the SQLite-backed rate limiter. `worker.ts` owns the leased tick, queue, sends, sync, drafts, complaints and retention. Shared modules hold the policy engine, schemas, provider adapters, reporting, billing, readiness and cryptography.

The process is intentionally boring: no framework, no ORM, no build step, no service mesh. SQL is explicit and bound. Provider adapters are selected by environment and default to simulators. All tenant queries are scoped by `tenant_id`.

## Outputs

- HTTP responses and rendered HTML.
- Durable rows in SQLite: tenants, locations, customers, consent, service events, requests, messages, reviews, complaints, audit and usage.
- Structured worker tick report.
- Provider calls only when the corresponding `*_MODE` is live and configured.

## Check

```bash
npm run typecheck && npm test
```

Before changing retention, consent, attribution or tenant scoping, read the relevant test and add a failing case first. Do not weaken a check to make a test green.

## Boundaries

- No rating gate, incentive, fake review or staff quota.
- No review content in complaint summaries.
- No live provider call from a test.
- No secret in source or logs.
- No cross-tenant lookup that returns 403 for an object the caller cannot see; use 404.
