import type { Db } from "./db.ts";
import { audit } from "./db.ts";
import { URGENT } from "./ai.ts";
import { addMinutes, nowIso, token } from "./util.ts";
import type { ComplaintRow } from "./types.ts";

export type ComplaintInput = {
  tenantId: string;
  locationId: string;
  reviewId?: string | null;
  customerId?: string | null;
  source: "public_review" | "private_feedback";
  rating?: number | null;
  text?: string | null;
  now?: Date;
};

export function severityFor(rating: number | null | undefined, text: string | null | undefined): "high" | "medium" | "low" {
  if (rating !== null && rating !== undefined && rating <= 2) return "high";
  if (text && URGENT.test(text)) return "high";
  if (rating === 3) return "medium";
  return "low";
}

function slaFor(severity: "high" | "medium" | "low", now: Date): string {
  const hours = severity === "high" ? 4 : severity === "medium" ? 24 : 72;
  return addMinutes(now.toISOString(), hours * 60);
}

export function createComplaint(db: Db, input: ComplaintInput): ComplaintRow {
  const now = input.now ?? new Date();
  const severity = severityFor(input.rating, input.text);
  // Never copy Google review text into the complaint. That would defeat the
  // 30-day API content purge: the complaint would keep the words forever.
  // The linked review is readable in the UI only while it still exists.
  const summary =
    input.source === "public_review"
      ? `${input.rating ?? "New"}-star public review`
      : `Private ${input.rating ? `${input.rating}-star ` : ""}feedback`;
  const id = `cmp_${token(9)}`;
  db.prepare(
    `INSERT INTO complaints (id, tenant_id, location_id, review_id, customer_id, source, severity, status, summary, sla_due_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
  ).run(
    id,
    input.tenantId,
    input.locationId,
    input.reviewId ?? null,
    input.customerId ?? null,
    input.source,
    severity,
    summary,
    slaFor(severity, now),
    now.toISOString(),
  );
  if (input.reviewId) {
    db.prepare("UPDATE reviews SET complaint_id = ? WHERE id = ?").run(id, input.reviewId);
  }
  audit(db, input.tenantId, "system", "complaint.created", "complaint", id, {
    severity,
    source: input.source,
    rating: input.rating ?? null,
  });
  return db.prepare("SELECT * FROM complaints WHERE id = ?").get(id) as ComplaintRow;
}

export function acknowledgeComplaint(db: Db, tenantId: string, complaintId: string, actor: string): boolean {
  const result = db
    .prepare(
      "UPDATE complaints SET status = 'acknowledged', acknowledged_at = ? WHERE id = ? AND tenant_id = ? AND status = 'open'",
    )
    .run(nowIso(), complaintId, tenantId);
  if (Number(result.changes) === 0) return false;
  audit(db, tenantId, actor, "complaint.acknowledged", "complaint", complaintId);
  return true;
}

export function resolveComplaint(
  db: Db,
  tenantId: string,
  complaintId: string,
  actor: string,
  resolution: string,
): boolean {
  const trimmed = resolution.trim().slice(0, 1000);
  if (!trimmed) return false;
  const result = db
    .prepare(
      "UPDATE complaints SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ? AND tenant_id = ? AND status IN ('open','acknowledged','escalated')",
    )
    .run(trimmed, nowIso(), complaintId, tenantId);
  if (Number(result.changes) === 0) return false;
  audit(db, tenantId, actor, "complaint.resolved", "complaint", complaintId, {});
  return true;
}

export function escalateOverdue(db: Db, now = new Date()): number {
  const overdue = db
    .prepare(
      "SELECT * FROM complaints WHERE status IN ('open','acknowledged') AND sla_due_at IS NOT NULL AND sla_due_at < ? LIMIT 100",
    )
    .all(now.toISOString()) as ComplaintRow[];
  for (const complaint of overdue) {
    db.prepare("UPDATE complaints SET status = 'escalated', escalated_at = ? WHERE id = ?").run(nowIso(), complaint.id);
    audit(db, complaint.tenant_id, "system", "complaint.escalated", "complaint", complaint.id, {
      slaDueAt: complaint.sla_due_at,
      severity: complaint.severity,
    });
  }
  return overdue.length;
}

export function openComplaintCount(db: Db, tenantId: string): number {
  const result = db
    .prepare("SELECT COUNT(*) AS n FROM complaints WHERE tenant_id = ? AND status IN ('open','acknowledged','escalated')")
    .get(tenantId) as { n: number };
  return result.n;
}
