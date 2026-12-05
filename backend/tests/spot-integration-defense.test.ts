import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Database, migrate, openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { SPOT_PENDING_LIMITS, SpotCommandQueue, SpotQueueFull } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT, SpotSettlement } from '../src/exchange/spot-settlement.ts';

for (const existingVersion of [38, 39] as const) {
  test('combined database migrations upgrade a database already at version ' + existingVersion, (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)');
    // Reconstruct either independently published candidate, including the gap in version 39.
    for (const migration of MIGRATIONS.filter(m => m.version <= 37 || m.version === existingVersion)) {
      db.transaction(() => {
        db.exec(migration.sql);
        db.run('INSERT INTO schema_migrations VALUES (?, ?, ?)', migration.version, migration.name, 1);
      });
    }
    db.run("INSERT INTO compliance_screening (user_id, status, screened_at, provider, reason_codes) VALUES ('fixture', 'CLEAR', 1, 'test', '[]')");
    const missing = existingVersion === 38 ? 39 : 38;
    assert.deepEqual(migrate(db, () => 2).applied, [missing, 40, 41, 42]);
    assert.deepEqual(migrate(db).applied, [], 'restart must not repeat migrations');
    assert.equal(db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'exchange_spot_orders_open_account'")?.name, 'exchange_spot_orders_open_account');
    for (const column of ['from_account', 'to_account']) {
      const indexColumns = db.all<{ name: string }>('SELECT name FROM pragma_index_info(?) ORDER BY seqno', 'exchange_spot_journal_' + column);
      assert.deepEqual(indexColumns.map(row => row.name), [column]);
    }
    assert.equal(db.get<{ kyc_provider_ref: string | null }>("SELECT kyc_provider_ref FROM compliance_screening WHERE user_id = 'fixture'")?.kyc_provider_ref, null);
    assert.equal(db.get<{ status: string }>("SELECT status FROM compliance_screening WHERE user_id = 'fixture'")?.status, 'CLEAR');
  });
}

test('open-order and command caps cooperate while cancellation remains available and balances reconcile', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
  const sell = { kind: 'place', symbol: market.symbol, side: 'SELL', limitPrice: '10', quantity: '2', tif: 'GTC' } as const;
  const queue = new SpotCommandQueue(db);
  const worker = new SpotSettlement(db, market, () => 1000);
  const ledger = new SpotLedger(db);
  const max = SPOT_MAX_OPEN_ORDERS_PER_ACCOUNT;
  ledger.issueSandbox('alice:BTC', 'alice', 'BTC', String(4 * max));
  let first = '';
  for (let i = 0; i < max; i++) {
    const accepted = queue.enqueue('alice', 'resting-' + i, sell, true);
    if (i === 0) first = accepted.sequence;
    assert.equal(worker.processNext(), accepted.sequence);
    assert.match(JSON.stringify(queue.get('alice', accepted.sequence)?.result), /RESTING/);
  }
  const overflow = Array.from({length: SPOT_PENDING_LIMITS.account}, (_, i) => queue.enqueue('alice', 'overflow-' + i, sell, true));
  assert.throws(() => queue.enqueue('alice', 'blocked', sell, true), SpotQueueFull);
  const cancel = queue.enqueue('alice', 'cancel-reserved', { kind: 'cancel', symbol: market.symbol, orderId: first }, true);
  for (const command of overflow) {
    assert.equal(worker.processNext(), command.sequence);
    assert.deepEqual(queue.get('alice', command.sequence)?.result, {reason: 'OPEN_ORDER_LIMIT_REACHED'});
  }
  assert.equal(worker.processNext(), cancel.sequence);
  assert.match(JSON.stringify(queue.get('alice', cancel.sequence)?.result), /CANCELLED/);
  const replacement = queue.enqueue('alice', 'blocked', sell, true);
  assert.equal(worker.processNext(), replacement.sequence);
  assert.match(JSON.stringify(queue.get('alice', replacement.sequence)?.result), /RESTING/);
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'LOCKED' }, 'BTC'), String(2 * max));
  assert.equal(ledger.balance({ accountId: 'alice', bucket: 'AVAILABLE' }, 'BTC'), String(2 * max));
  assert.deepEqual(ledger.reconcile(), []);
});
