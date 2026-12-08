import type { Config } from "./config.ts";
import { escapeHtml } from "./util.ts";

export type OutboundMessage = {
  to: string;
  channel: "sms" | "email" | "whatsapp";
  subject?: string;
  body: string;
  html?: string;
  template?: string;
  templateParams?: string[];
  metadata?: Record<string, string>;
};

export type SendResult = { providerMessageId: string; status: "sent" };

export interface Transport {
  readonly name: string;
  send(message: OutboundMessage): Promise<SendResult>;
}

export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  constructor(message: string, retryable: boolean, status: number | null = null) {
    super(message);
    this.name = "ProviderError";
    this.retryable = retryable;
    this.status = status;
  }
}

export class MemoryTransport implements Transport {
  readonly name: string;
  readonly sent: OutboundMessage[] = [];
  failures: { remaining: number; retryable: boolean; message: string } = {
    remaining: 0,
    retryable: false,
    message: "",
  };

  constructor(name = "memory") {
    this.name = name;
  }

  failNext(times: number, retryable = true, message = "simulated provider outage"): void {
    this.failures = { remaining: times, retryable, message };
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    if (this.failures.remaining > 0) {
      this.failures.remaining -= 1;
      throw new ProviderError(this.failures.message, this.failures.retryable, this.failures.retryable ? 503 : 400);
    }
    this.sent.push(message);
    return { providerMessageId: `${this.name}_${this.sent.length}`, status: "sent" };
  }
}

export type TemplateContext = {
  appUrl: string;
  token: string;
  firstName: string;
  businessName: string;
  serviceType?: string | null;
  senderName?: string;
  signature?: string;
  replyTo?: string;
  unsubscribeToken: string;
};

export function reviewLink(appUrl: string, token: string): string {
  return `${appUrl}/r/${token}`;
}

export function unsubscribeLink(appUrl: string, token: string): string {
  return `${appUrl}/u/${token}`;
}

export function feedbackLink(appUrl: string, token: string): string {
  return `${appUrl}/f/${token}`;
}

export function googleReviewUrl(placeId: string | null, fallback: string | null): string | null {
  if (fallback) return fallback;
  if (!placeId) return null;
  return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;
}

const TEMPLATES = {
  sms: {
    A: "Hi {{first}}, thanks for choosing {{business}}. If you have a moment, would you share your experience on Google? {{link}} Reply STOP to opt out.",
    B: "Hi {{first}}, {{business}} here. How did we do with your {{service}}? A quick Google review helps other locals decide: {{link}} Reply STOP to opt out.",
  },
  email: {
    A: {
      subject: "How did we do, {{first}}?",
      text: "Hi {{first}},\n\nThanks for choosing {{business}}. If you have a moment, would you share your experience on Google? It takes about a minute.\n\n{{link}}\n\nIf something was not right, reply to this email and we will make it right.\n\n{{sender}}\n\nUnsubscribe: {{unsubscribe}}",
    },
    B: {
      subject: "{{first}}, a quick question about your {{service}}",
      text: "Hi {{first}},\n\nWe hope your {{service}} went well. Would you leave an honest review of {{business}} on Google? Reviews help other people decide who to trust.\n\n{{link}}\n\nIf something was not right, reply to this email and we will make it right.\n\n{{sender}}\n\nUnsubscribe: {{unsubscribe}}",
    },
  },
  whatsapp: {
    A: "Hi {{first}}, thanks for choosing {{business}}. Would you share your experience on Google? {{link}} Reply STOP to opt out.",
    B: "Hi {{first}}, {{business}} here. How did we do with your {{service}}? A quick Google review helps other locals decide: {{link}} Reply STOP to opt out.",
  },
} as const;

function substitute(template: string, ctx: TemplateContext): string {
  return template
    .replaceAll("{{first}}", ctx.firstName || "there")
    .replaceAll("{{business}}", ctx.businessName)
    .replaceAll("{{service}}", ctx.serviceType?.trim() || "service")
    .replaceAll("{{link}}", reviewLink(ctx.appUrl, ctx.token))
    .replaceAll("{{unsubscribe}}", unsubscribeLink(ctx.appUrl, ctx.unsubscribeToken))
    .replaceAll("{{sender}}", ctx.signature || ctx.senderName || ctx.businessName);
}

export type BuiltMessage = {
  subject?: string;
  body: string;
  html?: string;
  template: string;
};

export function buildRequestMessage(channel: "sms" | "email" | "whatsapp", variant: "A" | "B", ctx: TemplateContext): BuiltMessage {
  if (channel === "email") {
    const chosen = TEMPLATES.email[variant === "B" ? "B" : "A"];
    const body = substitute(chosen.text, ctx);
    const html = `<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:16px;line-height:1.6;max-width:560px">
${body
  .split("\n")
  .map((line) => {
    if (!line.trim()) return "";
    if (line.startsWith(ctx.appUrl)) {
      const escaped = escapeHtml(line);
      return `<p><a href="${escaped}" style="background:#111;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;display:inline-block">Leave a review</a></p>`;
    }
    if (line.startsWith("Unsubscribe:")) {
      const href = escapeHtml(unsubscribeLink(ctx.appUrl, ctx.unsubscribeToken));
      return `<p style="color:#666;font-size:12px"><a href="${href}" style="color:#666">Unsubscribe</a></p>`;
    }
    return `<p>${escapeHtml(line)}</p>`;
  })
  .join("\n")}
</div>`;
    return { subject: substitute(chosen.subject, ctx), body, html, template: `email_${variant}` };
  }

  const body = substitute(TEMPLATES[channel][variant === "B" ? "B" : "A"], ctx);
  return { body, template: `${channel}_${variant}` };
}

/** Approximate SMS segment count (GSM-7 vs UCS-2). Used for cost estimates only. */
export function segmentCount(text: string): number {
  const gsm = /^[\x20-\x7E\n\r£€¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉÄÖÑÜ§¿äöñüà]*$/;
  const isGsm = gsm.test(text);
  const single = isGsm ? 160 : 70;
  const multi = isGsm ? 153 : 67;
  if (text.length <= single) return 1;
  return Math.ceil(text.length / multi);
}

export class TwilioTransport implements Transport {
  readonly name = "twilio";
  private readonly config: Config;
  constructor(config: Config) {
    this.config = config;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const { accountSid, authToken, from } = this.config.sms;
    if (!accountSid || !authToken || !from) throw new ProviderError("Twilio is not configured", false);
    const body = new URLSearchParams({ To: message.to, From: from, Body: message.body });
    const callback = `${this.config.appUrl}/webhooks/twilio/status`;
    body.set("StatusCallback", callback);
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await response.json().catch(() => ({}))) as { sid?: string; message?: string };
    if (!response.ok) {
      throw new ProviderError(
        `Twilio ${response.status}: ${payload.message ?? "request failed"}`,
        response.status === 429 || response.status >= 500,
        response.status,
      );
    }
    if (!payload.sid) throw new ProviderError("Twilio returned no message id", true, response.status);
    return { providerMessageId: payload.sid, status: "sent" };
  }
}

export class ResendTransport implements Transport {
  readonly name = "resend";
  private readonly config: Config;
  constructor(config: Config) {
    this.config = config;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    if (!this.config.email.apiKey) throw new ProviderError("Resend is not configured", false);
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.email.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.config.email.from,
        to: [message.to],
        subject: message.subject ?? "A quick question",
        text: message.body,
        html: message.html,
        reply_to: this.config.email.from,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
    if (!response.ok) {
      throw new ProviderError(
        `Resend ${response.status}: ${payload.message ?? "request failed"}`,
        response.status === 429 || response.status >= 500,
        response.status,
      );
    }
    if (!payload.id) throw new ProviderError("Resend returned no message id", true, response.status);
    return { providerMessageId: payload.id, status: "sent" };
  }
}

export class MetaWhatsAppTransport implements Transport {
  readonly name = "meta_whatsapp";
  private readonly config: Config;
  constructor(config: Config) {
    this.config = config;
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    const { phoneNumberId, token } = this.config.whatsapp;
    if (!phoneNumberId || !token) throw new ProviderError("WhatsApp is not configured", false);
    const response = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: message.to,
        type: "template",
        template: {
          name: message.template ?? this.config.whatsapp.template,
          language: { code: "en" },
          components: [
            {
              type: "body",
              parameters: (message.templateParams ?? []).map((text) => ({ type: "text", text })),
            },
          ],
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const payload = (await response.json().catch(() => ({}))) as {
      messages?: { id: string }[];
      error?: { message?: string };
    };
    if (!response.ok) {
      throw new ProviderError(
        `WhatsApp ${response.status}: ${payload.error?.message ?? "request failed"}`,
        response.status === 429 || response.status >= 500,
        response.status,
      );
    }
    const id = payload.messages?.[0]?.id;
    if (!id) throw new ProviderError("WhatsApp returned no message id", true, response.status);
    return { providerMessageId: id, status: "sent" };
  }
}

export function createTransport(config: Config, overrides?: Partial<Config>): Transport {
  if (config.sms.mode === "twilio" || config.email.mode === "resend" || config.whatsapp.mode === "meta") {
    return new MultiTransport(config, overrides);
  }
  return new MemoryTransport("simulator");
}

/**
 * One transport facade so the worker holds a single dependency. Each channel's
 * mode decides where the message actually goes; a misconfigured channel fails
 * closed instead of silently falling back to a simulator in production.
 */
export class MultiTransport implements Transport {
  readonly name = "multi";
  private readonly sms: Transport;
  private readonly email: Transport;
  private readonly whatsapp: Transport;

  constructor(config: Config, overrides?: Partial<Config>) {
    this.sms =
      config.sms.mode === "twilio"
        ? new TwilioTransport(config)
        : overrides?.sms?.mode === "twilio"
          ? new TwilioTransport(config)
          : new MemoryTransport("simulator_sms");
    this.email = config.email.mode === "resend" ? new ResendTransport(config) : new MemoryTransport("simulator_email");
    this.whatsapp =
      config.whatsapp.mode === "meta" ? new MetaWhatsAppTransport(config) : new MemoryTransport("simulator_whatsapp");
  }

  async send(message: OutboundMessage): Promise<SendResult> {
    if (message.channel === "sms") return this.sms.send(message);
    if (message.channel === "email") return this.email.send(message);
    return this.whatsapp.send(message);
  }
}
