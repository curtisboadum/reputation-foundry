import type { App } from "../http/app.ts";
import { HttpError } from "../http/errors.ts";
import { formValue, html, parseForm, redirect } from "../http/respond.ts";
import type { AddRoute } from "../http/types.ts";
import { authLayout } from "../http/views.ts";
import { scoreSentiment } from "../ai.ts";
import { createComplaint } from "../complaints.ts";
import { audit } from "../db.ts";
import { googleReviewUrl } from "../messaging.ts";
import { markClicked, optOut } from "../requests.ts";
import type { CustomerRow, LocationRow, RequestRow } from "../types.ts";
import { escapeHtml, nowIso, token } from "../util.ts";

export function registerPublic(add: AddRoute, app: App): void {
  const { db } = app;

  add("GET", "/r/:token", async ({ res, params }) => {
    const clicked = markClicked(db, params.token!);
    if (!clicked) throw new HttpError(404, "request_not_found");
    if (!clicked.reviewUrl) throw new HttpError(404, "review_link_missing");
    redirect(res, clicked.reviewUrl, 302);
  });

  add("GET", "/f/:token", async ({ res, params, url }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const location = db.prepare("SELECT * FROM locations WHERE id = ?").get(request.location_id) as LocationRow;
    const tenant = app.tenantById(request.tenant_id)!;
    const reviewUrl = googleReviewUrl(location.place_id, location.review_url);
    const thanks = url.searchParams.get("thanks");
    const body = `<h1>${escapeHtml(tenant.name)}</h1><p class="lede">${escapeHtml(location.name)}</p>
      ${thanks ? `<div class="notice">Thank you. Your feedback has been sent to the business.</div>` : ""}
      <div class="card"><p>If you have a minute, an honest Google review helps other people decide who to trust.</p>
      ${reviewUrl ? `<p><a href="/r/${encodeURIComponent(request.token)}" style="display:inline-block;background:#1c5d4f;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Leave a Google review</a></p>` : ""}
      <p class="small muted">Or send private feedback to the business — this is available to everyone, whether or not you leave a review.</p>
      <form method="post" action="/f/${encodeURIComponent(request.token)}">
        <label>How was it? (optional)</label><select name="rating"><option value="">Prefer not to say</option><option value="5">5 — excellent</option><option value="4">4 — good</option><option value="3">3 — okay</option><option value="2">2 — poor</option><option value="1">1 — bad</option></select>
        <label>Anything we should know?</label><textarea name="comment" rows="4" maxlength="2000"></textarea>
        <div style="margin-top:10px"><button type="submit">Send private feedback</button></div>
      </form></div>`;
    html(res, 200, authLayout("Share your experience", body));
  });

  add("POST", "/f/:token", async ({ res, params, raw }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const form = parseForm(raw);
    const rating = Number(formValue(form, "rating", 2)) || null;
    const comment = formValue(form, "comment", 2000);
    if (!rating && !comment) return redirect(res, `/f/${encodeURIComponent(request.token)}?thanks=1`, 303);
    db.prepare("INSERT INTO feedback (id, tenant_id, location_id, request_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      `fbk_${token(9)}`,
      request.tenant_id,
      request.location_id,
      request.id,
      rating,
      comment || null,
      nowIso(),
    );
    const sentiment = comment ? scoreSentiment(comment, rating ?? 3) : null;
    if ((rating !== null && rating <= 3) || (rating === null && sentiment?.label === "negative")) {
      createComplaint(db, {
        tenantId: request.tenant_id,
        locationId: request.location_id,
        customerId: request.customer_id,
        source: "private_feedback",
        rating,
        text: comment,
      });
    }
    audit(db, request.tenant_id, "customer", "feedback.received", "request", request.id, { rating });
    redirect(res, `/f/${encodeURIComponent(request.token)}?thanks=1`, 303);
  });

  add("GET", "/u/:token", async ({ res, params }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const tenant = app.tenantById(request.tenant_id)!;
    html(
      res,
      200,
      authLayout(
        "Unsubscribe",
        `<div class="card"><p>Stop all review requests from <b>${escapeHtml(tenant.name)}</b>?</p>
        <form method="post" action="/u/${encodeURIComponent(request.token)}"><button type="submit">Yes, stop contacting me</button></form></div>`,
      ),
    );
  });

  add("POST", "/u/:token", async ({ res, params }) => {
    const request = db.prepare("SELECT * FROM requests WHERE token = ?").get(params.token!) as RequestRow | undefined;
    if (!request) throw new HttpError(404, "request_not_found");
    const customer = db.prepare("SELECT * FROM customers WHERE id = ?").get(request.customer_id) as CustomerRow;
    const address = request.channel === "email" ? customer.email : customer.phone;
    if (address) optOut(db, request.tenant_id, request.channel, address, "unsubscribe_link");
    html(res, 200, authLayout("Done", `<div class="notice">You will not be contacted again by this business.</div>`));
  });
}
