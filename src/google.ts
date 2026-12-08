import type { Db } from "./db.ts";
import { audit, meter } from "./db.ts";
import type { Config } from "./config.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";
import { extractTopics, scoreSentiment, URGENT } from "./ai.ts";
import { createComplaint } from "./complaints.ts";
import { lintReply } from "./policy.ts";
import { addDays, firstName, nowIso, token } from "./util.ts";
import { localDay } from "./timezone.ts";
import type { LocationRow, ReviewRow } from "./types.ts";
import { cancelRequest } from "./requests.ts";

const STAR: Record<string, number> = {
  ONE: 1,
  TWO: 2,
  THREE: 3,
  FOUR: 4,
  FIVE: 5,
  STAR_RATING_UNSPECIFIED: 0,
};

export type GoogleReview = {
  name: string;
  reviewId: string;
  reviewer?: { displayName?: string; profilePhotoUrl?: string };
  starRating?: string;
  comment?: string;
  createTime?: string;
  updateTime?: string;
  reviewReply?: { comment?: string; updateTime?: string };
};

export type ReviewPage = {
  reviews: GoogleReview[];
  averageRating?: number;
  totalReviewCount?: number;
  nextPageToken?: string;
};

export type GoogleAccount = { name: string; accountName: string; type?: string; role?: string };
export type GoogleBusinessLocation = {
  name: string;
  title?: string;
  storefrontAddress?: { addressLines?: string[]; locality?: string; postalCode?: string };
  metadata?: { placeId?: string; newReviewUri?: string; mapsUri?: string };
};

export interface GoogleGateway {
  readonly mode: "live" | "simulator";
  listReviews(location: LocationRow, pageToken?: string): Promise<ReviewPage>;
  updateReply(location: LocationRow, reviewName: string, comment: string): Promise<void>;
  deleteReply(location: LocationRow, reviewName: string): Promise<void>;
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
};

export function googleAuthUrl(config: Config, state: string): string {
  const params = new URLSearchParams({
    client_id: config.google.clientId,
    redirect_uri: config.google.redirectUri,
    response_type: "code",
    scope: "https://www.googleapis.com/auth/business.manage",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function tokenRequest(config: Config, body: URLSearchParams): Promise<TokenResponse> {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || !payload.access_token) {
    throw new Error(`google_token_${response.status}: ${payload.error ?? "unknown"}`);
  }
  return payload;
}

export async function exchangeGoogleCode(config: Config, code: string): Promise<TokenResponse> {
  if (!config.google.clientId || !config.google.clientSecret) throw new Error("google_oauth_not_configured");
  return tokenRequest(
    config,
    new URLSearchParams({
      code,
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      redirect_uri: config.google.redirectUri,
      grant_type: "authorization_code",
    }),
  );
}

export function saveGoogleCredential(
  db: Db,
  config: Config,
  input: {
    tenantId: string;
    locationId: string;
    refreshToken: string;
    accessToken?: string;
    expiresInSeconds?: number;
    scope?: string;
    accountName?: string;
  },
): void {
  const existing = db
    .prepare("SELECT refresh_token_enc FROM google_credentials WHERE location_id = ?")
    .get(input.locationId) as { refresh_token_enc: string } | undefined;
  const refreshToken = input.refreshToken.trim();
  if (!refreshToken && !existing) throw new Error("google_refresh_token_missing");
  const encrypted = refreshToken ? encryptSecret(refreshToken, config.encryptionKey) : existing!.refresh_token_enc;
  const encryptedAccess = input.accessToken ? encryptSecret(input.accessToken, config.encryptionKey) : null;
  const expires = input.expiresInSeconds ? new Date(Date.now() + input.expiresInSeconds * 1000).toISOString() : null;
  db.prepare(
    `INSERT INTO google_credentials (id, tenant_id, location_id, refresh_token_enc, access_token, access_token_expires_at, scope, google_account_name, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(location_id) DO UPDATE SET
       refresh_token_enc = excluded.refresh_token_enc,
       access_token = COALESCE(excluded.access_token, google_credentials.access_token),
       access_token_expires_at = excluded.access_token_expires_at,
       scope = excluded.scope,
       google_account_name = excluded.google_account_name,
       updated_at = excluded.updated_at`,
  ).run(
    `gcr_${token(9)}`,
    input.tenantId,
    input.locationId,
    encrypted,
    encryptedAccess,
    expires,
    input.scope ?? null,
    input.accountName ?? null,
    nowIso(),
  );
}

export async function accessTokenFor(db: Db, config: Config, locationId: string): Promise<string> {
  if (config.google.mode === "simulator") return "simulator-token";
  const credential = db.prepare("SELECT * FROM google_credentials WHERE location_id = ?").get(locationId) as
    | {
        refresh_token_enc: string;
        access_token: string | null;
        access_token_expires_at: string | null;
      }
    | undefined;
  if (!credential) throw new Error("google_not_connected");
  if (
    credential.access_token &&
    credential.access_token_expires_at &&
    Date.parse(credential.access_token_expires_at) > Date.now() + 60_000
  ) {
    if (credential.access_token.startsWith("v1.")) {
      return decryptSecret(credential.access_token, config.encryptionKey);
    }
    // Tokens written before this audit were plaintext. Encrypt in place on the
    // first read so an upgrade does not leave a long-lived token unsealed.
    db.prepare("UPDATE google_credentials SET access_token = ?, updated_at = ? WHERE location_id = ?").run(
      encryptSecret(credential.access_token, config.encryptionKey),
      nowIso(),
      locationId,
    );
    return credential.access_token;
  }
  const refreshToken = decryptSecret(credential.refresh_token_enc, config.encryptionKey);
  const payload = await tokenRequest(
    config,
    new URLSearchParams({
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  );
  const expires = new Date(Date.now() + (payload.expires_in ?? 3600) * 1000).toISOString();
  const accessToken = payload.access_token as string;
  db.prepare("UPDATE google_credentials SET access_token = ?, access_token_expires_at = ?, updated_at = ? WHERE location_id = ?").run(
    encryptSecret(accessToken, config.encryptionKey),
    expires,
    nowIso(),
    locationId,
  );
  return accessToken;
}

async function fetchJson<T>(url: string, init: RequestInit, attempts = 3): Promise<T> {
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
        const waitMs = Number.isFinite(retryAfter) ? retryAfter * 1000 : 400 * 3 ** (attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 10_000)));
        lastError = new Error(`google_http_${response.status}`);
        continue;
      }
      if (!response.ok) {
        const text = (await response.text().catch(() => "")).slice(0, 300);
        throw new Error(`google_http_${response.status}: ${text}`);
      }
      return (await response.json()) as T;
    } catch (error) {
      lastError = error as Error;
      if (attempt === attempts) break;
    }
  }
  throw lastError ?? new Error("google_request_failed");
}

export async function listGoogleAccountsWithToken(accessToken: string): Promise<GoogleAccount[]> {
  const payload = await fetchJson<{ accounts?: GoogleAccount[] }>(
    "https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20",
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  return payload.accounts ?? [];
}

export async function listGoogleLocationsWithToken(
  accessToken: string,
  accountName: string,
): Promise<GoogleBusinessLocation[]> {
  const params = new URLSearchParams({ readMask: "name,title,storefrontAddress,metadata", pageSize: "100" });
  const payload = await fetchJson<{ locations?: GoogleBusinessLocation[] }>(
    `https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations?${params.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  return payload.locations ?? [];
}

export class LiveGoogle implements GoogleGateway {
  readonly mode = "live" as const;
  private readonly db: Db;
  private readonly config: Config;

  constructor(db: Db, config: Config) {
    this.db = db;
    this.config = config;
  }

  async listReviews(location: LocationRow, pageToken?: string): Promise<ReviewPage> {
    if (!location.google_location_name) throw new Error("google_location_not_connected");
    const accessToken = await accessTokenFor(this.db, this.config, location.id);
    const params = new URLSearchParams({ pageSize: "50", orderBy: "updateTime desc" });
    if (pageToken) params.set("pageToken", pageToken);
    return fetchJson<ReviewPage>(
      `https://mybusiness.googleapis.com/v4/${location.google_location_name}/reviews?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
  }

  async updateReply(location: LocationRow, reviewName: string, comment: string): Promise<void> {
    const accessToken = await accessTokenFor(this.db, this.config, location.id);
    await fetchJson(`https://mybusiness.googleapis.com/v4/${reviewName}/reply`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ comment }),
    });
  }

  async deleteReply(location: LocationRow, reviewName: string): Promise<void> {
    const accessToken = await accessTokenFor(this.db, this.config, location.id);
    await fetchJson(`https://mybusiness.googleapis.com/v4/${reviewName}/reply`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }

}

export class SimulatorGoogle implements GoogleGateway {
  readonly mode = "simulator" as const;
  private readonly store = new Map<string, GoogleReview[]>();
  readonly replyCalls: { locationId: string; reviewName: string; comment: string }[] = [];
  simulateFailure = false;

  addReview(
    locationKey: string,
    input: { reviewerName: string; rating: number; comment?: string; createTime?: string; updateTime?: string },
  ): GoogleReview {
    const list = this.store.get(locationKey) ?? [];
    const index = list.length + 1;
    const review: GoogleReview = {
      name: `${locationKey}/reviews/sim_${index}`,
      reviewId: `sim_${index}`,
      reviewer: { displayName: input.reviewerName },
      starRating: Object.entries(STAR).find(([, value]) => value === input.rating)?.[0] ?? "THREE",
      comment: input.comment,
      createTime: input.createTime ?? nowIso(),
      updateTime: input.updateTime ?? input.createTime ?? nowIso(),
    };
    list.unshift(review);
    this.store.set(locationKey, list);
    return review;
  }

  async listReviews(location: LocationRow): Promise<ReviewPage> {
    if (this.simulateFailure) throw new Error("simulated_google_outage");
    const list = this.store.get(location.google_location_name ?? location.id) ?? [];
    const ratings = list.map((r) => STAR[r.starRating ?? ""] ?? 0).filter((n) => n > 0);
    return {
      reviews: list,
      averageRating: ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : 0,
      totalReviewCount: list.length,
    };
  }

  async updateReply(location: LocationRow, reviewName: string, comment: string): Promise<void> {
    if (this.simulateFailure) throw new Error("simulated_google_outage");
    this.replyCalls.push({ locationId: location.id, reviewName, comment });
    const key = location.google_location_name ?? location.id;
    const list = this.store.get(key) ?? [];
    const review = list.find((r) => r.name === reviewName);
    if (review) review.reviewReply = { comment, updateTime: nowIso() };
  }

  async deleteReply(): Promise<void> {
    if (this.simulateFailure) throw new Error("simulated_google_outage");
  }

}

export function createGoogleGateway(db: Db, config: Config): GoogleGateway {
  return config.google.mode === "live" ? new LiveGoogle(db, config) : new SimulatorGoogle();
}

function starValue(rating: string | undefined): number {
  return STAR[rating ?? ""] ?? 0;
}

function reviewKey(location: LocationRow): string {
  return location.google_location_name ?? location.id;
}

export type SyncResult = {
  fetched: number;
  created: number;
  updated: number;
  complaints: number;
  attributed: number;
  baseline: boolean;
};

/**
 * Pull reviews for a location and reconcile them. Idempotent: a second run with
 * the same page produces no new rows and no duplicate complaints.
 */
export async function syncLocation(
  db: Db,
  gateway: GoogleGateway,
  location: LocationRow,
  now = new Date(),
): Promise<SyncResult> {
  const key = reviewKey(location);
  // "Baseline" means this location has never been synced, not "there are no
  // reviews". Using the review count would make every first review look like
  // history and silently disable attribution.
  const baseline = !location.last_synced_at;

  let pageToken: string | undefined;
  let fetched = 0;
  let created = 0;
  let updated = 0;
  let complaints = 0;
  let attributed = 0;
  let totalReviews = 0;
  let averageRating = 0;

  for (let page = 0; page < 20; page += 1) {
    const result = await gateway.listReviews(location, pageToken);
    totalReviews = result.totalReviewCount ?? totalReviews;
    averageRating = result.averageRating ?? averageRating;
    for (const review of result.reviews) {
      fetched += 1;
      const googleId = review.reviewId || review.name.split("/").pop() || review.name;
      const rating = starValue(review.starRating);
      if (rating < 1 || rating > 5) continue;
      const createTime = review.createTime ?? nowIso();
      const updateTime = review.updateTime ?? createTime;
      const externalReply = review.reviewReply?.comment ?? null;

      const existing = db
        .prepare("SELECT * FROM reviews WHERE tenant_id = ? AND google_review_id = ?")
        .get(location.tenant_id, googleId) as ReviewRow | undefined;
      const tombstoned = db
        .prepare("SELECT 1 AS hit FROM review_tombstones WHERE tenant_id = ? AND google_review_id = ?")
        .get(location.tenant_id, googleId);

      if (tombstoned) continue;

      if (!existing) {
        const sentiment = scoreSentiment(review.comment ?? "", rating);
        const id = `rev_${token(9)}`;
        db.prepare(
          `INSERT INTO reviews (id, tenant_id, location_id, google_review_id, reviewer_name, rating, comment,
             google_create_time, google_update_time, first_seen_at, last_synced_at, sentiment, sentiment_score,
             topics_json, reply_state, reply_text, reply_published_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          location.tenant_id,
          location.id,
          googleId,
          review.reviewer?.displayName ?? null,
          rating,
          review.comment ?? null,
          createTime,
          updateTime,
          now.toISOString(),
          now.toISOString(),
          sentiment.label,
          sentiment.score,
          JSON.stringify(extractTopics(review.comment ?? "")),
          externalReply ? "published_external" : "none",
          externalReply,
          externalReply ? updateTime : null,
        );
        created += 1;

        const row = db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as ReviewRow;
        const recent = Date.parse(createTime) > now.getTime() - 14 * 86_400_000;
        if (recent && (rating <= 2 || URGENT.test(review.comment ?? ""))) {
          createComplaint(db, {
            tenantId: location.tenant_id,
            locationId: location.id,
            reviewId: row.id,
            source: "public_review",
            rating,
            text: review.comment,
            now,
          });
          complaints += 1;
        }
        if (!baseline && attributeReview(db, row, location)) attributed += 1;
        audit(db, location.tenant_id, "system", "review.received", "review", row.id, {
          rating,
          baseline,
        });
      } else {
        const contentRetained = existing.content_purged_at === null;
        const changed = existing.rating !== rating || (contentRetained && existing.comment !== (review.comment ?? null));
        const sentiment = changed && contentRetained ? scoreSentiment(review.comment ?? "", rating) : null;
        db.prepare(
          `UPDATE reviews SET reviewer_name = CASE WHEN content_purged_at IS NULL THEN ? ELSE reviewer_name END,
             rating = ?,
             comment = CASE WHEN content_purged_at IS NULL THEN ? ELSE comment END,
             google_update_time = ?, last_synced_at = ?,
             sentiment = CASE WHEN content_purged_at IS NULL THEN COALESCE(?, sentiment) ELSE sentiment END,
             sentiment_score = CASE WHEN content_purged_at IS NULL THEN COALESCE(?, sentiment_score) ELSE sentiment_score END,
             topics_json = CASE WHEN content_purged_at IS NULL THEN COALESCE(?, topics_json) ELSE topics_json END,
             reply_state = CASE WHEN reply_state = 'none' AND ? IS NOT NULL THEN 'published_external' ELSE reply_state END,
             reply_text = CASE WHEN reply_state = 'none' AND ? IS NOT NULL THEN ? ELSE reply_text END
           WHERE id = ?`,
        ).run(
          review.reviewer?.displayName ?? existing.reviewer_name,
          rating,
          review.comment ?? null,
          updateTime,
          now.toISOString(),
          sentiment?.label ?? null,
          sentiment?.score ?? null,
          sentiment ? JSON.stringify(extractTopics(review.comment ?? "")) : null,
          externalReply,
          externalReply,
          externalReply,
          existing.id,
        );
        if (changed) updated += 1;
        if (rating <= 2 && !existing.complaint_id) {
          createComplaint(db, {
            tenantId: location.tenant_id,
            locationId: location.id,
            reviewId: existing.id,
            source: "public_review",
            rating,
            text: review.comment,
            now,
          });
          complaints += 1;
        }
      }
    }
    if (!result.nextPageToken) break;
    pageToken = result.nextPageToken;
  }

  const day = localDay(now, location.timezone);
  db.prepare(
    `INSERT INTO review_stats (location_id, tenant_id, day, total_reviews, average_rating, new_reviews, captured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(location_id, day) DO UPDATE SET
       total_reviews = excluded.total_reviews,
       average_rating = excluded.average_rating,
       new_reviews = review_stats.new_reviews + excluded.new_reviews,
       captured_at = excluded.captured_at`,
  ).run(location.id, location.tenant_id, day, totalReviews, averageRating, baseline ? 0 : created, now.toISOString());

  if (created > 0 && !baseline) meter(db, location.tenant_id, "review_received", created, { locationId: location.id });
  db.prepare("UPDATE locations SET last_synced_at = ?, updated_at = ? WHERE id = ?").run(now.toISOString(), now.toISOString(), location.id);
  void key;
  return { fetched, created, updated, complaints, attributed, baseline };
}

/**
 * Match a new review to a request by first name inside the request's window.
 * This is a heuristic and is labelled as such in the API; holdout lift is the
 * causal measure. Click-through is measured separately and exactly.
 */
export function attributeReview(db: Db, review: ReviewRow, location: LocationRow): boolean {
  if (review.attribution_request_id) return false;
  const reviewerFirst = firstName(review.reviewer_name);
  if (!reviewerFirst) return false;

  const candidates = db
    .prepare(
      `SELECT r.*, c.name AS customer_name FROM requests r
       JOIN customers c ON c.id = r.customer_id
       WHERE r.location_id = ? AND r.status IN ('sent','clicked','holdout','reviewed')
         AND julianday(r.created_at) <= julianday(?)
         AND julianday(r.created_at) + r.attribution_window_days >= julianday(?)
         AND NOT EXISTS (SELECT 1 FROM reviews x WHERE x.attribution_request_id = r.id)
       ORDER BY CASE WHEN r.clicked_at IS NOT NULL THEN 0 ELSE 1 END, r.created_at DESC`,
    )
    .all(location.id, review.google_create_time, review.google_create_time) as RequestRowWithCustomer[];

  const match = candidates.find((candidate) => firstName(candidate.customer_name) === reviewerFirst);
  if (!match) return false;

  db.prepare(
    "UPDATE reviews SET attribution_request_id = ?, attribution_method = 'name_match' WHERE id = ?",
  ).run(match.id, review.id);
  db.prepare("UPDATE requests SET status = 'reviewed', updated_at = ? WHERE id = ?").run(nowIso(), match.id);
  audit(db, location.tenant_id, "system", "review.attributed", "review", review.id, {
    requestId: match.id,
    method: "name_match",
    holdout: match.holdout === 1,
  });
  return true;
}

type RequestRowWithCustomer = {
  id: string;
  customer_name: string;
  holdout: number;
  clicked_at: string | null;
};

export function setReplyDraft(
  db: Db,
  tenantId: string,
  reviewId: string,
  text: string,
  state: "draft" | "approved" | "rejected",
  actor: string,
): { ok: boolean; violations: string[] } {
  const review = db.prepare("SELECT * FROM reviews WHERE id = ? AND tenant_id = ?").get(reviewId, tenantId) as
    | ReviewRow
    | undefined;
  if (!review) return { ok: false, violations: ["review_not_found"] };
  if (state === "approved" || state === "draft") {
    const violations = lintReply(text);
    if (violations.length > 0) return { ok: false, violations };
  }
  db.prepare("UPDATE reviews SET reply_text = ?, reply_state = ?, reply_error = NULL WHERE id = ?").run(text, state, reviewId);
  audit(db, tenantId, actor, `reply.${state}`, "review", reviewId, { length: text.length });
  return { ok: true, violations: [] };
}

export async function publishApprovedReplies(
  db: Db,
  gateway: GoogleGateway,
  now = new Date(),
): Promise<{ published: number; failed: number }> {
  const approved = db
    .prepare("SELECT * FROM reviews WHERE reply_state = 'approved' AND reply_text IS NOT NULL LIMIT 25")
    .all() as ReviewRow[];
  let published = 0;
  let failed = 0;

  for (const review of approved) {
    const location = db.prepare("SELECT * FROM locations WHERE id = ?").get(review.location_id) as LocationRow | undefined;
    if (!location?.google_location_name) {
      db.prepare("UPDATE reviews SET reply_state = 'failed', reply_error = 'location_not_connected' WHERE id = ?").run(review.id);
      failed += 1;
      continue;
    }
    const reviewName = `${location.google_location_name}/reviews/${review.google_review_id}`;
    try {
      await gateway.updateReply(location, reviewName, review.reply_text ?? "");
      db.prepare(
        "UPDATE reviews SET reply_state = 'published', reply_published_at = ?, reply_error = NULL, reply_attempts = reply_attempts + 1 WHERE id = ?",
      ).run(now.toISOString(), review.id);
      meter(db, review.tenant_id, "reply_published", 1, { reviewId: review.id });
      audit(db, review.tenant_id, "worker", "reply.published", "review", review.id, { attempts: review.reply_attempts + 1 });
      published += 1;
    } catch (error) {
      const attempts = review.reply_attempts + 1;
      const state = attempts >= 3 ? "failed" : "approved";
      db.prepare("UPDATE reviews SET reply_state = ?, reply_error = ?, reply_attempts = ? WHERE id = ?").run(
        state,
        (error as Error).message.slice(0, 200),
        attempts,
        review.id,
      );
      audit(db, review.tenant_id, "worker", "reply.publish_failed", "review", review.id, { attempts });
      failed += 1;
    }
  }
  return { published, failed };
}

export function purgeGoogleContent(db: Db, config: Config, now = new Date()): { reviews: number; stats: number } {
  const contentCutoff = addDays(now.toISOString(), -config.google.contentRetentionDays);
  // Rows created before the summary fix may still contain review text. Scrub
  // them before redacting or deleting the review they point at.
  db.prepare(
    `UPDATE complaints SET summary = CASE WHEN source = 'public_review' THEN 'Public review (content purged)' ELSE 'Private feedback (content purged)' END
     WHERE review_id IN (SELECT id FROM reviews WHERE content_purged_at IS NULL AND first_seen_at < ?)`,
  ).run(contentCutoff);
  let removed = 0;
  if (config.google.strictContentRetention) {
    // Strict mode removes the record rather than fabricating a neutral rating.
    // The tombstone keeps the Google ID so a later poll cannot re-import it.
    // The aggregate review_stats rows remain, so trend reporting still works.
    db.prepare(
      `INSERT OR IGNORE INTO review_tombstones (tenant_id, google_review_id, purged_at)
       SELECT tenant_id, google_review_id, ? FROM reviews
       WHERE content_purged_at IS NULL AND first_seen_at < ?`,
    ).run(now.toISOString(), contentCutoff);
    db.prepare(
      "UPDATE complaints SET review_id = NULL WHERE review_id IN (SELECT id FROM reviews WHERE content_purged_at IS NULL AND first_seen_at < ?)",
    ).run(contentCutoff);
    const deleted = db.prepare("DELETE FROM reviews WHERE content_purged_at IS NULL AND first_seen_at < ?").run(contentCutoff);
    removed = Number(deleted.changes ?? 0);
  } else {
    const redacted = db
      .prepare(
        `UPDATE reviews SET reviewer_name = NULL, comment = NULL, content_purged_at = ?,
           sentiment = NULL, sentiment_score = NULL
         WHERE content_purged_at IS NULL AND first_seen_at < ?`,
      )
      .run(now.toISOString(), contentCutoff);
    removed = Number(redacted.changes ?? 0);
  }
  const statsCutoff = addDays(now.toISOString(), -config.google.metricsRetentionDays).slice(0, 10);
  const stats = db.prepare("DELETE FROM review_stats WHERE day < ?").run(statsCutoff);
  return { reviews: removed, stats: Number(stats.changes ?? 0) };
}

export function markRequestReviewed(db: Db, tenantId: string, customerId: string): number {
  const open = db
    .prepare("SELECT id FROM requests WHERE tenant_id = ? AND customer_id = ? AND status IN ('sent','clicked')")
    .all(tenantId, customerId) as { id: string }[];
  for (const request of open) cancelRequest(db, request.id, "expired", "review_recorded_externally");
  return open.length;
}
