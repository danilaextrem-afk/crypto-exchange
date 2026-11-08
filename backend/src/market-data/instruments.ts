import { Decimal } from '../common/decimal.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import type { PairConfig, PairRules } from '../config/config.ts';

/**
 * Trading rules of a spot pair from Bybit's PUBLIC endpoint
 *   GET /v5/market/instruments-info?category=spot&symbol=BTCUSDT
 * (no API key, read-only). Used for tick size, quantity step and minimum quantity.
 */
export interface InstrumentRules extends PairRules {
  readonly symbol: string;
}

function dec(value: unknown): Decimal | null {
  return typeof value === 'string' ? Decimal.tryParse(value) : null;
}

/** Returns the rules, or a human-readable reason why the response can not be used. */
export function parseInstrumentsInfo(text: string, pair: PairConfig): InstrumentRules | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'response is not JSON';
  }
  const root = body as { retCode?: unknown; retMsg?: unknown; result?: { list?: unknown } };
  if (root.retCode !== 0) return `retCode ${String(root.retCode)}`;
  const list = root.result?.list;
  if (!Array.isArray(list)) return 'result.list missing';
  const item = (list as Array<Record<string, unknown>>).find((entry) => entry.symbol === pair.symbol);
  if (item === undefined) return 'symbol not listed';
  if (item.baseCoin !== pair.baseAsset || item.quoteCoin !== pair.quoteAsset) return 'base/quote coin mismatch';
  if (item.status !== 'Trading') return `status ${String(item.status)}`;
  const lot = (item.lotSizeFilter ?? {}) as Record<string, unknown>;
  const price = (item.priceFilter ?? {}) as Record<string, unknown>;
  const tickSize = dec(price.tickSize);
  const qtyStep = dec(lot.basePrecision);
  const minQty = dec(lot.minOrderQty);
  if (tickSize === null || !tickSize.isPositive()) return 'tickSize invalid';
  if (qtyStep === null || !qtyStep.isPositive()) return 'basePrecision invalid';
  if (minQty === null || !minQty.isPositive()) return 'minOrderQty invalid';
  // The demo engine requires min quantity to be a multiple of the step; round it up if needed.
  const alignedMin = minQty.isMultipleOf(qtyStep) ? minQty : minQty.roundToStep(qtyStep, 'ceil');
  return { symbol: pair.symbol, tickSize, qtyStep, minQty: alignedMin };
}

export async function fetchInstrumentRules(http: OutboundHttp, restUrl: string, pair: PairConfig): Promise<InstrumentRules | string> {
  const url = `${restUrl}/v5/market/instruments-info?category=spot&symbol=${encodeURIComponent(pair.symbol)}`;
  try {
    const response = await http.request('GET', url, { headers: { accept: 'application/json' } });
    if (response.status !== 200) return `HTTP ${response.status}`;
    return parseInstrumentsInfo(response.text, pair);
  } catch (error) {
    return error instanceof Error ? error.message : 'request failed';
  }
}
