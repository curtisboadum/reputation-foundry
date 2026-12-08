# Operating costs

Derived from `src/costs.ts` on 2026-12-08 (`npm run costs` prints the current
numbers). All figures USD, excluding sales tax. Public rates are sourced;
assumptions are labelled.

## 1. Model inputs

| Input | Value | Source / status |
|---|---|---|
| SMS (AU) | $0.0515/segment + $0.008 carrier | Twilio AU list, Nov 2026; carrier fee is an estimate |
| SMS (US) | $0.0083/segment + $0.008 carrier | Twilio US list; carrier fee estimate |
| Email | $0.0009/email | Resend overage (50k plan) |
| WhatsApp (AU utility) | $0.0113/delivered message | Meta rate card effective 2026-10-01 |
| Channel mix | 60% SMS, 30% email, 10% WhatsApp | Design assumption, not measured |
| SMS segments | 1.2/message | Estimate for personalised copy + link |
| AI | $0.0004/review, 20 reviews/100 requests | Conservative API cost |
| Infrastructure | $7/month per deployment | 2 GB VPS + backup |
| Support | 15 min/deployment/month at $30/h | Operational assumption |
| Conversion | 12% request-to-review | Industry-range assumption, to be replaced by real data |

The WhatsApp rate was corrected during review: an earlier draft used $0.0286, an
old/assumed figure. Meta's current Australian utility rate is **$0.0113**, a 2.5x
difference. Marketing classification would be **$0.0842**, so the template
category must be confirmed before the number is used in a contract.

## 2. Variable cost per volume

| Requests/month | Messaging | AI | Variable total | Per request | Per 1,000 | Per review at 12% |
|---|---|---|---|---|---|---|
| 100 | $4.42 | $0.01 | $4.43 | $0.04 | $44.32 | $0.37 |
| 300 | $13.27 | $0.02 | $13.30 | $0.04 | $44.32 | $0.37 |
| 500 | $22.12 | $0.04 | $22.16 | $0.04 | $44.32 | $0.37 |
| 1,000 | $44.24 | $0.08 | $44.32 | $0.04 | $44.32 | $0.37 |
| 5,000 | $221.20 | $0.40 | $221.60 | $0.04 | $44.32 | $0.37 |
| 10,000 | $442.40 | $0.80 | $443.20 | $0.04 | $44.32 | $0.37 |

**Headline: $44.32 per 1,000 review requests, $0.37 per expected review in
variable cost.**

Infrastructure ($7/month) and support ($7.50 at 15 minutes) are fixed per
deployment, not per request. At 100 requests/month they dominate: $4.43 variable
plus $14.50 fixed is about **$18.93**. At 1,000 requests the all-in month is
about **$58.82**.

## 3. Sensitivity: SMS is the cost

| SMS share | Cost per 1,000 requests |
|---|---|
| 0% (email/WhatsApp only) | $3.58 |
| 25% | $20.55 |
| 60% (model) | $44.32 |
| 100% | $71.48 |

The table holds the email/WhatsApp split at 75/25 of the non-SMS volume, so the
60% row is the modelled mix. A US deployment at $0.0083/segment plus the same
carrier fee is about **3.7x cheaper** on the full SMS rate (about 6x cheaper
before carrier fees). Email-only deployments cost a fraction of an SMS-heavy one
without any code change.

WhatsApp sensitivity: utility at $0.0113 keeps it cheaper than SMS; marketing at
$0.0842 makes it the most expensive channel. Do not assume utility classification
until Meta approves the template.

## 4. Simplest deployment

One 2 vCPU / 2 GB VPS ($7-12/month), Caddy for TLS, one SQLite file, two systemd
units, off-host backups. No managed database, queue, Redis or container platform.
The operational work is:

- one deploy per release (two units restarted);
- a nightly backup and quarterly restore test;
- provider/template renewals;
- support, which dominates the provider bill at low volume and is about
  two-thirds of it at 1,000 requests/month.

This is deliberately less infrastructure than a suite needs, because the
foundation's value is the request policy and the measurement, not the runtime.

## 5. Assumptions to replace with real deployment data

- Actual channel mix by trade and region.
- Actual SMS segment count (personalisation + link).
- Actual request-to-review conversion and holdout lift.
- Provider deliverability and template classification.
- Google API quota costs (currently $0, but approval may impose limits).
