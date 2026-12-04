import { compare, mul, parseDecimal, toPlainString } from '../features/converter/utils/decimal';
import type { Decimal } from '../features/converter/utils/decimal';
import type { IndependentSpotMarket } from './independentSpot';

export const SPOT_ORDER_MODES = ['GTC', 'IOC', 'FOK', 'POST_ONLY'] as const;
export type SpotOrderMode = typeof SPOT_ORDER_MODES[number];

export const spotModeDescription: Record<SpotOrderMode, string> = {
  GTC: 'До исполнения или отмены.',
  IOC: 'Исполнить доступное сразу; остаток отменить.',
  FOK: 'Исполнить полностью сразу или отменить всю заявку.',
  POST_ONLY: 'Только размещение в стакане; иначе отмена.',
};

export interface SpotLimit {
  clientRequestId: string;
  side: 'BUY' | 'SELL';
  timeInForce: SpotOrderMode;
  symbol: string;
  limitPrice: string;
  quantity: string;
}

function decimalInput(input: string) {
  const text = input.trim().replace(',', '.');
  return text.length <= 48 && /^\d+(?:\.\d{1,24})?$/.test(text) ? parseDecimal(text) : null;
}

function onGrid(value: Decimal, step: Decimal) {
  return (value.units * 10n ** BigInt(step.scale)) % (step.units * 10n ** BigInt(value.scale)) === 0n;
}

export function limitValues(market: IndependentSpotMarket, priceText: string, quantityText: string) {
  const price = decimalInput(priceText);
  const quantity = decimalInput(quantityText);
  if (!price || !price.units || !onGrid(price, parseDecimal(market.tickSize)!)) {
    return { error: `Введите положительную цену с шагом ${market.tickSize} ${market.quote}.` } as const;
  }
  if (!quantity || !quantity.units || !onGrid(quantity, parseDecimal(market.qtyStep)!) ||
      compare(quantity, parseDecimal(market.minQty)!) < 0) {
    return { error: `Количество от ${market.minQty} ${market.base}, шаг ${market.qtyStep}.` } as const;
  }
  const cost = mul(price, quantity);
  if (compare(cost, parseDecimal(market.minNotional)!) < 0 || !decimalInput(toPlainString(cost))) {
    return { error: `Проверьте стоимость заявки. Минимум: ${market.minNotional} ${market.quote}.` } as const;
  }
  return { limitPrice: toPlainString(price), quantity: toPlainString(quantity) } as const;
}

/** Estimate at the entered limit and full quantity, before per-fill rounding.
 * Actual fees depend on committed execution price, size and maker/taker role. */
export function spotLimitPreview(market: IndependentSpotMarket, side: SpotLimit['side'], priceText: string, quantityText: string) {
  const values = limitValues(market, priceText, quantityText);
  if (values.error !== undefined) return null;
  const quantity = parseDecimal(values.quantity)!;
  const cost = mul(parseDecimal(values.limitPrice)!, quantity);
  const received = side === 'BUY' ? quantity : cost;
  const estimate = (percent: string | undefined) => {
    const rate = percent === undefined ? null : parseDecimal(percent);
    if (!rate) return undefined;
    const raw = mul(received, { units: rate.units, scale: rate.scale + 2 });
    return toPlainString(raw.scale <= 8 ? raw : { units: raw.units / 10n ** BigInt(raw.scale - 8), scale: 8 });
  };
  return { notional: toPlainString(cost), feeAsset: side === 'BUY' ? market.base : market.quote,
    makerFee: estimate(market.makerFeePercent), takerFee: estimate(market.takerFeePercent) };
}

export function spotPlacementMessage(reason: string): string {
  switch (reason) {
    case 'COMPLETE': return 'Тестовая заявка исполнена полностью.';
    case 'RESTING': return 'Неисполненный остаток размещён в стакане.';
    case 'IOC_REMAINDER': return 'Доступные сделки обработаны, неисполненный остаток отменён.';
    case 'FOK_UNFILLED': return 'Заявка отменена: полное немедленное исполнение невозможно.';
    case 'POST_ONLY_WOULD_TRADE': return 'Заявка отменена: Post Only не допускает немедленной сделки.';
    case 'SELF_TRADE_PREVENTED': return 'Остаток отменён для предотвращения сделки с собой.';
    case 'INSUFFICIENT_FUNDS': return 'Недостаточно тестовых средств.';
    case 'OPEN_ORDER_LIMIT_REACHED': return 'Достигнут лимит открытых тестовых заявок.';
    default: return 'Результат заявки: ' + reason + '.';
  }
}
