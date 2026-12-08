import type { Db } from "../db.ts";
import type { App } from "../http/app.ts";
import { assertWriter, requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { layout } from "../http/views.ts";
import {
  accessTokenFor,
  exchangeGoogleCode,
  googleAuthUrl,
  listGoogleAccountsWithToken,
  listGoogleLocationsWithToken,
  saveGoogleCredential,
} from "../google.ts";
import { escapeHtml, hmac, nowIso, safeEqual } from "../util.ts";

export function registerOAuth(add: AddRoute, app: App): void {
  const { db, config } = app;

  add("GET", "/oauth/google/start", async (ctx) => {
    const auth = requireAuth(ctx);
    assertWriter(auth);
    const locationId = ctx.url.searchParams.get("locationId") ?? "";
    if (!locationId) throw new HttpError(400, "location_required");
    app.locationOf(auth, locationId);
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
      tenantId: tenantId!,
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
    app.locationOf(auth, locationId);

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
    app.locationOf(auth, locationId);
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
}

function applyGoogleLocation(
  db: Db,
  tenantId: string,
  locationId: string,
  location: { name: string; metadata?: { placeId?: string; newReviewUri?: string } },
): void {
  db.prepare(
    "UPDATE locations SET google_location_name = ?, place_id = COALESCE(NULLIF(?, ''), place_id), review_url = COALESCE(NULLIF(?, ''), review_url), updated_at = ? WHERE id = ? AND tenant_id = ?",
  ).run(location.name, location.metadata?.placeId ?? "", location.metadata?.newReviewUri ?? "", nowIso(), locationId, tenantId);
}
