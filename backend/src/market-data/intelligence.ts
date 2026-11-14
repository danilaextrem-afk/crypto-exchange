import type { MarketAnomaly, MarketCandle, MarketIntelligence, PairIntelligence } from '../contracts/api-types.ts';

/**
 * Phase 11: market figures of a VeltriX pair computed from the Bybit data the server already holds
 * (1 h candles and the 24 h ticker, raw exchange prices without the VeltriX spread). Pure functions;
 * every figure is null when the data for it is missing — nothing is estimated.
 *
 *  - volatility: standard deviation of hourly log returns, scaled to one day (× √24), in %;
 *    «24 h» uses the last 24 closed hours, «7 d» the last 168 (or what is there, at least 24);
 *  - range position: where the last price sits in the 24 h low–high range, 0–100 %;
 *  - 1 h move: the last price against the close of one hour ago;
 *  - move z-score: the last closed hour's return in standard deviations of the hours before it;
 *  - volume ratio: the last closed hour's volume ÷ the median of the 24 hours before it.
 * Anomalies: |z| ≥ 3 → unusual price move; volume ratio ≥ 3 → volume spike (thresholds documented).
 */
export const Z_ANOMALY = 3;
export const VOLUME_ANOMALY = 3;

function stdev(values: readonly number[]): number | null {
  if (values.length < 2) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

const round = (value: number | null, digits = 2): string | null => (value === null || !Number.isFinite(value) ? null : value.toFixed(digits));

/** Hourly log returns of CLOSED candles (the last candle is still open and is left out). */
export function hourlyReturns(candles: readonly MarketCandle[]): number[] {
  const closed = candles.slice(0, -1).map((c) => Number(c.close));
  const out: number[] = [];
  for (let i = 1; i < closed.length; i++) {
    const a = closed[i - 1] as number;
    const b = closed[i] as number;
    if (a > 0 && b > 0) out.push(Math.log(b / a));
  }
  return out;
}

export function dailyVolatilityPercent(returns: readonly number[], hours: number): number | null {
  if (returns.length < Math.min(hours, 24)) return null;
  const sd = stdev(returns.slice(-hours));
  return sd === null ? null : sd * Math.sqrt(24) * 100;
}

export function pairIntelligence(input: {
  symbol: string;
  candles: readonly MarketCandle[] | null;
  candlesFetchedAt: number | null;
  ticker: { lastPrice: string; changePercent24h: string; high24h: string; low24h: string; volume24h: string; turnover24h: string; fetchedAt: number } | null;
  stale: boolean;
}): PairIntelligence {
  const candles = input.candles ?? [];
  const returns = hourlyReturns(candles);
  const closed = candles.slice(0, -1);
  const last = input.ticker === null ? (candles.at(-1) === undefined ? null : Number(candles.at(-1)?.close)) : Number(input.ticker.lastPrice);
  const hourAgo = closed.at(-1) === undefined ? null : Number(closed.at(-1)?.close);
  const move1h = last !== null && hourAgo !== null && hourAgo > 0 ? ((last - hourAgo) / hourAgo) * 100 : null;

  const lastReturn = returns.at(-1);
  const before = returns.slice(-169, -1);
  const sdBefore = before.length >= 24 ? stdev(before) : null;
  const z = lastReturn !== undefined && sdBefore !== null && sdBefore > 0 ? lastReturn / sdBefore : null;

  const volumes = closed.map((c) => Number(c.volume));
  const lastVolume = volumes.at(-1);
  const baseVolume = volumes.length >= 25 ? median(volumes.slice(-25, -1)) : null;
  const volumeRatio = lastVolume !== undefined && baseVolume !== null && baseVolume > 0 ? lastVolume / baseVolume : null;

  const high = input.ticker === null ? null : Number(input.ticker.high24h);
  const low = input.ticker === null ? null : Number(input.ticker.low24h);
  const range = last !== null && high !== null && low !== null && high > low ? ((last - low) / (high - low)) * 100 : null;

  const anomalies: MarketAnomaly[] = [];
  if (z !== null && Math.abs(z) >= Z_ANOMALY) {
    anomalies.push({ kind: 'price_move', direction: z > 0 ? 'up' : 'down', value: z.toFixed(1), text: `Последний час: движение ${z > 0 ? 'вверх' : 'вниз'} в ${Math.abs(z).toFixed(1)} раза больше обычного часового колебания.` });
  }
  if (volumeRatio !== null && volumeRatio >= VOLUME_ANOMALY) {
    anomalies.push({ kind: 'volume_spike', direction: null, value: volumeRatio.toFixed(1), text: `Объём последнего часа в ${volumeRatio.toFixed(1)} раза выше медианы за сутки.` });
  }

  return {
    symbol: input.symbol,
    lastPrice: input.ticker?.lastPrice ?? (last === null ? null : String(last)),
    changePercent24h: input.ticker?.changePercent24h ?? null,
    high24h: input.ticker?.high24h ?? null,
    low24h: input.ticker?.low24h ?? null,
    volume24h: input.ticker?.volume24h ?? null,
    turnover24h: input.ticker?.turnover24h ?? null,
    volatility24hPercent: round(dailyVolatilityPercent(returns, 24)),
    volatility7dPercent: round(dailyVolatilityPercent(returns, 168)),
    rangePosition24hPercent: round(range, 1),
    move1hPercent: round(move1h),
    moveZScore: round(z, 1),
    volumeRatio: round(volumeRatio, 1),
    anomalies,
    candles: closed.length,
    tickerFetchedAt: input.ticker?.fetchedAt ?? null,
    candlesFetchedAt: input.candlesFetchedAt,
    stale: input.stale,
  };
}

/** What the loader needs (CandleService and MarketStatsService fit). */
export interface IntelligenceSources {
  readonly source: 'bybit' | 'simulated';
  candles(symbol: string): Promise<{ candles: MarketCandle[]; fetchedAt: number; stale: boolean }>;
  ticker(symbol: string): Promise<{ lastPrice: string; changePercent24h: string; high24h: string; low24h: string; volume24h: string; turnover24h: string; fetchedAt: number; stale: boolean }>;
}

/** All pairs; a pair whose data can not be loaded is returned with nulls, never dropped or guessed. */
export async function loadIntelligence(symbols: readonly string[], src: IntelligenceSources, now: number): Promise<MarketIntelligence> {
  const pairs = await Promise.all(
    symbols.map(async (symbol) => {
      const [c, t] = await Promise.allSettled([src.candles(symbol), src.ticker(symbol)]);
      const candles = c.status === 'fulfilled' ? c.value : null;
      const ticker = t.status === 'fulfilled' ? t.value : null;
      return pairIntelligence({ symbol, candles: candles?.candles ?? null, candlesFetchedAt: candles?.fetchedAt ?? null, ticker, stale: (candles?.stale ?? false) || (ticker?.stale ?? false) });
    }),
  );
  return { source: src.source, priceBasis: 'exchange', pairs, generatedAt: now };
}
