import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { reconcile } from '../scripts/spot-reconcile-report.ts';
import { ManualClock } from '../src/common/clock.ts';
import { Database, openDatabase } from '../src/db/database.ts';
import { SandboxFuturesScheduler } from '../src/exchange/futures-scheduler.ts';
import { SandboxFuturesSettlement } from '../src/exchange/futures-settlement.ts';
import type { Checkpoint } from '../src/integrity/financial-event-chain.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { sandboxScopeOpen } from '../src/safety/sandbox-halt.ts';
import { SandboxHaltStore } from '../src/safety/sandbox-halt-store.ts';

async function copyOperatorDb(file: string, target: string): Promise<void> {
  const reader = new DatabaseSync(file, { readOnly: true });
  try { await backup(reader, target); } finally { reader.close(); }
}

test('paired recovery rejects a rolled-back operator archive and resumes synthetic work only after quorum', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'futures-halt-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controlPath = join(dir, 'control.sqlite');
  const ledgerPath = join(dir, 'ledger.sqlite');
  const control = new Database(controlPath);
  const ledger = openDatabase(ledgerPath);
  const clock = new ManualClock(1000);
  const config = { clock: () => clock.now(), releaseQuorum: 2, releaseRoles: 2, minHaltMs: 100, releaseTtlMs: 1000 };
  const chainId = 'synthetic-recovery';
  const store = new SandboxHaltStore(control, chainId, config, () => 0);
  const actor = { id: 'ops-one', role: 'OPERATOR' } as const;
  const risk = { id: 'risk-one', role: 'RISK' } as const;
  const security = { id: 'security-one', role: 'SECURITY' } as const;
  const release = (current: SandboxHaltStore) => current.change(halt => {
    halt.requestRelease(risk, 'TRADING');
    assert.equal(halt.approveRelease(security, 'TRADING'), true);
  });
  const contract = { symbol: 'BTCUSDT-PERP', tickSize: '0.01', lotSize: '1', minPrice: '1',
    maxPrice: '1000', leverage: 5, feePercent: '0.05', quoteScale: 2 };
  const plan = { intervalMs: 1000, ratePercent: '0.1' };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const previous = join(dir, 'older.sqlite');
  const recoveredControlPath = join(dir, 'recovered-control.sqlite');
  const anchorPath = join(dir, 'independent-halt-checkpoint.json');
  let order: string;
  let recoveredLedgerPath: string;
  try {
    store.initialize();
    clock.advance(100);
    store.change(halt => {
      halt.requestRelease(risk, 'DEPOSITS');
      assert.equal(halt.approveRelease(security, 'DEPOSITS'), true);
    });
    release(store);
    await copyOperatorDb(controlPath, previous);

    const worker = new SandboxFuturesSettlement(ledger, contract, { haltSource: store.source() });
    worker.issueSandbox('owner-seed', 'owner', '500');
    order = worker.enqueue('owner', 'pending', { kind: 'place', side: 'BUY', quantity: '1', limitPrice: '100' }).sequence;
    new SandboxFuturesScheduler(ledger, store.source(), clock, plan).tick();
    store.change(halt => { halt.halt(actor, ['TRADING'], 'sandbox restoration drill'); });
    const checkpoint = store.checkpoint({ sign: message => sign(null, message, privateKey) });
    writeFileSync(anchorPath, JSON.stringify(checkpoint), { mode: 0o600 });
    await copyOperatorDb(controlPath, recoveredControlPath);

    const archive = await backupDatabase(ledgerPath, join(dir, 'archives'), 1, new Date('2026-01-01T00:00:00Z'), { includeSha256: true });
    const bytes = readFileSync(archive.file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), archive.sha256);
    recoveredLedgerPath = join(dir, 'recovered-ledger.sqlite');
    writeFileSync(recoveredLedgerPath, bytes, { mode: 0o600 });
    assert.deepEqual(reconcile(recoveredLedgerPath, true).futures, { ok: true, state: 'CHECKED', violations: 0, pending: 1 });
  } finally {
    control.close();
    ledger.close();
  }

  const trusted = () => ({ publicKeyPem, checkpoint: JSON.parse(readFileSync(anchorPath, 'utf8')) as Checkpoint });
  const old = new Database(previous);
  const recoveredControl = new Database(recoveredControlPath);
  const recoveredLedger = openDatabase(recoveredLedgerPath);
  try {
    // The old database would otherwise see TRADING as open. Its chain predates the external anchor.
    assert.equal(sandboxScopeOpen(new SandboxHaltStore(old, chainId, config, () => 0).source(), 'TRADING'), true);
    const rolledBack = new SandboxHaltStore(old, chainId, config, () => 0, trusted);
    assert.throws(() => rolledBack.source()(), /TRUNCATED/);
    const wrongProof = new SandboxHaltStore(recoveredControl, chainId, config, () => 0, () => {
      const anchor = trusted();
      return { ...anchor, checkpoint: { ...anchor.checkpoint, signature: '00'.repeat(64) } };
    });
    assert.throws(() => wrongProof.source()(), /BAD_CHECKPOINT_SIGNATURE/);
    const restored = new SandboxHaltStore(recoveredControl, chainId, config, () => 0, trusted);
    const source = restored.source();
    const worker = new SandboxFuturesSettlement(recoveredLedger, contract, { haltSource: source });
    const scheduler = new SandboxFuturesScheduler(recoveredLedger, source, clock, plan);
    assert.deepEqual(scheduler.tick(), { state: 'PAUSED', reason: 'HALTED' });
    assert.equal(worker.processNext(), null);
    clock.advance(100);
    release(restored);
    assert.equal(worker.processNext(), order);
    assert.deepEqual(worker.reconcile(), []);
  } finally {
    old.close();
    recoveredControl.close();
    recoveredLedger.close();
  }
});
