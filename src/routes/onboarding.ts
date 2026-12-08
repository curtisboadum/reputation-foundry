import type { App } from "../http/app.ts";
import { html, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { layout } from "../http/views.ts";
import type { LocationRow } from "../types.ts";
import { escapeHtml, nowIso } from "../util.ts";

export function registerOnboarding(add: AddRoute, app: App): void {
  const { db, config } = app;

  add("GET", "/onboarding", async ({ res, auth }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
    const locations = db.prepare("SELECT * FROM locations WHERE tenant_id = ?").get(tenant.id);
    const body = `<h1>Onboarding</h1><p class="lede">Four steps, no sales call.</p>
      <div class="card"><h2 style="margin-top:0">1. Add your location</h2><p class="small">A place ID is enough to build the Google review link. ${locations ? "Done." : `<a href="/locations">Add a location</a>.`}</p></div>
      <div class="card" style="margin-top:12px"><h2 style="margin-top:0">2. Turn on Google sync</h2><p class="small">${locations ? `<a href="/locations">Connect Google</a> after Google approves the project. Collection works without it; replies and sync do not.` : "Add a location first."}</p></div>
      <div class="card" style="margin-top:12px"><h2 style="margin-top:0">3. Send a job event</h2><p class="small">Point your booking system at <code>POST /api/v1/service-events</code>. The payload needs an external ID, a completed time, and a customer with a phone or email plus recorded consent.</p><pre>curl -X POST ${escapeHtml(config.appUrl)}/api/v1/service-events \\\\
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
}
