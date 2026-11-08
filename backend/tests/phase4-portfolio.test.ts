/**
 * Phase 4, M3: analytics of the DEMO portfolio — allocation and risk indicators from the same
 * snapshot as the portfolio. Pure function tests with exact numbers, then over HTTP with the real
 * server and the local Bybit imitation.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DemoPortfolio, PortfolioPosition } from '../src/contracts/api-types.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { concentrationLevel, portfolioAnalytics } from '../src/portfolio/analytics.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

function position(asset: string, value: string | null, cost: string): PortfolioPosition {
  return {
    asset,
    symbol: `${asset}USDT`,
    quantity: '1',
    costBasis: cost,
    averageCost: cost,
    markPrice: value,
    marketValue: value,
    unrealizedPnl: value === null ? null : String(Number(value) - Number(cost)),
    unrealizedPnlPercent: null,
    realizedPnl: '0',
    priceStatus: value === null ? 'unavailable' : 'live',
  };
}

function snapshot(cash: string, positions: PortfolioPosition[]): Omit<DemoPortfolio, 'analytics'> {
  const complete = positions.every((p) => p.marketValue !== null);
  const invested = complete ? positions.reduce((s, p) => s + Number(p.marketValue), 0) : null;
  const cost = positions.reduce((s, p) => s + Number(p.costBasis), 0);
  return {
    mode: 'DEMO',
    quoteAsset: 'USDT',
    cash,
    cashLocked: '0',
    initialBalance: '10000',
    positions,
    totals: {
      positionsValue: invested === null ? null : String(invested),
      equity: invested === null ? null : String(Number(cash) + invested),
      costBasis: String(cost),
      unrealizedPnl: invested === null ? null : String(invested - cost),
      realizedPnl: '0',
      totalPnl: null,
      totalPnlPercent: null,
      feesPaid: '0',
    },
    pricesComplete: complete,
    valuation: 'VELTRIX_BID',
    asOf: 0,
  };
}

const ids: Record<string, string> = { BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana' };
const coinIdOf = (asset: string) => ids[asset] ?? null;

describe('Phase 4: DEMO portfolio analytics (pure)', () => {
  it('shares of the account value, largest first, cash last, with shared CoinGecko ids', () => {
    const a = portfolioAnalytics(snapshot('5000', [position('ETH', '1000', '900'), position('BTC', '4000', '3000')]), coinIdOf);
    assert.deepEqual(
      a.allocation.map((x) => [x.kind, x.asset, x.coinId, x.value, x.sharePercent]),
      [
        ['asset', 'BTC', 'bitcoin', '4000', '40'],
        ['asset', 'ETH', 'ethereum', '1000', '10'],
        ['cash', 'USDT', null, '5000', '50'],
      ],
    );
    assert.equal(a.investedPercent, '50');
    assert.equal(a.cashPercent, '50');
    assert.deepEqual(a.largest, { asset: 'BTC', sharePercent: '40' });
    // Weights inside the invested part: 80% and 20% → 6400 + 400.
    assert.equal(a.concentrationIndex, 6800);
    assert.equal(a.concentration, 'high');
    assert.equal(a.unrealizedPnlPercent, '28.21', '(5000 − 3900) / 3900 × 100');
    assert.equal(a.complete, true);
  });

  it('thresholds: low below 1500, moderate 1500–2500, high above; none without positions', () => {
    assert.equal(concentrationLevel(1499, 7), 'low');
    assert.equal(concentrationLevel(1500, 5), 'moderate');
    assert.equal(concentrationLevel(2500, 4), 'moderate');
    assert.equal(concentrationLevel(2501, 4), 'high');
    assert.equal(concentrationLevel(null, 0), 'none');
    const even = portfolioAnalytics(snapshot('0', ['BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'DOT', 'LTC', 'BNB'].map((x) => position(x, '100', '100'))), coinIdOf);
    assert.equal(even.concentrationIndex, 1250, '8 equal positions: 8 × 12.5²');
    assert.equal(even.concentration, 'low');
  });

  it('an empty account: everything in cash, no risk figures invented', () => {
    const a = portfolioAnalytics(snapshot('10000', []), coinIdOf);
    assert.deepEqual(a.allocation, [{ kind: 'cash', asset: 'USDT', coinId: null, value: '10000', sharePercent: '100' }]);
    assert.equal(a.concentration, 'none');
    assert.equal(a.concentrationIndex, null);
    assert.equal(a.largest, null);
    assert.equal(a.unrealizedPnlPercent, null);
  });

  it('a position without a live price: shares and risk are unknown (null), never estimated', () => {
    const a = portfolioAnalytics(snapshot('5000', [position('BTC', '4000', '3000'), position('ETH', null, '900')]), coinIdOf);
    assert.equal(a.complete, false);
    assert.equal(a.concentration, 'unknown');
    assert.equal(a.concentrationIndex, null);
    assert.equal(a.largest, null);
    assert.ok(a.allocation.every((x) => x.sharePercent === null), 'no shares without the account value');
    assert.equal(a.allocation.at(-2)?.asset, 'ETH', 'unpriced position after the priced ones');
    assert.equal(a.allocation.at(-2)?.value, null);
  });
});

describe('Phase 4: DEMO portfolio analytics over HTTP', () => {
  let fake: FakeBybitServer;
  let stack: Stack;

  before(async () => {
    fake = new FakeBybitServer({ deltaIntervalMs: 50 });
    stack = await startStack(await fake.start());
    await waitLive(stack);
  });

  after(async () => {
    await stack.app.stop();
    await fake.stop();
  });

  it('GET /v1/portfolio carries analytics of the same snapshot, marked DEMO, private to the account', async () => {
    const user = await register(stack);
    const before = await http(stack, '/v1/portfolio', { headers: user.auth });
    assert.equal(before.body.mode, 'DEMO');
    assert.equal(before.body.data.analytics.concentration, 'none');
    assert.equal(before.body.data.analytics.cashPercent, '100');

    const order = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'p4-analytics-1', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01' }, user.auth));
    assert.equal(order.status, 201);
    const res = await http(stack, '/v1/portfolio', { headers: user.auth });
    const p = res.body.data;
    const a = p.analytics;
    assert.equal(a.positions, 1);
    assert.equal(a.concentrationIndex, 10_000, 'one asset is fully concentrated');
    assert.equal(a.concentration, 'high');
    assert.equal(a.allocation[0].asset, 'BTC');
    assert.equal(a.allocation[0].coinId, 'bitcoin', 'shared identifier with Markets');
    assert.equal(a.allocation[0].value, p.positions[0].marketValue, 'same snapshot as the position');
    const total = a.allocation.reduce((s: number, x: { sharePercent: string }) => s + Number(x.sharePercent), 0);
    assert.ok(Math.abs(total - 100) <= 0.02, `shares add up to 100% (±rounding): ${total}`);

    const other = await register(stack);
    const theirs = await http(stack, '/v1/portfolio', { headers: other.auth });
    assert.equal(theirs.body.data.analytics.positions, 0, 'another account sees only its own');
    assert.equal((await http(stack, '/v1/portfolio')).status, 401);
  });
});
