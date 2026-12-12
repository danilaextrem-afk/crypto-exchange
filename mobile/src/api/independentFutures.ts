import { compare, parseDecimal } from '../features/converter/utils/decimal.ts';

function amount(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && /^(0|[1-9]\d*)(\.\d*[1-9])?$/.test(value);
}

export function parseSandboxInstrument(value: unknown) {
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 ||
      !('mode' in value) || value.mode !== 'SANDBOX' || !('items' in value) ||
      !Array.isArray(value.items) || value.items.length !== 1) return null;
  const item: Record<string, unknown> | null = value.items[0];
  if (!item || typeof item !== 'object') return null;
  const { symbol, tickSize, lotSize, minPrice, maxPrice, leverage, feePercent, quoteScale } = item;
  if (typeof symbol !== 'string' || !/^[A-Z0-9]{2,16}USDT-PERP$/.test(symbol) ||
      typeof leverage !== 'number' || !Number.isInteger(leverage) || leverage < 1 || leverage > 20 ||
      typeof quoteScale !== 'number' || !Number.isInteger(quoteScale) || quoteScale < 0 || quoteScale > 12 ||
      !amount(tickSize) || tickSize === '0' || !amount(lotSize) || lotSize === '0' ||
      !amount(minPrice) || minPrice === '0' || !amount(maxPrice) || !amount(feePercent) ||
      compare(parseDecimal(minPrice)!, parseDecimal(maxPrice)!) >= 0 ||
      compare(parseDecimal(feePercent)!, parseDecimal('100')!) > 0) return null;
  return { symbol, tickSize, lotSize, minPrice, maxPrice, leverage, feePercent, quoteScale };
}
