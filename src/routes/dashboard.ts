import type { App } from "../http/app.ts";
import { html, json, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { badge, fmtDate, layout, reviewCard } from "../http/views.ts";
import { summary } from "../reporting.ts";
import type { ReviewRow } from "../types.ts";
import { addDays, escapeHtml, nowIso } from "../util.ts";

export function registerDashboard(add: AddRoute, app: App): void {
  const { db } = app;

  add("GET", "/", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    if (auth.kind === "api") return json(res, 200, { ok: true });
    const tenant = app.tenantOf(auth);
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
}
