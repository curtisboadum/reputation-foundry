# Case study: a reputation system built to survive its own policy review

> **Status:** v0.1 reference implementation. The simulator path is complete and tested. Live Google, messaging, billing and LLM integrations are implemented behind adapters but not live-certified. Conversion and holdout lift are not customer measurements.

## The brief

Build a multi-tenant reputation product for local service businesses: collect reviews across SMS, email, WhatsApp and QR, follow up once, stop on opt-out, sync Google reviews, draft replies with AI, handle complaints, report across locations, bill tenants and run at low cost.

The brief had a second requirement that changed the shape of the work: **finish discovery before implementation**. Not a competitor summary after the fact. A real decision record covering whether Google permits the access model, what may be stored and for how long, what review solicitation is prohibited, and whether the proposed product can exist without review gating.

That requirement was correct. Three findings changed the product before a line of application code was written.

## 1. The constraints that decided the product

### There is no API to create a Google review

The Business Profile API exposes review reads and replies. It does not expose review creation. Every legitimate collection path ends at a Google-owned URL. Any design that promises “reviews posted for you” is either scraping, faking or misrepresenting the product.

**Decision:** build a request and follow-up engine, not a review poster. Every channel ends at the same tokenised link, and the token redirects to Google.

### Third-party access is ambiguous and gated

The API requires an approved Google Cloud project, a verified Business Profile, quota approval and OAuth. The policy language around a multi-tenant tool holding per-client tokens is not a clean yes. Assuming approval would have put the commercial model on an unexamined dependency.

**Decision:** make the Google adapter a replaceable boundary. The simulator is a first-class provider, not a test double hidden in the test folder. A tenant can collect through QR and link immediately and connect Google later. The commercial fallback — an aggregator API or per-client projects — is documented rather than treated as impossible.

### Review content may be stored for no more than 30 days

Google's API policies restrict caching and storage of API content. A permanent review archive would have been the default design, and it would have been wrong.

**Decision:** review text and reviewer names are short-lived. The default purge runs at 30 days; complaint summaries never copy review text; strict mode deletes the entire review row rather than keeping a fabricated neutral rating. Aggregate rating counts outlive the content without retaining it.

### Review gating and incentives are prohibited

Google's contribution policy prohibits selectively soliciting positive reviews and discouraging negative ones. The 2024 FTC rule adds penalties for fake or incentivised reviews. A rating question before the public link is the standard industry pattern, and it is the one pattern the product cannot contain.

**Decision:** every customer gets the same link. Private feedback is offered to everyone, not only to people who would have been filtered out. The linter blocks incentive and conditional language. There is no staff quota, reward field or rating branch.

### Causation cannot be inferred from a dashboard

A business sees a review appear after an ask and assumes the ask caused it. Sometimes it did. Sometimes the customer would have reviewed anyway. Without a control group, “reviews generated” is a correlation claim with a sales page.

**Decision:** implement a randomised 10% holdout and a two-proportion test. Click-through and name matching remain useful operational signals, but they are labelled separately. The system must be able to say “not enough data yet”.

## 2. What was deliberately not built

The simplest viable system was not the smallest possible codebase. It was the smallest system that could keep the policy promises under retries, outages and tenants.

| Rejected | Why |
|---|---|
| n8n workflow engine | A second runtime, execution history containing customer text, weak tenant isolation and no useful unit of test for the policy engine |
| Supabase/Postgres | A managed dependency and network hop for a workload measured at 3.3 KB per request; the schema shape ports, the SQL does not, so it would be a deliberate port rather than a driver swap |
| Next.js | A build pipeline and a second auth surface for server-rendered admin forms that do not need client-side routing |
| Rating gate behind a setting | If the setting exists, the prohibited path exists. Compliance cannot depend on an operator's restraint. |
| Auto-reply to every review | Brand risk, complaint risk and a policy expectation of authorised, accurate representation |
| A permanent review archive | Directly conflicts with the API retention term |
| “Reviews generated” metric | It is not measurable from Google's response without a control group |

The implementation kept **two runtime dependencies** (`libphonenumber-js`, `qrcode`) and Node built-ins for HTTP, SQLite, crypto, testing and TypeScript execution. No build step means the process that runs in development is the process that runs in production.

## 3. Architecture in one pass

```text
                    TLS / Caddy
                         |
           +-------------+-------------+
           |                           |
    Node HTTP service            Node worker
    admin UI + JSON API          one lease at a time
    public /r /f /u pages        queue, send, retry
    OAuth + webhooks             sync, drafts, complaints
           |                           |
           +------------+--------------+
                        |
                  SQLite (WAL)
                        |
             encrypted provider tokens
```

The HTTP process and worker are separate because they fail differently. A slow Google sync must not block the page a customer opens from an SMS. A provider timeout must not become an HTTP 500 for the business creating a request. The worker lease means two processes cannot run the same tick; the queue guard means a retry cannot create a second message.

The full data model, eligibility order, request state machine, attribution maths, failure matrix and scaling path are in [architecture.md](architecture.md).

## 4. What was implemented

| Layer | Delivered |
|---|---|
| Identity and tenancy | Tenant-scoped users, sessions, API keys, locations, plans and audit rows |
| Intake | Idempotent service events, phone/email normalisation, consent evidence, suppression |
| Policy | Eligibility, quiet hours, cooldown, caps, holdout, outbound linter, reply linter |
| Delivery | Twilio, Resend, Meta WhatsApp and QR adapters; simulator equivalents |
| Lifecycle | Scheduled → queued → sent → clicked → reviewed; retry, dead-letter, opt-out |
| Google | OAuth, v4 review read, incremental sync, reply publish, Pub/Sub and polling |
| Intelligence | Local sentiment/topics, template and HTTP reply drafting, guarded auto-publish |
| Complaints | Auto-open, severity, SLA, acknowledgement, escalation, resolution |
| Reporting | Funnel, ratings, topics, source mix, complaint load, holdout lift |
| Billing | Trial/Starter/Growth/Scale, caps, Stripe Checkout and signed webhooks |
| Operations | Worker lease, `/healthz`, `/readyz`, `/metrics`, backup, migrations |
| Interface | Server-rendered admin UI, JSON API, public review/feedback/opt-out pages |

## 5. Evidence

The build is only useful if the claims can be checked.

| Claim | Evidence | Result |
|---|---|---|
| The core behaviour is covered | `npm test` | **58/58 pass** across 8 suites |
| The code is type-safe | `npm run typecheck` | Strict `tsc --noEmit` passes |
| Runtime dependencies are clean | `npm audit --omit=dev` | **0 vulnerabilities** on 2026-12-08 |
| The request path is fast | `npm run bench` | 3,000 requests in ~1.5 s, **~2,000/s** |
| The worker is fast in memory | benchmark | 2,688–2,758 messages, **~2,900–3,140/s** |
| Sync is bounded | benchmark | 147–150 reviews attributed and drafted in **~2.3 s** |
| Storage is small | benchmark | **9.41 MB**, **~3.3 KB/request** |
| Reporting is not the bottleneck | benchmark | **4 ms** summary over 30 days |
| The measurement is not rigged | equal organic rates | latest **+0.21 pp, p = 0.87**; never a fabricated win |
| HTTP actually works | local live smoke | login, dashboard, tick, redirect, feedback, unsubscribe |
| The database survives change | migration + backup smoke | v1→v2 applied; `VACUUM INTO` snapshot restored |

The benchmark is deliberately synthetic. It excludes provider latency, carrier deliverability and a shared-vCPU VPS. Its purpose is to test the application's throughput and the honesty of the holdout, not to predict production traffic. Details and caveats: [benchmarks.md](benchmarks.md).

## 6. What the review caught

The implementation went through six adversarial passes: compliance, security, behavioural science, economics, reliability and architecture claims. They were sequential same-model passes with fresh context, not independent human reviewers; the distinction is stated in [reviews.md](reviews.md).

The defects that mattered:

| Defect | Why it mattered | Fix |
|---|---|---|
| Cross-tenant reply returned 422 | Revealed that an object existed but belonged to another tenant | 404 for all inaccessible IDs, with a tenant-isolation test |
| Strict retention wrote a 3-star rating | Invented data after deleting the source | Delete the review row and keep aggregate stats |
| Complaint summary copied review text | Kept purged Google content forever inside a derived record | Generic summaries only; no copied comment |
| First review on a zero-review location was never attributed | Baseline detection used `COUNT(reviews) = 0`, indistinguishable from a first sync | Durable `locations.last_synced_at` marker via migration v2 |
| Retry created a second message | A failed send left the request queued, so the next tick queued it again | `NOT EXISTS` guard and explicit retry state |
| Worker lease was shorter than a large sync | A second worker could claim the tick while the first was still writing | Lease covers the slowest tick; recovery test |
| Live webhooks failed open without secrets | An unsigned request could be accepted in the mode that most needs verification | 503/401 when a live secret is absent |
| Production allowed a default admin token | Predictable `/internal/tick` and `/metrics` access | Production boot refuses without an explicit token |
| `X-Forwarded-For` trusted the first hop | Rate-limit evasion by prepending a fake address | Use the nearest hop behind one proxy; document the limit |
| Benchmark invented a perfect lift | Treated-only reviews produced 100% lift and p=0 | Equal organic rates in both arms; report the null result |

The review also found that personalisation lowercased names, a follow-up insert had a column/value mismatch, and the architecture document claimed a Postgres driver swap that the SQL does not support. All three are fixed. The full list, including a control that was verified rather than repaired, is in [reviews.md](reviews.md).

## 7. Unit economics

At the modelled 60% SMS / 30% email / 10% WhatsApp mix, variable cost is **$44.32 per 1,000 requests** and **$0.37 per expected review** at 12% conversion.

| Plan | Price | Locations | Requests | Gross margin |
|---|---:|---:|---:|---:|
| Starter | $79 | 1 | 300 | **69.9%** |
| Growth | $149 | 3 | 1,000 | **61.9%** |
| Scale | $299 | 10 | 3,000 | **49.9%** |

Infrastructure is roughly **$7/month** for a 2 vCPU / 2 GB VPS, shared across tenants. Messaging is the variable cost, not compute. The largest sensitivity is support time: at 60 minutes per business per month, Starter margin falls to about 40%. Full derivation and assumptions: [costs.md](costs.md).

The honest economic statement is: **the model works at the assumed channel mix and support load; both are assumptions until a pilot replaces them.**

## 8. What this build demonstrates

- **Turning policy into architecture.** The prohibited paths do not exist, rather than being disabled by default.
- **Designing for failure.** Retry duplication, worker contention, provider outages, missing secrets, cross-tenant access and retention edge cases are treated as design inputs.
- **Measuring without a parameter.** A holdout and a significance test exist because Google does not provide attribution.
- **Testing an integration before access exists.** Provider interfaces and simulators let the application, contracts and failure modes be tested without pretending a live account was used.
- **Writing down the limits.** Approval risk, customer conversion, missing MFA/SSO and the absence of a third-party pen test are in the repository, not hidden in a sales deck.
- **Shipping the boring operational layer.** Backups, migrations, health checks, CI, structured worker reports and a runbook are part of the product.

## 9. What it does not demonstrate

- **Live Google interoperability.** The adapter is written; Google has not approved this project.
- **Live messaging or billing.** Twilio, Resend, Meta, Stripe and the LLM path have contract tests, not live credentials.
- **Market demand.** No customer has paid for this build.
- **Conversion or causal lift.** The holdout machinery is tested with synthetic data. A real pilot is required.
- **Production scale.** The benchmark is one local machine, not a multi-tenant soak on a $7 VPS with provider latency.
- **Independent security assurance.** The controls are tested; there is no external penetration test.
- **A finished company.** This is the foundation and template, not the agency console, mobile app, listings suite or support organisation.

## 10. What I would do next

1. **Run the Google approval package.** Document the multi-tenant access model, least-privilege scopes, retention and deletion behaviour, and the human approval default. In parallel, keep the link/QR product usable without sync.
2. **Run a 10-business pilot.** Two arms, 10% holdout, pre-registered primary metric, at least 3,500 eligible service events for a 3 pp effect. Replace the modelled conversion and support assumptions with measured ones.
3. **Harden the operator layer.** Add MFA/SSO, a shared rate-limit store if there is more than one instance, customer self-service erasure and an external penetration test.
4. **Only then add the agency console.** Multi-tenant isolation exists; cross-tenant switching is a new authorization surface and should be designed as one.
5. **Add integrations by demand.** BCC ingestion, ServiceM8/Jobber/Housecall Pro and a native mobile app are plausible, but they are not needed to prove the review request engine.

## Reading order

Start with the [README](../README.md), then [architecture](architecture.md), [engineering notes](engineering-notes.md), [runbook](runbook.md), [security](security.md), [benchmarks](benchmarks.md) and [costs](costs.md). The [discovery](discovery.md) record is long because the decisions it contains were not obvious.
