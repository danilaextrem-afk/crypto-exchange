/**
 * Questions to the AI Assistant from market screens (Phase 4). The facts the question relies on are
 * written INTO the question, with the source and time, so the user sees exactly what the AI was
 * given and the AI has no reason to invent numbers. The question is only put into the input field:
 * the user reads it and decides to send it (no request, no spend without a tap).
 * No React Native imports: tested in Node.
 */
import type { Coin } from '../types/market';
import { formatCompactUsd, formatPercent, formatPrice, formatTime } from '../utils/format';

const facts = (coin: Coin): string =>
  [
    `цена ${formatPrice(coin.priceUsd)}`,
    `за 24 ч ${formatPercent(coin.change24hPercent)}`,
    coin.change7dPercent !== undefined && coin.change7dPercent !== null ? `за 7 дней ${formatPercent(coin.change7dPercent)}` : null,
    `капитализация ${formatCompactUsd(coin.marketCapUsd)}`,
    `объём за 24 ч ${formatCompactUsd(coin.volume24hUsd)}`,
  ]
    .filter((x): x is string => x !== null)
    .join(', ');

const stamp = (at: Date) => `данные CoinGecko на ${formatTime(at)}`;

export function coinQuestion(coin: Coin, at: Date = new Date()): string {
  return `Объясни простыми словами, что это за актив и что означают его показатели: ${coin.name} (${coin.symbol}) — ${facts(coin)} (${stamp(at)}). Без прогнозов и советов.`;
}

export function compareQuestion(coins: readonly Coin[], at: Date = new Date()): string {
  const list = coins.map((c) => `${c.name} (${c.symbol}): ${facts(c)}`).join('; ');
  return `Сравни эти активы по показателям и объясни, чем они отличаются: ${list} (${stamp(at)}). Без прогнозов и советов, что покупать.`;
}
