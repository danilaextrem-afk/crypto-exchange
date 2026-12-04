import { compare, mul, parseDecimal, toPlainString } from '../features/converter/utils/decimal';
import type { Decimal } from '../features/converter/utils/decimal';
import type { IndependentSpotMarket } from './independentSpot';

export interface SpotLimit {
  clientRequestId: string;
  side: 'BUY' | 'SELL';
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
