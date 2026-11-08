/**
 * Phase 5 M3: 24h statistics and the public trade tape. Parsers with real-shaped Bybit responses,
 * the HTTP routes against the local imitation, stale copy on failure, DEMO orders never in the tape.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { parseRecentTrades, parseTicker } from '../src/market-data/market-stats.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

const wrap = (list: unknown[]) => JSON.stringify({ retCode: 0, retMsg: 'OK', result: { category: 'spot', list } });
const ticker = { symbol: 'BTCUSDT', lastPrice: '60000.5', highPrice24h: '61000', lowPrice24h: '59000', volume24h: '1500.25', turnover24h: '90015000', price24hPcnt: '-0.01254' };

describe('Phase 5: ticker and trades parsers', () => {
  it('ticker: values kept as decimal strings, change converted to % with 2 decimals', () => {
    assert.deepEqual(parseTicker(wrap([ticker]), 'BTCUSDT'), {
      symbol: 'BTCUSDT',
      lastPrice: '60000.5',
      high24h: '61000',
      low24h: '59000',
      volume24h: '1500.25',
      turnover24h: '90015000',
      changePercent24h: '-1.25',
    });
  });

  it('ticker: rejects what would show wrong numbers', () => {
    assert.equal(parseTicker(wrap([{ ...ticker, symbol: 'ETHUSDT' }]), 'BTCUSDT'), 'symbol not listed');
    assert.equal(parseTicker(wrap([{ ...ticker, highPrice24h: '58000' }]), 'BTCUSDT'), 'inconsistent values');
    assert.equal(parseTicker(wrap([{ ...ticker, lastPrice: 60000 }]), 'BTCUSDT'), 'malformed field');
    assert.equal(parseTicker('{"retCode":10002}', 'BTCUSDT'), 'retCode 10002');
  });

  it('trades: newest first, side mapped, at most 30; malformed rows refuse the whole response', () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({ execId: `e${i}`, symbol: 'BTCUSDT', price: '60000', size: '0.01', side: i % 2 ? 'Sell' : 'Buy', time: String(1_000 + i) }));
    const parsed = parseRecentTrades(wrap(rows), 'BTCUSDT');
    assert.ok(Array.isArray(parsed));
    assert.equal(parsed.length, 30);
    assert.equal(parsed[0]?.time, 1_039);
    assert.equal(parsed[0]?.side, 'SELL');
    assert.equal(parseRecentTrades(wrap([{ ...rows[0], side: 'Hold' }]), 'BTCUSDT'), 'malformed trade');
    assert.equal(parseRecentTrades(wrap([{ ...rows[0], symbol: 'ETHUSDT' }]), 'BTCUSDT'), 'symbol mismatch');
    assert.equal(parseRecentTrades(wrap([{ ...rows[0], price: '-1' }]), 'BTCUSDT'), 'malformed trade');
  });
});

describe('Phase 5: GET /v1/market/ticker and /v1/market/trades', () => {
  let fake: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    fake = new FakeBybitServer({ deltaIntervalMs: 50 });
    const feed = await fake.start();
    stack = await startStack(feed, { BYBIT_REST_URL: fake.restUrl, MARKET_DATA_MODE: 'simulated' });
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await fake.stop();
  });

  it('public routes, labelled source and price basis', async () => {
    const t = (await http(stack, '/v1/market/ticker?symbol=BTCUSDT')).body.data;
    assert.equal(t.source, 'simulated');
    assert.equal(t.priceBasis, 'exchange');
    assert.equal(t.changePercent24h, '1.61');
    assert.equal(t.high24h, '61260');
    const tape = (await http(stack, '/v1/market/trades?symbol=BTCUSDT')).body.data;
    assert.equal(tape.trades.length, 30);
    assert.ok(tape.trades[0].time >= tape.trades[1].time);
    assert.equal((await http(stack, '/v1/market/ticker?symbol=nope')).status, 400);
  });

  it('a DEMO order never appears in the public trade tape', async () => {
    const user = await register(stack);
    const order = (await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'tape-check-01', side: 'BUY', quantity: '0.0123' }, user.auth))).body.data.order;
    assert.equal(order.status, 'FILLED');
    await new Promise((r) => setTimeout(r, 2_100)); // past the 2 s cache
    const tape = (await http(stack, '/v1/market/trades?symbol=BTCUSDT')).body.data.trades;
    assert.ok(!tape.some((t: { size: string; id: string }) => t.size === '0.0123' || t.id.startsWith('demo_')));
  });

  it('upstream failure: stale copy with its real time, then fresh again', async () => {
    const first = (await http(stack, '/v1/market/ticker?symbol=BTCUSDT')).body.data;
    fake.setKlineFailing(true);
    try {
      await new Promise((r) => setTimeout(r, 5_100));
      const stale = (await http(stack, '/v1/market/ticker?symbol=BTCUSDT')).body.data;
      assert.equal(stale.stale, true);
      assert.equal(stale.fetchedAt, first.fetchedAt);
    } finally {
      fake.setKlineFailing(false);
    }
    assert.equal((await http(stack, '/v1/market/ticker?symbol=BTCUSDT')).body.data.stale, false);
  });
});
