import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleSizeForLift, twoProportionTest, wilson } from "../src/stats.ts";
import { summary } from "../src/reporting.ts";
import { addCustomer, addJob, makeFixture } from "./helpers.ts";
import { nowIso } from "../src/util.ts";
import type { RequestRow, TenantRow } from "../src/types.ts";

test("Wilson intervals bracket the observed rate", () => {
  const interval = wilson(30, 100);
  assert.equal(interval.rate, 0.3);
  assert.ok(interval.low < 0.3 && interval.high > 0.3);
  assert.equal(wilson(0, 0).total, 0);
  assert.equal(wilson(0, 10).low, 0);
});

test("two-proportion test detects a ten-point lift", () => {
  const result = twoProportionTest(20, 100, 10, 100);
  assert.equal(result.lift, 0.1);
  assert.ok(result.pValue < 0.05, String(result.pValue));
  assert.equal(result.significant, true);
});

test("two-proportion test refuses significance on tiny samples", () => {
  const result = twoProportionTest(1, 2, 0, 2);
  assert.equal(result.significant, false);
});

test("sample size grows as the effect shrinks", () => {
  const big = sampleSizeForLift(0.1, 0.05);
  const small = sampleSizeForLift(0.1, 0.02);
  assert.ok(small > big);
  assert.ok(big > 0);
});

test("summary separates treated and holdout and reports both rates", () => {
  const f = makeFixture({}, { holdoutPercent: 0 });
  const requestIds: string[] = [];
  for (let i = 0; i < 15; i += 1) {
    const customer = addCustomer(f, { name: `Customer ${i}`, email: `c${i}@example.test`, channels: ["email"] });
    const job = addJob(f, customer, { externalId: `summary-${i}` });
    assert.ok(job.requestId);
    requestIds.push(job.requestId!);
  }
  const now = nowIso();
  for (let i = 0; i < 10; i += 1) {
    f.db
      .prepare("UPDATE requests SET status = ?, sent_at = ?, clicked_at = ?, variant = ?, updated_at = ? WHERE id = ?")
      .run(i < 2 ? "reviewed" : "sent", now, i === 0 ? now : null, i < 5 ? "A" : "B", now, requestIds[i]!);
  }
  for (let i = 10; i < 15; i += 1) {
    f.db
      .prepare("UPDATE requests SET holdout = 1, status = 'holdout', sent_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, requestIds[i]!);
  }
  for (let i = 0; i < 2; i += 1) {
    f.db
      .prepare(
        `INSERT INTO reviews (id, tenant_id, location_id, google_review_id, reviewer_name, rating, comment,
          google_create_time, google_update_time, first_seen_at, last_synced_at, attribution_request_id, attribution_method, topics_json)
         VALUES (?, ?, ?, ?, ?, 5, 'Great', ?, ?, ?, ?, ?, 'name_match', '[]')`,
      )
      .run(
        `rev_summary_${i}`,
        f.tenant.id,
        f.location.id,
        `g_${i}`,
        `Customer ${i}`,
        now,
        now,
        now,
        now,
        requestIds[i]!,
      );
  }
  const tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  const report = summary(f.db, tenant, new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() + 86_400_000).toISOString());

  assert.equal(report.funnel.sent, 10);
  assert.equal(report.funnel.holdout, 5);
  assert.equal(report.funnel.clicked, 1);
  assert.equal(report.experiment.treated.total, 10);
  assert.equal(report.experiment.treated.reviews, 2);
  assert.equal(report.experiment.control.total, 5);
  assert.equal(report.experiment.control.reviews, 0);
  assert.equal(report.variants.a.sent, 5);
  assert.equal(report.variants.b.sent, 5);
  assert.equal(report.attribution.nameMatch, 2);
});

test("a request in the holdout never counts as sent", async () => {
  const f = makeFixture({}, { holdoutPercent: 30 });
  const customer = addCustomer(f, { name: "Holdout Maybe", email: "hold@example.test", channels: ["email"] });
  const job = addJob(f, customer, { externalId: "holdout-one" });
  const row = f.db.prepare("SELECT * FROM requests WHERE id = ?").get(job.requestId!) as RequestRow;
  assert.ok(["holdout", "scheduled", "queued"].includes(row.status));
  const tenant = f.db.prepare("SELECT * FROM tenants WHERE id = ?").get(f.tenant.id) as TenantRow;
  const report = summary(f.db, tenant, new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() + 86_400_000).toISOString());
  if (row.holdout === 1) assert.equal(report.funnel.sent, 0);
});
