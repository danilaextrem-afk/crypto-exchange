/**
 * Bybit V5 answer parsing — decimal edge cases (SONNET-HANDOFF task 5).
 *
 * Every number the adapter takes from the venue must either be refused as MALFORMED_RESPONSE (the whole
 * answer, never half-used) or be a value the rest of the system can compute with (Decimal). A value that
 * passes the parser but not Decimal would be stored and then break every later read of that order.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { parseExecution, parseInstrument, parseOrder } from '../src/live-trading/bybit/parse.ts';

const ORDER = {
  orderId: 'venue-order-1', orderLinkId: 'vx-0123456789abcdef0123456789abcdef', symbol: 'BTCUSDT', side: 'Buy', orderType: 'Limit',
  price: '50000', qty: '0.001', orderStatus: 'New', avgPrice: '', cumExecQty: '0', cumExecValue: '0', leavesQty: '0.001',
  rejectReason: 'EC_NoError', triggerPrice: '0', createdTime: '1763000000000', updatedTime: '1763000000000',
};
const EXECUTION = {
  execId: 'exec-1', orderId: 'venue-order-1', orderLinkId: 'vx-0123456789abcdef0123456789abcdef', symbol: 'BTCUSDT', side: 'Buy',
  execPrice: '50000', execQty: '0.001', execValue: '50', execFee: '0.000001', feeCurrency: 'BTC', execType: 'Trade',
  execTime: '1763000000000', isMaker: false,
};
const ORDER_FIELDS = ['price', 'qty', 'cumExecQty', 'cumExecValue', 'leavesQty'] as const;
const EXEC_FIELDS = ['execPrice', 'execQty', 'execValue', 'execFee'] as const;

const malformed = (fn: () => unknown, what: string) => assert.throws(fn, (e: Error & { kind?: string }) => e.kind === 'MALFORMED_RESPONSE', what);

describe('Bybit parse: decimal fields', () => {
  it('the fixtures themselves parse', () => {
    assert.equal(parseOrder(ORDER, 'spot').qty, '0.001');
    assert.equal(parseExecution(EXECUTION, 'spot').execFee, '0.000001');
  });

  it('refuses exponent notation, signs, blanks, separators, hex, NaN/Infinity, non-ASCII digits, numbers and nulls', () => {
    const bad: unknown[] = ['1e5', '1E-8', '5e-324', '+1', ' 1', '1 ', '1,5', '1_000', '.5', '1.', '0x10', 'NaN', 'Infinity', '-Infinity', '١٢', '１', '', null, 1, 0.1, true, {}, []];
    for (const value of bad) {
      for (const f of ORDER_FIELDS) malformed(() => parseOrder({ ...ORDER, [f]: value }, 'spot'), `order.${f}=${JSON.stringify(value)}`);
      for (const f of EXEC_FIELDS) malformed(() => parseExecution({ ...EXECUTION, [f]: value }, 'spot'), `execution.${f}=${JSON.stringify(value)}`);
    }
  });

  it('a negative value is refused where it cannot occur; a negative fee (rebate) is accepted', () => {
    for (const f of ORDER_FIELDS) malformed(() => parseOrder({ ...ORDER, [f]: '-1' }, 'spot'), f);
    for (const f of ['execPrice', 'execQty', 'execValue'] as const) malformed(() => parseExecution({ ...EXECUTION, [f]: '-1' }, 'spot'), f);
    assert.equal(parseExecution({ ...EXECUTION, execFee: '-0.0000002' }, 'spot').execFee, '-0.0000002');
  });

  it('precision: values Decimal can hold are accepted exactly; longer ones are refused, not stored', () => {
    const tiny = `0.${'0'.repeat(23)}1`; // 24 fractional digits
    assert.equal(parseExecution({ ...EXECUTION, execFee: tiny }, 'spot').execFee, tiny);
    malformed(() => parseExecution({ ...EXECUTION, execFee: `0.${'0'.repeat(24)}1` }, 'spot'), '25 fractional digits');
    malformed(() => parseOrder({ ...ORDER, qty: `${'9'.repeat(30)}.${'9'.repeat(20)}` }, 'spot'), 'longer than Decimal accepts');
  });

  it('property (fixed seed): every decimal the parser accepts is a Decimal with the same text', () => {
    let seed = 0x5eed1234;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const digits = (n: number) => Array.from({ length: n }, () => String(rand(10))).join('');
    let accepted = 0;
    let refused = 0;
    for (let i = 0; i < 4000; i += 1) {
      const intLen = 1 + rand(36);
      const fracLen = rand(37);
      const sign = rand(8) === 0 ? '-' : '';
      const text = `${sign}${digits(intLen)}${fracLen > 0 ? `.${digits(fracLen)}` : ''}`;
      let parsed: string | null = null;
      try {
        parsed = parseExecution({ ...EXECUTION, execFee: text }, 'spot').execFee;
      } catch (error) {
        assert.equal((error as { kind?: string }).kind, 'MALFORMED_RESPONSE', text);
      }
      if (parsed === null) {
        refused += 1;
        continue;
      }
      accepted += 1;
      const d = Decimal.tryParse(parsed);
      assert.ok(d !== null, `accepted by the parser but not computable: ${parsed}`);
    }
    assert.ok(accepted > 500 && refused > 500, `both sides exercised (accepted ${accepted}, refused ${refused})`);
  });

  it('no trigger: "", "0" and any zero spelling mean no trigger, never a trigger at price 0', () => {
    for (const t of ['', '0', '0.0', '0.00', '0.00000000']) assert.equal(parseOrder({ ...ORDER, triggerPrice: t }, 'spot').triggerPrice, null, t);
    const { triggerPrice: _omit, ...withoutTrigger } = ORDER;
    assert.equal(parseOrder(withoutTrigger, 'spot').triggerPrice, null);
    assert.equal(parseOrder({ ...ORDER, triggerPrice: '51000.5' }, 'spot').triggerPrice, '51000.5');
    malformed(() => parseOrder({ ...ORDER, triggerPrice: '-1' }, 'spot'), 'negative trigger');
  });
});

describe('Bybit instruments: Spot quantity increment and quote minimum', () => {
  const wanted = { category: 'spot', symbol: 'BTCUSDT' } as const;
  const instrument = {
    symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', status: 'Trading',
    lotSizeFilter: { basePrecision: '0.000001', minOrderAmt: '5' },
    priceFilter: { tickSize: '0.1' },
  };

  it('accepts the documented Spot limits without the deprecated minOrderQty field', () => {
    const rules = parseInstrument({ list: [instrument] }, wanted);
    assert.equal(rules.minQty, '0.000001');
    assert.equal(rules.minNotional, '5');
  });

  it('refuses a zero tick, a zero quantity increment and a missing quote minimum', () => {
    malformed(() => parseInstrument({ list: [{ ...instrument, priceFilter: { tickSize: '0' } }] }, wanted), 'zero tick');
    malformed(() => parseInstrument({ list: [{ ...instrument, lotSizeFilter: { basePrecision: '0', minOrderAmt: '5' } }] }, wanted), 'zero quantity increment');
    malformed(() => parseInstrument({ list: [{ ...instrument, lotSizeFilter: { basePrecision: '0.000001' } }] }, wanted), 'missing quote minimum');
  });
});
