// Test-only rehearsal. Both paths are fixed children of a new private directory per case.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '1', quantityStep: '1', minNotional: '1' };
const cli = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));

for (const mismatch of [false, true]) {
  test('offline rehearsal ' + (mismatch ? 'stops before copy on accounting NO-GO' : 'drains a GO copy exactly once'), t => {
    const dir = mkdtempSync(join(tmpdir(), 'spot-rehearsal-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const snapshot = join(dir, 'snapshot.sqlite');
    const destination = join(dir, 'rehearsal.sqlite');
    const bid = { kind: 'place', symbol: market.symbol, side: 'BUY', limitPrice: '10', quantity: '1', tif: 'IOC' } as const;
    const seed = openDatabase(snapshot);
    let maker: string;
    let taker: string;
    try {
      const ledger = new SpotLedger(seed);
      ledger.issueSandbox('maker-seed', 'maker', 'BTC', '1');
      ledger.issueSandbox('taker-seed', 'taker', 'USDT', '10');
      const queue = new SpotCommandQueue(seed);
      maker = queue.enqueue('maker', 'ask', { ...bid, side: 'SELL', tif: 'POST_ONLY' }).sequence;
      assert.equal(new SpotSettlement(seed, market).processNext(), maker);
      taker = queue.enqueue('taker', 'bid', bid).sequence;
      if (mismatch) seed.run("UPDATE exchange_spot_balances SET amount = '11' WHERE account_id = 'taker' AND asset = 'USDT'");
      seed.exec('PRAGMA journal_mode = DELETE');
    } finally { seed.close(); }

    const bytes = readFileSync(snapshot);
    const preflight = spawnSync(process.execPath, ['--experimental-strip-types', cli, '--offline-copy', snapshot],
      { encoding: 'utf8', timeout: 15000 });
    assert.ifError(preflight.error);
    const report = JSON.parse(preflight.stdout);
    assert.deepEqual(readFileSync(snapshot), bytes);
    assert.deepEqual(readdirSync(dir), ['snapshot.sqlite']);

    if (preflight.status === 0 && report.decision === 'GO') {
      copyFileSync(snapshot, destination, constants.COPYFILE_EXCL);
      assert.deepEqual(readFileSync(destination), bytes);
      const drain = openDatabase(destination);
      try {
        assert.equal(new SpotCommandQueue(drain).get('taker', taker)?.state, 'PENDING');
        assert.equal(new SpotSettlement(drain, market).processNext(), taker);
      } finally { drain.close(); }
    }
    if (mismatch) {
      assert.equal(preflight.status, 1);
      assert.equal(report.decision, 'NO-GO');
      assert.equal(report.accounting.invariantViolations.spot_journal_vs_balance, 1);
      assert.equal(existsSync(destination), false);
    } else {
      assert.equal(preflight.status, 0, preflight.stderr);
      assert.equal(report.queue.pending, 1);
      assert.equal(report.accounting.checked.trades, 0);
      const reopened = openDatabase(destination);
      try {
        const replay = new SpotCommandQueue(reopened).enqueue('taker', 'bid', bid);
        assert.equal(replay.sequence, taker);
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.result, { orderId: taker, filled: '1', resting: '0', cancelled: '0', reason: 'COMPLETE' });
        assert.equal(new SpotSettlement(reopened, market).processNext(), null);
        const trades = reopened.all('SELECT CAST(maker_seq AS TEXT) AS maker, CAST(taker_seq AS TEXT) AS taker, price, quantity FROM exchange_spot_trades');
        assert.deepEqual(trades.map(row => ({ ...row })), [{ maker, taker, price: '10', quantity: '1' }]);
        assert.deepEqual(new SpotLedger(reopened).reconcile(), []);
        assert.deepEqual(checkIntegrity(reopened, Date.now, true).violations, []);
      } finally { reopened.close(); }
    }
    assert.deepEqual(readFileSync(snapshot), bytes);
    assert.deepEqual(readdirSync(dir).sort(), mismatch ? ['snapshot.sqlite'] : ['rehearsal.sqlite', 'snapshot.sqlite']);
  });
}
