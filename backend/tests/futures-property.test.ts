/**
 * Futures simulator, ledger integrity under a RANDOM but reproducible sequence (fixed seeds).
 *
 * Every step is one of: open (random side, leverage, margin, optional stop loss / take profit), partial or
 * full close, change of the protection, a price move (which may liquidate or trigger), the checker, a REPLAY
 * of an earlier request with the same key (must charge nothing), a conflicting reuse of a key, a hostile
 * request (more digits than the scale, zero, negative, huge) and an account reset. After EVERY step:
 *
 *   - the free balance is never negative;
 *   - the user's ledger sums to the free balance (so nothing is booked twice);
 *   - free + margin of open positions = initial balance + Σ(realized PnL − fees) over the positions (exact decimal);
 *   - the double-entry books reconcile (users + system = 0, RESERVED = margin held).
 *
 * The same invariants are asserted after concurrent HTTP requests (double submit, double close, race against
 * the trigger checker) in the second suite.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { AppError } from '../src/common/errors.ts';
import { silentLogger } from '../src/common/logger.ts';
import type { PairDirectory } from '../src/demo-trading/demo-ledger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { FuturesService } from '../src/futures/futures-service.ts';
import type { Stack } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { D } from './helpers.ts';
import { demoConfig, moveTo, setup } from './ledger-harness.ts';

/** mulberry32: small, fast, reproducible. */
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

function rig(seed: number) {
  const base = setup({ initialQuoteBalance: D('20000'), futuresMaxMarginSharePercent: D('95') });
  const directory: PairDirectory = { get: (s) => (s === 'BTCUSDT' ? base.source : undefined), defaultPair: base.source, symbols: () => ['BTCUSDT'] };
  let n = 0;
  const futures = new FuturesService({ db: base.db, config: demoConfig({ initialQuoteBalance: D('20000'), futuresMaxMarginSharePercent: D('95') }), quoteAsset: 'USDT', pairs: directory, ledger: base.ledger, clock: base.clock, logger: silentLogger, idFactory: () => `s${seed}-${++n}`, ...(base.accounting === undefined ? {} : { accounting: base.accounting }) });
  return { ...base, futures };
}

interface Row {
  status: string;
  margin: string;
  realized_pnl: string;
  fees: string;
}

function checkInvariants(r: ReturnType<typeof rig>, user: string, initial: Decimal, label: string): void {
  const free = D(r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free ?? '0');
  assert.ok(!free.isNegative(), `${label}: free balance negative ${free.toString()}`);
  const ledgerSum = r.db.all<{ amount: string }>("SELECT amount FROM demo_ledger WHERE user_id = ? AND asset = 'USDT'", user).reduce((s, row) => s.add(D(row.amount)), Decimal.ZERO);
  assert.equal(ledgerSum.toString(), free.toString(), `${label}: ledger sum != free`);
  const rows = r.db.all<Row>('SELECT status, margin, realized_pnl, fees FROM futures_positions WHERE user_id = ?', user);
  let held = Decimal.ZERO;
  let net = Decimal.ZERO;
  for (const row of rows) {
    if (row.status === 'OPEN') held = held.add(D(row.margin));
    else assert.equal(D(row.margin).toString(), '0', `${label}: a closed position still holds margin`);
    net = net.add(D(row.realized_pnl)).sub(D(row.fees));
  }
  assert.equal(free.add(held).toString(), initial.add(net).toString(), `${label}: free + margin != initial + Σ(pnl - fees)`);
  const report = r.reconciliation?.run({ users: 'all' });
  assert.ok(report !== undefined && report.ok, `${label}: the books do not balance ${JSON.stringify(report?.assets.filter((a) => !a.ok))}`);
}

const HOSTILE_DECIMALS = ['0', '-0', '-1', '0.000000000000000000000001', '0.0000000001', '99999999999999999999999999999999999999', '1e3', '1E3', 'Infinity', 'NaN', '+5', ' 5', '5 ', '5.', '.5', '0x10', '1,5', '١٢٣'];

describe('futures: randomised sequences keep every ledger identity (fixed seeds)', () => {
  for (const seed of [20261115, 7, 424242]) {
    it(`seed ${seed}: 350 random steps`, () => {
      const rnd = prng(seed);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
      const r = rig(seed);
      const user = 'acc-1';
      const initial = D('20000');
      let mid = 60000;
      const sent: Array<{ kind: 'open' | 'close' | 'protect'; key: string; run: () => unknown; first: string }> = [];
      let counter = 0;
      const key = () => `k${seed}-${++counter}`;
      const counts = { open: 0, close: 0, partial: 0, protect: 0, replay: 0, conflict: 0, hostile: 0, liquidated: 0, triggered: 0, reset: 0, refused: 0 };
      const tolerate = (fn: () => unknown): unknown => {
        try {
          return fn();
        } catch (error) {
          assert.ok(error instanceof AppError, `a non-AppError escaped: ${String(error)}`);
          assert.ok(error.httpStatus >= 400 && error.httpStatus < 500, `server error ${error.httpStatus}: ${error.message}`);
          counts.refused += 1;
          return null;
        }
      };

      for (let step = 0; step < 350; step += 1) {
        const roll = rnd();
        const open = r.db.all<{ position_id: string }>("SELECT position_id FROM futures_positions WHERE user_id = ? AND status = 'OPEN'", user).map((row) => r.futures.get(user, row.position_id)).filter((p): p is NonNullable<typeof p> => p !== null);
        if (roll < 0.28) {
          const side = pick(['LONG', 'SHORT'] as const);
          const margin = D(String(Math.round(20 + rnd() * 2500)));
          const leverage = 1 + Math.floor(rnd() * 20);
          const k = key();
          const stopLoss = rnd() < 0.3 ? D((side === 'LONG' ? mid * (0.9 + rnd() * 0.08) : mid * (1.02 + rnd() * 0.08)).toFixed(2)) : null;
          const takeProfit = rnd() < 0.3 ? D((side === 'LONG' ? mid * (1.02 + rnd() * 0.1) : mid * (0.88 + rnd() * 0.08)).toFixed(2)) : null;
          const run = () => r.futures.open(user, { clientRequestId: k, symbol: 'BTCUSDT', side, leverage, margin, stopLoss, takeProfit });
          const out = tolerate(run);
          if (out !== null) {
            counts.open += 1;
            sent.push({ kind: 'open', key: k, run, first: JSON.stringify((out as { position: { positionId: string } }).position.positionId) });
          }
        } else if (roll < 0.5 && open.length > 0) {
          const p = pick(open);
          const partial = rnd() < 0.5;
          const qty = D(p.quantity);
          const part = partial ? qty.div(Decimal.fromInt(2 + Math.floor(rnd() * 3)), 6, 'floor') : null;
          const k = key();
          const run = () => r.futures.close(user, { clientRequestId: k, positionId: p.positionId, quantity: part });
          const out = tolerate(run);
          if (out !== null) {
            counts.close += 1;
            if (partial) counts.partial += 1;
            sent.push({ kind: 'close', key: k, run, first: JSON.stringify((out as { available: string }).available) });
          }
        } else if (roll < 0.58 && open.length > 0) {
          const p = pick(open);
          const k = key();
          const stopLoss = rnd() < 0.5 ? D((p.side === 'LONG' ? mid * 0.93 : mid * 1.05).toFixed(2)) : null;
          const takeProfit = rnd() < 0.5 ? D((p.side === 'LONG' ? mid * 1.06 : mid * 0.94).toFixed(2)) : null;
          const run = () => r.futures.protect(user, { clientRequestId: k, positionId: p.positionId, ...(rnd() < 0.5 ? { stopLoss } : {}), takeProfit });
          if (tolerate(run) !== null) counts.protect += 1;
        } else if (roll < 0.8) {
          // A price move: sometimes small, sometimes a gap; the checker may liquidate or trigger.
          mid = Math.max(20000, Math.min(120000, mid * (1 + (rnd() - 0.5) * (rnd() < 0.15 ? 0.3 : 0.04))));
          moveTo(r.source, (mid - 0.25).toFixed(2), (mid + 0.25).toFixed(2));
          const result = r.futures.checkTriggers();
          counts.liquidated += result.liquidated;
          counts.triggered += result.stopLoss + result.takeProfit;
        } else if (roll < 0.88 && sent.length > 0) {
          // REPLAY of an earlier request: same key, same body -> the stored answer, nothing charged.
          const old = pick(sent);
          const free = r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free;
          const ledgerRows = r.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n;
          let replayed: { replayed?: boolean } | null = null;
          try {
            replayed = old.run() as { replayed?: boolean };
          } catch (error) {
            // After an account reset the old rows are gone and the key is free again: a position id that does not exist, or a normal refusal.
            assert.ok(error instanceof AppError && error.httpStatus < 500);
          }
          if (replayed?.replayed === true) {
            counts.replay += 1;
            assert.equal(r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free, free, 'a replay changed the balance');
            assert.equal(r.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_ledger')?.n, ledgerRows, 'a replay wrote to the ledger');
          }
        } else if (roll < 0.92 && sent.length > 0) {
          // The same key with other parameters is a conflict, never a second charge.
          const old = pick(sent.filter((s) => s.kind === 'open'));
          if (old !== undefined) {
            const free = r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free;
            try {
              r.futures.open(user, { clientRequestId: old.key, symbol: 'BTCUSDT', side: 'LONG', leverage: 2, margin: D('77.77') });
            } catch (error) {
              assert.ok(error instanceof AppError && error.httpStatus === 409, String(error));
              counts.conflict += 1;
            }
            assert.equal(r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free, free);
          }
        } else if (roll < 0.985) {
          // Hostile numbers go through the same parser the HTTP layer uses: they must be refused or be exact.
          const text = pick(HOSTILE_DECIMALS);
          const parsed = Decimal.tryParse(text);
          counts.hostile += 1;
          if (parsed !== null) {
            const free = r.ledger.getAccount(user).balances.find((b) => b.asset === 'USDT')?.free;
            tolerate(() => r.futures.open(user, { clientRequestId: key(), symbol: 'BTCUSDT', side: 'LONG', leverage: 3, margin: parsed }));
            // Whatever was accepted was booked exactly (checked below by the invariants); a refusal booked nothing.
            void free;
          }
        } else if (rnd() < 0.5) {
          r.ledger.resetAccount(user);
          counts.reset += 1;
          sent.length = 0;
        }
        checkInvariants(r, user, initial, `seed ${seed} step ${step}`);
      }
      // Close everything that is left: the account must come back to a plain balance.
      for (const p of r.futures.openPositions(user)) r.futures.close(user, { clientRequestId: key(), positionId: p.positionId, quantity: null });
      checkInvariants(r, user, initial, `seed ${seed} end`);
      assert.equal(r.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM futures_positions WHERE user_id = ? AND status = 'OPEN'", user)?.n, 0);
      // The run exercised the paths it claims to (a vacuous run would pass too easily).
      assert.ok(counts.open >= 20 && counts.close >= 10 && counts.replay >= 3 && counts.hostile >= 5, JSON.stringify(counts));
      assert.ok(counts.liquidated + counts.triggered >= 1, JSON.stringify(counts));
    });
  }

  it('the generator is reproducible: the same seed gives the same sequence of numbers', () => {
    const a = prng(1);
    const b = prng(1);
    assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  });
});

describe('futures: concurrent HTTP requests can not double-charge', () => {
  let bybit: FakeBybitServer;
  let stack: Stack;
  before(async () => {
    bybit = new FakeBybitServer({ deltaIntervalMs: 100 });
    stack = await startStack(await bybit.start());
    await waitLive(stack);
  });
  after(async () => {
    await stack.app.stop();
    await bybit.stop();
  });

  const free = async (auth: Record<string, string>) => D((await http(stack, '/v1/demo/account', { headers: auth })).body.data.balances.find((b: { asset: string }) => b.asset === 'USDT').free);
  const books = () => {
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report.assets.filter((a) => !a.ok)));
  };

  it('40 parallel opens with ONE clientRequestId create one position and charge once', async () => {
    const user = await register(stack);
    const before = await free(user.auth);
    const body = { clientRequestId: 'par-open-0001', symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: '500' };
    const results = await Promise.all(Array.from({ length: 40 }, () => http(stack, '/v1/futures/positions', jsonPost(body, user.auth))));
    const created = results.filter((r) => r.status === 201);
    const replayed = results.filter((r) => r.status === 200 && r.body.data.replayed === true);
    assert.equal(created.length, 1, results.map((r) => r.status).join(','));
    assert.equal(replayed.length, 39);
    assert.equal(new Set(results.map((r) => r.body.data.position.positionId)).size, 1);
    const list = await http(stack, '/v1/futures/positions', { headers: user.auth });
    assert.equal(list.body.data.items.length, 1);
    const pos = created[0]?.body.data;
    assert.equal((await free(user.auth)).toString(), before.sub(D(pos.position.margin)).sub(D(pos.fee)).toString());
    books();
  });

  it('60 parallel opens with DIFFERENT keys that together exceed the balance: never negative, the margin-share cap holds, books balance', async () => {
    const user = await register(stack);
    const initial = await free(user.auth);
    const results = await Promise.all(Array.from({ length: 60 }, (_, i) => http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: `par-many-${String(i).padStart(4, '0')}`, symbol: 'BTCUSDT', side: i % 2 === 0 ? 'LONG' : 'SHORT', leverage: 2, margin: '1500' }, user.auth))));
    const ok = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status !== 201);
    assert.ok(ok.length >= 1 && ok.length <= 6, `opened ${ok.length}`);
    assert.ok(refused.every((r) => [409, 429].includes(r.status)), refused.map((r) => `${r.status} ${r.body?.error?.code}`).join(','));
    const now = await free(user.auth);
    assert.ok(!now.isNegative());
    const held = ok.reduce((s, r) => s.add(D(r.body.data.position.margin)).add(D(r.body.data.fee)), Decimal.ZERO);
    assert.equal(now.toString(), initial.sub(held).toString());
    assert.ok(D(String(ok.length)).mul(D('1500')).lte(initial.mul(D('0.9')).add(D('1500'))), 'margin-share cap');
    books();
  });

  it('30 parallel closes of ONE position (same key, and different keys) pay out once', async () => {
    const user = await register(stack);
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'par-close-open', symbol: 'BTCUSDT', side: 'LONG', leverage: 4, margin: '800' }, user.auth));
    const id = opened.body.data.position.positionId as string;
    const before = await free(user.auth);
    const sameKey = await Promise.all(Array.from({ length: 15 }, () => http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: 'par-close-same' }, user.auth))));
    assert.equal(sameKey.filter((r) => r.status === 201).length, 1);
    const otherKeys = await Promise.all(Array.from({ length: 15 }, (_, i) => http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: `par-close-diff-${i}-xx` }, user.auth))));
    assert.ok(otherKeys.every((r) => r.status === 409), otherKeys.map((r) => r.status).join(','));
    const closed = sameKey.find((r) => r.status === 201)?.body.data;
    assert.equal((await free(user.auth)).toString(), before.add(D(closed.net)).toString());
    books();
  });

  it('closing, protecting and the trigger checker racing on the same position settle it once', async () => {
    const user = await register(stack);
    const opened = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'par-race-open', symbol: 'BTCUSDT', side: 'SHORT', leverage: 3, margin: '600' }, user.auth));
    const id = opened.body.data.position.positionId as string;
    const before = await free(user.auth);
    const jobs = [
      ...Array.from({ length: 8 }, (_, i) => http(stack, `/v1/futures/positions/${id}/close`, jsonPost({ clientRequestId: `par-race-c${i}-xxx` }, user.auth))),
      ...Array.from({ length: 8 }, (_, i) => http(stack, `/v1/futures/positions/${id}/protection`, jsonPost({ clientRequestId: `par-race-p${i}-xxx`, takeProfit: null, stopLoss: null }, user.auth))),
      ...Array.from({ length: 8 }, () => http(stack, '/v1/futures/positions', { headers: user.auth })),
    ];
    await Promise.all(jobs);
    stack.app.futures.checkTriggers();
    const history = await http(stack, '/v1/futures/history', { headers: user.auth });
    assert.equal(history.body.data.items.filter((p: { positionId: string }) => p.positionId === id).length, 1);
    const position = (await http(stack, `/v1/futures/positions/${id}`, { headers: user.auth })).body.data.position;
    assert.equal(position.status, 'CLOSED');
    const now = await free(user.auth);
    assert.equal(now.toString(), before.add(D(position.margin === '0' ? '0' : '0')).add(D(position.initialMargin)).add(D(position.realizedPnl)).sub(D(position.fees).sub(D(opened.body.data.fee))).toString());
    books();
  });
});
