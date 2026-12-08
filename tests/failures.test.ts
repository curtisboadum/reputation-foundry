import { test } from "node:test";
import assert from "node:assert/strict";
import { tick } from "../src/worker.ts";
import { publishApprovedReplies, purgeGoogleContent, syncLocation } from "../src/google.ts";
import { escalateOverdue } from "../src/complaints.ts";
import { addCustomer, addJob, insertReview, makeFixture } from "./helpers.ts";
import { nowIso } from "../src/util.ts";
import type { MessageRow, RequestRow, ReviewRow } from "../src/types.ts";

test("a transient provider outage is retried with backoff, then succeeds", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Retry Customer", phone: "0417 111 222" });
  addJob(f, customer, { externalId: "retry-1" });
  f.transport.failNext(1, true);

  const first = await tick(f.deps, new Date());
  assert.equal(first.retried, 1);
  assert.equal(first.sent, 0);
  const message = f.db.prepare("SELECT * FROM messages").get() as MessageRow;
  assert.equal(message.status, "retry");
  assert.equal(message.attempts, 1);

  const second = await tick(f.deps, new Date(Date.now() + 5 * 60_000));
  assert.equal(second.sent, 1);
  assert.equal((f.db.prepare("SELECT * FROM messages").get() as MessageRow).status, "sent");
});

test("a permanent failure becomes dead and marks the request failed", async () => {
  const f = makeFixture();
  f.config.worker.maxAttempts = 2;
  const customer = addCustomer(f, { name: "Dead Customer", phone: "0417 222 333" });
  const job = addJob(f, customer, { externalId: "dead-1" });
  f.transport.failNext(10, true);

  await tick(f.deps, new Date());
  const second = await tick(f.deps, new Date(Date.now() + 5 * 60_000));
  assert.equal(second.dead, 1);
  const message = f.db.prepare("SELECT * FROM messages").get() as MessageRow;
  assert.equal(message.status, "dead");
  const request = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(job.requestId!) as RequestRow;
  assert.equal(request.status, "failed");
});

test("a second worker cannot run while the lease is held", async () => {
  const f = makeFixture();
  f.db
    .prepare("INSERT INTO locks (name, holder, expires_at) VALUES ('worker', 'other', ?)")
    .run(new Date(Date.now() + 60_000).toISOString());
  const report = await tick(f.deps, new Date());
  assert.equal(report.ran, false);
});

test("an expired lease is reclaimed", async () => {
  const f = makeFixture();
  f.db
    .prepare("INSERT INTO locks (name, holder, expires_at) VALUES ('worker', 'other', ?)")
    .run(new Date(Date.now() - 60_000).toISOString());
  const report = await tick(f.deps, new Date());
  assert.equal(report.ran, true);
});

test("a Google outage is isolated and reported, not thrown", async () => {
  const f = makeFixture();
  f.google.simulateFailure = true;
  const report = await tick(f.deps, new Date(), { forceSync: true });
  assert.equal(report.ran, true);
  assert.ok(report.errors.some((error) => error.includes("simulated_google_outage")), report.errors.join(","));
});

test("the same tick twice never double-sends", async () => {
  const f = makeFixture();
  const customer = addCustomer(f, { name: "Once Only", phone: "0417 333 444" });
  addJob(f, customer, { externalId: "once-1" });
  await tick(f.deps, new Date());
  const second = await tick(f.deps, new Date());
  assert.equal(second.sent, 0);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n, 1);
});

test("Google content is purged at 30 days and rating is kept unless strict", () => {
  const f = makeFixture();
  const id = insertReview(f, { name: "Old Person", rating: 4, comment: "Old comment" });
  f.db.prepare("UPDATE reviews SET first_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), id);
  f.db
    .prepare("INSERT INTO review_stats (location_id, tenant_id, day, total_reviews, average_rating, new_reviews, captured_at) VALUES (?, ?, ?, 1, 4, 1, ?)")
    .run(f.location.id, f.tenant.id, "2020-01-01", nowIso());

  const result = purgeGoogleContent(f.db, f.config);
  assert.equal(result.reviews, 1);
  const review = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow;
  assert.equal(review.comment, null);
  assert.equal(review.reviewer_name, null);
  assert.equal(review.rating, 4);
  assert.ok(review.content_purged_at);
  const stats = f.db.prepare("SELECT COUNT(*) AS n FROM review_stats").get() as { n: number };
  assert.equal(stats.n, 0);
});

test("strict retention removes the rating too", () => {
  const f = makeFixture({ google: { ...makeFixture().config.google, strictContentRetention: true } });
  const id = insertReview(f, { rating: 1, comment: "bad" });
  f.db.prepare("UPDATE reviews SET first_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), id);
  purgeGoogleContent(f.db, f.config);
  const review = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow | undefined;
  assert.equal(review, undefined, "strict mode must remove the review, not invent a rating");
});

test("a purge is not undone by a later Google sync", async () => {
  const f = makeFixture();
  const id = insertReview(f, { googleId: "sim_1", name: "Old Person", rating: 4, comment: "Old comment" });
  f.db.prepare("UPDATE reviews SET first_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), id);
  f.google.addReview(f.location.google_location_name!, { reviewerName: "Old Person", rating: 4, comment: "Old comment" });

  purgeGoogleContent(f.db, f.config);
  await syncLocation(f.db, f.google, f.location);

  const review = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow;
  assert.equal(review.comment, null);
  assert.equal(review.reviewer_name, null);
});

test("strict retention cannot be undone by a later Google sync", async () => {
  const f = makeFixture({ google: { ...makeFixture().config.google, strictContentRetention: true } });
  const id = insertReview(f, { googleId: "sim_1", name: "Old Person", rating: 1, comment: "bad" });
  f.db.prepare("UPDATE reviews SET first_seen_at = ? WHERE id = ?").run(new Date(Date.now() - 31 * 86_400_000).toISOString(), id);
  f.google.addReview(f.location.google_location_name!, { reviewerName: "Old Person", rating: 1, comment: "bad" });

  purgeGoogleContent(f.db, f.config);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n, 0);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM review_tombstones").get() as { n: number }).n, 1);

  await syncLocation(f.db, f.google, f.location);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM reviews").get() as { n: number }).n, 0);
  assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM complaints").get() as { n: number }).n, 0);
});

test("reply publishing retries three times, then fails closed", async () => {
  const f = makeFixture();
  const id = insertReview(f, { rating: 5, comment: "Great", replyState: "approved", replyText: "Thank you" });
  f.google.simulateFailure = true;
  for (let i = 0; i < 3; i += 1) await publishApprovedReplies(f.db, f.google, new Date());
  const review = f.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow;
  assert.equal(review.reply_state, "failed");
  assert.equal(review.reply_attempts, 3);
  assert.match(review.reply_error ?? "", /simulated_google_outage/);
});

test("overdue complaints escalate once", () => {
  const f = makeFixture();
  insertReview(f, { rating: 1, comment: "Terrible" });
  const complaint = f.db.prepare("SELECT id FROM complaints").get() as { id: string } | undefined;
  void complaint;
  f.db
    .prepare(
      `INSERT INTO complaints (id, tenant_id, location_id, source, severity, status, summary, sla_due_at, created_at)
       VALUES ('cmp_late', ?, ?, 'public_review', 'high', 'open', 'late', ?, ?)`,
    )
    .run(f.tenant.id, f.location.id, new Date(Date.now() - 1000).toISOString(), nowIso());
  assert.equal(escalateOverdue(f.db, new Date()), 1);
  assert.equal(escalateOverdue(f.db, new Date()), 0);
  const row = f.db.prepare("SELECT status FROM complaints WHERE id = 'cmp_late'").get() as { status: string };
  assert.equal(row.status, "escalated");
});
