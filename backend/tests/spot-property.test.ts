/**
 * Spot demo trading, ledger integrity under a RANDOM but reproducible sequence (fixed seeds).
 *
 * Steps: market buy/sell, limit buy/sell (some far from the market, some crossing), stop-limit, cancel,
 * price move + matching of open orders, a REPLAY of an earlier request (must change nothing), time passing
 * (expiry) and hostile input. After EVERY step, for both accounts: the ledger sums to the free balance, locked =
 * open reservations, nothing is negative, and the double-entry books reconcile (assertInvariants).
 * A refused request must leave the balances exactly as they were.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AppError } from '../src/common/errors.ts';
import { D } from './helpers.ts';
import { assertInvariants, limitOrder, market, moveTo, setup } from './ledger-harness.ts';
import type { PlaceOrderInput } from '../src/demo-trading/demo-ledger.ts';

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const snapshot = (r: ReturnType<typeof setup>, user: string) => JSON.stringify(r.ledger.getAccount(user).balances);

describe('spot ledger under random sequences', () => {
  for (const seed of [1, 2, 3, 7, 42, 2026]) {
    it(`seed ${seed}: 250 random steps`, () => {
      const rnd = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
      const r = setup({ initialQuoteBalance: D('50000') });
      const users = ['acc-1', 'acc-2'];
      const sent: Array<{ user: string; input: PlaceOrderInput }> = [];
      let mid = 60000;
      let n = 0;
      const qty = () => pick(['0.00005', '0.001', '0.01', '0.05', '0.3', '1', '0.0000001', '0']);
      const price = (side: 'BUY' | 'SELL') => String(Math.round(mid * (side === 'BUY' ? 0.97 + rnd() * 0.06 : 0.97 + rnd() * 0.06)));
      for (let step = 0; step < 250; step++) {
        const user = pick(users);
        const side = pick(['BUY', 'SELL'] as const);
        const before = users.map((u) => snapshot(r, u));
        const action = Math.floor(rnd() * 11);
        let refused = false;
        try {
          if (action <= 1) {
            const input = market(`cid-${seed}-${++n}`, side, qty());
            sent.push({ user, input });
            r.ledger.placeOrder(user, input);
          } else if (action <= 3) {
            const input = limitOrder(`cid-${seed}-${++n}`, side, qty(), price(side));
            sent.push({ user, input });
            r.ledger.placeOrder(user, input);
          } else if (action === 8) {
            const type = pick(['STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT'] as const);
            const stop = String(Math.round(mid * (0.93 + rnd() * 0.14)));
            const input: PlaceOrderInput = { clientOrderId: `cid-${seed}-${++n}`, symbol: null, side, quantity: D(qty()), maxSlippagePercent: type === 'STOP_LIMIT' ? null : D('1'), type, stopPrice: D(stop), ...(type === 'STOP_LIMIT' ? { limitPrice: D(String(Number(stop) + (side === 'BUY' ? 50 : -50))) } : {}) };
            sent.push({ user, input });
            r.ledger.placeOrder(user, input);
          } else if (action === 9) {
            const lim = Math.round(mid * (side === 'SELL' ? 1.02 : 0.98));
            const stop = Math.round(mid * (side === 'SELL' ? 0.97 : 1.03));
            r.ledger.placeOcoOrder(user, { clientOrderId: `cid-${seed}-${++n}`, symbol: null, side, quantity: D(qty()), maxSlippagePercent: null, limitPrice: D(String(lim)), stopPrice: D(String(stop)), stopLimitPrice: rnd() < 0.5 ? D(String(stop + (side === 'SELL' ? -50 : 50))) : null });
          } else if (action === 4 || action === 10) {
            const open = r.ledger.openOrders(user, null);
            if (open.length > 0) r.ledger.cancelOrder(user, pick(open).orderId);
          } else if (action === 5) {
            mid = Math.max(30000, Math.min(90000, mid + (rnd() - 0.5) * 3000));
            moveTo(r.source, String(Math.round(mid)), String(Math.round(mid) + 1));
            r.ledger.matchOpenOrders();
          } else if (action === 6 && sent.length > 0) {
            const old = pick(sent); // replay of an earlier request: same key, same body
            r.ledger.placeOrder(old.user, old.input);
          } else {
            r.clock.advance(pick([1_000, 60_000, 3_600_000]));
            r.ledger.expireOrders();
          }
        } catch (error) {
          assert.ok(error instanceof AppError, `step ${step}: non-AppError ${String(error)}`);
          refused = true;
        }
        if (refused) assert.deepEqual(users.map((u) => snapshot(r, u)), before, `seed ${seed} step ${step}: a refused request changed balances`);
        for (const u of users) assertInvariants(r.ledger, r.db, u);
      }
    });
  }
});
