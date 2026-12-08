# Review passes

No sub-agent runtime was available in this environment, so the reviews were run
as sequential adversarial passes by the same model, each with a different lens and
a fresh read of the code. They are **not** independent human reviews. The value is
in the defects they found and the tests that now cover them, not in the label.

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
history and never attributed. Fixed: baseline is the presence of a `review_stats`
row, which is written even when the first sync is empty.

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
both arms and reports a null result (latest run +0.21 pp, p=0.87; earlier run -0.06 pp,
p=0.965), which is the honest demonstration that the measurement does not
manufacture significance.

## What remains unresolved

| Question | Status | Consequence |
|---|---|---|
| Will Google approve multi-tenant OAuth? | External | Without it, no sync/replies; link collection still works |
| Is the WhatsApp template utility or marketing? | External | 7x cost difference |
| What is real conversion and holdout lift? | Needs tenants | ROI claims are modelled, not measured |
| Does 2h beat next-morning? | Needs A/B | Default is defensible, not proven |
| Is 5 days the best reminder interval? | Needs A/B | Default is defensible, not proven |
| Can support stay at 15 min/business? | Needs operations | Support cost depends on onboarding quality |
| Is a single VPS enough at 100 tenants? | Needs soak test | Current estimate, not a load test |

## Verification state after fixes

- `npm run typecheck`: pass.
- `npm test`: **60/60 pass**, including the new strict-retention assertion, the
  foundation regression test and the security hardening.
- `npm run bench`: 3,000 requests, ~9.4 MB, null holdout result. Raw JSON is committed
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
Full gate: **60/60 tests**, strict typecheck, 0 broken local links.

Raw reviewer output and red/green logs live in the local `review/` workspace and
are not committed.
