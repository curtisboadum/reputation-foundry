# Architecture

> **Template boundary.** This document describes the v0.1 reference implementation. The simulator path is complete and tested; the live Google, messaging and billing paths are adapters behind the same interfaces, not certified integrations. See [case-study.md](case-study.md) for the evidence boundary.

## 1. Goals and non-goals

**Goals**

- One deployment can serve many unrelated local businesses with hard tenant
  isolation.
- The critical path has no visual workflow engine, no second datastore and no
  build step.
- Adding a customer is one API call; adding a location is one form.
- Every outbound message is policy-checked before it is queued.
- Conversion is measured against a randomised holdout, not inferred from a
  dashboard.
- A single small VPS can run the product for dozens of businesses.

**Non-goals for v1**

- A native mobile app, a page builder, social media management, or a full CRM.
- Scraping Google Maps or creating reviews programmatically. Neither exists as a
  legitimate API.
- Rating gating, review incentives, review removal or staff leaderboards. These
  are prohibited and are not implemented.
- Exactly-once delivery to an external provider. The system guarantees at-most-one
  request per service event and idempotent click/opt-out handling; a provider
  can still deliver a duplicate after a network timeout.

## 2. Topology

```
                    TLS / Caddy
                        |
          +-------------+-------------+
          |                           |
   Node HTTP service            Node worker
   - admin UI + JSON API        - one lease at a time
   - public /r /f /u pages      - queue, send, retry
   - OAuth callbacks            - Google sync, drafts
   - provider webhooks          - complaints, purge
          |                           |
          +------------+--------------+
                       |
                 SQLite (WAL)
                       |
              encrypted provider tokens
```

Both processes run the same image and read the same `DATABASE_PATH`. The worker
can be replaced by `POST /internal/tick` from cron; the lease makes concurrent
ticks safe either way. The HTTP process also schedules a 30-second fallback tick
through the same lease, so a missing worker does not silently stop the queue. In
the production layout the dedicated worker performs the normal loop; the web
tick is a standby, not a second worker.

### Why a separate worker

HTTP latency and batch work have different failure modes. A slow Google sync
must not block a customer opening a review link, and a provider timeout must not
turn into an HTTP 500 for the business sending a service event. The worker also
gives a clean place to hold the lease and to run retention jobs.

### Why SQLite

The data volume is small: 3,000 requests produced a 10.2 MB database including
messages, audit rows, consent history and reviews (3.55 KB/request). SQLite in WAL mode handles
this workload on one node, backs up by copying one file, and removes a managed
database bill. The trade-off is a single writer and no horizontal scale-out; both
are acceptable at the target size and documented as limits.

## 3. Data model

| Table | Purpose | Key constraints |
|---|---|---|
| `tenants` | Business account, plan, status, timezone, JSON settings | unique slug |
| `users` | Admin logins | email unique per tenant; scrypt hash |
| `sessions` | Hashed session tokens, expiry, CSRF secret | token hash primary key |
| `api_keys` | Machine credentials | prefix indexed; SHA-256(secret + pepper) |
| `locations` | Physical location, place ID, Google resource name, quiet hours, daily cap | tenant FK |
| `customers` | Name, normalised email/E.164 phone | unique (tenant, email) and (tenant, phone) |
| `consents` | Current per-channel grant/deny with basis, source, IP hash, text version | unique (tenant, customer, channel) |
| `consent_events` | Append-only history of every consent change | indexed by tenant/customer/time |
| `suppressions` | Global opt-out keyed by channel + address hash | checked before every send |
| `service_events` | Completed job, amount, staff, external ID | unique (tenant, external_id) |
| `requests` | One review ask: token, channel, status, holdout flag, schedule, attribution | unique service_event; unique token |
| `messages` | Rendered outbound message, attempts, provider ID, delivery status | request FK |
| `google_credentials` | OAuth refresh/access token, encrypted | one per location |
| `reviews` | Synced Google review, sentiment, topics, reply state | unique (location, google_review_id) |
| `review_tombstones` | Non-content marker for strict-retention deletions | primary key (tenant, google_review_id) |
| `review_stats` | Daily rating counts, not review content | unique (location, day) |
| `complaints` | Severity, SLA, status, resolution | review/feedback link |
| `feedback` | Private negative/neutral feedback | request link |
| `audit_log` | Actor, action, entity, JSON detail | indexed by tenant/time |
| `usage_events` | Billable request/send events | indexed by tenant/kind/time |
| `webhook_events` | Provider event IDs for idempotency | unique (provider, event_id) |
| `locks` | Worker lease | single row `worker` |
| `settings` | Deployment-level key/value | - |

Review text and reviewer display name are nullable and are overwritten by the
retention job after 30 days. Ratings are kept for aggregate reporting unless
`STRICT_CONTENT_RETENTION=true`, in which case the rating is removed too.

## 4. Request lifecycle

```
service event (idempotent)
        |
   eligibility
   ├─ no consent / suppressed / cooldown / plan cap / daily cap -> blocked
   ├─ randomised holdout (default 10%) ------------------------> holdout
   └─ schedule = completion + delay, moved into quiet hours ---> scheduled
                                                                   |
                                              worker queues message
                                                                   v
                                                                 queued
                                                                   |
                                             send success -----> sent
                                             transient error --> retry (jittered)
                                             permanent error --> failed
                                                                   |
                                          click token ----------> clicked
                                                                   |
                                          review matched -------> reviewed
```

A request is created only once per service event. `queueDueRequests` additionally
requires that no message exists for the request, which prevents a retry from
spawning a second message. Follow-ups are a separate insert guarded by
`follow_up_sent_at IS NULL` and only for requests that were sent, not clicked and
not already holding a review.

### Eligibility order

1. Tenant is active and within its plan.
2. Location exists and belongs to the tenant.
3. Customer has a channel address and a consent record whose status allows the
   chosen channel; email may use an `existing_customer` basis.
4. Address is not in global `suppressions`.
5. No request for this customer inside the cooldown window.
6. Monthly plan allowance and the location's daily cap are not exhausted.
7. Deterministic holdout bucket (SHA-256 of tenant seed + customer ID) decides
   treated vs control.

The blockers are returned to the caller rather than silently dropped, so an
integration can surface "no consent" to the business.

### Timing

Default: service completion + 2 hours, then shifted forward to the location's
local quiet window (09:00-19:00). A job completed at 21:00 is asked at 09:00 the
next day. One reminder is scheduled at +5 days, at the next allowed window. These
are defaults, not laws: both are tenant settings and both are A/B-testable.

The 2-hour default resolves a real contradiction in the evidence. Vendor data
claims immediate asks convert best; field experiments show pressure and reactance
reduce response quality. A short delay after completion is the compromise, and
the holdout measures whether it actually helps.

## 5. Attribution

Three independent signals, because Google provides no attribution parameter:

1. **Exact click-through.** Every message uses a first-party `/r/:token` link.
   Opening it records a click before redirecting to Google. This is exact for the
   click, not for the resulting review identity.
2. **First-name match.** A new review is matched to the most recent eligible
   request whose customer first name equals the reviewer's first name. Ambiguous
   matches are not treated as proof; the UI labels the method.
3. **Randomised holdout.** 10% of eligible customers are not asked. The reporting
   layer compares treated and control review rates and runs a two-proportion
   z-test. This is the only signal that can support a causal claim.

The review row records `attribution_method = 'name_match'` only when a first-name
match is found; otherwise it is null. Click-through lives on the request
(`clicked_at`) and the holdout is a request flag, so the dashboard reports all
three signals separately and never presents name-match as exact.

## 6. Google integration

- OAuth 2.0 authorization code flow with `access_type=offline`.
- Scopes: `https://www.googleapis.com/auth/business.manage`.
- The account/location chooser stores the Google resource name per location.
- Reviews are read from the Business Profile v4 `accounts/{a}/locations/{l}/reviews`
  endpoint, newest first, with `pageToken` pagination.
- Replies use `PUT .../reviews/{reviewId}/reply`.
- Pub/Sub push is optional; the worker also polls every `GOOGLE_POLL_MINUTES`
  (default 6 hours) so a missed notification is not a permanent outage.
- Simulator mode implements the same interface against an in-memory store.

The first sync of a location is treated as a baseline import: existing reviews are
stored but not attributed. Subsequent syncs attribute new reviews. "Baseline" is
tracked by `locations.last_synced_at`, not by the review count, because a location
can legitimately have zero reviews on its first sync. The marker is durable even
after the 90-day `review_stats` purge.

**Known external risk.** Google's third-party API policy is ambiguous about a
multi-tenant tool holding per-client OAuth tokens. The application must disclose
this model. If Google refuses, the commercial fallback is a review-aggregator
API (for example Shout About Us) while keeping the same internal interface. This
is documented in discovery.md and is not hidden behind an assumption.

## 7. AI and replies

Sentiment is computed locally from a lexicon with negation handling; topics are
keyword clusters (wait time, price, quality, staff, communication, cleanliness).
No customer text leaves the deployment unless `LLM_MODE=http` is explicitly set.

Reply drafting has two engines:

- **Template engine (default, offline).** Category-specific, references the
  reviewer's actual topic when present, never argues, never offers compensation,
  signs with the business name.
- **HTTP engine (optional).** OpenAI-compatible chat completions with a strict
  system prompt and a 20-second timeout. A failure falls back to the template.

Auto-publish is off by default. When a tenant explicitly enables it, a reply may
publish only if: rating >= 4, no open complaint, the reply passes the reply
linter, and the review is not already replied. Everything else waits for a human.

## 8. Failure model

| Failure | Behaviour |
|---|---|
| SMS/email/WhatsApp transient (429/5xx/timeout) | message `retry`, exponential backoff 1/5/30/120/720 min plus 0-30s jitter |
| Permanent provider error (4xx except 429) | message `dead`, request `failed`, audit row, no retry |
| Max attempts exhausted | message `dead`; visible in requests; no infinite loop |
| Google sync fails for one location | error recorded in the tick report and audit; other locations continue |
| Worker crashes mid-tick | lease expires; next worker reclaims; idempotent request creation prevents duplicates |
| Duplicate webhook | `webhook_events` unique key prevents duplicate processing |
| Reply publish fails | three attempts, then `failed`; never silently marks published |
| Clock/timezone error | quiet-hour calculation falls back to tenant timezone; invalid timezone is rejected by Intl |
| Database locked | busy timeout + WAL; worker serialises writes through the lease |

The tick report is a structured object (`queued`, `sent`, `retried`, `dead`,
`newReviews`, `drafts`, `publishedReplies`, `escalated`, `purgedReviews`,
`errors`). It is returned by `/internal/tick` and logged by the worker.

## 9. Security boundaries

- Admin UI: session cookie (HttpOnly, SameSite=Lax, Secure in production), CSRF
  token on every state-changing form, origin check, per-IP login rate limit.
- API: bearer key, SHA-256 with a server pepper, prefix lookup, tenant scoping on
  every query.
- Public review pages: opaque 24-byte tokens, no enumeration, token-scoped
  reads. The same token drives review, feedback and unsubscribe links.
- Provider secrets: AES-256-GCM with a 32-byte key from the environment;
  authenticated encryption, random 96-bit IV per record.
- Webhooks: HMAC verification for Twilio, Stripe, Resend and WhatsApp; Google
  Pub/Sub shared token. Live modes fail closed when a secret is missing.
- Output: every HTML interpolation passes `escapeHtml`; JSON responses set
  `no-store` where they contain customer data.

Details and test evidence: [security.md](security.md).

## 10. Decisions and rejected alternatives

| Decision | Why | Rejected alternative |
|---|---|---|
| Node + native TypeScript, no build | One deploy unit, no transpiler drift, fast boot | Next.js: adds a build, a second auth surface, no benefit for server-rendered forms |
| SQLite WAL | 3.55 KB/request, one-file backup, no managed DB bill | Supabase/Postgres: extra vendor and network hop at this scale; a port is possible later |
| Direct provider adapters | Testable, typed, no execution history containing review text | n8n: second runtime/datastore, hard to unit test, poor tenant isolation |
| First-party tokenised link | Exact click measurement, no review gating, works with any place ID | Direct Google link: loses click attribution and opt-out context |
| Human reply approval | Brand and complaint risk; Google policy expects accurate representation | Auto-reply to everything: fast, but unsafe on complaints |
| Randomised holdout | Only defensible way to claim the ask caused reviews | "Reviews generated" dashboard: correlation, not causation |
| Simulator-first providers | Full flow testable offline; live swap is configuration | Mock only in tests: production adapter drift goes unnoticed |

### Reuse instead of rebuild

- `libphonenumber-js` for E.164 parsing and validity across regions.
- `qrcode` for per-location SVG QR codes.
- Node built-ins for SQLite, HTTP, crypto, test runner and type stripping.
- Prior art informed the design (OpenGMB, ReviewPing, gbp-reviews-insights,
  GatherUp's public flow) but no proprietary code was copied. See discovery.md.

## 11. Scaling path

The current design is sized for roughly 100 businesses / 10,000 requests per
month on one 2 GB VPS. The next steps, in order, are:

1. Increase worker batch size and run ticks every 15 seconds (queue throughput is
   already ~2,700 sends/s in memory).
2. Move review sync to a queue keyed by location, with a per-location cursor, so a
   large first import does not hold one transaction for minutes.
3. Add read replicas or a Postgres port when a single writer becomes the limit.
   This requires replacing SQLite-specific SQL, not just a driver.
4. Partition `audit_log` and `messages` by month if retention grows beyond a few
   million rows.

None of these are needed to sell the first hundred accounts; they are the honest
ceiling of the current build.

## 12. Using this as a template

The reusable part is not just the file layout. It is the set of boundaries that
let a new reputation product change one surface without reopening the policy
questions.

| Goal | Keep | Replace or add | Risk to manage |
|---|---|---|---|
| Add another review platform | Request lifecycle, consent, holdout, complaints | A new gateway beside `google.ts` with the same read/reply interface | Each platform's storage and reply policy differs; do not assume Google's 30-day rule applies |
| Add a channel | Policy engine, suppression, queue, message audit | A transport in `messaging.ts` plus webhook verification | Opt-out semantics and template approval are channel-specific |
| Add an agency console | Tenant isolation, role model, audit | A separate authorization layer for cross-tenant switching | Impersonation is a new attack surface; never let it become a normal tenant session |
| Move to Postgres | Schema shape, repository boundaries, tests | A deliberate SQL port and a migration/rollback plan | SQLite placeholders and upserts do not port mechanically |
| Add billing self-service | Plan caps, Stripe webhook handling | Customer portal and proration rules | Billing state must remain webhook-driven, not client-trusted |
| Add enterprise controls | Audit log, scoped sessions | MFA/TOTP, SSO, granular RBAC, erasure workflow | Do not present SSO as tenant isolation; they solve different problems |
| Run at larger scale | Worker tick contract, per-location sync | Queue by location, read replicas or Postgres, shared rate-limit store | The single-writer assumption is load-bearing today |

### What not to change

- The policy engine must remain upstream of every send.
- Review content retention must remain independent of reporting demand.
- A holdout must remain random; do not let staff opt a customer into the control or treatment arm.
- A failed reply must never be recorded as published.
- Simulator mode must stay first-class so the product can be developed and tested without live credentials.
