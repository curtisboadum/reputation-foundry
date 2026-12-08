# Operating costs and revenue model

Generated from `src/costs.ts` on 2026-12-08 (`npm run costs`). All figures USD,
excluding sales tax. Public rates are sourced; assumptions are labelled.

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
| Infrastructure | $7/month per deployment | 2 GB VPS + backup, shared by 20 businesses |
| Support | 15 min/business/month at $30/h | Assumption |
| Stripe | 2.9% + $0.30 | List rate |
| Conversion | 12% request-to-review | Industry-range assumption, to be replaced by pilot data |

The WhatsApp rate was corrected during review: an earlier draft used $0.0286, an
old/assumed figure. Meta's current Australian utility rate is **$0.0113**, a 2.5x
difference. Marketing classification would be **$0.0842**, so template category
must be confirmed before pricing is locked.

## 2. Cost per volume

| Requests/month | Messaging | AI | Total | Per request | Per 1,000 | Per review at 12% |
|---|---|---|---|---|---|---|
| 100 | $4.42 | $0.01 | $4.43 | $0.04 | $44.32 | $0.37 |
| 300 | $13.27 | $0.02 | $13.30 | $0.04 | $44.32 | $0.37 |
| 500 | $22.12 | $0.04 | $22.16 | $0.04 | $44.32 | $0.37 |
| 1,000 | $44.24 | $0.08 | $44.32 | $0.04 | $44.32 | $0.37 |
| 5,000 | $221.20 | $0.40 | $221.60 | $0.04 | $44.32 | $0.37 |
| 10,000 | $442.40 | $0.80 | $443.20 | $0.04 | $44.32 | $0.37 |

**Headline: $44.32 per 1,000 review requests, $0.37 per expected review.**

## 3. Per business, per month

| Plan | Price | Locations | Requests | Variable | Infra share | Support | Stripe | Total cost | Margin | Margin % |
|---|---|---|---|---|---|---|---|---|---|---|
| Starter | $79 | 1 | 300 | $13.30 | $0.35 | $7.50 | $2.59 | $23.74 | $55.26 | **69.9%** |
| Growth | $149 | 3 | 1,000 | $44.32 | $0.35 | $7.50 | $4.62 | $56.79 | $92.21 | **61.9%** |
| Scale | $299 | 10 | 3,000 | $132.96 | $0.35 | $7.50 | $8.97 | $149.78 | $149.22 | **49.9%** |

Infrastructure is $7/month shared across 20 businesses ($0.35 each). At 100
businesses the share falls to $0.07; at 5 businesses it rises to $1.40.

## 4. Per location, per month

| Plan | Price per location | Requests per location | Variable cost per location | Gross margin per location |
|---|---|---|---|---|
| Starter (1) | $79.00 | 300 | $13.30 | $55.26 |
| Growth (3) | $49.67 | 333 | $14.77 | ~$30.00 |
| Scale (10) | $29.90 | 300 | $13.30 | ~$14.50 |

Multi-location pricing is deliberately cheaper per location because support and
infrastructure are shared. At Scale, messaging is 89% of the cost; there is no
room for a $0.05 SMS unless the price rises or the channel mix shifts to email.

## 5. Break-even

At $79 and the modelled variable cost, the marginal break-even is about **1,606
requests/month** before support and infrastructure. That number is misleading on
its own: the Starter plan caps requests at 300, so the cap - not the message cost
- is the commercial constraint. The real break-even is a customer count: at 20
businesses, fixed infrastructure is covered by roughly **0.2 Starter customers**.

## 6. Sensitivity: SMS is the cost

| SMS share | Cost per 1,000 requests |
|---|---|
| 0% (email/WhatsApp only) | $2.11 |
| 25% | $19.73 |
| 60% (model) | $44.41 |
| 100% | $72.61 |

A US deployment at $0.0083/segment is about 6x cheaper on SMS than Australia.
That is a pricing lever, not a rounding error. Email-only tenants can be offered
a cheaper plan without changing the code.

WhatsApp sensitivity: utility at $0.0113 keeps it cheaper than SMS; marketing at
$0.0842 makes it the most expensive channel. Do not assume utility classification
until Meta approves the template.

## 7. Simplest commercially viable deployment

One 2 vCPU / 2 GB VPS ($7-12/month), Caddy for TLS, one SQLite file, two systemd
units, off-host backups. No managed database, queue, Redis or container platform.
At 20 businesses the infrastructure cost is under $1/business/month; at 100 it is
cents. The operational work is:

- one deploy per release (two units restarted);
- a nightly backup and quarterly restore test;
- provider/template renewals;
- support, which the model prices at 15 minutes per business per month.

This is deliberately less infrastructure than the product needs, because the
product's value is the request policy and the measurement, not the runtime.

## 8. Revenue model

**Published monthly pricing, no contract, cancel anytime.**

| Plan | Price | Locations | Requests/month | Target customer |
|---|---|---|---|---|
| Starter | $79 | 1 | 300 | Sole trader / single van |
| Growth | $149 | 3 | 1,000 | Small multi-site operator |
| Scale | $299 | 10 | 3,000 | Regional group / franchisee |

- Hard caps at the plan limit; the API returns `plan_limit_reached` rather than
  silently billing overage. Overage pricing is a later product decision.
- 14-day trial with 50 requests, no card required. This is implemented.
- Annual prepay: two months free (not implemented; a Stripe price is enough).
- Optional done-for-you onboarding ($299 one-off): Google connection, template
  review, QR pack, first campaign. This is a service, not code.
- No per-location API pass-through. The only usage-based cost is messaging, which
  is bundled into the plan.

At the modelled margins, 100 businesses at a $120 blended ARPU produce ~$7,000
gross profit/month before sales and engineering. The business is viable at small
scale because fixed infrastructure is ~$7, not because of optimistic conversion.

## 9. What would break the model

1. **WhatsApp marketing classification** at $0.0842 for 10% of messages adds
   ~$0.007/request, about 16% of variable cost.
2. **SMS price increases** of 20% cut Starter margin by ~3 points.
3. **Support at 60 min/business/month** turns the $7.50 support line into $30 and
   cuts Starter margin to ~40%. Onboarding quality is the margin lever.
4. **A carrier surcharge of $0.02/segment** (vs $0.008 modelled) adds ~$0.009 per
   request at 60% SMS, ~20% of variable cost.
5. **Low conversion** does not change messaging cost, but it changes the value
   story: at 5% conversion the cost per review is $0.89, still far below the
   value of a review to a local business.

## 10. Assumptions to replace with pilot data

- Actual channel mix by trade and region.
- Actual SMS segment count (personalisation + link).
- Actual request-to-review conversion and holdout lift.
- Support minutes per business in the first 90 days.
- Stripe effective rate (international cards, disputes).
- Google API quota costs (currently $0, but approval may impose limits).
