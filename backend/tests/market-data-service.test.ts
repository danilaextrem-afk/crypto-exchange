import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { MarketDataService } from '../src/market-data/market-data-service.ts';
import { QuoteService } from '../src/spread-engine/quote-service.ts';
import { SpreadEngine } from '../src/spread-engine/spread-engine.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { MarketStatus } from '../src/market-data/market-data-service.ts';
import { DEFAULT_ASKS, DEFAULT_BIDS, deltaMsg, FakeSockets, snapshotMsg, testMarketConfig } from './fakes.ts';

function setup() {
  const clock = new ManualClock();
  const sockets = new FakeSockets();
  const service = new MarketDataService({ config: testMarketConfig(), clock, logger: silentLogger, wsFactory: sockets.factory });
  const statuses: MarketStatus[] = [];
  let updates = 0;
  service.onStatus.subscribe((s) => statuses.push(s));
  service.onUpdate.subscribe(() => {
    updates += 1;
  });
  return { clock, sockets, service, statuses, updateCount: () => updates };
}

function goLive(ctx: ReturnType<typeof setup>, u = 100): void {
  ctx.service.start();
  ctx.sockets.last.open();
  ctx.sockets.last.receive(snapshotMsg(u, DEFAULT_BIDS, DEFAULT_ASKS));
}

describe('MarketDataService synchronisation', () => {
  it('walks connecting -> syncing -> live', () => {
    const ctx = setup();
    assert.equal(ctx.service.getState().status, 'connecting');
    ctx.service.start();
    assert.equal(ctx.service.getState().status, 'connecting');
    ctx.sockets.last.open();
    assert.equal(ctx.service.getState().status, 'syncing');
    assert.equal(ctx.service.getTopOfBook(), null, 'nothing is exposed before the snapshot');
    ctx.sockets.last.receive(snapshotMsg(100, DEFAULT_BIDS, DEFAULT_ASKS));
    assert.equal(ctx.service.getState().status, 'live');
    assert.deepEqual(ctx.statuses, ['syncing', 'live']);
  });

  it('exposes the best bid/ask and the exchange timestamp', () => {
    const ctx = setup();
    goLive(ctx);
    const top = ctx.service.getTopOfBook();
    assert.equal(top?.bid.price.toString(), '60000');
    assert.equal(top?.ask.price.toString(), '60000.5');
    assert.equal(top?.updateId, 100);
    assert.equal(top?.exchangeTs, 1_700_000_000_000);
    assert.equal(ctx.service.getBookSnapshot(2)?.bids.length, 2);
  });

  it('applies deltas and notifies listeners', () => {
    const ctx = setup();
    goLive(ctx);
    const before = ctx.updateCount();
    ctx.sockets.last.receive(deltaMsg(101, [['60000.00', '9']], [['60000.50', '0']]));
    assert.equal(ctx.service.getTopOfBook()?.bid.size.toString(), '9');
    assert.equal(ctx.service.getTopOfBook()?.ask.price.toString(), '60001');
    assert.equal(ctx.updateCount(), before + 1);
    assert.equal(ctx.service.getState().lastUpdateId, 101);
  });

  it('skips duplicate deltas without resyncing', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.sockets.last.receive(deltaMsg(101, [['60000.00', '9']], []));
    ctx.sockets.last.receive(deltaMsg(101, [['60000.00', '1']], []));
    assert.equal(ctx.service.getTopOfBook()?.bid.size.toString(), '9');
    assert.equal(ctx.service.getState().counters.ignoredStale, 1);
    assert.equal(ctx.service.getState().resyncs, 0);
    assert.equal(ctx.sockets.instances.length, 1);
  });

  it('detects a sequence gap, discards the book and recovers via a fresh snapshot', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.sockets.last.receive(deltaMsg(103, [['60000.00', '9']], [])); // 101 and 102 were lost
    assert.equal(ctx.service.getState().resyncs, 1);
    assert.equal(ctx.service.getTopOfBook(), null, 'a broken book must never be served');
    assert.equal(ctx.service.getState().status, 'disconnected');
    ctx.clock.advance(1000);
    assert.equal(ctx.sockets.instances.length, 2, 'reconnected to get a new snapshot');
    ctx.sockets.last.open();
    assert.equal(ctx.service.getState().status, 'syncing');
    ctx.sockets.last.receive(snapshotMsg(500, [['59000.00', '1']], [['59001.00', '1']]));
    assert.equal(ctx.service.getState().status, 'live');
    assert.equal(ctx.service.getTopOfBook()?.bid.price.toString(), '59000');
    assert.equal(ctx.service.getState().lastUpdateId, 500);
  });

  it('recovers after a dropped connection and forgets the old book', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.sockets.last.serverClose();
    assert.equal(ctx.service.getState().status, 'disconnected');
    assert.equal(ctx.service.getTopOfBook(), null);
    assert.equal(ctx.service.getBookSnapshot(10), null);
    ctx.clock.advance(1000);
    ctx.sockets.last.open();
    assert.equal(ctx.service.getTopOfBook(), null, 'still nothing before the new snapshot');
    ctx.sockets.last.receive(snapshotMsg(7, [['100.00', '1']], [['100.50', '1']]));
    assert.equal(ctx.service.getState().status, 'live');
    assert.equal(ctx.service.getBookSnapshot(10)?.bids.length, 1, 'no leftovers from the previous connection');
  });

  it('ignores deltas that arrive before any snapshot, and resyncs if it keeps happening', () => {
    const ctx = setup();
    ctx.service.start();
    ctx.sockets.last.open();
    ctx.sockets.last.receive(deltaMsg(5, [['1.00', '1']], []));
    assert.equal(ctx.service.getState().status, 'syncing');
    assert.equal(ctx.service.getState().counters.ignoredUnsynced, 1);
    for (let i = 0; i < 19; i++) ctx.sockets.last.receive(deltaMsg(6 + i, [['1.00', '1']], []));
    assert.equal(ctx.service.getState().resyncs, 1);
  });

  it('resyncs on a crossed book', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.sockets.last.receive(deltaMsg(101, [['60002.00', '1']], []));
    assert.equal(ctx.service.getState().resyncs, 1);
    assert.equal(ctx.service.getTopOfBook(), null);
  });

  it('resyncs when a malformed message arrives on a synchronised book', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.sockets.last.receive('{"topic":"orderbook.50.BTCUSDT","type":"delta","ts":1,"data":{"s":"BTCUSDT","u":101,"b":[["x","1"]],"a":[]}}');
    assert.equal(ctx.service.getState().counters.invalid, 1);
    assert.equal(ctx.service.getState().resyncs, 1);
  });

  it('does not resync on malformed noise while there is no book yet', () => {
    const ctx = setup();
    ctx.service.start();
    ctx.sockets.last.open();
    ctx.sockets.last.receive('garbage');
    assert.equal(ctx.service.getState().resyncs, 0);
    assert.equal(ctx.sockets.instances.length, 1);
  });
});

describe('MarketDataService freshness', () => {
  it('turns stale when no market data arrives, and live again on the next update', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.clock.advance(1500);
    ctx.sockets.last.receive('{"success":true,"ret_msg":"pong","op":"ping"}');
    assert.equal(ctx.service.getState().status, 'live');
    ctx.clock.advance(2600); // > staleAfterMs since the last book update (pongs do not count)
    assert.equal(ctx.service.getState().status, 'stale');
    assert.ok(ctx.statuses.includes('stale'), 'status listeners are notified by the watchdog');
    ctx.sockets.last.receive(deltaMsg(101, [['60000.00', '2']], []));
    assert.equal(ctx.service.getState().status, 'live');
  });

  it('reports the age of the data', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.clock.advance(700);
    assert.equal(ctx.service.getState().ageMs, 700);
  });

  it('stop() leaves nothing running', () => {
    const ctx = setup();
    goLive(ctx);
    ctx.service.stop();
    assert.equal(ctx.service.getState().status, 'disconnected');
    assert.equal(ctx.service.getTopOfBook(), null);
    assert.equal(ctx.clock.pendingTimers(), 0);
  });
});

describe('MarketDataService: incomplete books are never quoted', () => {
  function quotesFor(ctx: ReturnType<typeof setup>): QuoteService {
    const spread = new SpreadEngine({ bidPercent: Decimal.parse('0.1'), askPercent: Decimal.parse('0.1'), tickSize: Decimal.parse('0.01'), maxRawSpreadPercent: Decimal.parse('1'), maxAgeMs: 2000 });
    return new QuoteService(ctx.service, spread, ctx.clock, 50);
  }

  it('a snapshot with an empty side gives no top of book and no quote', () => {
    const ctx = setup();
    ctx.service.start();
    ctx.sockets.last.open();
    ctx.sockets.last.receive(snapshotMsg(100, DEFAULT_BIDS, []));
    assert.equal(ctx.service.getTopOfBook(), null);
    const quote = quotesFor(ctx).getQuote();
    assert.equal(quote.ok, false);
    if (!quote.ok) assert.equal(quote.reason, 'NO_BOOK');
  });

  it('a delta that empties one side stops quoting until liquidity returns', () => {
    const ctx = setup();
    goLive(ctx);
    const quotes = quotesFor(ctx);
    assert.equal(quotes.getQuote().ok, true);
    ctx.sockets.last.receive(deltaMsg(101, [], DEFAULT_ASKS.map(([p]) => [p, '0'] as const)));
    assert.equal(quotes.getQuote().ok, false);
    ctx.sockets.last.receive(deltaMsg(102, [], [['60000.50', '1']]));
    assert.equal(quotes.getQuote().ok, true);
  });

  it('no quote while syncing, stale or disconnected', () => {
    const ctx = setup();
    const quotes = quotesFor(ctx);
    ctx.service.start();
    assert.equal(quotes.getQuote().ok, false, 'connecting');
    ctx.sockets.last.open();
    assert.equal(quotes.getQuote().ok, false, 'syncing');
    ctx.sockets.last.receive(snapshotMsg(100, DEFAULT_BIDS, DEFAULT_ASKS));
    assert.equal(quotes.getQuote().ok, true, 'live');
    ctx.clock.advance(2600);
    const stale = quotes.getQuote();
    assert.equal(stale.ok, false, 'stale');
    if (!stale.ok) assert.equal(stale.reason, 'STALE');
    ctx.sockets.last.serverClose();
    assert.equal(quotes.getQuote().ok, false, 'disconnected');
  });
});
