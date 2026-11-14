import type { JournalEntry, TradingPerformance } from '../api/contracts';

/**
 * Phase 11: pure helpers of the analytics and journal screens (tested in Node).
 */

/** The question for AI Assistant: the figures go INTO the question, so the user sees what the AI gets. */
export function performanceQuestion(p: TradingPerformance): string {
  const t = p.totals;
  const pairs = p.pairs
    .slice(0, 3)
    .map((x) => `${x.symbol}: продаж ${x.sells}, прибыльных ${x.wins}, убыточных ${x.losses}, результат ${x.realizedPnl} USDT`)
    .join('; ');
  return `Проанализируй мою статистику DEMO-торговли (данные сервера VeltriX): заявок с исполнением ${t.orders}, прибыльных продаж ${t.wins}, убыточных ${t.losses}${t.winRatePercent !== null ? ` (${t.winRatePercent}%)` : ''}, реализованный результат ${t.realizedPnl} USDT, комиссии ${t.fees} USDT${t.profitFactor !== null ? `, profit factor ${t.profitFactor}` : ''}${pairs !== '' ? `; по парам — ${pairs}` : ''}. Какие закономерности и риски ты видишь? Без советов, что покупать.`;
}

/** Tags typed as «пробой, свинг  новости» → ['пробой', 'свинг', 'новости']. */
export function parseTags(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,;\n#]+/)) {
    const tag = raw.trim().toLowerCase().replace(/\s+/g, ' ');
    if (tag !== '' && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** All tags of the loaded entries, most used first. */
export function tagCloud(entries: readonly JournalEntry[]): string[] {
  const count = new Map<string, number>();
  for (const e of entries) for (const t of e.tags) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

/** File name of the CSV export for a date. */
export function exportFileName(at: Date): string {
  return `veltrix-demo-journal-${at.toISOString().slice(0, 10)}.csv`;
}
