/** VeltriX — Этап 11: типы ценовых оповещений. Не зависят от остального проекта. */

export type AlertCondition = 'above' | 'below';

/** waiting — ждёт условия; triggered — уже сработало и не повторяется, пока цена не отойдёт от порога. */
export type AlertStatus = 'waiting' | 'triggered';

export interface PriceAlert {
  id: string;
  /** CoinGecko ID (например "bitcoin"). Единственный ключ для получения цены. */
  coinId: string;
  name: string;
  /** Тикер только для отображения. */
  symbol: string;
  image: string | null;
  /** Валюта CoinGecko (vs_currency), в которой задан порог. */
  currency: string;
  condition: AlertCondition;
  targetPrice: number;
  /** Phase 11: a «change by N %» alert — the percent and the price it was counted from. */
  changePercent?: number | null;
  basePrice?: number | null;
  enabled: boolean;
  status: AlertStatus;
  /** Данные последнего срабатывания (остаются как история). */
  triggeredAt: number | null;
  triggeredPrice: number | null;
  /** Когда показано локальное уведомление; null, если не показывалось (нет разрешения или ошибка). */
  notifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PriceAlertInput {
  coinId: string;
  name: string;
  symbol: string;
  image: string | null;
  currency: string;
  condition: AlertCondition;
  targetPrice: number;
  /** Phase 11: set → the server takes the current price and sets the target N % from it. */
  changePercent?: number;
}

export interface PriceAlertUpdate {
  condition: AlertCondition;
  targetPrice: number;
}

export interface CoinOption {
  id: string;
  name: string;
  symbol: string;
  image: string | null;
  marketCapRank: number | null;
}

/** coinId -> цена. Если цены нет, ключа нет. */
export type PriceMap = Record<string, number>;

export interface PriceAlertViewItem {
  alert: PriceAlert;
  /** null, если цена неизвестна. */
  currentPrice: number | null;
}

export interface EvaluationResult {
  alerts: PriceAlert[];
  /** Оповещения, сработавшие именно в этой проверке. */
  fired: PriceAlert[];
  changed: boolean;
}

export type CheckStatus = 'idle' | 'loading' | 'success' | 'error';

export type NotificationPermissionState = 'granted' | 'denied' | 'undetermined' | 'unknown';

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
