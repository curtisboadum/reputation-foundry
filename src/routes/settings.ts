import type { App } from "../http/app.ts";
import { requireAuth, requireWrite } from "../http/auth.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { layout } from "../http/views.ts";
import { audit } from "../db.ts";
import { entitlementSummary } from "../billing.ts";
import { createApiKey } from "../onboarding.ts";
import { PLANS } from "../plans.ts";
import { tenantSettings } from "../policy.ts";
import { escapeHtml } from "../util.ts";

export function registerSettings(add: AddRoute, app: App): void {
  const { db, config } = app;

  add("GET", "/settings", async ({ res, auth, url }) => {
    if (!auth) return redirect(res, "/login");
    const tenant = app.tenantOf(auth);
    const settings = tenantSettings(tenant.settings_json);
    const entitlement = entitlementSummary(db, tenant);
    const newKey = url.searchParams.get("key");
    const csrf = auth.csrf ?? "";
    const body = `<h1>Settings</h1><p class="lede">Behavioural defaults, measured with a holdout rather than assumed.</p>
      ${newKey ? `<div class="notice">New API key (shown once): <code>${escapeHtml(newKey)}</code></div>` : ""}
      <form method="post" action="/admin/settings">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <div class="grid">
          <div><label>Initial delay after job (minutes)</label><input name="requestDelayMinutes" type="number" min="5" max="10080" value="${settings.requestDelayMinutes}"></div>
          <div><label>Reminder delay (days)</label><input name="followUpDays" type="number" min="2" max="30" value="${settings.followUpDays}"></div>
          <div><label>Cooldown per customer (days)</label><input name="cooldownDays" type="number" min="30" max="3650" value="${settings.cooldownDays}"></div>
          <div><label>Holdout (%)</label><input name="holdoutPercent" type="number" min="0" max="30" value="${settings.holdoutPercent}"></div>
          <div><label>Sender name</label><input name="senderName" value="${escapeHtml(settings.senderName)}" maxlength="80"></div>
          <div><label>Signature</label><input name="signature" value="${escapeHtml(settings.signature)}" maxlength="200"></div>
        </div>
        <label><input type="checkbox" name="autoPublishReplies" ${settings.autoPublishReplies ? "checked" : ""} style="width:auto"> Auto-publish replies that pass the policy linter and are 4★+ with no open complaint (the change is audit-logged)</label>
        <label><input type="checkbox" name="allowEmailExistingCustomer" ${settings.allowEmailExistingCustomer ? "checked" : ""} style="width:auto"> Allow email to existing customers without an explicit marketing opt-in (jurisdiction-dependent)</label>
        <div style="margin-top:12px"><button type="submit">Save settings</button></div>
      </form>
      <h2>Plan</h2>
      <p class="small">${escapeHtml(entitlement.plan)} · ${entitlement.requestsUsed}/${entitlement.requestsLimit} requests · ${entitlement.locationsUsed}/${entitlement.locationsLimit} locations</p>
      ${config.stripe.mode === "simulator" ? `<form method="post" action="/admin/billing/simulate"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><label>Simulate plan</label><select name="plan">${Object.values(PLANS).map((p) => `<option value="${p.id}">${p.name}</option>`).join("")}</select><div style="margin-top:8px"><button type="submit">Apply</button></div></form>` : `<p class="small muted">Billing is managed by Stripe in live mode.</p>`}
      <h2>API key</h2>
      <form method="post" action="/admin/api-keys"><input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><label>Label</label><input name="label" value="production" maxlength="80"><div style="margin-top:8px"><button type="submit">Create key</button></div></form>
    `;
    html(res, 200, layout("Settings", body, auth, tenant.name));
  });

  add("POST", "/admin/settings", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const tenant = app.tenantOf(auth);
    const form = parseForm(ctx.raw);
    const current = tenantSettings(tenant.settings_json);
    const next = {
      ...current,
      requestDelayMinutes: Number(form.get("requestDelayMinutes") ?? current.requestDelayMinutes),
      followUpDays: Number(form.get("followUpDays") ?? current.followUpDays),
      cooldownDays: Number(form.get("cooldownDays") ?? current.cooldownDays),
      holdoutPercent: Number(form.get("holdoutPercent") ?? current.holdoutPercent),
      senderName: formValue(form, "senderName", 80),
      signature: formValue(form, "signature", 200),
      autoPublishReplies: form.get("autoPublishReplies") === "on",
      allowEmailExistingCustomer: form.get("allowEmailExistingCustomer") === "on",
    };
    db.prepare("UPDATE tenants SET settings_json = ? WHERE id = ?").run(JSON.stringify(tenantSettings(JSON.stringify(next))), tenant.id);
    audit(db, tenant.id, auth.actor, "settings.updated", "tenant", tenant.id, {
      autoPublishReplies: next.autoPublishReplies,
    });
    redirect(ctx.res, "/settings", 303);
  });

  add("POST", "/admin/api-keys", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    const label = formValue(parseForm(ctx.raw), "label", 80) || "default";
    const key = createApiKey(db, config, auth.tenantId, label);
    redirect(ctx.res, `/settings?key=${encodeURIComponent(key.key)}`, 303);
  });

  add("POST", "/admin/billing/simulate", async (ctx) => {
    const auth = requireAuth(ctx);
    requireWrite(ctx, auth);
    if (config.env === "production") throw new HttpError(403, "simulator_disabled");
    const plan = formValue(parseForm(ctx.raw), "plan", 20);
    if (!PLANS[plan]) throw new HttpError(400, "unknown_plan");
    db.prepare("UPDATE tenants SET plan = ?, status = 'active' WHERE id = ?").run(plan, auth.tenantId);
    audit(db, auth.tenantId, auth.actor, "billing.simulated", "tenant", auth.tenantId, { plan });
    redirect(ctx.res, "/settings", 303);
  });
}
