/**
 * VeltriX — Этап 9: типы портфеля.
 * Файл не зависит от остального проекта.
 */

/** Запись об активе в портфеле пользователя (хранится на устройстве). */
export interface PortfolioHolding {
  /** Внутренний идентификатор записи. */
  id: string;
  /** CoinGecko ID (например "bitcoin"). Единственный ключ для получения цены. */
  coinId: string;
  name: string;
  /** Тикер только для отображения, не для идентификации. */
  symbol: string;
  image: string | null;
  quantity: number;
  /** Средняя цена покупки за одну монету в валюте портфеля. */
  avgBuyPrice: number;
  createdAt: number;
  updatedAt: number;
}

/** Монета, доступная для выбора в форме. */
export interface CoinOption {
  id: string;
  name: string;
  symbol: string;
  image: string | null;
  marketCapRank: number | null;
}

/** Данные, которые вводит пользователь при добавлении актива. */
export interface HoldingInput {
  coinId: string;
  name: string;
  symbol: string;
  image: string | null;
  quantity: number;
  avgBuyPrice: number;
}

/** Данные, которые можно изменить при редактировании. */
export interface HoldingUpdate {
  quantity: number;
  avgBuyPrice: number;
}

/** coinId -> текущая цена. Если цены нет, ключа в объекте нет. */
export type PriceMap = Record<string, number>;

export interface HoldingMetrics {
  holding: PortfolioHolding;
  /** null, если цена недоступна. */
  currentPrice: number | null;
  currentValue: number | null;
  invested: number;
  pnl: number | null;
  /** null, если цена недоступна или сумма вложений равна нулю. */
  pnlPercent: number | null;
}

export interface PortfolioSummary {
  /** Текущая стоимость активов, у которых известна цена. null, если цен нет вообще. */
  totalCurrentValue: number | null;
  /** Сумма вложений по всем активам. */
  totalInvested: number;
  /** Прибыль/убыток считается только по активам с известной ценой. */
  pnl: number | null;
  pnlPercent: number | null;
  pricedCount: number;
  missingCount: number;
  /** true, если часть активов без цены и итог неполный. */
  isPartial: boolean;
}

export type PriceStatus = 'idle' | 'loading' | 'success' | 'error';

export type CoinGeckoErrorKind = 'network' | 'timeout' | 'rate_limit' | 'http' | 'parse';

export class CoinGeckoError extends Error {
  readonly kind: CoinGeckoErrorKind;
  readonly status?: number;

  constructor(kind: CoinGeckoErrorKind, message: string, status?: number) {
    super(message);
    this.name = 'CoinGeckoError';
    this.kind = kind;
    this.status = status;
  }
}
