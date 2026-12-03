import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const sell = { kind: 'place', symbol: market.symbol, side: 'SELL', limitPrice: '10', quantity: '2', tif: 'GTC' } as const;
const buy = { ...sell, side: 'BUY', limitPrice: '12', quantity: '3' } as const;
const databaseUrl = new URL('../src/db/database.ts', import.meta.url).href;
const workerUrl = new URL('../src/exchange/spot-settlement.ts', import.meta.url).href;

for (const boundary of ['before commit', 'after commit'] as const) {
  test('spot settlement recovers exactly once after SIGKILL ' + boundary, (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'veltrix-settlement-crash-'));
    const path = join(directory, 'spot.sqlite');
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const initial = openDatabase(path);
    let sequence: string;
    try {
      const ledger = new SpotLedger(initial);
      const queue = new SpotCommandQueue(initial);
      const worker = new SpotSettlement(initial, market, () => 1000);
      ledger.issueSandbox('alice:BTC', 'alice', 'BTC', '3');
      ledger.issueSandbox('bob:USDT', 'bob', 'USDT', '40');
      queue.enqueue('alice', 'offer', sell);
      worker.processNext();
      sequence = queue.enqueue('bob', 'bid', buy).sequence;
    } finally {
      initial.close();
    }

    // Stop just after the last transactional write, or immediately after commit
    // before the worker can acknowledge success. No production fault hook.
    const script = `
      import { writeSync } from 'node:fs';
      import { openDatabase } from ${JSON.stringify(databaseUrl)};
      import { SpotSettlement } from ${JSON.stringify(workerUrl)};
      const [path, boundary, sequence] = process.argv.slice(1);
      const db = openDatabase(path);
      const worker = new SpotSettlement(db, ${JSON.stringify(market)}, () => 1000);
      const crash = () => {
        writeSync(1, boundary);
        process.kill(process.pid, 'SIGKILL');
      };
      if (boundary === 'before commit') {
        const run = db.run.bind(db);
        db.run = (sql, ...args) => {
          const result = run(sql, ...args);
          if (sql.startsWith('UPDATE exchange_spot_commands SET result') && args[1] === sequence && result.changes === 1) crash();
          return result;
        };
      }
      if (worker.processNext() !== sequence) throw new Error('Unexpected settlement sequence');
      if (boundary === 'after commit') crash();
    `;
    const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', script, path, boundary, sequence],
      { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    assert.equal(child.stdout, boundary);

    const db = openDatabase(path);
    try {
      const queue = new SpotCommandQueue(db);
      const ledger = new SpotLedger(db);
      const worker = new SpotSettlement(db, market, () => 1000);
      const balance = (accountId: string, bucket: 'AVAILABLE' | 'LOCKED', asset: string) => ledger.balance({ accountId, bucket }, asset);
      const trades = () => db.get<{ count: number }>('SELECT COUNT(*) AS count FROM exchange_spot_trades')?.count;
      const replay = queue.enqueue('bob', 'bid', buy);
      const rolledBack = boundary === 'before commit';
      assert.equal(replay.sequence, sequence);
      assert.equal(replay.replayed, true);
      assert.equal(replay.state, rolledBack ? 'PENDING' : 'PROCESSED');
      assert.equal(trades(), rolledBack ? 0 : 1);
      assert.equal(balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'USDT'), rolledBack ? '0' : '0.02');
      assert.equal(balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'BTC'), rolledBack ? '0' : '0.004');
      assert.equal(balance('alice', 'LOCKED', 'BTC'), rolledBack ? '2' : '0');
      assert.equal(balance('bob', 'LOCKED', 'USDT'), rolledBack ? '0' : '12');
      assert.equal(queue.readEvents(market.symbol, '1').length, rolledBack ? 0 : 2);

      assert.equal(worker.processNext(), rolledBack ? sequence : null);
      assert.deepEqual(queue.enqueue('bob', 'bid', buy), {
        sequence, state: 'PROCESSED', replayed: true,
        result: { orderId: sequence, filled: '2', resting: '1', cancelled: '0', reason: 'RESTING' },
      });
      assert.equal(worker.processNext(), null);
      assert.equal(trades(), 1);
      assert.equal(balance('alice', 'AVAILABLE', 'BTC'), '1');
      assert.equal(balance('alice', 'LOCKED', 'BTC'), '0');
      assert.equal(balance('alice', 'AVAILABLE', 'USDT'), '19.98');
      assert.equal(balance('bob', 'AVAILABLE', 'BTC'), '1.996');
      assert.equal(balance('bob', 'AVAILABLE', 'USDT'), '8');
      assert.equal(balance('bob', 'LOCKED', 'USDT'), '12');
      assert.equal(balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'BTC'), '0.004');
      assert.equal(balance(SPOT_FEE_ACCOUNT, 'AVAILABLE', 'USDT'), '0.02');
      assert.deepEqual(queue.readEvents(market.symbol, '1'), [
        { sequence: '2', payload: { kind: 'trade', id: '1', symbol: market.symbol, price: '10', quantity: '2', takerSide: 'BUY', executedAt: 1000 } },
        { sequence: '3', payload: { kind: 'book' } },
      ]);
      assert.deepEqual(worker.snapshot().bids, [{ price: '12', quantity: '1' }]);
      assert.deepEqual(ledger.reconcile(), []);
      assert.deepEqual(checkIntegrity(db, () => 1000, true).violations, []);
    } finally {
      db.close();
    }
  });
}
