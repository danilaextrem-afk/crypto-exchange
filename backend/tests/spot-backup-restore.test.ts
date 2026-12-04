import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareDatabase } from '../src/app.ts';
import { loadConfig } from '../src/config/config.ts';
import { sealSnapshot } from '../src/ops/remote-backup.ts';
import type { SnapshotStore } from '../src/ops/remote-backup.ts';
import { ManualClock } from '../src/common/clock.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';
import { TEST_ENV, http, jsonPost, register, startStack } from './e2e-support.ts';
import type { TestUser } from './e2e-support.ts';

const instrument = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const orders = '/v1/exchange/spot/orders';
const account = '/v1/exchange/accounts';
const executions = '/v1/exchange/spot/executions';
const command = (seq: string) => '/v1/exchange/spot/commands/' + seq;
const balance = (asset: string, available: string, locked = '0') => ({ account: 'spot', asset, available, locked });

for (const method of ['local', 'encrypted remote'] as const) test(`${method} sandbox backup restores a partial fill, fees and a pending cancel without double settlement`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-spot-restore-'));
  const original = join(dir, 'source.sqlite');
  const restored = join(dir, 'restored.sqlite');
  const clock = new ManualClock();
  const start = (filename: string) => startStack('ws://127.0.0.1:1',
    { DATABASE_PATH: filename, MARKET_DATA_MODE: 'simulated' }, undefined, { clock, sandboxSpot: instrument });
  let stopPrimary: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await stopPrimary?.(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  const primary = await start(original);
  stopPrimary = () => primary.app.stop();
  const seller = await register(primary);
  const buyer = await register(primary);
  const get = async (stack: typeof primary, path: string, user?: TestUser) => {
    const response = await http(stack, path, user ? { headers: user.auth } : undefined);
    assert.equal(response.status, 200);
    return response.body.data;
  };
  const submit = (stack: typeof primary, path: string, user: TestUser, payload: unknown) =>
    http(stack, path, jsonPost(payload, user.auth));
  const place = async (user: TestUser, side: 'BUY' | 'SELL', quantity: string, limitPrice: string) => {
    const response = await submit(primary, orders, user,
      { type: 'LIMIT', symbol: instrument.symbol, timeInForce: 'GTC', side, quantity, limitPrice, clientRequestId: side });
    assert.equal(response.status, 202);
    clock.advance(100);
    return response.body.data.sequence as string;
  };

  assert.deepEqual((await get(primary, account, seller)).balances, [balance('BTC', '1'), balance('USDT', '10000')]);
  const maker = await place(seller, 'SELL', '0.6', '10');
  const taker = await place(buyer, 'BUY', '0.2', '12');
  const cancelPath = orders + '/' + maker + '/cancel';
  const cancelInput = { clientRequestId: 'snapshot-pending-cancel' };
  const pending = await submit(primary, cancelPath, seller, cancelInput);
  assert.equal(pending.status, 202);
  const cancelSeq = pending.body.data.sequence as string;
  const before = await get(primary, orders + '/' + maker, seller);
  assert.equal(before.status, 'PARTIALLY_FILLED');
  assert.equal(before.remainingQuantity, '0.4');
  assert.equal((await get(primary, command(cancelSeq), seller)).state, 'PENDING');

  const sourceFee = new SpotLedger(primary.app.db);
  const feeAccount = { accountId: SPOT_FEE_ACCOUNT, bucket: 'AVAILABLE' } as const;
  assert.equal(sourceFee.balance(feeAccount, 'BTC'), '0.0004');
  assert.equal(sourceFee.balance(feeAccount, 'USDT'), '0.002');
  const snapshot = await backupDatabase(original, join(dir, 'backups'));
  assert.equal(snapshot.integrity, 'ok');
  if (method === 'local') {
    copyFileSync(snapshot.file, restored);
  } else {
    const name = 'veltrix-20261204-100000.vxs';
    const key = 'test-remote-backup-key-spot-0123456789abcdef';
    const ciphertext = sealSnapshot(readFileSync(snapshot.file), key, name);
    const store: SnapshotStore = {
      list: async () => [{ id: 1, name, size: ciphertext.length }],
      download: async () => ciphertext,
      upload: async () => { throw new Error('unexpected upload during recovery'); },
      remove: async () => { throw new Error('unexpected removal during recovery'); },
    };
    await prepareDatabase(loadConfig({ ...TEST_ENV, DATABASE_PATH: restored,
      REMOTE_BACKUP: 'github', REMOTE_BACKUP_REPO: 'test/backup',
      REMOTE_BACKUP_TOKEN: 'test-token-0123456789abcdef', REMOTE_BACKUP_KEY: key,
      REMOTE_BACKUP_MIN_SNAPSHOT: name }), { snapshotStore: store });
    assert.equal(verifyBackup(restored, { requireSpot: true }).schemaVersion, snapshot.schemaVersion);
  }
  await primary.app.stop();
  stopPrimary = undefined;

  const recovery = await start(restored);
  // Close the restored handle before the temporary directory is removed.
  try {
    assert.equal((await get(recovery, '/v1/exchange/availability')).capabilities.withdrawals.state, 'CLOSED');
    assert.deepEqual(await get(recovery, orders + '/' + maker, seller), before);
    assert.equal((await get(recovery, command(cancelSeq), seller)).state, 'PENDING');
    assert.deepEqual((await get(recovery, account, seller)).balances, [balance('BTC', '0.4', '0.4'), balance('USDT', '10001.998')]);
    assert.deepEqual((await get(recovery, account, buyer)).balances, [balance('BTC', '1.1996'), balance('USDT', '9998')]);
    assert.equal((await get(recovery, command(taker), buyer)).state, 'PROCESSED');
    const foreign = await http(recovery, orders + '/' + maker, { headers: buyer.auth });
    assert.equal(foreign.status, 404);

    const restoration = new SpotLedger(recovery.app.db);
    assert.deepEqual(restoration.reconcile(), []);
    clock.advance(100);
    assert.deepEqual((await get(recovery, command(cancelSeq), seller)).result,
      { orderId: maker, cancelled: '0.4', reason: 'CANCELLED' });
    const retry = await submit(recovery, cancelPath, seller, cancelInput);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.data.sequence, cancelSeq);
    assert.equal(retry.body.data.replayed, true);
    clock.advance(100);
    assert.equal((await get(recovery, executions, seller)).items.length, 1);
    assert.equal((await get(recovery, executions, buyer)).items.length, 1);
    assert.deepEqual((await get(recovery, account, seller)).balances, [balance('BTC', '0.8'), balance('USDT', '10001.998')]);
    assert.equal(restoration.balance(feeAccount, 'BTC'), '0.0004');
    assert.equal(restoration.balance(feeAccount, 'USDT'), '0.002');
    const integrity = checkIntegrity(recovery.app.db, () => clock.now(), true);
    assert.deepEqual(integrity.violations, []);
    assert.deepEqual(restoration.reconcile(), []);
  } finally {
    await recovery.app.stop();
  }
});
