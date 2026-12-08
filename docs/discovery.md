# Discovery: what actually works, what Google permits, and what we can build

Accessed 2026-12-08. Evidence grades:

- **A — primary**: Google's own API reference, policy pages, terms, help centre.
- **B — independent**: peer-reviewed field experiments or natural experiments.
- **C — vendor aggregate**: platform-published data with a described sample but a commercial interest.
- **D — inferred**: our reading of public behaviour, or single anecdotes. Never used as a design justification on its own.

The purpose of this document is to decide the architecture *before* code. Each finding ends with the decision it forces.

---

## 1. The hard constraints (these decide the product)

### 1.1 There is no API to create a Google review

The Business Profile API exposes `reviews.list`, `reviews.get`,
`locations.batchGetReviews`, `reviews.updateReply` and `reviews.deleteReply`.
There is no create-review method. Review creation happens only through Google's
own surfaces: the review link, the QR code, or the Business Profile UI.

- https://developers.google.com/my-business/content/review-data (A)
- https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews (A)
- https://support.google.com/business/answer/16816815 (A)

**Decision:** the product is a *request and follow-up engine* plus a *read/reply
sync*, not a "review poster". Every collection path ends at a Google-owned URL
containing the location's place ID. No attempt to post on a customer's behalf.

### 1.2 Access is gated, slow, and quota-limited

Applicants need a verified Business Profile active for 60+ days, a website on
that profile, a Google Cloud project, and an application through Google's form.
Google reviews requests within 14 days; the project shows 0 QPM until approved
and 300 QPM afterwards. Review calls are only valid for verified locations.
`reviews.list` returns at most 50 per page; `batchGetReviews` accepts at most 50
location names per call.

- https://developers.google.com/my-business/content/prereqs (A)
- https://developers.google.com/my-business/content/faq (A)
- https://developers.google.com/my-business/reference/rest/v4/accounts.locations.reviews/list (A)
- https://developers.google.com/my-business/reference/rest/v4/accounts.locations/batchGetReviews (A)

**Decision:** ship with a first-class Google *simulator* and a real adapter
behind the same interface. Onboarding must not block on Google approval: a
tenant can run QR/link collection immediately and connect the API later. Poll
rather than depend on Pub/Sub; a 4×/day poll of one location is 120 calls/month,
far inside 300 QPM.

### 1.3 The 30-day storage rule is the most underestimated constraint

Google's API policies say you may not pre-fetch, cache, index or store API
Content for use outside your project, except limited amounts to improve
performance, and that stored Content must be held **temporarily for no more than
30 calendar days**, stored securely, and **not manipulated or aggregated**.

- https://developers.google.com/my-business/content/policies (A, "Content storage")

**Decision:** do not build a permanent review archive. Implementation:

- review text and reviewer name live in a short-lived cache (`GOOGLE_CONTENT_RETENTION_DAYS`, default 30);
- after that, a purge job nulls them and keeps only the Google review ID, star rating, timestamps and our own reply record;
- reporting uses counts and our own request/click events, not a hoard of review text;
- re-fetch on demand before drafting a reply if the cached copy has been purged;
- a `strict_content_retention` mode deletes the rating too, for operators who read the clause maximally.

This is stricter than what most competitors appear to do, and it is a sales
point for a compliance-sensitive buyer.

### 1.4 Replying requires authorisation, and automation requires specific consent

> "If you respond to reviews on behalf of your end-client, you must receive
> their authorization first." — API policies, "Reviews" (A)

> "you must not automate or trigger review replies ... without the user's prior
> specific and express consent." — API policies, "Automated use" (A)

**Decision:** human approval is the default. Automatic publishing exists only
when the tenant has explicitly enabled it, recorded with actor, timestamp and
the exact scope of consent. Every published reply is auditable.

### 1.5 Review gating and incentives are prohibited — and the policy got stricter in 2026

Google's Maps content policy, under **Rating Manipulation → "We do not allow
merchants to"**, includes:

> "Discourage or prohibit negative reviews, or selectively solicit positive
> reviews from customers."

and permits merchants to:

> "Solicit or encourage the posting of content that does represent a genuine
> experience, without offering incentives to do so or attempting to influence
> the rating or the contents of the review."

It also says merchants should not require or pressure reviews on the premises,
nor request specific content, and (2026 additions) should not set staff review
quotas or ask staff to solicit reviews naming a staff member.

Source: https://support.google.com/contributionpolicy/answer/7400114 (A). Our
automated fetch returned the section index but not the accordion body, so the
quotations above are corroborated against three independent 2026 readings of the
same page: https://ravereply.co/review-gating, https://pikwize.com/guides/google-review-rules,
https://inputkit.io/en/blog/review-gating. Google's own "Tips to get more
reviews" page independently confirms the incentive ban:
https://support.google.com/business/answer/3474122 (A).

**Decision:** the compliance model is architectural, not a checkbox:

1. **No gate, ever.** There is no satisfaction question whose answer decides who
   receives the Google link. Every customer in the cohort receives the same
   link. A private feedback form is offered *alongside* the link to everyone.
2. **No incentive language.** A message linter blocks currency, discounts, gift
   cards, prize draws, "free", "in exchange", and rating words ("5 star",
   "positive review", "remove your review").
3. **No requested content.** Tokens never ask the reviewer to mention a staff
   member or say something specific; staff names are only used as the *sender*
   of the request when the tenant opts in.
4. **No on-premises pressure.** QR codes are static, self-serve signage. No
   staff-operated tablet flow, no quota feature.
5. **Everyone, every time.** Eligibility is based on a completed transaction and
   consent only — never on predicted sentiment, rating, or customer value.

### 1.6 The FTC rule changes the risk profile in the US

The Consumer Reviews and Testimonials Rule (16 CFR Part 465) prohibits buying
positive or negative reviews, and the FTC's guidance says a business should not
ask only customers it thinks will leave positive reviews. Google is stricter
than the law here, so Google's rule governs. But the FTC's existence means
"review gating" is now a legal exposure, not only a platform-policy one.

- https://www.ftc.gov/business-guidance/resources/consumer-reviews-testimonials-rule-questions-answers (A)
- https://www.ftc.gov/business-guidance/resources/soliciting-paying-online-reviews-guide-marketers (A)

**Decision:** same as 1.5. Additionally: no incentive field exists anywhere in
the schema, so a future feature cannot "just add" one without a migration and a
lint failure.

### 1.7 Attribution is genuinely limited — say so in the product

Google gives us no reviewer identity: no email, no phone, no customer ID. A
review arrives with a display name and a timestamp. There is no callback that
says "this review came from request X".

**Decision:** three separate, labelled measures instead of one fake number:

1. **Click-through** — exact. Every request uses our own tokenised short link,
   so the click is ours. This measures friction, not reviews.
2. **Name-matched attribution** — a new review whose reviewer first name matches
   the customer's first name inside the attribution window (default 14 days) is
   marked `name_match`. Precise but incomplete.
3. **Holdout lift** — a deterministic 10% holdout receives no request. True lift
   is the difference in review arrival rate between treated and control, with a
   two-proportion test. This is the only causally valid number, and the product
   reports it by default.

Anything else is reported as `cohort_estimate` and labelled as an estimate.

---

## 2. Behavioural evidence: what is validated, what is vendor folklore

| Claim | Evidence | Grade | What we do |
|---|---|---|---|
| Response probability falls as the delay between purchase and request grows | 22.3M requests / 2.3M reviews, Trusted Shops dataset (2024) | B | Ask soon after completion (default 2h), not days later |
| Request timing within the day matters: peaks around noon and early evening | Same dataset | B | Respect quiet hours, prefer 11:00–13:00 or 17:00–19:00 local |
| An *immediate reminder* reduces review posting vs no reminder (6.32% vs 12%); a *delayed* reminder (~13 days) increases it | Two randomised field experiments, 291,954 customers, *Journal of Marketing* 2023 | B | Never send a second touch same-day; one reminder at day 5–7, stop on click |
| Solicitation increases review volume 34.3%, raises rating +0.151, shortens reviews 16.9% | TripAdvisor natural experiment, *Management Science* 2024 | B | Accept shorter reviews; volume and rating both move |
| Conditional asks ("If you loved our product…") reduce loyalty; customers infer manipulation | Six experiments, 3,000+ participants, *Journal of Retailing* 2023 | B | No conditional copy. "If you enjoyed…" is banned by the linter |
| Question marks in subject lines correlate with +15.7% conversion | 3.5M subject lines, Yotpo | C | Use a question hook in email; A/B test, don't assume |
| Requests within 24h convert 3–5× better; a 1 SMS + 3 email sequence over 14 days more than doubles reviews | NiceJob help centre | C/D | Disagree in part: no evidence published, and 3 reminders risks reactance and spam complaints. We default to 2 touches |
| "74% of consumers only care about reviews from the last 3 months" | GatherUp marketing | C | Useful positioning, not a design input |
| Immediate review reminders decrease posting; delayed increase | Jung, Ryu, Han & Cho (2023), https://doi.org/10.1177/00222429221143329 | B | See above |
| Delayed reminders outperform for experience goods; quick reminders especially harmful for younger consumers | Baylor Keller Center summary of the same programme | B | Segment timing by service type later; not v1 |

### Resolving the central contradiction

Vendors say "ask within 24 hours". The field experiments say "immediate
reminders reduce reviews". Both can be true because they measure different
events:

- the **initial ask** is the first contact after service; the Trusted Shops data
  says sooner is better;
- the **reminder** is a second contact after the customer has already been asked;
  the experiments say an immediate second contact triggers reactance.

**Decision:** initial request at completion + 2h (shifted into the next quiet-hour
window); exactly one reminder at +5 days; no reminder after a click, opt-out,
review, complaint, or 30 days. This is the only reading consistent with both
evidence sets. It is also testable: the A/B harness measures it per tenant.

### What we deliberately do not do

- No "5 stars only" routing (prohibited).
- No staff leaderboard or review quotas (prohibited as of the 2026 policy).
- No incentives, raffles, discounts, or "review for a coffee".
- No automated reply without recorded consent.
- No review-text archive beyond 30 days.
- No purchasing of reviews or review removal.
- No follow-up after opt-out, ever, across tenants.

---

## 3. Competitor teardown

Prices are public list prices, USD, as displayed on 2026-12-08. Enterprise
platforms hide price behind a quote; that is itself a finding.

| Product | Public price | Strongest mechanism | Weakness / opening |
|---|---|---|---|
| **GatherUp** | $99/mo 1 location; $60/location/mo 2+ (annual) | Universal BCC email integration — BCC a location address on any transactional email and a request is created; flexible delay (1–23h, 1–7d, 1–12w); 100+ review sites | Their published "Ratings & Reviews Flow" routes by rating before the public review, which is exactly the gating Google prohibits. We implement the BCC-style ingestion and flexible delay, but a single ungated path |
| **NiceJob** | $75–135/mo | CRM triggers on "job complete"/"invoice paid"; 1 SMS + up to 3 emails/14 days; review widgets and microsite | Reminder volume looks tuned for vendor-reported volume, not recipient tolerance; no published methodology. We cap at 2 touches and measure holdout lift |
| **Birdeye** | Quote only; ~$80–115/location/mo (Reputation comparable) | Broad suite: reviews, listings, messaging, AI replies | Public complaints cluster around billing and contracts: 90-day notice, 8% renewal fee, disputed charges after cancellation requests (G2, Trustpilot). Our opening: month-to-month, published price, self-serve cancel |
| **Podium** | No public price | SMS-first conversation and payments; strong local SMB brand | Cancellation/auto-renewal complaints are the dominant public theme; support quality complaints; duplicate review requests reported by a Capterra reviewer ("clients received review requests multiple times — even if they had already left a review"). Our opening: duplicate prevention by construction and transparent billing |
| **Reputation.com** | $80/location/mo (Core), $115 with Pulse | Enterprise analytics and listening | Price and implementation weight for a 1–3 location business |
| **Shout About Us** | $0.50–$3.00/location/mo + usage | Review-data API across 80+ sites, webhooks | A build-vs-buy benchmark: at 100 locations this is $50–300/mo for data only, still leaving the request engine, consent, and billing to build |

Public complaint sources:
https://www.capterra.com/p/164285/Podium/, https://www.trustpilot.com/review/podium.com,
https://www.g2.com/products/birdeye/reviews, https://www.trustpilot.com/review/birdeye.com,
https://www.saasswitcher.com/blog/birdeye-reviews (aggregation of contract terms).

### Open-source prior art (reuse assessment)

| Project | License | What it covers | What it does not | Reuse decision |
|---|---|---|---|---|
| [OpenGMB](https://github.com/synectus/OpenGMB) | MIT | GBP reviews, replies, posts, profile edits, rank tracking, approval rules, MCP, Docker | No request engine, no consent/opt-out, no billing, no multi-tenant SaaS onboarding | Closest prior art for the reply/approval pattern. We adopt the approval-before-publish principle; we do not vendor the app because it is a separate product with its own schema and Docker stack |
| [ReviewPing](https://github.com/jayc595/review-ping) | MIT | Next.js + Supabase + Prisma + Stripe request flow | Small, single-tenant, no Google API sync, no compliance model | Confirms the stack is viable; no code copied |
| [review-request-automator](https://github.com/Hand-On-Web-Ltd/review-request-automator) | MIT | Email/SMS request + reminder, tracking | Single-tenant, no consent, no quotas, no sync | Not reused |
| [gbp-reviews-insights](https://github.com/novotergum/gbp-reviews-insights) | MIT | Scheduled export of GBP reviews/insights to webhook, 90+ locations | No product, no replies, no requests | Useful proof that scheduled polling is sufficient at 90+ locations |
| `libphonenumber-js` | MIT | E.164 parsing/validation across regions | — | **Reused** as the only phone parser; hand-rolled validation is a deliverability bug factory |
| `qrcode` | MIT | QR SVG/PNG generation | — | **Reused** for print-ready location QR codes |

### REA evidence (public surface only)

REA (`rea-agents` 7.0.0) was used against `https://gatherup.com/features` in a
controlled headless Chromium replay. The capture was complete: 114 network
transactions, 342 events, 36 origins, 5.0s. Confirmed observations:

- the marketing page is HubSpot-hosted and instrumented with Hotjar, Microsoft
  Clarity, Google Analytics and LinkedIn/DoubleClick pixels;
- a `widget.reviewability.com` request shows a third-party review-display widget
  embedded on the marketing site;
- the page redirected to `/solutions/`, not `/features/`, i.e. the public
  information architecture changed and the documented feature URL is stale;
- 50 script and 25 stylesheet requests — a heavy marketing surface with no
  observable product API.

The follow-up attempt to statically analyse the public `app.gatherup.com/signup`
bundle did not complete: REA's `analyze-web-bundle` could not reach the loopback
CDP endpoint from its own process (provider_unavailable / endpoint_unreachable)
after the target page was confirmed present via `/json/list`. That is a tooling
limitation, recorded rather than hidden. It is **not** evidence about GatherUp's
internals.

**What this does and does not establish:** the capture is authoritative for the
public page's network behaviour and third-party dependencies. It establishes
nothing about the authenticated product, its data model, or its automation
logic. Those remain inferences from documentation and public help-centre pages,
and are labelled as such.

---

## 4. Channel and consent constraints

| Channel | Real cost (public rate) | Constraint that shapes design |
|---|---|---|
| SMS (AU) | $0.0515/segment outbound (Twilio, Nov 2026) + carrier fees | Sender ID registration; Australian Spam Act consent; STOP handling mandatory |
| SMS (US) | $0.0083/segment + carrier fees | A2P 10DLC registration; TCPA express written consent for marketing |
| Email | ~$0.0009/email (Resend, 50k plan overage) | Unsubscribe in every message; existing-customer basis varies by jurisdiction |
| WhatsApp | Per delivered message, category + market (Meta, since 2025-07-01); utility template required outside a service window | Opt-in required; template approval latency; 24h service window |
| QR / link | $0 marginal | Must be self-serve signage, not staff pressure |

Sources: https://www.twilio.com/en-us/sms/pricing/au,
https://www.twilio.com/en-us/sms/pricing/us, https://resend.com/pricing,
https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing.

**Decision:** SMS and WhatsApp are opt-in only, per channel, with the consent
event stored (source, timestamp, IP hash, text version). Email may use an
existing-customer basis where the tenant declares it, but every message has a
one-click unsubscribe. Global suppression is checked before every send, not just
within the tenant. WhatsApp is behind a feature flag until template approval,
because a half-working channel is worse than no channel.

---

## 5. Feasibility findings that change the plan

1. **n8n is the wrong core.** It is excellent for customer-specific glue, but as
   the product core it adds a second runtime, a second datastore, an execution
   history that may contain review text (30-day problem), and a visual workflow
   that cannot be unit-tested or tenant-isolated. It is optional at the edge
   (webhook into the API), not the engine. *Decision: Node service, no n8n in the
   critical path; expose webhooks/Zapier-compatible endpoints instead.*
2. **Supabase is optional, not required.** Postgres + RLS is a good production
   target, but the same schema runs on SQLite for a single deployment and on
   Postgres later. Requiring Supabase adds a vendor, a network hop and a second
   auth system for a product whose data volume is tiny. *Decision: SQLite by
   default (WAL, one file, trivial backup). The schema shape ports; the SQL does
   not - the code uses SQLite's `?` placeholders and upserts directly, so a
   Postgres move is a deliberate port, not a driver swap. Supabase remains an
   option for buyers who require managed Postgres, not a supported deployment in
   this build.*
3. **Next.js is not required for v1.** The product is forms, tables and a webhook
   receiver. Server-rendered HTML from the same Node process keeps one deploy
   unit, one auth model, and no build step. A Next.js front end can be added
   against the same API. *Decision: server-rendered admin UI; JSON API is the
   contract.*
4. **Google API approval is a business risk, not just a build task.** The
   third-party policy prohibits giving end-clients indirect programmatic access
   to Google's APIs through the platform's project, and requires the tool to be
   disclosed in the access application. A multi-tenant product that stores one
   refresh token per location may be read either as "our own use on behalf of
   the client" (allowed) or as "providing indirect access" (not allowed). This is
   ambiguous in the published policy and must be resolved with Google in the
   access application, not assumed. *Decision: apply as a third-party tool with
   per-client OAuth; design a per-client Google Cloud project fallback for
   enterprise tenants; document the aggregator (Shout About Us) as a commercial
   fallback if approval is refused.*
5. **Review conversion cannot be measured exactly.** See 1.7. *Decision: holdout
   experiment is a product feature, not an analytics afterthought.*

---

## 6. Underserved opportunities (ranked by evidence strength)

1. **Compliance-by-construction.** Competitors still sell rating-routing flows
   that Google's 2026 policy explicitly names. A product that cannot gate is
   differentiated to any buyer who has been warned.
2. **Honest measurement.** Everyone reports "reviews generated"; nobody shows a
   control group. Holdout lift is defensible in a sales conversation and makes
   renewal a data decision.
3. **Published per-location pricing, month-to-month.** The most consistent
   complaint theme across Birdeye and Podium is contract and billing friction.
4. **Duplicate prevention.** A documented Capterra complaint is customers being
   asked repeatedly after already reviewing. Unique constraints and a cooldown
   solve it structurally.
5. **Google's 30-day rule handled properly.** Most tools appear to keep review
   text forever. A purge job plus re-fetch is boring, correct, and sells to
   regulated buyers.
6. **WhatsApp-first for AU/UK/SEA.** Email + SMS is the default in US tools;
   WhatsApp is how many local businesses actually talk to customers.

## 7. Rejected ideas

- **Satisfaction pre-screen ("how did we do?")** — gating. Rejected.
- **Auto-posting replies to everything** — no specific consent; brand risk on
  complaints. Rejected as default.
- **Scraping Google Maps** — violates terms, brittle, no attribution. Rejected.
- **Storing full review history forever** — violates 30-day storage rule.
  Rejected.
- **n8n as the engine** — untestable core, second datastore. Rejected.
- **Buying review-removal services** — prohibited. Rejected.
- **Incentives of any kind** — prohibited and legally exposed. Rejected.

## 8. Open questions to validate with real data

1. Does the 2h initial ask beat next-morning for trades? (A/B, needs live tenants.)
2. Does one reminder at day 5 beat day 7 and day 10? (A/B.)
3. What is the true holdout lift for a 1–3 location business? (Needs ~200
   service events per arm for a 3-point effect at 80% power.)
4. Does WhatsApp outperform SMS in Australia on click-through and cost per
   review? (Blocked on template approval.)
5. Will Google approve a multi-tenant request/reply tool under the third-party
   policy? (Blocked on application; 14-day stated review.)

These are not assumptions dressed as findings. They are the experiments the
system is built to run.
