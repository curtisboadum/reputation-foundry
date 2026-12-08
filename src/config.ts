export type Config = {
  env: "development" | "test" | "production";
  port: number;
  appUrl: string;
  databasePath: string;
  adminToken: string;
  sessionSecret: string;
  apiKeyPepper: string;
  encryptionKey: Buffer;
  google: {
    mode: "simulator" | "live";
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    pubsubToken: string;
    contentRetentionDays: number;
    metricsRetentionDays: number;
    strictContentRetention: boolean;
    pollMinutes: number;
  };
  sms: { mode: "simulator" | "twilio"; accountSid: string; authToken: string; from: string };
  email: { mode: "simulator" | "resend"; apiKey: string; from: string; webhookSecret: string };
  whatsapp: {
    mode: "simulator" | "meta";
    phoneNumberId: string;
    token: string;
    template: string;
    appSecret: string;
    verifyToken: string;
  };
  stripe: { mode: "simulator" | "live"; secretKey: string; webhookSecret: string; prices: Record<string, string> };
  llm: { mode: "off" | "http"; baseUrl: string; apiKey: string; model: string };
  worker: { leaseSeconds: number; maxAttempts: number; batchSize: number };
  rateLimit: { windowSeconds: number; max: number };
};

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const value = env[key];
  if (value === undefined) return fallback;
  return value === "1" || value.toLowerCase() === "true";
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const parsed = Number.parseInt(env[key] ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function encryptionKey(env: NodeJS.ProcessEnv, production: boolean): Buffer {
  const raw = env.ENCRYPTION_KEY?.trim();
  if (raw) {
    const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
    if (key.length !== 32) throw new Error("ENCRYPTION_KEY must be 32 bytes (hex or base64)");
    return key;
  }
  if (production) throw new Error("Missing required environment variable: ENCRYPTION_KEY");
  return Buffer.from("dev-only-encryption-key-32bytes!".slice(0, 32), "utf8");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV === "production" ? "production" : env.NODE_ENV === "test" ? "test" : "development";
  const production = nodeEnv === "production";
  const appUrl = env.APP_URL?.replace(/\/$/, "") || "http://localhost:8787";

  if (production) {
    if (!appUrl.startsWith("https://")) throw new Error("APP_URL must be https in production");
    required(env, "SESSION_SECRET");
    required(env, "API_KEY_PEPPER");
    required(env, "ADMIN_TOKEN");
  }

  return {
    env: nodeEnv,
    port: int(env, "PORT", 8787),
    appUrl,
    databasePath: env.DATABASE_PATH || "./data/app.db",
    adminToken: env.ADMIN_TOKEN || "dev-only-admin-token",
    sessionSecret: env.SESSION_SECRET || "dev-only-session-secret-change-me",
    apiKeyPepper: env.API_KEY_PEPPER || "dev-only-api-key-pepper-change-me",
    encryptionKey: encryptionKey(env, production),
    google: {
      mode: env.GOOGLE_MODE === "live" ? "live" : "simulator",
      clientId: env.GOOGLE_CLIENT_ID || "",
      clientSecret: env.GOOGLE_CLIENT_SECRET || "",
      redirectUri: env.GOOGLE_REDIRECT_URI || `${appUrl}/oauth/google/callback`,
      pubsubToken: env.GOOGLE_PUBSUB_TOKEN || "",
      contentRetentionDays: int(env, "GOOGLE_CONTENT_RETENTION_DAYS", 30),
      metricsRetentionDays: int(env, "GOOGLE_METRICS_RETENTION_DAYS", 90),
      strictContentRetention: bool(env, "STRICT_CONTENT_RETENTION", false),
      pollMinutes: int(env, "GOOGLE_POLL_MINUTES", 360),
    },
    sms: {
      mode: env.SMS_MODE === "twilio" ? "twilio" : "simulator",
      accountSid: env.TWILIO_ACCOUNT_SID || "",
      authToken: env.TWILIO_AUTH_TOKEN || "",
      from: env.TWILIO_FROM || "",
    },
    email: {
      mode: env.EMAIL_MODE === "resend" ? "resend" : "simulator",
      apiKey: env.RESEND_API_KEY || "",
      from: env.EMAIL_FROM || "reviews@example.com",
      webhookSecret: env.RESEND_WEBHOOK_SECRET || "",
    },
    whatsapp: {
      mode: env.WHATSAPP_MODE === "meta" ? "meta" : "simulator",
      phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || "",
      token: env.WHATSAPP_TOKEN || "",
      template: env.WHATSAPP_TEMPLATE || "review_request",
      appSecret: env.WHATSAPP_APP_SECRET || "",
      verifyToken: env.WHATSAPP_VERIFY_TOKEN || "",
    },
    stripe: {
      mode: env.STRIPE_MODE === "live" ? "live" : "simulator",
      secretKey: env.STRIPE_SECRET_KEY || "",
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || "",
      prices: {
        starter: env.STRIPE_PRICE_STARTER || "",
        growth: env.STRIPE_PRICE_GROWTH || "",
        scale: env.STRIPE_PRICE_SCALE || "",
      },
    },
    llm: {
      mode: env.LLM_MODE === "http" ? "http" : "off",
      baseUrl: env.LLM_BASE_URL || "",
      apiKey: env.LLM_API_KEY || "",
      model: env.LLM_MODEL || "",
    },
    worker: {
      // A large first review import can exceed a minute. The lease is not
      // renewed inside a tick, so the default must cover the slowest tick.
      leaseSeconds: int(env, "WORKER_LEASE_SECONDS", 300),
      maxAttempts: int(env, "WORKER_MAX_ATTEMPTS", 5),
      batchSize: int(env, "WORKER_BATCH_SIZE", 50),
    },
    rateLimit: {
      windowSeconds: int(env, "RATE_LIMIT_WINDOW_SECONDS", 60),
      max: int(env, "RATE_LIMIT_MAX", 240),
    },
  };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  const base = loadConfig({ NODE_ENV: "test", APP_URL: "http://127.0.0.1:9999" });
  return { ...base, ...overrides, google: { ...base.google, ...(overrides.google ?? {}) } };
}
