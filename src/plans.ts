export type Plan = {
  id: string;
  name: string;
  locations: number;
  requestsPerMonth: number;
};

export const PLANS: Record<string, Plan> = {
  trial: {
    id: "trial",
    name: "Trial",
    locations: 1,
    requestsPerMonth: 50,
  },
  paid: {
    id: "paid",
    name: "Paid",
    locations: 10,
    requestsPerMonth: 3000,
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
