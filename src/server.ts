import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { createTransport } from "./messaging.ts";
import { createGoogleGateway } from "./google.ts";
import { makeApp } from "./http/app.ts";
import { authenticate } from "./http/auth.ts";
import { HttpError } from "./http/errors.ts";
import { metrics } from "./http/metrics.ts";
import { rateLimit } from "./http/rate-limit.ts";
import { clientIp, html, json, securityHeaders } from "./http/respond.ts";
import { Router } from "./http/router.ts";
import type { Ctx } from "./http/types.ts";
import { authLayout } from "./http/views.ts";
import { registerApi } from "./routes/api.ts";
import { registerAuth } from "./routes/auth.ts";
import { registerComplaints } from "./routes/complaints.ts";
import { registerDashboard } from "./routes/dashboard.ts";
import { registerHealth } from "./routes/health.ts";
import { registerInternal } from "./routes/internal.ts";
import { registerLocations } from "./routes/locations.ts";
import { registerOAuth } from "./routes/oauth.ts";
import { registerOnboarding } from "./routes/onboarding.ts";
import { registerPublic } from "./routes/public.ts";
import { registerRequestsPage } from "./routes/requests.ts";
import { registerReviews } from "./routes/reviews.ts";
import { registerSettings } from "./routes/settings.ts";
import { registerWebhooks } from "./routes/webhooks.ts";
import { assertLiveReadiness } from "./readiness.ts";
import { escapeHtml } from "./util.ts";
import type { WorkerDeps } from "./worker.ts";
import { tick } from "./worker.ts";

const MAX_BODY = 1_000_000;

/**
 * Build the HTTP service. Every route lives in `routes/`; this file only owns
 * the request lifecycle, the rate-limit gate and process startup.
 */
export function buildServer(deps: WorkerDeps, options: { startWorker?: boolean } = {}) {
  const { db, config } = deps;
  const app = makeApp(deps);
  const router = new Router();
  const add = (method: string, path: string, handler: (ctx: Ctx) => Promise<void>): void => router.add(method, path, handler);

  registerHealth(add, app);
  registerAuth(add, app);
  registerDashboard(add, app);
  registerReviews(add, app);
  registerRequestsPage(add, app);
  registerComplaints(add, app);
  registerLocations(add, app);
  registerSettings(add, app);
  registerOnboarding(add, app);
  registerPublic(add, app);
  registerOAuth(add, app);
  registerApi(add, app);
  registerWebhooks(add, app);
  registerInternal(add, app);

  const server = createServer(async (req, res) => {
    const started = Date.now();
    metrics.requests += 1;
    securityHeaders(res);
    const url = new URL(req.url ?? "/", config.appUrl);
    try {
      const limit = rateLimit(db, `http:${clientIp(req)}`, config.rateLimit.max, config.rateLimit.windowSeconds);
      if (!limit.allowed) throw new HttpError(429, "rate_limited");
      const matched = router.match(req.method ?? "GET", url.pathname);
      if (!matched) throw new HttpError(404, "not_found");
      let raw = "";
      if (req.method !== "GET" && req.method !== "HEAD") {
        raw = await new Promise<string>((resolve, reject) => {
          let size = 0;
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY) {
              reject(new HttpError(413, "body_too_large"));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
          req.on("error", reject);
        });
      }
      const ctx: Ctx = {
        req,
        res,
        url,
        params: matched.params,
        raw,
        ip: clientIp(req),
        auth: authenticate(db, config, req),
      };
      await matched.handler(ctx);
    } catch (error) {
      metrics.errors += 1;
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "internal_error";
      if (!(error instanceof HttpError)) {
        console.error(JSON.stringify({ level: "error", event: "request_failed", path: url.pathname, error: (error as Error).message }));
      }
      if (!res.headersSent) {
        if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/internal/")) {
          json(res, status, { error: message });
        } else {
          html(
            res,
            status,
            authLayout("Something went wrong", `<div class="error">${escapeHtml(message)}</div><p><a href="/">Back to dashboard</a></p>`),
          );
        }
      }
    } finally {
      const elapsed = Date.now() - started;
      if (elapsed > 1000) {
        console.warn(JSON.stringify({ level: "warn", event: "slow_request", path: url.pathname, ms: elapsed }));
      }
    }
  });

  if (options.startWorker !== false) {
    const timer = setInterval(() => {
      tick(deps).catch((error: unknown) =>
        console.error(JSON.stringify({ level: "error", event: "tick_crashed", error: (error as Error).message })),
      );
    }, 30_000);
    timer.unref();
  }

  return { server, db, config };
}

export async function start(): Promise<void> {
  const config = loadConfig();
  // Fail closed before accepting traffic: a "live" mode with missing
  // credentials should not boot into a half-configured state.
  assertLiveReadiness(config);
  mkdirSync(dirname(config.databasePath), { recursive: true });
  const db = openDb(config.databasePath);
  const deps: WorkerDeps = {
    db,
    config,
    transport: createTransport(config),
    google: createGoogleGateway(db, config),
  };
  const { server } = buildServer(deps);
  server.listen(config.port, () => {
    console.log(JSON.stringify({ level: "info", event: "listening", port: config.port, env: config.env }));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error: unknown) => {
    console.error(JSON.stringify({ level: "error", event: "start_failed", error: (error as Error).message }));
    process.exit(1);
  });
}
