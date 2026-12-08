import type { Config } from "./config.ts";

export type ProviderReadiness = {
  provider: "google" | "sms" | "email" | "whatsapp" | "stripe" | "llm";
  mode: string;
  live: boolean;
  ready: boolean;
  missing: string[];
  notes: string[];
};

export type ReadinessSummary = {
  ready: boolean;
  liveProviders: number;
  providers: ProviderReadiness[];
  blockers: string[];
};

function entry(
  provider: ProviderReadiness["provider"],
  mode: string,
  live: boolean,
  missing: string[],
  notes: string[] = [],
): ProviderReadiness {
  return { provider, mode, live, ready: !live || missing.length === 0, missing, notes };
}

/**
 * What a live deployment still lacks. This is deliberately a pure function over
 * configuration: it can prove that every required value is present, but it
 * cannot prove that Google approved the project, that a carrier accepted the
 * sender ID, or that a provider will accept the first real request. Those need
 * credentials and a live call, which the product refuses to fake.
 */
export function providerReadiness(config: Config): ProviderReadiness[] {
  const googleMissing: string[] = [];
  if (config.google.mode === "live") {
    if (!config.google.clientId) googleMissing.push("GOOGLE_CLIENT_ID");
    if (!config.google.clientSecret) googleMissing.push("GOOGLE_CLIENT_SECRET");
    if (!config.google.redirectUri.startsWith("https://")) googleMissing.push("GOOGLE_REDIRECT_URI (https)");
  }

  const smsMissing: string[] = [];
  if (config.sms.mode === "twilio") {
    if (!config.sms.accountSid) smsMissing.push("TWILIO_ACCOUNT_SID");
    if (!config.sms.authToken) smsMissing.push("TWILIO_AUTH_TOKEN");
    if (!config.sms.from) smsMissing.push("TWILIO_FROM");
  }

  const emailMissing: string[] = [];
  if (config.email.mode === "resend") {
    if (!config.email.apiKey) emailMissing.push("RESEND_API_KEY");
    if (!config.email.from || config.email.from === "reviews@example.com") emailMissing.push("EMAIL_FROM");
  }

  const whatsappMissing: string[] = [];
  if (config.whatsapp.mode === "meta") {
    if (!config.whatsapp.phoneNumberId) whatsappMissing.push("WHATSAPP_PHONE_NUMBER_ID");
    if (!config.whatsapp.token) whatsappMissing.push("WHATSAPP_TOKEN");
    if (!config.whatsapp.appSecret) whatsappMissing.push("WHATSAPP_APP_SECRET");
    if (!config.whatsapp.verifyToken) whatsappMissing.push("WHATSAPP_VERIFY_TOKEN");
  }

  const stripeMissing: string[] = [];
  if (config.stripe.mode === "live") {
    if (!config.stripe.secretKey) stripeMissing.push("STRIPE_SECRET_KEY");
    if (!config.stripe.webhookSecret) stripeMissing.push("STRIPE_WEBHOOK_SECRET");
    if (!config.stripe.prices.paid) stripeMissing.push("STRIPE_PRICE_PAID");
  }

  const llmMissing: string[] = [];
  if (config.llm.mode === "http") {
    if (!config.llm.baseUrl) llmMissing.push("LLM_BASE_URL");
    if (!config.llm.model) llmMissing.push("LLM_MODEL");
  }

  return [
    entry("google", config.google.mode, config.google.mode === "live", googleMissing, [
      "Live sync also needs Google's third-party API approval for the OAuth client.",
      "Verify with one connected location: sync, reply publish and Pub/Sub delivery.",
    ]),
    entry("sms", config.sms.mode, config.sms.mode === "twilio", smsMissing, [
      "Live SMS also needs an approved sender ID or A2P 10DLC campaign.",
      "Verify with one send, one delivery webhook and one inbound STOP.",
    ]),
    entry("email", config.email.mode, config.email.mode === "resend", emailMissing, [
      "The sending domain must be verified before the first live email.",
      "Verify with one send and one delivery webhook.",
    ]),
    entry("whatsapp", config.whatsapp.mode, config.whatsapp.mode === "meta", whatsappMissing, [
      "The utility template must be approved in Meta Business Manager.",
      "Verify with one template send and one inbound STOP.",
    ]),
    entry("stripe", config.stripe.mode, config.stripe.mode === "live", stripeMissing, [
      "Prices must exist in the Stripe account and the webhook endpoint must be registered.",
      "Verify with a test-mode checkout before switching the live key.",
    ]),
    entry("llm", config.llm.mode, config.llm.mode === "http", llmMissing, [
      "Optional. Drafts fall back to deterministic templates when this is off.",
    ]),
  ];
}

export function readinessSummary(config: Config): ReadinessSummary {
  const providers = providerReadiness(config);
  const blockers = providers.flatMap((provider) =>
    provider.ready ? [] : [`${provider.provider}: missing ${provider.missing.join(", ")}`],
  );
  return {
    ready: blockers.length === 0,
    liveProviders: providers.filter((provider) => provider.live).length,
    providers,
    blockers,
  };
}

export function assertLiveReadiness(config: Config): void {
  const summary = readinessSummary(config);
  if (summary.ready) return;
  throw new Error(`Live provider configuration is incomplete: ${summary.blockers.join("; ")}`);
}
