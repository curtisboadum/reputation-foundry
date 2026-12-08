export type Metrics = {
  requests: number;
  errors: number;
  sent: number;
  published: number;
  startedAt: number;
};

export const metrics: Metrics = { requests: 0, errors: 0, sent: 0, published: 0, startedAt: Date.now() };

export function renderMetrics(values: {
  tenants: number;
  reviews: number;
  openComplaints: number;
}): string {
  return [
    "# HELP reputation_foundry_http_requests_total HTTP requests handled.",
    "# TYPE reputation_foundry_http_requests_total counter",
    `reputation_foundry_http_requests_total ${metrics.requests}`,
    "# TYPE reputation_foundry_http_errors_total counter",
    `reputation_foundry_http_errors_total ${metrics.errors}`,
    "# TYPE reputation_foundry_tenants gauge",
    `reputation_foundry_tenants ${values.tenants}`,
    "# TYPE reputation_foundry_reviews_total gauge",
    `reputation_foundry_reviews_total ${values.reviews}`,
    "# TYPE reputation_foundry_complaints_open gauge",
    `reputation_foundry_complaints_open ${values.openComplaints}`,
    "# TYPE reputation_foundry_uptime_seconds gauge",
    `reputation_foundry_uptime_seconds ${Math.round((Date.now() - metrics.startedAt) / 1000)}`,
    "",
  ].join("\n");
}
