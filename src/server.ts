import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import QRCode from "qrcode";
import type { Db } from "./db.ts";
import { audit, openDb } from "./db.ts";
import { loadConfig, type Config } from "./config.ts";
import { buildRequestMessage, createTransport, googleReviewUrl, type Transport } from "./messaging.ts";
import type { GoogleGateway } from "./google.ts";
import {
  accessTokenFor,
  createGoogleGateway,
  exchangeGoogleCode,
  googleAuthUrl,
  listGoogleLocationsWithToken,
  listGoogleAccountsWithToken,
  saveGoogleCredential,
  setReplyDraft,
  purgeGoogleContent,
} from "./google.ts";
import {
  cancelRequest,
  createReviewRequest,
  findOrCreateCustomer,
  getLocation,
  getTenant,
  markClicked,
  optOut,
  recordConsent,
  tenantsForAddress,
  upsertServiceEvent,
} from "./requests.ts";
import { createComplaint, acknowledgeComplaint, resolveComplaint } from "./complaints.ts";
import { draftReply, scoreSentiment } from "./ai.ts";
import { classifyInbound, tenantSettings } from "./policy.ts";
import { PLANS } from "./plans.ts";
import { summary } from "./reporting.ts";
import { entitlementSummary, handleStripeEvent, tenantCanSend, verifyStripeSignature } from "./billing.ts";
import { addLocation, createApiKey, createTenant, createUser } from "./onboarding.ts";
import { tick, type WorkerDeps } from "./worker.ts";
import { addDays, escapeHtml, firstName, hmac, nowIso, safeEqual, sha256, token } from "./util.ts";
import type { CustomerRow, LocationRow, RequestRow, ReviewRow, TenantRow } from "./types.ts";

const MAX_BODY = 1_000_000;
const SESSION_COOKIE = "rf_session";

type Auth = {
  tenantId: string;
  actor: string;
  role: "owner" | "admin" | "viewer";
  kind: "api" | "session";
  csrf?: string;
};

type Ctx = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  raw: string;
  ip: string;
  auth: Auth | null;
};

type Handler = (ctx: Ctx) => Promise<void>;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const metrics = { requests: 0, errors: 0, sent: 0, published: 0, startedAt: Date.now() };

function securityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

function json(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value, null, 2));
}

function html(res: ServerResponse, status: number, body: string): void {
  send(res, status, "text/html; charset=utf-8", body);
}

function redirect(res: ServerResponse, location: string, status = 302): void {
  res.writeHead(status, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const piece of header.split(";")) {
    const [key, ...rest] = piece.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function sessionCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function parseForm(raw: string): URLSearchParams {
  return new URLSearchParams(raw);
}

function formValue(body: URLSearchParams, key: string, max = 500): string {
  return (body.get(key) ?? "").trim().slice(0, max);
}

function requireAuth(ctx: Ctx): Auth {
  if (!ctx.auth) throw new HttpError(401, "authentication_required");
  return ctx.auth;
}

function requireWrite(ctx: Ctx, auth: Auth): void {
  if (auth.role === "viewer") throw new HttpError(403, "read_only_role");
  if (auth.kind === "session") {
    const header = ctx.req.headers["x-csrf-token"];
    const tokenValue = Array.isArray(header) ? header[0] : header;
    const submitted = tokenValue ?? parseForm(ctx.raw).get("_csrf") ?? "";
    if (!auth.csrf || !submitted || !safeEqual(submitted, auth.csrf)) throw new HttpError(403, "csrf_failed");
    // Defence in depth for browsers that send Origin. Non-browser API clients
    // authenticate with a bearer key and never reach this branch.
    const origin = ctx.req.headers.origin;
    if (typeof origin === "string" && origin.length > 0) {
      try {
        const originHost = new URL(origin).host;
        const host = ctx.req.headers.host;
        if (host && originHost !== host) throw new HttpError(403, "bad_origin");
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(403, "bad_origin");
      }
    }
  }
}

function jsonBody<T>(ctx: Ctx): T {
  const type = ctx.req.headers["content-type"] ?? "";
  if (!String(type).includes("application/json")) throw new HttpError(415, "json_required");
  try {
    return JSON.parse(ctx.raw || "{}") as T;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

function clientIp(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    // Behind Caddy the nearest hop appends the real client address. Taking the
    // first value lets a caller prepend a fake IP and evade the rate limiter.
    const hops = forwarded.split(",").map((hop) => hop.trim()).filter(Boolean);
    const nearest = hops[hops.length - 1];
    if (nearest) return nearest;
  }
  return req.socket.remoteAddress ?? "unknown";
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function rateLimit(key: string, max: number, windowSeconds: number): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt < now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
    return true;
  }
  bucket.count += 1;
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.resetAt < now) rateBuckets.delete(k);
  }
  return bucket.count <= max;
}

function authenticate(db: Db, config: Config, req: IncomingMessage): Auth | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    const key = header.slice(7).trim();
    const parts = key.split("_");
    if (parts.length !== 3 || parts[0] !== "rf") return null;
    const [, prefix, secret] = parts;
    const record = db.prepare("SELECT * FROM api_keys WHERE prefix = ? AND revoked_at IS NULL").get(prefix) as
      | { id: string; tenant_id: string; key_hash: string; label: string }
      | undefined;
    if (!record) return null;
    if (!safeEqual(record.key_hash, sha256(`${secret}${config.apiKeyPepper}`))) return null;
    db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(nowIso(), record.id);
    return { tenantId: record.tenant_id, actor: `api:${record.label}`, role: "admin", kind: "api" };
  }

  const sessionToken = cookieValue(req, SESSION_COOKIE);
  if (!sessionToken) return null;
  const session = db
    .prepare(
      `SELECT s.*, u.email, u.role FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .get(sha256(sessionToken), nowIso()) as
    | { tenant_id: string; user_id: string; email: string; role: string; csrf_token: string }
    | undefined;
  if (!session) return null;
  return {
    tenantId: session.tenant_id,
    actor: session.email,
    role: session.role as Auth["role"],
    kind: "session",
    csrf: session.csrf_token,
  };
}

function createSession(db: Db, tenantId: string, userId: string): { token: string; csrf: string; id: string } {
  const value = token(32);
  const csrf = token(24);
  const id = `ses_${token(9)}`;
  db.prepare(
    "INSERT INTO sessions (id, user_id, tenant_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, userId, tenantId, sha256(value), csrf, addDays(nowIso(), 7), nowIso());
  return { token: value, csrf, id };
}

function assertWriter(auth: Auth): void {
  if (auth.role === "viewer") throw new HttpError(403, "read_only_role");
}

/* ------------------------------------------------------------------ UI shell */

const CSS = `
:root{color-scheme:light;--ink:#16181d;--muted:#68707d;--line:#e3e6eb;--bg:#f7f8fa;--card:#fff;--accent:#1c5d4f;--warn:#a14a12;--bad:#a12828}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
header{border-bottom:1px solid var(--line);background:var(--card)}.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
header .wrap{display:flex;gap:18px;align-items:center;height:58px}header b{font-size:15px;letter-spacing:-.01em}
nav{display:flex;gap:14px;flex-wrap:wrap}nav a{color:var(--muted);text-decoration:none;font-size:14px}nav a:hover{color:var(--ink)}
main{padding:28px 0 60px}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 4px}h2{font-size:17px;margin:26px 0 10px}
p.lede{color:var(--muted);margin:0 0 20px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}.card .n{font-size:28px;font-weight:650;letter-spacing:-.02em}
.card .l{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top;font-size:14px}th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);background:#fbfbfc}
tr:last-child td{border-bottom:0}.muted{color:var(--muted)}.small{font-size:13px}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;background:#eef1f4;color:#39404a}
.badge.good{background:#e6f3ee;color:#1c5d4f}.badge.warn{background:#fdf0e6;color:#8a4a12}.badge.bad{background:#fbeaea;color:#8f2626}
form.inline{display:inline}textarea,input,select{font:inherit;border:1px solid #cfd5dd;border-radius:7px;padding:8px 10px;width:100%;background:#fff}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 4px}button{font:inherit;border:0;border-radius:7px;padding:9px 14px;background:var(--accent);color:#fff;cursor:pointer}
button.secondary{background:#e9edf1;color:#20252c}button.danger{background:#8f2626}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.review{border:1px solid var(--line);background:var(--card);border-radius:10px;padding:16px;margin-bottom:12px}.stars{color:#b4791a;letter-spacing:2px}
code{background:#eef1f4;padding:1px 5px;border-radius:4px;font-size:13px}pre{background:#111;color:#eee;padding:14px;border-radius:8px;overflow:auto;font-size:12px}
.auth{max-width:420px;margin:60px auto}.error{background:#fbeaea;color:#8f2626;padding:10px 12px;border-radius:8px;margin-bottom:12px}
.notice{background:#e6f3ee;color:#174e42;padding:10px 12px;border-radius:8px;margin-bottom:12px}
`;

function layout(title: string, body: string, auth: Auth | null, tenantName: string): string {
  const nav =
    auth && auth.kind === "session"
      ? `<nav><a href="/">Dashboard</a><a href="/reviews">Reviews</a><a href="/requests">Requests</a><a href="/complaints">Complaints</a><a href="/locations">Locations</a><a href="/settings">Settings</a><a href="/onboarding">Onboarding</a></nav>`
      : "";
  const logout = auth && auth.kind === "session"
    ? `<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf ?? "")}"><button class="secondary" type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Reputation Foundry</title><style>${CSS}</style></head><body>
<header><div class="wrap"><b>Reputation Foundry</b>${nav}<span style="flex:1"></span><span class="muted small">${escapeHtml(tenantName)}</span>${logout}</div></header>
<main><div class="wrap">${body}</div></main></body></html>`;
}

function authLayout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Reputation Foundry</title><style>${CSS}</style></head><body>
<main><div class="wrap"><div class="auth"><h1>Reputation Foundry</h1><p class="lede">${escapeHtml(title)}</p>${body}</div></div></main></body></html>`;
}

function badge(state: string): string {
  const cls = ["published", "reviewed", "resolved", "sent", "clicked", "active"].includes(state)
    ? "good"
    : ["failed", "dead", "opted_out", "escalated", "suspended"].includes(state)
      ? "bad"
      : ["draft", "approved", "past_due", "open"].includes(state)
        ? "warn"
        : "";
  return `<span class="badge ${cls}">${escapeHtml(state.replaceAll("_", " "))}</span>`;
}

function fmtDate(value: string | null): string {
  if (!value) return "—";
  return value.replace("T", " ").slice(0, 16);
}

/* --------------------------------------------------------------- app wiring */

export function buildServer(deps: WorkerDeps, options: { startWorker?: boolean } = {}) {
  const { db, config } = deps;
  const instanceId = token(6);
  const routes: { method: string; parts: string[]; handler: Handler }[] = [];

  const add = (method: string, path: string, handler: Handler): void => {
    routes.push({ method, parts: path.split("/").filter(Boolean), handler });
  };

  const match = (method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null => {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of routes) {
      if (route.method !== method || route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length; i += 1) {
        const pattern = route.parts[i];
        if (pattern.startsWith(":")) params[pattern.slice(1)] = decodeURIComponent(parts[i]!);
        else if (pattern !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: route.handler, params };
    }
    return null;
  };

  const tenantOf = (auth: Auth): TenantRow => {
    const tenant = getTenant(db, auth.tenantId);
    if (!tenant) throw new HttpError(401, "tenant_not_found");
    return tenant;
  };

  const locationOf = (auth: Auth, locationId: string): LocationRow => {
    const location = getLocation(db, auth.tenantId, locationId);
    if (!location) throw new HttpError(404, "location_not_found");
    return location;
  };

  /* --------------------------------------------------------------- health */

  add("GET", "/healthz", async ({ res }) => json(res, 200, { ok: true, uptime: Math.round((Date.now() - metrics.startedAt) / 1000) }));

  add("GET", "/readyz", async ({ res }) => {
    try {
      db.prepare("SELECT 1").get();
      json(res, 200, { ok: true, db: true, google: config.google.mode, sms: config.sms.mode, email: config.email.mode });
    } catch {
      json(res, 503, { ok: false, db: false });
    }
  });

  /* ---------------------------------------------------------------- login */

  add("GET", "/login", async ({ res, url, auth }) => {
    if (auth?.kind === "session") return redirect(res, "/");
    const error = url.searchParams.get("error");
    html(
      res,
      200,
      authLayout(
        "Sign in",
        `${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
        <form method="post" action="/login">
          <label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
          <label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
          <div style="margin-top:14px"><button type="submit">Sign in</button></div>
        </form>
        <p class="small muted" style="margin-top:16px">New deployment? <a href="/setup">Create the first account</a>.</p>`,
      ),
    );
  });

  add("POST", "/login", async ({ res, raw, ip }) => {
    if (!rateLimit(`login:${ip}`, 10, 900)) throw new HttpError(429, "too_many_attempts");
    const form = parseForm(raw);
    const email = formValue(form, "email", 254).toLowerCase();
    const password = formValue(form, "password", 200);
    const user = db
      .prepare("SELECT u.* FROM users u WHERE u.email = ? ORDER BY u.created_at LIMIT 1")
      .get(email) as { id: string; tenant_id: string; password_hash: string } | undefined;
    if (!user || !(await import("./util.ts")).verifyPassword(password, user.password_hash)) {
      return redirect(res, "/login?error=Invalid%20email%20or%20password", 303);
    }
    const session = createSession(db, user.tenant_id, user.id);
    res.setHeader("Set-Cookie", sessionCookie(session.token, 7 * 86400, config.env === "production"));
    audit(db, user.tenant_id, email, "auth.login", "user", user.id);
    redirect(res, "/");
  });

  add("POST", "/logout", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const value = cookieValue(ctx.req, SESSION_COOKIE);
    if (value) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(value));
    ctx.res.setHeader("Set-Cookie", sessionCookie("", 0, config.env === "production"));
    redirect(ctx.res, "/login", 303);
  });

  add("GET", "/setup", async ({ res }) => {
    const count = db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    if (count.n > 0) return redirect(res, "/login");
    html(
      res,
      200,
      authLayout(
        "Create your workspace",
        `<form method="post" action="/setup">
          <label for="business">Business name</label><input id="business" name="business" required maxlength="120">
          <label for="email">Owner email</label><input id="email" name="email" type="email" required>
          <label for="password">Password (10+ characters)</label><input id="password" name="password" type="password" minlength="10" required>
          <label for="timezone">Timezone</label><input id="timezone" name="timezone" value="Australia/Sydney">
          <div style="margin-top:14px"><button type="submit">Create workspace</button></div>
        </form>`,
      ),
    );
  });

  add("POST", "/setup", async ({ res, raw }) => {
    const count = db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number };
    if (count.n > 0) throw new HttpError(403, "setup_closed");
    const form = parseForm(raw);
    const business = formValue(form, "business", 120);
    const email = formValue(form, "email", 254);
    const password = formValue(form, "password", 200);
    const timezone = formValue(form, "timezone", 64) || "Australia/Sydney";
    if (!business || !email || password.length < 10) return redirect(res, "/setup?error=Check%20your%20details", 303);
    try {
      const tenant = createTenant(db, { name: business, email, password, timezone, plan: "trial" });
      const user = db.prepare("SELECT id FROM users WHERE tenant_id = ? AND email = ?").get(tenant.id, email.toLowerCase()) as { id: string };
      const session = createSession(db, tenant.id, user.id);
      res.setHeader("Set-Cookie", sessionCookie(session.token, 7 * 86400, config.env === "production"));
      redirect(res, "/onboarding");
    } catch {
      redirect(res, "/setup?error=Could%20not%20create%20account", 303);
    }
  });

  /* ----------------------------------------------------------- dashboard */

  add("GET", "/", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    if (auth.kind === "api") return json(res, 200, { ok: true });
    const tenant = tenantOf(auth);
    const to = addDays(nowIso(), 1);
    const from = addDays(nowIso(), -30);
    const report = summary(db, tenant, from, to);
    const reviews = db
      .prepare("SELECT * FROM reviews WHERE tenant_id = ? ORDER BY first_seen_at DESC LIMIT 8")
      .all(tenant.id) as ReviewRow[];
    const complaints = db
      .prepare("SELECT * FROM complaints WHERE tenant_id = ? AND status IN ('open','acknowledged','escalated') ORDER BY sla_due_at LIMIT 6")
      .all(tenant.id) as { id: string; severity: string; summary: string; sla_due_at: string | null; status: string }[];
    const e = report.experiment;
    const lift = e.test.significant
      ? `${(e.test.lift * 100).toFixed(1)} pts (p=${e.test.pValue.toFixed(3)})`
      : "Not enough data yet";
    const body = `
      <h1>${escapeHtml(tenant.name)}</h1><p class="lede">Last 30 days · ${escapeHtml(tenant.plan)} plan</p>
      <div class="grid">
        <div class="card"><div class="l">Requests sent</div><div class="n">${report.funnel.sent}</div><div class="small muted">${report.funnel.holdout} in holdout</div></div>
        <div class="card"><div class="l">Click-through</div><div class="n">${(report.funnel.clickThrough.rate * 100).toFixed(1)}%</div><div class="small muted">${report.funnel.clicked} of ${report.funnel.sent}</div></div>
        <div class="card"><div class="l">New reviews</div><div class="n">${report.reviews.new}</div><div class="small muted">${report.reviews.averageRating ?? "—"} avg rating</div></div>
        <div class="card"><div class="l">Holdout lift</div><div class="n">${e.test.significant ? `${(e.test.lift * 100).toFixed(1)} pts` : "—"}</div><div class="small muted">${escapeHtml(lift)}</div></div>
      </div>
      <h2>Reviews needing a reply</h2>
      ${reviews.length === 0 ? `<p class="muted">No reviews synced yet. Connect a location in <a href="/locations">Locations</a>.</p>` : reviews.map((review) => reviewCard(review, auth.csrf ?? "")).join("")}
      <h2>Open complaints</h2>
      ${complaints.length === 0 ? `<p class="muted">Nothing open.</p>` : `<table><tr><th>Severity</th><th>Summary</th><th>SLA</th><th>Status</th></tr>${complaints.map((c) => `<tr><td>${escapeHtml(c.severity)}</td><td>${escapeHtml(c.summary)}</td><td>${fmtDate(c.sla_due_at)}</td><td>${badge(c.status)}</td></tr>`).join("")}</table>`}
      <h2>How attribution works</h2>
      <p class="small muted">Click-through is exact: every request uses a tokenised link we control. Review conversion is name-matched inside a 14-day window and labelled as a heuristic. The holdout group is the causal number: ${e.treated.total} treated vs ${e.control.total} control, ${e.treated.reviews} vs ${e.control.reviews} reviews.</p>
    `;
    html(res, 200, layout("Dashboard", body, auth, tenant.name));
  });

  function reviewCard(review: ReviewRow, csrf: string): string {
    const stars = "★".repeat(review.rating) + "☆".repeat(5 - review.rating);
    const state = review.reply_state;
    const canReply = ["none", "draft", "approved"].includes(state);
    return `<div class="review">
      <div class="row"><span class="stars">${stars}</span><b>${escapeHtml(review.reviewer_name ?? "Google reviewer")}</b>
      <span class="muted small">${fmtDate(review.google_create_time)}</span><span style="flex:1"></span>${badge(state)}</div>
      <p>${escapeHtml(review.comment ?? "(rating only — review text purged under the 30-day Google content rule)")}</p>
      ${state === "published" ? `<p class="small muted"><b>Your reply:</b> ${escapeHtml(review.reply_text ?? "")}</p>` : ""}
      ${canReply ? `<form method="post" action="/admin/reviews/${review.id}/reply">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <label>Reply draft</label><textarea name="text" rows="3" maxlength="900">${escapeHtml(review.reply_text ?? "")}</textarea>
        <div class="row" style="margin-top:8px"><button name="action" value="draft" class="secondary">Save draft</button><button name="action" value="approve">Approve &amp; publish</button></div>
      </form>` : ""}
    </div>`;
  }

  /* ------------------------------------------------------------- reviews */
  add("GET", "/reviews", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const state = url.searchParams.get("state");
    const rows = db
      .prepare(
        `SELECT * FROM reviews WHERE tenant_id = ? ${state ? "AND reply_state = ?" : ""} ORDER BY first_seen_at DESC LIMIT 100`,
      )
      .all(...(state ? [tenant.id, state] : [tenant.id])) as ReviewRow[];
    const body = `<h1>Reviews</h1><p class="lede">Synced from Google. Reply approval is recorded; auto-publish only runs when the tenant has enabled it.</p>
      <div class="row" style="margin-bottom:14px"><a href="/reviews">All</a><a href="/reviews?state=draft">Drafts</a><a href="/reviews?state=approved">Approved</a><a href="/reviews?state=published">Published</a></div>
      ${rows.length === 0 ? `<p class="muted">No reviews yet.</p>` : rows.map((r) => reviewCard(r, auth.csrf ?? "")).join("")}`;
    html(res, 200, layout("Reviews", body, auth, tenant.name));
  });

  add("POST", "/admin/reviews/:id/reply", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const tenant = tenantOf(auth);
    const form = parseForm(ctx.raw);
    const text = formValue(form, "text", 900);
    const action = formValue(form, "action", 20) || "draft";
    const state = action === "approve" ? "approved" : "draft";
    const result = setReplyDraft(db, tenant.id, ctx.params.id!, text, state, auth.actor);
    if (!result.ok) throw new HttpError(422, result.violations.join(", "));
    redirect(ctx.res, "/reviews", 303);
  });

  /* ------------------------------------------------------------ requests */
  add("GET", "/requests", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const rows = db
      .prepare(
        `SELECT r.*, c.name AS customer_name, l.name AS location_name FROM requests r
         JOIN customers c ON c.id = r.customer_id JOIN locations l ON l.id = r.location_id
         WHERE r.tenant_id = ? ORDER BY r.created_at DESC LIMIT 100`,
      )
      .all(tenant.id) as (RequestRow & { customer_name: string; location_name: string })[];
    const body = `<h1>Requests</h1><p class="lede">Every request, including the holdout group that receives nothing.</p>
      <table><tr><th>Customer</th><th>Location</th><th>Channel</th><th>Status</th><th>Scheduled</th><th>Sent</th><th>Clicked</th></tr>
      ${rows.map((r) => `<tr><td>${escapeHtml(r.customer_name)}</td><td>${escapeHtml(r.location_name)}</td><td>${escapeHtml(r.channel)}</td><td>${badge(r.status)}${r.holdout ? " <span class=badge>holdout</span>" : ""}</td><td>${fmtDate(r.scheduled_at)}</td><td>${fmtDate(r.sent_at)}</td><td>${fmtDate(r.clicked_at)}</td></tr>`).join("")}
      </table>`;
    html(res, 200, layout("Requests", body, auth, tenant.name));
  });

  /* ---------------------------------------------------------- complaints */
  add("GET", "/complaints", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const rows = db
      .prepare("SELECT * FROM complaints WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100")
      .all(tenant.id) as { id: string; severity: string; status: string; summary: string; sla_due_at: string | null; resolution: string | null }[];
    const csrf = auth.csrf ?? "";
    const body = `<h1>Complaints</h1><p class="lede">Public 1–2 star reviews and private feedback create a tracked SLA.</p>
      ${rows.length === 0 ? `<p class="muted">No complaints.</p>` : `<table><tr><th>Severity</th><th>Summary</th><th>SLA</th><th>Status</th><th>Action</th></tr>${rows
        .map(
          (c) => `<tr><td>${escapeHtml(c.severity)}</td><td>${escapeHtml(c.summary)}${c.resolution ? `<div class="small muted">Resolved: ${escapeHtml(c.resolution)}</div>` : ""}</td><td>${fmtDate(c.sla_due_at)}</td><td>${badge(c.status)}</td><td>
          ${["open", "acknowledged", "escalated"].includes(c.status) ? `<form method="post" action="/admin/complaints/${c.id}/acknowledge" class="inline"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><button class="secondary" type="submit">Acknowledge</button></form>
          <form method="post" action="/admin/complaints/${c.id}/resolve" style="margin-top:6px"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><input name="resolution" placeholder="What was done?" required maxlength="1000"><button type="submit">Resolve</button></form>` : "—"}</td></tr>`,
        )
        .join("")}</table>`}`;
    html(res, 200, layout("Complaints", body, auth, tenant.name));
  });

  add("POST", "/admin/complaints/:id/acknowledge", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    acknowledgeComplaint(db, auth.tenantId, ctx.params.id!, auth.actor);
    redirect(ctx.res, "/complaints", 303);
  });

  add("POST", "/admin/complaints/:id/resolve", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const resolution = formValue(parseForm(ctx.raw), "resolution", 1000);
    if (!resolveComplaint(db, auth.tenantId, ctx.params.id!, auth.actor, resolution)) {
      throw new HttpError(404, "complaint_not_found");
    }
    redirect(ctx.res, "/complaints", 303);
  });

  /* ----------------------------------------------------------- locations */
  add("GET", "/locations", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const locations = db.prepare("SELECT * FROM locations WHERE tenant_id = ? ORDER BY created_at").all(tenant.id) as LocationRow[];
    const csrf = auth.csrf ?? "";
    const notice = url.searchParams.get("connected") ? `<div class="notice">Google connection saved.</div>` : "";
    const body = `<h1>Locations</h1><p class="lede">Each location has its own review link, quiet hours and cap.</p>${notice}
      <table><tr><th>Name</th><th>Timezone</th><th>Review link</th><th>Google</th><th>QR</th></tr>
      ${locations.map((l) => `<tr><td>${escapeHtml(l.name)}<div class="small muted">${escapeHtml(l.place_id ?? "no place ID")}</div></td><td>${escapeHtml(l.timezone)}</td><td>${l.place_id || l.review_url ? `<a href="/qr/${l.id}.svg">QR</a>` : "—"}</td><td>${l.google_location_name ? badge("active") : `<a href="/oauth/google/start?locationId=${l.id}">Connect</a>${config.google.mode === "simulator" ? ` · <a href="/oauth/google/simulate?locationId=${l.id}">Simulate</a>` : ""}`}</td><td><a href="/qr/${l.id}.svg">Download SVG</a></td></tr>`).join("")}
      </table>
      <h2>Add a location</h2>
      <form method="post" action="/admin/locations">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <div class="grid"><div><label>Name</label><input name="name" required maxlength="120"></div>
        <div><label>Timezone</label><input name="timezone" value="${escapeHtml(tenant.timezone)}"></div>
        <div><label>Google place ID</label><input name="placeId" placeholder="ChIJ..."></div>
        <div><label>Or review URL</label><input name="reviewUrl" placeholder="https://g.page/r/.../review"></div></div>
        <div style="margin-top:12px"><button type="submit">Add location</button></div>
      </form>`;
    html(res, 200, layout("Locations", body, auth, tenant.name));
  });

  add("POST", "/admin/locations", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const tenant = tenantOf(auth);
    const entitlement = entitlementSummary(db, tenant);
    if (entitlement.locationsUsed >= entitlement.locationsLimit) throw new HttpError(402, "location_limit_reached");
    const form = parseForm(ctx.raw);
    const name = formValue(form, "name", 120);
    if (!name) throw new HttpError(400, "name_required");
    addLocation(db, tenant.id, {
      name,
      timezone: formValue(form, "timezone", 64) || tenant.timezone,
      placeId: formValue(form, "placeId", 200) || null,
      reviewUrl: formValue(form, "reviewUrl", 500) || null,
    });
    redirect(ctx.res, "/locations", 303);
  });

  add("GET", "/qr/:file", async (ctx) => {
    const owner = requireAuth(ctx);
    const locationId = ctx.params.file!.replace(/\.svg$/, "");
    const location = locationOf(owner, locationId);
    const url = googleReviewUrl(location.place_id, location.review_url);
    if (!url) throw new HttpError(404, "review_link_missing");
    const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 320, errorCorrectionLevel: "M" });
    send(ctx.res, 200, "image/svg+xml", svg);
  });

  /* ------------------------------------------------------------ settings */
  add("GET", "/settings", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const settings = tenantSettings(tenant.settings_json);
    const entitlement = entitlementSummary(db, tenant);
    const newKey = url.searchParams.get("key");
    const csrf = auth.csrf ?? "";
    const body = `<h1>Settings</h1><p class="lede">Behavioural defaults, measured with a holdout rather than assumed.</p>
      ${newKey ? `<div class="notice">New API key (shown once): <code>${escapeHtml(newKey)}</code></div>` : ""}
      <form method="post" action="/admin/settings">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <div class="grid">
          <div><label>Initial delay after job (minutes)</label><input name="requestDelayMinutes" type="number" min="5" max="10080" value="${settings.requestDelayMinutes}"></div>
          <div><label>Reminder delay (days)</label><input name="followUpDays" type="number" min="2" max="30" value="${settings.followUpDays}"></div>
          <div><label>Cooldown per customer (days)</label><input name="cooldownDays" type="number" min="30" max="3650" value="${settings.cooldownDays}"></div>
          <div><label>Holdout (%)</label><input name="holdoutPercent" type="number" min="0" max="30" value="${settings.holdoutPercent}"></div>
          <div><label>Sender name</label><input name="senderName" value="${escapeHtml(settings.senderName)}" maxlength="80"></div>
          <div><label>Signature</label><input name="signature" value="${escapeHtml(settings.signature)}" maxlength="200"></div>
        </div>
        <label><input type="checkbox" name="autoPublishReplies" ${settings.autoPublishReplies ? "checked" : ""} style="width:auto"> Auto-publish replies that pass the policy linter and are 4★+ with no open complaint (the change is audit-logged)</label>
        <label><input type="checkbox" name="allowEmailExistingCustomer" ${settings.allowEmailExistingCustomer ? "checked" : ""} style="width:auto"> Allow email to existing customers without an explicit marketing opt-in (jurisdiction-dependent)</label>
        <div style="margin-top:12px"><button type="submit">Save settings</button></div>
      </form>
      <h2>Plan</h2>
      <p class="small">${escapeHtml(entitlement.plan)} · ${entitlement.requestsUsed}/${entitlement.requestsLimit} requests · ${entitlement.locationsUsed}/${entitlement.locationsLimit} locations</p>
      ${config.stripe.mode === "simulator" ? `<form method="post" action="/admin/billing/simulate"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><label>Simulate plan</label><select name="plan">${Object.values(PLANS).map((p) => `<option value="${p.id}">${p.name}</option>`).join("")}</select><div style="margin-top:8px"><button type="submit">Apply</button></div></form>` : `<p class="small muted">Billing is managed by Stripe in live mode.</p>`}
      <h2>API key</h2>
      <form method="post" action="/admin/api-keys"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><label>Label</label><input name="label" value="production" maxlength="80"><div style="margin-top:8px"><button type="submit">Create key</button></div></form>
    `;
    html(res, 200, layout("Settings", body, auth, tenant.name));
  });

  add("POST", "/admin/settings", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const tenant = tenantOf(auth);
    const form = parseForm(ctx.raw);
    const current = tenantSettings(tenant.settings_json);
    const next = {
      ...current,
      requestDelayMinutes: Number(form.get("requestDelayMinutes") ?? current.requestDelayMinutes),
      followUpDays: Number(form.get("followUpDays") ?? current.followUpDays),
      cooldownDays: Number(form.get("cooldownDays") ?? current.cooldownDays),
      holdoutPercent: Number(form.get("holdoutPercent") ?? current.holdoutPercent),
      senderName: formValue(form, "senderName", 80),
      signature: formValue(form, "signature", 200),
      autoPublishReplies: form.get("autoPublishReplies") === "on",
      allowEmailExistingCustomer: form.get("allowEmailExistingCustomer") === "on",
    };
    db.prepare("UPDATE tenants SET settings_json = ? WHERE id = ?").run(JSON.stringify(tenantSettings(JSON.stringify(next))), tenant.id);
    audit(db, tenant.id, auth.actor, "settings.updated", "tenant", tenant.id, {
      autoPublishReplies: next.autoPublishReplies,
    });
    redirect(ctx.res, "/settings", 303);
  });

  add("POST", "/admin/api-keys", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const label = formValue(parseForm(ctx.raw), "label", 80) || "default";
    const key = createApiKey(db, config, auth.tenantId, label);
    redirect(ctx.res, `/settings?key=${encodeURIComponent(key.key)}`, 303);
  });

  add("POST", "/admin/billing/simulate", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    if (config.env === "production") throw new HttpError(403, "simulator_disabled");
    const plan = formValue(parseForm(ctx.raw), "plan", 20);
    if (!PLANS[plan]) throw new HttpError(400, "unknown_plan");
    db.prepare("UPDATE tenants SET plan = ?, status = 'active' WHERE id = ?").run(plan, auth.tenantId);
    audit(db, auth.tenantId, auth.actor, "billing.simulated", "tenant", auth.tenantId, { plan });
    redirect(ctx.res, "/settings", 303);
  });

  /* ---------------------------------------------------------- onboarding */
  add("GET", "/onboarding", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = tenantOf(auth);
    const locations = db.prepare("SELECT * FROM locations WHERE tenant_id = ?").get(tenant.id);
    const body = `<h1>Onboarding</h1><p class="lede">Four steps, no sales call.</p>
      <div class="card"><h2 style="margin-top:0">1. Add your location</h2><p class="small">A place ID is enough to build the Google review link. ${locations ? "Done." : `<a href="/locations">Add a location</a>.`}</p></div>
      <div class="card" style="margin-top:12px"><h2 style="margin-top:0">2. Turn on Google sync</h2><p class="small">${locations ? `<a href="/locations">Connect Google</a> after Google approves the project. Collection works without it; replies and sync do not.` : "Add a location first."}</p></div>
      <div class="card" style="margin-top:12px"><h2 style="margin-top:0">3. Send a job event</h2><p class="small">Point your booking system at <code>POST /api/v1/service-events</code>. The payload needs an external ID, a completed time, and a customer with a phone or email plus recorded consent.</p><pre>curl -X POST ${escapeHtml(config.appUrl)}/api/v1/service-events \\
  -H "Authorization: Bearer rf_..." -H "Content-Type: application/json" -d '{
    "externalId": "job-1042",
    "locationId": "${escapeHtml(locations ? (locations as LocationRow).id : "loc_...")}",
    "customer": {"name": "Sam Lee", "phone": "0412 345 678",
      "consent": {"sms": {"status": "granted", "basis": "express"}}},
    "completedAt": "${nowIso()}"
  }'</pre></div>
      <div class="card" style="margin-top:12px"><h2 style="margin-top:0">4. Watch the holdout</h2><p class="small">The dashboard compares treated customers with a 10% holdout. Ignore the raw "reviews generated" number until the holdout has data.</p></div>
    `;
    html(res, 200, layout("Onboarding", body, auth, tenant.name));
  });

  /* ------------------------------------------------------------- public */
  add("GET", "/r/:token", async ({ res, params }) => {
    const clicked = markClicked(db, params.token!);
    if (!clicked) throw new HttpError(404, "request_not_found");
    if (!clicked.reviewUrl) throw new HttpError(404, "review_link_missing");
    redirect(res, clicked.reviewUrl, 302);
  });

  add("GET", "/f/:token", async ({ res, params, url }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const location = db.prepare("SELECT * FROM locations WHERE id = ?").get(request.location_id) as LocationRow;
    const tenant = getTenant(db, request.tenant_id)!;
    const reviewUrl = googleReviewUrl(location.place_id, location.review_url);
    const thanks = url.searchParams.get("thanks");
    const body = `<h1>${escapeHtml(tenant.name)}</h1><p class="lede">${escapeHtml(location.name)}</p>
      ${thanks ? `<div class="notice">Thank you. Your feedback has been sent to the business.</div>` : ""}
      <div class="card"><p>If you have a minute, an honest Google review helps other people decide who to trust.</p>
      ${reviewUrl ? `<p><a href="/r/${encodeURIComponent(request.token)}" style="display:inline-block;background:#1c5d4f;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Leave a Google review</a></p>` : ""}
      <p class="small muted">Or send private feedback to the business — this is available to everyone, whether or not you leave a review.</p>
      <form method="post" action="/f/${encodeURIComponent(request.token)}">
        <label>How was it? (optional)</label><select name="rating"><option value="">Prefer not to say</option><option value="5">5 — excellent</option><option value="4">4 — good</option><option value="3">3 — okay</option><option value="2">2 — poor</option><option value="1">1 — bad</option></select>
        <label>Anything we should know?</label><textarea name="comment" rows="4" maxlength="2000"></textarea>
        <div style="margin-top:10px"><button type="submit">Send private feedback</button></div>
      </form></div>`;
    html(res, 200, authLayout("Share your experience", body));
  });

  add("POST", "/f/:token", async ({ res, params, raw }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const form = parseForm(raw);
    const rating = Number(formValue(form, "rating", 2)) || null;
    const comment = formValue(form, "comment", 2000);
    if (!rating && !comment) return redirect(res, `/f/${encodeURIComponent(request.token)}?thanks=1`, 303);
    db.prepare("INSERT INTO feedback (id, tenant_id, location_id, request_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      `fbk_${token(9)}`,
      request.tenant_id,
      request.location_id,
      request.id,
      rating,
      comment || null,
      nowIso(),
    );
    const sentiment = comment ? scoreSentiment(comment, rating ?? 3) : null;
    if ((rating !== null && rating <= 3) || (rating === null && sentiment?.label === "negative")) {
      createComplaint(db, {
        tenantId: request.tenant_id,
        locationId: request.location_id,
        customerId: request.customer_id,
        source: "private_feedback",
        rating,
        text: comment,
      });
    }
    audit(db, request.tenant_id, "customer", "feedback.received", "request", request.id, { rating });
    redirect(res, `/f/${encodeURIComponent(request.token)}?thanks=1`, 303);
  });

  add("GET", "/u/:token", async ({ res, params }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const tenant = getTenant(db, request.tenant_id)!;
    html(
      res,
      200,
      authLayout(
        "Unsubscribe",
        `<div class="card"><p>Stop all review requests from <b>${escapeHtml(tenant.name)}</b>?</p>
        <form method="post" action="/u/${encodeURIComponent(request.token)}"><button type="submit">Yes, stop contacting me</button></form></div>`,
      ),
    );
  });

  add("POST", "/u/:token", async ({ res, params }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(request.customer_id) as CustomerRow;
    const address = request.channel === "email" ? customer.email : customer.phone;
    if (address) optOut(db, request.tenant_id, request.channel, address, "unsubscribe_link");
    html(res, 200, authLayout("Done", `<div class="notice">You will not be contacted again by this business.</div>`));
  });

  /* ------------------------------------------------------------- OAuth */
  add("GET", "/oauth/google/start", async (ctx) => {
    const auth = requireAuth(ctx);
    assertWriter(auth);
    const locationId = ctx.url.searchParams.get("locationId") ?? "";
    if (!locationId) throw new HttpError(400, "location_required");
    locationOf(auth, locationId);
    if (config.google.mode === "simulator") return redirect(ctx.res, `/oauth/google/simulate?locationId=${encodeURIComponent(locationId)}`);
    if (!config.google.clientId) throw new HttpError(503, "google_oauth_not_configured");
    const payload = `${auth.tenantId}:${locationId}:${Date.now()}`;
    const state = `${Buffer.from(payload).toString("base64url")}.${hmac(config.sessionSecret, payload)}`;
    redirect(ctx.res, googleAuthUrl(config, state));
  });

  add("GET", "/oauth/google/callback", async (ctx) => {
    const auth = requireAuth(ctx);
    assertWriter(auth);
    const code = ctx.url.searchParams.get("code") ?? "";
    const state = ctx.url.searchParams.get("state") ?? "";
    const [encoded, signature] = state.split(".");
    if (!encoded || !signature) throw new HttpError(400, "invalid_state");
    const payload = Buffer.from(encoded, "base64url").toString("utf8");
    if (!safeEqual(hmac(config.sessionSecret, payload), signature)) throw new HttpError(400, "invalid_state");
    const [tenantId, locationId, issued] = payload.split(":");
    if (tenantId !== auth.tenantId) throw new HttpError(403, "tenant_mismatch");
    if (Date.now() - Number(issued) > 10 * 60_000) throw new HttpError(400, "state_expired");
    const tokens = await exchangeGoogleCode(config, code);
    saveGoogleCredential(db, config, {
      tenantId,
      locationId: locationId!,
      refreshToken: tokens.refresh_token ?? "",
      accessToken: tokens.access_token,
      expiresInSeconds: tokens.expires_in,
      scope: tokens.scope,
    });
    const accessToken = tokens.access_token ?? (await accessTokenFor(db, config, locationId!));
    const accounts = await listGoogleAccountsWithToken(accessToken);
    const locations = accounts[0] ? await listGoogleLocationsWithToken(accessToken, accounts[0].name) : [];
    if (locations.length === 1 && locations[0]) {
      applyGoogleLocation(db, auth.tenantId, locationId!, locations[0]);
      return redirect(ctx.res, "/locations?connected=1", 303);
    }
    const csrf = auth.csrf ?? "";
    html(
      ctx.res,
      200,
      layout(
        "Choose a Google location",
        `<h1>Choose the Google location</h1><p class="lede">We will map it to your Reputation Foundry location.</p>
        ${locations.length === 0 ? `<p class="muted">No locations returned. Check that this Google account manages a verified Business Profile.</p>` : `<table><tr><th>Title</th><th>Google resource</th><th></th></tr>${locations.map((l) => `<tr><td>${escapeHtml(l.title ?? "Untitled")}</td><td class="small">${escapeHtml(l.name)}</td><td><form method="post" action="/oauth/google/select"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="locationId" value="${escapeHtml(locationId!)}"><input type="hidden" name="googleLocationName" value="${escapeHtml(l.name)}"><input type="hidden" name="placeId" value="${escapeHtml(l.metadata?.placeId ?? "")}"><input type="hidden" name="reviewUrl" value="${escapeHtml(l.metadata?.newReviewUri ?? "")}"><button type="submit">Use this</button></form></td></tr>`).join("")}</table>`}`,
        auth,
        auth.actor,
      ),
    );
  });

  add("POST", "/oauth/google/select", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const form = parseForm(ctx.raw);
    const locationId = formValue(form, "locationId", 100);
    const googleLocationName = formValue(form, "googleLocationName", 300);
    locationOf(auth, locationId);
    db.prepare("UPDATE locations SET google_location_name = ?, place_id = COALESCE(NULLIF(?, ''), place_id), review_url = COALESCE(NULLIF(?, ''), review_url), updated_at = ? WHERE id = ? AND tenant_id = ?").run(
      googleLocationName,
      formValue(form, "placeId", 300),
      formValue(form, "reviewUrl", 600),
      nowIso(),
      locationId,
      auth.tenantId,
    );
    redirect(ctx.res, "/locations?connected=1", 303);
  });

  add("GET", "/oauth/google/simulate", async (ctx) => {
    if (config.env === "production") throw new HttpError(403, "simulator_disabled");
    const auth = requireAuth(ctx);
    assertWriter(auth);
    const locationId = ctx.url.searchParams.get("locationId") ?? "";
    locationOf(auth, locationId);
    saveGoogleCredential(db, config, {
      tenantId: auth.tenantId,
      locationId,
      refreshToken: "simulated",
      accessToken: "simulated",
      expiresInSeconds: 3600,
      accountName: "accounts/sim",
    });
    db.prepare("UPDATE locations SET google_location_name = ?, place_id = COALESCE(place_id, ?), updated_at = ? WHERE id = ?").run(
      "accounts/sim/locations/demo",
      "ChIJDemoPlaceId",
      nowIso(),
      locationId,
    );
    redirect(ctx.res, "/locations?connected=1", 303);
  });

  /* -------------------------------------------------------------- API v1 */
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
    const tenant = tenantOf(auth);
    const sending = tenantCanSend(tenant);
    if (!sending.ok) throw new HttpError(402, `account_${sending.reason}`);
    const location = locationOf(auth, body.locationId);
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
    const tenant = tenantOf(auth);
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
    const tenant = tenantOf(auth);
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
    const tenant = tenantOf(auth);
    const to = ctx.url.searchParams.get("to") ?? addDays(nowIso(), 1);
    const from = ctx.url.searchParams.get("from") ?? addDays(nowIso(), -30);
    json(ctx.res, 200, summary(db, tenant, from, to));
  });

  add("GET", "/api/v1/usage", async (ctx) => {
    const auth = requireAuth(ctx);
    const tenant = tenantOf(auth);
    json(ctx.res, 200, entitlementSummary(db, tenant));
  });

  add("GET", "/api/v1/export", async (ctx) => {
    const auth = requireAuth(ctx);
    const tenant = tenantOf(auth);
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

  /* ------------------------------------------------------------ webhooks */
  add("POST", "/webhooks/stripe", async (ctx) => {
    const signature = ctx.req.headers["stripe-signature"];
    const valid =
      config.stripe.webhookSecret.length > 0 &&
      verifyStripeSignature(ctx.raw, Array.isArray(signature) ? signature[0]! : (signature ?? null), config.stripe.webhookSecret);
    if (!valid && (config.stripe.mode === "live" || config.env === "production")) throw new HttpError(401, "invalid_signature");
    const event = JSON.parse(ctx.raw || "{}") as { id?: string; type?: string; data?: { object?: Record<string, unknown> } };
    if (!event.id || !event.type) throw new HttpError(400, "invalid_event");
    const result = handleStripeEvent(db, { id: event.id, type: event.type, data: { object: event.data?.object ?? {} } });
    json(ctx.res, 200, result);
  });

  add("POST", "/webhooks/twilio/inbound", async (ctx) => {
    const params = Object.fromEntries(parseForm(ctx.raw));
    verifyTwilio(ctx, params);
    const from = params.From ?? "";
    const body = params.Body ?? "";
    if (from && body && classifyInbound(body) === "stop") {
      for (const tenantId of tenantsForAddress(db, "sms", from)) {
        optOut(db, tenantId, "sms", from, "inbound_stop");
      }
    }
    send(ctx.res, 200, "text/xml", "<Response></Response>");
  });

  add("POST", "/webhooks/twilio/status", async (ctx) => {
    const params = Object.fromEntries(parseForm(ctx.raw));
    verifyTwilio(ctx, params);
    const sid = params.MessageSid;
    const status = (params.MessageStatus ?? "").toLowerCase();
    if (sid && ["delivered", "undelivered", "failed"].includes(status)) {
      db.prepare("UPDATE messages SET status = ?, delivered_at = ? WHERE provider_message_id = ?").run(
        status === "delivered" ? "delivered" : "failed",
        nowIso(),
        sid,
      );
    }
    send(ctx.res, 200, "text/xml", "<Response></Response>");
  });

  add("POST", "/webhooks/resend", async (ctx) => {
    if (config.email.mode === "resend" && !config.email.webhookSecret) {
      throw new HttpError(503, "webhook_not_configured");
    }
    if (config.email.webhookSecret) {
      const id = String(ctx.req.headers["svix-id"] ?? "");
      const timestamp = String(ctx.req.headers["svix-timestamp"] ?? "");
      const signatures = String(ctx.req.headers["svix-signature"] ?? "");
      const secret = config.email.webhookSecret.replace(/^whsec_/, "");
      const expected = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${timestamp}.${ctx.raw}`).digest("base64");
      const valid = signatures.split(" ").some((entry) => safeEqual(entry.split(",")[1] ?? "", expected));
      if (!valid || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new HttpError(401, "invalid_signature");
    }
    const event = JSON.parse(ctx.raw || "{}") as { type?: string; data?: { email_id?: string } };
    if (event.type === "email.delivered" && event.data?.email_id) {
      db.prepare("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE provider_message_id = ?").run(
        nowIso(),
        event.data.email_id,
      );
    }
    json(ctx.res, 200, { ok: true });
  });

  add("GET", "/webhooks/whatsapp", async (ctx) => {
    if (ctx.url.searchParams.get("hub.verify_token") !== config.whatsapp.verifyToken || !config.whatsapp.verifyToken) {
      throw new HttpError(403, "invalid_verify_token");
    }
    send(ctx.res, 200, "text/plain", ctx.url.searchParams.get("hub.challenge") ?? "");
  });

  add("POST", "/webhooks/whatsapp", async (ctx) => {
    if (config.whatsapp.mode === "meta" && !config.whatsapp.appSecret) {
      throw new HttpError(503, "webhook_not_configured");
    }
    if (config.whatsapp.appSecret) {
      const signature = String(ctx.req.headers["x-hub-signature-256"] ?? "");
      const expected = `sha256=${createHmac("sha256", config.whatsapp.appSecret).update(ctx.raw).digest("hex")}`;
      if (!safeEqual(signature, expected)) throw new HttpError(401, "invalid_signature");
    }
    const payload = JSON.parse(ctx.raw || "{}") as {
      entry?: { changes?: { value?: { messages?: { from?: string; text?: { body?: string } }[]; statuses?: { id?: string; status?: string }[] } }[] }[];
    };
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const message of change.value?.messages ?? []) {
          const from = message.from ? `+${message.from}` : "";
          const text = message.text?.body ?? "";
          if (from && classifyInbound(text) === "stop") {
            for (const tenantId of tenantsForAddress(db, "sms", from)) optOut(db, tenantId, "whatsapp", from, "inbound_stop");
          }
        }
        for (const status of change.value?.statuses ?? []) {
          if (status.id && ["delivered", "failed"].includes(status.status ?? "")) {
            db.prepare("UPDATE messages SET status = ?, delivered_at = ? WHERE provider_message_id = ?").run(
              status.status === "delivered" ? "delivered" : "failed",
              nowIso(),
              status.id,
            );
          }
        }
      }
    }
    json(ctx.res, 200, { ok: true });
  });

  add("POST", "/webhooks/google/pubsub", async (ctx) => {
    if (!config.google.pubsubToken) throw new HttpError(503, "pubsub_not_configured");
    if (!safeEqual(String(ctx.req.headers["x-webhook-token"] ?? ""), config.google.pubsubToken)) {
      throw new HttpError(401, "invalid_token");
    }
    const payload = JSON.parse(ctx.raw || "{}") as { message?: { data?: string } };
    const data = payload.message?.data ? JSON.parse(Buffer.from(payload.message.data, "base64").toString("utf8")) : {};
    const locationName = typeof data.locationName === "string" ? data.locationName : null;
    if (locationName) {
      const location = db.prepare("SELECT * FROM locations WHERE google_location_name = ?").get(locationName) as LocationRow | undefined;
      if (location) await tick(deps, new Date(), { forceSync: true });
    }
    json(ctx.res, 200, { ok: true });
  });

  function verifyTwilio(ctx: Ctx, params: Record<string, string>): void {
    // In simulator mode with no token, unsigned webhooks are allowed for local
    // testing. Live (or partially configured) Twilio must never accept them.
    if (config.sms.mode !== "twilio" && !config.sms.authToken) return;
    if (!config.sms.authToken) throw new HttpError(503, "webhook_not_configured");
    const signature = String(ctx.req.headers["x-twilio-signature"] ?? "");
    if (!signature) throw new HttpError(401, "missing_signature");
    const url = `${config.appUrl}${ctx.url.pathname}`;
    const data = Object.keys(params)
      .sort()
      .reduce((acc, key) => acc + key + params[key], url);
    const expected = createHmac("sha1", config.sms.authToken).update(data).digest("base64");
    if (!safeEqual(signature, expected)) throw new HttpError(401, "invalid_signature");
  }

  /* ------------------------------------------------------ admin internal */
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
    const body = [
      "# HELP reputation_foundry_http_requests_total HTTP requests handled.",
      "# TYPE reputation_foundry_http_requests_total counter",
      `reputation_foundry_http_requests_total ${metrics.requests}`,
      "# TYPE reputation_foundry_http_errors_total counter",
      `reputation_foundry_http_errors_total ${metrics.errors}`,
      "# TYPE reputation_foundry_tenants gauge",
      `reputation_foundry_tenants ${tenants.n}`,
      "# TYPE reputation_foundry_reviews_total gauge",
      `reputation_foundry_reviews_total ${reviews.n}`,
      "# TYPE reputation_foundry_complaints_open gauge",
      `reputation_foundry_complaints_open ${open.n}`,
      "# TYPE reputation_foundry_uptime_seconds gauge",
      `reputation_foundry_uptime_seconds ${Math.round((Date.now() - metrics.startedAt) / 1000)}`,
      "",
    ].join("\n");
    send(ctx.res, 200, "text/plain; version=0.0.4", body);
  });

  /* ------------------------------------------------------------- server */

  const server = createServer(async (req, res) => {
    const started = Date.now();
    metrics.requests += 1;
    securityHeaders(res);
    const url = new URL(req.url ?? "/", config.appUrl);
    try {
      if (!rateLimit(`http:${instanceId}:${clientIp(req)}`, config.rateLimit.max, config.rateLimit.windowSeconds)) {
        throw new HttpError(429, "rate_limited");
      }
      const matched = match(req.method ?? "GET", url.pathname);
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

function applyGoogleLocation(db: Db, tenantId: string, locationId: string, location: { name: string; metadata?: { placeId?: string; newReviewUri?: string } }): void {
  db.prepare(
    "UPDATE locations SET google_location_name = ?, place_id = COALESCE(NULLIF(?, ''), place_id), review_url = COALESCE(NULLIF(?, ''), review_url), updated_at = ? WHERE id = ? AND tenant_id = ?",
  ).run(location.name, location.metadata?.placeId ?? "", location.metadata?.newReviewUri ?? "", nowIso(), locationId, tenantId);
}

export async function start(): Promise<void> {
  const config = loadConfig();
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
