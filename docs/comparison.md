# Comparison

Prices are public list prices in USD as displayed on 2026-12-08. Enterprise
vendors hide price behind a quote; that is a finding, not a gap in the research.
Full sources and REA evidence: [discovery.md](discovery.md).

## 1. What the market actually sells

| Product | Public price | Strongest confirmed mechanism | Weakness / opening |
|---|---|---|---|
| **GatherUp** | $99/mo 1 location; $60/location/mo 2+ (annual) | Universal BCC ingestion: BCC a location address on any transactional email and a request is created; flexible delay (1-23h, 1-7d, 1-12w); 100+ review sites | Published "Ratings & Reviews Flow" routes by rating before the public review, which is gating; stale `/features` URL; heavy marketing stack with no observable product API |
| **NiceJob** | $75-135/mo | CRM triggers on "job complete"/"invoice paid"; 1 SMS + up to 3 emails over 14 days; widgets and microsite | Reminder volume is tuned to vendor-reported volume, not recipient tolerance; no published methodology |
| **Birdeye** | Quote only; ~$80-115/location/mo (Reputation comparable) | Broad suite: reviews, listings, messaging, AI replies | Public complaints cluster around billing and contracts: 90-day notice, 8% renewal fee, disputed charges (G2, Trustpilot) |
| **Podium** | No public price | SMS-first conversation and payments; strong local SMB brand | Cancellation/auto-renewal complaints dominate; duplicate review requests reported by a Capterra reviewer even after a review was left |
| **Reputation.com** | $80/location/mo Core; $115 with Pulse | Enterprise analytics and listening | Price and implementation weight for a 1-3 location business |
| **Shout About Us** | $0.50-$3.00/location/mo + usage | Review-data API across 80+ sites, webhooks | Data only; still leaves the request engine, consent, billing and UI to build |

The common pattern: the category sells a **suite** (listings, social, webchat,
payments, surveys) and bundles review requests into it. The request mechanics are
usually a fixed sequence with a rating branch. Pricing is opaque and contracts are
long.

## 2. Mechanism-by-mechanism

| Mechanism | Competitors | This build | Evidence |
|---|---|---|---|
| Trigger on completed job | CRM/API triggers, often native integrations | Idempotent `POST /api/v1/service-events`, external ID prevents duplicates | End-to-end tests |
| BCC ingestion | GatherUp's signature feature | Not implemented; API/webhook only | Gap |
| Delay before ask | 1-23h, 1-7d, 1-12w (GatherUp); immediate (some) | Completion + 2h, moved into local quiet hours; configurable | Policy settings + tests |
| Reminder cadence | Up to 3 emails/14 days (NiceJob) | Exactly one at +5 days; stops on click/review/opt-out | Flow tests |
| Channel mix | SMS + email + WhatsApp (enterprise); email-first (budget) | SMS/email/WhatsApp/QR, per-tenant consent | Adapter tests |
| Personalisation | Name, business, service; merge tags | Name, business, service, staff signature; capitalisation preserved | Messaging tests |
| Duplicate prevention | Inconsistent; Capterra reports repeats | One request per service event; customer cooldown; plan cap; global suppression | Flow + failure tests |
| Opt-out | STOP/unsubscribe; often per-tenant | STOP/one-click/API; **global across tenants** by address hash | Flow tests |
| Rating gate | Present in several flows (prohibited) | Impossible: single ungated link | Policy tests |
| Review sync | Multi-site, widgets | Google only, official v4 API, per-location OAuth | Simulator + adapter |
| AI replies | LLM + approval workflows | Local templates + optional OpenAI-compatible LLM; human approval default | AI tests |
| Complaint SLA | Inbox/ticketing | Auto-open on 1-2 star or private negative; SLA, escalation, resolution | Failure tests |
| Measurement | "Reviews generated", dashboards | Click-through + name match + randomised holdout with significance | Reporting tests |
| Retention | Unclear; most keep content | 30-day purge of name/comment; 90-day stats; strict mode deletes row | Retention tests |
| Pricing | Quote/contract, per location | Published monthly, hard caps, self-serve cancel path | Plans + billing tests |
| Ops | Vendor-hosted, opaque | One VPS, one SQLite file, two systemd units | deploy.md |

## 3. Where this build is genuinely better

1. **Compliance by construction.** The rating branch is not a setting that can be
   turned off; it does not exist. For a buyer who has been warned about gating,
   this is a reason to switch, not a feature checklist item.
2. **Causal measurement.** A randomised holdout with a two-proportion test is the
   only way to say "our asks caused these reviews". No competitor in the public
   material reviewed publishes a control group. This makes renewal a data
   conversation instead of a vendor claim.
3. **Duplicate prevention as a schema property.** One request per service event,
   plus a cooldown and global suppression. The most consistent complaint about
   Podium and other tools is repeated asks; this design cannot produce them from
   the same event.
4. **Retention that matches the API terms.** 30-day content purge and a complaint
   record that never copies review text. Most tools appear to keep text forever;
   regulated buyers notice.
5. **Unit economics.** $44 per 1,000 requests and two runtime dependencies. A
   competitor at $80-115/location/month is 2-3x the price at one location and
   orders of magnitude more infrastructure.
6. **Honest scope.** No listings, social, webchat or payments. That is less
   product, but it is also less surface to break, secure and support.

## 4. Where competitors are stronger

These are not hand-waved away:

- **Google API approval and live sync.** This build has a simulator and a written
  adapter, not an approved production app. GatherUp/Birdeye/Podium already have
  it. Until approval, the product can collect via links but cannot sync/reply.
- **Integrations.** No native ServiceM8, Jobber, Housecall Pro, HubSpot, Salesforce
  or POS connectors. The API is the integration; competitors ship the connectors.
- **BCC ingestion.** A genuinely low-friction onboarding mechanism this build
  lacks. It is a candidate for v2 because it needs an inbound email parser, not a
  new architecture.
- **Listings/social/payments.** Buyers who want one suite will pick a suite.
- **Brand, reviews and case studies.** A new product has none.
- **Enterprise controls.** No SSO, MFA, granular RBAC, audit export or SOC 2.
- **Multi-site breadth.** Google only; competitors cover 80+ sites. The narrow
  focus is deliberate, but it loses multi-platform buyers.
- **Mobile app and staff workflows.** The admin UI is responsive web, not a native
  app.

## 5. Why the narrower approach is the right v1

The evidence says the review request is a **policy and timing problem**, not a
feature-count problem. The strongest confirmed mechanisms are: trigger on a real
transaction, ask once with a short delay, personalise, make the link one tap,
remind once, stop on any signal, and measure against a control. Everything else
(listings, social, payments) is adjacent revenue, not review conversion.

Building the narrow engine first gives three advantages a suite cannot copy
quickly:

- It can be sold at $79 without a contract and still carry ~70% margin.
- It can pass a compliance review because the prohibited paths do not exist.
- It can prove lift with a holdout, which is the only claim a sophisticated buyer
  should accept.

The honest risk is distribution, not architecture: Google approval, integrations
and brand are the hard parts. The code is deliberately small so those can be
solved with money and time rather than a rewrite.
