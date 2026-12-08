# Review passes

Most passes below were run as sequential adversarial passes by the same model,
each with a different lens and a fresh read of the code. Later passes used
fresh-context OpenCode sessions where they would start; reviewers that stalled
before a verdict are recorded as stalled and are **not** counted. None of this is
an independent human review. The value is in the defects found and the tests that
now cover them, not in the label.

Each pass was asked: "What would make this claim false? Find the failure before a
customer does."

## Pass 1 - Compliance

**Finding 1. Complaint summaries copied review text.**
`createComplaint` stored up to 280 characters of the review comment in
`complaints.summary`, so the 30-day Google content purge left the words in the
database forever. Fixed: summaries are now generic (`2-star public review`,
`Private 1-star feedback`); the linked review is readable only while it exists.
Covered by the existing complaint flow tests and retention tests.

**Finding 2. Strict retention fabricated a 3-star rating.**
`STRICT_CONTENT_RETENTION` set `rating = 3` because the column is `NOT NULL`. That
is false data and would corrupt reporting. Fixed: strict mode deletes the review
row, clears complaint review links, and keeps aggregate `review_stats`. The test
now asserts the row is gone, not that the rating is 3.

**Finding 3. Webhooks failed open in live mode.**
Twilio verification returned early when `TWILIO_AUTH_TOKEN` was empty, even with
`SMS_MODE=twilio`; Resend and WhatsApp accepted unsigned posts when their secrets
were missing. Fixed: live modes reject with 503/401 when the secret is absent.
Simulator mode still accepts unsigned webhooks for local testing.

**Finding 4. The linter cannot enforce every content rule.**
It checks opt-out, incentives, rating influence, conditional asks, pressure,
links and length. It does not check that the business name is present or that the
tone is respectful. The compliance document was corrected to say so; human review
is still the control for tone and identity.

## Pass 2 - Security

**Finding 5. Cross-tenant reply leaked existence.**
Replying to another tenant's review returned 422 (validation) instead of 404,
which distinguishes "exists but forbidden" from "not found". Fixed to 404 and
covered by the tenant-isolation test.

**Finding 6. Rate limiter was global across server instances.**
Tests created multiple servers in one process and shared the limiter bucket,
causing flaky 429s. Fixed with a per-instance key; a production multi-instance
deployment still needs a shared store, documented as a gap.

**Verified control 7. Session deletion.**
The review could not break the session lookup with a deleted token; the existing
"a deleted session cannot be replayed" test covers it. No defect was found here,
so this is recorded as a verified control rather than a fix.

**Finding 8b. The admin token had a development default in production.**
`ADMIN_TOKEN` fell back to `dev-only-admin-token` even with `NODE_ENV=production`,
which would expose `/internal/tick` and `/metrics` to anyone who guessed it.
Fixed: production config now refuses to boot without an explicit admin token.
Verified with the production-config guard.

**Finding 8c. X-Forwarded-For allowed rate-limit evasion.**
`clientIp` trusted the first forwarded value. A caller could prepend a fake IP
before Caddy appended the real one and rotate buckets. Fixed: use the nearest
(last) hop behind one proxy. A multi-proxy deployment must extend this with an
explicit trusted-proxy list.

**Finding 8d. The docs claimed an Origin check the code did not perform.**
`requireWrite` verified the CSRF token but not the request Origin. Fixed: a
session write with a foreign Origin is rejected, and the security test now covers
it. Non-browser API clients use bearer keys and are unaffected.

Remaining accepted risks (MFA, RBAC, access-log tokens, at-rest encryption, no
customer-level erasure) are listed in [security.md](security.md). None are
misrepresented as solved.

## Pass 3 - Behavioural science

**Finding 9. The evidence contains a real contradiction.**
Vendor data says ask immediately; field experiments say a second immediate contact
triggers reactance. The build resolves it by separating the **initial ask** (2h,
quiet-hours adjusted) from the **reminder** (one, at day 5). The decision and its
sources are in discovery.md; both values are tenant settings and A/B-testable.

**Finding 10. Personalisation lowercased names.**
`firstName()` was used for both matching and display, producing "Hi sarah". Fixed
with `displayFirstName()` for messages and `firstName()` for matching.

**Finding 11. Quiet hours were disabled in the flow fixture.**
The end-to-end fixture sets quiet hours to 0-24 on purpose, so scheduling does not
make flow assertions time-dependent. That is legitimate only if quiet hours are
covered elsewhere: `policy.test.ts` has explicit 3am, 9am and DST-transition cases
for Sydney. The distinction is now documented so a future reader does not mistake
the fixture for the production default.

**Finding 12. No gating, but no proof in the UI.**
The public page goes straight to Google, and the policy tests assert there is no
rating branch. The dashboard explains the three attribution methods so a buyer
does not mistake name matching for causation.

## Pass 4 - Economics

**Finding 13. WhatsApp cost was wrong by 2.5x.**
The model used $0.0286 per message, an old/assumed rate. Meta's current AU utility
rate is $0.0113 (effective 2026-10-01). Fixed; the marketing-classification risk
($0.0842) is now an explicit sensitivity.

**Finding 14. Support time was treated as a constant.**
The model uses 15 minutes per deployment per month at $30/h. At 60 minutes,
support cost quadruples and dominates the provider bill. The cost document now
states support time as the largest operational assumption, not a fixed input.

## Pass 5 - Reliability

**Finding 15. Attribution never fired on a location with zero reviews.**
Baseline detection used `COUNT(reviews) = 0`. A location with no reviews is
indistinguishable from a first sync, so the first real review was treated as
history and never attributed. First fixed with a `review_stats` row written even
when the first sync is empty; Finding 20 later replaced that with the durable
`locations.last_synced_at` marker.

**Finding 16. A retry created a second message.**
`queueDueRequests` selected requests by status; a failed send left the request
`queued`, so the next tick queued it again. Fixed with a `NOT EXISTS` guard, and
the request is marked `retry`. Covered by the transient/permanent failure tests.

**Finding 17. Follow-up insert had a column/value mismatch.**
The follow-up `INSERT` omitted the provider value, shifting `created_at` to NULL.
Fixed; the "one follow-up, never two" test now passes.

**Finding 18. Complaint test failed with a 13-column error.**
The message insert had 13 columns and 12 values (missing `status` literal). Fixed.
The failure surfaced in the full suite after the follow-up insert left a malformed
message row; running the complaint test alone passed, which is why it was initially
misattributed.

## Pass 6 - Architecture claims

**Finding 19. "Postgres is a driver swap" was false.**
The code uses SQLite `?` placeholders and upserts directly. discovery.md now says
the schema shape ports, the SQL does not, and a Postgres move is a deliberate port.
This matters because a buyer may plan on managed Postgres.

**Finding 20. The sync marker was not durable.**
The first fix used a `review_stats` row as the "has this location synced?"
marker. Review stats expire at 90 days, so an inactive location could lose the
marker, be treated as new on its next sync, and have the next review skipped by
attribution. Fixed with a migration adding `locations.last_synced_at`; the marker
now outlives stats retention.

**Finding 21. The benchmark could invent a perfect lift.**
The first version added reviews only to treated customers, producing a 100% lift
and p=0. The second added too many control reviews and produced a large negative
lift. Both were artefacts. The final benchmark adds the same 5% organic rate to
both arms and reports a null result (latest run 0.00 pp, p=0.9986; earlier runs
include +0.21 pp, p=0.87 and -0.06 pp, p=0.965), which is the honest demonstration
that the measurement does not manufacture significance.

## Maintainability audit (2026-12-08)

A second review asked five specific questions about the repository: whether the
HTTP entry point had become a monolith, whether rate limiting survived a restart,
whether complaint exclusion biased the ask pool, whether regex could carry a
compliance claim, and what "live integration" actually means without credentials.
Each answer changed code and a test, not only prose.

| # | Finding | Disposition |
|---|---|---|
| 38 | `src/server.ts` was 1,427 lines mixing HTTP plumbing, views, ten page surfaces, OAuth, the API and webhooks | Split into `http/` (context, router, responses, views, session, metrics, rate limiter) and one module per surface in `routes/`; `server.ts` is now the request lifecycle and startup only. Behaviour is pinned by the existing HTTP tests. |
| 39 | Rate limiting lived in a process-level `Map`, so it reset on restart and multiplied across instances | Fixed-window counters in a `rate_limits` table (migration v4), keyed without the instance ID. New test proves two server instances share the bucket and a restart stays limited. |
| 40 | Customers with an open complaint were excluded from requests, which left a pool biased toward happy customers | Removed `open_complaint` from eligibility. The invitation and private-feedback page are identical for everyone; complaints keep their own SLA. New flow test asserts an open complaint still produces a request. |
| 41 | The outbound linter was the stated compliance guarantee, but a regex cannot prove a message compliant | Folding for zero-width characters, Cyrillic lookalikes and leetspeak; email subjects linted with the body; the compliance document now names the structural controls (fixed template registry, fail-closed queue, human reply approval) as the guarantee. New evasion test. |
| 42 | "Live integrations" depended on credentials and approvals with no way to tell a complete deployment from a half-configured one | Added `src/readiness.ts` and `npm run doctor`: per-provider missing variables, explicit list of what the check cannot verify, non-zero exit when incomplete; `start()` refuses to boot, and `/readyz` returns 503, when a live mode is incomplete. Four readiness tests. |

Deliberately not changed: the Google, carrier and payment approvals themselves.
They are external, and the code now reports them as unverified instead of
implying that configuration alone is validation.

## What remains unresolved

| Question | Status | Consequence |
|---|---|---|
| Will Google approve multi-tenant OAuth? | External | Without it, no sync/replies; link collection still works. `npm run doctor` names the missing configuration but cannot request approval |
| Is the WhatsApp template utility or marketing? | External | 7x cost difference |
| What is real conversion and holdout lift? | Needs tenants | ROI claims are modelled, not measured |
| Does 2h beat next-morning? | Needs A/B | Default is defensible, not proven |
| Is 5 days the best reminder interval? | Needs A/B | Default is defensible, not proven |
| Can support stay at 15 min/business? | Needs operations | Support cost depends on onboarding quality |
| Is a single VPS enough at 100 tenants? | Needs soak test | Current estimate, not a load test |

## Verification state after fixes

- `npm run typecheck`: pass.
- `npm test`: **74/74 pass**, including the strict-retention tombstone, global
  opt-out, consent-history, attribution-window, token-encryption, shared
  rate-limit and live-readiness tests.
- `npm run bench`: 3,000 requests, ~10.2 MB, null holdout result. Raw JSON is committed
  at [`bench/results.json`](../bench/results.json); regenerate with `npm run bench`.
- `npm audit --omit=dev`: 0 vulnerabilities.
- Live providers, Google approval and real-customer conversion remain untested and
  are labelled as such throughout.

## Foundation cleanup review (2026-12-08)

The post-publication cleanup (`0838b1c`) was reviewed by two fresh-context
OpenCode sessions rather than the sequential same-model passes above:

- **Reviewer 1, documentation:** read the five public documents and returned
  eight findings.
- **Reviewer 2a, code:** read the plan, billing, CLI and server diff and returned
  **no findings** in its scope. It stated that it did not inspect Stripe
  internals, run the suite or check every consumer of the removed field.
- A cost-only 2b pass stalled before returning a verdict, so it is not counted.
  The integrator re-ran the full gate and the cost generator instead.

| Finding | Disposition |
|---|---|
| Variable-cost table was labelled as a total and hid the fixed infrastructure and support | Fixed: columns now say variable, with the fixed-cost example |
| SMS sensitivity double-counted the WhatsApp share, and the US comparison overstated the saving | Fixed: non-SMS volume is split 75/25; 3.7x on the full rate, about 6x before carrier fees |
| The support claim was not qualified by volume | Fixed: stated at low volume and at 1,000 requests |
| The project page implied credentials alone were enough for live providers | Fixed: credentials and approvals |
| The page title claimed independence the disclosure denied | Fixed: titled "Review passes" |
| The social card used an SVG, which major platforms do not render | Fixed: 1200x630 PNG |
| Case study and review page still carried evidence boundaries | Accepted with reason: the requested README section is removed; the case study keeps its evidence scope, because deleting it would create over-claims |
| The template is still tied to one identity | Rejected with reason: the request was to remove the prior brand, not the Reputation Foundry identity |

TDD evidence: the two foundation tests fail on `efb2fb3`; after the cleanup they
pass. The added cost assertions fail on `ab0b695` and pass on the current tree.
Full gate at that commit: **60/60 tests**. The suite was **67/67** after the full
audit and the token-encryption pass, and is **74/74** after the maintainability
audit below.

Raw reviewer output and red/green logs live in the local `review/` workspace and
are not committed.

## Full repository audit (2026-12-08)

**Scope.** All 70 tracked files at `8e10844`, plus the audit working tree. Every
public claim was mapped to code or a test. The audit was not a copy edit: where a
claim and the code disagreed, the defect was fixed under test.

**Method.** Failing tests came first. The red run was **66 tests, 55 pass, 11
fail** (`review/audit-tdd-red.txt`); after the fixes the same 66 passed
(`review/audit-tdd-green.txt`). A final security pass added a token-encryption
test, bringing the suite to **67/67**. Two fresh-context OpenCode reviewers were
launched for docs and core; both stalled after enumerating the repository and
returned no verdict. They are recorded as stalled, not counted. This remains a
same-model adversarial audit, not an independent human review.

### Confirmed defects and dispositions

| # | Finding | Severity | Disposition |
|---|---|---|---|
| 22 | Opt-out was tenant-scoped, so a STOP only suppressed the tenant that received it | High | Global suppression by channel and address; cross-tenant regression test |
| 23 | Consent history was overwritten in the mutable `consents` row | High | Append-only `consent_events`, migration v3, included in export; history test |
| 24 | A later Google sync could restore review content after an opt-out or strict purge | High | Purged rows are not repopulated; strict mode writes a non-content tombstone; regression tests |
| 25 | A viewer could start, complete or simulate a Google OAuth connection | High | Viewer role rejected on all three routes; security test |
| 26 | Stripe invoice events could not resolve a tenant, so grace and blocking never ran | High | Resolve by `stripe_customer_id`; billing test |
| 27 | Live WhatsApp used the internal `whatsapp_A/B` label and omitted the service parameter | High | Configured `WHATSAPP_TEMPLATE` and a fixed three-parameter order; transport test |
| 28 | The WhatsApp linter did not require an opt-out | Medium | Same STOP requirement as SMS; policy test |
| 29 | Twilio inbound only recognised `STOP`, not `UNSUBSCRIBE` and the other carrier variants | Medium | Shared `classifyInbound` path; webhook test |
| 30 | Public plans still used branded tiers and `STRIPE_PRICE_*` names | Medium | Neutral `trial`/`paid` entitlements and `STRIPE_PRICE_PAID`; copy and env tests |
| 31 | The documented 14-day attribution window was not the query or link-expiry rule | Medium | `ATTRIBUTION_WINDOW_DAYS = 14`, `julianday` window, regression test |
| 32 | Google access tokens were plaintext although the architecture said credentials were encrypted; an empty re-consent also erased the working refresh token | Medium | AES-256-GCM for both tokens, lazy re-encryption of legacy rows, existing refresh token preserved on empty re-consent; test |
| 33 | Unused gateway methods selected an arbitrary tenant's Google credential | Medium | Removed; the OAuth route already passes the tenant-scoped location explicitly |
| 34 | The settings page claimed auto-publish consent was recorded, but only an audit entry existed | Low | Label corrected to the behaviour that exists |
| 35 | Discovery claimed on-demand re-fetch and `cohort_estimate`; comparison claimed self-serve cancellation; deploy still named `STRIPE_PRICE_*` | Medium | Claims corrected to implemented behaviour |
| 36 | Benchmark and storage numbers were stale after consent history was added | Low | Re-ran the benchmark; docs now quote 10.17 MB, 2,718 sends, 149 reviews and 0.00 pp / p=0.9986 |
| 37 | The docs link checker counted the gitignored `review/` workspace, so its published file count depended on local state | Low | `review/` excluded; the checker now reports exactly the 24 tracked Markdown/HTML files |

### Evidence run

- `npm run check`: **67/67 tests**, 8 suites, strict typecheck, **24 tracked
docs files / 120 local links / 0 broken**.
- `npm audit --omit=dev`: **0 vulnerabilities**.
- `npm run bench`: 3,000 requests; **1,712 creations/s**; **2,671 sends/s**;
  149 reviews synced and attributed in **2,487 ms**; **10.17 MB** database;
  null holdout result **0.00 pp, p=0.9986**.
- Live localhost smoke: health 200, login 302, dashboard 200, review redirect
  302, private feedback 200/303, unsubscribe 200/200.
- Worker tick: `ran: true`, 1 location synced, 0 errors.
- Cost output: `npm run costs` regenerated the published table; no drift.
- Migration/backup smoke: current migrations applied; `VACUUM INTO` snapshot
  restored and queried (1 tenant, 3 requests).

### Not verified in this pass

- Live Google, Twilio, Resend, Meta, Stripe and LLM calls. There are no live
  credentials or provider approvals here; the adapters have contract tests only.
- Real conversion and holdout lift. The benchmark is synthetic and returns null
  on purpose.
- Independent human review. The two OpenCode reviewers stalled before a verdict.
- The Freebuff file-change hook. `codebuff.json` is configured, but the hook was
  not observed firing in a fresh session; `npm run check` was run manually.
- Multi-instance rate limiting, a 100-tenant soak test and SQLite file-level
  encryption. These remain accepted risks in [security.md](security.md).
