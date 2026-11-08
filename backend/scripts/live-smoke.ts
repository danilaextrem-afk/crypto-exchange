/**
 * Live check against the REAL public data sources (read-only, no keys required, no orders):
 *   npm run smoke:live
 *  1. Bybit V5 public WebSocket: every pair of MARKET_PAIRS synchronises its order book, applies
 *     deltas with an unbroken sequence and produces valid VeltriX quotes;
 *  2. Bybit public instruments-info: tick size / quantity step are loaded from the exchange;
 *  3. CoinGecko (through the backend gateway code): prices, a chart and the category list.
 * Exit code 0 only if all three pass. Needs internet access to stream.bybit.com, api.bybit.com and
 * api.coingecko.com.
 */
import { outboundRules } from '../src/app.ts';
import { systemClock } from '../src/common/clock.ts';
import { createLogger } from '../src/common/logger.ts';
import { OutboundHttp } from '../src/common/outbound-http.ts';
import { loadConfig } from '../src/config/config.ts';
import { CoinGeckoGateway } from '../src/market-data/coingecko-gateway.ts';
import { MarketHub } from '../src/market-data/market-hub.ts';

const OBSERVE_MS = 15_000;
const CONNECT_TIMEOUT_MS = 20_000;

const config = loadConfig({ ...process.env, NODE_ENV: 'development', DATABASE_PATH: ':memory:' });
const logger = createLogger({ level: process.env.LOG_LEVEL === 'debug' ? 'debug' : 'warn' });
const http = new OutboundHttp({ rules: outboundRules(config), timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024 });
const hub = new MarketHub({ config, clock: systemClock, logger, http });
const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};
let failures = 0;

out(`1) Bybit stream ${config.market.wsUrl}: ${hub.symbols().join(', ')} (depth ${config.market.depth})`);
hub.start();
const startedAt = Date.now();
while (!hub.pairs.every((p) => p.market.getState().status === 'live')) {
  if (Date.now() - startedAt > CONNECT_TIMEOUT_MS) break;
  await new Promise((resolve) => setTimeout(resolve, 100));
}
out(`   waited ${Date.now() - startedAt} ms; observing for ${OBSERVE_MS / 1000}s ...`);
await new Promise((resolve) => setTimeout(resolve, OBSERVE_MS));
for (const pair of hub.pairs) {
  const state = pair.market.getState();
  const quote = pair.quotes.getQuote();
  const top = pair.market.getTopOfBook();
  const ok = state.status === 'live' && state.counters.deltas > 0 && quote.ok;
  if (!ok) failures += 1;
  out(
    `   ${ok ? 'PASS' : 'FAIL'} ${pair.symbol}: status ${state.status}, deltas ${state.counters.deltas}, resyncs ${state.resyncs}, reconnects ${state.reconnects}` +
      (top !== null ? `; Bybit ${top.bid.price.toString()} / ${top.ask.price.toString()}` : '') +
      (quote.ok ? `; VeltriX ${quote.quote.bid.toString()} / ${quote.quote.ask.toString()}` : `; no quote: ${quote.reason}`),
  );
}

out('2) Bybit instruments-info (public REST)');
for (const pair of hub.pairs) {
  const ok = pair.rulesSource === 'exchange';
  if (!ok) failures += 1;
  out(`   ${ok ? 'PASS' : 'FAIL'} ${pair.symbol}: tick ${pair.rules.tickSize.toString()}, step ${pair.rules.qtyStep.toString()}, min ${pair.rules.minQty.toString()} (source: ${pair.rulesSource})`);
}
hub.stop();

out(`3) CoinGecko ${config.coingecko.baseUrl}${config.coingecko.apiKey !== undefined ? ' (with API key)' : ''}`);
const gateway = new CoinGeckoGateway({ config: config.coingecko, http, clock: systemClock, logger });
const checks: Array<[string, string, (data: unknown) => string | null]> = [
  ['simple/price', 'ids=bitcoin,ethereum,solana&vs_currencies=usd', (d) => {
    const price = (d as Record<string, { usd?: unknown }>).bitcoin?.usd;
    return typeof price === 'number' && price > 0 ? `BTC ${price} USD` : null;
  }],
  ['coins/bitcoin/market_chart', 'vs_currency=usd&days=1', (d) => {
    const prices = (d as { prices?: unknown[] }).prices;
    return Array.isArray(prices) && prices.length > 10 ? `${prices.length} chart points` : null;
  }],
  ['coins/categories/list', '', (d) => (Array.isArray(d) && d.length > 10 ? `${d.length} categories` : null)],
];
for (const [path, query, check] of checks) {
  try {
    const { data } = await gateway.getJson(path, new URLSearchParams(query));
    const result = check(data);
    if (result === null) failures += 1;
    out(`   ${result !== null ? 'PASS' : 'FAIL'} ${path}: ${result ?? 'unexpected response'}`);
  } catch (error) {
    failures += 1;
    out(`   FAIL ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

out(failures === 0 ? 'PASS: live public data is flowing' : `FAIL: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
