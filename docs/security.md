# Security

## 1. Scope and assumptions

The product handles customer names, phone numbers, email addresses, review text,
private feedback and provider credentials. It is a single-tenant-per-row SaaS with
a shared database file. The operator is trusted; tenants are not trusted with
each other's data.

Threats considered: cross-tenant access, credential stuffing, session theft,
CSRF, token guessing, webhook forgery, provider key leakage, SQL injection, XSS,
unsafe redirects, denial of service, backup theft, and data retained past policy.

## 2. Controls

| Area | Control | Evidence |
|---|---|---|
| Passwords | scrypt (N=16384 default), 16-byte salt, 64-byte hash, timing-safe compare | `util.ts`, auth tests |
| Sessions | 32-byte random token, only SHA-256 hash stored; HttpOnly, SameSite=Lax, Secure in production; absolute expiry | `http/auth.ts`, `security.test.ts` |
| CSRF | Per-session secret, hidden `_csrf`, origin check on state-changing form posts | security tests |
| API keys | 32-byte secret, prefix for lookup, SHA-256(secret + server pepper) stored, never recoverable | `onboarding.ts`, API tests |
| Login throttling | 10 attempts / 15 min / IP, plus global HTTP rate limit | `http/rate-limit.ts` |
| Tenant isolation | Every query is scoped by `tenant_id`; cross-tenant IDs return 404, not 403 | security tests |
| SQL injection | All values are bound parameters; dynamic SQL is limited to fixed column fragments | code review |
| XSS | All HTML interpolation uses `escapeHtml`; JSON content type on API | security test with `<script>` |
| Open redirect | `/r/:token` redirects only to the stored Google review URL or a `placeid` URL; no user-supplied redirect parameter | `routes/public.ts` |
| Tokens | 24-byte base64url request tokens (shared by the review, feedback and unsubscribe links); 32-byte session tokens; unique indexes | schema |
| Provider secrets | AES-256-GCM, random 96-bit IV, auth tag, versioned envelope; 32-byte key from env | `secrets.ts` |
| Webhooks | Twilio HMAC-SHA1, Stripe HMAC-SHA256 with 5-min window, Resend Svix HMAC, WhatsApp `X-Hub-Signature-256`, Google Pub/Sub shared token | `security.test.ts` |
| Fail closed | Live Twilio/Resend/WhatsApp/Stripe modes reject unsigned or unconfigured webhooks | server guard |
| Retention | Review name/comment/sentiment purged at 30 days; complaint summaries never copy review text; strict mode deletes the row | retention tests |
| Audit | Logins, key creation, request lifecycle, replies, complaints, billing | `audit_log` |
| Rate limiting | Fixed window in the shared SQLite database; survives restart and coordinates every process on that database; login stricter than general HTTP | `http/rate-limit.ts`, `security.test.ts` |
| Dependencies | Two runtime packages; `npm audit --omit=dev` reports 0 vulnerabilities on 2026-12-08 | audit output |
| Backups | `VACUUM INTO` snapshot; operator must encrypt and expire on the 30-day schedule | CLI + deploy.md |

## 3. Verified security tests

`tests/security.test.ts` covers:

- unauthenticated admin routes redirect to login;
- a viewer cannot perform writes;
- one tenant cannot read or reply to another tenant's review (404);
- a missing CSRF token is rejected, and a valid token from a foreign Origin is
  rejected;
- HTML in a review comment is escaped, not executed;
- Twilio webhooks reject a bad signature and accept a valid one;
- Stripe live webhooks reject an unsigned event and accept a correctly signed one;
- a flood of requests is rate limited, the window is shared by two server
  instances, and it survives a restart;
- a deleted session cannot be replayed;
- review content is not exposed after the retention purge.

`tests/failures.test.ts` adds lease contention, expired lease recovery, Google
outage isolation, duplicate tick safety, reply retry/fail-closed, complaint
escalation and strict retention.

## 4. Known gaps and residual risk

These are real; they are listed so a buyer does not discover them after signing.

1. **No MFA and no SSO.** Passwords plus sessions only. Add TOTP before selling to
   businesses with multiple staff.
2. **No fine-grained RBAC.** Roles exist (`owner`, `admin`, `viewer`) but the admin
   UI checks write permission broadly, not per resource. A viewer is read-only;
   an admin can do everything an owner can except billing/tenant settings in
   intent, not enforcement.
3. **Rate limiting is shared through one database, not a distributed store.** It
   survives a restart and coordinates every process using the same SQLite file,
   but two deployments with separate databases do not share counters. Move to
   Redis if the service is split across regions or databases.
4. **Access logs can capture review tokens.** `/r/:token` is a URL. Caddy access
   logging is off by default, but if enabled, redact the path or exclude `/r/`,
   `/f/` and `/u/`. The tokens are not passwords but they reveal a customer's
   request context.
5. **No encryption at rest for the SQLite file.** Tokens are encrypted
   individually; customer rows are plaintext. Use full-disk encryption or a
   provider volume with encryption, and encrypt backups.
6. **No automated customer-level erasure.** `GET /api/v1/export` exists; deleting
   one customer completely is a manual SQL operation. This is a GDPR gap at
   scale.
7. **No virus scanning or file uploads.** The product accepts text only; this is
   a smaller surface, not a completed control.
8. **LLM endpoint is operator-configured.** A malicious `LLM_BASE_URL` could
   exfiltrate review text. Treat env access as root access; do not expose it to
   tenants.
9. **Webhook replay.** Stripe event IDs are deduplicated; Twilio/WhatsApp status
   callbacks are idempotent updates but not replay-protected. They can only change
   a message's delivery status.
10. **No external penetration test.** The evidence is automated tests and code
    review, not a third-party assessment.

## 5. Incident response

1. Rotate `SESSION_SECRET` (invalidates sessions), `API_KEY_PEPPER` (invalidates
   API keys) and `ENCRYPTION_KEY` (requires re-encrypting provider tokens; keep
   the old key until migration).
2. Disable the affected tenant (`status='suspended'`) or the provider mode
   (`*_MODE=simulator`) to stop outbound traffic.
3. Preserve `audit_log`, `messages`, `webhook_events` and journald logs.
4. Notify affected tenants and, where required, the privacy regulator within the
   statutory window.
5. Restore from a pre-incident backup only after identifying the entry point.

## 6. Reporting

Report suspected vulnerabilities privately through GitHub Security Advisories on
this repository. Do not open a public issue containing credentials, customer
data or an exploitable proof of concept. The root [SECURITY.md](../SECURITY.md)
defines scope and the disclosure expectation.

A deployed instance should publish `/.well-known/security.txt` with its operator
contact. The application does not invent one.
