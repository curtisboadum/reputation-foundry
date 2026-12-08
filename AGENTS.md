# Reputation Foundry — agent guide

Read [README](README.md), [CONTEXT](CONTEXT.md) and [architecture](docs/architecture.md) before changing shared behaviour. The policy, consent, retention and tenant-isolation rules are product requirements, not implementation details.

## Working process

This repository follows the cross-project contract in `~/.AGENTS.md` and the `swarm-default` skill. For changes beyond a single reversible edit:

1. Freeze the contract and split disjoint writable scopes before editing.
2. Write the failing test first and keep the red output.
3. Implement, then keep the green output.
4. Run an independent fresh-context review; record findings and dispositions in [docs/reviews.md](docs/reviews.md).
5. Re-run `npm run check` yourself. Run `npm run bench` only when a performance or capacity claim changes.
6. Never report a review, test or measurement that was not actually run.

`codebuff.json` is configured to run `npm run check` after matching file
changes. That is a verification gate, not a substitute for the independent review
step.

## Where to go

| Task | Read first | Then |
|---|---|---|
| Understand the system | [CONTEXT.md](CONTEXT.md) | [docs/architecture.md](docs/architecture.md) |
| Change request/policy behaviour | [src/CONTEXT.md](src/CONTEXT.md) | [docs/compliance.md](docs/compliance.md), `tests/policy.test.ts` |
| Add a provider | [src/CONTEXT.md](src/CONTEXT.md) | `src/messaging.ts` or `src/google.ts`, adapter contract tests |
| Change the schema | [src/CONTEXT.md](src/CONTEXT.md) | `src/db.ts`, migration test, [docs/security.md](docs/security.md) |
| Change HTTP or auth | [src/CONTEXT.md](src/CONTEXT.md) | `tests/security.test.ts`, `tests/failures.test.ts` |
| Change tests | [tests/CONTEXT.md](tests/CONTEXT.md) | `npm test` |
| Change benchmarks | [bench/CONTEXT.md](bench/CONTEXT.md) | `npm run bench` |
| Change discovery evidence | [discovery/CONTEXT.md](discovery/CONTEXT.md) | cite the source and date |
| Change documentation | [docs/CONTEXT.md](docs/CONTEXT.md) | `npm run docs:check` |

## Invariants

1. No rating gate, incentive, fake review, staff quota or selective solicitation. Do not add a setting that enables one.
2. Every tenant-scoped query includes `tenant_id`; cross-tenant IDs return 404, not 403.
3. Review text and reviewer names are purged on the retention schedule; complaints never copy review text.
4. Live webhooks fail closed when their secret is missing.
5. A retry must not create a second message or a second request.
6. Passing tests do not authorize live provider calls, outreach or deployment.
7. Do not commit `.env`, `data/`, `*.db`, credentials, customer data or benchmark output containing PII.
8. Update the relevant `CONTEXT.md` and the evidence links when behaviour changes.

## Check

```bash
npm run typecheck && npm test && npm run docs:check && npm audit --omit=dev
```
