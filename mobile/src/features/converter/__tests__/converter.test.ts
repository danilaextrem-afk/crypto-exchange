/**
 * Необязательные тесты логики модуля (Jest). Фикстуры котировок ниже — тестовые данные
 * для проверки формул, они нигде не используются в приложении.
 */
import { BTC, ETH, EUR, GBP, USD } from '../constants/currencies';
import {
  computeRate,
  configureConverterApi,
  fetchRate,
  requiredCoinIds,
  resetConverterServiceState,
  invertRate,
} from '../services/converterService';
import { ConverterError } from '../types/converter';
import type { CoinQuote, CryptoCurrency } from '../types/converter';
import { parseAmountInput, validateAmountInput } from '../utils/amountInput';
import { DECIMAL_ONE, DECIMAL_ZERO, div, fromNumber, mul, parseDecimal, roundToPlaces, toPlainString } from '../utils/decimal';
import type { Decimal } from '../utils/decimal';
import { formatAmount, formatRate } from '../utils/format';
import { searchCurrencies } from '../utils/search';

const NBSP = ' ';

function dec(text: string): Decimal {
  const value = parseDecimal(text);
  if (!value) throw new Error(`bad decimal fixture: ${text}`);
  return value;
}

function quote(id: string, usd: string, eur: string, gbp: string, updatedAt: number | null = 1_700_000_000_000): CoinQuote {
  return {
    id,
    prices: { USD: dec(usd), EUR: dec(eur), GBP: dec(gbp) },
    updatedAt,
    fetchedAt: 1_700_000_005_000,
  };
}

const quotes = new Map<string, CoinQuote>([
  ['bitcoin', quote('bitcoin', '60000', '55000', '47000')],
  ['ethereum', quote('ethereum', '3000', '2750', '2350')],
]);

describe('decimal', () => {
  it('parses plain, comma and exponent forms', () => {
    expect(toPlainString(dec('0,5'))).toBe('0.5');
    expect(toPlainString(dec('1e-7'))).toBe('0.0000001');
    expect(toPlainString(dec('1.5e3'))).toBe('1500');
    expect(toPlainString(dec('007.100'))).toBe('7.1');
  });

  it('rejects negatives and garbage', () => {
    expect(parseDecimal('-1')).toBeNull();
    expect(parseDecimal('abc')).toBeNull();
    expect(parseDecimal('')).toBeNull();
    expect(parseDecimal('.')).toBeNull();
    expect(parseDecimal('1.2.3')).toBeNull();
    expect(fromNumber(-5)).toBeNull();
    expect(fromNumber(Number.NaN)).toBeNull();
    expect(fromNumber(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('multiplies exactly (no float artefacts)', () => {
    expect(toPlainString(mul(dec('0.1'), dec('0.2')))).toBe('0.02');
    // 999 999 999 999 999 × 99 999,99 — больше 2^53, но считается точно
    expect(toPlainString(mul(dec('999999999999999'), dec('99999.99')))).toBe('99999989999999900000.01');
  });

  it('divides with many significant digits and never by zero', () => {
    expect(div(DECIMAL_ONE, DECIMAL_ZERO)).toBeNull();
    const third = div(DECIMAL_ONE, dec('3'));
    expect(third && toPlainString(third).startsWith('0.333333333333333333333333333333')).toBe(true);
    const tiny = div(dec('0.000001'), dec('1000000'));
    expect(tiny && toPlainString(tiny)).toBe('0.000000000001');
    expect(div(DECIMAL_ZERO, dec('5'))).toEqual(DECIMAL_ZERO);
  });

  it('rounds half up', () => {
    expect(toPlainString(roundToPlaces(dec('1.005'), 2))).toBe('1.01');
    expect(toPlainString(roundToPlaces(dec('1.004'), 2))).toBe('1');
    expect(toPlainString(roundToPlaces(dec('0.999'), 2))).toBe('1');
  });
});

describe('amount input', () => {
  it('rejects invalid and ambiguous changes without deriving a different amount', () => {
    for (const input of ['-5', 'USD 12', '0.0.1', '1,234e-3', '1e-', '1 23e-3']) {
      expect(validateAmountInput(input)).toEqual({ text: null, error: 'format' });
    }
  });

  it('expands pasted exponents exactly within the supported precision', () => {
    expect(validateAmountInput('1e5')).toEqual({ text: '100000', error: null });
    expect(validateAmountInput('1,2e-3')).toEqual({ text: '0.0012', error: null });
    expect(validateAmountInput('+1\u202f234,56e-3')).toEqual({ text: '1.23456', error: null });
    expect(validateAmountInput('100e-20')).toEqual({ text: '0.000000000000000001', error: null });
  });

  it('preserves ordinary edits and validates grouping before removing it', () => {
    const accepted = [
      ['', ''], ['007', '7'], ['00', '0'], ['.5', '0.5'], [',5', '0,5'],
      ['12,', '12,'], ['1,234', '1,234'], ['1 234,56', '1234,56'], ['1,234.56', '1234.56'],
      ['1.234,56', '1234,56'], ['1,234,567', '1234567'],
    ];
    for (const [input, text] of accepted) expect(validateAmountInput(input)).toEqual({ text, error: null });
  });

  it('rejects excess precision instead of truncating the amount', () => {
    for (const input of ['1E+15', '1e-19', '1234567890123456789', '0.1234567890123456789', '0'.repeat(129) + '1']) {
      expect(validateAmountInput(input)).toEqual({ text: null, error: 'range' });
    }
  });

  it('empty is null, zero is zero', () => {
    expect(parseAmountInput('')).toBeNull();
    expect(parseAmountInput('0')).toEqual(DECIMAL_ZERO);
    expect(parseAmountInput('0,')).toEqual(DECIMAL_ZERO);
    expect(toPlainString(parseAmountInput('12,5') ?? DECIMAL_ZERO)).toBe('12.5');
  });
});

describe('formatting', () => {
  it('formats fiat with 2 decimals and grouping', () => {
    expect(formatAmount(dec('1234.5'), 'fiat')).toBe(`1${NBSP}234,50`);
    expect(formatAmount(DECIMAL_ZERO, 'fiat')).toBe('0,00');
    expect(formatAmount(dec('999999999999999999999'), 'fiat')).toBe(
      `999${NBSP}999${NBSP}999${NBSP}999${NBSP}999${NBSP}999${NBSP}999,00`,
    );
  });

  it('keeps significant digits for tiny values', () => {
    expect(formatAmount(dec('0.0000085'), 'fiat')).toBe('0,0000085');
    expect(formatAmount(dec('0.00001499'), 'crypto')).toBe('0,00001499');
    // для монет < 1: не менее 8 знаков и не менее 4 значащих цифр (округление half-up)
    expect(formatAmount(dec('0.000000000012345'), 'crypto')).toBe('0,00000000001235');
    expect(formatAmount(dec('0.00000001'), 'crypto')).toBe('0,00000001');
  });

  it('formats crypto by magnitude and trims zeros', () => {
    expect(formatAmount(dec('1.5'), 'crypto')).toBe('1,5');
    expect(formatAmount(dec('1234.567'), 'crypto')).toBe(`1${NBSP}234,57`);
    expect(formatAmount(DECIMAL_ZERO, 'crypto')).toBe('0');
  });

  it('formats rates', () => {
    expect(formatRate(dec('67187.331'))).toBe(`67${NBSP}187,33`);
    expect(formatRate(dec('0.0000149'))).toBe('0,0000149');
    expect(formatRate(DECIMAL_ONE)).toBe('1,00');
  });
});

describe('rate computation', () => {
  it('crypto → fiat uses the direct quote', () => {
    const r = computeRate(BTC, EUR, quotes);
    expect(r.route).toBe('direct');
    expect(toPlainString(r.rate)).toBe('55000');
  });

  it('fiat → crypto inverts the quote', () => {
    const r = computeRate(USD, BTC, quotes);
    expect(r.route).toBe('direct');
    const back = mul(r.rate, dec('60000'));
    expect(toPlainString(roundToPlaces(back, 20))).toBe('1');
  });

  it('crypto → crypto is the USD cross-rate', () => {
    const r = computeRate(BTC, ETH, quotes);
    expect(r.route).toBe('usd-cross');
    expect(toPlainString(r.rate)).toBe('20');
    expect(r.updatedAt).toBe(1_700_000_000_000);
  });

  it('fiat → fiat bridges through BTC', () => {
    const r = computeRate(USD, EUR, quotes);
    expect(r.route).toBe('btc-bridge');
    expect(toPlainString(roundToPlaces(r.rate, 6))).toBe('0.916667');
    expect(computeRate(EUR, EUR, quotes).route).toBe('same');
  });

  it('timestamp is unknown if any quote lacks it', () => {
    const withGap = new Map(quotes);
    withGap.set('ethereum', quote('ethereum', '3000', '2750', '2350', null));
    expect(computeRate(BTC, ETH, withGap).updatedAt).toBeNull();
  });

  it('missing quote → missing_rate error (never a fake number)', () => {
    const empty = new Map<string, CoinQuote>();
    expect(() => computeRate(BTC, USD, empty)).toThrow(ConverterError);
    try {
      computeRate(BTC, USD, empty);
    } catch (e) {
      expect((e as ConverterError).kind).toBe('missing_rate');
    }
  });

  it('missing price in one fiat → missing_rate', () => {
    const partial = new Map<string, CoinQuote>([
      ['bitcoin', { id: 'bitcoin', prices: { USD: dec('60000') }, updatedAt: null, fetchedAt: 1 }],
    ]);
    expect(() => computeRate(BTC, EUR, partial)).toThrow(ConverterError);
  });

  it('does not assume tickers are unique: key is the CoinGecko id', () => {
    const fakeEth: CryptoCurrency = { kind: 'crypto', id: 'ethereum-wormhole', symbol: 'ETH', name: 'Other ETH' };
    expect(requiredCoinIds(ETH, fakeEth).sort()).toEqual(['ethereum', 'ethereum-wormhole']);

    // два актива с одним тикером «ETH» считаются по своим ID и ценам
    const pair = new Map<string, CoinQuote>([
      ['ethereum', quote('ethereum', '3000', '2750', '2350')],
      ['ethereum-wormhole', quote('ethereum-wormhole', '2970', '2722.5', '2326.5')],
    ]);
    const r = computeRate(ETH, fakeEth, pair);
    expect(r.route).toBe('usd-cross');
    expect(toPlainString(roundToPlaces(r.rate, 6))).toBe('1.010101');
  });

  it('required ids: one request covers both coins, BTC bridges two fiats', () => {
    expect(requiredCoinIds(BTC, ETH)).toEqual(['bitcoin', 'ethereum']);
    expect(requiredCoinIds(BTC, USD)).toEqual(['bitcoin']);
    expect(requiredCoinIds(USD, GBP)).toEqual(['bitcoin']);
    expect(requiredCoinIds(USD, USD)).toEqual([]);
  });

  it('inverted rate keeps the same snapshot', () => {
    const r = computeRate(BTC, ETH, quotes);
    const inv = invertRate({ fromKey: 'crypto:bitcoin', toKey: 'crypto:ethereum', ...r });
    expect(inv?.fromKey).toBe('crypto:ethereum');
    expect(inv && toPlainString(inv.rate)).toBe('0.05');
  });
});

describe('search', () => {
  const coins: CryptoCurrency[] = [
    { kind: 'crypto', id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin', marketCapRank: 1 },
    { kind: 'crypto', id: 'bitcoin-cash', symbol: 'BCH', name: 'Bitcoin Cash', marketCapRank: 20 },
    { kind: 'crypto', id: 'ethereum', symbol: 'ETH', name: 'Ethereum', marketCapRank: 2 },
    { kind: 'crypto', id: 'wrapped-bitcoin', symbol: 'WBTC', name: 'Wrapped Bitcoin', marketCapRank: 15 },
  ];

  it('finds by ticker, name and CoinGecko id, exact matches first', () => {
    expect(searchCurrencies('btc', coins).crypto[0]?.id).toBe('bitcoin');
    expect(searchCurrencies('Bitcoin', coins).crypto.map((c) => c.id)[0]).toBe('bitcoin');
    expect(searchCurrencies('bitcoin-cash', coins).crypto[0]?.id).toBe('bitcoin-cash');
    expect(searchCurrencies('евро', coins).fiat[0]?.code).toBe('EUR');
  });

  it('merges remote results without duplicates', () => {
    const remote: CryptoCurrency[] = [
      { kind: 'crypto', id: 'bitcoin', symbol: 'BTC', name: 'Bitcoin' },
      { kind: 'crypto', id: 'bitcoin-gold', symbol: 'BTG', name: 'Bitcoin Gold', marketCapRank: 90 },
    ];
    const ids = searchCurrencies('bitcoin', coins, remote).crypto.map((c) => c.id);
    expect(ids.filter((id) => id === 'bitcoin')).toHaveLength(1);
    expect(ids).toContain('bitcoin-gold');
  });

  it('empty query returns everything, fiat first', () => {
    const all = searchCurrencies('', coins);
    expect(all.fiat).toHaveLength(3);
    expect(all.crypto).toHaveLength(4);
  });
});

describe('service (mocked fetch)', () => {
  type MockResponse = { ok: boolean; status: number; headers: { get: (name: string) => string | null }; json: () => Promise<unknown> };
  const originalFetch = globalThis.fetch;

  function respond(status: number, body: unknown, headers: Record<string, string> = {}): MockResponse {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => headers[name.toLowerCase()] ?? null },
      json: async () => body,
    };
  }

  beforeEach(() => {
    resetConverterServiceState();
    configureConverterApi({ baseUrl: 'https://example.test/api/v3', apiKey: undefined, timeoutMs: 2000 });
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it('uses ONE request for a crypto pair and builds the right URL', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      return respond(200, {
        bitcoin: { usd: 60000, eur: 55000, gbp: 47000, last_updated_at: 1_700_000_000 },
        ethereum: { usd: 3000, eur: 2750, gbp: 2350, last_updated_at: 1_700_000_010 },
      });
    }) as unknown as typeof fetch;

    const rate = await fetchRate(BTC, ETH);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('/simple/price?');
    expect(calls[0]).toContain('ids=bitcoin%2Cethereum');
    expect(calls[0]).toContain('include_last_updated_at=true');
    expect(toPlainString(rate.rate)).toBe('20');
    expect(rate.updatedAt).toBe(1_700_000_000_000);

    // повторный запрос укладывается в короткий кэш в памяти — сети нет
    await fetchRate(ETH, BTC);
    expect(calls).toHaveLength(1);
    // принудительное обновление идёт в сеть
    await fetchRate(BTC, ETH, { force: true });
    expect(calls).toHaveLength(2);
  });

  it('sends the demo key header when configured', async () => {
    let headers: Record<string, string> = {};
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
      headers = init.headers;
      return respond(200, { bitcoin: { usd: 1, eur: 1, gbp: 1 } });
    }) as unknown as typeof fetch;
    configureConverterApi({ apiKey: 'CG-test' });
    await fetchRate(BTC, USD);
    expect(headers['x-cg-demo-api-key']).toBe('CG-test');
  });

  it('maps network failure to offline', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Network request failed');
    }) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'offline' });
  });

  it('maps 429 to rate_limited and pauses further requests', async () => {
    let count = 0;
    globalThis.fetch = (async () => {
      count += 1;
      return respond(429, {}, { 'retry-after': '42' });
    }) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'rate_limited', retryAfterSec: 42 });
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(count).toBe(1);
  });

  it('maps 401/403 to auth and 5xx to server', async () => {
    globalThis.fetch = (async () => respond(403, {})) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'auth' });
    globalThis.fetch = (async () => respond(503, {})) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'server' });
  });

  it('empty body for an unknown coin → missing_rate, not a fake rate', async () => {
    globalThis.fetch = (async () => respond(200, {})) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'missing_rate' });
  });

  it('same currency needs no network', async () => {
    globalThis.fetch = (async () => {
      throw new Error('must not be called');
    }) as unknown as typeof fetch;
    const rate = await fetchRate(USD, USD);
    expect(rate.route).toBe('same');
    expect(toPlainString(rate.rate)).toBe('1');
  });

  it('abort signal stops the request', async () => {
    globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = fetchRate(BTC, USD, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
  });

  it('timeout is reported as timeout', async () => {
    configureConverterApi({ timeoutMs: 30 });
    globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    await expect(fetchRate(BTC, USD)).rejects.toMatchObject({ kind: 'timeout' });
  });
});
