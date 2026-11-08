import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SpreadEngine } from '../src/spread-engine/spread-engine.ts';
import type { RawTopOfBook } from '../src/spread-engine/spread-engine.ts';
import { D, levels, lv } from './helpers.ts';

function engine(bid = '0.10', ask = '0.10', tick = '0.01'): SpreadEngine {
  return new SpreadEngine({
    bidPercent: D(bid),
    askPercent: D(ask),
    tickSize: D(tick),
    maxRawSpreadPercent: D('1'),
    maxAgeMs: 5000,
  });
}

function top(bid: string, ask: string, receivedAt = 1_000_000): RawTopOfBook {
  return { bid: lv(bid, '1.5'), ask: lv(ask, '2.5'), exchangeTs: receivedAt - 5, receivedAt, updateId: 42 };
}

describe('SpreadEngine pricing', () => {
  it('applies the spread to bid and ask separately', () => {
    const e = engine('0.10', '0.20');
    assert.equal(e.quoteBidPrice(D('60000'))?.toString(), '59940');
    assert.equal(e.quoteAskPrice(D('60000'))?.toString(), '60120');
  });

  it('rounds to the tick size in VeltriX favour (bid down, ask up)', () => {
    const e = engine('0.10', '0.10', '0.01');
    // 60000.01 * 0.999 = 59940.00999  -> floor -> 59940.00
    assert.equal(e.quoteBidPrice(D('60000.01'))?.toString(), '59940');
    // 60000.01 * 1.001 = 60060.01001  -> ceil  -> 60060.02
    assert.equal(e.quoteAskPrice(D('60000.01'))?.toString(), '60060.02');
    // an exact tick multiple is not pushed a tick further
    assert.equal(e.quoteAskPrice(D('60000'))?.toString(), '60060');
  });

  it('supports a coarse tick size', () => {
    const e = engine('0.10', '0.10', '0.5');
    assert.equal(e.quoteBidPrice(D('100.3'))?.toString(), '100');
    assert.equal(e.quoteAskPrice(D('100.3'))?.toString(), '100.5');
  });

  it('works with zero spread', () => {
    const e = engine('0', '0');
    assert.equal(e.quoteBidPrice(D('123.45'))?.toString(), '123.45');
    assert.equal(e.quoteAskPrice(D('123.45'))?.toString(), '123.45');
  });

  it('refuses nonsense configuration', () => {
    assert.throws(() => engine('-1', '1'), RangeError);
    assert.throws(() => engine('100', '1'), RangeError);
    assert.throws(() => engine('1', '1', '0'), RangeError);
  });

  it('returns null when a bid would not be a positive price', () => {
    const e = engine('50', '0', '1');
    assert.equal(e.quoteBidPrice(D('1')), null);
  });
});

describe('SpreadEngine quotes', () => {
  it('builds a transparent quote that keeps raw and VeltriX prices apart', () => {
    const result = engine().buildQuote(top('60000.00', '60000.50'), 1_000_100);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const q = result.quote;
    assert.equal(q.rawBid.toString(), '60000');
    assert.equal(q.rawAsk.toString(), '60000.5');
    assert.equal(q.bid.toString(), '59940');
    assert.equal(q.ask.toString(), '60060.51'); // 60000.5 * 1.001 = 60060.5005 -> next tick up
    assert.equal(q.bidMarkup.toString(), '60');
    assert.equal(q.askMarkup.toString(), '60.01');
    assert.equal(q.rawSpread.toString(), '0.5');
    assert.equal(q.totalSpread.toString(), '120.51');
    assert.equal(q.ageMs, 100);
    assert.equal(q.updateId, 42);
    assert.ok(q.totalSpreadPercent.gt(q.rawSpreadPercent));
    assert.equal(q.rawBidSize.toString(), '1.5');
  });

  it('never quotes a spread narrower than the configured one', () => {
    const e = engine('0.10', '0.10', '0.01');
    for (const [b, a] of [['60000.01', '60000.02'], ['0.03', '0.04'], ['123.456', '123.457']] as const) {
      const r = e.buildQuote(top(b, a), 1_000_000);
      if (!r.ok) continue;
      assert.ok(r.quote.bidMarkup.gte(D(b).percentOf(D('0.10'))), 'bid markup >= configured');
      assert.ok(r.quote.askMarkup.gte(D(a).percentOf(D('0.10'))), 'ask markup >= configured');
    }
  });

  it('refuses stale data', () => {
    const result = engine().buildQuote(top('100', '101', 1_000_000), 1_005_001);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'STALE');
    assert.equal(engine().buildQuote(top('100', '101', 1_000_000), 1_005_000).ok, true);
  });

  it('refuses a missing book', () => {
    const result = engine().buildQuote(null, 1);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'NO_BOOK');
  });

  it('refuses crossed and locked raw markets', () => {
    for (const [b, a] of [['101', '100'], ['100', '100']] as const) {
      const r = engine().buildQuote(top(b, a), 1_000_000);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.reason, 'CROSSED_MARKET');
    }
  });

  it('refuses non-positive raw prices', () => {
    const r = engine().buildQuote({ ...top('1', '2'), bid: lv('0', '1') }, 1_000_000);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'INVALID_PRICE');
  });

  it('refuses an abnormally wide raw spread', () => {
    const r = engine().buildQuote(top('100', '105'), 1_000_000); // ~4.9% > 1%
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.reason, 'RAW_SPREAD_TOO_WIDE');
  });
});

describe('SpreadEngine depth adjustment', () => {
  it('adjusts every level and keeps ordering', () => {
    const e = engine();
    const bids = e.adjustLevels('bid', levels([['60000', '1'], ['59999', '2']]));
    const asks = e.adjustLevels('ask', levels([['60001', '1'], ['60002', '2']]));
    assert.deepEqual(bids.map((l) => l.price.toString()), ['59940', '59939']);
    assert.ok(asks[0]!.price.lt(asks[1]!.price));
    assert.ok(bids[0]!.price.gt(bids[1]!.price));
  });

  it('merges levels that collapse onto the same VeltriX price', () => {
    const e = engine('0', '0', '1');
    const merged = e.adjustLevels('ask', levels([['100.1', '1'], ['100.4', '2'], ['101.2', '3']]));
    assert.deepEqual(merged.map((l) => [l.price.toString(), l.size.toString()]), [['101', '3'], ['102', '3']]);
  });
});
