import { test } from "node:test";
import assert from "node:assert/strict";
import { testConfig } from "../src/config.ts";
import { providerReadiness, readinessSummary } from "../src/readiness.ts";

test("simulator configuration is ready and claims no live provider", () => {
  const summary = readinessSummary(testConfig());
  assert.equal(summary.ready, true);
  assert.equal(summary.liveProviders, 0);
  assert.ok(providerReadiness(testConfig()).every((provider) => provider.ready));
});

test("live mode is not ready while credentials are missing", () => {
  const base = testConfig();
  const summary = readinessSummary(
    testConfig({
      google: { ...base.google, mode: "live" },
      sms: { ...base.sms, mode: "twilio" },
    }),
  );
  assert.equal(summary.ready, false);
  assert.equal(summary.liveProviders, 2);
  const blockers = summary.blockers.join(" ");
  assert.match(blockers, /google: missing GOOGLE_CLIENT_ID/);
  assert.match(blockers, /sms: missing TWILIO_ACCOUNT_SID/);
});

test("a fully configured live provider has no blockers", () => {
  const base = testConfig();
  const summary = readinessSummary(
    testConfig({
      google: {
        ...base.google,
        mode: "live",
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "https://reviews.example.com/oauth/google/callback",
      },
      stripe: {
        mode: "live",
        secretKey: "sk_live_x",
        webhookSecret: "whsec_x",
        prices: { paid: "price_x" },
      },
    }),
  );
  assert.equal(summary.ready, true);
  const google = summary.providers.find((provider) => provider.provider === "google");
  assert.equal(google?.ready, true);
  assert.ok(google?.notes.some((note) => note.includes("approval")));
});

test("a production-style https requirement is enforced for the OAuth callback", () => {
  const base = testConfig();
  const summary = readinessSummary(
    testConfig({
      google: {
        ...base.google,
        mode: "live",
        clientId: "client-id",
        clientSecret: "client-secret",
        redirectUri: "http://localhost/oauth/google/callback",
      },
    }),
  );
  assert.equal(summary.ready, false);
  assert.match(summary.blockers.join(" "), /GOOGLE_REDIRECT_URI \(https\)/);
});
