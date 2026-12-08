import { DatabaseSync } from "node:sqlite";
import { nowIso } from "./util.ts";

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'trial',
  status TEXT NOT NULL DEFAULT 'active',
  timezone TEXT NOT NULL DEFAULT 'Australia/Sydney',
  trial_ends_at TEXT,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  current_period_start TEXT,
  grace_until TEXT,
  requests_this_period INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  address TEXT,
  timezone TEXT NOT NULL DEFAULT 'Australia/Sydney',
  google_account_name TEXT,
  google_location_name TEXT,
  place_id TEXT,
  review_url TEXT,
  quiet_start_hour INTEGER NOT NULL DEFAULT 9,
  quiet_end_hour INTEGER NOT NULL DEFAULT 19,
  daily_cap INTEGER NOT NULL DEFAULT 50,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, google_location_name)
);
CREATE INDEX IF NOT EXISTS idx_locations_tenant ON locations(tenant_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys(prefix);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, email)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, email),
  UNIQUE(tenant_id, phone)
);
CREATE INDEX IF NOT EXISTS idx_customers_tenant ON customers(tenant_id);

CREATE TABLE IF NOT EXISTS consents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  basis TEXT NOT NULL,
  source TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  ip_hash TEXT,
  text_version TEXT,
  UNIQUE(tenant_id, customer_id, channel)
);

CREATE TABLE IF NOT EXISTS consent_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,
  basis TEXT NOT NULL,
  source TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  ip_hash TEXT,
  text_version TEXT
);
CREATE INDEX IF NOT EXISTS idx_consent_events_customer ON consent_events(tenant_id, customer_id, channel, captured_at);

CREATE TABLE IF NOT EXISTS suppressions (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  tenant_id TEXT,
  channel TEXT NOT NULL,
  address_hash TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(scope, tenant_id, channel, address_hash)
);
CREATE INDEX IF NOT EXISTS idx_suppressions_hash ON suppressions(address_hash);

CREATE TABLE IF NOT EXISTS service_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  service_type TEXT,
  staff_name TEXT,
  amount_cents INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_service_events_due ON service_events(tenant_id, completed_at);

CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  service_event_id TEXT NOT NULL REFERENCES service_events(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  variant TEXT NOT NULL DEFAULT 'A',
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  scheduled_at TEXT,
  sent_at TEXT,
  clicked_at TEXT,
  follow_up_at TEXT,
  follow_up_sent_at TEXT,
  expires_at TEXT NOT NULL,
  attribution_window_days INTEGER NOT NULL DEFAULT 14,
  holdout INTEGER NOT NULL DEFAULT 0,
  reasons_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(service_event_id)
);
CREATE INDEX IF NOT EXISTS idx_requests_due ON requests(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_requests_tenant ON requests(tenant_id, created_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  template TEXT NOT NULL,
  subject TEXT,
  body TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_message_id TEXT,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,
  sent_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_due ON messages(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_messages_request ON messages(request_id);

CREATE TABLE IF NOT EXISTS google_credentials (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  refresh_token_enc TEXT NOT NULL,
  access_token TEXT,
  access_token_expires_at TEXT,
  scope TEXT,
  google_account_name TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(location_id)
);

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  google_review_id TEXT NOT NULL,
  reviewer_name TEXT,
  rating INTEGER NOT NULL,
  comment TEXT,
  google_create_time TEXT NOT NULL,
  google_update_time TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_synced_at TEXT NOT NULL,
  sentiment TEXT,
  sentiment_score REAL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  reply_state TEXT NOT NULL DEFAULT 'none',
  reply_text TEXT,
  reply_published_at TEXT,
  reply_error TEXT,
  reply_attempts INTEGER NOT NULL DEFAULT 0,
  complaint_id TEXT,
  attribution_request_id TEXT,
  attribution_method TEXT,
  content_purged_at TEXT,
  UNIQUE(tenant_id, google_review_id)
);
CREATE INDEX IF NOT EXISTS idx_reviews_location ON reviews(location_id, google_create_time);
CREATE INDEX IF NOT EXISTS idx_reviews_tenant ON reviews(tenant_id, first_seen_at);

CREATE TABLE IF NOT EXISTS review_tombstones (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  google_review_id TEXT NOT NULL,
  purged_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, google_review_id)
);

CREATE TABLE IF NOT EXISTS review_stats (
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  day TEXT NOT NULL,
  total_reviews INTEGER NOT NULL,
  average_rating REAL,
  new_reviews INTEGER NOT NULL,
  captured_at TEXT NOT NULL,
  PRIMARY KEY (location_id, day)
);

CREATE TABLE IF NOT EXISTS complaints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  review_id TEXT,
  customer_id TEXT,
  source TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  sla_due_at TEXT,
  resolution TEXT,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT,
  resolved_at TEXT,
  escalated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_complaints_open ON complaints(tenant_id, status, sla_due_at);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
  request_id TEXT,
  rating INTEGER,
  comment TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  subject_type TEXT,
  subject_id TEXT,
  at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, at);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_usage_tenant ON usage_events(tenant_id, kind, at);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  UNIQUE(provider, event_id)
);

CREATE TABLE IF NOT EXISTS locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
`;

const MIGRATIONS: { version: number; sql: string }[] = [
  { version: 1, sql: SCHEMA },
  // A durable sync marker. Using review_stats as the marker meant a location
  // whose stats had been retention-purged could be mistaken for a new location
  // and have its next review skipped by attribution.
  { version: 2, sql: "ALTER TABLE locations ADD COLUMN last_synced_at TEXT;" },
  // Consent history is separate from the current-state row, and strict
  // retention needs a non-content tombstone so a later sync cannot re-import
  // the review it just deleted.
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS consent_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        basis TEXT NOT NULL,
        source TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        ip_hash TEXT,
        text_version TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_consent_events_customer ON consent_events(tenant_id, customer_id, channel, captured_at);
      CREATE TABLE IF NOT EXISTS review_tombstones (
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        google_review_id TEXT NOT NULL,
        purged_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, google_review_id)
      );
    `,
  },
  // Rate limiting moved out of process memory so the limit survives a restart
  // and is shared by every instance using the same database.
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket_key TEXT NOT NULL,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        PRIMARY KEY (bucket_key, window_start)
      );
      CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
    `,
  },
];

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  migrate(db);
  return db;
}

export function migrate(db: Db): void {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  const row = db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number | null } | undefined;
  const current = row?.v ?? 0;
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, nowIso());
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function audit(
  db: Db,
  tenantId: string,
  actor: string,
  action: string,
  subjectType: string | null,
  subjectId: string | null,
  meta: Record<string, unknown> = {},
): void {
  db.prepare(
    "INSERT INTO audit_log (id, tenant_id, actor, action, subject_type, subject_id, at, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    `aud_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
    tenantId,
    actor,
    action,
    subjectType,
    subjectId,
    nowIso(),
    JSON.stringify(meta),
  );
}

export function meter(db: Db, tenantId: string, kind: string, qty = 1, meta: Record<string, unknown> = {}): void {
  db.prepare("INSERT INTO usage_events (id, tenant_id, kind, qty, at, meta_json) VALUES (?, ?, ?, ?, ?, ?)").run(
    `use_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
    tenantId,
    kind,
    qty,
    nowIso(),
    JSON.stringify(meta),
  );
}
