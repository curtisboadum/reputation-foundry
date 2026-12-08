import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { buildServer } from "../src/server.ts";
import { addCustomer, insertReview, makeFixture, secondTenant, userFor } from "./helpers.ts";
import { createUser } from "../src/onboarding.ts";
import { getConsent } from "../src/requests.ts";
import { saveGoogleCredential } from "../src/google.ts";
import type { ReviewRow } from "../src/types.ts";
import { nowIso } from "../src/util.ts";

async function listen(fixture: ReturnType<typeof makeFixture>): Promise<{ base: string; close: () => Promise<void> }> {
  const { server } = buildServer(fixture.deps, { startWorker: false });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("API requires a key and rejects an unknown one", async () => {
  const f = makeFixture();
  const app = await listen(f);
  try {
    const missing = await fetch(`${app.base}/api/v1/reviews`);
    assert.equal(missing.status, 401);
    const invalid = await fetch(`${app.base}/api/v1/reviews`, { headers: { Authorization: "Bearer rf_deadbeef_nope" } });
    assert.equal(invalid.status, 401);
    const valid = await fetch(`${app.base}/api/v1/reviews`, { headers: { Authorization: `Bearer ${f.apiKey.key}` } });
    assert.equal(valid.status, 200);
  } finally {
    await app.close();
  }
});

test("one tenant cannot read or reply to another tenant's reviews", async () => {
  const f = makeFixture();
  const other = secondTenant(f.db, f.config);
  const reviewId = insertReview(f, { name: "Acme Customer", rating: 5, comment: "Acme only" });
  const app = await listen(f);
  try {
    const list = await fetch(`${app.base}/api/v1/reviews`, { headers: { Authorization: `Bearer ${other.apiKey}` } });
    const payload = (await list.json()) as { data: unknown[] };
    assert.equal(payload.data.length, 0);

    const reply = await fetch(`${app.base}/api/v1/reviews/${reviewId}/reply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${other.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hijacked reply", action: "approve" }),
    });
    assert.equal(reply.status, 404);
    const row = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(reviewId) as ReviewRow;
    assert.equal(row.reply_text, null);
  } finally {
    await app.close();
  }
});

test("session forms require a CSRF token and HTML escapes review text", async () => {
  const f = makeFixture();
  userFor(f);
  insertReview(f, { name: "XSS", rating: 5, comment: "<script>alert(1)</script>" });
  const app = await listen(f);
  try {
    const login = await fetch(`${app.base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "owner@acme.test", password: "test-password-123" }),
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const setCookie = login.headers.get("set-cookie") ?? "";
    const cookie = setCookie.split(";")[0]!;
    assert.match(cookie, /^rf_session=/);

    const withoutCsrf = await fetch(`${app.base}/admin/settings`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ followUpDays: "6" }),
      redirect: "manual",
    });
    assert.equal(withoutCsrf.status, 403);

    const session = f.db.prepare("SELECT csrf_token FROM sessions ORDER BY created_at DESC LIMIT 1").get() as { csrf_token: string };
    const withCsrf = await fetch(`${app.base}/admin/settings`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", "X-CSRF-Token": session.csrf_token },
      body: new URLSearchParams({ followUpDays: "6" }),
      redirect: "manual",
    });
    assert.equal(withCsrf.status, 303);

    const badOrigin = await fetch(`${app.base}/admin/settings`, {
      method: "POST",
      headers: {
        Cookie: cookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "X-CSRF-Token": session.csrf_token,
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({ followUpDays: "7" }),
      redirect: "manual",
    });
    assert.equal(badOrigin.status, 403);

    const reviews = await fetch(`${app.base}/reviews`, { headers: { Cookie: cookie } });
    const body = await reviews.text();
    assert.ok(body.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(!body.includes("<script>alert(1)</script>"));
  } finally {
    await app.close();
  }
});

test("Twilio webhooks reject a bad signature and honour UNSUBSCRIBE", async () => {
  const f = makeFixture();
  f.config.sms.authToken = "test-twilio-token";
  const customer = addCustomer(f, { name: "Inbound Customer", phone: "+61412345678" });
  const app = await listen(f);
  const url = `${f.config.appUrl}/webhooks/twilio/inbound`;
  const params = { From: "+61412345678", Body: "UNSUBSCRIBE" };
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + params[key as keyof typeof params], url);
  const signature = createHmac("sha1", "test-twilio-token").update(data).digest("base64");
  try {
    const bad = await fetch(`${app.base}/webhooks/twilio/inbound`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": "nope" },
      body: new URLSearchParams(params),
    });
    assert.equal(bad.status, 401);

    const good = await fetch(`${app.base}/webhooks/twilio/inbound`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": signature },
      body: new URLSearchParams(params),
    });
    assert.equal(good.status, 200);
    assert.equal(getConsent(f.db, f.tenant.id, customer.id, "sms")?.status, "withdrawn");
  } finally {
    await app.close();
  }
});

test("Stripe webhooks are rejected without a valid signature in live mode", async () => {
  const f = makeFixture({
    stripe: { mode: "live", secretKey: "sk_test", webhookSecret: "whsec_test", prices: {} },
  });
  const app = await listen(f);
  try {
    const unsigned = await fetch(`${app.base}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "evt_1", type: "invoice.paid", data: { object: {} } }),
    });
    assert.equal(unsigned.status, 401);

    const payload = JSON.stringify({ id: "evt_2", type: "invoice.paid", data: { object: {} } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", "whsec_test").update(`${timestamp}.${payload}`).digest("hex");
    const signed = await fetch(`${app.base}/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": `t=${timestamp},v1=${signature}` },
      body: payload,
    });
    assert.equal(signed.status, 200);
  } finally {
    await app.close();
  }
});

test("a flood of requests is rate limited", async () => {
  const f = makeFixture({ rateLimit: { windowSeconds: 60, max: 3 } });
  const app = await listen(f);
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const response = await fetch(`${app.base}/healthz`);
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  } finally {
    await app.close();
  }
});

test("rate limits are shared across instances and survive a restart", async () => {
  const f = makeFixture({ rateLimit: { windowSeconds: 60, max: 2 } });
  const first = await listen(f);
  const second = await listen(f);
  try {
    assert.equal((await fetch(`${first.base}/healthz`)).status, 200);
    assert.equal((await fetch(`${second.base}/healthz`)).status, 200);
    assert.equal((await fetch(`${first.base}/healthz`)).status, 429);
  } finally {
    await first.close();
    await second.close();
  }

  const restarted = await listen(f);
  try {
    assert.equal((await fetch(`${restarted.base}/healthz`)).status, 429);
  } finally {
    await restarted.close();
  }
});

test("a deleted session cannot be replayed", async () => {
  const f = makeFixture();
  const user = createUser(f.db, f.tenant.id, "second@acme.test", "test-password-123");
  void user;
  const app = await listen(f);
  try {
    const login = await fetch(`${app.base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "second@acme.test", password: "test-password-123" }),
      redirect: "manual",
    });
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    f.db.prepare("DELETE FROM sessions").run();
    const after = await fetch(`${app.base}/`, { headers: { Cookie: cookie }, redirect: "manual" });
    assert.equal(after.status, 302);
    assert.equal(after.headers.get("location"), "/login");
  } finally {
    await app.close();
  }
});

test("a viewer cannot start a Google OAuth connection", async () => {
  const f = makeFixture();
  createUser(f.db, f.tenant.id, "viewer@acme.test", "test-password-123", "viewer");
  const app = await listen(f);
  try {
    const login = await fetch(`${app.base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "viewer@acme.test", password: "test-password-123" }),
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const response = await fetch(`${app.base}/oauth/google/start?locationId=${f.location.id}`, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    assert.equal(response.status, 403);
  } finally {
    await app.close();
  }
});

test("Google refresh and access tokens are encrypted at rest", () => {
  const f = makeFixture();
  saveGoogleCredential(f.db, f.config, {
    tenantId: f.tenant.id,
    locationId: f.location.id,
    refreshToken: "refresh-token-secret",
    accessToken: "access-token-secret",
    expiresInSeconds: 3600,
  });
  const row = f.db
    .prepare("SELECT refresh_token_enc, access_token FROM google_credentials WHERE location_id = ?")
    .get(f.location.id) as { refresh_token_enc: string; access_token: string };
  assert.match(row.refresh_token_enc, /^v1\./);
  assert.match(row.access_token, /^v1\./);
  assert.doesNotMatch(JSON.stringify(row), /refresh-token-secret|access-token-secret/);

  // A re-consent can omit the refresh token. It must not erase the working one.
  const refreshBefore = row.refresh_token_enc;
  saveGoogleCredential(f.db, f.config, {
    tenantId: f.tenant.id,
    locationId: f.location.id,
    refreshToken: "",
    accessToken: "second-access-token",
    expiresInSeconds: 3600,
  });
  const after = f.db
    .prepare("SELECT refresh_token_enc, access_token FROM google_credentials WHERE location_id = ?")
    .get(f.location.id) as { refresh_token_enc: string; access_token: string };
  assert.equal(after.refresh_token_enc, refreshBefore);
  assert.match(after.access_token, /^v1\./);
  assert.notEqual(after.access_token, "second-access-token");
});

test("review content is not exposed after the retention purge", async () => {
  const f = makeFixture();
  const id = insertReview(f, { name: "Old Review", rating: 4, comment: "Old text" });
  f.db.prepare("UPDATE reviews SET first_seen_at = ?, content_purged_at = ?, comment = NULL, reviewer_name = NULL WHERE id = ?").run(
    new Date(Date.now() - 40 * 86_400_000).toISOString(),
    nowIso(),
    id,
  );
  const app = await listen(f);
  try {
    const response = await fetch(`${app.base}/api/v1/reviews`, { headers: { Authorization: `Bearer ${f.apiKey.key}` } });
    const text = await response.text();
    assert.ok(!text.includes("Old text"));
    assert.ok(!text.includes("Old Review"));
  } finally {
    await app.close();
  }
});
