import type { App } from "../http/app.ts";
import { requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { badge, fmtDate, layout } from "../http/views.ts";
import { acknowledgeComplaint, resolveComplaint } from "../complaints.ts";
import { escapeHtml } from "../util.ts";

export function registerComplaints(add: AddRoute, app: App): void {
  const { db } = app;

  add("GET", "/complaints", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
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
}
