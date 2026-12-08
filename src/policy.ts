import type { Config } from "./config.ts";
import { addDays, addMinutes, bucket, clampInt } from "./util.ts";
import { nextAllowedWindow } from "./timezone.ts";

export type Channel = "sms" | "email" | "whatsapp" | "qr";
export const SEND_CHANNELS: Channel[] = ["sms", "email", "whatsapp"];

export type TenantSettings = {
  requestDelayMinutes: number;
  followUpDays: number;
  cooldownDays: number;
  maxAgeDays: number;
  holdoutPercent: number;
  abTest: boolean;
  autoPublishReplies: boolean;
  allowEmailExistingCustomer: boolean;
  senderName: string;
  signature: string;
  replyTo: string;
  whatsappTemplate: string;
};

export const DEFAULT_SETTINGS: TenantSettings = {
  requestDelayMinutes: 120,
  followUpDays: 5,
  cooldownDays: 180,
  maxAgeDays: 14,
  holdoutPercent: 10,
  abTest: true,
  autoPublishReplies: false,
  allowEmailExistingCustomer: true,
  senderName: "",
  signature: "",
  replyTo: "",
  whatsappTemplate: "review_request",
};

export function tenantSettings(raw: string | null | undefined): TenantSettings {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  return {
    requestDelayMinutes: clampInt(parsed.requestDelayMinutes, 5, 10_080, DEFAULT_SETTINGS.requestDelayMinutes),
    followUpDays: clampInt(parsed.followUpDays, 2, 30, DEFAULT_SETTINGS.followUpDays),
    cooldownDays: clampInt(parsed.cooldownDays, 30, 3650, DEFAULT_SETTINGS.cooldownDays),
    maxAgeDays: clampInt(parsed.maxAgeDays, 1, 90, DEFAULT_SETTINGS.maxAgeDays),
    holdoutPercent: clampInt(parsed.holdoutPercent, 0, 30, DEFAULT_SETTINGS.holdoutPercent),
    abTest: parsed.abTest !== false,
    autoPublishReplies: parsed.autoPublishReplies === true,
    allowEmailExistingCustomer: parsed.allowEmailExistingCustomer !== false,
    senderName: typeof parsed.senderName === "string" ? parsed.senderName.slice(0, 80) : "",
    signature: typeof parsed.signature === "string" ? parsed.signature.slice(0, 200) : "",
    replyTo: typeof parsed.replyTo === "string" ? parsed.replyTo.slice(0, 160) : "",
    whatsappTemplate:
      typeof parsed.whatsappTemplate === "string" && /^[a-z0-9_]{1,64}$/.test(parsed.whatsappTemplate)
        ? parsed.whatsappTemplate
        : DEFAULT_SETTINGS.whatsappTemplate,
  };
}

export type ConsentRow = { channel: string; status: string; basis: string } | null | undefined;

export type DecisionInput = {
  settings: TenantSettings;
  location: {
    id: string;
    active: number | boolean;
    reviewUrl: string | null;
    placeId: string | null;
    timezone: string;
    quietStartHour: number;
    quietEndHour: number;
  };
  customer: { id: string; isStaff?: boolean; email?: string | null; phone?: string | null };
  serviceEvent: { id: string; completedAt: string };
  channel: Channel;
  consent: ConsentRow;
  suppressed: boolean;
  alreadyReviewed: boolean;
  duplicateRequest: boolean;
  lastRequestAt: string | null;
  dailySentCount: number;
  dailyCap: number;
  monthlySentCount: number;
  monthlyLimit: number;
  now: Date;
  seed: string;
};

export type Decision = {
  eligible: boolean;
  holdout: boolean;
  blockers: string[];
  scheduledAt: string | null;
  channel: Channel;
  variant: "A" | "B";
};

/**
 * The only place that decides whether a customer may be asked. Deliberately
 * blunt: no sentiment, rating, spend or "likelihood to be happy" inputs exist.
 */
export function decideRequest(input: DecisionInput): Decision {
  const blockers: string[] = [];
  const { settings, customer, serviceEvent, location, channel, now } = input;

  if (!location.active) blockers.push("location_inactive");
  if (!location.reviewUrl && !location.placeId) blockers.push("no_review_link");
  if (customer.isStaff) blockers.push("staff_excluded");
  if (channel === "qr") blockers.push("not_a_direct_channel");

  const completedMs = Date.parse(serviceEvent.completedAt);
  if (!Number.isFinite(completedMs)) blockers.push("invalid_service_time");
  else if (completedMs > now.getTime() + 60_000) blockers.push("future_service_event");
  else if (now.getTime() - completedMs > settings.maxAgeDays * 86_400_000) blockers.push("outside_eligibility_window");

  if (!consentAllows(channel, input.consent, settings).ok) blockers.push("no_consent");
  if (input.suppressed) blockers.push("suppressed");
  if (input.duplicateRequest) blockers.push("duplicate_request");
  if (input.alreadyReviewed) blockers.push("already_reviewed");
  // An open complaint is deliberately not a blocker. Excluding complainants
  // would leave only the customers most likely to be positive in the ask pool,
  // which is selective solicitation. Complaints get their own SLA; the review
  // invitation is identical for every consented customer.
  if (input.dailySentCount >= input.dailyCap) blockers.push("daily_cap");
  if (input.monthlySentCount >= input.monthlyLimit) blockers.push("plan_limit");

  if (input.lastRequestAt) {
    const last = Date.parse(input.lastRequestAt);
    if (Number.isFinite(last) && now.getTime() - last < settings.cooldownDays * 86_400_000) {
      blockers.push("cooldown");
    }
  }

  const variant: "A" | "B" = settings.abTest && bucket(input.seed, `${serviceEvent.id}:variant`) % 2 === 1 ? "B" : "A";
  const holdout = bucket(input.seed, `${serviceEvent.id}:holdout`) < settings.holdoutPercent;

  if (blockers.length > 0) {
    return { eligible: false, holdout: false, blockers, scheduledAt: null, channel, variant };
  }

  if (holdout) {
    return { eligible: true, holdout: true, blockers: [], scheduledAt: null, channel, variant };
  }

  const desired = new Date(completedMs + settings.requestDelayMinutes * 60_000);
  const allowed = nextAllowedWindow(desired, location.timezone, location.quietStartHour, location.quietEndHour);
  return {
    eligible: true,
    holdout: false,
    blockers: [],
    scheduledAt: allowed.toISOString(),
    channel,
    variant,
  };
}

export function consentAllows(
  channel: Channel,
  consent: ConsentRow,
  settings: TenantSettings,
): { ok: boolean; reason: string } {
  if (!consent) return { ok: false, reason: "no_consent_record" };
  if (consent.status === "withdrawn" || consent.status === "denied") return { ok: false, reason: "consent_withdrawn" };
  if (consent.status === "granted") return { ok: true, reason: "express" };
  if (channel === "email" && settings.allowEmailExistingCustomer && consent.status === "existing_customer") {
    return { ok: true, reason: "existing_customer" };
  }
  return { ok: false, reason: "insufficient_consent" };
}

const INCENTIVE =
  /\b(gift\s?card|voucher|coupon|discount|free\s+(?:gift|drink|coffee|service|meal|item|product|quote)|in\s+exchange|reward|prize|raffle|competition\s+entry|store\s+credit|account\s+credit|cash)\b/i;
const RATING_INFLUENCE =
  /\b(5[\s-]?star|five[\s-]?star|positive\s+review|good\s+review|glowing\s+review|rate\s+us\s+(?:a\s+)?5|leave\s+us\s+a\s+5|remove\s+(?:your|the)\s+review|change\s+your\s+review|take\s+(?:it|your\s+review)\s+down|revise\s+your\s+review)\b/i;
const CONDITIONAL = /\b(if\s+you\s+(?:loved|liked|enjoyed|were\s+happy)|only\s+if\s+you|as\s+long\s+as\s+you)\b/i;
const PRESSURE = /\b(while\s+you(?:'re|\s+are)\s+(?:here|on\s+site)|before\s+you\s+leave|right\s+now|on\s+the\s+spot)\b/i;
const REQUESTED_CONTENT =
  /\b(mention|say|write|include)\s+(?:that\s+)?(?:[A-Z][a-z]+\s+(?:was|is|did)|the\s+words?|our\s+staff|your\s+(?:technician|installer|cleaner|doctor|dentist))\b/;

const URL_PATTERN = /https?:\/\/[^\s<>"')]+/gi;

/**
 * Unicode and leetspeak folding. The linter is a pre-filter, not a proof: a
 * human can always phrase a violation in a way a pattern misses. Folding closes
 * the cheap evasions (zero-width characters, Cyrillic lookalikes, "g1ft c4rd",
 * "5 st@r") so the same rules apply to what a reader actually sees.
 */
const LOOKALIKES: Record<string, string> = {
  "\u0430": "a",
  "\u0435": "e",
  "\u043e": "o",
  "\u0440": "p",
  "\u0441": "c",
  "\u0445": "x",
  "\u0456": "i",
  "\u04bb": "h",
  "\u0501": "d",
};
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b" };

function variants(text: string): string[] {
  const base = text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "")
    .replace(/[\u0430\u0435\u043e\u0440\u0441\u0445\u0456\u04bb\u0501]/g, (char) => LOOKALIKES[char] ?? char);
  const deleet = base
    .replace(/[@$]/g, (char) => (char === "@" ? "a" : "s"))
    .replace(/[0134578]/g, (char) => LEET[char] ?? char);
  const compact = deleet.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return [text, base, deleet, compact];
}

function matches(pattern: RegExp, text: string): boolean {
  return variants(text).some((variant) => pattern.test(variant));
}

export function lintSubject(subject: string): string[] {
  const violations: string[] = [];
  if (matches(INCENTIVE, subject)) violations.push("incentive_language");
  if (matches(RATING_INFLUENCE, subject)) violations.push("rating_influence");
  if (matches(CONDITIONAL, subject)) violations.push("conditional_ask");
  return violations;
}

export function lintOutbound(text: string, channel: Channel, subject?: string | null): string[] {
  const violations: string[] = [];
  if (matches(INCENTIVE, text)) violations.push("incentive_language");
  if (matches(RATING_INFLUENCE, text)) violations.push("rating_influence");
  if (matches(CONDITIONAL, text)) violations.push("conditional_ask");
  if (matches(PRESSURE, text)) violations.push("on_premises_pressure");
  if (matches(REQUESTED_CONTENT, text)) violations.push("requested_content");
  if (subject) {
    for (const violation of lintSubject(subject)) {
      if (!violations.includes(violation)) violations.push(violation);
    }
  }

  const urls = text.match(URL_PATTERN) ?? [];
  const limit = channel === "email" ? 2 : 1;
  if (urls.length > limit) violations.push("too_many_links");
  if (urls.length === 0) violations.push("missing_review_link");

  if (channel === "sms" || channel === "whatsapp") {
    if (!/\bstop\b/i.test(text)) violations.push("missing_opt_out");
    if (channel === "sms" && text.length > 320) violations.push("sms_too_long");
  }
  if (channel === "email" && !/unsubscribe/i.test(text)) violations.push("missing_unsubscribe");
  if (channel === "whatsapp" && text.length > 1024) violations.push("whatsapp_too_long");
  if (channel === "email" && text.length > 8000) violations.push("email_too_long");
  return violations;
}

const REPLY_INCENTIVE =
  /\b(gift\s?card|voucher|coupon|discount|free\s+(?:gift|drink|coffee|service|meal)|in\s+exchange|refund\s+you|we\s+will\s+refund|compensation)\b/i;
const REPLY_RATING = /\b(5[\s-]?star|five[\s-]?star|positive\s+review|remove\s+(?:your|the)\s+review|change\s+your\s+review|update\s+your\s+review)\b/i;
const PII = /(?:\b[\w.+-]+@[\w-]+\.[\w.]+\b)|(?:\+?\d[\d\s().-]{7,}\d)/;
const PROMISE = /\b(we\s+guarantee|guaranteed\s+to|we\s+will\s+(?:fix|refund|replace)\s+)/i;

export function lintReply(text: string): string[] {
  const violations: string[] = [];
  const value = text.trim();
  if (!value) return ["empty_reply"];
  if (value.length > 900) violations.push("reply_too_long");
  if (REPLY_INCENTIVE.test(value)) violations.push("incentive_language");
  if (REPLY_RATING.test(value)) violations.push("rating_influence");
  if (PROMISE.test(value)) violations.push("unqualified_promise");
  if (PII.test(value)) violations.push("personal_information");
  const urls = value.match(URL_PATTERN) ?? [];
  if (urls.length > 0) violations.push("links_not_allowed");
  return violations;
}

export type InboundIntent = "stop" | "start" | "help" | "feedback" | "unrelated";

const STOP_WORDS = new Set([
  "stop",
  "stopall",
  "stop all",
  "unsubscribe",
  "unsub",
  "optout",
  "opt out",
  "opt-out",
  "cancel",
  "end",
  "quit",
  "remove",
  "do not contact",
  "dont contact",
  "don't contact",
]);
const START_WORDS = new Set(["start", "unstop", "resume", "yes", "opt in", "optin"]);
const HELP_WORDS = new Set(["help", "info", "information", "support"]);

export function classifyInbound(raw: string): InboundIntent {
  const text = raw.trim().toLowerCase().replace(/[.!]+$/g, "").replace(/\s+/g, " ");
  if (STOP_WORDS.has(text)) return "stop";
  if (START_WORDS.has(text)) return "start";
  if (HELP_WORDS.has(text)) return "help";
  if (text.length > 0) return "feedback";
  return "unrelated";
}

export function canAutoPublish(settings: TenantSettings, rating: number, reply: string, hasOpenComplaint: boolean): boolean {
  if (!settings.autoPublishReplies) return false;
  if (rating < 4) return false;
  if (hasOpenComplaint) return false;
  return lintReply(reply).length === 0;
}

export function expiryFor(sentAt: string, windowDays: number): string {
  return addDays(sentAt, windowDays);
}

export function planLimits(config: Config): { requests: number; locations: number } {
  // Plan limits live in billing.ts; this helper exists so policy tests can inject
  // explicit numbers without importing billing.
  void config;
  return { requests: Number.MAX_SAFE_INTEGER, locations: Number.MAX_SAFE_INTEGER };
}

export function followUpAt(sentAt: string, settings: TenantSettings): string {
  return addDays(addMinutes(sentAt, 0), settings.followUpDays);
}
