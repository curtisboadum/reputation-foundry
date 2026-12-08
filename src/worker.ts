import type { Db } from "./db.ts";
import { audit } from "./db.ts";
import type { Config } from "./config.ts";
import type { GoogleGateway } from "./google.ts";
import { publishApprovedReplies, purgeGoogleContent, syncLocation } from "./google.ts";
import type { Transport } from "./messaging.ts";
import {
  expireRequests,
  queueDueRequests,
  scheduleFollowUps,
  sendQueuedMessages,
} from "./requests.ts";
import { escalateOverdue } from "./complaints.ts";
import { draftReply } from "./ai.ts";
import { canAutoPublish, tenantSettings } from "./policy.ts";
import { setReplyDraft } from "./google.ts";
import { nowIso, token } from "./util.ts";
import type { LocationRow, TenantRow } from "./types.ts";

export type WorkerDeps = {
  db: Db;
  config: Config;
  transport: Transport;
  google: GoogleGateway;
};

export type TickReport = {
  ran: boolean;
  queued: number;
  sent: number;
  retried: number;
  dead: number;
  followUps: number;
  syncedLocations: number;
  newReviews: number;
  drafts: number;
  publishedReplies: number;
  escalated: number;
  expired: number;
  purgedReviews: number;
  errors: string[];
};

const EMPTY: TickReport = {
  ran: false,
  queued: 0,
  sent: 0,
  retried: 0,
  dead: 0,
  followUps: 0,
  syncedLocations: 0,
  newReviews: 0,
  drafts: 0,
  publishedReplies: 0,
  escalated: 0,
  expired: 0,
  purgedReviews: 0,
  errors: [],
};

function acquireLock(db: Db, name: string, holder: string, ttlSeconds: number): boolean {
  const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  const result = db
    .prepare(
      `INSERT INTO locks (name, holder, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
       WHERE locks.expires_at < ?`,
    )
    .run(name, holder, expires, nowIso());
  return Number(result.changes) === 1;
}

function releaseLock(db: Db, name: string, holder: string): void {
  db.prepare("DELETE FROM locks WHERE name = ? AND holder = ?").run(name, holder);
}

function recoverStuckMessages(db: Db, now: Date): number {
  const cutoff = new Date(now.getTime() - 15 * 60_000).toISOString();
  const result = db
    .prepare(
      "UPDATE messages SET status = 'retry', next_attempt_at = ?, last_error = COALESCE(last_error, 'worker_interrupted') WHERE status = 'sending' AND created_at < ?",
    )
    .run(now.toISOString(), cutoff);
  return Number(result.changes ?? 0);
}

async function syncDueLocations(
  deps: WorkerDeps,
  now: Date,
  force: boolean,
): Promise<{ locations: number; reviews: number; errors: string[] }> {
  const cutoff = new Date(now.getTime() - deps.config.google.pollMinutes * 60_000).toISOString();
  const locations = deps.db
    .prepare(
      `SELECT l.* FROM locations l
       WHERE l.active = 1 AND l.google_location_name IS NOT NULL
         AND (? = 1 OR NOT EXISTS (
           SELECT 1 FROM review_stats s WHERE s.location_id = l.id AND s.captured_at > ?
         ))
       ORDER BY l.created_at LIMIT 5`,
    )
    .all(force ? 1 : 0, cutoff) as LocationRow[];

  let reviews = 0;
  const errors: string[] = [];
  for (const location of locations) {
    try {
      const result = await syncLocation(deps.db, deps.google, location, now);
      reviews += result.created;
    } catch (error) {
      errors.push(`sync:${location.id}:${(error as Error).message.slice(0, 120)}`);
      audit(deps.db, location.tenant_id, "worker", "google.sync_failed", "location", location.id, {
        error: (error as Error).message.slice(0, 200),
      });
    }
  }
  return { locations: locations.length, reviews, errors };
}

async function generateDrafts(deps: WorkerDeps, now: Date): Promise<number> {
  const pending = deps.db
    .prepare(
      `SELECT v.* FROM reviews v
       WHERE v.reply_state = 'none' AND v.comment IS NOT NULL AND v.content_purged_at IS NULL
       ORDER BY v.first_seen_at DESC LIMIT 10`,
    )
    .all() as import("./types.ts").ReviewRow[];

  let count = 0;
  for (const review of pending) {
    const tenant = deps.db.prepare("SELECT * FROM tenants WHERE id = ?").get(review.tenant_id) as TenantRow | undefined;
    const location = deps.db.prepare("SELECT * FROM locations WHERE id = ?").get(review.location_id) as LocationRow | undefined;
    if (!tenant || !location) continue;
    const settings = tenantSettings(tenant.settings_json);
    const complaint = review.complaint_id
      ? deps.db.prepare("SELECT status FROM complaints WHERE id = ?").get(review.complaint_id)
      : null;
    const hasOpenComplaint = Boolean(
      complaint && ["open", "acknowledged", "escalated"].includes((complaint as { status: string }).status),
    );
    const draft = await draftReply(review, {
      businessName: tenant.name,
      locationName: location.name,
      reviewerName: review.reviewer_name,
      signature: settings.signature,
      config: deps.config,
    });
    const state = canAutoPublish(settings, review.rating, draft.text, hasOpenComplaint) ? "approved" : "draft";
    setReplyDraft(deps.db, tenant.id, review.id, draft.text, state, "system:ai");
    audit(deps.db, tenant.id, "system", "reply.drafted", "review", review.id, { source: draft.source, state });
    count += 1;
  }
  void now;
  return count;
}

function downgradeLapsed(db: Db, now: Date): number {
  const result = db
    .prepare(
      "UPDATE tenants SET status = 'suspended' WHERE status = 'past_due' AND grace_until IS NOT NULL AND grace_until < ?",
    )
    .run(now.toISOString());
  return Number(result.changes ?? 0);
}

function housekeeping(db: Db, now: Date): void {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now.toISOString());
  db.prepare("DELETE FROM webhook_events WHERE received_at < ?").run(new Date(now.getTime() - 90 * 86_400_000).toISOString());
  db.prepare("DELETE FROM locks WHERE expires_at < ?").run(now.toISOString());
}

export async function tick(deps: WorkerDeps, now = new Date(), options: { forceSync?: boolean } = {}): Promise<TickReport> {
  const holder = token(8);
  if (!acquireLock(deps.db, "worker", holder, deps.config.worker.leaseSeconds)) {
    return { ...EMPTY, ran: false };
  }
  const report: TickReport = { ...EMPTY, ran: true };
  try {
    recoverStuckMessages(deps.db, now);
    downgradeLapsed(deps.db, now);

    report.queued = queueDueRequests(deps.db, deps.config, now);
    report.followUps = scheduleFollowUps(deps.db, deps.config, now);
    const sent = await sendQueuedMessages(deps.db, deps.config, deps.transport, now);
    report.sent = sent.sent;
    report.retried = sent.retried;
    report.dead = sent.dead;

    const sync = await syncDueLocations(deps, now, options.forceSync === true);
    report.syncedLocations = sync.locations;
    report.newReviews = sync.reviews;
    report.errors.push(...sync.errors);

    report.drafts = await generateDrafts(deps, now);
    const published = await publishApprovedReplies(deps.db, deps.google, now);
    report.publishedReplies = published.published;
    report.escalated = escalateOverdue(deps.db, now);
    report.expired = expireRequests(deps.db, now);
    report.purgedReviews = purgeGoogleContent(deps.db, deps.config, now).reviews;
    housekeeping(deps.db, now);
    return report;
  } catch (error) {
    report.errors.push((error as Error).message.slice(0, 200));
    return report;
  } finally {
    releaseLock(deps.db, "worker", holder);
  }
}

export async function startWorker(): Promise<void> {
  const { loadConfig } = await import("./config.ts");
  const { openDb } = await import("./db.ts");
  const { createTransport } = await import("./messaging.ts");
  const { createGoogleGateway } = await import("./google.ts");
  const { mkdirSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const config = loadConfig();
  mkdirSync(dirname(config.databasePath), { recursive: true });
  const db = openDb(config.databasePath);
  await runWorker({ db, config, transport: createTransport(config), google: createGoogleGateway(db, config) }, 30_000);
}

export async function runWorker(deps: WorkerDeps, intervalMs = 30_000): Promise<void> {
  let stopping = false;
  const stop = (): void => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  while (!stopping) {
    const report = await tick(deps);
    if (report.errors.length > 0) console.error(JSON.stringify({ level: "error", event: "tick", ...report }));
    else if (report.sent > 0 || report.newReviews > 0) console.log(JSON.stringify({ level: "info", event: "tick", ...report }));
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "")) {
  startWorker().catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", event: "worker_failed", error: (error as Error).message }));
    process.exit(1);
  });
}
