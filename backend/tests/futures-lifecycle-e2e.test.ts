/**
 * Futures simulator, full virtual-position lifecycle over HTTP on the real stack (real sockets, real SQLite
 * in memory, fake Bybit feed whose price this test moves). DEMO only: every amount is virtual.
 *
 * What it proves beyond the unit tests: the market really moves the mark price, the money identities hold
 * to the last digit through the public API, and a liquidation costs exactly the isolated margin.
 *
 * Identity for a full close (no partial closes):
 *   free_after = free_before − margin − openFee + net,   net = margin + pnl − closeFee
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { Decimal } from '../src/common/decimal.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitFor, waitLive } from './e2e-support.ts';

const SYMBOL = 'BTCUSDT';
let bybit: FakeBybitServer;
let stack: Stack;
before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
  stack = await startStack(await bybit.start());
  await waitLive(stack);
});
after(async () => {
  await stack.app.stop();
  await bybit.stop();
});

let n = 0;
const key = (p: string) => `${p}-${Date.now()}-${++n}`;
const D = (text: string): Decimal => Decimal.parse(text);

const free = async (user: TestUser): Promise<Decimal> =>
  D((await http(stack, '/v1/demo/account', { headers: user.auth })).body.data.balances.find((b: { asset: string }) => b.asset === 'USDT').free);

/** Moves the fake exchange and waits until the VeltriX quote has followed (entry price within 1 % of the target). */
async function setMarket(user: TestUser, price: number): Promise<void> {
  bybit.movePrice(SYMBOL, price);
  await waitFor(async () => {
    const r = await http(stack, `/v1/futures/preview?symbol=${SYMBOL}&side=LONG&leverage=2&margin=100`, { headers: user.auth });
    const entry = Number(r.body?.data?.entryPrice);
    return Number.isFinite(entry) && Math.abs(entry - price) < price * 0.01;
  }, 8_000, `quote near ${price}`);
}

const open = (user: TestUser, side: 'LONG' | 'SHORT', leverage: number, margin: string, protection: { stopLoss?: string; takeProfit?: string } = {}) =>
  http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: key('fo'), symbol: SYMBOL, side, leverage, margin, ...protection }, user.auth));
const close = (user: TestUser, positionId: string) =>
  http(stack, `/v1/futures/positions/${positionId}/close`, jsonPost({ clientRequestId: key('fc') }, user.auth));
const position = async (user: TestUser, positionId: string) =>
  (await http(stack, `/v1/futures/positions/${positionId}`, { headers: user.auth })).body.data.position;

describe('futures lifecycle E2E (virtual funds)', () => {
  it('LONG: price rises → profit; balance, PnL, fees and history agree to the last digit', async () => {
    const user = await register(stack);
    await setMarket(user, 60_000);
    const before = await free(user);

    const opened = await open(user, 'LONG', 10, '1000');
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    const openFee = D(opened.body.data.fee);
    const margin = D(pos.margin);
    assert.equal(pos.mode, 'DEMO');
    assert.equal((await free(user)).toString(), before.sub(margin).sub(openFee).toString(), 'margin and fee are reserved on open');
    assert.ok(D(pos.liquidationPrice).lt(D(pos.entryPrice)), 'a LONG liquidates below its entry');

    await setMarket(user, 63_000);
    const live = await waitFor(async () => {
      const p = await position(user, pos.positionId);
      return p.markPrice !== null && Number(p.markPrice) > 62_000 ? p : null;
    }, 8_000, 'mark price follows the market');
    assert.ok(D(live.unrealizedPnl).isPositive(), 'unrealized PnL is positive while the price is above the entry');

    const closed = await close(user, pos.positionId);
    assert.equal(closed.status, 201, JSON.stringify(closed.body));
    const out = closed.body.data;
    assert.deepEqual([out.liquidated, out.position.status, out.closedQuantity], [false, 'CLOSED', pos.quantity]);
    const pnl = D(out.pnl);
    const closeFee = D(out.fee);
    assert.ok(pnl.isPositive());

    const expectedPnl = (Number(out.closePrice) - Number(pos.entryPrice)) * Number(pos.quantity);
    assert.ok(Math.abs(Number(out.pnl) - expectedPnl) < 1e-6, `pnl ${out.pnl} vs ${expectedPnl}`);
    assert.equal(D(out.net).toString(), margin.add(pnl).sub(closeFee).toString(), 'net = margin + pnl − close fee');
    assert.equal((await free(user)).toString(), before.sub(margin).sub(openFee).add(D(out.net)).toString(), 'free balance identity');
    assert.equal(out.available, (await free(user)).toString());

    const hist = (await http(stack, '/v1/futures/history?limit=5', { headers: user.auth })).body.data.items[0];
    assert.deepEqual([hist.status, hist.closeReason, hist.margin], ['CLOSED', 'USER', '0']);
    assert.equal(hist.realizedPnl, out.pnl);
    assert.equal(D(hist.fees).toString(), openFee.add(closeFee).toString(), 'history fees = open fee + close fee');
  });

  it('SHORT: price falls → profit, with the same exact identities', async () => {
    const user = await register(stack);
    await setMarket(user, 63_000);
    const before = await free(user);

    const opened = await open(user, 'SHORT', 5, '800');
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    const openFee = D(opened.body.data.fee);
    const margin = D(pos.margin);
    assert.ok(D(pos.liquidationPrice).gt(D(pos.entryPrice)), 'a SHORT liquidates above its entry');

    await setMarket(user, 60_000);
    await waitFor(async () => {
      const p = await position(user, pos.positionId);
      return p.markPrice !== null && Number(p.markPrice) < 61_000;
    }, 8_000, 'mark price follows the market down');

    const out = (await close(user, pos.positionId)).body.data;
    assert.deepEqual([out.liquidated, out.position.status], [false, 'CLOSED']);
    assert.ok(D(out.pnl).isPositive());
    const expectedPnl = (Number(pos.entryPrice) - Number(out.closePrice)) * Number(pos.quantity);
    assert.ok(Math.abs(Number(out.pnl) - expectedPnl) < 1e-6, `pnl ${out.pnl} vs ${expectedPnl}`);
    assert.equal((await free(user)).toString(), before.sub(margin).sub(openFee).add(D(out.net)).toString());
  });

  it('LIQUIDATION: the price crosses the liquidation price → the loss is exactly the margin, never more', async () => {
    const user = await register(stack);
    await setMarket(user, 60_000);
    const before = await free(user);

    const opened = await open(user, 'LONG', 20, '500');
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    const openFee = D(opened.body.data.fee);
    const margin = D(pos.margin);
    assert.ok(Number(pos.liquidationPrice) > 56_000, `20x liquidates within ~5 %: ${pos.liquidationPrice}`);

    await setMarket(user, 56_000); // well below the liquidation price (≈ 57 300)
    const liquidated = await waitFor(async () => {
      await http(stack, '/v1/futures/positions', { headers: user.auth }); // reading positions runs the liquidation checker
      const p = await position(user, pos.positionId);
      return p.status === 'LIQUIDATED' ? p : null;
    }, 8_000, 'position liquidated');

    assert.deepEqual([liquidated.closeReason, liquidated.margin, liquidated.quantity], ['LIQUIDATION', '0', '0']);
    assert.equal(D(liquidated.realizedPnl).toString(), margin.neg().toString(), 'PnL is exactly −margin');
    assert.equal(D(liquidated.fees).toString(), openFee.toString(), 'no close fee on a liquidation');
    assert.equal((await free(user)).toString(), before.sub(margin).sub(openFee).toString(), 'balance lost margin + open fee only, never negative');
    assert.equal((await http(stack, '/v1/futures/positions', { headers: user.auth })).body.data.items.length, 0);

    // A liquidated position cannot be closed again, and the second attempt changes nothing.
    const again = await close(user, pos.positionId);
    assert.deepEqual([again.status, again.body.error.code], [409, 'INVALID_REQUEST']);
    assert.equal((await free(user)).toString(), before.sub(margin).sub(openFee).toString());
  });

  /**
   * Waits for the BACKGROUND checker to close the position. Only /history is polled: unlike the open-positions
   * read it does not run the trigger check, so this proves the timer-driven path on the real stack.
   */
  const closedByChecker = (user: TestUser, positionId: string) =>
    waitFor(async () => {
      const items = (await http(stack, '/v1/futures/history?limit=20', { headers: user.auth })).body.data.items;
      return items.find((p: { positionId: string }) => p.positionId === positionId) ?? null;
    }, 10_000, 'position closed by the background checker');

  /** free_after = free_before − fees + realizedPnl (the margin returns, so only fees and PnL remain). */
  const assertBooked = async (user: TestUser, before: Decimal, closed: { fees: string; realizedPnl: string }) =>
    assert.equal((await free(user)).toString(), before.sub(D(closed.fees)).add(D(closed.realizedPnl)).toString(), 'balance = before − fees + realized PnL');

  it('STOP LOSS: the market falls through the stop → closed by the background checker, once, loss and balance exact', async () => {
    const user = await register(stack);
    await setMarket(user, 60_000);
    const before = await free(user);

    const opened = await open(user, 'LONG', 5, '1000', { stopLoss: '59000', takeProfit: '65000' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;
    assert.deepEqual([pos.stopLoss, pos.takeProfit], ['59000', '65000']);

    await setMarket(user, 58_500); // gaps below the stop
    const closed = await closedByChecker(user, pos.positionId);
    assert.deepEqual([closed.status, closed.closeReason, closed.margin, closed.quantity], ['CLOSED', 'STOP_LOSS', '0', '0']);
    assert.ok(D(closed.realizedPnl).isNegative(), 'a stop loss realizes a loss');
    assert.ok(D(closed.realizedPnl).neg().lt(D(pos.margin)), 'the loss is smaller than the margin: the stop acted before the liquidation');
    assert.ok(Number(closed.closePrice) < 59_000 && Number(closed.closePrice) > 58_000, `closed at the market bid, got ${closed.closePrice}`);
    await assertBooked(user, before, closed);

    // Once: the price keeps moving (through the take profit too) and nothing about the closed position changes.
    await setMarket(user, 66_000);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const again = await position(user, pos.positionId);
    assert.deepEqual([again.status, again.closeReason, again.realizedPnl, again.fees], ['CLOSED', 'STOP_LOSS', closed.realizedPnl, closed.fees]);
    await assertBooked(user, before, closed);
    assert.equal((await http(stack, '/v1/futures/history?limit=20', { headers: user.auth })).body.data.items.filter((p: { positionId: string }) => p.positionId === pos.positionId).length, 1);
  });

  it('TAKE PROFIT on a SHORT: the market falls to the target → closed by the background checker with a profit', async () => {
    const user = await register(stack);
    await setMarket(user, 63_000);
    const before = await free(user);

    const opened = await open(user, 'SHORT', 5, '800', { stopLoss: '66000', takeProfit: '61500' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    const pos = opened.body.data.position;

    await setMarket(user, 61_000);
    const closed = await closedByChecker(user, pos.positionId);
    assert.deepEqual([closed.status, closed.closeReason], ['CLOSED', 'TAKE_PROFIT']);
    assert.ok(D(closed.realizedPnl).isPositive());
    const expected = (Number(pos.entryPrice) - Number(closed.closePrice)) * Number(pos.quantity);
    assert.ok(Math.abs(Number(closed.realizedPnl) - expected) < 1e-6, `pnl ${closed.realizedPnl} vs ${expected}`);
    await assertBooked(user, before, closed);
  });

  it('a protection added later by API fires too, and the stop is refused above the market for a LONG (nothing booked)', async () => {
    const user = await register(stack);
    await setMarket(user, 60_000);
    const before = await free(user);
    const opened = await open(user, 'LONG', 5, '500');
    const pos = opened.body.data.position;

    const wrong = await http(stack, `/v1/futures/positions/${pos.positionId}/protection`, jsonPost({ clientRequestId: key('fp'), stopLoss: '61000' }, user.auth));
    assert.deepEqual([wrong.status, wrong.body.error.code], [400, 'INVALID_STOP_LOSS']);
    const set = await http(stack, `/v1/futures/positions/${pos.positionId}/protection`, jsonPost({ clientRequestId: key('fp'), stopLoss: '59000' }, user.auth));
    assert.equal(set.status, 201, JSON.stringify(set.body));

    await setMarket(user, 58_800);
    const closed = await closedByChecker(user, pos.positionId);
    assert.equal(closed.closeReason, 'STOP_LOSS');
    await assertBooked(user, before, closed);
  });

  it('every ledger still balances after the whole lifecycle (double-entry reconciliation)', async () => {
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report.assets.filter((a) => !a.ok)));
  });
});
