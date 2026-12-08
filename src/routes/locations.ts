import QRCode from "qrcode";
import type { App } from "../http/app.ts";
import { requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect, send } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { badge, layout } from "../http/views.ts";
import { entitlementSummary } from "../billing.ts";
import { googleReviewUrl } from "../messaging.ts";
import { addLocation } from "../onboarding.ts";
import type { LocationRow } from "../types.ts";
import { escapeHtml } from "../util.ts";

export function registerLocations(add: AddRoute, app: App): void {
  const { db, config } = app;

  add("GET", "/locations", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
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
    const tenant = app.tenantOf(auth);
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
    const location = app.locationOf(owner, locationId);
    const url = googleReviewUrl(location.place_id, location.review_url);
    if (!url) throw new HttpError(404, "review_link_missing");
    const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 320, errorCorrectionLevel: "M" });
    send(ctx.res, 200, "image/svg+xml", svg);
  });
}
