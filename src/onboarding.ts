import { randomBytes } from "node:crypto";
import type { Db } from "./db.ts";
import { audit } from "./db.ts";
import type { Config } from "./config.ts";
import { hashPassword, nowIso, sha256, token } from "./util.ts";
import type { LocationRow, TenantRow } from "./types.ts";
import { recordConsent, findOrCreateCustomer, upsertServiceEvent, createReviewRequest } from "./requests.ts";

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || `tenant-${token(4)}`;
}

export function createTenant(
  db: Db,
  input: { name: string; timezone?: string; plan?: string; email?: string; password?: string; trialDays?: number },
): TenantRow {
  const id = `ten_${token(9)}`;
  const slug = slugify(input.name);
  const trialEnds = new Date(Date.now() + (input.trialDays ?? 14) * 86_400_000).toISOString();
  db.prepare(
    "INSERT INTO tenants (id, name, slug, plan, status, timezone, trial_ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    input.name.trim().slice(0, 120),
    `${slug}-${id.slice(-4)}`,
    input.plan ?? "trial",
    "active",
    input.timezone ?? "Australia/Sydney",
    trialEnds,
    nowIso(),
  );
  if (input.email && input.password) createUser(db, id, input.email, input.password, "owner");
  audit(db, id, "system", "tenant.created", "tenant", id, { plan: input.plan ?? "trial" });
  return db.prepare("SELECT * FROM tenants WHERE id = ?").get(id) as TenantRow;
}

export function createUser(
  db: Db,
  tenantId: string,
  email: string,
  password: string,
  role: "owner" | "admin" | "viewer" = "owner",
): { id: string } {
  const normalised = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalised)) throw new Error("invalid_email");
  if (password.length < 10) throw new Error("password_too_short");
  const id = `usr_${token(9)}`;
  db.prepare("INSERT INTO users (id, tenant_id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    tenantId,
    normalised,
    hashPassword(password),
    role,
    nowIso(),
  );
  return { id };
}

export function createApiKey(db: Db, config: Config, tenantId: string, label = "default"): { key: string; id: string } {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(24).toString("hex");
  const id = `key_${token(9)}`;
  db.prepare("INSERT INTO api_keys (id, tenant_id, label, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
    id,
    tenantId,
    label.slice(0, 80),
    prefix,
    sha256(`${secret}${config.apiKeyPepper}`),
    nowIso(),
  );
  audit(db, tenantId, "system", "api_key.created", "api_key", id, { label });
  return { key: `rf_${prefix}_${secret}`, id };
}

export function addLocation(
  db: Db,
  tenantId: string,
  input: {
    name: string;
    timezone?: string;
    placeId?: string | null;
    reviewUrl?: string | null;
    googleLocationName?: string | null;
    quietStartHour?: number;
    quietEndHour?: number;
    dailyCap?: number;
  },
): LocationRow {
  const id = `loc_${token(9)}`;
  db.prepare(
    `INSERT INTO locations (id, tenant_id, name, timezone, place_id, review_url, google_location_name, quiet_start_hour, quiet_end_hour, daily_cap, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    tenantId,
    input.name.trim().slice(0, 120),
    input.timezone ?? "Australia/Sydney",
    input.placeId ?? null,
    input.reviewUrl ?? null,
    input.googleLocationName ?? null,
    input.quietStartHour ?? 9,
    input.quietEndHour ?? 19,
    input.dailyCap ?? 50,
    nowIso(),
    nowIso(),
  );
  audit(db, tenantId, "system", "location.created", "location", id, {});
  return db.prepare("SELECT * FROM locations WHERE id = ?").get(id) as LocationRow;
}

export function seedDemo(db: Db, config: Config): {
  tenant: TenantRow;
  location: LocationRow;
  apiKey: string;
  email: string;
  password: string;
} {
  const tenant = createTenant(db, {
    name: "Demo Plumbing",
    email: "owner@demo.test",
    password: "demo-password-123",
    timezone: "Australia/Sydney",
  });
  const location = addLocation(db, tenant.id, {
    name: "Demo Plumbing Alexandria",
    placeId: "ChIJDemoPlaceId",
    googleLocationName: "accounts/sim/locations/demo",
    timezone: "Australia/Sydney",
  });
  const apiKey = createApiKey(db, config, tenant.id, "demo").key;

  const customers = [
    { name: "Sarah Mitchell", phone: "0412 345 678", email: "sarah@example.test" },
    { name: "James Nguyen", phone: "0413 456 789", email: "james@example.test" },
    { name: "Priya Shah", phone: "0414 567 890", email: "priya@example.test" },
  ];
  for (const [index, person] of customers.entries()) {
    const customer = findOrCreateCustomer(db, tenant.id, person);
    recordConsent(db, tenant.id, customer.id, {
      channel: "sms",
      status: index === 2 ? "denied" : "granted",
      basis: "express",
      source: "seed",
    });
    recordConsent(db, tenant.id, customer.id, {
      channel: "email",
      status: "existing_customer",
      basis: "existing_customer",
      source: "seed",
    });
    const event = upsertServiceEvent(db, tenant.id, {
      locationId: location.id,
      customerId: customer.id,
      externalId: `demo-job-${index + 1}`,
      completedAt: new Date(Date.now() - (index + 1) * 3 * 3_600_000).toISOString(),
      serviceType: ["blocked drain", "hot water repair", "tap replacement"][index],
      staffName: "Alex",
      amountCents: 24_000 + index * 5000,
    }).event;
    createReviewRequest(db, config, {
      tenantId: tenant.id,
      locationId: location.id,
      customerId: customer.id,
      serviceEventId: event.id,
    });
  }
  return { tenant, location, apiKey, email: "owner@demo.test", password: "demo-password-123" };
}
