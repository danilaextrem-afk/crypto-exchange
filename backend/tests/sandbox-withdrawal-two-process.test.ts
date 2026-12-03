// Offline crash fixture: the app's committed send intent and the simulator's acceptance
// journal live in separate files. Only the sender can create an acceptance record.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Decimal } from '../src/common/decimal.ts';
import { Database } from '../src/db/database.ts';
import { applyEffects, broadcastWithdrawal, requestWithdrawal, reviewUnknownWithdrawal } from '../src/funding/processing.ts';
import type { LedgerEffect, WithdrawalOperation } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

const D = Decimal.parse;
const id = 'offline-crash-withdrawal';
type Stored = Omit<WithdrawalOperation, 'amount' | 'fee'> & { amount: string; fee: string };

function send(dir: string) {
  const app = new Database(join(dir, 'app.sqlite'));
  const journal = new Database(join(dir, 'simulator.sqlite'));
  app.exec('CREATE TABLE intent (id TEXT PRIMARY KEY, state TEXT NOT NULL); CREATE TABLE effects (kind TEXT PRIMARY KEY, amount TEXT NOT NULL, fee TEXT)');
  journal.exec('CREATE TABLE acceptance (id TEXT PRIMARY KEY, tx TEXT UNIQUE NOT NULL, asset TEXT NOT NULL, address TEXT NOT NULL, amount TEXT NOT NULL, confirmations INTEGER NOT NULL)');
  const chain = new SandboxChain(2);
  const held = requestWithdrawal({ operationId: id, asset: 'BTC', address: chain.newAddress('BTC', id),
    amount: D('0.25000001'), freeBalance: D('1') },
  { minAmount: D('0.001'), maxAmount: D('1'), dailyRemaining: D('1'), fee: D('0.0005') }, chain);
  assert.equal(held.operation.status, 'HELD');
  assert.deepEqual(held.effects.map(e => e.kind), ['HOLD']);
  app.transaction(() => {
    // Presence in intent means a send may already have happened. Never dispatch from it on restart.
    app.run('INSERT INTO intent VALUES (?, ?)', id, JSON.stringify(held.operation));
    app.run('INSERT INTO effects VALUES (?, ?, NULL)', 'HOLD', held.effects[0]!.amount.toString());
  });
  broadcastWithdrawal(held.operation, { broadcast: (...args) => {
    const result = chain.broadcast(...args);
    chain.mine(2);
    const proof = chain.getBroadcastAssociation(args[0])!;
    const observation = chain.getTransfer(proof.txId)!;
    assert.equal(proof.txId, result.txId);
    assert.ok(observation.canonical);
    journal.run('INSERT INTO acceptance VALUES (?, ?, ?, ?, ?, ?)', proof.operationId, proof.txId,
      observation.asset, observation.address, observation.amount.toString(), observation.confirmations);
    process.kill(process.pid, 'SIGKILL');
    throw new Error('sender survived the crash boundary');
  } });
  throw new Error('unexpected return from sender');
}

function recover(dir: string) {
  const app = new Database(join(dir, 'app.sqlite'));
  const journal = new Database(join(dir, 'simulator.sqlite'));
  journal.exec('PRAGMA query_only = ON');
  try {
    const read = (): WithdrawalOperation => {
      const raw: Stored = JSON.parse(app.get<{ state: string }>('SELECT state FROM intent WHERE id = ?', id)!.state);
      return { ...raw, amount: D(raw.amount), fee: D(raw.fee) };
    };
    function balances() {
      const effects = app.all<{ kind: string; amount: string; fee: string | null }>('SELECT * FROM effects ORDER BY rowid')
        .map((row): LedgerEffect => {
          const amount = D(row.amount);
          if (row.kind === 'HOLD') return { kind: 'HOLD', asset: 'BTC', amount };
          assert.equal(row.kind, 'SETTLE');
          return { kind: 'SETTLE', asset: 'BTC', amount, fee: D(row.fee!) };
        });
      const { free, held, paidOut, fees } = applyEffects({ free: D('1'), held: D('0') }, effects);
      return [free, held, paidOut, fees].map(v => v.toString());
    }
    const initial = read();
    assert.equal(initial.status, 'HELD');
    assert.equal(initial.txId, null);
    const heldBalances = ['0.74999999', '0.25000001', '0', '0'];
    assert.deepEqual(balances(), heldBalances);
    const reviewer = {
      sandbox: true, finality: 2,
      getBroadcastAssociation(operationId: string) {
        return journal.get<{ operationId: string; txId: string }>('SELECT id AS operationId, tx AS txId FROM acceptance WHERE id = ?', operationId) ?? null;
      },
      getTransfer(txId: string) {
        const row = journal.get<{ txId: string; asset: string; address: string; amount: string; confirmations: number }>(
          'SELECT tx AS txId, asset, address, amount, confirmations FROM acceptance WHERE tx = ?', txId);
        return row ? { ...row, canonical: true, amount: D(row.amount) } : null;
      },
    };
    // Fixture recovery policy: the committed intent is ambiguous until the simulator supplies proof.
    app.run('UPDATE intent SET state = ? WHERE id = ?', JSON.stringify({ ...initial, status: 'BROADCAST_UNKNOWN' }), id);
    const unavailable = reviewUnknownWithdrawal(read(), { ...reviewer, getBroadcastAssociation: () => null });
    assert.equal(unavailable.operation.status, 'BROADCAST_UNKNOWN');
    assert.deepEqual(unavailable.effects, []);
    assert.deepEqual(balances(), heldBalances);
    const settle = () => app.transaction(() => {
      const step = reviewUnknownWithdrawal(read(), reviewer);
      app.run('UPDATE intent SET state = ? WHERE id = ?', JSON.stringify(step.operation), id);
      for (const effect of step.effects) {
        assert.equal(effect.kind, 'SETTLE');
        app.run('INSERT INTO effects VALUES (?, ?, ?)', effect.kind, effect.amount.toString(), effect.fee.toString());
      }
      return step.effects.length;
    });
    app.exec("CREATE TEMP TRIGGER interrupt_settle BEFORE INSERT ON effects BEGIN SELECT RAISE(ABORT, 'fixture interrupt'); END");
    assert.throws(settle, /fixture interrupt/);
    assert.equal(read().status, 'BROADCAST_UNKNOWN');
    assert.deepEqual(balances(), heldBalances);
    app.exec('DROP TRIGGER interrupt_settle');
    assert.equal(settle(), 1);
    assert.equal(settle(), 0);
    assert.equal(read().status, 'COMPLETED');
    assert.equal(read().txId, reviewer.getBroadcastAssociation(id)!.txId);
    assert.deepEqual(balances(), ['0.74999999', '0', '0.24950001', '0.0005']);
    assert.equal(journal.get<{ n: number }>('SELECT COUNT(*) AS n FROM acceptance')!.n, 1);
  } finally {
    app.close();
    journal.close();
  }
}

const [mode, directory] = process.argv.slice(2);
if (mode === 'send' && directory) send(directory);
else if (mode === 'recover' && directory) recover(directory);
else test('a fresh process settles once from durable simulator evidence after the sender dies before acknowledgement', t => {
  const dir = mkdtempSync(join(tmpdir(), 'veltrix-two-process-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (phase: string) => spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(import.meta.url), phase, dir],
    { encoding: 'utf8', timeout: 15000 });
  const sender = run('send');
  assert.ifError(sender.error);
  assert.equal(sender.signal, 'SIGKILL', sender.stderr);
  const recovery = run('recover');
  assert.ifError(recovery.error);
  assert.equal(recovery.status, 0, recovery.stderr);
});
