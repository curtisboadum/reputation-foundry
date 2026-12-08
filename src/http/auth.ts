import type { IncomingMessage } from "node:http";
import type { Db } from "../db.ts";
import type { Config } from "../config.ts";
import { addDays, nowIso, safeEqual, sha256, token } from "../util.ts";
import { HttpError } from "./errors.ts";
import { cookieValue, parseForm, SESSION_COOKIE } from "./respond.ts";
import type { Auth, Ctx } from "./types.ts";

export function authenticate(db: Db, config: Config, req: IncomingMessage): Auth | null {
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

export function createSession(db: Db, tenantId: string, userId: string): { token: string; csrf: string; id: string } {
  const value = token(32);
  const csrf = token(24);
  const id = `ses_${token(9)}`;
  db.prepare(
    "INSERT INTO sessions (id, user_id, tenant_id, token_hash, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, userId, tenantId, sha256(value), csrf, addDays(nowIso(), 7), nowIso());
  return { token: value, csrf, id };
}

export function requireAuth(ctx: Ctx): Auth {
  if (!ctx.auth) throw new HttpError(401, "authentication_required");
  return ctx.auth;
}

export function requireWrite(ctx: Ctx, auth: Auth): void {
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

export function assertWriter(auth: Auth): void {
  if (auth.role === "viewer") throw new HttpError(403, "read_only_role");
}
