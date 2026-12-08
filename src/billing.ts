import { createHmac } from "node:crypto";
import type { Db } from "./db.ts";
import { audit } from "./db.ts";
import type { Config } from "./config.ts";
import { monthlyRequestLimit, planFor, PLANS } from "./plans.ts";
import { nowIso, token } from "./util.ts";
import type { TenantRow } from "./types.ts";

export function verifyStripeSignature(payload: string, header: string | null, secret: string, toleranceSeconds = 300): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").reduce<Record<string, string[]>>((acc, piece) => {
    const [key, value] = piece.split("=");
    if (!key || !value) return acc;
    (acc[key] ??= []).push(value);
    return acc;
  }, {});
  const timestamp = parts.t?.[0];
  const signatures = parts.v1 ?? [];
  if (!timestamp || signatures.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  return signatures.some((signature) => {
    if (signature.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
    return diff === 0;
  });
}

export type StripeEvent = {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
};

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function unix(value: unknown): string | null {
  return typeof value === "number" ? new Date(value * 1000).toISOString() : null;
}

function tenantForObject(db: Db, object: Record<string, unknown>): TenantRow | null {
  const tenantId = str(object.client_reference_id) ?? str(object.metadata && (object.metadata as Record<string, unknown>).tenant_id);
  if (tenantId) {
    const byId = db.prepare("SELECT * FROM tenants WHERE id = ?").get(tenantId) as TenantRow | undefined;
    if (byId) return byId;
  }
  const customer = str(object.customer);
  if (!customer) return null;
  return (db.prepare("SELECT * FROM tenants WHERE stripe_customer_id = ?").get(customer) as TenantRow | undefined) ?? null;
}

function acceptedPlan(raw: string | null, fallback: string): string {
  return raw && PLANS[raw] ? raw : fallback;
}

export function handleStripeEvent(db: Db, event: StripeEvent): { handled: boolean; duplicate: boolean } {
  const duplicate = db
    .prepare("SELECT 1 AS hit FROM webhook_events WHERE provider = 'stripe' AND event_id = ?")
    .get(event.id);
  if (duplicate) return { handled: true, duplicate: true };

  db.prepare("INSERT INTO webhook_events (id, provider, event_id, received_at, payload_hash) VALUES (?, 'stripe', ?, ?, ?)").run(
    `wh_${token(9)}`,
    event.id,
    nowIso(),
    event.id,
  );

  const object = event.data.object;
  const tenant = tenantForObject(db, object);

  if (event.type === "checkout.session.completed" && tenant) {
    const plan = acceptedPlan(str((object.metadata as Record<string, unknown> | undefined)?.plan), tenant.plan);
    db.prepare(
      "UPDATE tenants SET plan = ?, status = 'active', stripe_customer_id = ?, stripe_subscription_id = ?, current_period_start = ?, grace_until = NULL WHERE id = ?",
    ).run(plan, str(object.customer), str(object.subscription), nowIso(), tenant.id);
    audit(db, tenant.id, "stripe", "billing.checkout_completed", "tenant", tenant.id, { plan });
    return { handled: true, duplicate: false };
  }

  if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
    const subscriptionTenant = tenant;
    if (!subscriptionTenant) return { handled: false, duplicate: false };
    const status = event.type.endsWith("deleted") ? "cancelled" : str(object.status) ?? "active";
    const plan = acceptedPlan(str((object.metadata as Record<string, unknown> | undefined)?.plan), subscriptionTenant.plan);
    db.prepare(
      "UPDATE tenants SET status = ?, plan = ?, stripe_subscription_id = ?, current_period_start = COALESCE(?, current_period_start) WHERE id = ?",
    ).run(status, plan, str(object.id), unix(object.current_period_start), subscriptionTenant.id);
    audit(db, subscriptionTenant.id, "stripe", `billing.subscription_${status}`, "tenant", subscriptionTenant.id, {});
    return { handled: true, duplicate: false };
  }

  if (event.type === "invoice.payment_failed" && tenant) {
    const grace = new Date(Date.now() + 7 * 86_400_000).toISOString();
    db.prepare("UPDATE tenants SET status = 'past_due', grace_until = ? WHERE id = ?").run(grace, tenant.id);
    audit(db, tenant.id, "stripe", "billing.payment_failed", "tenant", tenant.id, { graceUntil: grace });
    return { handled: true, duplicate: false };
  }

  if (event.type === "invoice.paid" && tenant) {
    db.prepare("UPDATE tenants SET status = 'active', grace_until = NULL, current_period_start = ? WHERE id = ?").run(
      nowIso(),
      tenant.id,
    );
    audit(db, tenant.id, "stripe", "billing.payment_succeeded", "tenant", tenant.id, {});
    return { handled: true, duplicate: false };
  }

  return { handled: false, duplicate: false };
}

export function tenantCanSend(tenant: TenantRow, now = new Date()): { ok: boolean; reason: string } {
  if (tenant.status === "active" || tenant.status === "trialing" || tenant.status === "trial") return { ok: true, reason: "active" };
  if (tenant.status === "past_due") {
    if (tenant.grace_until && Date.parse(tenant.grace_until) > now.getTime()) return { ok: true, reason: "grace" };
    return { ok: false, reason: "payment_overdue" };
  }
  return { ok: false, reason: tenant.status };
}

export function usageThisPeriod(db: Db, tenantId: string, periodStart: string | null): number {
  const start = periodStart ?? new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  const row = db
    .prepare("SELECT COALESCE(SUM(qty), 0) AS n FROM usage_events WHERE tenant_id = ? AND kind = 'request_sent' AND at >= ?")
    .get(tenantId, start) as { n: number };
  return row.n;
}

export function entitlementSummary(db: Db, tenant: TenantRow): {
  plan: string;
  requestsUsed: number;
  requestsLimit: number;
  locationsUsed: number;
  locationsLimit: number;
} {
  const plan = planFor(tenant.plan);
  const locations = db.prepare("SELECT COUNT(*) AS n FROM locations WHERE tenant_id = ? AND active = 1").get(tenant.id) as { n: number };
  return {
    plan: plan.id,
    requestsUsed: usageThisPeriod(db, tenant.id, tenant.current_period_start),
    requestsLimit: monthlyRequestLimit(tenant.plan),
    locationsUsed: locations.n,
    locationsLimit: plan.locations,
  };
}

export async function createCheckoutSession(config: Config, tenant: TenantRow, planId: string): Promise<string> {
  if (config.stripe.mode !== "live") {
    throw new Error("stripe_simulator_mode: use /api/v1/billing/simulate in development");
  }
  if (!PLANS[planId]) throw new Error("unknown_plan");
  const price = config.stripe.prices[planId];
  if (!price) throw new Error("stripe_price_not_configured");
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    customer: tenant.stripe_customer_id ?? "",
    client_reference_id: tenant.id,
    "metadata[tenant_id]": tenant.id,
    "metadata[plan]": planId,
    success_url: `${config.appUrl}/billing/success`,
    cancel_url: `${config.appUrl}/billing/cancelled`,
  });
  if (!tenant.stripe_customer_id) body.delete("customer");
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.stripe.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await response.json().catch(() => ({}))) as { url?: string; error?: { message?: string } };
  if (!response.ok || !payload.url) throw new Error(`stripe_checkout_failed: ${payload.error?.message ?? response.status}`);
  return payload.url;
}
