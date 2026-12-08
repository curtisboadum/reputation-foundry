# Compliance

This document maps the implemented controls to the rules that shape them. It is
engineering evidence, not legal advice. A deployment still needs a lawyer for its
jurisdiction and a review of the tenant's own consent notices.

## 1. Rules the product is designed around

| Source | Requirement | Control in this build |
|---|---|---|
| Google Business Profile policies / review solicitation rules | No fake reviews, no incentives, no selective solicitation, no discouraging negative reviews, no staff pressure | Single public review link for every customer; no rating question before the link; no incentives; no staff leaderboard or quota; policy linter blocks conditional wording |
| Google Business Profile API terms | Access via approved OAuth project; do not scrape; respect caching/storage limits; no indirect access for third parties | Per-location OAuth, official v4 endpoints, no scraping, 30-day content purge, third-party access model disclosed in the application |
| FTC rule on fake reviews and testimonials (2024) | Prohibits fake/AI-generated reviews, buying reviews, incentives conditioned on sentiment, review suppression | No synthetic reviews, no purchase, no sentiment-conditioned reward, no suppression; private feedback is offered to everyone |
| Australian Spam Act 2003 | Consent, sender identification, functional unsubscribe, no address harvesting | Express or existing-customer basis recorded; business identified; STOP and one-click unsubscribe; suppression checked globally |
| Australian Privacy Act / APPs | Collection notice, purpose limitation, security, access/correction, retention | Consent record with source and timestamp; encrypted tokens; export endpoint; retention job; audit log |
| GDPR (if EU tenants/customers) | Lawful basis, minimisation, erasure, processor terms, transfer mechanism | Consent/existing-customer basis; data minimisation; retention; DPA and SCCs must be signed with each subprocessor |
| CCPA/CPRA (if California) | Notice at collection, deletion, no sale | No sale of data; deletion via retention and manual request process |

## 2. The five prohibitions, enforced in code

1. **No gating.** `/r/:token` goes straight to Google. There is no "how did we
   do?" step and no branch that sends only happy customers to Google.
2. **No incentives.** The outbound linter rejects discount, gift card, cash,
   prize, freebie and "in exchange for" language. There is no reward field.
3. **No fake reviews.** No review-creation API is called (none exists), no
   synthetic review rows are written, no scraping.
4. **No selective solicitation.** Eligibility is based on a completed service
   event and consent, never on predicted rating or staff judgement. The 10%
   holdout is random, not rating-based. An open complaint is also **not** an
   exclusion: if complainants were removed from the pool, the remaining pool
   would be the customers most likely to be positive. The invitation asks for an
   honest review, not a favourable one, and the private feedback page is offered
   to everyone. Complaints are handled on their own SLA instead.
5. **No pressure.** No staff quotas, no "ask again until they review", one
   reminder maximum, quiet hours, and a global opt-out.

The linter is deliberately conservative. It can produce false positives (for
example, a legitimate "we do not offer compensation" sentence). A human can edit
the template, but cannot disable the prohibitions through tenant settings.

Text is normalised before matching (Unicode NFKC, zero-width characters removed,
Cyrillic lookalikes folded, common leetspeak decoded) so `5 st@r`, `g1ft c4rd`
and a zero-width `5 star` are caught by the same rules. This raises the cost of
casual evasion; it does not make the check complete. A novel phrasing in any
language can still miss every pattern.

## 3. Consent model

Consent is recorded per channel with status, basis, source, IP hash and the
version of the text shown. The `consents` row holds the current state for fast
checks; every change is also appended to `consent_events`, so a later denial does
not erase the grant history.

| Channel | Basis | Capture | Opt-out |
|---|---|---|---|
| SMS | Express opt-in; existing-customer only where the tenant's jurisdiction allows it | Tenant declaration, inbound keyword, or API field with source | STOP/UNSUBSCRIBE inbound webhook, `/u/:token`, API |
| Email | Express or existing-customer basis declared by the tenant | Same, with the tenant's privacy notice URL | One-click unsubscribe in every message, `/u/:token`, API |
| WhatsApp | Express opt-in; approved utility template | API/tenant declaration, WhatsApp opt-in event | STOP, `/u/:token`, API |
| QR / link | Customer initiates the visit; no message is sent | No consent needed to open a public page | N/A |

**Global suppression is keyed by channel + normalised address hash, not by
tenant.** If a customer opts out of one business on the deployment, no other
tenant can message that address. This is stricter than most competitors and
prevents the "opted out of A, spammed by B" failure.

Consent does not override the messaging rules: a granted SMS record still cannot
send outside quiet hours, after the monthly cap, or after a suppression.

## 4. Message content rules

Every outbound message is linted before it is queued:

- Must contain a working opt-out (STOP for SMS/WhatsApp, unsubscribe link for
  email).
- Must not contain incentive, conditional, pressure, fake-urgency or
  review-gating language.
- Must be under the channel limit and contain a review link (email may also
  carry the unsubscribe link; at most two links).
- Must not ask for a specific star rating or a positive review.

The default templates identify the business and the sender. That is a template
rule, not a linter rule; a custom template that omits the name would pass the
linter, so operators should keep the stock wording or review edits manually.

### Why a regex check is not the guarantee

A pattern match cannot prove a message is compliant. The structural controls
are what make the claim defensible:

- Outbound request bodies come only from the reviewed template registry in
  `messaging.ts`; a tenant cannot author a free-form message body. Tenant text
  is limited to the sender name and signature and is linted after substitution.
- Email subjects are linted with the body; a subject cannot carry the incentive
  or rating language that the body would reject.
- A message that fails the linter is never sent. It is stored as
  `blocked_policy` with the violations and an audit entry.
- Replies are drafted, not published: a human approves them unless the tenant
  explicitly enables auto-publish, and auto-publish still requires a 4★+ review,
  no open complaint, and a clean reply linter.
- The linter is a pre-filter that catches cheap evasions. The compliance claim is
  the combination of fixed templates, a fail-closed queue and human approval, not
  the regex alone.

Reply linting is separate: no incentives or compensation, no rating influence,
no unqualified promises, no personal data, no links. A reply that fails cannot be
auto-published and is flagged for human editing. Tone, blame and admitting
liability are not machine-checked; the default is human approval for exactly
that reason.

## 5. Google review content retention

| Data | Default | Strict mode |
|---|---|---|
| Reviewer display name | Deleted at 30 days | Review row deleted at 30 days |
| Review comment | Deleted at 30 days | Review row deleted at 30 days |
| Sentiment / topics derived from text | Deleted at 30 days | Review row deleted at 30 days |
| Rating | Kept for aggregate reporting | Deleted with the row |
| Daily rating counts (`review_stats`) | 90 days | 90 days |
| Complaint summary | Generic ("2-star public review"), never the comment | Same; review link cleared |
| Messages (name, link) | Kept for delivery/audit; deployment retention policy applies | Same |
| Audit log | 2 years recommended; no automatic purge | Same |

The purge job runs on every worker tick. `POST /api/v1/retention/purge` runs it on
demand. `STRICT_CONTENT_RETENTION=true` deletes the row instead of nulling the
fields; a fabricated neutral rating would be worse than deletion.

**Why 30 days:** Google's API terms restrict how long review content may be
cached. Thirty days is the conservative interpretation used here. The local copy
is purged; Google remains the system of record, and a later sync does not
repopulate a purged row. A purged review can still be read in Google, but it
cannot be drafted from the local copy. `review_stats` keeps non-content
aggregates. Strict mode writes a non-content tombstone before deleting the row,
so the next poll cannot re-import it.

## 6. Attribution honesty

Google provides no parameter that identifies which request produced a review.
The product therefore:

- Measures click-through exactly via its own link.
- Labels first-name matching as a heuristic.
- Reports a randomised holdout with a two-proportion test as the causal measure.
- Never claims "X reviews generated" from name matching alone.

This is a compliance issue as well as a measurement one: claiming causation that
the data cannot support is a misleading representation to buyers.

## 7. AI use

- Sentiment and topic extraction run locally by default; no customer text is sent
  to a third party unless `LLM_MODE=http` is configured.
- Reply drafts are labelled as drafts. Auto-publish requires an explicit tenant
  setting, rating >= 4, no open complaint and a clean reply linter.
- The prompt forbids inventing facts, offering money, discounts or free work,
  asking the reviewer to change or remove the review, guaranteeing an outcome,
  including contact details or URLs, and mentioning an ongoing investigation.
- A tenant remains responsible for the reply it publishes; the audit log records
  whether a human or the worker published it.
- No AI is used to generate reviews or to select which customers are asked.

## 8. Data subject requests

| Request | Implemented path |
|---|---|
| Access / portability | `GET /api/v1/export` returns the tenant's structured data, including consent events; a customer-level export is a manual query |
| Erasure | Opt-out suppresses future contact; `POST /api/v1/retention/purge` removes Google content; full customer deletion is currently a manual database operation |
| Correction | Admin UI edits customer name/contact; `consent_events` history is append-only |
| Objection to marketing | `/u/:token`, STOP, or API opt-out; takes effect before the next send |

The missing self-service customer deletion endpoint is a real gap for a scaled
GDPR deployment. It is listed in [security.md](security.md) and
[reviews.md](reviews.md), not hidden.

## 9. Subprocessors and data flows

| Provider | Data | Where | Contract needed |
|---|---|---|---|
| Google Business Profile API | Review text, reviewer name, rating, reply | Google | API terms + OAuth application |
| Twilio | Phone number, message body | US/regional | DPA, A2P 10DLC or AU sender ID |
| Resend | Email address, message body | US | DPA, SCCs if EU |
| Meta WhatsApp | Phone number, template parameters | Meta | DPA, template approval |
| Stripe | Billing contact, payment metadata (no card data stored) | US | DPA |
| LLM provider (optional) | Review text and business name | Configured endpoint | DPA, no-training terms |

The deployment itself stores data in one SQLite file. Backups are the operator's
responsibility and inherit the same retention obligations.

## 10. Open external dependencies

1. **Google third-party API approval.** The multi-tenant OAuth model must be
   disclosed and approved. If refused, the fallback is an aggregator API
   (Shout About Us) or per-client Google Cloud projects. This is a commercial
   risk, not a code defect.
2. **WhatsApp template category.** A post-transaction review request should be a
   utility template, but Meta may classify it as marketing. The Australian
   marketing rate is 8.42c vs 1.13c utility; confirm in template review.
3. **SMS sender ID and A2P registration.** Required before live SMS in AU/US.
4. **Tenant privacy notices.** The product gives tenants the fields and links; it
   cannot write their privacy policy.
5. **Legal review by jurisdiction.** Especially for existing-customer email basis
   and for Queensland/NSW-specific rules.

## 11. Evidence trail

- Discovery sources, competitor policy analysis and the 2024 FTC rule:
  [discovery.md](discovery.md).
- Automated policy tests: `tests/policy.test.ts` (gating, incentives, pressure,
  opt-out, auto-publish conditions).
- Retention tests: `tests/failures.test.ts` (30-day redaction, strict deletion,
  stats expiry).
- Security tests: `tests/security.test.ts` (auth, CSRF, tenant isolation,
  webhook signatures, retention visibility).
