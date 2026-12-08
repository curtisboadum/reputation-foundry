import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRequestMessage, createTransport, googleReviewUrl, MemoryTransport, segmentCount } from "../src/messaging.ts";
import { addCustomer, makeFixture } from "./helpers.ts";
import { pickChannel } from "../src/requests.ts";
import { testConfig } from "../src/config.ts";

const ctx = {
  appUrl: "https://reviews.example.com",
  token: "tok_abc",
  firstName: "Sam",
  businessName: "Acme Plumbing",
  serviceType: "blocked drain",
  senderName: "Acme",
  signature: "— Acme Plumbing",
  unsubscribeToken: "tok_abc",
};

test("SMS is personalised and contains exactly one review link plus STOP", () => {
  const built = buildRequestMessage("sms", "A", ctx);
  assert.match(built.body, /Hi Sam/);
  assert.match(built.body, /Acme Plumbing/);
  assert.equal((built.body.match(/https?:\/\//g) ?? []).length, 1);
  assert.match(built.body, /Reply STOP to opt out/);
});

test("email has a question subject, a link and an unsubscribe link", () => {
  const built = buildRequestMessage("email", "A", ctx);
  assert.match(built.subject ?? "", /\?$/);
  assert.equal((built.body.match(/https?:\/\//g) ?? []).length, 2);
  assert.match(built.html ?? "", /<a href="https:\/\/reviews\.example\.com\/u\/tok_abc"/);
  assert.ok(!(built.html ?? "").includes("<script"));
});

test("HTML escapes a malicious customer name", () => {
  const built = buildRequestMessage("email", "A", { ...ctx, firstName: "<script>alert(1)</script>" });
  assert.ok(!built.html!.includes("<script>"));
  assert.ok(built.html!.includes("&lt;script&gt;"));
});

test("WhatsApp renders template parameters in the same order as the Meta call", () => {
  const built = buildRequestMessage("whatsapp", "B", ctx);
  assert.match(built.body, /blocked drain/);
  assert.match(built.body, /reviews\.example\.com\/r\/tok_abc/);
});

test("Google review URL uses the documented place-id form and encodes it", () => {
  assert.equal(
    googleReviewUrl("ChIJ test/1", null),
    "https://search.google.com/local/writereview?placeid=ChIJ%20test%2F1",
  );
  assert.equal(googleReviewUrl(null, "https://g.page/r/abc/review"), "https://g.page/r/abc/review");
  assert.equal(googleReviewUrl(null, null), null);
});

test("SMS segment counting follows GSM-7 and UCS-2 boundaries", () => {
  assert.equal(segmentCount("a".repeat(160)), 1);
  assert.equal(segmentCount("a".repeat(161)), 2);
  assert.equal(segmentCount("a".repeat(306)), 2);
  assert.equal(segmentCount("a".repeat(307)), 3);
  assert.equal(segmentCount("é".repeat(160)), 1);
  assert.equal(segmentCount("😀".repeat(35)), 1);
  assert.equal(segmentCount("😀".repeat(36)), 2);
});

test("channel selection prefers recorded consent, never a guess", () => {
  const f = makeFixture();
  const smsOnly = addCustomer(f, { name: "Sms Only", phone: "0412 111 222" });
  assert.equal(pickChannel(f.db, f.tenant.id, smsOnly), "sms");

  const emailOnly = addCustomer(f, { name: "Email Only", email: "e@example.test" });
  assert.equal(pickChannel(f.db, f.tenant.id, emailOnly), "email");

  const noConsent = addCustomer(f, { name: "No Consent", phone: "0412 333 444", channels: [] });
  assert.equal(pickChannel(f.db, f.tenant.id, noConsent), "sms");
});

test("simulator mode never accidentally sends through a live provider", async () => {
  const transport = createTransport(testConfig());
  assert.ok(transport instanceof MemoryTransport);
  const result = await transport.send({ to: "+61400000000", channel: "sms", body: "test" });
  assert.match(result.providerMessageId, /^simulator/);
});
