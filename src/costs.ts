/**
 * All money is in cents. Provider rates were read on 2026-12-08 from the
 * sources below. Anything assumed is not from a published rate card.
 */
export type CostModel = {
  asOf: string;
  sources: Record<string, string>;
  sms: { perSegmentCents: number; carrierCents: number; segmentsPerRequest: number; share: number; assumed?: boolean };
  email: { perEmailCents: number; share: number };
  whatsapp: { perMessageCents: number; share: number; assumed?: boolean };
  ai: { perReviewCents: number; reviewsPerHundredRequests: number };
  infrastructure: { monthlyCents: number };
  support: { minutesPerDeploymentMonth: number; hourlyCents: number };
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
  infrastructure: { monthlyCents: 700 },
  support: { minutesPerDeploymentMonth: 15, hourlyCents: 3000 },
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
  lines.push(`Provider rates as of ${DEFAULT_COST_MODEL.asOf}. All figures USD, excluding sales tax.`);
  lines.push("");
  lines.push("| Volume | Messaging | AI | Variable total | Per request | Per 1,000 | Cost per review (12% conv.) |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const volume of [100, 300, 500, 1000, 5000, 10000]) {
    const c = computeRequestCost(volume);
    lines.push(
      `| ${volume.toLocaleString()} | ${formatMoney(c.messagingCents)} | ${formatMoney(c.aiCents)} | ${formatMoney(c.totalCents)} | ${formatMoney(c.perRequestCents)} | ${formatMoney(c.perThousandCents)} | ${c.costPerReviewCents === null ? "—" : formatMoney(c.costPerReviewCents)} |`,
    );
  }
  lines.push("");
  lines.push("## Sensitivity: SMS share");
  lines.push("");
  lines.push("| SMS share | Cost per 1,000 requests |");
  lines.push("|---|---|");
  for (const share of [0, 0.25, 0.6, 1]) {
    const remaining = 1 - share;
    const model: CostModel = {
      ...DEFAULT_COST_MODEL,
      sms: { ...DEFAULT_COST_MODEL.sms, share },
      email: { ...DEFAULT_COST_MODEL.email, share: remaining * 0.75 },
      whatsapp: { ...DEFAULT_COST_MODEL.whatsapp, share: remaining * 0.25 },
    };
    lines.push(`| ${Math.round(share * 100)}% | ${formatMoney(computeRequestCost(1000, model).totalCents)} |`);
  }
  lines.push("");
  lines.push(
    `Variable cost only. Infrastructure is $${(DEFAULT_COST_MODEL.infrastructure.monthlyCents / 100).toFixed(0)}/month and support is $${((DEFAULT_COST_MODEL.support.minutesPerDeploymentMonth / 60) * (DEFAULT_COST_MODEL.support.hourlyCents / 100)).toFixed(2)} at ${DEFAULT_COST_MODEL.support.minutesPerDeploymentMonth} minutes; at 100 requests/month the fixed costs dominate.`,
  );
  lines.push("");
  return lines.join("\n");
}
