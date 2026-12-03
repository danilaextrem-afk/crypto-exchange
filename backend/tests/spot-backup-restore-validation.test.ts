import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { backupDatabase } from '../src/ops/backup.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const cli = fileURLToPath(new URL('../src/ops/backup-cli.ts', import.meta.url));

test('backup CLI preflight rejects a structurally valid but incomplete SQLite copy before the sandbox is touched', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-spot-restore-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sandboxPath = join(dir, 'stable-sandbox.sqlite');
  const incompletePath = join(dir, 'incomplete.sqlite');
  const rehearsalPath = join(dir, 'rehearsal.sqlite');
  const now = () => 1900000000000;
  let orderId: string;
  {
    const db = openDatabase(sandboxPath);
    try {
      const ledger = new SpotLedger(db);
      const queue = new SpotCommandQueue(db);
      const matcher = new SpotSettlement(db, market, now);
      ledger.issueSandbox('restore-owner:BTC', 'restore-owner', 'BTC', '1');
      orderId = queue.enqueue('restore-owner', 'ask', {
        kind: 'place', side: 'SELL', symbol: market.symbol, limitPrice: '10', quantity: '0.2', tif: 'GTC',
      }).sequence;
      assert.equal(matcher.processNext(), orderId);
    } finally {
      db.close();
    }
  }

  const original = readFileSync(sandboxPath);
  const knownGood = await backupDatabase(sandboxPath, join(dir, 'backups'));
  // An ordinary incomplete database: SQLite's integrity check is green, but an
  // essential application table is absent. No corruption or hostile payload.
  {
    const db = new DatabaseSync(incompletePath);
    try {
      db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES (1); CREATE TABLE users (id INTEGER PRIMARY KEY)');
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      db.close();
    }
  }

  // The documented verifier is the actual executable; sequencing it before the
  // copy/open is deliberately an operator-style rehearsal, not a production interlock.
  let copies = 0;
  const verifyThenCopy = (source: string, destination: string) => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, '--verify', source],
      { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    const output: { ok: boolean; integrity?: string; error?: string } = JSON.parse(result.stdout);
    if (result.status === 0 && output.ok) {
      copyFileSync(source, destination);
      copies++;
    }
    return { exit: result.status, ...output };
  };

  const failed = verifyThenCopy(incompletePath, sandboxPath);
  assert.equal(failed.exit, 1);
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /no such table: demo_orders/);
  assert.equal(copies, 0);
  assert.deepEqual(readFileSync(sandboxPath), original, 'the previous database must be byte-for-byte unchanged before any matcher reopens');
  const verified = verifyThenCopy(knownGood.file, rehearsalPath);
  assert.equal(verified.exit, 0);
  assert.equal(verified.ok, true);
  assert.equal(verified.integrity, 'ok');
  assert.equal(copies, 1);
  assert.deepEqual(readFileSync(sandboxPath), original);

  for (const path of [sandboxPath, rehearsalPath]) {
    const db = openDatabase(path);
    try {
      const ledger = new SpotLedger(db);
      const matcher = new SpotSettlement(db, market, now);
      const queue = new SpotCommandQueue(db);
      assert.equal(queue.get('restore-owner', orderId)?.state, 'PROCESSED');
      assert.deepEqual(matcher.snapshot().asks, [{ price: '10', quantity: '0.2' }]);
      assert.equal(matcher.processNext(), null);
      assert.equal(ledger.balance({ accountId: 'restore-owner', bucket: 'LOCKED' }, 'BTC'), '0.2');
      assert.equal(ledger.balance({ accountId: 'restore-owner', bucket: 'AVAILABLE' }, 'BTC'), '0.8');
      assert.deepEqual(ledger.reconcile(), []);
    } finally {
      db.close();
    }
  }
});
