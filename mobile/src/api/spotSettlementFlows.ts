import { compare, DECIMAL_ZERO, mul, parseDecimal, toPlainString } from '../features/converter/utils/decimal.ts';
import type { Decimal } from '../features/converter/utils/decimal.ts';
import type { IndependentSpotExecutionPage } from './independentSpotAccount.ts';
import type { IndependentSpotMarket } from './independentSpot.ts';

type MarketAssets = Pick<IndependentSpotMarket, 'symbol' | 'base' | 'quote'>;
type Totals = { incoming: Decimal; outgoing: Decimal; fees: Decimal };

function add(a: Decimal, b: Decimal): Decimal {
  const scale = Math.max(a.scale, b.scale);
  return { units: a.units * 10n ** BigInt(scale - a.scale) + b.units * 10n ** BigInt(scale - b.scale), scale };
}
function plain(value: Decimal): string { return toPlainString(parseDecimal(toPlainString(value))!); }
function net(incoming: Decimal, outgoing: Decimal): string {
  const scale = Math.max(incoming.scale, outgoing.scale);
  const delta = incoming.units * 10n ** BigInt(scale - incoming.scale) - outgoing.units * 10n ** BigInt(scale - outgoing.scale);
  return (delta > 0n ? '+' : delta < 0n ? '-' : '') + plain({ units: delta < 0n ? -delta : delta, scale });
}

/**
 * Actual execution settlement movement, restricted to one validated page.
 * Order reservations, funding, opening inventory and cost basis are not executions.
 */
export function spotSettlementFlows(page: IndependentSpotExecutionPage, markets: readonly MarketAssets[]) {
  const bySymbol = new Map(markets.map(market => [market.symbol, market]));
  const byAsset = new Map<string, Totals>();
  const unsupportedSymbols = new Set<string>();
  let excluded = 0;
  let included = 0;
  function totals(asset: string): Totals {
    const existing = byAsset.get(asset);
    if (existing) return existing;
    const value = { incoming: DECIMAL_ZERO, outgoing: DECIMAL_ZERO, fees: DECIMAL_ZERO };
    byAsset.set(asset, value);
    return value;
  }
  for (const row of page.items) {
    const market = bySymbol.get(row.symbol);
    if (!market || market.base === market.quote || market.symbol !== market.base + market.quote) {
      unsupportedSymbols.add(row.symbol);
      excluded++;
      continue;
    }
    const quantity = parseDecimal(row.quantity)!;
    const notional = mul(parseDecimal(row.price)!, quantity);
    const fee = parseDecimal(row.fee)!;
    const buy = row.side === 'BUY';
    const receivedAsset = buy ? market.base : market.quote;
    const paidAsset = buy ? market.quote : market.base;
    const received = buy ? quantity : notional;
    const paid = buy ? notional : quantity;
    // Sandbox fees are collected from the received amount, not from the reserved leg.
    // Refuse incompatible records rather than guessing the accounting semantics.
    if ((fee.units !== 0n && row.feeAsset !== receivedAsset) || compare(fee, received) > 0) {
      excluded++;
      continue;
    }
    const credit = totals(receivedAsset);
    credit.incoming = add(credit.incoming, received);
    credit.fees = add(credit.fees, fee);
    const debit = totals(paidAsset);
    debit.outgoing = add(debit.outgoing, paid);
    included++;
  }
  return {
    included, excluded, hasEarlier: page.nextCursor !== null, unsupportedSymbols: [...unsupportedSymbols].sort(),
    assets: [...byAsset.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([asset, value]) => ({
      asset, incoming: plain(value.incoming), outgoing: plain(value.outgoing), fees: plain(value.fees),
      net: net(value.incoming, add(value.outgoing, value.fees)),
    })),
  };
}
