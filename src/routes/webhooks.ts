import { createHmac } from "node:crypto";
import type { App } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import { json, parseForm, send } from "../http/respond.ts";
import type { AddRoute, Ctx } from "../http/types.ts";
import { verifyStripeSignature, handleStripeEvent } from "../billing.ts";
import { tick } from "../worker.ts";
import { classifyInbound } from "../policy.ts";
import { optOut, tenantsForAddress } from "../requests.ts";
import type { LocationRow } from "../types.ts";
import { nowIso, safeEqual } from "../util.ts";

export function registerWebhooks(add: AddRoute, app: App): void {
  const { db, config, deps } = app;

  add("POST", "/webhooks/stripe", async (ctx) => {
    const signature = ctx.req.headers["stripe-signature"];
    const valid =
      config.stripe.webhookSecret.length > 0 &&
      verifyStripeSignature(ctx.raw, Array.isArray(signature) ? signature[0]! : (signature ?? null), config.stripe.webhookSecret);
    if (!valid && (config.stripe.mode === "live" || config.env === "production")) throw new HttpError(401, "invalid_signature");
    const event = JSON.parse(ctx.raw || "{}") as { id?: string; type?: string; data?: { object?: Record<string, unknown> } };
    if (!event.id || !event.type) throw new HttpError(400, "invalid_event");
    const result = handleStripeEvent(db, { id: event.id, type: event.type, data: { object: event.data?.object ?? {} } });
    json(ctx.res, 200, result);
  });

  add("POST", "/webhooks/twilio/inbound", async (ctx) => {
    const params = Object.fromEntries(parseForm(ctx.raw));
    verifyTwilio(ctx, params);
    const from = params.From ?? "";
    const body = params.Body ?? "";
    if (from && body && classifyInbound(body) === "stop") {
      for (const tenantId of tenantsForAddress(db, "sms", from)) {
        optOut(db, tenantId, "sms", from, "inbound_stop");
      }
    }
    send(ctx.res, 200, "text/xml", "<Response></Response>");
  });

  add("POST", "/webhooks/twilio/status", async (ctx) => {
    const params = Object.fromEntries(parseForm(ctx.raw));
    verifyTwilio(ctx, params);
    const sid = params.MessageSid;
    const status = (params.MessageStatus ?? "").toLowerCase();
    if (sid && ["delivered", "undelivered", "failed"].includes(status)) {
      db.prepare("UPDATE messages SET status = ?, delivered_at = ? WHERE provider_message_id = ?").run(
        status === "delivered" ? "delivered" : "failed",
        nowIso(),
        sid,
      );
    }
    send(ctx.res, 200, "text/xml", "<Response></Response>");
  });

  add("POST", "/webhooks/resend", async (ctx) => {
    if (config.email.mode === "resend" && !config.email.webhookSecret) {
      throw new HttpError(503, "webhook_not_configured");
    }
    if (config.email.webhookSecret) {
      const id = String(ctx.req.headers["svix-id"] ?? "");
      const timestamp = String(ctx.req.headers["svix-timestamp"] ?? "");
      const signatures = String(ctx.req.headers["svix-signature"] ?? "");
      const secret = config.email.webhookSecret.replace(/^whsec_/, "");
      const expected = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${timestamp}.${ctx.raw}`).digest("base64");
      const valid = signatures.split(" ").some((entry) => safeEqual(entry.split(",")[1] ?? "", expected));
      if (!valid || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) throw new HttpError(401, "invalid_signature");
    }
    const event = JSON.parse(ctx.raw || "{}") as { type?: string; data?: { email_id?: string } };
    if (event.type === "email.delivered" && event.data?.email_id) {
      db.prepare("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE provider_message_id = ?").run(
        nowIso(),
        event.data.email_id,
      );
    }
    json(ctx.res, 200, { ok: true });
  });

  add("GET", "/webhooks/whatsapp", async (ctx) => {
    if (ctx.url.searchParams.get("hub.verify_token") !== config.whatsapp.verifyToken || !config.whatsapp.verifyToken) {
      throw new HttpError(403, "invalid_verify_token");
    }
    send(ctx.res, 200, "text/plain", ctx.url.searchParams.get("hub.challenge") ?? "");
  });

  add("POST", "/webhooks/whatsapp", async (ctx) => {
    if (config.whatsapp.mode === "meta" && !config.whatsapp.appSecret) {
      throw new HttpError(503, "webhook_not_configured");
    }
    if (config.whatsapp.appSecret) {
      const signature = String(ctx.req.headers["x-hub-signature-256"] ?? "");
      const expected = `sha256=${createHmac("sha256", config.whatsapp.appSecret).update(ctx.raw).digest("hex")}`;
      if (!safeEqual(signature, expected)) throw new HttpError(401, "invalid_signature");
    }
    const payload = JSON.parse(ctx.raw || "{}") as {
      entry?: { changes?: { value?: { messages?: { from?: string; text?: { body?: string } }[]; statuses?: { id?: string; status?: string }[] } }[] }[];
    };
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        for (const message of change.value?.messages ?? []) {
          const from = message.from ? `+${message.from}` : "";
          const text = message.text?.body ?? "";
          if (from && classifyInbound(text) === "stop") {
            for (const tenantId of tenantsForAddress(db, "sms", from)) optOut(db, tenantId, "whatsapp", from, "inbound_stop");
          }
        }
        for (const status of change.value?.statuses ?? []) {
          if (status.id && ["delivered", "failed"].includes(status.status ?? "")) {
            db.prepare("UPDATE messages SET status = ?, delivered_at = ? WHERE provider_message_id = ?").run(
              status.status === "delivered" ? "delivered" : "failed",
              nowIso(),
              status.id,
            );
          }
        }
      }
    }
    json(ctx.res, 200, { ok: true });
  });

  add("POST", "/webhooks/google/pubsub", async (ctx) => {
    if (!config.google.pubsubToken) throw new HttpError(503, "pubsub_not_configured");
    if (!safeEqual(String(ctx.req.headers["x-webhook-token"] ?? ""), config.google.pubsubToken)) {
      throw new HttpError(401, "invalid_token");
    }
    const payload = JSON.parse(ctx.raw || "{}") as { message?: { data?: string } };
    const data = payload.message?.data ? JSON.parse(Buffer.from(payload.message.data, "base64").toString("utf8")) : {};
    const locationName = typeof data.locationName === "string" ? data.locationName : null;
    if (locationName) {
      const location = db.prepare("SELECT * FROM locations WHERE google_location_name = ?").get(locationName) as LocationRow | undefined;
      if (location) await tick(deps, new Date(), { forceSync: true });
    }
    json(ctx.res, 200, { ok: true });
  });

  function verifyTwilio(ctx: Ctx, params: Record<string, string>): void {
    // In simulator mode with no token, unsigned webhooks are allowed for local
    // testing. Live (or partially configured) Twilio must never accept them.
    if (config.sms.mode !== "twilio" && !config.sms.authToken) return;
    if (!config.sms.authToken) throw new HttpError(503, "webhook_not_configured");
    const signature = String(ctx.req.headers["x-twilio-signature"] ?? "");
    if (!signature) throw new HttpError(401, "missing_signature");
    const url = `${config.appUrl}${ctx.url.pathname}`;
    const data = Object.keys(params)
      .sort()
      .reduce((acc, key) => acc + key + params[key], url);
    const expected = createHmac("sha1", config.sms.authToken).update(data).digest("base64");
    if (!safeEqual(signature, expected)) throw new HttpError(401, "invalid_signature");
  }
}
