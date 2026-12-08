import type { Db } from "./db.ts";
import { twoProportionTest, wilson, type Interval, type ProportionTest } from "./stats.ts";
import type { TenantRow } from "./types.ts";

export type Funnel = {
  created: number;
  holdout: number;
  sent: number;
  delivered: number;
  clicked: number;
  reviewed: number;
  failed: number;
  optedOut: number;
  clickThrough: Interval;
  reviewConversion: Interval;
};

export type ExperimentReport = {
  treated: { total: number; reviews: number; rate: number };
  control: { total: number; reviews: number; rate: number };
  test: ProportionTest;
};

export type VariantReport = {
  a: { sent: number; reviews: number; rate: number };
  b: { sent: number; reviews: number; rate: number };
  test: ProportionTest;
};

export type Summary = {
  period: { from: string; to: string };
  funnel: Funnel;
  reviews: {
    new: number;
    averageRating: number | null;
    replied: number;
    awaitingReply: number;
    complaintsOpen: number;
    complaintsCreated: number;
  };
  experiment: ExperimentReport;
  variants: VariantReport;
  byChannel: { channel: string; sent: number; clicked: number; reviewed: number }[];
  attribution: { nameMatch: number; unattributed: number };
};

function count(db: Db, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return row?.n ?? 0;
}

export function funnel(db: Db, tenantId: string, from: string, to: string): Funnel {
  const created = count(db, "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND created_at >= ? AND created_at < ?", tenantId, from, to);
  const holdout = count(db, "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND holdout = 1 AND created_at >= ? AND created_at < ?", tenantId, from, to);
  const sent = count(db, "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND sent_at IS NOT NULL AND holdout = 0 AND created_at >= ? AND created_at < ?", tenantId, from, to);
  const delivered = count(
    db,
    `SELECT COUNT(*) AS n FROM messages m JOIN requests r ON r.id = m.request_id
     WHERE r.tenant_id = ? AND m.status IN ('sent','delivered') AND m.sent_at >= ? AND m.sent_at < ?`,
    tenantId,
    from,
    to,
  );
  const clicked = count(db, "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND clicked_at >= ? AND clicked_at < ?", tenantId, from, to);
  const reviewed = count(
    db,
    "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND status = 'reviewed' AND updated_at >= ? AND updated_at < ?",
    tenantId,
    from,
    to,
  );
  const failed = count(db, "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND status = 'failed' AND created_at >= ? AND created_at < ?", tenantId, from, to);
  const optedOut = count(db, "SELECT COUNT(*) AS n FROM suppressions WHERE tenant_id = ? AND created_at >= ? AND created_at < ?", tenantId, from, to);

  return {
    created,
    holdout,
    sent,
    delivered,
    clicked,
    reviewed,
    failed,
    optedOut,
    clickThrough: wilson(clicked, sent),
    reviewConversion: wilson(reviewed, sent),
  };
}

export function experiment(db: Db, tenantId: string, from: string, to: string): ExperimentReport {
  const treatedTotal = count(
    db,
    "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND holdout = 0 AND sent_at IS NOT NULL AND created_at >= ? AND created_at < ?",
    tenantId,
    from,
    to,
  );
  const controlTotal = count(
    db,
    "SELECT COUNT(*) AS n FROM requests WHERE tenant_id = ? AND holdout = 1 AND created_at >= ? AND created_at < ?",
    tenantId,
    from,
    to,
  );
  const treatedReviews = count(
    db,
    `SELECT COUNT(*) AS n FROM reviews v JOIN requests r ON r.id = v.attribution_request_id
     WHERE r.tenant_id = ? AND r.holdout = 0 AND v.attribution_method = 'name_match' AND v.first_seen_at >= ? AND v.first_seen_at < ?`,
    tenantId,
    from,
    to,
  );
  const controlReviews = count(
    db,
    `SELECT COUNT(*) AS n FROM reviews v JOIN requests r ON r.id = v.attribution_request_id
     WHERE r.tenant_id = ? AND r.holdout = 1 AND v.attribution_method = 'name_match' AND v.first_seen_at >= ? AND v.first_seen_at < ?`,
    tenantId,
    from,
    to,
  );
  return {
    treated: { total: treatedTotal, reviews: treatedReviews, rate: treatedTotal ? Number((treatedReviews / treatedTotal).toFixed(4)) : 0 },
    control: { total: controlTotal, reviews: controlReviews, rate: controlTotal ? Number((controlReviews / controlTotal).toFixed(4)) : 0 },
    test: twoProportionTest(treatedReviews, treatedTotal, controlReviews, controlTotal),
  };
}

export function variants(db: Db, tenantId: string, from: string, to: string): VariantReport {
  const rows = db
    .prepare(
      `SELECT r.variant,
         COUNT(*) AS sent,
         SUM(CASE WHEN r.status = 'reviewed' THEN 1 ELSE 0 END) AS reviews
       FROM requests r
       WHERE r.tenant_id = ? AND r.holdout = 0 AND r.sent_at IS NOT NULL AND r.created_at >= ? AND r.created_at < ?
       GROUP BY r.variant`,
    )
    .all(tenantId, from, to) as { variant: string; sent: number; reviews: number }[];
  const a = rows.find((r) => r.variant === "A") ?? { sent: 0, reviews: 0 };
  const b = rows.find((r) => r.variant === "B") ?? { sent: 0, reviews: 0 };
  return {
    a: { sent: a.sent, reviews: a.reviews, rate: a.sent ? Number((a.reviews / a.sent).toFixed(4)) : 0 },
    b: { sent: b.sent, reviews: b.reviews, rate: b.sent ? Number((b.reviews / b.sent).toFixed(4)) : 0 },
    test: twoProportionTest(b.reviews, b.sent, a.reviews, a.sent),
  };
}

export function summary(db: Db, tenant: TenantRow, from: string, to: string): Summary {
  const reviewsNew = count(db, "SELECT COUNT(*) AS n FROM reviews WHERE tenant_id = ? AND first_seen_at >= ? AND first_seen_at < ?", tenant.id, from, to);
  const rating = db
    .prepare("SELECT AVG(rating) AS avg FROM reviews WHERE tenant_id = ? AND first_seen_at >= ? AND first_seen_at < ?")
    .get(tenant.id, from, to) as { avg: number | null };
  const replied = count(db, "SELECT COUNT(*) AS n FROM reviews WHERE tenant_id = ? AND reply_state IN ('published','published_external') AND first_seen_at >= ? AND first_seen_at < ?", tenant.id, from, to);
  const awaitingReply = count(db, "SELECT COUNT(*) AS n FROM reviews WHERE tenant_id = ? AND reply_state IN ('none','draft','approved') AND first_seen_at >= ? AND first_seen_at < ?", tenant.id, from, to);
  const complaintsOpen = count(db, "SELECT COUNT(*) AS n FROM complaints WHERE tenant_id = ? AND status IN ('open','acknowledged','escalated')", tenant.id);
  const complaintsCreated = count(db, "SELECT COUNT(*) AS n FROM complaints WHERE tenant_id = ? AND created_at >= ? AND created_at < ?", tenant.id, from, to);
  const byChannel = db
    .prepare(
      `SELECT r.channel,
         COUNT(*) AS sent,
         SUM(CASE WHEN r.clicked_at IS NOT NULL THEN 1 ELSE 0 END) AS clicked,
         SUM(CASE WHEN r.status = 'reviewed' THEN 1 ELSE 0 END) AS reviewed
       FROM requests r
       WHERE r.tenant_id = ? AND r.holdout = 0 AND r.sent_at IS NOT NULL AND r.created_at >= ? AND r.created_at < ?
       GROUP BY r.channel ORDER BY sent DESC`,
    )
    .all(tenant.id, from, to) as { channel: string; sent: number; clicked: number; reviewed: number }[];
  const nameMatch = count(db, "SELECT COUNT(*) AS n FROM reviews WHERE tenant_id = ? AND attribution_method = 'name_match' AND first_seen_at >= ? AND first_seen_at < ?", tenant.id, from, to);

  return {
    period: { from, to },
    funnel: funnel(db, tenant.id, from, to),
    reviews: {
      new: reviewsNew,
      averageRating: rating.avg === null ? null : Number(rating.avg.toFixed(2)),
      replied,
      awaitingReply,
      complaintsOpen,
      complaintsCreated,
    },
    experiment: experiment(db, tenant.id, from, to),
    variants: variants(db, tenant.id, from, to),
    byChannel,
    attribution: { nameMatch, unattributed: Math.max(0, reviewsNew - nameMatch) },
  };
}
