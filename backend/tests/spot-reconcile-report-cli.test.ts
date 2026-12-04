import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const cli = fileURLToPath(new URL('../scripts/spot-reconcile-report.ts', import.meta.url));
const maker = 'synthetic-private-maker-id';
const taker = 'synthetic-private-taker-id';

function readReport(...args: string[]) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  assert.doesNotMatch(result.stdout, /private-maker|private-taker|BTCUSDT|copy \?/);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test('reconciliation CLI reports clean copy and detects a missing trade event without changing either file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-reconcile-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const copy = join(dir, 'copy ? with spaces.sqlite');
  const workPath = join(dir, 'work.sqlite');
  const source = openDatabase(workPath);
  try {
    const queue = new SpotCommandQueue(source);
    const ledger = new SpotLedger(source);
    const worker = new SpotSettlement(source, market, () => 1000);
    ledger.issueSandbox('maker-seed', maker, 'BTC', '2');
    ledger.issueSandbox('taker-seed', taker, 'USDT', '100');
    const order = { kind: 'place', symbol: market.symbol, limitPrice: '10', quantity: '1' } as const;
    queue.enqueue(maker, 'maker-order', { ...order, side: 'SELL', tif: 'GTC' });
    queue.enqueue(taker, 'taker-order', { ...order, side: 'BUY', tif: 'IOC' });
    worker.processNext();
    worker.processNext();
    queue.enqueue(maker, 'pending-order', { ...order, side: 'SELL', tif: 'GTC' });
    const handle = new DatabaseSync(workPath, { readOnly: true });
    try { await backup(handle, copy); } finally { handle.close(); }
  } finally {
    source.close();
  }
  const standalone = new DatabaseSync(copy);
  standalone.exec('PRAGMA journal_mode = DELETE');
  standalone.close();
  const original = readFileSync(copy);
  const good = readReport('--offline-copy', copy);
  assert.equal(good.status, 0);
  assert.equal(good.report.ok, true);
  assert.equal(good.report.checked.trades, 1);
  assert.equal(good.report.checked.pendingCommands, 1);
  assert.equal(good.report.checked.outboxEvents, 3);

  const changed = join(dir, 'incomplete.sqlite');
  writeFileSync(changed, original);
  const incomplete = new DatabaseSync(changed);
  incomplete.exec("DELETE FROM exchange_spot_outbox WHERE payload ->> '$.kind' = 'trade'");
  incomplete.close();
  const changedBytes = readFileSync(changed);
  const bad = readReport('--offline-copy', changed);
  assert.equal(bad.status, 1);
  assert.equal(bad.report.ok, false);
  assert.equal(bad.report.invariantViolations.spot_trade_event_missing_or_duplicate, 1);
  assert.equal(bad.report.invariantViolations.spot_outbox_gapped_symbols, 1);
  assert.deepEqual(readFileSync(copy), original);
  assert.deepEqual(readFileSync(changed), changedBytes);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    assert.equal(existsSync(copy + suffix), false);
    assert.equal(existsSync(changed + suffix), false);
  }
  const link = join(dir, 'linked.sqlite');
  symlinkSync(copy, link);
  assert.equal(readReport('--offline-copy', link).status, 2);
  assert.deepEqual(readReport('--offline-copy', workPath), {
    status: 2, report: { ok: false, error: 'offline_copy_must_use_delete_journal' },
  });
  const sidecar = copy + '-wal';
  writeFileSync(sidecar, '');
  assert.deepEqual(readReport('--offline-copy', copy), {
    status: 2, report: { ok: false, error: 'offline_copy_has_sidecars' },
  });
  assert.equal(readFileSync(sidecar).length, 0);
  assert.equal(readReport(copy).status, 2);
});
