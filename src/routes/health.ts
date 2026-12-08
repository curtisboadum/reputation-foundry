import type { App } from "../http/app.ts";
import { json } from "../http/respond.ts";
import { metrics } from "../http/metrics.ts";
import type { AddRoute } from "../http/types.ts";
import { readinessSummary } from "../readiness.ts";

export function registerHealth(add: AddRoute, app: App): void {
  add("GET", "/healthz", async ({ res }) =>
    json(res, 200, { ok: true, uptime: Math.round((Date.now() - metrics.startedAt) / 1000) }),
  );

  add("GET", "/readyz", async ({ res }) => {
    try {
      app.db.prepare("SELECT 1").get();
      const readiness = readinessSummary(app.config);
      json(res, readiness.ready ? 200 : 503, {
        ok: readiness.ready,
        db: true,
        google: app.config.google.mode,
        sms: app.config.sms.mode,
        email: app.config.email.mode,
        readiness,
      });
    } catch {
      json(res, 503, { ok: false, db: false });
    }
  });
}
