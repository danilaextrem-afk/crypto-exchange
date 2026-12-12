import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
  const copy = new DatabaseSync(target);
  try { copy.exec('PRAGMA journal_mode = DELETE'); } finally { copy.close(); }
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
  const previousAnchorPath = join(dir, 'previous-checkpoint.json');
  const publicKeyPath = join(dir, 'operator.pem');
  writeFileSync(publicKeyPath, publicKeyPem);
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
    writeFileSync(previousAnchorPath, JSON.stringify(store.checkpoint({ sign: message => sign(null, message, privateKey) })));

    const worker = new SandboxFuturesSettlement(ledger, contract, { haltSource: store.source() });
    worker.issueSandbox('owner-seed', 'owner', '500');
    order = worker.enqueue('owner', 'pending', { kind: 'place', side: 'BUY', quantity: '1', limitPrice: '100' }).sequence;
    new SandboxFuturesScheduler(ledger, store.source(), clock, plan).tick();
    store.change(halt => { halt.halt(actor, ['TRADING', 'DEPOSITS'], 'sandbox restoration drill'); });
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

  const preflight = fileURLToPath(new URL('../scripts/sandbox-paired-restore-preflight.ts', import.meta.url));
  const run = (status: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', preflight, ...args],
      { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /ops-one|risk-one|sandbox restoration drill|\.sqlite/);
    return JSON.parse(result.stdout);
  };
  const prepared = run(0, 'prepare', recoveredLedgerPath, recoveredControlPath, anchorPath, publicKeyPath);
  const seal = (bundle: typeof prepared, target: string) => {
    const signature = sign(null, Buffer.from(bundle.signingMessageBase64, 'base64'), privateKey).toString('hex');
    writeFileSync(target, JSON.stringify({ manifest: bundle.manifest, signature }));
  };
  const sealed = join(dir, 'sealed.json');
  seal(prepared, sealed);
  const verify = (status: number, trading = recoveredLedgerPath, operator = recoveredControlPath,
    manifest = sealed, pin = prepared.manifestSha256) =>
    run(status, 'verify', trading, operator, manifest, publicKeyPath, pin);

  const transferFile = join(dir, 'transfer-manifest.json');
  writeFileSync(transferFile, '[]');
  const transferPin = createHash('sha256').update('[]').digest('hex');
  const suffix = ['--transfer-manifest', transferFile, '--manifest-sha256', transferPin];
  assert.deepEqual(run(0, 'prepare', recoveredLedgerPath, recoveredControlPath, anchorPath, publicKeyPath, ...suffix), prepared);
  const verifyWithEvidence = ['verify', recoveredLedgerPath, recoveredControlPath, sealed, publicKeyPath, prepared.manifestSha256, ...suffix];
  assert.equal(run(0, ...verifyWithEvidence).decision, 'GO');
  writeFileSync(transferFile, '[ ]');
  assert.equal(run(1, ...verifyWithEvidence).decision, 'NO-GO');

  const archiveBefore = [readFileSync(recoveredLedgerPath), readFileSync(recoveredControlPath)];
  assert.deepEqual(verify(0), { decision: 'GO', manifestSha256: prepared.manifestSha256, haltSequence: prepared.manifest.haltCheckpoint.seq });
  assert.deepEqual(verify(1, recoveredLedgerPath, previous), { decision: 'NO-GO', reason: 'ARCHIVE_DIGEST_MISMATCH' });
  assert.deepEqual(verify(1, recoveredControlPath, recoveredLedgerPath), { decision: 'NO-GO', reason: 'ARCHIVE_DIGEST_MISMATCH' });
  assert.deepEqual(run(1, 'prepare', recoveredLedgerPath, previous, previousAnchorPath, publicKeyPath),
    { decision: 'NO-GO', reason: 'CONTROL_NOT_QUIESCENT' });
  const changedLedger = join(dir, 'changed-ledger.sqlite');
  writeFileSync(changedLedger, archiveBefore[0]!);
  const editable = new DatabaseSync(changedLedger);
  try { editable.exec('PRAGMA user_version = 1'); } finally { editable.close(); }
  assert.equal(verify(1, changedLedger).reason, 'ARCHIVE_DIGEST_MISMATCH');
  const otherPair = run(0, 'prepare', changedLedger, recoveredControlPath, anchorPath, publicKeyPath);
  const otherManifest = join(dir, 'other-sealed.json');
  seal(otherPair, otherManifest);
  assert.equal(verify(0, changedLedger, recoveredControlPath, otherManifest, otherPair.manifestSha256).decision, 'GO');
  assert.equal(verify(1, changedLedger, recoveredControlPath, otherManifest).reason, 'MANIFEST_PIN_MISMATCH');
  const invalidSeal = join(dir, 'invalid-seal.json');
  writeFileSync(invalidSeal, JSON.stringify({ manifest: prepared.manifest, signature: '00'.repeat(64) }));
  assert.equal(verify(1, recoveredLedgerPath, recoveredControlPath, invalidSeal).reason, 'INVALID_MANIFEST_SIGNATURE');
  assert.deepEqual([readFileSync(recoveredLedgerPath), readFileSync(recoveredControlPath)], archiveBefore);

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
