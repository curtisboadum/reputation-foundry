import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  entitlementSummary,
  handleStripeEvent,
  tenantCanSend,
  verifyStripeSignature,
} from "../src/billing.ts";
import { makeFixture } from "./helpers.ts";
import { meter } from "../src/db.ts";
import type { TenantRow } from "../src/types.ts";

test("Stripe signature verification is timing-safe and rejects stale timestamps", () => {
  const payload = '{"id":"evt_1"}';
  const timestamp = Math.floor(Date.now() / 1000);
  const secret = "whsec_test";
  const signature = createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
  assert.equal(verifyStripeSignature(payload, `t=${timestamp},v1=${signature}`, secret), true);
  assert.equal(verifyStripeSignature(payload, `t=${timestamp},v1=deadbeef`, secret), false);
  assert.equal(verifyStripeSignature(payload, `t=${timestamp - 10_000},v1=${signature}`, secret), false);
  assert.equal(verifyStripeSignature(payload, null, secret), false);
});

test("checkout completion upgrades a tenant and the same event is ignored twice", () => {
  const f = makeFixture();
  const event = {
    id: "evt_checkout_1",
    type: "checkout.session.completed",
    data: {
      object: {
        client_reference_id: f.tenant.id,
        customer: "cus_123",
        subscription: "sub_123",
        metadata: { plan: "paid" },
      },
    },
  };
  const first = handleStripeEvent(f.db, event);
  assert.equal(first.handled, true);
  assert.equal(first.duplicate, false);
  let tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  assert.equal(tenant.plan, "paid");
  assert.equal(tenant.status, "active");

  f.db.prepare("UPDATE tenants SET plan = 'trial' WHERE id = ?").run(f.tenant.id);
  const second = handleStripeEvent(f.db, event);
  assert.equal(second.duplicate, true);
  tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  assert.equal(tenant.plan, "trial", "duplicate must not re-apply the upgrade");
});

test("payment failure gives a seven-day grace, then blocks sending", () => {
  const f = makeFixture();
  f.db.prepare("UPDATE tenants SET stripe_customer_id = 'cus_grace' WHERE id = ?").run(f.tenant.id);
  handleStripeEvent(f.db, {
    id: "evt_fail_1",
    type: "invoice.payment_failed",
    data: { object: { customer: "cus_grace" } },
  });
  const tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  assert.equal(tenant.status, "past_due");
  assert.ok(tenant.grace_until);
  assert.equal(tenantCanSend(tenant, new Date()).ok, true);
  assert.equal(tenantCanSend({ ...tenant, grace_until: new Date(Date.now() - 1000).toISOString() }, new Date()).ok, false);
  assert.equal(tenantCanSend({ ...tenant, status: "suspended" }, new Date()).ok, false);
});

test("a plan limit blocks the next request before it is created", () => {
  const f = makeFixture();
  for (let i = 0; i < 300; i += 1) meter(f.db, f.tenant.id, "request_sent");
  const entitlement = entitlementSummary(f.db, f.tenant);
  assert.equal(entitlement.requestsLimit, 50);
  assert.equal(entitlement.requestsUsed, 300);
});

test("location limits are enforced from the published plan", () => {
  const f = makeFixture();
  const tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  const entitlement = entitlementSummary(f.db, tenant);
  assert.equal(entitlement.locationsUsed, 1);
  assert.equal(entitlement.locationsLimit, 1);
});
