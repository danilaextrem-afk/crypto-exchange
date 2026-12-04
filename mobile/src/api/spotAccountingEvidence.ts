import { parseIndependentSpotExecutions } from './independentSpotAccount.ts';
import { spotFifoCostBasis } from './spotFifoCostBasis.ts';
import type { SpotFifoInput } from './spotFifoCostBasis.ts';

const reasons = ['HISTORY_LIMIT', 'UNKNOWN_MARKET', 'UNSUPPORTED_JOURNAL', 'JOURNAL_MISMATCH',
  'BALANCE_MISMATCH', 'INVALID_DATA', 'HIDDEN_BALANCES'] as const;
type Reason = typeof reasons[number];
type FifoResult = ReturnType<typeof spotFifoCostBasis>;
export type SpotAccountingReport = (Extract<FifoResult, { kind: 'ready' }> & { snapshotAt: number }) |
  Extract<FifoResult, { kind: 'unavailable' }> | { kind: 'unavailable'; reason: Reason };
const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
const amount = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 100 && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value);
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const asset = (value: unknown): value is string => typeof value === 'string' && /^[A-Z0-9]{1,16}$/.test(value);
export const validAccountingSymbol = (value: string): boolean => /^[A-Z0-9]{2,24}$/.test(value);

/** Only use on the authenticated evidence endpoint, never on a generic execution page. */
export function parseSpotAccountingReport(value: unknown, symbol: string): SpotAccountingReport | null {
  if (!validAccountingSymbol(symbol)) return null;
  const body = record(value);
  if (!body) return null;
  if (body.kind === 'unavailable') {
    const reason = reasons.find(r => r === body.reason);
    return reason && Object.keys(body).length === 2 ? { kind: 'unavailable', reason } : null;
  }
  const e = record(body.evidence);
  if (body.kind !== 'ready' || !e || e.verifiedCompleteHistory !== true ||
      !timestamp(e.serverTime) || !amount(e.closingQuantity) ||
      !Array.isArray(e.openingLots) || e.openingLots.length > 200) return null;
  const m = record(e.market);
  if (!m || m.symbol !== symbol || !asset(m.base) || !asset(m.quote) || m.base === m.quote || m.base + m.quote !== symbol) return null;
  const openingLots: SpotFifoInput['openingLots'][number][] = [];
  for (const raw of e.openingLots) {
    const lot = record(raw);
    if (!lot || !amount(lot.quantity) || !/[1-9]/.test(lot.quantity) ||
        (lot.quoteCost !== null && !amount(lot.quoteCost))) return null;
    openingLots.push({ quantity: lot.quantity, quoteCost: lot.quoteCost });
  }
  const executions = parseIndependentSpotExecutions(e.executions, null, 200, { symbol });
  if (!executions || executions.nextCursor !== null) return null;
  let mark: SpotFifoInput['mark'] = null;
  if (e.mark !== null) {
    const row = record(e.mark);
    if (!row || row.symbol !== symbol || !amount(row.price) || !/[1-9]/.test(row.price) ||
        !timestamp(row.executedAt) || row.executedAt > e.serverTime) return null;
    mark = { symbol, price: row.price, executedAt: row.executedAt };
  }
  const report = spotFifoCostBasis({ market: { symbol, base: m.base, quote: m.quote },
    verifiedCompleteHistory: true, openingLots, executions, closingQuantity: e.closingQuantity, serverTime: e.serverTime, mark });
  return report.kind === 'ready' ? { ...report, snapshotAt: e.serverTime } : report;
}
