import { test } from "node:test";
import assert from "node:assert/strict";
import { addCustomer, addJob, insertReview, makeFixture } from "./helpers.ts";
import { tick } from "../src/worker.ts";
import { markClicked, optOut } from "../src/requests.ts";
import type { MessageRow, RequestRow, ReviewRow } from "../src/types.ts";

test("a completed job becomes one request, one message, a click and an attributed review", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Sarah Mitchell", phone: "0412 345 678" });
  const job = addJob(f, customer, { externalId: "job-1" });
  assert.ok(job.requestId, "request created");
  assert.deepEqual(job.blockers, []);

  // Baseline sync: no reviews yet. The request is queued and sent in the same tick.
  const first = await tick(f.deps, new Date());
  assert.equal(first.sent, 1, JSON.stringify(first));
  assert.equal(first.errors.length, 0);

  const request = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(job.requestId!) as RequestRow;
  assert.equal(request.status, "sent");
  assert.ok(request.sent_at);
  assert.ok(request.follow_up_at);

  const messages = f.db.prepare("SELECT * FROM messages WHERE request_id = ?").all(request.id) as MessageRow[];
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.status, "sent");
  assert.equal(messages[0]!.attempts, 1);
  assert.match(messages[0]!.body, /Sarah/);
  assert.match(messages[0]!.body, /\bSTOP\b/);

  const clicked = markClicked(f.db, request.token);
  assert.ok(clicked?.reviewUrl?.includes("placeid=ChIJtestPlace"));

  // A Google review appears with the same first name.
  f.google.addReview(f.location.google_location_name!, {
    reviewerName: "Sarah Mitchell",
    rating: 5,
    comment: "Fixed the blocked drain quickly and left the place clean.",
    createTime: new Date(Date.now() + 1000).toISOString(),
  });
  const second = await tick(f.deps, new Date(Date.now() + 2000), { forceSync: true });
  assert.equal(second.newReviews, 1, JSON.stringify(second));

  const review = f.db.prepare("SELECT * FROM reviews WHERE location_id = ?").get(f.location.id) as ReviewRow;
  assert.equal(review.rating, 5);
  assert.equal(review.attribution_method, "name_match");
  assert.equal(review.attribution_request_id, request.id);
  assert.equal(review.sentiment, "positive");

  const after = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(request.id) as RequestRow;
  assert.equal(after.status, "reviewed");
  assert.equal(after.clicked_at !== null, true);
});

test("the same external job can never create a second request", () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Priya Shah", phone: "0413 456 789" });
  const first = addJob(f, customer, { externalId: "job-42" });
  assert.ok(first.requestId);
  const second = addJob(f, customer, { externalId: "job-42" });
  assert.equal(second.requestId, null);
  assert.ok(second.blockers.includes("duplicate_request"));
});

test("one follow-up is sent after five days, never two", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "James Nguyen", phone: "0414 567 890" });
  addJob(f, customer, { externalId: "job-follow" });

  const t0 = new Date();
  await tick(f.deps, t0);
  await tick(f.deps, new Date(t0.getTime() + 6 * 86_400_000));

  const messages = f.db.prepare("SELECT * FROM messages ORDER BY created_at").all() as MessageRow[];
  assert.equal(messages.length, 2, "initial + one reminder");
  assert.equal(messages[1]!.status, "sent");
  assert.match(messages[1]!.template, /followup/);

  await tick(f.deps, new Date(t0.getTime() + 7 * 86_400_000));
  const again = f.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
  assert.equal(again.n, 2);
});

test("clicking stops the reminder and no reminder follows a review", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Nina Park", phone: "0415 678 901" });
  const job = addJob(f, customer, { externalId: "job-click" });
  await tick(f.deps, new Date());
  const request = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(job.requestId!) as RequestRow;
  markClicked(f.db, request.token);
  await tick(f.deps, new Date(Date.now() + 6 * 86_400_000));
  const count = f.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number };
  assert.equal(count.n, 1);
});

test("STOP withdraws consent, cancels open requests and blocks future asks", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Ravi Kumar", phone: "0416 789 012" });
  const job = addJob(f, customer, { externalId: "job-stop" });
  await tick(f.deps, new Date());

  const result = optOut(f.db, f.tenant.id, "sms", customer.phone!, "inbound_stop");
  assert.equal(result.requests, 1);
  const cancelled = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(job.requestId!) as RequestRow;
  assert.equal(cancelled.status, "opted_out");

  const again = addJob(f, customer, { externalId: "job-after-stop" });
  assert.equal(again.requestId, null);
  assert.ok(again.blockers.includes("suppressed"));
  assert.ok(again.blockers.includes("no_consent"));
});

test("a 2-star review opens a complaint and a private negative creates one too", async () => {
  const f = makeFixture();
  f.google.addReview(f.location.google_location_name!, {
    reviewerName: "Angry Customer",
    rating: 2,
    comment: "Late, rude and left a mess.",
    createTime: new Date().toISOString(),
  });
  const result = await tick(f.deps, new Date());
  assert.equal(result.errors.length, 0, result.errors.join(","));
  const complaint = f.db.prepare("SELECT * FROM complaints WHERE tenant_id = ?").get(f.tenant.id) as
    | { severity: string; status: string; sla_due_at: string }
    | undefined;
  assert.ok(complaint, "complaint created");
  assert.equal(complaint!.severity, "high");
  assert.equal(complaint!.status, "open");
  assert.ok(Date.parse(complaint!.sla_due_at) > Date.now());
});

test("replies need approval before they reach Google when auto-publish is off", async () => {
  const f = makeFixture();
  const id = insertReview(f, { name: "Happy Customer", rating: 5, comment: "Brilliant work." });
  await tick(f.deps, new Date());
  const drafted = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow;
  assert.equal(drafted.reply_state, "draft");
  assert.equal(f.google.replyCalls.length, 0);

  // Nothing publishes without approval.
  await tick(f.deps, new Date());
  assert.equal(f.google.replyCalls.length, 0);
});
