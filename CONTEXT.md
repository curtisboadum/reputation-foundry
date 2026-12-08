# Reputation Foundry — project contract

## Identity

A production-shaped reference implementation and template for building an AI reputation management system for local service businesses. Google-first, multi-tenant, consent-aware and measurable against a randomised holdout.

This is **not** a hosted service. It runs locally with simulators by default. Live Google, messaging, billing and LLM integrations require credentials or external approval.

## Stack

- Node 24+ with native TypeScript execution and `node:sqlite`.
- Two runtime dependencies: `libphonenumber-js` and `qrcode`.
- One SQLite database in WAL mode; one HTTP process and one worker process.
- No build step, no container runtime, no external queue or managed database.

## Where the truth lives

| Fact | Home |
|---|---|
| Product positioning and quick start | [README.md](README.md) |
| Current architecture and invariants | [docs/architecture.md](docs/architecture.md) |
| Policy and retention rules | [docs/compliance.md](docs/compliance.md) |
| Threat model and known gaps | [docs/security.md](docs/security.md) |
| Measured evidence and limits | [docs/case-study.md](docs/case-study.md), [docs/benchmarks.md](docs/benchmarks.md) |
| Operating sequence | [docs/runbook.md](docs/runbook.md) |
| Licence and reuse terms | [LICENSE](LICENSE) |
| Schema and migrations | [src/db.ts](src/db.ts) |
| Policy implementation | [src/policy.ts](src/policy.ts) |
| Request lifecycle | [src/requests.ts](src/requests.ts) |
| Google sync, attribution and retention | [src/google.ts](src/google.ts) |
| HTTP surface | [src/server.ts](src/server.ts), [src/routes/](src/routes/), [src/http/](src/http/) |
| Worker and recovery | [src/worker.ts](src/worker.ts) |

## Scope

- **Local reference implementation:** request lifecycle, policy, consent, suppression, quiet hours, duplicate prevention, follow-up, opt-out, simulators, Google sync against the simulator, attribution, complaints, AI fallback/templates, billing state, retention, HTTP auth/CSRF/rate limits, backup and migrations.
- **Live adapters:** Google Business Profile API, Twilio, Resend, Meta WhatsApp, Stripe and hosted LLM run through the same interfaces when credentials and approval are configured.
- **Production data:** conversion, click-through, holdout lift, provider deliverability and support cost depend on the deployment and its traffic.
- **Security posture:** documented in [docs/security.md](docs/security.md).

## Check

Run from the repository root:

```bash
npm run typecheck && npm test && npm run docs:check && npm audit --omit=dev
```

The benchmark is a separate, slower check:

```bash
npm run bench
```

## Folders

Each working folder has a `CONTEXT.md` with inputs, process, output and check. Those contracts are the routing layer; they deliberately do not duplicate the architecture document.

- [src/CONTEXT.md](src/CONTEXT.md)
- [tests/CONTEXT.md](tests/CONTEXT.md)
- [bench/CONTEXT.md](bench/CONTEXT.md)
- [discovery/CONTEXT.md](discovery/CONTEXT.md)
- [docs/CONTEXT.md](docs/CONTEXT.md)
- [scripts/CONTEXT.md](scripts/CONTEXT.md)
