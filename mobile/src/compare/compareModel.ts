/**
 * Comparison of 2–3 coins side by side (Phase 4, Market Intelligence). Only facts from the data
 * source, one row per metric; a missing value stays «—» («Нет данных»), never 0. No row ranks the
 * coins as better or worse: the screen shows numbers, the user draws conclusions.
 * No React Native imports: tested in Node.
 */
import type { Coin } from '../types/market';
import { formatCompactUsd, formatPercent, formatPrice } from '../utils/format';

export const MAX_COMPARE = 3;
const COIN_ID = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** `?ids=bitcoin,ethereum` from a link → at most 3 valid, unique CoinGecko ids, in order. */
export function parseCompareIds(raw: string | string[] | undefined): string[] {
  const text = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  const ids: string[] = [];
  for (const part of text.split(',')) {
    const id = part.trim().toLowerCase();
    if (!COIN_ID.test(id) || ids.includes(id)) continue;
    ids.push(id);
    if (ids.length === MAX_COMPARE) break;
  }
  return ids;
}

/** Adds or removes a coin; adding beyond the limit is refused (returns the same list). */
export function toggleCompare(ids: readonly string[], id: string): string[] {
  if (ids.includes(id)) return ids.filter((x) => x !== id);
  if (ids.length >= MAX_COMPARE || !COIN_ID.test(id)) return [...ids];
  return [...ids, id];
}

export interface CompareCell {
  readonly text: string;
  /** For change rows: sign, so the screen can colour it (and the text keeps the sign itself). */
  readonly sign: -1 | 0 | 1 | null;
}

export interface CompareRow {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  readonly cells: readonly CompareCell[];
}

const plain = (text: string): CompareCell => ({ text, sign: null });
const change = (value: number | null | undefined): CompareCell => ({
  text: formatPercent(value),
  sign: value === null || value === undefined || !Number.isFinite(value) ? null : value > 0 ? 1 : value < 0 ? -1 : 0,
});

/** Where the price is inside today's range: 0% = at the 24 h low, 100% = at the high. */
export function positionInRange(coin: Coin): number | null {
  const { priceUsd, high24hUsd, low24hUsd } = coin;
  if (priceUsd === null || high24hUsd === null || high24hUsd === undefined || low24hUsd === null || low24hUsd === undefined) return null;
  const span = high24hUsd - low24hUsd;
  if (!(span > 0)) return null;
  return Math.min(100, Math.max(0, ((priceUsd - low24hUsd) / span) * 100));
}

/** Trading volume as % of market cap: how actively the coin changed hands today. */
export function turnoverPercent(coin: Coin): number | null {
  if (coin.volume24hUsd === null || coin.marketCapUsd === null || !(coin.marketCapUsd > 0)) return null;
  return (coin.volume24hUsd / coin.marketCapUsd) * 100;
}

/** Rows in the order of the coins given (the order the user picked them). */
export function buildComparison(coins: readonly Coin[]): CompareRow[] {
  const pct = (value: number | null) => (value === null ? plain('—') : plain(formatPercent(value, false)));
  return [
    { key: 'price', label: 'Цена', cells: coins.map((c) => plain(formatPrice(c.priceUsd))) },
    { key: 'change24h', label: 'За 24 часа', cells: coins.map((c) => change(c.change24hPercent)) },
    { key: 'change7d', label: 'За 7 дней', cells: coins.map((c) => change(c.change7dPercent)) },
    { key: 'marketCap', label: 'Капитализация', cells: coins.map((c) => plain(formatCompactUsd(c.marketCapUsd))) },
    { key: 'rank', label: 'Место по капитализации', cells: coins.map((c) => plain(c.rank === null ? '—' : `#${c.rank}`)) },
    { key: 'volume', label: 'Объём за 24 часа', cells: coins.map((c) => plain(formatCompactUsd(c.volume24hUsd))) },
    { key: 'turnover', label: 'Оборот', hint: 'объём за сутки к капитализации', cells: coins.map((c) => pct(turnoverPercent(c))) },
    { key: 'range', label: 'Положение в дневном диапазоне', hint: '0% — у минимума за 24 ч, 100% — у максимума', cells: coins.map((c) => pct(positionInRange(c))) },
  ];
}

/** Coins in the requested order; ids the source did not return are reported, not invented. */
export function orderCoins(ids: readonly string[], coins: readonly Coin[]): { coins: Coin[]; missing: string[] } {
  const byId = new Map(coins.map((c) => [c.id, c] as const));
  const ordered: Coin[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const coin = byId.get(id);
    if (coin === undefined) missing.push(id);
    else ordered.push(coin);
  }
  return { coins: ordered, missing };
}
