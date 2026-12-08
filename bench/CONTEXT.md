# bench — contract

## Inputs

- The real request, worker, Google-sync, attribution and reporting modules.
- A temporary SQLite database.
- 3,000 synthetic customers with equal organic review rates in the treated and control arms.
- `MemoryTransport` and `SimulatorGoogle`; no network.

## Process

`load.ts` creates the tenant, location, API key and service events, records clicks through the public token path, runs the worker until the queue is empty, forces a Google sync, and measures reporting. The synthetic rates are an input, not a product result.

## Outputs

`results.json` containing timings, storage, funnel counts and the holdout calculation. The committed result is evidence for the README and [../docs/benchmarks.md](../docs/benchmarks.md). The benchmark creates a random tenant ID, so the holdout split and sample rates vary slightly between runs.

## Check

```bash
npm run bench
```

The result must remain a near-null lift when treated and control rates are equal. A benchmark that reports a large positive lift from equal rates is broken. Do not use this benchmark as a production SLA; it excludes provider latency and runs on a local SSD.
