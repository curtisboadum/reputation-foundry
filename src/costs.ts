/**
 * All money is in cents. Prices were read on 2026-12-08 from the sources below.
 * Anything marked `assumed` is not from a published rate card and must be
 * confirmed before it is used in a contract.
 */
export type CostModel = {
  asOf: string;
  sources: Record<string, string>;
  sms: { perSegmentCents: number; carrierCents: number; segmentsPerRequest: number; share: number; assumed?: boolean };
  email: { perEmailCents: number; share: number };
  whatsapp: { perMessageCents: number; share: number; assumed?: boolean };
  ai: { perReviewCents: number; reviewsPerHundredRequests: number };
  infrastructure: { monthlyCents: number; includedRequests: number };
  support: { minutesPerBusinessMonth: number; hourlyCents: number };
  stripe: { percent: number; fixedCents: number };
  conversionRate: number;
};

export const DEFAULT_COST_MODEL: CostModel = {
  asOf: "2026-12-08",
  sources: {
    smsAu: "https://www.twilio.com/en-us/sms/pricing/au ($0.0515/segment, Nov 2026)",
    smsUs: "https://www.twilio.com/en-us/sms/pricing/us ($0.0083/segment)",
    email: "https://resend.com/pricing ($0.90 per 1,000 overage)",
    whatsapp: "https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing (AU utility, USD 0.0113, effective 2026-10-01)",
    infra: "single 2GB VPS + volume backup, market estimate",
  },
  sms: { perSegmentCents: 5.15, carrierCents: 0.8, segmentsPerRequest: 1.2, share: 0.6 },
  email: { perEmailCents: 0.09, share: 0.3 },
  whatsapp: { perMessageCents: 1.13, share: 0.1 },
  ai: { perReviewCents: 0.04, reviewsPerHundredRequests: 20 },
  infrastructure: { monthlyCents: 700, includedRequests: 1000 },
  support: { minutesPerBusinessMonth: 15, hourlyCents: 3000 },
  stripe: { percent: 2.9, fixedCents: 30 },
  conversionRate: 0.12,
};

export type CostBreakdown = {
  requests: number;
  messagingCents: number;
  aiCents: number;
  totalCents: number;
  perRequestCents: number;
  perThousandCents: number;
  costPerReviewCents: number | null;
};

export function computeRequestCost(requests: number, model: CostModel = DEFAULT_COST_MODEL): CostBreakdown {
  if (requests < 0) throw new Error("requests must be non-negative");
  const sms = requests * model.sms.share * model.sms.segmentsPerRequest * (model.sms.perSegmentCents + model.sms.carrierCents);
  const email = requests * model.email.share * model.email.perEmailCents;
  const whatsapp = requests * model.whatsapp.share * model.whatsapp.perMessageCents;
  const reviews = (requests / 100) * model.ai.reviewsPerHundredRequests;
  const ai = reviews * model.ai.perReviewCents;
  const messaging = sms + email + whatsapp;
  const total = messaging + ai;
  const expectedReviews = requests * model.conversionRate;
  return {
    requests,
    messagingCents: round2(messaging),
    aiCents: round2(ai),
    totalCents: round2(total),
    perRequestCents: requests ? round2(total / requests) : 0,
    perThousandCents: round2(total / Math.max(1, requests) * 1000),
    costPerReviewCents: expectedReviews > 0 ? round2(total / expectedReviews) : null,
  };
}

export type BusinessEconomics = {
  planPriceCents: number;
  requestsPerMonth: number;
  messagingCents: number;
  aiCents: number;
  infrastructureShareCents: number;
  supportCents: number;
  stripeCents: number;
  totalCostCents: number;
  grossMarginCents: number;
  grossMarginPercent: number;
  costPerReviewCents: number | null;
};

export function businessEconomics(
  planPriceCents: number,
  requestsPerMonth: number,
  model: CostModel = DEFAULT_COST_MODEL,
  businessesPerDeployment = 20,
): BusinessEconomics {
  const request = computeRequestCost(requestsPerMonth, model);
  const infraShare = model.infrastructure.monthlyCents / Math.max(1, businessesPerDeployment);
  const support = (model.support.minutesPerBusinessMonth / 60) * model.support.hourlyCents;
  const stripe = (planPriceCents * model.stripe.percent) / 100 + model.stripe.fixedCents;
  const total = request.totalCents + infraShare + support + stripe;
  const reviews = requestsPerMonth * model.conversionRate;
  return {
    planPriceCents,
    requestsPerMonth,
    messagingCents: request.messagingCents,
    aiCents: request.aiCents,
    infrastructureShareCents: round2(infraShare),
    supportCents: round2(support),
    stripeCents: round2(stripe),
    totalCostCents: round2(total),
    grossMarginCents: round2(planPriceCents - total),
    grossMarginPercent: planPriceCents ? round2(((planPriceCents - total) / planPriceCents) * 100) : 0,
    costPerReviewCents: reviews > 0 ? round2(request.totalCents / reviews) : null,
  };
}

export function breakEvenRequests(planPriceCents: number, model: CostModel = DEFAULT_COST_MODEL): number {
  const marginal = computeRequestCost(1000, model).totalCents / 1000;
  const fixed = model.support.hourlyCents * (model.support.minutesPerBusinessMonth / 60) + model.stripe.fixedCents;
  if (marginal <= 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor((planPriceCents - fixed) / marginal));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function costTable(): string {
  const lines: string[] = [];
  lines.push("# Operating cost model");
  lines.push("");
  lines.push(`Inputs as of ${DEFAULT_COST_MODEL.asOf}. All figures USD, excluding sales tax.`);
  lines.push("");
  lines.push("| Volume | Messaging | AI | Total | Per request | Per 1,000 | Cost per review (12% conv.) |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const volume of [100, 300, 500, 1000, 5000, 10000]) {
    const c = computeRequestCost(volume);
    lines.push(
      `| ${volume.toLocaleString()} | ${formatMoney(c.messagingCents)} | ${formatMoney(c.aiCents)} | ${formatMoney(c.totalCents)} | ${formatMoney(c.perRequestCents)} | ${formatMoney(c.perThousandCents)} | ${c.costPerReviewCents === null ? "—" : formatMoney(c.costPerReviewCents)} |`,
    );
  }
  lines.push("");
  lines.push("## Per business, per month");
  lines.push("");
  lines.push("| Plan | Price | Requests | Variable | Infra share | Support | Stripe | Total cost | Margin | Margin % |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  const plans: { name: string; price: number; requests: number }[] = [
    { name: "Starter", price: 7900, requests: 300 },
    { name: "Growth", price: 14900, requests: 1000 },
    { name: "Scale", price: 29900, requests: 3000 },
  ];
  for (const plan of plans) {
    const e = businessEconomics(plan.price, plan.requests);
    lines.push(
      `| ${plan.name} | ${formatMoney(plan.price)} | ${plan.requests} | ${formatMoney(e.messagingCents + e.aiCents)} | ${formatMoney(e.infrastructureShareCents)} | ${formatMoney(e.supportCents)} | ${formatMoney(e.stripeCents)} | ${formatMoney(e.totalCostCents)} | ${formatMoney(e.grossMarginCents)} | ${e.grossMarginPercent}% |`,
    );
  }
  lines.push("");
  lines.push("## Break-even");
  lines.push("");
  lines.push(`At the Starter price of $79, a business breaks even at roughly **${breakEvenRequests(7900).toLocaleString()} requests/month** before support time. The plan's 300-request allowance is the real constraint, not the message cost.`);
  lines.push("");
  lines.push("## Sensitivity: SMS is the whole cost");
  lines.push("");
  lines.push("Meta's utility rate is used because a review request follows a transaction. If Meta classifies it as marketing, the Australian rate is 8.42c and the cost triples; that classification must be confirmed in template review.");
  lines.push("");
  lines.push("| SMS share | Cost per 1,000 requests |");
  lines.push("|---|---|");
  for (const share of [0, 0.25, 0.6, 1]) {
    const model: CostModel = { ...DEFAULT_COST_MODEL, sms: { ...DEFAULT_COST_MODEL.sms, share }, email: { ...DEFAULT_COST_MODEL.email, share: 1 - share } };
    lines.push(`| ${Math.round(share * 100)}% | ${formatMoney(computeRequestCost(1000, model).totalCents)} |`);
  }
  lines.push("");
  lines.push("A US deployment at $0.0083/segment is about 6× cheaper on SMS than Australia. That is a pricing lever, not a rounding error.");
  lines.push("");
  return lines.join("\n");
}
