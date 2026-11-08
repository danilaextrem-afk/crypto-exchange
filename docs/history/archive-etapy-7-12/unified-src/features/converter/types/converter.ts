import type { Decimal } from '../utils/decimal';

/** Поддерживаемые обычные валюты (CoinGecko vs_currencies: usd, eur, gbp). */
export type FiatCode = 'USD' | 'EUR' | 'GBP';

export type CurrencyKind = 'crypto' | 'fiat';

export interface FiatCurrency {
  kind: 'fiat';
  code: FiatCode;
  /** Тикер для отображения (совпадает с code). */
  symbol: FiatCode;
  name: string;
  /** Знак валюты: $, €, £. */
  sign: string;
  /** Дополнительные названия для поиска (на русском и английском). */
  aliases: readonly string[];
}

export interface CryptoCurrency {
  kind: 'crypto';
  /** CoinGecko ID — единственный надёжный идентификатор монеты. Тикер НЕ уникален. */
  id: string;
  /** Тикер в верхнем регистре (BTC, ETH…). Может повторяться у разных монет. */
  symbol: string;
  name: string;
  /** URL логотипа (https), если известен. */
  image?: string | null;
  marketCapRank?: number | null;
}

export type Currency = FiatCurrency | CryptoCurrency;

/**
 * Как получен курс:
 *  - same        — валюты совпадают, курс 1;
 *  - direct      — напрямую из котировки CoinGecko (монета ↔ USD/EUR/GBP);
 *  - usd-cross   — кросс-курс монета ↔ монета через цены в USD;
 *  - btc-bridge  — кросс-курс фиат ↔ фиат через котировки BTC в обеих валютах.
 */
export type RateRoute = 'same' | 'direct' | 'usd-cross' | 'btc-bridge';

export interface ConversionRate {
  fromKey: string;
  toKey: string;
  /** Сколько единиц «to» в одной единице «from». Десятичное число без потери точности. */
  rate: Decimal;
  route: RateRoute;
  /** Время обновления котировки у источника (мс, самая старая из использованных) или null. */
  updatedAt: number | null;
  /** Время получения данных устройством (мс, самая старая из использованных котировок). */
  fetchedAt: number;
}

export interface CoinQuote {
  id: string;
  prices: Partial<Record<FiatCode, Decimal>>;
  updatedAt: number | null;
  fetchedAt: number;
}

export type ConverterErrorKind =
  | 'offline'
  | 'timeout'
  | 'rate_limited'
  | 'auth'
  | 'server'
  | 'bad_response'
  | 'missing_rate'
  | 'aborted';

export class ConverterError extends Error {
  readonly kind: ConverterErrorKind;
  readonly retryAfterSec?: number;
  readonly status?: number;
  /** Для missing_rate — тикер/название валюты, для которой нет курса. */
  readonly detail?: string;

  constructor(
    kind: ConverterErrorKind,
    message: string,
    extra: { retryAfterSec?: number; status?: number; detail?: string } = {},
  ) {
    super(message);
    this.name = 'ConverterError';
    this.kind = kind;
    this.retryAfterSec = extra.retryAfterSec;
    this.status = extra.status;
    this.detail = extra.detail;
    Object.setPrototypeOf(this, ConverterError.prototype);
  }
}

export function isConverterError(value: unknown): value is ConverterError {
  return (
    value instanceof ConverterError ||
    (typeof value === 'object' &&
      value !== null &&
      (value as { name?: unknown }).name === 'ConverterError' &&
      typeof (value as { kind?: unknown }).kind === 'string')
  );
}
