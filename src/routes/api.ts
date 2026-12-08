import type { App } from "../http/app.ts";
import { requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { json, jsonBody } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { draftReply } from "../ai.ts";
import { entitlementSummary, tenantCanSend } from "../billing.ts";
import { acknowledgeComplaint, resolveComplaint } from "../complaints.ts";
import { purgeGoogleContent, setReplyDraft } from "../google.ts";
import { addLocation } from "../onboarding.ts";
import { tenantSettings } from "../policy.ts";
import { summary } from "../reporting.ts";
import {
  cancelRequest,
  createReviewRequest,
  findOrCreateCustomer,
  recordConsent,
  upsertServiceEvent,
} from "../requests.ts";
import type { LocationRow, RequestRow, ReviewRow } from "../types.ts";
import { addDays, nowIso, sha256 } from "../util.ts";

export function registerApi(add: AddRoute, app: App): void {
  const { db, config } = app;

  add("POST", "/api/v1/service-events", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const body = jsonBody<{
      externalId?: string;
      locationId?: string;
      completedAt?: string;
      serviceType?: string;
      staffName?: string;
      amountCents?: number;
      channel?: string;
      customer?: {
        name?: string;
        email?: string;
        phone?: string;
        consent?: Record<string, string | { status?: string; basis?: string; source?: string }>;
      };
      metadata?: Record<string, unknown>;
    }>(ctx);
    if (!body.externalId || !body.locationId || !body.completedAt || !body.customer?.name) {
      throw new HttpError(400, "missing_fields");
    }
    const tenant = app.tenantOf(auth);
    const sending = tenantCanSend(tenant);
    if (!sending.ok) throw new HttpError(402, `account_${sending.reason}`);
    const location = app.locationOf(auth, body.locationId);
    const customer = findOrCreateCustomer(db, tenant.id, {
      name: body.customer.name,
      email: body.customer.email,
      phone: body.customer.phone,
    });
    const ipHash = sha256(`${ctx.ip}:${config.sessionSecret}`).slice(0, 32);
    for (const [channel, value] of Object.entries(body.customer.consent ?? {})) {
      if (!["sms", "email", "whatsapp"].includes(channel)) continue;
      const status = typeof value === "string" ? value : (value.status ?? "");
      if (!["granted", "denied", "withdrawn", "existing_customer"].includes(status)) continue;
      recordConsent(db, tenant.id, customer.id, {
        channel,
        status: status as "granted" | "denied" | "withdrawn" | "existing_customer",
        basis: typeof value === "object" && value.basis ? value.basis : "express",
        source: typeof value === "object" && value.source ? value.source : "api",
        ipHash,
        textVersion: "v1",
      });
    }
    const event = upsertServiceEvent(db, tenant.id, {
      locationId: location.id,
      customerId: customer.id,
      externalId: body.externalId,
      completedAt: body.completedAt,
      serviceType: body.serviceType ?? null,
      staffName: body.staffName ?? null,
      amountCents: body.amountCents ?? null,
      metadata: body.metadata,
    });
    if (!event.created) {
      const existing = db.prepare("SELECT * FROM requests WHERE service_event_id = ?").get(event.event.id) as RequestRow | undefined;
      return json(ctx.res, 200, { created: false, requestId: existing?.id ?? null, status: existing?.status ?? "blocked" });
    }
    const result = createReviewRequest(db, config, {
      tenantId: tenant.id,
      locationId: location.id,
      customerId: customer.id,
      serviceEventId: event.event.id,
      channel: body.channel === "email" || body.channel === "sms" || body.channel === "whatsapp" ? body.channel : undefined,
    });
    json(ctx.res, result.created ? 201 : 200, {
      created: result.created,
      requestId: result.request?.id ?? null,
      status: result.status,
      holdout: result.holdout,
      scheduledAt: result.request?.scheduled_at ?? null,
      blockers: result.blockers,
    });
  });

  add("GET", "/api/v1/requests", async (ctx) => {
    const auth = requireAuth(ctx);
    const rows = db
      .prepare(
        `SELECT r.*, c.name AS customer_name, l.name AS location_name FROM requests r
         JOIN customers c ON c.id = r.customer_id JOIN locations l ON l.id = r.location_id
         WHERE r.tenant_id = ? ORDER BY r.created_at DESC LIMIT 200`,
      )
      .all(auth.tenantId);
    json(ctx.res, 200, { data: rows });
  });

  add("POST", "/api/v1/requests/:id/cancel", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const request = db.prepare("SELECT * FROM requests WHERE id = ? AND tenant_id = ?").get(ctx.params.id!, auth.tenantId) as
      | RequestRow
      | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    cancelRequest(db, request.id, "cancelled", "api_cancel");
    json(ctx.res, 200, { ok: true });
  });

  add("GET", "/api/v1/reviews", async (ctx) => {
    const auth = requireAuth(ctx);
    const limit = Math.min(100, Math.max(1, Number(ctx.url.searchParams.get("limit") ?? 50)));
    const rows = db
      .prepare(
        `SELECT id, location_id, google_review_id, reviewer_name, rating, comment, google_create_time,
                first_seen_at, sentiment, sentiment_score, topics_json, reply_state, reply_text,
                reply_published_at, complaint_id, attribution_request_id, attribution_method, content_purged_at
         FROM reviews WHERE tenant_id = ? ORDER BY first_seen_at DESC LIMIT ?`,
      )
      .all(auth.tenantId, limit);
    json(ctx.res, 200, { data: rows, retention: { contentDays: config.google.contentRetentionDays } });
  });

  add("POST", "/api/v1/reviews/:id/draft", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const review = db.prepare("SELECT * FROM reviews WHERE id = ? AND tenant_id = ?").get(ctx.params.id!, auth.tenantId) as
      | ReviewRow
      | undefined;
    if (!review) throw new HttpError(404, "review_not_found");
    if (!review.comment) throw new HttpError(409, "review_content_purged_or_empty");
    const tenant = app.tenantOf(auth);
    const location = db.prepare("SELECT * FROM locations WHERE id = ?").get(review.location_id) as LocationRow;
    const settings = tenantSettings(tenant.settings_json);
    const draft = await draftReply(review, {
      businessName: tenant.name,
      locationName: location.name,
      reviewerName: review.reviewer_name,
      signature: settings.signature,
      config,
    });
    setReplyDraft(db, tenant.id, review.id, draft.text, "draft", auth.actor);
    json(ctx.res, 200, { text: draft.text, source: draft.source, violations: draft.violations });
  });

  add("POST", "/api/v1/reviews/:id/reply", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const body = jsonBody<{ text?: string; action?: string }>(ctx);
    const action = body.action === "approve" ? "approved" : body.action === "reject" ? "rejected" : "draft";
    if (!body.text) throw new HttpError(400, "text_required");
    const exists = db.prepare("SELECT 1 AS hit FROM reviews WHERE id = ? AND tenant_id = ?").get(ctx.params.id!, auth.tenantId);
    if (!exists) throw new HttpError(404, "review_not_found");
    const result = setReplyDraft(db, auth.tenantId, ctx.params.id!, body.text, action, auth.actor);
    if (!result.ok) throw new HttpError(422, result.violations.join(", "));
    json(ctx.res, 200, { ok: true, state: action });
  });

  add("GET", "/api/v1/complaints", async (ctx) => {
    const auth = requireAuth(ctx);
    const rows = db.prepare("SELECT * FROM complaints WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200").all(auth.tenantId);
    json(ctx.res, 200, { data: rows });
  });

  add("POST", "/api/v1/complaints/:id/acknowledge", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    if (!acknowledgeComplaint(db, auth.tenantId, ctx.params.id!, auth.actor)) throw new HttpError(404, "complaint_not_found");
    json(ctx.res, 200, { ok: true });
  });

  add("POST", "/api/v1/complaints/:id/resolve", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const body = jsonBody<{ resolution?: string }>(ctx);
    if (!body.resolution) throw new HttpError(400, "resolution_required");
    if (!resolveComplaint(db, auth.tenantId, ctx.params.id!, auth.actor, body.resolution)) {
      throw new HttpError(404, "complaint_not_found");
    }
    json(ctx.res, 200, { ok: true });
  });

  add("GET", "/api/v1/locations", async (ctx) => {
    const auth = requireAuth(ctx);
    const rows = db.prepare("SELECT * FROM locations WHERE tenant_id = ? ORDER BY created_at").all(auth.tenantId);
    json(ctx.res, 200, { data: rows });
  });

  add("POST", "/api/v1/locations", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const body = jsonBody<{ name?: string; timezone?: string; placeId?: string; reviewUrl?: string }>(ctx);
    if (!body.name) throw new HttpError(400, "name_required");
    const tenant = app.tenantOf(auth);
    const entitlement = entitlementSummary(db, tenant);
    if (entitlement.locationsUsed >= entitlement.locationsLimit) throw new HttpError(402, "location_limit_reached");
    const location = addLocation(db, tenant.id, {
      name: body.name,
      timezone: body.timezone ?? tenant.timezone,
      placeId: body.placeId ?? null,
      reviewUrl: body.reviewUrl ?? null,
    });
    json(ctx.res, 201, { id: location.id, name: location.name });
  });

  add("GET", "/api/v1/reports/summary", async (ctx) => {
    const auth = requireAuth(ctx);
    const tenant = app.tenantOf(auth);
    const to = ctx.url.searchParams.get("to") ?? addDays(nowIso(), 1);
    const from = ctx.url.searchParams.get("from") ?? addDays(nowIso(), -30);
    json(ctx.res, 200, summary(db, tenant, from, to));
  });

  add("GET", "/api/v1/usage", async (ctx) => {
    const auth = requireAuth(ctx);
    const tenant = app.tenantOf(auth);
    json(ctx.res, 200, entitlementSummary(db, tenant));
  });

  add("GET", "/api/v1/export", async (ctx) => {
    const auth = requireAuth(ctx);
    const tenant = app.tenantOf(auth);
    const payload = {
      exportedAt: nowIso(),
      tenant,
      locations: db.prepare("SELECT * FROM locations WHERE tenant_id = ?").all(tenant.id),
      customers: db.prepare("SELECT * FROM customers WHERE tenant_id = ?").all(tenant.id),
      consents: db.prepare("SELECT * FROM consents WHERE tenant_id = ?").all(tenant.id),
      consentEvents: db.prepare("SELECT * FROM consent_events WHERE tenant_id = ?").all(tenant.id),
      requests: db.prepare("SELECT * FROM requests WHERE tenant_id = ?").all(tenant.id),
      reviews: db.prepare("SELECT * FROM reviews WHERE tenant_id = ?").all(tenant.id),
      complaints: db.prepare("SELECT * FROM complaints WHERE tenant_id = ?").all(tenant.id),
      feedback: db.prepare("SELECT * FROM feedback WHERE tenant_id = ?").all(tenant.id),
      usage: db.prepare("SELECT * FROM usage_events WHERE tenant_id = ?").all(tenant.id),
    };
    ctx.res.setHeader("Content-Disposition", `attachment; filename="reputation-foundry-${tenant.slug}.json"`);
    json(ctx.res, 200, payload);
  });

  add("POST", "/api/v1/retention/purge", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const result = purgeGoogleContent(db, config);
    json(ctx.res, 200, result);
  });
}
