# RC3 independent Spot performance — sandbox, 2026-12-04

The matching planner now parses repeated price and quantity strings once per plan (maximum 256 cached positive decimals), validates every resting row in the same traversal, and keeps only eligible rows for sorting. Fixed-point comparison and alignment avoid rescaling when both values already have the same scale. Exact BigInt arithmetic, price-time priority, crossed-book rejection, self-trade prevention and atomic settlement are unchanged. No durable commit or SQLite fsync policy was relaxed.

## Repeated local measurement

Three sequential runs before and after the optimization, using the existing `bench-independent-spot.ts 2000` workload on Node v24.22.3 in the same environment, file-backed SQLite with WAL and synchronous=FULL. Each run starts with 2,000 resting sell orders at one price across 10 maker accounts (200 open-order cap), then enqueues and synchronously processes 2,000 one-unit IOC commands. Each measurement includes queue writes and settlement, not book setup, HTTP, WebSocket delivery or exchange connectivity. The original workload bypasses the HTTP pending-admission check as an internal fixture. All runs asserted 2,000 committed trades, empty remaining book and ledger reconciliation.

| Metric | Before (median) | After (median) |
|---|---:|---:|
| Commands/s | 307 | 348 |
| Elapsed ms | 6525 | 5741 |
| p50 ms | 3.20 | 2.66 |
| p95 ms | 6.06 | 5.19 |
| p99 ms | 8.00 | 8.38 |

Individual throughputs: before 297, 307, 308; after 346, 348, 362. Median throughput improved ~13%; tail latency was variable and p99 median did not improve. These are local results, not production capacity guarantees or comparable exchange-wide throughput.

## Mixed-level correctness benchmark

The script now also supports `mixed`: five price levels, bounded command admission enabled, maker limits enforced, and verification of every trade's price/FIFO ordering as well as the total count and ledger reconciliation. Run from `backend`:

```sh
node --experimental-strip-types --no-warnings scripts/bench-independent-spot.ts 1000 mixed
```

Local result: 1,000 trades across five maker accounts, 1,825 ms, 548 commands/s, p50 1.58 ms, p95 3.23 ms, p99 5.45 ms; all assertions passed. The CI gate checks correctness, not a hardware-dependent throughput threshold. A representative sustained multi-market HTTP workload with independent monitoring is still required before capacity planning. Real-money operation remains disabled.

## Two-market book snapshots

Read-side optimization groups identical `(side, price, resting)` text values by integer count in SQLite, then aggregates using exact Decimal/BigInt arithmetic. No SQL floating-point sums, cache, schema changes or weaker durability are introduced. Book and outbox cursor are still read in one transaction. Matching and settlement paths are unchanged.

Three sequential before/after runs of `scripts/bench-spot-books.ts 1000 100` on the same local Node v24.22.3 environment: 1,000 resting orders per market (BTCUSDT and ETHUSDT), five bid and five ask price levels with varied quantities, 100 reads of each market. All snapshots are compared against expected depth and cursor, and the ledger reconciles. Time excludes setup and networking.

| Metric (median of three runs) | Before | After |
|---|---:|---:|
| 200 snapshot reads, elapsed ms | 310 | 96 |
| Per-read p50 ms | 1.284 | 0.436 |
| Per-read p95 ms | 2.319 | 0.615 |
| Per-read p99 ms | 3.778 | 0.845 |

Elapsed results: before 318, 292, 310; after 104, 96, 93 ms. This workload is ~3.2x faster; workloads with mostly unique price/quantity groups may show different results. Added an engine-level two-market regression verifying exact depth after fills/cancels, market-specific cursors, shared quote balance across restart and no cross-market cancellation. The public sandbox API remains single-market; these tests do not activate additional public trading pairs or real-money features. CI runs a smaller correctness workload without a latency threshold.
