/**
 * Load test (Phase 10). Starts the real server (real SQLite file, real HTTP/WebSocket stack) against the
 * local Bybit imitation and measures: public HTTP latency under concurrency, authenticated reads, DEMO order
 * throughput, WebSocket fan-out, and behaviour while the exchange feed is down.
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/loadtest.ts [--json out.json]
 * Everything is local and DEMO; nothing touches a real exchange or real money.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { TestUser } from '../tests/e2e-support.ts';
import { TestWsClient, http, jsonPost, register, startStack, waitFor, waitLive } from '../tests/e2e-support.ts';

const results: Record<string, unknown> = {};
const pct = (sorted: number[], q: number): number => Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0) * 100) / 100;

async function run(label: string, total: number, concurrency: number, op: (i: number) => Promise<number>): Promise<void> {
  const latencies: number[] = [];
  const statuses = new Map<number, number>();
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++;
        if (i >= total) return;
        const t0 = performance.now();
        let status = 0;
        try {
          status = await op(i);
        } catch {
          status = -1;
        }
        latencies.push(performance.now() - t0);
        statuses.set(status, (statuses.get(status) ?? 0) + 1);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  const row = { requests: total, concurrency, seconds: Math.round(seconds * 100) / 100, rps: Math.round(total / seconds), p50_ms: pct(latencies, 0.5), p95_ms: pct(latencies, 0.95), p99_ms: pct(latencies, 0.99), max_ms: pct(latencies, 1), statuses: Object.fromEntries(statuses) };
  results[label] = row;
  console.log(label.padEnd(34), JSON.stringify(row));
}

const dir = mkdtempSync(join(tmpdir(), 'vx-load-'));
const fake = new FakeBybitServer({ deltaIntervalMs: 50 });
const stack = await startStack(await fake.start(), {
  DATABASE_PATH: join(dir, 'load.db'),
  RATE_LIMIT_BURST: '10000', RATE_LIMIT_PER_SEC: '10000', ORDER_RATE_LIMIT_BURST: '1000', ORDER_RATE_LIMIT_PER_SEC: '1000',
  AUTH_RATE_LIMIT_BURST: '10000', AUTH_RATE_LIMIT_PER_MIN: '10000', WS_MAX_CONNECTIONS_PER_IP: '1000', WS_MAX_CLIENTS: '5000',
});
await waitLive(stack);

await run('GET /health (200 conc)', 5000, 200, async () => (await fetch(`${stack.base}/health`)).status);
await run('GET /v1/market/quote (200 conc)', 5000, 200, async () => (await fetch(`${stack.base}/v1/market/quote?symbol=BTCUSDT`)).status);

const users: TestUser[] = [];
for (let i = 0; i < 20; i += 1) users.push(await register(stack));
await run('GET /v1/portfolio (auth, 50 conc)', 3000, 50, async (i) => (await fetch(`${stack.base}/v1/portfolio`, { headers: users[i % users.length]!.auth })).status);
await run('POST /v1/demo/orders MARKET (20 users)', 1000, 20, async (i) => (await fetch(`${stack.base}/v1/demo/orders`, jsonPost({ clientOrderId: `load-${i}-${Date.now()}`, symbol: 'BTCUSDT', side: i % 2 === 0 ? 'BUY' : 'SELL', type: 'MARKET', quantity: '0.0002' }, users[i % users.length]!.auth))).status);
await run('POST same clientOrderId x500 (idempotency)', 500, 50, async () => (await fetch(`${stack.base}/v1/demo/orders`, jsonPost({ clientOrderId: 'load-same-id-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.0002' }, users[0]!.auth))).status);
const same = stack.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders WHERE client_order_id = 'load-same-id-0001'")?.n;
results.idempotency_rows_for_one_clientOrderId = same;
console.log('rows for the replayed clientOrderId:', same, '(must be 1)');

// WebSocket fan-out
const clients: TestWsClient[] = [];
const t0 = performance.now();
for (let i = 0; i < 500; i += 1) {
  const c = await TestWsClient.connect(stack.wsUrl);
  c.send({ op: 'subscribe', channel: 'quote', symbol: 'BTCUSDT' });
  clients.push(c);
}
const connectMs = Math.round(performance.now() - t0);
await new Promise((r) => setTimeout(r, 3000));
const counts = clients.map((c) => c.messages.length).sort((a, b) => a - b);
results.websocket = { clients: 500, connect_total_ms: connectMs, msgs_per_client_3s_min: counts[0], median: counts[250], max: counts[499], closed_unexpectedly: clients.filter((c) => c.closed !== null).length };
console.log('websocket 500 clients'.padEnd(34), JSON.stringify(results.websocket));
await run('GET /v1/market/quote with 500 WS open', 2000, 100, async () => (await fetch(`${stack.base}/v1/market/quote?symbol=BTCUSDT`)).status);

// Exchange feed outage: the API must stay up and say so; recovery must be automatic.
await fake.stop();
await new Promise((r) => setTimeout(r, 2500));
await run('exchange DOWN: /health', 500, 50, async () => (await fetch(`${stack.base}/health`)).status);
const quoteDown = await http(stack, '/v1/market/quote?symbol=BTCUSDT');
const orderDown = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'load-down-0001', symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.0002' }, users[1]!.auth));
results.exchange_down = { quote_status: quoteDown.status, order_status: orderDown.status, order_code: orderDown.body?.error?.code ?? null };
console.log('exchange DOWN quote/order:', JSON.stringify(results.exchange_down));
const mem = process.memoryUsage();
results.process = { rss_mb: Math.round(mem.rss / 1e6), heap_mb: Math.round(mem.heapUsed / 1e6) };
console.log('memory', JSON.stringify(results.process));
const integrity = (await import('../src/ops/integrity.ts')).checkIntegrity(stack.app.db);
results.integrity_after_load = { ok: integrity.ok, violations: integrity.violations.length };
console.log('integrity after load:', JSON.stringify(results.integrity_after_load));

for (const c of clients) c.close();
await stack.app.stop();
const out = process.argv.indexOf('--json');
if (out > 0 && process.argv[out + 1]) writeFileSync(process.argv[out + 1]!, JSON.stringify(results, null, 2));
void waitFor;
process.exit(0);
