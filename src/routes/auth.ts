import type { App } from "../http/app.ts";
import { createSession, requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { rateLimit } from "../http/rate-limit.ts";
import { formValue, html, parseForm, redirect, sessionCookie } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { authLayout } from "../http/views.ts";
import { audit } from "../db.ts";
import { createTenant } from "../onboarding.ts";
import { escapeHtml, sha256, verifyPassword } from "../util.ts";

export function registerAuth(add: AddRoute, app: App): void {
  const { db, config } = app;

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
    const limit = rateLimit(db, `login:${ip}`, 10, 900);
    if (!limit.allowed) throw new HttpError(429, "too_many_attempts");
    const form = parseForm(raw);
    const email = formValue(form, "email", 254).toLowerCase();
    const password = formValue(form, "password", 200);
    const user = db
      .prepare("SELECT u.* FROM users u WHERE u.email = ? ORDER BY u.created_at LIMIT 1")
      .get(email) as { id: string; tenant_id: string; password_hash: string } | undefined;
    if (!user || !(await verifyPassword(password, user.password_hash))) {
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
    const value = ctx.req.headers.cookie
      ?.split(";")
      .map((piece) => piece.trim().split("="))
      .find(([key]) => key === "rf_session");
    if (value) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(decodeURIComponent(value.slice(1).join("="))));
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
}
