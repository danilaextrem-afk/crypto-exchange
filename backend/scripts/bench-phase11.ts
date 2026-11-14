/**
 * Phase 11 performance check: how long the server works when many conditional orders wait.
 * Real DemoLedger on a real SQLite FILE (WAL, as in production), the order book moved by the script.
 * Prints the measured numbers; nothing is asserted — the report quotes this output.
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/bench-phase11.ts [users] [ordersPerUser]
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Decimal } from '../src/common/decimal.ts';
import { tradingPerformance } from '../src/portfolio/performance.ts';
import type { LedgerRow } from '../src/portfolio/performance.ts';
import { addUser, market, moveTo, setup } from '../tests/ledger-harness.ts';

const users = Number(process.argv[2] ?? 200);
const perUser = Number(process.argv[3] ?? 10);
const dir = mkdtempSync(join(tmpdir(), 'vx-bench-'));
const { ledger, source, db } = setup({ maxOpenOrders: 50, maxNotional: Decimal.parse('1000000') }, join(dir, 'bench.db'));
const ms = (from: bigint) => Number(process.hrtime.bigint() - from) / 1e6;
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
const p95 = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length * 0.95)] ?? 0;

// Deep book so every market purchase fills.
source.asks = [{ price: Decimal.parse('60000.50'), size: Decimal.parse('100000') }];
source.bids = [{ price: Decimal.parse('60000.00'), size: Decimal.parse('100000') }];

const ids: string[] = [];
for (let u = 0; u < users; u++) {
  const id = `bench-${u}`;
  addUser(db, id);
  ledger.ensureAccount(id);
  ids.push(id);
}

// 1. Each user buys BTC (market), then places stop-loss orders under the price.
let t = process.hrtime.bigint();
for (const id of ids) ledger.placeOrder(id, market(`buy-${id}`, 'BUY', '0.05'));
const buyMs = ms(t);

const placeTimes: number[] = [];
t = process.hrtime.bigint();
for (const id of ids) {
  for (let k = 0; k < perUser; k++) {
    const one = process.hrtime.bigint();
    ledger.placeOrder(id, { clientOrderId: `sl-${id}-${k}`, symbol: null, side: 'SELL', quantity: Decimal.parse('0.004'), maxSlippagePercent: null, type: 'STOP_MARKET', stopPrice: Decimal.parse(String(59_000 - k * 10)) });
    placeTimes.push(ms(one));
  }
}
const placeMs = ms(t);
const waiting = users * perUser;

// 2. Matching rounds while nothing fires (the usual state: once per DEMO_LIMIT_CHECK_MS).
const idle: number[] = [];
for (let i = 0; i < 30; i++) {
  const one = process.hrtime.bigint();
  const touched = ledger.matchOpenOrders();
  idle.push(ms(one));
  if (touched !== 0) throw new Error('nothing should fire at 60 000');
}

// 3. The market falls under every stop, inside the 1 % slippage bound: all orders trigger and fill in
//    one round (the worst burst). (A fall beyond the bound would leave them resting as limits.)
moveTo(source, '58800.00', '58800.50');
source.bids = [{ price: Decimal.parse('58800.00'), size: Decimal.parse('100000') }];
t = process.hrtime.bigint();
const fired = ledger.matchOpenOrders();
const burstMs = ms(t);
const filledCount = Number(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders WHERE is_open = 0 AND json_extract(payload, '$.status') = 'FILLED' AND json_extract(payload, '$.type') = 'STOP_MARKET'")?.n ?? 0);
if (fired !== waiting || filledCount !== waiting) throw new Error(`expected ${waiting} fills, got ${fired} touched / ${filledCount} filled`);

// 4. Statistics of one user from the ledger (the «Аналитика» request).
const perf: number[] = [];
for (let i = 0; i < 50; i++) {
  const id = ids[i % ids.length] as string;
  const one = process.hrtime.bigint();
  const rows = db.all<LedgerRow>('SELECT seq, kind, asset, amount, order_id, created_at FROM demo_ledger WHERE user_id = ? ORDER BY seq ASC', id);
  tradingPerformance({ rows, quoteAsset: 'USDT', precision: 8, unrealizedPnl: null, now: Date.now(), feeDays: 30 });
  perf.push(ms(one));
}

// Money check after the burst: nothing reserved, every account sums to its ledger.
let reserved = 0;
let mismatched = 0;
for (const id of ids) {
  const sums = new Map<string, Decimal>();
  for (const row of db.all<{ asset: string; amount: string }>('SELECT asset, amount FROM demo_ledger WHERE user_id = ?', id)) sums.set(row.asset, (sums.get(row.asset) ?? Decimal.ZERO).add(Decimal.parse(row.amount)));
  for (const b of ledger.getAccount(id).balances) {
    if (b.locked !== '0') reserved += 1;
    if ((sums.get(b.asset) ?? Decimal.ZERO).toString() !== Decimal.parse(b.free).toString()) mismatched += 1;
  }
}
if (reserved !== 0 || mismatched !== 0) throw new Error(`money check failed: ${reserved} balances still reserved, ${mismatched} balances differ from the ledger`);

console.log(JSON.stringify({
  users, ordersPerUser: perUser, waitingOrders: waiting,
  marketBuys: { total_ms: +buyMs.toFixed(1), per_order_ms: +(buyMs / users).toFixed(3) },
  placeStop: { total_ms: +placeMs.toFixed(1), median_ms: +median(placeTimes).toFixed(3), p95_ms: +p95(placeTimes).toFixed(3), per_second: Math.round(waiting / (placeMs / 1000)) },
  idleMatchRound: { median_ms: +median(idle).toFixed(2), p95_ms: +p95(idle).toFixed(2) },
  burstAllTrigger: { fills: fired, total_ms: +burstMs.toFixed(1), per_fill_ms: +(burstMs / fired).toFixed(3), fills_per_second: Math.round(fired / (burstMs / 1000)) },
  performanceRequest: { median_ms: +median(perf).toFixed(3), p95_ms: +p95(perf).toFixed(3) },
  moneyCheck: { balancesStillReserved: reserved, balancesDifferentFromLedger: mismatched },
}, null, 2));
db.close();
rmSync(dir, { recursive: true, force: true });
