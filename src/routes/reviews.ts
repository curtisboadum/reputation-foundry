import type { App } from "../http/app.ts";
import { requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { layout, reviewCard } from "../http/views.ts";
import { setReplyDraft } from "../google.ts";
import type { ReviewRow } from "../types.ts";

export function registerReviews(add: AddRoute, app: App): void {
  const { db } = app;

  add("GET", "/reviews", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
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
    const tenant = app.tenantOf(auth);
    const form = parseForm(ctx.raw);
    const text = formValue(form, "text", 900);
    const action = formValue(form, "action", 20) || "draft";
    const state = action === "approve" ? "approved" : "draft";
    const result = setReplyDraft(db, tenant.id, ctx.params.id!, text, state, auth.actor);
    if (!result.ok) throw new HttpError(422, result.violations.join(", "));
    redirect(ctx.res, "/reviews", 303);
  });
}
