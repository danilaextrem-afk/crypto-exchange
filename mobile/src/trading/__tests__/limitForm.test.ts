import { checkPriceInput, limitReserve } from '../format';

describe('limit price input', () => {
  it('accepts prices on the tick grid, with comma or spaces, normalised', () => {
    expect(checkPriceInput('59 000,50', '0.01')).toEqual({ ok: true, price: '59000.5' });
    expect(checkPriceInput('0059000', '0.5')).toEqual({ ok: true, price: '59000' });
    expect(checkPriceInput('0.00012', '0.00001')).toEqual({ ok: true, price: '0.00012' });
  });

  it('rejects empty, junk, zero and off-grid prices with a clear message', () => {
    expect(checkPriceInput('', '0.01')).toEqual({ ok: false, message: 'Введите цену в USDT' });
    expect(checkPriceInput('59k', '0.01').ok).toBe(false);
    expect(checkPriceInput('0', '0.01')).toEqual({ ok: false, message: 'Цена должна быть больше нуля' });
    expect(checkPriceInput('59000.005', '0.01')).toEqual({ ok: false, message: 'Цена должна быть кратна шагу 0,01' });
    expect(checkPriceInput('59000.3', '0.5').ok).toBe(false);
  });

  it('reserve hint: BUY = quantity × price + fee, SELL = the coins', () => {
    expect(limitReserve('BUY', '0.01', '59000', '0.1')).toBe('590.59');
    expect(limitReserve('BUY', '0.001', '59000', '0.1')).toBe('59.059');
    expect(limitReserve('SELL', '0.01', '59000', '0.1')).toBe('0.01');
  });
});
