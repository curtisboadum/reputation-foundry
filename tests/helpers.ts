import { openDb, type Db } from "../src/db.ts";
import { testConfig, type Config } from "../src/config.ts";
import { addLocation, createApiKey, createTenant, createUser } from "../src/onboarding.ts";
import { SimulatorGoogle } from "../src/google.ts";
import { MemoryTransport } from "../src/messaging.ts";
import {
  createReviewRequest,
  findOrCreateCustomer,
  recordConsent,
  upsertServiceEvent,
} from "../src/requests.ts";
import type { WorkerDeps } from "../src/worker.ts";
import type { CustomerRow, LocationRow, TenantRow } from "../src/types.ts";
import { nowIso } from "../src/util.ts";

export type Fixture = {
  db: Db;
  config: Config;
  tenant: TenantRow;
  location: LocationRow;
  apiKey: { key: string; id: string };
  transport: MemoryTransport;
  google: SimulatorGoogle;
  deps: WorkerDeps;
};

export function makeFixture(overrides: Partial<Config> = {}, settings: Record<string, unknown> = {}): Fixture {
  const db = openDb(":memory:");
  const config = testConfig({ appUrl: "http://127.0.0.1:9999", ...overrides });
  const tenant = createTenant(db, {
    name: "Acme Plumbing",
    email: "owner@acme.test",
    password: "test-password-123",
    timezone: "Australia/Sydney",
  });
  db.prepare("UPDATE tenants SET settings_json = ? WHERE id = ?").run(
    JSON.stringify({
      requestDelayMinutes: 1,
      followUpDays: 5,
      cooldownDays: 180,
      maxAgeDays: 14,
      holdoutPercent: 0,
      abTest: true,
      autoPublishReplies: false,
      allowEmailExistingCustomer: true,
      ...settings,
    }),
    tenant.id,
  );
  const location = addLocation(db, tenant.id, {
    name: "Acme Alexandria",
    placeId: "ChIJtestPlace",
    googleLocationName: "accounts/sim/locations/acme",
    timezone: "Australia/Sydney",
    quietStartHour: 0,
    quietEndHour: 24,
  });
  const apiKey = createApiKey(db, config, tenant.id, "test");
  const transport = new MemoryTransport("memory");
  const google = new SimulatorGoogle();
  const deps: WorkerDeps = { db, config, transport, google };
  return {
    db,
    config,
    tenant: db.prepare("SELECT * FROM tenants WHERE id = ?").get(tenant.id) as TenantRow,
    location,
    apiKey,
    transport,
    google,
    deps,
  };
}

export function secondTenant(db: Db, config: Config): { tenant: TenantRow; location: LocationRow; apiKey: string } {
  const tenant = createTenant(db, {
    name: "Other Co",
    email: "owner@other.test",
    password: "other-password-123",
    timezone: "Australia/Sydney",
  });
  const location = addLocation(db, tenant.id, {
    name: "Other Location",
    placeId: "ChIJother",
    googleLocationName: "accounts/sim/locations/other",
    timezone: "Australia/Sydney",
  });
  return { tenant, location, apiKey: createApiKey(db, config, tenant.id, "other").key };
}

export function addCustomer(
  fixture: Fixture,
  input: { name: string; phone?: string; email?: string; channels?: ("sms" | "email" | "whatsapp")[] },
): CustomerRow {
  const customer = findOrCreateCustomer(fixture.db, fixture.tenant.id, {
    name: input.name,
    phone: input.phone ?? null,
    email: input.email ?? null,
  });
  for (const channel of input.channels ?? ["sms"]) {
    recordConsent(fixture.db, fixture.tenant.id, customer.id, {
      channel,
      status: "granted",
      basis: "express",
      source: "test",
    });
  }
  return customer;
}

export function addJob(
  fixture: Fixture,
  customer: CustomerRow,
  input: { externalId: string; completedAt?: string; serviceType?: string; locationId?: string } = { externalId: `job-${Math.random()}` },
): { eventId: string; requestId: string | null; blockers: string[] } {
  const event = upsertServiceEvent(fixture.db, fixture.tenant.id, {
    locationId: input.locationId ?? fixture.location.id,
    customerId: customer.id,
    externalId: input.externalId,
    completedAt: input.completedAt ?? new Date(Date.now() - 3_600_000).toISOString(),
    serviceType: input.serviceType ?? "blocked drain",
  });
  const request = createReviewRequest(fixture.db, fixture.config, {
    tenantId: fixture.tenant.id,
    locationId: input.locationId ?? fixture.location.id,
    customerId: customer.id,
    serviceEventId: event.event.id,
  });
  return { eventId: event.event.id, requestId: request.request?.id ?? null, blockers: request.blockers };
}

export function insertReview(
  fixture: Fixture,
  input: {
    id?: string;
    googleId?: string;
    name?: string;
    rating?: number;
    comment?: string | null;
    createTime?: string;
    replyState?: string;
    replyText?: string | null;
  },
): string {
  const id = input.id ?? `rev_test_${Math.random().toString(16).slice(2)}`;
  fixture.db
    .prepare(
      `INSERT INTO reviews (id, tenant_id, location_id, google_review_id, reviewer_name, rating, comment,
        google_create_time, google_update_time, first_seen_at, last_synced_at, sentiment, sentiment_score,
        topics_json, reply_state, reply_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'neutral', 0, '[]', ?, ?)`,
    )
    .run(
      id,
      fixture.tenant.id,
      fixture.location.id,
      input.googleId ?? id,
      input.name ?? "Test Reviewer",
      input.rating ?? 5,
      input.comment ?? "Great service",
      input.createTime ?? nowIso(),
      input.createTime ?? nowIso(),
      nowIso(),
      nowIso(),
      input.replyState ?? "none",
      input.replyText ?? null,
    );
  return id;
}

export function userFor(fixture: Fixture, email = "owner@acme.test"): { id: string } {
  const existing = fixture.db.prepare("SELECT id FROM users WHERE tenant_id = ? AND email = ?").get(fixture.tenant.id, email) as
    | { id: string }
    | undefined;
  return existing ?? createUser(fixture.db, fixture.tenant.id, email, "test-password-123");
}
