# tests — contract

## Inputs

- Source modules in [../src](../src).
- A fresh temporary SQLite database per fixture.
- Local HTTP servers bound to ephemeral ports.
- Provider simulators; no network access to Google, Twilio, Resend, Meta, Stripe or an LLM.

## Process

Each suite creates its own fixture, exercises the public function or HTTP route, and asserts durable state as well as the response. Failure tests deliberately exercise lease contention, retries, webhook rejection, retention and provider outages. Security tests cover cross-tenant access, CSRF, Origin, XSS, session replay and rate limits.

## Outputs

A pass/fail result from Node's built-in test runner. There are **58** tests across eight suites. No snapshots and no shared global state.

## Check

```bash
npm test
```

Tests run serially (`--test-concurrency=1`) because some fixtures exercise rate limits and worker leases. A flaky test is a product bug, not a reason to raise a timeout. A test that needs a live provider belongs in a manual smoke checklist, not this suite.
