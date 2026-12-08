import type { Db } from "./db.ts";
import { audit, meter } from "./db.ts";
import type { Config } from "./config.ts";
import { decideRequest, lintOutbound, followUpAt, type Channel, type TenantSettings } from "./policy.ts";
import { tenantSettings } from "./policy.ts";
import { buildRequestMessage, googleReviewUrl, type OutboundMessage, type Transport } from "./messaging.ts";
import type { CustomerRow, LocationRow, RequestRow, ServiceEventRow, TenantRow } from "./types.ts";
import type { CountryCode } from "libphonenumber-js";
import {
  addDays,
  addMinutes,
  addressHash,
  bucket,
  displayFirstName,
  firstName,
  normaliseEmail,
  normalisePhone,
  nowIso,
  token as randomToken,
} from "./util.ts";
import { localDay, nextAllowedWindow, zonedTimeToUtc } from "./timezone.ts";
import { monthlyRequestLimit } from "./plans.ts";

export type CreateRequestInput = {
  tenantId: string;
  locationId: string;
  customerId: string;
  serviceEventId: string;
  channel?: Channel;
  now?: Date;
};

export type CreateRequestResult = {
  created: boolean;
  holdout: boolean;
  status: string | null;
  blockers: string[];
  request: RequestRow | null;
};

export const ATTRIBUTION_WINDOW_DAYS = 14;

function row<T>(value: unknown): T | null {
  return (value as T | undefined) ?? null;
}

export function getTenant(db: Db, tenantId: string): TenantRow | null {
  return row<TenantRow>(db.prepare("SELECT * FROM tenants WHERE id = ?").get(tenantId));
}

export function getLocation(db: Db, tenantId: string, locationId: string): LocationRow | null {
  return row<LocationRow>(
    db.prepare("SELECT * FROM locations WHERE id = ? AND tenant_id = ?").get(locationId, tenantId),
  );
}

export function getCustomer(db: Db, tenantId: string, customerId: string): CustomerRow | null {
  return row<CustomerRow>(
    db.prepare("SELECT * FROM customers WHERE id = ? AND tenant_id = ?").get(customerId, tenantId),
  );
}

export function findOrCreateCustomer(
  db: Db,
  tenantId: string,
  input: { name: string; email?: string | null; phone?: string | null; country?: CountryCode },
): CustomerRow {
  const email = normaliseEmail(input.email);
  const phone = normalisePhone(input.phone, input.country ?? "AU");
  if (!email && !phone) throw new Error("customer_requires_email_or_phone");
  const name = input.name.trim().slice(0, 120);
  if (!name) throw new Error("customer_requires_name");

  const existing =
    (email
      ? row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE tenant_id = ? AND email = ?").get(tenantId, email))
      : null) ??
    (phone
      ? row<CustomerRow>(db.prepare("SELECT * FROM customers WHERE tenant_id = ? AND phone = ?").get(tenantId, phone))
      : null);

  if (existing) {
    db.prepare("UPDATE customers SET name = ?, email = COALESCE(?, email), phone = COALESCE(?, phone) WHERE id = ?").run(
      name,
      email,
      phone,
      existing.id,
    );
    return getCustomer(db, tenantId, existing.id) as CustomerRow;
  }

  const id = `cus_${randomToken(9)}`;
  db.prepare("INSERT INTO customers (id, tenant_id, name, email, phone, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    tenantId,
    name,
    email,
    phone,
    nowIso(),
  );
  return getCustomer(db, tenantId, id) as CustomerRow;
}

export function recordConsent(
  db: Db,
  tenantId: string,
  customerId: string,
  input: {
    channel: string;
    status: "granted" | "denied" | "withdrawn" | "existing_customer";
    basis: string;
    source: string;
    ipHash?: string | null;
    textVersion?: string | null;
    at?: string;
  },
): void {
  const at = input.at ?? nowIso();
  db.prepare(
    `INSERT INTO consents (id, tenant_id, customer_id, channel, status, basis, source, captured_at, ip_hash, text_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, customer_id, channel) DO UPDATE SET
       status = excluded.status, basis = excluded.basis, source = excluded.source,
       captured_at = excluded.captured_at, ip_hash = excluded.ip_hash, text_version = excluded.text_version`,
  ).run(
    `con_${randomToken(9)}`,
    tenantId,
    customerId,
    input.channel,
    input.status,
    input.basis,
    input.source,
    at,
    input.ipHash ?? null,
    input.textVersion ?? null,
  );
  db.prepare(
    `INSERT INTO consent_events (id, tenant_id, customer_id, channel, status, basis, source, captured_at, ip_hash, text_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `cev_${randomToken(9)}`,
    tenantId,
    customerId,
    input.channel,
    input.status,
    input.basis,
    input.source,
    at,
    input.ipHash ?? null,
    input.textVersion ?? null,
  );
  audit(db, tenantId, "system", `consent.${input.status}`, "customer", customerId, {
    channel: input.channel,
    basis: input.basis,
    source: input.source,
  });
}

export function getConsent(db: Db, tenantId: string, customerId: string, channel: string) {
  return row<{ channel: string; status: string; basis: string }>(
    db.prepare("SELECT channel, status, basis FROM consents WHERE tenant_id = ? AND customer_id = ? AND channel = ?").get(
      tenantId,
      customerId,
      channel,
    ),
  );
}

export function suppress(
  db: Db,
  tenantId: string,
  channel: string,
  address: string,
  reason: string,
  scope: "tenant" | "global" = "tenant",
): void {
  db.prepare(
    "INSERT OR IGNORE INTO suppressions (id, scope, tenant_id, channel, address_hash, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(`sup_${randomToken(9)}`, scope, scope === "tenant" ? tenantId : null, channel, addressHash(channel, address), reason, nowIso());
}

export function isSuppressed(db: Db, tenantId: string, channel: string, address: string): boolean {
  const hash = addressHash(channel, address);
  const hit = db
    .prepare(
      `SELECT 1 AS hit FROM suppressions
       WHERE address_hash = ? AND channel = ? AND (scope = 'global' OR (scope = 'tenant' AND tenant_id = ?)) LIMIT 1`,
    )
    .get(hash, channel, tenantId);
  return Boolean(hit);
}

export function upsertServiceEvent(
  db: Db,
  tenantId: string,
  input: {
    locationId: string;
    customerId: string;
    externalId: string;
    completedAt: string;
    serviceType?: string | null;
    staffName?: string | null;
    amountCents?: number | null;
    metadata?: Record<string, unknown>;
  },
): { event: ServiceEventRow; created: boolean } {
  const existing = row<ServiceEventRow>(
    db.prepare("SELECT * FROM service_events WHERE tenant_id = ? AND external_id = ?").get(tenantId, input.externalId),
  );
  if (existing) return { event: existing, created: false };

  const id = `evt_${randomToken(9)}`;
  db.prepare(
    `INSERT INTO service_events (id, tenant_id, location_id, customer_id, external_id, completed_at, service_type, staff_name, amount_cents, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    tenantId,
    input.locationId,
    input.customerId,
    input.externalId,
    input.completedAt,
    input.serviceType ?? null,
    input.staffName ?? null,
    input.amountCents ?? null,
    JSON.stringify(input.metadata ?? {}),
    nowIso(),
  );
  return {
    event: db.prepare("SELECT * FROM service_events WHERE id = ?").get(id) as ServiceEventRow,
    created: true,
  };
}

function startOfLocalDay(now: Date, timeZone: string): string {
  const day = localDay(now, timeZone);
  const [year, month, date] = day.split("-").map(Number);
  return zonedTimeToUtc({ year, month, day: date, hour: 0, minute: 0 }, timeZone).toISOString();
}

function usageThisPeriod(db: Db, tenant: TenantRow): number {
  const start = tenant.current_period_start ?? new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  const result = db
    .prepare("SELECT COALESCE(SUM(qty), 0) AS total FROM usage_events WHERE tenant_id = ? AND kind = 'request_sent' AND at >= ?")
    .get(tenant.id, start) as { total: number } | undefined;
  return result?.total ?? 0;
}

export function createReviewRequest(db: Db, config: Config, input: CreateRequestInput): CreateRequestResult {
  const now = input.now ?? new Date();
  const tenant = getTenant(db, input.tenantId);
  const location = getLocation(db, input.tenantId, input.locationId);
  const customer = getCustomer(db, input.tenantId, input.customerId);
  const event = row<ServiceEventRow>(
    db.prepare("SELECT * FROM service_events WHERE id = ? AND tenant_id = ?").get(input.serviceEventId, input.tenantId),
  );
  if (!tenant || !location || !customer || !event) throw new Error("request_context_not_found");

  const settings = tenantSettings(tenant.settings_json);
  const channel: Channel = input.channel ?? pickChannel(db, tenant.id, customer);
  if (channel === "qr") {
    return { created: false, holdout: false, status: null, blockers: ["not_a_direct_channel"], request: null };
  }

  const address = channel === "email" ? customer.email : customer.phone;
  if (!address) {
    return { created: false, holdout: false, status: null, blockers: ["missing_address"], request: null };
  }

  const boundary = startOfLocalDay(now, location.timezone);
  const dailySent = db
    .prepare(
      `SELECT COUNT(*) AS n FROM messages m JOIN requests r ON r.id = m.request_id
       WHERE r.location_id = ? AND m.sent_at >= ? AND m.status IN ('sent','delivered')`,
    )
    .get(location.id, boundary) as { n: number } | undefined;

  const lastRequest = db
    .prepare(
      `SELECT MAX(COALESCE(sent_at, created_at)) AS last FROM requests
       WHERE tenant_id = ? AND customer_id = ? AND status NOT IN ('cancelled','opted_out')`,
    )
    .get(tenant.id, customer.id) as { last: string | null } | undefined;

  const duplicate = db
    .prepare("SELECT 1 AS hit FROM requests WHERE service_event_id = ? LIMIT 1")
    .get(event.id);
  const alreadyReviewed = db
    .prepare("SELECT 1 AS hit FROM requests WHERE customer_id = ? AND status = 'reviewed' LIMIT 1")
    .get(customer.id);
  const openComplaint = db
    .prepare("SELECT 1 AS hit FROM complaints WHERE customer_id = ? AND status IN ('open','acknowledged','escalated') LIMIT 1")
    .get(customer.id);

  const decision = decideRequest({
    settings,
    location: {
      id: location.id,
      active: location.active,
      reviewUrl: location.review_url,
      placeId: location.place_id,
      timezone: location.timezone,
      quietStartHour: location.quiet_start_hour,
      quietEndHour: location.quiet_end_hour,
    },
    customer: { id: customer.id, email: customer.email, phone: customer.phone, isStaff: isStaff(event) },
    serviceEvent: { id: event.id, completedAt: event.completed_at },
    channel,
    consent: getConsent(db, tenant.id, customer.id, channel),
    suppressed: isSuppressed(db, tenant.id, channel, address),
    activeComplaint: Boolean(openComplaint),
    alreadyReviewed: Boolean(alreadyReviewed),
    duplicateRequest: Boolean(duplicate),
    lastRequestAt: lastRequest?.last ?? null,
    dailySentCount: dailySent?.n ?? 0,
    dailyCap: location.daily_cap,
    monthlySentCount: usageThisPeriod(db, tenant),
    monthlyLimit: monthlyRequestLimit(tenant.plan),
    now,
    seed: tenant.id,
  });

  if (!decision.eligible) {
    return { created: false, holdout: false, status: null, blockers: decision.blockers, request: null };
  }

  const status = decision.holdout ? "holdout" : decision.scheduledAt && Date.parse(decision.scheduledAt) <= now.getTime() ? "queued" : "scheduled";
  const requestId = `req_${randomToken(9)}`;
  const token = randomToken(24);
  db.prepare(
    `INSERT INTO requests (id, tenant_id, location_id, customer_id, service_event_id, channel, variant, token, status,
       scheduled_at, expires_at, attribution_window_days, holdout, reasons_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    requestId,
    tenant.id,
    location.id,
    customer.id,
    event.id,
    channel,
    decision.variant,
    token,
    status,
    decision.scheduledAt,
    addDays(decision.scheduledAt ?? now.toISOString(), 30),
    ATTRIBUTION_WINDOW_DAYS,
    decision.holdout ? 1 : 0,
    JSON.stringify(decision.blockers),
    nowIso(),
    nowIso(),
  );

  audit(db, tenant.id, "system", decision.holdout ? "request.holdout" : "request.created", "request", requestId, {
    channel,
    variant: decision.variant,
    scheduledAt: decision.scheduledAt,
  });

  return {
    created: true,
    holdout: decision.holdout,
    status,
    blockers: [],
    request: db.prepare("SELECT * FROM requests WHERE id = ?").get(requestId) as RequestRow,
  };
}

function isStaff(event: ServiceEventRow): boolean {
  try {
    const meta = JSON.parse(event.metadata_json) as { is_staff?: boolean };
    return meta.is_staff === true;
  } catch {
    return false;
  }
}

export function pickChannel(db: Db, tenantId: string, customer: CustomerRow): Channel {
  const sms = customer.phone ? getConsent(db, tenantId, customer.id, "sms") : null;
  const whatsapp = customer.phone ? getConsent(db, tenantId, customer.id, "whatsapp") : null;
  const email = customer.email ? getConsent(db, tenantId, customer.id, "email") : null;
  if (customer.phone && sms?.status === "granted") return "sms";
  if (customer.phone && whatsapp?.status === "granted") return "whatsapp";
  if (customer.email && email && email.status !== "withdrawn" && email.status !== "denied") return "email";
  if (customer.phone) return "sms";
  return "email";
}

function recipient(customer: CustomerRow, channel: string): string | null {
  return channel === "email" ? customer.email : customer.phone;
}

export function queueDueRequests(db: Db, config: Config, now = new Date()): number {
  const due = db
    .prepare(
      `SELECT * FROM requests r WHERE r.status IN ('queued','scheduled') AND r.scheduled_at IS NOT NULL
         AND r.scheduled_at <= ?
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.request_id = r.id)
       LIMIT 100`,
    )
    .all(now.toISOString()) as RequestRow[];

  let queued = 0;
  for (const request of due) {
    const tenant = getTenant(db, request.tenant_id);
    const location = getLocation(db, request.tenant_id, request.location_id);
    const customer = getCustomer(db, request.tenant_id, request.customer_id);
    if (!tenant || !location || !customer) continue;
    const settings = tenantSettings(tenant.settings_json);
    const address = recipient(customer, request.channel);
    if (!address) {
      db.prepare("UPDATE requests SET status = 'failed', reasons_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(["missing_address"]),
        nowIso(),
        request.id,
      );
      continue;
    }
    if (isSuppressed(db, tenant.id, request.channel, address)) {
      cancelRequest(db, request.id, "opted_out", "suppressed");
      continue;
    }

    const built = buildRequestMessage(request.channel as "sms" | "email" | "whatsapp", request.variant as "A" | "B", {
      appUrl: config.appUrl,
      token: request.token,
      firstName: displayFirstName(customer.name),
      businessName: tenant.name,
      serviceType: row<ServiceEventRow>(db.prepare("SELECT * FROM service_events WHERE id = ?").get(request.service_event_id))?.service_type,
      senderName: settings.senderName || tenant.name,
      signature: settings.signature,
      replyTo: settings.replyTo,
      unsubscribeToken: request.token,
    });

    const violations = lintOutbound(built.body, request.channel as "sms" | "email" | "whatsapp");
    if (violations.length > 0) {
      db.prepare("UPDATE requests SET status = 'blocked_policy', reasons_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(violations),
        nowIso(),
        request.id,
      );
      audit(db, tenant.id, "system", "request.blocked_policy", "request", request.id, { violations });
      continue;
    }

    db.prepare(
      `INSERT INTO messages (id, tenant_id, request_id, channel, recipient, template, subject, body, provider, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      `msg_${randomToken(9)}`,
      tenant.id,
      request.id,
      request.channel,
      address,
      built.template,
      built.subject ?? null,
      built.body,
      "pending",
      now.toISOString(),
      nowIso(),
    );
    db.prepare("UPDATE requests SET status = 'queued', updated_at = ? WHERE id = ?").run(nowIso(), request.id);
    queued += 1;
  }
  return queued;
}

function backoff(attempts: number): string {
  const schedule = [1, 5, 30, 120, 720];
  const minutes = schedule[Math.min(attempts - 1, schedule.length - 1)] ?? 720;
  const jitterSeconds = Math.floor(Math.random() * 30);
  return addMinutes(nowIso(), minutes + jitterSeconds / 60);
}

export async function sendQueuedMessages(
  db: Db,
  config: Config,
  transport: Transport,
  now = new Date(),
): Promise<{ sent: number; retried: number; dead: number }> {
  const due = db
    .prepare(
      `SELECT * FROM messages WHERE status IN ('pending','retry') AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
       ORDER BY created_at LIMIT ?`,
    )
    .all(now.toISOString(), config.worker.batchSize) as {
    id: string;
    tenant_id: string;
    request_id: string;
    channel: string;
    recipient: string;
    body: string;
    subject: string | null;
    template: string;
    attempts: number;
    status: string;
  }[];

  let sent = 0;
  let retried = 0;
  let dead = 0;

  for (const message of due) {
    const request = row<RequestRow>(db.prepare("SELECT * FROM requests WHERE id = ?").get(message.request_id));
    const tenant = request ? getTenant(db, request.tenant_id) : null;
    if (!request || !tenant) continue;

    db.prepare("UPDATE messages SET status = 'sending', attempts = attempts + 1 WHERE id = ? AND status IN ('pending','retry')").run(
      message.id,
    );
    const attempts = message.attempts + 1;

    const serviceEvent = row<ServiceEventRow>(
      db.prepare("SELECT * FROM service_events WHERE id = ? AND tenant_id = ?").get(request.service_event_id, tenant.id),
    );
    const outbound: OutboundMessage = {
      to: message.recipient,
      channel: message.channel as "sms" | "email" | "whatsapp",
      body: message.body,
      subject: message.subject ?? (message.channel === "email" ? "A quick question about your service" : undefined),
      template: message.template,
      templateParams: [
        displayFirstName(getCustomer(db, tenant.id, request.customer_id)?.name ?? ""),
        tenant.name,
        serviceEvent?.service_type?.trim() || "service",
        `${config.appUrl}/r/${request.token}`,
      ],
    };

    try {
      const result = await transport.send(outbound);
      db.prepare(
        `UPDATE messages SET status = 'sent', provider = ?, provider_message_id = ?, sent_at = ?, last_error = NULL WHERE id = ?`,
      ).run(transport.name, result.providerMessageId, nowIso(), message.id);

      const settings = tenantSettings(tenant.settings_json);
      const location = getLocation(db, tenant.id, request.location_id);
      const followUp =
        settings.followUpDays > 0 && location
          ? nextAllowedWindow(
              new Date(addDays(nowIso(), settings.followUpDays)),
              location.timezone,
              location.quiet_start_hour,
              location.quiet_end_hour,
            ).toISOString()
          : null;

      db.prepare(
        `UPDATE requests SET status = 'sent', sent_at = ?, follow_up_at = ?, updated_at = ? WHERE id = ?`,
      ).run(nowIso(), followUp, nowIso(), request.id);
      db.prepare("UPDATE tenants SET requests_this_period = requests_this_period + 1 WHERE id = ?").run(tenant.id);
      meter(db, tenant.id, "request_sent", 1, { channel: request.channel, requestId: request.id });
      audit(db, tenant.id, "worker", "request.sent", "request", request.id, { channel: request.channel, provider: transport.name });
      sent += 1;
    } catch (error) {
      const providerError = error as { retryable?: boolean; message?: string };
      const retryable = providerError.retryable !== false;
      const messageText = (providerError.message ?? "unknown provider error").slice(0, 240);
      if (retryable && attempts < config.worker.maxAttempts) {
        db.prepare("UPDATE messages SET status = 'retry', last_error = ?, next_attempt_at = ? WHERE id = ?").run(
          messageText,
          backoff(attempts),
          message.id,
        );
        db.prepare("UPDATE requests SET status = 'retry', updated_at = ? WHERE id = ?").run(nowIso(), request.id);
        retried += 1;
      } else {
        db.prepare("UPDATE messages SET status = 'dead', last_error = ? WHERE id = ?").run(messageText, message.id);
        db.prepare("UPDATE requests SET status = ? , reasons_json = ?, updated_at = ? WHERE id = ?").run(
          request.follow_up_sent_at ? "sent" : "failed",
          JSON.stringify(["delivery_failed"]),
          nowIso(),
          request.id,
        );
        audit(db, tenant.id, "worker", "request.delivery_failed", "request", request.id, {
          attempts,
          error: messageText,
        });
        dead += 1;
      }
    }
  }
  return { sent, retried, dead };
}

export function scheduleFollowUps(db: Db, config: Config, now = new Date()): number {
  const due = db
    .prepare(
      `SELECT * FROM requests WHERE status = 'sent' AND clicked_at IS NULL AND follow_up_sent_at IS NULL
       AND follow_up_at IS NOT NULL AND follow_up_at <= ? AND expires_at > ? LIMIT 100`,
    )
    .all(now.toISOString(), now.toISOString()) as RequestRow[];

  let created = 0;
  for (const request of due) {
    const tenant = getTenant(db, request.tenant_id);
    const location = getLocation(db, request.tenant_id, request.location_id);
    const customer = getCustomer(db, request.tenant_id, request.customer_id);
    if (!tenant || !location || !customer) continue;
    const address = recipient(customer, request.channel);
    if (!address || isSuppressed(db, tenant.id, request.channel, address)) {
      cancelRequest(db, request.id, "opted_out", "suppressed");
      continue;
    }
    const already = db
      .prepare("SELECT 1 AS hit FROM messages WHERE request_id = ? AND template LIKE '%followup%' LIMIT 1")
      .get(request.id);
    if (already) {
      db.prepare("UPDATE requests SET follow_up_sent_at = ? WHERE id = ?").run(nowIso(), request.id);
      continue;
    }

    const settings = tenantSettings(tenant.settings_json);
    const built = buildRequestMessage(request.channel as "sms" | "email" | "whatsapp", request.variant as "A" | "B", {
      appUrl: config.appUrl,
      token: request.token,
      firstName: displayFirstName(customer.name),
      businessName: tenant.name,
      serviceType: row<ServiceEventRow>(db.prepare("SELECT * FROM service_events WHERE id = ?").get(request.service_event_id))?.service_type,
      senderName: settings.senderName || tenant.name,
      signature: settings.signature,
      unsubscribeToken: request.token,
    });

    const body =
      request.channel === "email"
        ? `Hi ${displayFirstName(customer.name) || "there"},\n\nJust following up in case this got buried. If you have a minute, your experience helps other people choose a local business they can trust.\n\n${config.appUrl}/r/${request.token}\n\nNo need to reply to this email. Unsubscribe: ${config.appUrl}/u/${request.token}`
        : `Hi ${displayFirstName(customer.name) || "there"}, just a gentle reminder from ${tenant.name} in case this got buried: ${config.appUrl}/r/${request.token} Reply STOP to opt out.`;

    const violations = lintOutbound(body, request.channel as "sms" | "email" | "whatsapp");
    if (violations.length > 0) {
      db.prepare("UPDATE requests SET follow_up_sent_at = ?, reasons_json = ? WHERE id = ?").run(
        nowIso(),
        JSON.stringify(violations),
        request.id,
      );
      audit(db, tenant.id, "system", "followup.blocked_policy", "request", request.id, { violations });
      continue;
    }

    db.prepare(
      `INSERT INTO messages (id, tenant_id, request_id, channel, recipient, template, subject, body, provider, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    ).run(
      `msg_${randomToken(9)}`,
      tenant.id,
      request.id,
      request.channel,
      address,
      `${request.channel}_followup`,
      request.channel === "email" ? `Following up on your ${tenant.name} experience` : null,
      body,
      "pending",
      now.toISOString(),
      nowIso(),
    );
    db.prepare("UPDATE requests SET follow_up_sent_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), request.id);
    created += 1;
  }
  return created;
}

export function markClicked(db: Db, token: string, now = new Date()): { request: RequestRow; reviewUrl: string | null } | null {
  const request = row<RequestRow>(db.prepare("SELECT * FROM requests WHERE token = ?").get(token));
  if (!request) return null;
  if (!request.clicked_at && request.status !== "holdout") {
    db.prepare("UPDATE requests SET clicked_at = ?, status = CASE WHEN status = 'sent' THEN 'clicked' ELSE status END, updated_at = ? WHERE id = ?").run(
      now.toISOString(),
      nowIso(),
      request.id,
    );
    audit(db, request.tenant_id, "customer", "request.clicked", "request", request.id, {});
  }
  const location = getLocation(db, request.tenant_id, request.location_id);
  return {
    request: db.prepare("SELECT * FROM requests WHERE id = ?").get(request.id) as RequestRow,
    reviewUrl: location ? googleReviewUrl(location.place_id, location.review_url) : null,
  };
}

export function cancelRequest(db: Db, requestId: string, status: "cancelled" | "opted_out" | "expired", reason: string): void {
  const request = row<RequestRow>(db.prepare("SELECT * FROM requests WHERE id = ?").get(requestId));
  if (!request) return;
  db.prepare("UPDATE requests SET status = ?, updated_at = ?, reasons_json = ? WHERE id = ?").run(
    status,
    nowIso(),
    JSON.stringify([reason]),
    requestId,
  );
  db.prepare("UPDATE messages SET status = 'cancelled' WHERE request_id = ? AND status IN ('pending','retry','sending')").run(
    requestId,
  );
  audit(db, request.tenant_id, "system", `request.${status}`, "request", requestId, { reason });
}

export function expireRequests(db: Db, now = new Date()): number {
  const result = db
    .prepare(
      `UPDATE requests SET status = 'expired', updated_at = ?
       WHERE expires_at < ? AND status IN ('scheduled','queued','sent','clicked')`,
    )
    .run(nowIso(), now.toISOString());
  return Number(result.changes ?? 0);
}

export function optOut(
  db: Db,
  tenantId: string,
  channel: string,
  address: string,
  reason: string,
): { requests: number } {
  // An opt-out is global by address, not tenant-scoped. Otherwise a customer
  // who stops one business can be messaged by the next tenant on the instance.
  suppress(db, tenantId, channel, address, reason, "global");
  const normalised = channel === "email" ? normaliseEmail(address) : normalisePhone(address);
  const tenantIds = new Set<string>([tenantId, ...tenantsForAddress(db, channel, address)]);
  let cancelled = 0;
  for (const id of tenantIds) {
    const customers = db
      .prepare(`SELECT * FROM customers WHERE tenant_id = ? AND (${channel === "email" ? "email" : "phone"} = ?)`)
      .all(id, normalised ?? address) as CustomerRow[];
    for (const customer of customers) {
      recordConsent(db, id, customer.id, {
        channel,
        status: "withdrawn",
        basis: "opt_out",
        source: "opt_out",
      });
      const open = db
        .prepare("SELECT id FROM requests WHERE tenant_id = ? AND customer_id = ? AND status IN ('scheduled','queued','sent','clicked')")
        .all(id, customer.id) as { id: string }[];
      for (const request of open) {
        cancelRequest(db, request.id, "opted_out", reason);
        cancelled += 1;
      }
    }
    audit(db, id, "customer", "opt_out", "address", addressHash(channel, address), { channel, reason });
  }
  return { requests: cancelled };
}

export function tenantsForAddress(db: Db, channel: string, address: string): string[] {
  const normalised = channel === "email" ? normaliseEmail(address) : normalisePhone(address);
  if (!normalised) return [];
  const rows = db
    .prepare(`SELECT DISTINCT tenant_id FROM customers WHERE ${channel === "email" ? "email" : "phone"} = ?`)
    .all(normalised) as { tenant_id: string }[];
  return rows.map((r) => r.tenant_id);
}

export function variantFor(tenantId: string, key: string): "A" | "B" {
  return bucket(tenantId, `${key}:variant`) % 2 === 1 ? "B" : "A";
}
