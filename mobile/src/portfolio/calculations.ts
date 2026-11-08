import type {
  HoldingMetrics,
  PortfolioHolding,
  PortfolioSummary,
} from './types';

/**
 * Разбирает число из строки ввода. Принимает точку и запятую,
 * отклоняет пустые строки, минус, буквы и экспоненту.
 */
export function parseDecimalInput(raw: string): number | null {
  const s = raw.trim().replace(/\s/g, '').replace(',', '.');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Число -> строка для поля ввода, без экспоненциальной записи. */
export function toInputString(n: number): string {
  return n.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 12 });
}

export interface FormFields {
  quantity: string;
  avgBuyPrice: string;
}

export type FormValidation =
  | { ok: true; quantity: number; avgBuyPrice: number }
  | { ok: false; errors: { quantity?: string; avgBuyPrice?: string } };

export function validateFormFields(fields: FormFields): FormValidation {
  const errors: { quantity?: string; avgBuyPrice?: string } = {};

  const quantity = parseDecimalInput(fields.quantity);
  if (fields.quantity.trim() === '') errors.quantity = 'Введите количество';
  else if (quantity === null) errors.quantity = 'Введите число, например 0.5';
  else if (quantity <= 0) errors.quantity = 'Количество должно быть больше нуля';

  const avgBuyPrice = parseDecimalInput(fields.avgBuyPrice);
  if (fields.avgBuyPrice.trim() === '') errors.avgBuyPrice = 'Введите цену покупки';
  else if (avgBuyPrice === null) errors.avgBuyPrice = 'Введите число, например 42000';

  if (quantity !== null && avgBuyPrice !== null && !errors.quantity && !errors.avgBuyPrice) {
    if (!Number.isFinite(quantity * avgBuyPrice)) {
      errors.quantity = 'Слишком большое значение';
    }
  }

  if (errors.quantity || errors.avgBuyPrice || quantity === null || avgBuyPrice === null) {
    return { ok: false, errors };
  }
  return { ok: true, quantity, avgBuyPrice };
}

/** Метрики одного актива. price = undefined/null/NaN означает «цена недоступна». */
export function calcHoldingMetrics(
  holding: PortfolioHolding,
  price: number | null | undefined,
): HoldingMetrics {
  const invested = holding.quantity * holding.avgBuyPrice;

  if (typeof price !== 'number' || !Number.isFinite(price)) {
    return { holding, currentPrice: null, currentValue: null, invested, pnl: null, pnlPercent: null };
  }

  const currentValue = holding.quantity * price;
  const pnl = currentValue - invested;
  const pnlPercent = invested > 0 ? (pnl / invested) * 100 : null;
  return { holding, currentPrice: price, currentValue, invested, pnl, pnlPercent };
}

/** Итоги портфеля как суммы по активам. */
export function calcPortfolioSummary(metrics: HoldingMetrics[]): PortfolioSummary {
  const priced = metrics.filter((m) => m.currentValue !== null);
  const totalInvested = metrics.reduce((sum, m) => sum + m.invested, 0);
  const investedPriced = priced.reduce((sum, m) => sum + m.invested, 0);
  const currentSum = priced.reduce((sum, m) => sum + (m.currentValue ?? 0), 0);

  const hasPrices = priced.length > 0;
  const pnl = hasPrices ? currentSum - investedPriced : null;
  const pnlPercent = pnl !== null && investedPriced > 0 ? (pnl / investedPriced) * 100 : null;

  return {
    totalCurrentValue: hasPrices || metrics.length === 0 ? currentSum : null,
    totalInvested,
    pnl,
    pnlPercent,
    pricedCount: priced.length,
    missingCount: metrics.length - priced.length,
    isPartial: metrics.length > priced.length,
  };
}

export function formatMoney(value: number, currency = 'usd'): string {
  const abs = Math.abs(value);
  const maxFrac = abs === 0 ? 2 : abs < 0.01 ? 8 : abs < 1 ? 6 : 2;
  const minFrac = Math.min(2, maxFrac);
  try {
    // Доллары — как на остальных экранах VeltriX: «$60 000,00»; другие валюты — по правилам ru-RU.
    if (currency.toLowerCase() === 'usd') {
      const number = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac }).format(abs);
      return `${value < 0 ? '−' : ''}$${number}`;
    }
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: currency.toUpperCase(),
      minimumFractionDigits: minFrac,
      maximumFractionDigits: maxFrac,
    }).format(value);
  } catch {
    // Не-ISO валюты CoinGecko (btc, eth и т.п.) или отсутствие Intl.
    return `${value.toFixed(maxFrac)} ${currency.toUpperCase()}`;
  }
}

export function formatSignedMoney(value: number, currency = 'usd'): string {
  const text = formatMoney(Math.abs(value), currency);
  if (value > 0) return `+${text}`;
  if (value < 0) return `−${text}`;
  return text;
}

export function formatQuantity(value: number): string {
  try {
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 8 }).format(value);
  } catch {
    return String(value);
  }
}

export function formatPercent(value: number): string {
  const text = Math.abs(value).toFixed(2).replace('.', ',');
  if (value > 0) return `+${text}%`;
  if (value < 0) return `−${text}%`;
  return `${text}%`;
}
