import type { FuturesPosition } from '../../api/contracts';
import { ALERT_TEXT, clampLeverage, filterHistory, fractionFromLeverage, isMarketDataError, leverageFromFraction, leverageMaxFor, liquidationAlert, liquidationDistancePercent, pnlAtPrice, priceForPnl, priceForRoe, pricesStale, ratioPercent, reasonOf, reconcilePositions, riskState, roeAtPrice, roePercent, sumDecimal } from '../futuresMath';

const p = (over: Partial<FuturesPosition>) => ({ positionId: 'a', side: 'LONG', status: 'OPEN', closeReason: null, markPrice: '100', ...over }) as unknown as FuturesPosition;

describe('futures math (display only, exact decimals)', () => {
  it('ROE = PnL / margin, signed, rounded half away from zero', () => {
    expect(roePercent('12.5', '100')).toBe('12.50');
    expect(roePercent('-3.3333', '100')).toBe('-3.33');
    expect(roePercent('0.005', '1')).toBe('0.50');
    expect(roePercent('-0.0001', '100')).toBe('0.00');
    expect(roePercent('1', '0')).toBeNull();
    expect(roePercent(null, '10')).toBeNull();
    expect(ratioPercent('1', '3', 4)).toBe('33.3333');
  });

  it('distance to liquidation: LONG above it, SHORT below it, 0 once crossed', () => {
    expect(liquidationDistancePercent('LONG', '100', '80')).toBe('20.00');
    expect(liquidationDistancePercent('SHORT', '100', '120.5')).toBe('20.50');
    expect(liquidationDistancePercent('LONG', '79', '80')).toBe('0.00');
    expect(liquidationDistancePercent('SHORT', '121', '120')).toBe('0.00');
    expect(liquidationDistancePercent('LONG', null, '80')).toBeNull();
    expect(liquidationDistancePercent('LONG', '0', '80')).toBeNull();
  });

  it('ROE at a price scales with leverage and flips for SHORT', () => {
    expect(roeAtPrice('LONG', '100', 10, '101')).toBe('10.00');
    expect(roeAtPrice('LONG', '100', 10, '99')).toBe('-10.00');
    expect(roeAtPrice('SHORT', '100', 5, '98')).toBe('10.00');
    expect(roeAtPrice('SHORT', '100', 5, 'x')).toBeNull();
  });

  it('PnL at a price before fees, exact', () => {
    expect(pnlAtPrice('LONG', '100.1', '0.3', '101.3')).toBe('0.3600');
    expect(pnlAtPrice('SHORT', '100', '2', '101')).toBe('-2.0000');
    expect(pnlAtPrice('LONG', '1', '0.33333333', '1.5', 4)).toBe('0.1667');
  });

  it('percent target to a level price on the tick grid (LONG and SHORT, SL and TP)', () => {
    // 10x: ROE 50 % = price move of 5 %
    expect(priceForRoe({ side: 'LONG', kind: 'takeProfit', entry: '100', leverage: 10, roe: '50', tick: '0.01' })).toBe('105');
    expect(priceForRoe({ side: 'LONG', kind: 'stopLoss', entry: '100', leverage: 10, roe: '50', tick: '0.01' })).toBe('95');
    expect(priceForRoe({ side: 'SHORT', kind: 'takeProfit', entry: '100', leverage: 10, roe: '50', tick: '0.01' })).toBe('95');
    expect(priceForRoe({ side: 'SHORT', kind: 'stopLoss', entry: '100', leverage: 10, roe: '50', tick: '0.01' })).toBe('105');
    expect(priceForRoe({ side: 'LONG', kind: 'takeProfit', entry: '67321.5', leverage: 3, roe: '10', tick: '0.1' })).toBe('69565.6');
    // a stop that would go to or below zero is not a price
    expect(priceForRoe({ side: 'LONG', kind: 'stopLoss', entry: '100', leverage: 1, roe: '100', tick: '0.01' })).toBeNull();
    expect(priceForRoe({ side: 'LONG', kind: 'stopLoss', entry: '100', leverage: 1, roe: '0', tick: '0.01' })).toBeNull();
    expect(priceForRoe({ side: 'LONG', kind: 'stopLoss', entry: '', leverage: 1, roe: '5', tick: null })).toBeNull();
  });

  it('result target in USDT to a level price', () => {
    expect(priceForPnl({ side: 'LONG', kind: 'takeProfit', entry: '100', quantity: '2', amount: '10', tick: '0.01' })).toBe('105');
    expect(priceForPnl({ side: 'LONG', kind: 'stopLoss', entry: '100', quantity: '2', amount: '10', tick: '0.01' })).toBe('95');
    expect(priceForPnl({ side: 'SHORT', kind: 'takeProfit', entry: '100', quantity: '0.5', amount: '1', tick: '0.1' })).toBe('98');
    expect(priceForPnl({ side: 'SHORT', kind: 'stopLoss', entry: '100', quantity: '0.5', amount: '1', tick: '0.1' })).toBe('102');
    expect(priceForPnl({ side: 'LONG', kind: 'stopLoss', entry: '10', quantity: '1', amount: '10', tick: '0.1' })).toBeNull();
    expect(priceForPnl({ side: 'LONG', kind: 'takeProfit', entry: '10', quantity: '0', amount: '1', tick: '0.1' })).toBeNull();
  });

  it('risk bands follow the server (<30, <60) and add a critical band', () => {
    expect([riskState(null), riskState('0'), riskState('29.99'), riskState('30'), riskState('59.9'), riskState('60'), riskState('84.99'), riskState('85'), riskState('100')]).toEqual(['none', 'low', 'low', 'medium', 'medium', 'high', 'high', 'critical', 'critical']);
  });

  it('liquidation warnings by ratio or by distance', () => {
    expect(liquidationAlert('10', '40')).toBe('none');
    expect(liquidationAlert('65', '40')).toBe('caution');
    expect(liquidationAlert('10', '9.99')).toBe('caution');
    expect(liquidationAlert('10', '4.9')).toBe('danger');
    expect(liquidationAlert('90', '40')).toBe('danger');
    expect(liquidationAlert(null, null)).toBe('none');
    expect(/прибыл|гарант/i.test(ALERT_TEXT.danger + ALERT_TEXT.caution)).toBe(false);
  });

  it('leverage limit per pair, clamp and slider mapping', () => {
    const limits = { maxLeverage: 20, maxLeverageByPair: { DOGEUSDT: 5, BTCUSDT: 50, BADUSDT: 0 } };
    expect(leverageMaxFor(limits, 'DOGEUSDT')).toBe(5);
    expect(leverageMaxFor(limits, 'BTCUSDT')).toBe(20);
    expect(leverageMaxFor(limits, 'BADUSDT')).toBe(20);
    expect(leverageMaxFor(limits, 'ETHUSDT')).toBe(20);
    expect([clampLeverage(0, 1, 20), clampLeverage(99, 1, 20), clampLeverage(4.6, 1, 20), clampLeverage(NaN, 1, 20)]).toEqual([1, 20, 5, 1]);
    expect([leverageFromFraction(0, 1, 20), leverageFromFraction(1, 1, 20), leverageFromFraction(0.5, 1, 5), leverageFromFraction(2, 1, 20), leverageFromFraction(-1, 1, 20)]).toEqual([1, 20, 3, 20, 1]);
    expect([fractionFromLeverage(1, 1, 20), fractionFromLeverage(20, 1, 20), fractionFromLeverage(3, 1, 5), fractionFromLeverage(1, 1, 1)]).toEqual([0, 1, 0.5, 0]);
  });

  it('history filters by reason and side; liquidation status wins over a missing reason', () => {
    const items = [p({ positionId: '1', status: 'LIQUIDATED', closeReason: null }), p({ positionId: '2', status: 'CLOSED', closeReason: 'STOP_LOSS', side: 'SHORT' }), p({ positionId: '3', status: 'CLOSED', closeReason: 'TAKE_PROFIT' }), p({ positionId: '4', status: 'CLOSED', closeReason: null })];
    expect(items.map(reasonOf)).toEqual(['LIQUIDATION', 'STOP_LOSS', 'TAKE_PROFIT', 'USER']);
    expect(filterHistory(items, { reason: 'ALL', side: 'ALL' })).toHaveLength(4);
    expect(filterHistory(items, { reason: 'LIQUIDATION', side: 'ALL' }).map((x) => x.positionId)).toEqual(['1']);
    expect(filterHistory(items, { reason: 'ALL', side: 'SHORT' }).map((x) => x.positionId)).toEqual(['2']);
    expect(filterHistory(items, { reason: 'USER', side: 'SHORT' })).toEqual([]);
  });

  it('sums exactly', () => {
    expect(sumDecimal(['0.1', '0.2', '-0.05'])).toBe('0.2500');
    expect(sumDecimal(['1.23456', 'x'], 2)).toBe('1.23');
    expect(sumDecimal([])).toBe('0.0000');
  });

  it('stale quotes: server code and positions without a mark price', () => {
    expect(isMarketDataError({ code: 'MARKET_DATA_UNAVAILABLE' })).toBe(true);
    expect(isMarketDataError(new Error('x'))).toBe(false);
    expect(isMarketDataError(null)).toBe(false);
    expect(pricesStale([])).toBe(false);
    expect(pricesStale([p({ markPrice: null }), p({ markPrice: null })])).toBe(true);
    expect(pricesStale([p({ markPrice: null }), p({})])).toBe(false);
  });

  it('a poll that changes nothing keeps the same objects (no re-render of the card)', () => {
    const a = [p({ positionId: '1', unrealizedPnl: '1' } as never), p({ positionId: '2', unrealizedPnl: '2' } as never)];
    const next = [{ ...a[0] } as FuturesPosition, { ...a[1], unrealizedPnl: '3' } as unknown as FuturesPosition, p({ positionId: '9' })];
    const out = reconcilePositions(a, next);
    expect(out[0]).toBe(a[0]);
    expect(out[1] === a[1]).toBe(false);
    expect(out[2]).toBe(next[2]);
    expect(reconcilePositions(null, next)).toEqual(next);
  });
});

import { shareOf } from '../futuresMath';

describe('quick margin shares', () => {
  it('rounds down, never above the amount', () => {
    expect(shareOf('1000', 25)).toBe('250');
    expect(shareOf('99.99', 10)).toBe('9.99');
    expect(shareOf('0.5', 50)).toBe('0.25');
    expect(shareOf('10', 100)).toBe('10');
    expect(shareOf('0.019', 50)).toBe('0');
    expect(shareOf(null, 25)).toBeNull();
    expect(shareOf('10', 101)).toBeNull();
    expect(shareOf('10', 12.5)).toBeNull();
  });
});
