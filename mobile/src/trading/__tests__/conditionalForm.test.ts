import { buildRequest, checkOcoLimit, checkStop, orderTypeLabel, reserveEstimate, slippageBound, stopWhere, triggerText, EXPIRY_OPTIONS, expiryAt } from '../conditionalForm';

describe('Phase 11 order form (mirrors the server rules)', () => {
  it('where the stop must be', () => {
    expect([stopWhere('STOP_MARKET', 'SELL'), stopWhere('STOP_MARKET', 'BUY'), stopWhere('TAKE_PROFIT', 'SELL'), stopWhere('TAKE_PROFIT', 'BUY'), stopWhere('STOP_LIMIT', 'SELL'), stopWhere('OCO', 'SELL')]).toEqual(['below', 'above', 'above', 'below', 'any', 'below']);
  });

  it('checks the stop and the OCO target against the current price', () => {
    expect(checkStop('STOP_MARKET', 'SELL', 59000, 59940)).toEqual({ ok: true });
    expect(checkStop('STOP_MARKET', 'SELL', 61000, 59940).ok).toBe(false);
    expect(checkStop('TAKE_PROFIT', 'SELL', 61000, 59940)).toEqual({ ok: true });
    expect(checkStop('STOP_LIMIT', 'BUY', 59940, 59940).ok).toBe(false);
    expect(checkStop('STOP_MARKET', 'SELL', null, 59940).ok).toBe(false);
    expect(checkStop('LIMIT', 'SELL', null, null)).toEqual({ ok: true });
    expect(checkOcoLimit('SELL', 61000, 59940)).toEqual({ ok: true });
    expect(checkOcoLimit('SELL', 59000, 59940).ok).toBe(false);
    expect(checkOcoLimit('BUY', 59000, 60060)).toEqual({ ok: true });
  });

  it('the slippage bound and the reservation match the server examples', () => {
    expect(slippageBound('SELL', 59000, 1, 0.01)).toBe(58410);
    expect(slippageBound('BUY', 61000, 1, 0.01)).toBe(61610);
    // server: 0.01 × 61610 = 616.1 + 0.1 % = 616.7161
    expect(reserveEstimate('STOP_MARKET', 'BUY', 0.01, { stop: 61000, limit: null, slippagePercent: 1, tick: 0.01, feePercent: 0.1 })).toBeCloseTo(616.7161, 6);
    expect(reserveEstimate('OCO', 'BUY', 0.01, { stop: 61000, limit: 59000, slippagePercent: 1, tick: 0.01, feePercent: 0.1 })).toBeCloseTo(616.7161, 6);
    expect(reserveEstimate('OCO', 'SELL', 0.01, { stop: 59000, limit: 61000, slippagePercent: 1, tick: 0.01, feePercent: 0.1 })).toBe(0.01);
  });

  it('builds the right request for each type', () => {
    const input = { clientOrderId: 'cid-12345678', symbol: 'BTCUSDT', side: 'SELL' as const, quantity: '0.01', limitPrice: '61000', stopPrice: '59000' };
    expect(buildRequest('STOP_MARKET', input)).toEqual({ kind: 'order', body: { clientOrderId: 'cid-12345678', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', type: 'STOP_MARKET', stopPrice: '59000' } });
    expect(buildRequest('STOP_LIMIT', input).body).toEqual({ clientOrderId: 'cid-12345678', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', type: 'STOP_LIMIT', limitPrice: '61000', stopPrice: '59000' });
    expect(buildRequest('LIMIT', input).body).toEqual({ clientOrderId: 'cid-12345678', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', type: 'LIMIT', limitPrice: '61000' });
    expect(buildRequest('OCO', input)).toEqual({ kind: 'oco', body: { clientOrderId: 'cid-12345678', symbol: 'BTCUSDT', side: 'SELL', quantity: '0.01', limitPrice: '61000', stopPrice: '59000' } });
  });

  it('labels for lists and the trigger sentence', () => {
    expect(orderTypeLabel({ type: 'STOP_MARKET', side: 'SELL', stopPrice: '59000', triggered: false, ocoGroupId: 'g' })).toBe('OCO · Стоп-лосс · стоп 59000 · ждёт');
    expect(orderTypeLabel({ type: 'LIMIT', side: 'BUY' })).toBe('Лимит');
    expect(triggerText('STOP_MARKET', 'SELL', '59000', 59940)).toBe('Сработает, когда цена продажи упадёт до 59000.');
    expect(triggerText('STOP_LIMIT', 'BUY', '61000', 60060)).toBe('Сработает, когда цена покупки вырастет до 61000.');
  });
});

describe('LIMIT expiry (final release)', () => {
  it('turns the choice into expiresAt and sends it only with LIMIT', () => {
    const now = 1_800_000_000_000;
    expect(expiryAt('gtc', now)).toBeNull();
    expect(expiryAt('1d', now)).toBe(now + 86_400_000);
    expect(expiryAt('7d', now)).toBe(now + 7 * 86_400_000);
    const input = { clientOrderId: 'c-123456789', symbol: 'BTCUSDT', side: 'BUY' as const, quantity: '0.01', limitPrice: '59000', stopPrice: '58000', expiresAt: now + 86_400_000 };
    expect(buildRequest('LIMIT', input)).toEqual({ kind: 'order', body: { clientOrderId: 'c-123456789', symbol: 'BTCUSDT', side: 'BUY', quantity: '0.01', type: 'LIMIT', limitPrice: '59000', expiresAt: now + 86_400_000 } });
    expect('expiresAt' in buildRequest('STOP_LIMIT', input).body).toBe(false);
    expect('expiresAt' in buildRequest('LIMIT', { ...input, expiresAt: null }).body).toBe(false);
    expect(EXPIRY_OPTIONS.map((o) => o.value)).toEqual(['gtc', '1d', '7d']);
  });
});
