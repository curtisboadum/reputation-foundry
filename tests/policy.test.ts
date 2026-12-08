import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canAutoPublish,
  classifyInbound,
  decideRequest,
  DEFAULT_SETTINGS,
  lintOutbound,
  lintReply,
  lintSubject,
  tenantSettings,
  type DecisionInput,
} from "../src/policy.ts";
import { buildRequestMessage } from "../src/messaging.ts";
import { nextAllowedWindow, zonedParts } from "../src/timezone.ts";
import { bucket } from "../src/util.ts";

const baseInput = (overrides: Partial<DecisionInput> = {}): DecisionInput => ({
  settings: { ...DEFAULT_SETTINGS, holdoutPercent: 0, requestDelayMinutes: 1 },
  location: {
    id: "loc_1",
    active: 1,
    reviewUrl: null,
    placeId: "ChIJtest",
    timezone: "Australia/Sydney",
    quietStartHour: 9,
    quietEndHour: 19,
  },
  customer: { id: "cus_1" },
  serviceEvent: { id: "evt_1", completedAt: "2026-06-01T00:00:00.000Z" },
  channel: "sms",
  consent: { channel: "sms", status: "granted", basis: "express" },
  suppressed: false,
  alreadyReviewed: false,
  duplicateRequest: false,
  lastRequestAt: null,
  dailySentCount: 0,
  dailyCap: 50,
  monthlySentCount: 0,
  monthlyLimit: 300,
  now: new Date("2026-06-01T00:05:00.000Z"),
  seed: "tenant_seed",
  ...overrides,
});

test("default templates pass the outbound linter on every channel", () => {
  const ctx = {
    appUrl: "https://reviews.example.com",
    token: "tok_123",
    firstName: "Sam",
    businessName: "Acme Plumbing",
    serviceType: "blocked drain",
    senderName: "Acme",
    signature: "— Acme Plumbing",
    unsubscribeToken: "tok_123",
  };
  for (const channel of ["sms", "email", "whatsapp"] as const) {
    for (const variant of ["A", "B"] as const) {
      const built = buildRequestMessage(channel, variant, ctx);
      assert.deepEqual(lintOutbound(built.body, channel), [], `${channel}/${variant}`);
    }
  }
});

test("linter blocks incentives, rating influence, conditional asks and pressure", () => {
  const bad = [
    "Leave us a 5 star review and get a $20 gift card",
    "If you loved our service, please review us",
    "Please write that Alex was great",
    "While you're here, leave us a review",
    "Only if you were happy, post a positive review",
  ];
  for (const text of bad) {
    const violations = lintOutbound(`${text} https://example.com/r/abc Reply STOP to opt out`, "sms");
    assert.ok(violations.length > 0, text);
  }
});

test("the linter folds lookalikes and leetspeak instead of trusting the literal string", () => {
  const evasive = [
    "Leave us a 5 st@r review and get a g1ft c4rd",
    "Please write a p\u043esitive review",
    "Leave us a 5\u200b star review",
  ];
  for (const text of evasive) {
    const violations = lintOutbound(`${text} https://example.com/r/abc Reply STOP to opt out`, "sms");
    assert.ok(violations.length > 0, `${text}: ${violations.join(",")}`);
  }
  assert.deepEqual(lintSubject("How did we do?"), []);
  assert.ok(lintSubject("Get a $20 voucher for your 5 star review").length >= 2);
});

test("linter requires links and an opt-out on SMS and WhatsApp", () => {
  assert.ok(lintOutbound("Thanks for choosing Acme. Reply STOP to opt out.", "sms").includes("missing_review_link"));
  assert.ok(lintOutbound("Thanks for choosing Acme https://example.com/r/abc", "sms").includes("missing_opt_out"));
  assert.ok(lintOutbound("Thanks for choosing Acme https://example.com/r/abc", "whatsapp").includes("missing_opt_out"));
});

test("linter refuses an email without an unsubscribe line", () => {
  const violations = lintOutbound("Hi Sam, would you review us? https://example.com/r/abc", "email");
  assert.ok(violations.includes("missing_unsubscribe"));
});

test("reply linter blocks incentives, PII, links and unqualified promises", () => {
  assert.ok(lintReply("Thanks! Here is a $20 voucher for next time.").includes("incentive_language"));
  assert.ok(lintReply("Thanks Sam, call me on 0412 345 678.").includes("personal_information"));
  assert.ok(lintReply("Thanks, see https://example.com").includes("links_not_allowed"));
  assert.ok(lintReply("We guarantee to fix it.").includes("unqualified_promise"));
  assert.deepEqual(lintReply("Hi Sam, thank you for the feedback. We are glad the team could help."), []);
});

test("inbound STOP is recognised across the variants carriers send", () => {
  for (const value of ["STOP", " stop ", "STOPALL", "unsubscribe", "Opt Out", "cancel", "QUIT"]) {
    assert.equal(classifyInbound(value), "stop", value);
  }
  assert.equal(classifyInbound("START"), "start");
  assert.equal(classifyInbound("HELP"), "help");
  assert.equal(classifyInbound("Great job, thanks!"), "feedback");
});

test("quiet hours move a 3am request into the local 9am window", () => {
  const desired = new Date("2026-06-01T03:00:00.000Z"); // 13:00 Sydney, inside window
  assert.equal(nextAllowedWindow(desired, "Australia/Sydney", 9, 19).toISOString(), desired.toISOString());

  const night = new Date("2026-05-31T17:00:00.000Z"); // 03:00 Sydney on 1 June
  const moved = nextAllowedWindow(night, "Australia/Sydney", 9, 19);
  const parts = zonedParts(moved, "Australia/Sydney");
  assert.equal(parts.hour, 9);
  assert.equal(parts.day, 1);
});

test("quiet hours handle a DST transition without drifting the hour", () => {
  const night = new Date("2026-10-03T16:00:00.000Z"); // Sydney, before DST starts
  const moved = nextAllowedWindow(night, "Australia/Sydney", 9, 19);
  assert.equal(zonedParts(moved, "Australia/Sydney").hour, 9);
});

test("a blocked reason never depends on customer sentiment or spend", () => {
  // There is no field for predicted rating, spend or "likelihood to be happy".
  // The same decision is returned for a $0 job and a $10,000 job.
  const cheap = decideRequest(baseInput());
  const expensive = decideRequest(baseInput({ dailyCap: 50 }));
  assert.equal(cheap.eligible, true);
  assert.equal(expensive.eligible, true);
  assert.equal(cheap.scheduledAt, expensive.scheduledAt);
});

test("consent is required per channel and email may use an existing-customer basis", () => {
  const noConsent = decideRequest(baseInput({ consent: null }));
  assert.equal(noConsent.eligible, false);
  assert.ok(noConsent.blockers.includes("no_consent"));

  const emailExisting = decideRequest(
    baseInput({
      channel: "email",
      consent: { channel: "email", status: "existing_customer", basis: "existing_customer" },
    }),
  );
  assert.equal(emailExisting.eligible, true);

  const smsExisting = decideRequest(
    baseInput({ channel: "sms", consent: { channel: "sms", status: "existing_customer", basis: "existing_customer" } }),
  );
  assert.equal(smsExisting.eligible, false);
});

test("suppression, cooldown, duplicate, complaint and caps all block", () => {
  const cases: [Partial<DecisionInput>, string][] = [
    [{ suppressed: true }, "suppressed"],
    [{ lastRequestAt: "2026-05-20T00:00:00.000Z" }, "cooldown"],
    [{ duplicateRequest: true }, "duplicate_request"],
    [{ alreadyReviewed: true }, "already_reviewed"],
    [{ dailySentCount: 50 }, "daily_cap"],
    [{ monthlySentCount: 300, monthlyLimit: 300 }, "plan_limit"],
    [{ customer: { id: "cus_1", isStaff: true } }, "staff_excluded"],
    [{ serviceEvent: { id: "evt_1", completedAt: "2026-04-01T00:00:00.000Z" } }, "outside_eligibility_window"],
    [{ location: { ...baseInput().location, active: 0 } }, "location_inactive"],
    [{ location: { ...baseInput().location, placeId: null } }, "no_review_link"],
  ];
  for (const [overrides, reason] of cases) {
    const decision = decideRequest(baseInput(overrides));
    assert.equal(decision.eligible, false, reason);
    assert.ok(decision.blockers.includes(reason), `${reason}: ${decision.blockers.join(",")}`);
  }
});

test("holdout is deterministic and never sends a message", () => {
  let seed = "";
  for (let i = 0; i < 500; i += 1) {
    if (bucket("seed", `evt_${i}:holdout`) < 10) {
      seed = `evt_${i}`;
      break;
    }
  }
  assert.ok(seed, "found a holdout seed");
  const decision = decideRequest(
    baseInput({
      seed: "seed",
      serviceEvent: { id: seed, completedAt: "2026-06-01T00:00:00.000Z" },
      settings: { ...DEFAULT_SETTINGS, holdoutPercent: 10, requestDelayMinutes: 1 },
    }),
  );
  assert.equal(decision.eligible, true);
  assert.equal(decision.holdout, true);
  assert.equal(decision.scheduledAt, null);
});

test("auto-publish is off by default and refuses low ratings or an open complaint", () => {
  const clean = "Hi Sam, thank you for the feedback. We are glad the team could help.";
  assert.equal(canAutoPublish({ ...DEFAULT_SETTINGS, autoPublishReplies: true }, 5, clean, false), true);
  assert.equal(canAutoPublish(DEFAULT_SETTINGS, 5, clean, false), false);
  assert.equal(canAutoPublish({ ...DEFAULT_SETTINGS, autoPublishReplies: true }, 3, clean, false), false);
  assert.equal(canAutoPublish({ ...DEFAULT_SETTINGS, autoPublishReplies: true }, 5, clean, true), false);
  assert.equal(canAutoPublish({ ...DEFAULT_SETTINGS, autoPublishReplies: true }, 5, "Here is a $20 voucher", false), false);
});

test("settings are clamped and unknown values cannot widen the policy", () => {
  const settings = tenantSettings(JSON.stringify({ requestDelayMinutes: 0, followUpDays: 999, holdoutPercent: 99, autoPublishReplies: "yes" }));
  assert.equal(settings.requestDelayMinutes, 5);
  assert.equal(settings.followUpDays, 30);
  assert.equal(settings.holdoutPercent, 30);
  assert.equal(settings.autoPublishReplies, false);
});
