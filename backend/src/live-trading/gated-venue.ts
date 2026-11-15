/**
 * Defence in depth: the venue used by LIVE code is wrapped so that EVERY call re-checks the global
 * activation gates first. Even a code path that forgot to check the gates can not reach the venue while
 * LIVE is closed: the call throws LiveClosedError and nothing is sent.
 */
import type { ExecutionVenue } from './execution-venue.ts';
import type { GateReason } from './gates.ts';

export class LiveClosedError extends Error {
  readonly reasons: readonly GateReason[];
  constructor(reasons: readonly GateReason[]) {
    super('LIVE trading is closed');
    this.name = 'LiveClosedError';
    this.reasons = reasons;
  }
}

export function gatedVenue(venue: ExecutionVenue, check: () => { open: boolean; reasons: readonly GateReason[] }): ExecutionVenue {
  const guard = (): void => {
    const result = check();
    if (!result.open) throw new LiveClosedError(result.reasons);
  };
  const wrap =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      guard();
      return fn(...args);
    };
  return {
    id: venue.id,
    getBalances: wrap((c) => venue.getBalances(c)),
    getOpenOrders: wrap((c, cat) => venue.getOpenOrders(c, cat)),
    getOrderHistory: wrap((c, cat, q) => venue.getOrderHistory(c, cat, q)),
    getExecutions: wrap((c, q) => venue.getExecutions(c, q)),
    getPositions: wrap((c, cat) => venue.getPositions(c, cat)),
    placeOrder: wrap((c, r) => venue.placeOrder(c, r)),
    amendOrder: wrap((c, r) => venue.amendOrder(c, r)),
    cancelOrder: wrap((c, r) => venue.cancelOrder(c, r)),
    getOrderStatus: wrap((c, r) => venue.getOrderStatus(c, r)),
    getInstrument: wrap((cat, s) => venue.getInstrument(cat, s)),
    getKeyInfo: wrap((c) => venue.getKeyInfo(c)),
    openPrivateStream: (c, onEvent) => {
      guard();
      return venue.openPrivateStream(c, onEvent);
    },
    health: () => venue.health(),
  };
}
