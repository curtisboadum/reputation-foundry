export type TenantRow = {
  id: string;
  name: string;
  slug: string;
  plan: string;
  status: string;
  timezone: string;
  trial_ends_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_start: string | null;
  grace_until: string | null;
  requests_this_period: number;
  settings_json: string;
  created_at: string;
};

export type LocationRow = {
  id: string;
  tenant_id: string;
  name: string;
  address: string | null;
  timezone: string;
  google_account_name: string | null;
  google_location_name: string | null;
  place_id: string | null;
  review_url: string | null;
  quiet_start_hour: number;
  quiet_end_hour: number;
  daily_cap: number;
  active: number;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
};

export type CustomerRow = {
  id: string;
  tenant_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  created_at: string;
};

export type ConsentRow = {
  id: string;
  tenant_id: string;
  customer_id: string;
  channel: string;
  status: string;
  basis: string;
  source: string;
  captured_at: string;
  ip_hash: string | null;
  text_version: string | null;
};

export type ServiceEventRow = {
  id: string;
  tenant_id: string;
  location_id: string;
  customer_id: string;
  external_id: string;
  completed_at: string;
  service_type: string | null;
  staff_name: string | null;
  amount_cents: number | null;
  metadata_json: string;
  created_at: string;
};

export type RequestRow = {
  id: string;
  tenant_id: string;
  location_id: string;
  customer_id: string;
  service_event_id: string;
  channel: string;
  variant: string;
  token: string;
  status: string;
  scheduled_at: string | null;
  sent_at: string | null;
  clicked_at: string | null;
  follow_up_at: string | null;
  follow_up_sent_at: string | null;
  expires_at: string;
  attribution_window_days: number;
  holdout: number;
  reasons_json: string;
  created_at: string;
  updated_at: string;
};

export type MessageRow = {
  id: string;
  tenant_id: string;
  request_id: string;
  channel: string;
  recipient: string;
  template: string;
  body: string;
  provider: string;
  provider_message_id: string | null;
  status: string;
  attempts: number;
  last_error: string | null;
  next_attempt_at: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  created_at: string;
};

export type ReviewRow = {
  id: string;
  tenant_id: string;
  location_id: string;
  google_review_id: string;
  reviewer_name: string | null;
  rating: number;
  comment: string | null;
  google_create_time: string;
  google_update_time: string;
  first_seen_at: string;
  last_synced_at: string;
  sentiment: string | null;
  sentiment_score: number | null;
  topics_json: string;
  reply_state: string;
  reply_text: string | null;
  reply_published_at: string | null;
  reply_error: string | null;
  reply_attempts: number;
  complaint_id: string | null;
  attribution_request_id: string | null;
  attribution_method: string | null;
  content_purged_at: string | null;
};

export type ComplaintRow = {
  id: string;
  tenant_id: string;
  location_id: string;
  review_id: string | null;
  customer_id: string | null;
  source: string;
  severity: string;
  status: string;
  summary: string;
  sla_due_at: string | null;
  resolution: string | null;
  created_at: string;
  acknowledged_at: string | null;
  resolved_at: string | null;
  escalated_at: string | null;
};
