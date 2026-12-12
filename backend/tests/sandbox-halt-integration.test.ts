import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ManualClock } from '../src/common/clock.ts';
import { withSandboxHalt } from '../src/custody/operation-gate.ts';
import { Database } from '../src/db/database.ts';
import type { FuturesCycle } from '../src/exchange/futures-scheduler.ts';
import type { Scope } from '../src/safety/emergency-halt.ts';
import { SandboxHaltStore } from '../src/safety/sandbox-halt-store.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';

test('durable sandbox halt stops new work and pending settlement until an independent quorum releases it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-halt-'));
  const controlPath = join(dir, 'control.sqlite');
  const clock = new ManualClock();
  const config = { clock: () => clock.now(), releaseQuorum: 2, releaseRoles: 2, minHaltMs: 100, releaseTtlMs: 1000 };
  let trusted = 0;
  let db = new Database(controlPath);
  let store = new SandboxHaltStore(db, 'test-funds-halt', config, () => trusted);
  const futuresCycles: FuturesCycle[] = [];
  const stack = await startStack('ws://127.0.0.1:1', { MARKET_DATA_MODE: 'simulated' }, undefined, {
    clock,
    sandboxSpot: { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' },
    sandboxHalt: () => store.source()(),
    sandboxFutures: {
      instrument: { symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
        maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2 },
      intervalMs: 1000,
      ratePercent: '0.1',
      report: cycle => futuresCycles.push(cycle),
    },
  });
  t.after(async () => {
    await stack.app.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const availability = async () => (await http(stack, '/v1/exchange/availability')).body.data.capabilities.spot;
  assert.deepEqual(await availability(), { state: 'CLOSED', reason: 'UPSTREAM_UNAVAILABLE' });
  store.initialize();
  assert.deepEqual(await availability(), { state: 'CLOSED', reason: 'UPSTREAM_UNAVAILABLE' });
  const operator = { id: 'ops-one', role: 'OPERATOR' } as const;
  const risk = { id: 'risk-one', role: 'RISK' } as const;
  const security = { id: 'security-one', role: 'SECURITY' } as const;
  const release = (scope: Scope) => {
    const snapshot = store.change(halt => {
      halt.requestRelease(risk, scope);
      assert.equal(halt.approveRelease(security, scope), true);
    });
    trusted = snapshot.seq;
  };
  clock.advance(100);
  release('DEPOSITS');
  release('TRADING');
  assert.equal(await availability().then(value => value.state), 'AVAILABLE');
  const seller = await register(stack);
  const orders = '/v1/exchange/spot/orders';
  const order = { type: 'LIMIT', symbol: 'BTCUSDT', side: 'SELL', limitPrice: '10', quantity: '0.5',
    timeInForce: 'GTC', clientRequestId: 'stopped-order' };
  const submit = (body: typeof order) => http(stack, orders, jsonPost(body, seller.auth));
  const queued = await submit(order);
  assert.equal(queued.status, 202);
  const command = () => http(stack, '/v1/exchange/spot/commands/' + queued.body.data.sequence, { headers: seller.auth });
  trusted = store.change(halt => { halt.halt(operator, ['TRADING'], 'sandbox check'); }).seq;
  db.close();
  db = new Database(controlPath);
  store = new SandboxHaltStore(db, 'test-funds-halt', config, () => trusted);
  clock.advance(100);
  assert.equal((await command()).body.data.state, 'PENDING');
  assert.equal((await submit(order)).body.data.replayed, true);
  assert.equal((await submit({ ...order, clientRequestId: 'while-stopped' })).status, 503);
  assert.throws(() => store.change(halt => { halt.requestRelease(operator, 'TRADING'); }), /cannot release/);
  release('TRADING');
  clock.advance(100);
  assert.equal((await command()).body.data.state, 'PROCESSED');
  const gate = withSandboxHalt(store.source(), { blocks: () => false });
  assert.equal(gate.blocks('SIGNING', {}), true);
  release('PAYOUTS');
  assert.equal(gate.blocks('SIGNING', {}), false);
  assert.equal(withSandboxHalt(store.source(), { blocks: () => true }).blocks('SIGNING', {}), true);
  assert.equal((await http(stack, '/v1/exchange/availability')).body.data.capabilities.futures.state, 'CLOSED');
  clock.advance(1000);
  assert.deepEqual(futuresCycles.at(-1), { state: 'CHECKED', funding: 'NO_FRESH_SPOT_MARK', inspected: 0,
    exits: 0, unavailableMarks: 0, deficits: [] });
  trusted += 1;
  assert.deepEqual(await availability(), { state: 'CLOSED', reason: 'UPSTREAM_UNAVAILABLE' });
  clock.advance(1000);
  assert.deepEqual(futuresCycles.at(-1), { state: 'PAUSED', reason: 'HALTED' });
});
