import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openDb } from "../src/db.ts";
import { testConfig } from "../src/config.ts";
import { addLocation, createApiKey, createTenant } from "../src/onboarding.ts";
import {
  createReviewRequest,
  findOrCreateCustomer,
  markClicked,
  recordConsent,
  upsertServiceEvent,
} from "../src/requests.ts";
import { MemoryTransport } from "../src/messaging.ts";
import { SimulatorGoogle } from "../src/google.ts";
import { tick } from "../src/worker.ts";
import { summary } from "../src/reporting.ts";
import { nowIso } from "../src/util.ts";
import type { TenantRow } from "../src/types.ts";

const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 3000);
const dir = mkdtempSync(join(tmpdir(), "reputation-foundry-bench-"));
const dbPath = join(dir, "bench.db");
const db = openDb(dbPath);
const config = testConfig({ appUrl: "https://bench.example.com" });
config.worker.batchSize = 500;

const tenant = createTenant(db, {
  name: "Bench Plumbing",
  email: "bench@example.test",
  password: "bench-password-123",
  timezone: "Australia/Sydney",
});
db.prepare("UPDATE tenants SET settings_json = ? WHERE id = ?").run(
  JSON.stringify({ requestDelayMinutes: 1, followUpDays: 5, holdoutPercent: 10, abTest: true, allowEmailExistingCustomer: true }),
  tenant.id,
);
const location = addLocation(db, tenant.id, {
  name: "Bench Location",
  placeId: "ChIJbench",
  googleLocationName: "accounts/sim/locations/bench",
  timezone: "Australia/Sydney",
  quietStartHour: 0,
  quietEndHour: 24,
});
createApiKey(db, config, tenant.id, "bench");

const completedAt = new Date(Date.now() - 3_600_000).toISOString();
const createStart = performance.now();
const customers: { id: string; name: string }[] = [];
for (let i = 0; i < REQUESTS; i += 1) {
  // Unique first names: attribution is first-name based, so "Bench 0001" and
  // "Bench 0002" would collide. Real customers do too; that is why the product
  // also reports click-through and holdout lift.
  const name = `Bench${String(i).padStart(4, "0")} Tester`;
  const customer = findOrCreateCustomer(db, tenant.id, { name, email: `bench${i}@example.test` });
  recordConsent(db, tenant.id, customer.id, {
    channel: "email",
    status: "existing_customer",
    basis: "existing_customer",
    source: "bench",
  });
  const event = upsertServiceEvent(db, tenant.id, {
    locationId: location.id,
    customerId: customer.id,
    externalId: `bench-${i}`,
    completedAt,
    serviceType: "service call",
  });
  createReviewRequest(db, config, {
    tenantId: tenant.id,
    locationId: location.id,
    customerId: customer.id,
    serviceEventId: event.event.id,
    now: new Date(),
  });
  customers.push({ id: customer.id, name });
}
const createMs = performance.now() - createStart;

const transport = new MemoryTransport("bench");
const google = new SimulatorGoogle();
const deps = { db, config, transport, google };
const tickDurations: number[] = [];
let sent = 0;
for (let i = 0; i < 40; i += 1) {
  const start = performance.now();
  const report = await tick(deps, new Date());
  tickDurations.push(performance.now() - start);
  sent += report.sent;
  if (report.sent === 0 && report.queued === 0) break;
}

const sentRows = db
  .prepare("SELECT r.token, c.name FROM requests r JOIN customers c ON c.id = r.customer_id WHERE r.sent_at IS NOT NULL LIMIT ?")
  .all(Math.floor(REQUESTS * 0.3)) as { token: string; name: string }[];
const clickStart = performance.now();
for (const row of sentRows) markClicked(db, row.token);
const clickMs = performance.now() - clickStart;

// 12% of sent customers leave a review with a matching first name.
const treatedSample = db
  .prepare("SELECT c.name FROM requests r JOIN customers c ON c.id = r.customer_id WHERE r.holdout = 0 AND r.sent_at IS NOT NULL LIMIT ?")
  .all(Math.floor(REQUESTS * 0.045)) as { name: string }[];
const holdoutTotal = (db.prepare("SELECT COUNT(*) AS n FROM requests WHERE holdout = 1").get() as { n: number }).n;
const controlRows = db
  .prepare("SELECT c.name FROM requests r JOIN customers c ON c.id = r.customer_id WHERE r.holdout = 1 LIMIT ?")
  .all(Math.max(1, Math.floor(holdoutTotal * 0.05))) as { name: string }[];
// Equal organic review rates in both arms: this is a null-effect simulation used
// to prove the measurement does not invent a lift. Real lift needs real tenants.
const reviewersWithControl = [...treatedSample, ...controlRows];
for (const reviewer of reviewersWithControl) {
  google.addReview(location.google_location_name!, {
    reviewerName: reviewer.name,
    rating: 5,
    comment: "Turned up on time, fixed the problem, left the place clean.",
    createTime: new Date().toISOString(),
  });
}
const syncStart = performance.now();
const syncReport = await tick(deps, new Date(), { forceSync: true });
const syncMs = performance.now() - syncStart;

const tenantRow = db.prepare("SELECT * FROM tenants WHERE id = ?").get(tenant.id) as TenantRow;
const summaryStart = performance.now();
const report = summary(db, tenantRow, new Date(Date.now() - 86_400_000).toISOString(), new Date(Date.now() + 86_400_000).toISOString());
const summaryMs = performance.now() - summaryStart;

const dbBytes = statSync(dbPath).size;
const sortedTicks = [...tickDurations].sort((a, b) => a - b);
const p = (q: number): number => sortedTicks[Math.min(sortedTicks.length - 1, Math.floor(sortedTicks.length * q))] ?? 0;

const results = {
  measuredAt: nowIso(),
  requests: REQUESTS,
  create: {
    totalMs: Math.round(createMs),
    perSecond: Math.round((REQUESTS / createMs) * 1000),
    perRequestMs: Number((createMs / REQUESTS).toFixed(3)),
  },
  send: {
    totalSent: sent,
    ticks: tickDurations.length,
    tickP50Ms: Number(p(0.5).toFixed(1)),
    tickP95Ms: Number(p(0.95).toFixed(1)),
    perSecond: Math.round((sent / tickDurations.reduce((a, b) => a + b, 0)) * 1000),
  },
  click: { total: sentRows.length, perSecond: Math.round((sentRows.length / clickMs) * 1000) },
  sync: { ms: Math.round(syncMs), newReviews: syncReport.newReviews, attributed: report.attribution.nameMatch },
  report: {
    ms: Math.round(summaryMs),
    sent: report.funnel.sent,
    clickThrough: report.funnel.clickThrough.rate,
    treatedRate: report.experiment.treated.rate,
    controlRate: report.experiment.control.rate,
    lift: report.experiment.test.lift,
    pValue: report.experiment.test.pValue,
  },
  storage: {
    bytes: dbBytes,
    bytesPerRequest: Math.round(dbBytes / REQUESTS),
    megabytes: Number((dbBytes / 1024 / 1024).toFixed(2)),
  },
  environment: { node: process.version, platform: process.platform, arch: process.arch },
};

writeFileSync(new URL("../bench/results.json", import.meta.url), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
