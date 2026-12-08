export type Plan = {
  id: string;
  name: string;
  priceCents: number;
  locations: number;
  requestsPerMonth: number;
  features: string[];
};

export const PLANS: Record<string, Plan> = {
  trial: {
    id: "trial",
    name: "Trial",
    priceCents: 0,
    locations: 1,
    requestsPerMonth: 50,
    features: ["14-day trial", "1 location", "50 requests"],
  },
  starter: {
    id: "starter",
    name: "Starter",
    priceCents: 7900,
    locations: 1,
    requestsPerMonth: 300,
    features: ["1 location", "300 requests/mo", "Email + SMS", "Review sync + AI drafts", "Holdout measurement"],
  },
  growth: {
    id: "growth",
    name: "Growth",
    priceCents: 14900,
    locations: 3,
    requestsPerMonth: 1000,
    features: ["3 locations", "1,000 requests/mo", "All channels incl. WhatsApp", "Complaint SLAs", "Priority support"],
  },
  scale: {
    id: "scale",
    name: "Scale",
    priceCents: 29900,
    locations: 10,
    requestsPerMonth: 3000,
    features: ["10 locations", "3,000 requests/mo", "Multi-location reporting", "API + webhooks", "Onboarding call"],
  },
};

export function planFor(planId: string | null | undefined): Plan {
  return PLANS[planId ?? "trial"] ?? PLANS.trial;
}

export function monthlyRequestLimit(planId: string): number {
  return planFor(planId).requestsPerMonth;
}

export function locationLimit(planId: string): number {
  return planFor(planId).locations;
}

export function canAddLocation(planId: string, currentLocations: number): boolean {
  return currentLocations < locationLimit(planId);
}

export function monthlyPriceCents(planId: string): number {
  return planFor(planId).priceCents;
}
