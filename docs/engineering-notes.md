# Engineering notes

These are the problems that changed the design. Each one either shipped with a green test suite and still failed, or was invisible until a different lens looked at it.

## 1. A setting is not a prohibition

The obvious implementation of “don't gate reviews” is a setting: `rating_gate = false`. That is not a control. A setting can be flipped, a future endpoint can ignore it, and a migration can backfill the wrong value.

The build has no satisfaction question before Google and no rating branch in the request lifecycle. Every customer gets the same `/r/:token` link. Private feedback is a separate page offered to everyone. The linter blocks incentive and conditional language, and reply auto-publish has a narrow allowlist.

The important test is not “the gate setting is off”. It is that the request lifecycle cannot produce a gated path. See `tests/policy.test.ts`.

## 2. Strict retention wrote a fabricated rating

`reviews.rating` is `NOT NULL`. When strict retention deleted review text, the first implementation kept the row and wrote `rating = 3` because something had to go in the column. That is false data, and it would corrupt every aggregate that read it.

The fix deletes the review row, clears complaint review links and keeps the non-content daily counts. The test now asserts the row is gone rather than asserting a neutral rating.

**Rule:** if the source of a fact is deleted, delete the fact. Do not invent a middle value.

## 3. Complaint summaries copied the review they were meant to survive

A complaint summary is useful when the original review has been purged. The first implementation copied up to 280 characters of the review comment into `complaints.summary`. That made the retention job pointless: the words lived on in a derived table.

Summaries are now generic: `2-star public review`, `Private 1-star feedback`. The linked review is readable only while it exists. The complaint still records severity, SLA, status and resolution.

**Rule:** a derived record must not silently extend the retention of its source.

## 4. The first review on a new location was never attributed

Baseline detection used `COUNT(reviews) = 0` to mean “this is the first sync”. A location with genuinely zero reviews is indistinguishable from a location that has never synced. The first real review was therefore treated as history and skipped by attribution.

The fix adds `locations.last_synced_at` in migration v2. The marker is written even when the first sync returns no reviews. It is durable outside `review_stats`, which expires after 90 days.

**Rule:** “no rows” is not a state marker. Store the state you actually mean.

Pinned by the attribution and failure tests.

## 5. A retry created a second message

A failed provider send left the request in `queued`. The next worker tick selected every queued request, so it queued the same request again. The provider might have received the first message; the customer could receive two.

The queue query now requires that no message exists for the request, and a failed send is explicitly marked `retry`. Follow-ups are a separate insert guarded by `follow_up_sent_at IS NULL`.

**Rule:** at-most-once creation is a database constraint, not a hope about timing.

## 6. The worker lease was shorter than a first sync

The original lease was 60 seconds. A first Google import of a few thousand reviews can take longer. A second worker could then claim the tick while the first was still writing, producing duplicate work and lock contention.

The default is now 300 seconds, covering the slowest expected tick, and a recovery test proves an expired lease can be reclaimed without duplicating requests.

**Rule:** a lease must outlive the work it protects, or it is a race with a timer.

## 7. Live webhooks failed open

In simulator mode, accepting an unsigned webhook is convenient. The bug was that the same fallback applied in live mode when the secret was missing: Twilio, Resend and WhatsApp could accept unsigned posts. That is the exact failure the signature exists to prevent.

Live modes now reject with 503/401 when the secret is absent. Simulator mode remains permissive for local testing. The production config also refuses to boot with the default admin token.

**Rule:** a security control that cannot run is a failure, not a skip.

## 8. Rate limiting trusted the wrong proxy hop

`clientIp` read the first `X-Forwarded-For` value. A caller could prepend a fake address, and Caddy would append the real one, rotating buckets on every request. The fix uses the nearest (last) hop behind one proxy. More than one proxy needs an explicit trusted-proxy list, which is documented as a deployment constraint.

The same review found that session writes checked the CSRF token but not the request `Origin`. A foreign-origin form post is now rejected. API clients use bearer keys and are unaffected.

## 9. The benchmark could invent a perfect lift

The first benchmark added reviews only to the treated arm. It reported a 100% lift and p=0. The second added too many control reviews and reported a large negative lift. Both were artefacts of the generator, not measurements.

The final benchmark adds the same 5% organic review rate to both arms. It reports a null result (latest run 0.00 pp, p=0.9986; earlier runs include +0.21 pp, p=0.87 and −0.06 pp, p=0.965), which is exactly what a working measurement should do when there is no effect.

**Rule:** test the measurement with a known null before trusting it with a real effect.

## 10. Personalisation lowercased names

`firstName()` normalised a name for matching. The message renderer reused it, producing “Hi sarah”. Matching and display are now separate: `firstName()` for comparison, `displayFirstName()` for copy. The existing flow test covers the rendered message.

**Rule:** a normalisation function is not a display function.

## 11. Cross-tenant access returned the wrong status

Replying to another tenant's review returned 422. That distinguishes “the review exists but is not yours” from “the review does not exist”, which is an enumeration signal. All inaccessible tenant objects now return 404. The security test asserts the status as well as the absence of a side effect.

## 12. “Postgres is a driver swap” was false

The discovery document originally implied that moving from SQLite to Postgres was a configuration change. The code uses SQLite `?` placeholders and SQLite upserts. The shape of the schema ports; the SQL does not.

The document now says a Postgres move is a deliberate port, with the affected queries and the single-writer assumption called out. This matters because a buyer may plan on managed Postgres before signing.

## Where the tests live

- `tests/policy.test.ts` — gating, linter, quiet hours, DST, auto-publish conditions.
- `tests/flow.test.ts` — intake, duplicate prevention, follow-up, click, opt-out, complaint flow.
- `tests/security.test.ts` — auth, CSRF/Origin, tenant isolation, webhook signatures, XSS, retention visibility.
- `tests/failures.test.ts` — lease contention, recovery, provider outage, retry, strict retention.
- `tests/messaging.test.ts` — phone normalisation, templates, WhatsApp and email adapters.
- `tests/billing.test.ts` — plan limits, Stripe signatures, simulator transitions.
- `tests/reporting.test.ts` — funnel, holdout maths, insufficient-data state.
- `tests/helpers.ts` — deterministic fixtures with a fresh database and server per suite.

The suite runs serially because lease and rate-limit tests share process state. A flaky test is treated as a product bug; timeouts are not raised to hide it.
