import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openDb } from "./db.ts";
import { loadConfig } from "./config.ts";
import { createTransport } from "./messaging.ts";
import { createGoogleGateway, syncLocation } from "./google.ts";
import { addLocation, createApiKey, createTenant, seedDemo } from "./onboarding.ts";
import { tick } from "./worker.ts";
import { costTable } from "./costs.ts";
import { PLANS, planFor } from "./plans.ts";
import { findOrCreateCustomer, recordConsent, upsertServiceEvent, createReviewRequest } from "./requests.ts";
import type { LocationRow } from "./types.ts";

const [command, ...args] = process.argv.slice(2);

function flag(name: string, fallback = ""): string {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && args[index + 1]) return args[index + 1]!;
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
}

function open() {
  const config = loadConfig();
  mkdirSync(dirname(config.databasePath), { recursive: true });
  return { config, db: openDb(config.databasePath) };
}

function print(value: unknown): void {
  console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
}

switch (command) {
  case "migrate": {
    const { config, db } = open();
    const version = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    print({ ok: true, database: config.databasePath, schema: version.v });
    break;
  }

  case "seed": {
    const { config, db } = open();
    const seed = seedDemo(db, config);
    print({
      ok: true,
      tenantId: seed.tenant.id,
      locationId: seed.location.id,
      apiKey: seed.apiKey,
      login: { email: seed.email, password: seed.password },
      next: "npm run worker  # then open http://localhost:8787",
    });
    break;
  }

  case "onboard": {
    const { config, db } = open();
    const name = flag("name");
    const email = flag("email");
    const password = flag("password");
    const plan = flag("plan", "trial");
    const timezone = flag("timezone", "Australia/Sydney");
    const placeId = flag("place-id");
    const reviewUrl = flag("review-url");
    if (!name || !email || !password) {
      print("Usage: npm run onboard -- --name \"Acme Plumbing\" --email owner@acme.com --password 'at-least-10-chars' [--plan starter] [--place-id ChIJ...] [--timezone Australia/Sydney]");
      process.exit(1);
    }
    if (!PLANS[plan]) throw new Error(`Unknown plan: ${plan}`);
    const tenant = createTenant(db, { name, email, password, timezone, plan });
    const location = addLocation(db, tenant.id, { name, timezone, placeId: placeId || null, reviewUrl: reviewUrl || null });
    const key = createApiKey(db, config, tenant.id, "onboarding");
    print({
      ok: true,
      tenantId: tenant.id,
      locationId: location.id,
      plan,
      priceCents: planFor(plan).priceCents,
      apiKey: key.key,
      next: `POST ${config.appUrl}/api/v1/service-events with Authorization: Bearer <apiKey>`,
    });
    break;
  }

  case "tick": {
    const { config, db } = open();
    const report = await tick(
      { db, config, transport: createTransport(config), google: createGoogleGateway(db, config) },
      new Date(),
      { forceSync: true },
    );
    print(report);
    break;
  }

  case "sync": {
    const { config, db } = open();
    const locationId = flag("location");
    if (!locationId) throw new Error("--location is required");
    const location = db.prepare("SELECT * FROM locations WHERE id = ?").get(locationId) as LocationRow | undefined;
    if (!location) throw new Error("location_not_found");
    const result = await syncLocation(db, createGoogleGateway(db, config), location);
    print(result);
    break;
  }

  case "demo-event": {
    const { config, db } = open();
    const tenant = db.prepare("SELECT * FROM tenants ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
    if (!tenant) throw new Error("no_tenant: run seed first");
    const location = db.prepare("SELECT * FROM locations WHERE tenant_id = ? LIMIT 1").get(tenant.id) as LocationRow;
    const customer = findOrCreateCustomer(db, tenant.id, { name: "Test Customer", phone: "0400 000 000" });
    recordConsent(db, tenant.id, customer.id, { channel: "sms", status: "granted", basis: "express", source: "cli" });
    const event = upsertServiceEvent(db, tenant.id, {
      locationId: location.id,
      customerId: customer.id,
      externalId: `cli-${Date.now()}`,
      completedAt: new Date(Date.now() - 4 * 3_600_000).toISOString(),
      serviceType: "service call",
    });
    const request = createReviewRequest(db, config, {
      tenantId: tenant.id,
      locationId: location.id,
      customerId: customer.id,
      serviceEventId: event.event.id,
    });
    print(request);
    break;
  }

  case "backup": {
    const { config, db } = open();
    const out = flag("out", `${config.databasePath}.${Date.now()}.bak`);
    mkdirSync(dirname(out), { recursive: true });
    db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`);
    print({ ok: true, database: config.databasePath, backup: out });
    break;
  }

  case "costs": {
    print(costTable());
    break;
  }

  default:
    print(`Commands: migrate | seed | onboard | tick | sync | demo-event | backup | costs`);
}
