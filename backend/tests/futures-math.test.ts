/** Futures simulator: the pure arithmetic (exact decimals, rounding against the user). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { feeOf, isLiquidated, liquidationPrice, maintenanceMargin, marginRatioPercent, marginShare, pnlOf, riskLevel, settleClose, sizeFromMargin, isValidLeverage } from '../src/futures/futures-math.ts';
import { D } from './helpers.ts';

describe('futures math', () => {
  it('liquidation price: long below entry, short above, rounded against the user to the tick', () => {
    const tick = D('0.01');
    assert.equal(liquidationPrice('LONG', D('100'), 10, tick).toString(), '90.5');
    assert.equal(liquidationPrice('SHORT', D('100'), 10, tick).toString(), '109.5');
    assert.equal(liquidationPrice('LONG', D('100'), 20, tick).toString(), '95.5');
    assert.equal(liquidationPrice('SHORT', D('100'), 20, tick).toString(), '104.5');
    assert.equal(liquidationPrice('LONG', D('100'), 1, tick).toString(), '0.5');
    assert.equal(liquidationPrice('SHORT', D('100'), 1, tick).toString(), '199.5');
    // 100.01 × 9.05 / 10 = 90.50905 → long rounds UP (liquidated earlier), short 100.01 × 10.95 / 10 = 109.50...→ DOWN
    assert.equal(liquidationPrice('LONG', D('100.01'), 10, tick).toString(), '90.51');
    assert.equal(liquidationPrice('SHORT', D('100.01'), 10, tick).toString(), '109.51');
    assert.equal(liquidationPrice('SHORT', D('100.03'), 10, tick).toString(), '109.53');
  });

  it('liquidation trigger: long at or below, short at or above', () => {
    assert.equal(isLiquidated('LONG', D('90.5'), D('90.5')), true);
    assert.equal(isLiquidated('LONG', D('90.51'), D('90.5')), false);
    assert.equal(isLiquidated('SHORT', D('109.5'), D('109.5')), true);
    assert.equal(isLiquidated('SHORT', D('109.49'), D('109.5')), false);
  });

  it('at the liquidation price the equity equals the maintenance margin (risk indicator agrees)', () => {
    const entry = D('100');
    const qty = D('10');
    const notional = entry.mul(qty);
    const margin = notional.div(D('10'), 8, 'ceil');
    const m = maintenanceMargin(notional, 8);
    const liqLong = liquidationPrice('LONG', entry, 10, D('0.01'));
    assert.equal(marginRatioPercent(m, margin, pnlOf('LONG', entry, liqLong, qty, 8)).toString(), '100');
    const liqShort = liquidationPrice('SHORT', entry, 10, D('0.01'));
    assert.equal(marginRatioPercent(m, margin, pnlOf('SHORT', entry, liqShort, qty, 8)).toString(), '100');
  });

  it('PnL long and short; rounding goes against the user', () => {
    assert.equal(pnlOf('LONG', D('100'), D('110'), D('2'), 8).toString(), '20');
    assert.equal(pnlOf('SHORT', D('100'), D('110'), D('2'), 8).toString(), '-20');
    assert.equal(pnlOf('SHORT', D('100'), D('90'), D('2'), 8).toString(), '20');
    assert.equal(pnlOf('LONG', D('100'), D('100.003'), D('1'), 2).toString(), '0');
    assert.equal(pnlOf('SHORT', D('100'), D('100.003'), D('1'), 2).toString(), '-0.01');
    assert.equal(pnlOf('LONG', D('100'), D('99.999'), D('1'), 2).toString(), '-0.01');
  });

  it('sizing: quantity floored to the step, margin rounded up, never more than the budget buys', () => {
    const s = sizeFromMargin({ margin: D('1000'), leverage: 10, entryPrice: D('60060.51'), qtyStep: D('0.000001'), precision: 8 });
    assert.equal(s.quantity.toString(), '0.166498');
    assert.equal(s.notional.toString(), '9999.95479398');
    assert.equal(s.initialMargin.toString(), '999.9954794');
    assert.ok(s.initialMargin.lte(D('1000')));
    const dust = sizeFromMargin({ margin: D('1'), leverage: 1, entryPrice: D('60060.51'), qtyStep: D('0.000001'), precision: 8 });
    assert.equal(dust.quantity.toString(), '0.000016');
    assert.equal(sizeFromMargin({ margin: D('0.01'), leverage: 1, entryPrice: D('60060.51'), qtyStep: D('0.000001'), precision: 8 }).quantity.toString(), '0');
    assert.equal(sizeFromMargin({ margin: D('100'), leverage: 3, entryPrice: D('100'), qtyStep: D('1'), precision: 2 }).initialMargin.toString(), '100');
    assert.equal(sizeFromMargin({ margin: D('100.01'), leverage: 3, entryPrice: D('33.33'), qtyStep: D('0.01'), precision: 2 }).initialMargin.toString(), '99.99');
    assert.equal(sizeFromMargin({ margin: D('100'), leverage: 7, entryPrice: D('33.35'), qtyStep: D('0.01'), precision: 2 }).initialMargin.toString(), '99.96');
  });

  it('fees (existing model: percent of notional, rounded up) and maintenance margin', () => {
    assert.equal(feeOf(D('1000.5'), D('0.1'), 2).toString(), '1.01');
    assert.equal(feeOf(D('1000'), D('0.1'), 8).toString(), '1');
    assert.equal(feeOf(D('0'), D('0.1'), 8).toString(), '0');
    assert.equal(maintenanceMargin(D('1000'), 8).toString(), '5');
    assert.equal(maintenanceMargin(D('1000.01'), 2).toString(), '5.01');
  });

  it('margin share of a partial close, the last close takes the rest', () => {
    assert.equal(marginShare(D('100'), D('1'), D('3'), 8).toString(), '33.33333333');
    assert.equal(marginShare(D('100'), D('3'), D('3'), 8).toString(), '100');
    assert.equal(marginShare(D('100'), D('1'), D('4'), 8).toString(), '25');
  });

  it('settlement: loss is capped at the margin, the fee never exceeds the payout, net is never negative', () => {
    const win = settleClose({ marginReturned: D('100'), rawPnl: D('20'), fee: D('1') });
    assert.deepEqual([win.pnl.toString(), win.fee.toString(), win.net.toString()], ['20', '1', '119']);
    const loss = settleClose({ marginReturned: D('100'), rawPnl: D('-60'), fee: D('1') });
    assert.deepEqual([loss.pnl.toString(), loss.net.toString()], ['-60', '39']);
    const wiped = settleClose({ marginReturned: D('100'), rawPnl: D('-250'), fee: D('1') });
    assert.deepEqual([wiped.pnl.toString(), wiped.fee.toString(), wiped.net.toString(), wiped.rawPnl.toString()], ['-100', '0', '0', '-250']);
    const nearly = settleClose({ marginReturned: D('100'), rawPnl: D('-99.5'), fee: D('1') });
    assert.deepEqual([nearly.fee.toString(), nearly.net.toString()], ['0.5', '0']);
  });

  it('margin ratio and risk levels', () => {
    assert.equal(marginRatioPercent(D('5'), D('100'), D('0')).toString(), '5');
    assert.equal(marginRatioPercent(D('5'), D('100'), D('-50')).toString(), '10');
    assert.equal(marginRatioPercent(D('5'), D('100'), D('-95')).toString(), '100');
    assert.equal(marginRatioPercent(D('5'), D('100'), D('-120')).toString(), '100');
    assert.deepEqual([D('29.99'), D('30'), D('59.99'), D('60'), D('100')].map((v) => riskLevel(v)), ['LOW', 'MEDIUM', 'MEDIUM', 'HIGH', 'HIGH']);
  });

  it('leverage is an integer from 1 to 20', () => {
    assert.deepEqual([0, 1, 20, 21, 2.5, -3, Number.NaN].map(isValidLeverage), [false, true, true, false, false, false, false]);
  });
});
