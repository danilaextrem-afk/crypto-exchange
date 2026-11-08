import type { AppConfig, PairConfig, PairRules } from '../config/config.ts';
import type { MarketStatusView, OrderBookView, PublicConfig, PublicLevel, TradingPairView, VeltrixQuote } from '../contracts/api-types.ts';
import type { MarketState } from '../market-data/market-data-service.ts';
import type { Level } from '../order-book/order-book.ts';
import type { BookView } from '../spread-engine/quote-service.ts';
import type { InternalQuote } from '../spread-engine/spread-engine.ts';

/** Internal (Decimal-based) objects -> public JSON contracts. Shared by HTTP and WebSocket APIs. */

export function levelToPublic(level: Level): PublicLevel {
  return { price: level.price.toString(), size: level.size.toString() };
}

export function toQuoteView(quote: InternalQuote, symbol: string): VeltrixQuote {
  const bid = quote.bidPercent.toString();
  const ask = quote.askPercent.toString();
  return {
    symbol,
    bid: quote.bid.toString(),
    ask: quote.ask.toString(),
    source: {
      name: 'bybit',
      market: 'spot',
      bid: quote.rawBid.toString(),
      ask: quote.rawAsk.toString(),
      bidSize: quote.rawBidSize.toString(),
      askSize: quote.rawAskSize.toString(),
      exchangeTimestamp: quote.exchangeTs,
      receivedAt: quote.receivedAt,
      updateId: quote.updateId,
    },
    spread: {
      bidPercent: bid,
      askPercent: ask,
      bidMarkup: quote.bidMarkup.toString(),
      askMarkup: quote.askMarkup.toString(),
      rawSpread: quote.rawSpread.toString(),
      rawSpreadPercent: quote.rawSpreadPercent.toString(),
      totalSpread: quote.totalSpread.toString(),
      totalSpreadPercent: quote.totalSpreadPercent.toString(),
      tickSize: quote.tickSize.toString(),
      rounding: 'bid rounded down, ask rounded up, to tick size',
    },
    ageMs: quote.ageMs,
    timestamp: quote.timestamp,
    disclosure:
      `VeltriX prices are Bybit spot prices with a spread: sell price = Bybit bid - ${bid}%, ` +
      `buy price = Bybit ask + ${ask}%, rounded to ${quote.tickSize.toString()} in VeltriX's favour. DEMO trading only, no real money.`,
  };
}

export function toBookView(view: BookView, symbol: string, depth: number, now: number): OrderBookView {
  return {
    symbol,
    depth,
    updateId: view.updateId,
    timestamp: now,
    quote: { bids: view.quotedBids.map(levelToPublic), asks: view.quotedAsks.map(levelToPublic) },
    source: { bids: view.rawBids.map(levelToPublic), asks: view.rawAsks.map(levelToPublic) },
  };
}

export function toStatusView(state: MarketState, staleAfterMs: number, now: number): MarketStatusView {
  return {
    symbol: state.symbol,
    status: state.status,
    ageMs: state.ageMs,
    staleAfterMs,
    reconnects: state.reconnects,
    resyncs: state.resyncs,
    serverTime: now,
  };
}

export interface PairInfo {
  readonly config: PairConfig;
  readonly rules: PairRules;
  readonly rulesSource: 'exchange' | 'config';
}

export function toPairView(pair: PairInfo): TradingPairView {
  return {
    symbol: pair.config.symbol,
    baseAsset: pair.config.baseAsset,
    quoteAsset: pair.config.quoteAsset,
    coinId: pair.config.coinId,
    tickSize: pair.rules.tickSize.toString(),
    quantityStep: pair.rules.qtyStep.toString(),
    minQuantity: pair.rules.minQty.toString(),
    rulesSource: pair.rulesSource,
  };
}

export function toPublicConfig(config: AppConfig, pairs: readonly PairInfo[], features: PublicConfig['features'], now: number): PublicConfig {
  const { spread, demo, markets } = config;
  return {
    apiVersion: 1,
    dataMode: markets.dataMode,
    quoteAsset: markets.quoteAsset,
    defaultSymbol: pairs[0]?.config.symbol ?? '',
    pairs: pairs.map(toPairView),
    spread: { bidPercent: spread.bidPercent.toString(), askPercent: spread.askPercent.toString() },
    demo: {
      mode: 'DEMO',
      feePercent: demo.feePercent.toString(),
      feeAsset: markets.quoteAsset,
      minNotional: demo.minNotional.toString(),
      maxNotional: demo.maxNotional.toString(),
      defaultMaxSlippagePercent: demo.defaultMaxSlippagePercent.toString(),
      maxSlippagePercentLimit: demo.maxSlippagePercentLimit.toString(),
      initialQuoteBalance: demo.initialQuoteBalance.toString(),
    },
    features,
    marketDataPath: '/v1/cg',
    serverTime: now,
  };
}
