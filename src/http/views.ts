import { escapeHtml } from "../util.ts";
import type { ReviewRow } from "../types.ts";
import type { Auth } from "./types.ts";

const CSS = `
:root{color-scheme:light;--ink:#16181d;--muted:#68707d;--line:#e3e6eb;--bg:#f7f8fa;--card:#fff;--accent:#1c5d4f;--warn:#a14a12;--bad:#a12828}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
header{border-bottom:1px solid var(--line);background:var(--card)}.wrap{max-width:1120px;margin:0 auto;padding:0 20px}
header .wrap{display:flex;gap:18px;align-items:center;height:58px}header b{font-size:15px;letter-spacing:-.01em}
nav{display:flex;gap:14px;flex-wrap:wrap}nav a{color:var(--muted);text-decoration:none;font-size:14px}nav a:hover{color:var(--ink)}
main{padding:28px 0 60px}h1{font-size:26px;letter-spacing:-.02em;margin:0 0 4px}h2{font-size:17px;margin:26px 0 10px}
p.lede{color:var(--muted);margin:0 0 20px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px}.card .n{font-size:28px;font-weight:650;letter-spacing:-.02em}
.card .l{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);vertical-align:top;font-size:14px}th{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);background:#fbfbfc}
tr:last-child td{border-bottom:0}.muted{color:var(--muted)}.small{font-size:13px}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;font-size:12px;background:#eef1f4;color:#39404a}
.badge.good{background:#e6f3ee;color:#1c5d4f}.badge.warn{background:#fdf0e6;color:#8a4a12}.badge.bad{background:#fbeaea;color:#8f2626}
form.inline{display:inline}textarea,input,select{font:inherit;border:1px solid #cfd5dd;border-radius:7px;padding:8px 10px;width:100%;background:#fff}
label{display:block;font-size:13px;color:var(--muted);margin:10px 0 4px}button{font:inherit;border:0;border-radius:7px;padding:9px 14px;background:var(--accent);color:#fff;cursor:pointer}
button.secondary{background:#e9edf1;color:#20252c}button.danger{background:#8f2626}.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.review{border:1px solid var(--line);background:var(--card);border-radius:10px;padding:16px;margin-bottom:12px}.stars{color:#b4791a;letter-spacing:2px}
code{background:#eef1f4;padding:1px 5px;border-radius:4px;font-size:13px}pre{background:#111;color:#eee;padding:14px;border-radius:8px;overflow:auto;font-size:12px}
.auth{max-width:420px;margin:60px auto}.error{background:#fbeaea;color:#8f2626;padding:10px 12px;border-radius:8px;margin-bottom:12px}
.notice{background:#e6f3ee;color:#174e42;padding:10px 12px;border-radius:8px;margin-bottom:12px}
`;

export function layout(title: string, body: string, auth: Auth | null, tenantName: string): string {
  const nav =
    auth && auth.kind === "session"
      ? `<nav><a href="/">Dashboard</a><a href="/reviews">Reviews</a><a href="/requests">Requests</a><a href="/complaints">Complaints</a><a href="/locations">Locations</a><a href="/settings">Settings</a><a href="/onboarding">Onboarding</a></nav>`
      : "";
  const logout = auth && auth.kind === "session"
    ? `<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${escapeHtml(auth.csrf ?? "")}"><button class="secondary" type="submit">Sign out</button></form>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Reputation Foundry</title><style>${CSS}</style></head><body>
<header><div class="wrap"><b>Reputation Foundry</b>${nav}<span style="flex:1"></span><span class="muted small">${escapeHtml(tenantName)}</span>${logout}</div></header>
<main><div class="wrap">${body}</div></main></body></html>`;
}

export function authLayout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Reputation Foundry</title><style>${CSS}</style></head><body>
<main><div class="wrap"><div class="auth"><h1>Reputation Foundry</h1><p class="lede">${escapeHtml(title)}</p>${body}</div></div></main></body></html>`;
}

export function badge(state: string): string {
  const cls = ["published", "reviewed", "resolved", "sent", "clicked", "active"].includes(state)
    ? "good"
    : ["failed", "dead", "opted_out", "escalated", "suspended"].includes(state)
      ? "bad"
      : ["draft", "approved", "past_due", "open"].includes(state)
        ? "warn"
        : "";
  return `<span class="badge ${cls}">${escapeHtml(state.replaceAll("_", " "))}</span>`;
}

export function fmtDate(value: string | null): string {
  if (!value) return "—";
  return value.replace("T", " ").slice(0, 16);
}

export function reviewCard(review: ReviewRow, csrf: string): string {
  const stars = "★".repeat(review.rating) + "☆".repeat(5 - review.rating);
  const state = review.reply_state;
  const canReply = ["none", "draft", "approved"].includes(state);
  return `<div class="review">
      <div class="row"><span class="stars">${stars}</span><b>${escapeHtml(review.reviewer_name ?? "Google reviewer")}</b>
      <span class="muted small">${fmtDate(review.google_create_time)}</span><span style="flex:1"></span>${badge(state)}</div>
      <p>${escapeHtml(review.comment ?? "(rating only — review text purged under the 30-day Google content rule)")}</p>
      ${state === "published" ? `<p class="small muted"><b>Your reply:</b> ${escapeHtml(review.reply_text ?? "")}</p>` : ""}
      ${canReply ? `<form method="post" action="/admin/reviews/${review.id}/reply">
        <input type="hidden" name="_csrf" value="${escapeHtml(csrf)}">
        <label>Reply draft</label><textarea name="text" rows="3" maxlength="900">${escapeHtml(review.reply_text ?? "")}</textarea>
        <div class="row" style="margin-top:8px"><button name="action" value="draft" class="secondary">Save draft</button><button name="action" value="approve">Approve &amp; publish</button></div>
      </form>` : ""}
    </div>`;
}
