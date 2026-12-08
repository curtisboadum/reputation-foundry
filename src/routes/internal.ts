import type { App } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import { json, send } from "../http/respond.ts";
import { renderMetrics } from "../http/metrics.ts";
import type { AddRoute } from "../http/types.ts";
import { tick } from "../worker.ts";
import { safeEqual } from "../util.ts";

export function registerInternal(add: AddRoute, app: App): void {
  const { db, config, deps } = app;

  add("POST", "/internal/tick", async (ctx) => {
    const supplied = String(ctx.req.headers["x-admin-token"] ?? "");
    if (!config.adminToken || !safeEqual(supplied, config.adminToken)) throw new HttpError(401, "invalid_admin_token");
    const report = await tick(deps, new Date(), { forceSync: true });
    json(ctx.res, 200, report);
  });

  add("GET", "/metrics", async (ctx) => {
    const supplied = String(ctx.req.headers["x-admin-token"] ?? "");
    if (!config.adminToken || !safeEqual(supplied, config.adminToken)) throw new HttpError(401, "invalid_admin_token");
    const tenants = db.prepare("SELECT COUNT(*) AS n FROM tenants").get() as { n: number };
    const reviews = db.prepare("SELECT COUNT(*) AS n FROM reviews").get() as { n: number };
    const open = db.prepare("SELECT COUNT(*) AS n FROM complaints WHERE status IN ('open','acknowledged','escalated')").get() as { n: number };
    send(
      ctx.res,
      200,
      "text/plain; version=0.0.4",
      renderMetrics({ tenants: tenants.n, reviews: reviews.n, openComplaints: open.n }),
    );
  });
}
