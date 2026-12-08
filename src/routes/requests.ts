import type { App } from "../http/app.ts";
import { html, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { badge, fmtDate, layout } from "../http/views.ts";
import type { RequestRow } from "../types.ts";
import { escapeHtml } from "../util.ts";

export function registerRequestsPage(add: AddRoute, app: App): void {
  const { db } = app;

  add("GET", "/requests", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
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
}
