import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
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
