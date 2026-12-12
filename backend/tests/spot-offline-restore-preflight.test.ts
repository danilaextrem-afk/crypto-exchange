import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';

test('restore preflight reports backlog, rejects schema and accounting faults, and preserves standalone copies', t => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'synthetic ?#.sqlite');
  const db = openDatabase(path);
  new SpotLedger(db).issueSandbox('seed', 'private-wallet', 'BTC', '1');
  db.run("INSERT INTO exchange_spot_commands(account_id,idempotency_key,symbol,payload) VALUES ('private-wallet','key','BTCUSDT','{}')");
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();
  const cli = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));
  function run(status: number) {
    const bytes = readFileSync(path);
    const files = readdirSync(dir).sort();
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--offline-copy', path],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    assert.doesNotMatch(result.stdout, /private-wallet|BTCUSDT|\.sqlite/);
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(readdirSync(dir).sort(), files);
    return JSON.parse(result.stdout);
  }
  const good = run(0);
  assert.equal(good.decision, 'GO');
  assert.equal(good.stages.queue, 'backlog');
  assert.deepEqual(good.queue, { pending: 1, unknownPendingAgeCount: 1, oldestQueuedAgeMs: null, running: null });
  writeFileSync(path + '-wal', '');
  assert.equal(run(1).stages.input, 'fail');
  rmSync(path + '-wal');
  const change = (sql: string) => {
    const writer = new DatabaseSync(path);
    try { writer.exec(sql); } finally { writer.close(); }
  };
  change('DELETE FROM schema_migrations WHERE version = 47');
  assert.equal(run(1).stages.schema, 'fail', 'review evidence without a marker is refused');
  change(`DROP TRIGGER exchange_spot_withdrawals_review_required;
    DROP TABLE exchange_spot_withdrawal_reviews;
    ALTER TABLE exchange_spot_withdrawal_approvals DROP COLUMN approved_by`);
  assert.equal(run(0).stages.schema, 'pass', 'a pre-review backup remains readable');
  change('DELETE FROM schema_migrations WHERE version = 46');
  assert.equal(run(1).stages.schema, 'fail', 'destination history without a marker is refused');
  change('DROP TABLE exchange_spot_withdrawal_destinations');
  assert.equal(run(0).stages.schema, 'pass', 'a pre-allowlist backup remains readable');
  change('DELETE FROM schema_migrations WHERE version = 45');
  assert.equal(run(1).stages.schema, 'fail', 'dispatch tables without a marker are refused');
  change("INSERT INTO schema_migrations VALUES (45, 'independent LIVE high-water schema', 1)");
  assert.equal(run(1).stages.schema, 'fail', 'an unrelated v45 marker cannot authenticate dispatch tables');
  change('DROP TABLE exchange_spot_withdrawal_dispatch; DROP TABLE exchange_spot_withdrawal_lab');
  assert.equal(run(0).stages.schema, 'pass', 'an unrelated marker does not require Spot dispatch tables');
  change('DELETE FROM schema_migrations WHERE version = 43');
  assert.equal(run(1).stages.schema, 'fail', 'withdrawal tables without a marker are refused');
  change(`DROP INDEX exchange_spot_orders_open_account;
    UPDATE schema_migrations SET name = 'offline synthetic spot withdrawal reserves' WHERE version = 38`);
  assert.equal(run(0).stages.schema, 'pass', 'legacy v38 withdrawal backup is accepted by migration name');
  change(`DROP TABLE exchange_spot_withdrawals; DROP TABLE exchange_spot_withdrawal_approvals;
    CREATE INDEX exchange_spot_orders_open_account ON exchange_spot_orders(account_id) WHERE resting <> '0';
    UPDATE schema_migrations SET name = 'independent sandbox spot open orders per account index' WHERE version = 38`);
  assert.equal(run(0).stages.schema, 'pass', 'legacy v38 order index backup is accepted');
  change('DELETE FROM schema_migrations WHERE version = 38');
  assert.equal(run(1).stages.schema, 'fail', 'new index without migration marker is refused');
  change('DROP INDEX exchange_spot_orders_open_account');
  assert.equal(run(0).stages.schema, 'pass', 'legacy v37 with neither marker nor index is accepted');
  change('DELETE FROM schema_migrations WHERE version = 37');
  assert.equal(run(1).stages.schema, 'fail');
  change('DROP TABLE exchange_spot_deposits; DROP TABLE exchange_spot_deposit_addresses');
  assert.equal(run(0).stages.schema, 'pass');
  change('ALTER TABLE exchange_spot_commands DROP COLUMN enqueued_at');
  assert.equal(run(1).stages.schema, 'fail');
  change('DELETE FROM schema_migrations WHERE version = 36');
  assert.equal(run(0).queue.unknownPendingAgeCount, 1);
  change("UPDATE exchange_spot_balances SET amount = '2' WHERE account_id = 'private-wallet'");
  const bad = run(1);
  assert.equal(bad.decision, 'NO-GO');
  assert.equal(bad.accounting.invariantViolations.spot_journal_vs_balance, 1);
  change('DROP TRIGGER exchange_spot_journal_no_updates');
  assert.equal(run(1).stages.schema, 'fail');
  writeFileSync(path, 'invalid header');
  assert.equal(run(1).stages.input, 'fail');
});

test('preflight rejects a different healthy backup when the operator pins its fingerprint', t => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-preflight-fingerprint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));
  const fixture = (name: string, units: string) => {
    const file = join(dir, name);
    const db = openDatabase(file);
    try {
      new SpotLedger(db).issueSandbox('seed', 'sandbox-wallet', 'BTC', units);
      db.exec('PRAGMA journal_mode = DELETE');
    } finally { db.close(); }
    return file;
  };
  const expected = fixture('backup.sqlite', '1');
  const unrelated = fixture('another.sqlite', '2');
  const expectedBytes = readFileSync(expected);
  const unrelatedBytes = readFileSync(unrelated);
  const digest = createHash('sha256').update(expectedBytes).digest('hex');
  const run = (file: string, ...args: string[]) => spawnSync(process.execPath,
    ['--experimental-strip-types', '--no-warnings', cli, '--offline-copy', file, ...args],
    { encoding: 'utf8', timeout: 10000 });
  const unpinned = run(unrelated);
  assert.ifError(unpinned.error);
  assert.equal(unpinned.status, 0, unpinned.stderr);
  assert.equal(JSON.parse(unpinned.stdout).stages.fingerprint, 'skipped');
  const match = run(expected, '--sha256', digest.toUpperCase());
  assert.ifError(match.error);
  assert.equal(match.status, 0, match.stderr);
  assert.equal(JSON.parse(match.stdout).stages.fingerprint, 'pass');
  const mismatch = run(unrelated, '--sha256', digest);
  assert.ifError(mismatch.error);
  assert.equal(mismatch.status, 1, mismatch.stderr);
  const rejected = JSON.parse(mismatch.stdout);
  assert.equal(rejected.decision, 'NO-GO');
  assert.equal(rejected.stages.fingerprint, 'fail');
  assert.equal(rejected.stages.schema, 'skipped');
  assert.equal(rejected.accounting, null);
  assert.ok(!mismatch.stdout.includes(digest));
  for (const args of [['--sha256'], ['--sha256', 'x'.repeat(64)], ['--other', digest]]) {
    const invalid = run(expected, ...args);
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, '');
    assert.match(invalid.stderr, /^Usage:/);
  }
  assert.deepEqual(readFileSync(expected), expectedBytes);
  assert.deepEqual(readFileSync(unrelated), unrelatedBytes);
  assert.deepEqual(readdirSync(dir).sort(), ['another.sqlite', 'backup.sqlite']);
});

test('a pinned RC backup restores synthetic Futures locks and rejects ledger drift', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'restore-preflight-futures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite');
  const db = openDatabase(source);
  const contract = { symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2 };
  try {
    const worker = new SandboxFuturesSettlement(db, contract);
    worker.issueSandbox('synthetic-credit', 'sandbox-wallet', '500');
    worker.enqueue('sandbox-wallet', 'queued-sell', { kind: 'place', side: 'SELL', limitPrice: '100', quantity: '1' });
    worker.processNext();
    worker.enqueue('sandbox-wallet', 'queued-cancel', { kind: 'cancel', orderId: '1' });
  } finally { db.close(); }
  const archive = await backupDatabase(source, join(dir, 'archive'), 1, new Date('2026-01-01T00:00:00Z'), { includeSha256: true });
  const fresh = join(dir, 'restore.sqlite');
  writeFileSync(fresh, readFileSync(archive.file));
  const cli = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));
  function run(file: string, status: number, ...args: string[]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, '--offline-copy', file, ...args],
      { encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  const verified = run(fresh, 0, '--sha256', archive.sha256!);
  assert.deepEqual(verified.accounting.futures, { ok: true, state: 'CHECKED', violations: 0, pending: 1 });
  const restored = openDatabase(fresh);
  try {
    const worker = new SandboxFuturesSettlement(restored, contract);
    assert.equal(worker.balance('sandbox-wallet').orderLocked, '200.5');
    assert.equal(worker.processNext(), '2');
    assert.equal(worker.balance('sandbox-wallet').available, '500');
    assert.deepEqual(worker.reconcile(), []);
    restored.exec('PRAGMA journal_mode = DELETE');
    restored.run("UPDATE exchange_futures_balances SET amount = '499' WHERE account_id = ? AND bucket = 'AVAILABLE'", 'sandbox-wallet');
  } finally { restored.close(); }
  assert.equal(run(fresh, 1).accounting.futures.violations, 1);
  const writer = new DatabaseSync(fresh);
  try { writer.exec('DROP INDEX exchange_futures_buyer_fills'); } finally { writer.close(); }
  assert.equal(run(fresh, 1).stages.schema, 'fail');
  assert.equal(run(archive.file, 0, '--sha256', archive.sha256!).accounting.futures.pending, 1);
});
