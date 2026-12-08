import type { IncomingMessage, ServerResponse } from "node:http";
import type { Ctx } from "./types.ts";
import { HttpError } from "./errors.ts";

export const SESSION_COOKIE = "rf_session";

export function securityHeaders(res: ServerResponse): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
}

export function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

export function json(res: ServerResponse, status: number, value: unknown): void {
  send(res, status, "application/json; charset=utf-8", JSON.stringify(value, null, 2));
}

export function html(res: ServerResponse, status: number, body: string): void {
  send(res, status, "text/html; charset=utf-8", body);
}

export function redirect(res: ServerResponse, location: string, status = 302): void {
  res.writeHead(status, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

export function cookieValue(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const piece of header.split(";")) {
    const [key, ...rest] = piece.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

export function sessionCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function parseForm(raw: string): URLSearchParams {
  return new URLSearchParams(raw);
}

export function formValue(body: URLSearchParams, key: string, max = 500): string {
  return (body.get(key) ?? "").trim().slice(0, max);
}

export function jsonBody<T>(ctx: Ctx): T {
  const type = ctx.req.headers["content-type"] ?? "";
  if (!String(type).includes("application/json")) throw new HttpError(415, "json_required");
  try {
    return JSON.parse(ctx.raw || "{}") as T;
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

export function clientIp(req: IncomingMessage): string {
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
