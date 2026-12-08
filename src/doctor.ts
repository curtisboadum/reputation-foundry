import { existsSync } from "node:fs";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { readinessSummary } from "./readiness.ts";

/**
 * Print what the deployment can and cannot prove about its live integrations.
 *
 * This is deliberately offline: it checks configuration and the local database.
 * It never claims a provider was contacted. Google approval, carrier
 * registration, template approval and a first real send still need a human and a
 * credential; the report labels those as unverified instead of guessing.
 */
function main(): void {
  const config = loadConfig();
  const readiness = readinessSummary(config);

  const database: {
    path: string;
    exists: boolean;
    schema: number | null;
    tenants: number | null;
    error?: string;
  } = { path: config.databasePath, exists: existsSync(config.databasePath), schema: null, tenants: null };

  if (database.exists) {
    try {
      const db = openDb(config.databasePath);
      const schema = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null };
      const tenants = db.prepare("SELECT COUNT(*) AS n FROM tenants").get() as { n: number };
      database.schema = schema.v ?? 0;
      database.tenants = tenants.n;
    } catch (error) {
      database.error = (error as Error).message.slice(0, 200);
    }
  }

  const report = {
    ok: readiness.ready && !database.error,
    env: config.env,
    appUrl: config.appUrl,
    database,
    readiness,
    unverified: [
      "Live provider calls (no credential is used by this check).",
      "Google Business Profile third-party API approval for the OAuth client.",
      "SMS sender ID / A2P registration and WhatsApp template approval.",
      "Stripe price objects and the registered webhook endpoint.",
    ],
    next: readiness.ready
      ? "Configuration is complete. Verify each live provider with one real request before trusting it."
      : "Set the missing variables listed in readiness.blockers, then re-run npm run doctor.",
  };

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

main();
