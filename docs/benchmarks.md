# Benchmarks

Measured on 2026-12-08 with `npm run bench`. Raw output:
[`bench/results.json`](../bench/results.json).

## 1. Method

- 3,000 unique customers, consents, service events and review requests.
- 10% randomised holdout, 1-minute delay, quiet hours disabled so scheduling does
  not distort throughput.
- `MemoryTransport` (no network); `SimulatorGoogle` (no API latency).
- 900 clicks recorded through the public token path.
- 5% of treated and 5% of control customers "leave" a review (equal rates, null
  effect) so the holdout maths is exercised without inventing a lift.
- One forced sync imports the reviews and runs attribution, drafting and
  complaint detection through the normal worker path.
- Machine: Apple arm64, Node v26.13.1, SQLite 3.54.0, local SSD.

Reproduce:

```bash
npm run bench
```

## 2. Results

| Stage | Result |
|---|---|
| Create 3,000 requests (customer + consent + event + request) | 1.4-1.5 s, **~2,000/s**, ~0.5 ms each |
| Send 2,688-2,758 messages (28-29 ticks, batch 500) | **~2,900-3,140 sends/s**; tick p50 **31-33 ms**, p95 **38-40 ms** |
| Record 900 clicks | **~10,000/s** |
| Sync 147-150 reviews + attribute + draft + complaints | **~2.3 s** total (~15 ms/review) |
| Reporting summary over 30 days | **4 ms** |
| Database file | **9.41-9.48 MB**, **~3,300 bytes/request** |
| Click-through in the synthetic run | 32.6-33.5% (constructed, not a product result) |
| Treated review rate | 4.89-5.02% |
| Control review rate | 4.81-4.96% |
| Lift | -0.06 to +0.21 percentage points |
| Two-proportion p-value | 0.87-0.97 (never significant) |

The holdout split is deterministic per tenant, but the benchmark creates a new
random tenant ID each run, so the number of holdout requests (and therefore the
sample rates) varies slightly. The conclusions do not: lift is near zero and not
significant in every run.

The holdout result is the important one: with equal underlying rates, the
measurement returns a near-zero lift and a non-significant p-value. It does not
manufacture a win. A real tenant with a real effect should move the treated rate
while the control stays flat; that is the number to sell against.

## 3. What these numbers mean

**Throughput is not the bottleneck.** At the default worker batch of 50 and a
30-second tick, one worker can send 100 messages/minute (~144k/day). The
benchmark's 500-message batches show headroom, not a requirement. Provider rate
limits and carrier throughput will bind long before the application does.

**Storage is small.** ~3.3 KB/request includes the rendered message, audit rows,
request, consent, customer and event. 100,000 requests/month is ~330 MB/month
before retention. A 40 GB disk holds years; the 30-day review-content purge and
90-day stats purge keep it bounded.

**Sync is the slowest path.** ~150 reviews took 2.3 seconds because each new review
runs attribution, complaint detection, audit and drafting decisions. A first
import of 5,000 historical reviews would take roughly 75 seconds. That is
acceptable for an onboarding job, but it is why sync is isolated per location and
why the scaling plan moves large imports to a queue.

**Reporting is cheap.** The summary query is 4 ms at this size. Dashboards are not
the constraint.

## 4. Capacity envelope

| Resource | Comfortable | Limit |
|---|---|---|
| Businesses per VPS (2 GB) | 20-100 | ~200 before memory pressure |
| Requests/month per VPS | 10,000 | ~50,000 with larger batches |
| Messages/day | 10,000 | ~144,000 at default batch/tick |
| Database size at 10k requests/mo | ~400 MB/year gross | retention keeps it far lower |
| Concurrent admin users | tens | SQLite single writer is fine for this read/write mix |

These are engineering estimates from the measured per-request cost, not a load
test at 100 tenants. The honest next test is a multi-tenant soak with real
provider latency.

## 5. Caveats

1. **No provider latency.** Twilio/Resend/Meta calls are replaced by memory. Real
   send throughput will be dominated by HTTP round trips, typically 100-500 ms
   each; concurrency is sequential in the worker, so expect tens of messages per
   second, not thousands.
2. **Synthetic conversion.** The 32.6% click-through and ~5% review rates are
   inputs, not findings. No live customer was asked.
3. **One machine.** Results are from a fast local SSD, not the target $7 VPS.
   SQLite writes will be slower on shared vCPU; the 4 ms report may become 20-50
   ms.
4. **Main DB file only.** `statSync` excludes the WAL file; a busy database can
   temporarily use more disk.
5. **No failure injection in this run.** Retry/backoff behaviour is covered by
   tests, not by this benchmark.

## 6. Statistical power for the real pilot

To detect a 3-percentage-point lift from a 10% baseline (two-sided alpha 0.05,
80% power), the required sample is approximately **1,772 service events per arm**
(~3,544 total). At 300 requests/month for a single-location tenant, that is roughly a
12-month experiment if the tenant sends every eligible job; at 1,000/month it is
about 4 months. This is why the product reports "not enough data yet" instead of
a lift on day three, and why holdout percentage may need to be raised for small
tenants.

## 7. Cost at measured volume

At the modelled channel mix, variable cost is **$0.044 per request**, or
**$44.32 per 1,000 requests**. The benchmark's 3,000 requests would cost about
$132.96 in messaging and AI, plus a fraction of a cent for infrastructure and
support. Derivation: [costs.md](costs.md).

## 8. What is not benchmarked

- Real Google API quota and latency.
- Carrier deliverability, opt-out rates and STOP processing latency.
- WhatsApp template approval time.
- Stripe checkout conversion.
- Human reply time (the largest real support cost).
- Multi-tenant contention on a 1 vCPU VPS.
