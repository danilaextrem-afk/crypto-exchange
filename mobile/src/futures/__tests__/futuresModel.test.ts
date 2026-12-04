import type { FuturesPosition } from '../../api/contracts';
import { CLOSE_REASON_LABEL, futuresEntryVisible, closeSummary, levelEstimate, protectionIssue, compareDecimal, futuresEnabled, isPositiveAmount, mergePage, newRequestId, openFormIssue, parseLeverage, quantityForPercent, riskBarPercent, sanitizeAmount } from '../futuresModel';

const pos = (id: string) => ({ positionId: id }) as unknown as FuturesPosition;

describe('futures simulator: helpers of the screen', () => {
  it('the section shows unless the server says the flag is off', () => {
    expect(futuresEnabled({ futures: true })).toBe(true);
    expect(futuresEnabled({})).toBe(true);
    expect(futuresEnabled(null)).toBe(true);
    expect(futuresEnabled({ futures: false })).toBe(false);
  });

  it('leverage: whole numbers from 1 to the limit, «5x» accepted', () => {
    expect(parseLeverage('5', 20)).toBe(5);
    expect(parseLeverage(' 10x ', 20)).toBe(10);
    expect([parseLeverage('0', 20), parseLeverage('21', 20), parseLeverage('2.5', 20), parseLeverage('', 20), parseLeverage('abc', 20)]).toEqual([null, null, null, null, null]);
  });

  it('amount input keeps digits and one separator; comma becomes a dot', () => {
    expect(sanitizeAmount('1 250,5678')).toBe('1250.56');
    expect(sanitizeAmount('007')).toBe('7');
    expect(sanitizeAmount(',5')).toBe('0.5');
    expect(sanitizeAmount('1.2.3')).toBe('1.23');
    expect(sanitizeAmount('abc')).toBe('');
    expect([isPositiveAmount('0'), isPositiveAmount('0.00'), isPositiveAmount('0.01'), isPositiveAmount('12'), isPositiveAmount('')]).toEqual([false, false, true, true, false]);
  });

  it('exact decimal comparison, no float drift', () => {
    expect(compareDecimal('0.1', '0.10')).toBe(0);
    expect(compareDecimal('10000', '9999.99999999')).toBe(1);
    expect(compareDecimal('999.9954794', '1000')).toBe(-1);
  });

  it('form issues: leverage, amount, funds', () => {
    const base = { margin: '100', leverage: 5, available: '1000', maxLeverage: 20 };
    expect(openFormIssue(base)).toBeNull();
    expect(openFormIssue({ ...base, margin: '' })).toBeNull();
    expect(openFormIssue({ ...base, leverage: 25 })?.field).toBe('leverage');
    expect(openFormIssue({ ...base, leverage: null })?.field).toBe('leverage');
    expect(openFormIssue({ ...base, margin: '0' })?.field).toBe('margin');
    expect(openFormIssue({ ...base, margin: '1000.01' })?.field).toBe('funds');
    expect(openFormIssue({ ...base, available: null, margin: '5000' })).toBeNull();
  });

  it('request keys are valid for the server and differ per action', () => {
    const a = newRequestId('open');
    const b = newRequestId('open');
    expect(/^[A-Za-z0-9_-]{8,64}$/.test(a)).toBe(true);
    expect(a === b).toBe(false);
    expect(newRequestId('close', () => 0.5, () => 1000).startsWith('close-')).toBe(true);
  });

  it('percent of a position: rounded down to the step; whole position when it would leave dust', () => {
    expect(quantityForPercent('0.166498', 50, '0.000001', '0.00005')).toBe('0.083249');
    expect(quantityForPercent('0.166498', 25, '0.000001', '0.00005')).toBe('0.041624');
    expect(quantityForPercent('1', 50, '0.1', '0.1')).toBe('0.5');
    expect(quantityForPercent('0.166498', 100, '0.000001', '0.00005')).toBeNull();
    expect(quantityForPercent('0.0001', 25, '0.00001', '0.00005')).toBeNull(); // 0.000025 < minimum
    expect(quantityForPercent('0.0001', 75, '0.00001', '0.00005')).toBeNull(); // the rest would be below the minimum
    expect(quantityForPercent('5', 50, '1', '1')).toBe('2');
    expect(quantityForPercent('x', 50, '1', '1')).toBeNull();
  });

  it('history pages merge without repeats', () => {
    expect(mergePage([pos('a'), pos('b')], [pos('b'), pos('c')]).map((p) => p.positionId)).toEqual(['a', 'b', 'c']);
  });

  it('risk bar follows the server ratio, clamped to 0–100', () => {
    expect([riskBarPercent(null), riskBarPercent('12.34'), riskBarPercent('100'), riskBarPercent('250'), riskBarPercent('x')]).toEqual([0, 12, 100, 100, 0]);
  });

  it('close summary says what happened, without promises', () => {
    expect(closeSummary({ liquidated: false, closedQuantity: '0.5', pnl: '-3.2' }, 'BTC')).toBe('Закрыто 0.5 BTC. Результат: −3.2 USDT (демо).');
    expect(closeSummary({ liquidated: true, closedQuantity: '0.5', pnl: '-10' }, 'BTC')).toContain('ликвидирована');
  });

  it('the entry stays while positions remain open even if the flag is off', () => {
    expect([futuresEntryVisible(true, 0), futuresEntryVisible(false, 0), futuresEntryVisible(false, 2)]).toEqual([true, false, true]);
  });
});

describe('futures simulator: stop loss / take profit helpers', () => {
  const base = { stopLoss: '', takeProfit: '', mark: '60000', liquidation: '54000' };

  it('LONG: liquidation < stop loss < mark < take profit; empty means not set', () => {
    expect(protectionIssue({ ...base, side: 'LONG' })).toBeNull();
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '58000', takeProfit: '62000' })).toBeNull();
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '61000' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '60000' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '54000' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '50000' })?.message).toContain('ликвидации');
    expect(protectionIssue({ ...base, side: 'LONG', takeProfit: '59000' })?.field).toBe('takeProfit');
  });

  it('SHORT is the mirror image', () => {
    const short = { ...base, side: 'SHORT' as const, liquidation: '66000' };
    expect(protectionIssue({ ...short, stopLoss: '62000', takeProfit: '58000' })).toBeNull();
    expect(protectionIssue({ ...short, stopLoss: '59000' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...short, stopLoss: '66000' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...short, takeProfit: '61000' })?.field).toBe('takeProfit');
  });

  it('rejects zero / garbage; without a price nothing else can be said', () => {
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '0' })?.field).toBe('stopLoss');
    expect(protectionIssue({ ...base, side: 'LONG', takeProfit: '0.00' })?.field).toBe('takeProfit');
    expect(protectionIssue({ ...base, side: 'LONG', stopLoss: '70000', mark: null, liquidation: null })).toBeNull();
  });

  it('close reasons are shown in Russian and a trigger has its own summary', () => {
    expect(CLOSE_REASON_LABEL.STOP_LOSS).toBe('сработал стоп-лосс');
    expect(CLOSE_REASON_LABEL.TAKE_PROFIT).toBe('сработал тейк-профит');
    expect(CLOSE_REASON_LABEL.LIQUIDATION).toBe('ликвидация');
    expect(closeSummary({ liquidated: false, closedQuantity: '0.1', pnl: '-5', closeReason: 'STOP_LOSS' }, 'BTC')).toContain('стоп-лосс');
    expect(closeSummary({ liquidated: false, closedQuantity: '0.1', pnl: '5', closeReason: 'TAKE_PROFIT' }, 'BTC')).toContain('тейк-профит');
    expect(closeSummary({ liquidated: false, closedQuantity: '0.1', pnl: '5' }, 'BTC')).toContain('Результат');
  });

  it('estimate line and the protect request key', () => {
    expect(levelEstimate('Результат', null)).toBeNull();
    expect(levelEstimate('Результат', '-12.5')).toBe('Результат: −12.5 USDT после комиссии');
    expect(/^[A-Za-z0-9_-]{8,64}$/.test(newRequestId('protect'))).toBe(true);
  });
});
