import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reconcile } from '../scripts/spot-reconcile-report.ts';
import { Decimal } from '../src/common/decimal.ts';
import { Database, openDatabase } from '../src/db/database.ts';
import {
  SPOT_WITHDRAWAL_FEE, SPOT_WITHDRAWAL_PAYOUT, SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_SETTLE_PREFIX, SpotLedger,
} from '../src/exchange/spot-ledger.ts';
import { SandboxSpotWithdrawalDispatch } from '../src/funding/sandbox-spot-withdrawal-dispatch.ts';
import { SandboxWithdrawalEvidenceReader, SandboxWithdrawalSimulator } from '../src/funding/sandbox-withdrawal-simulator.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';
import {
  allowDestination, approve, gross, operationId, prepareLab, primaryOperator, reviewOperator, rules, wallet,
} from './fixtures/spot-withdrawal-dispatch-child.ts';

const balance = (ledger: SpotLedger, accountId: string) => ledger.balance({ accountId, bucket: 'AVAILABLE' }, 'BTC');
const settlementRows = (db: ReturnType<typeof openDatabase>, id = operationId) =>
  db.all<{ amount: string }>('SELECT amount FROM exchange_spot_journal WHERE reference = ? ORDER BY line', SPOT_WITHDRAWAL_SETTLE_PREFIX + id)
    .map(row => row.amount);

test('fresh dispatch pays once and atomically posts exact payout and fee after finality', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'spot-withdrawal-send-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { db, dispatch, simulator, permit } = prepareLab(join(directory, 'lab'));
  try {
    const ledger = new SpotLedger(db);
    dispatch.recordApproval(permit, primaryOperator);
    assert.throws(() => dispatch.recordReview(permit, primaryOperator), /independent approval/);
    assert.equal(dispatch.admit(wallet, permit, rules), null, 'one operator cannot reserve funds');
    assert.equal(dispatch.send(operationId), null);
    dispatch.recordReview(permit, reviewOperator);
    assert.equal(dispatch.admit(wallet, permit, rules), null, 'the destination must be approved independently');
    assert.equal(dispatch.send(operationId), null);
    allowDestination(dispatch, permit);
    assert.equal(dispatch.admit(wallet, permit, { ...rules, globalDailyLimit: Decimal.ZERO }), null, 'the shared limit blocks a reserve');
    assert.equal(dispatch.send(operationId), null);
    const denied = { ...permit, operationId: 'offline-dispatch-denied' };
    dispatch.recordApproval(denied, primaryOperator);
    dispatch.recordReview({ ...denied, decision: 'DENY' }, reviewOperator);
    assert.equal(dispatch.admit(wallet, denied, rules), null);
    assert.equal(dispatch.send(denied.operationId), null);
    assert.equal(simulator.lookup(operationId), null);
    assert.equal(simulator.lookup(denied.operationId), null);
    assert.equal(balance(ledger, wallet), '1');
    assert.equal(balance(ledger, SPOT_WITHDRAWAL_RESERVE), '0');

    assert.equal(dispatch.admit(wallet, permit, rules)?.status, 'HELD');
    assert.equal(dispatch.send(operationId), 'BROADCAST');
    const proof = simulator.lookup(operationId);
    assert.ok(proof);
    assert.equal(proof?.net, '0.249500000000000001');
    assert.deepEqual(simulator.accept(proof), { txId: proof.txId });
    assert.throws(() => simulator.accept({ ...proof, wallet: 'different-wallet' }), /conflicts with the original/);
    assert.equal(dispatch.send(operationId), 'BROADCAST');
    assert.deepEqual(simulator.lookup(operationId), proof);
    simulator.confirm(operationId, 1);
    assert.equal(dispatch.review(operationId), 'BROADCAST');
    assert.equal(balance(ledger, SPOT_WITHDRAWAL_RESERVE), gross);
    assert.deepEqual(settlementRows(db), []);
    simulator.confirm(operationId, 2);
    simulator.confirm(operationId, 1);
    assert.equal(simulator.lookup(operationId)?.confirmations, 2);
    const altered = new Database(join(directory, 'lab', 'simulator.sqlite'));
    try {
      const substitute = 'sbxout-' + (proof.txId.endsWith('f') ? 'e' : 'f').repeat(32);
      altered.run('UPDATE simulator_acceptance SET tx_id = ? WHERE operation_id = ?', substitute, operationId);
      assert.equal(dispatch.review(operationId), 'BROADCAST');
      assert.equal(balance(ledger, SPOT_WITHDRAWAL_RESERVE), gross);
      assert.deepEqual(settlementRows(db), []);
      altered.run('UPDATE simulator_acceptance SET tx_id = ? WHERE operation_id = ?', proof.txId, operationId);
    } finally { altered.close(); }
    db.exec(`CREATE TEMP TRIGGER fail_settlement BEFORE INSERT ON exchange_spot_journal
      BEGIN SELECT RAISE(ABORT, 'fixture settlement failed'); END`);
    assert.throws(() => dispatch.review(operationId), /fixture settlement failed/);
    assert.equal(dispatch.status(operationId), 'BROADCAST');
    assert.equal(balance(ledger, SPOT_WITHDRAWAL_RESERVE), gross);
    db.exec('DROP TRIGGER fail_settlement');
    assert.equal(dispatch.review(operationId), 'COMPLETED');
    assert.equal(dispatch.review(operationId), 'COMPLETED');
    assert.deepEqual(settlementRows(db), ['0.249500000000000001', '0.0005']);
    assert.deepEqual([wallet, SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_PAYOUT, SPOT_WITHDRAWAL_FEE].map(id => balance(ledger, id)),
      ['0.749999999999999999', '0', '0.249500000000000001', '0.0005']);
    assert.throws(() => ledger.issueSandbox('manual', SPOT_WITHDRAWAL_PAYOUT, 'BTC', '1'), /held operation/);

    const noFee = { ...permit, operationId: 'offline-dispatch-zero-fee', gross: '0.25' };
    approve(dispatch, noFee);
    assert.equal(dispatch.admit(wallet, noFee, { ...rules, fee: Decimal.ZERO })?.status, 'HELD');
    assert.equal(dispatch.send(noFee.operationId), 'BROADCAST');
    simulator.confirm(noFee.operationId, 2);
    assert.equal(dispatch.review(noFee.operationId), 'COMPLETED');
    assert.deepEqual(settlementRows(db, noFee.operationId), ['0.25']);

    const backup = await backupDatabase(db.path, join(directory, 'backups'));
    assert.equal(verifyBackup(backup.file, { requireSpot: true }).integrity, 'ok');
    assert.equal(reconcile(backup.file).ok, true);
    db.run('DELETE FROM exchange_spot_withdrawal_dispatch WHERE operation_id = ?', operationId);
    const broken = await backupDatabase(db.path, join(directory, 'broken'));
    const report = reconcile(broken.file);
    assert.equal(report.ok, false);
    assert.equal(report.invariantViolations.spot_journal_vs_balance, 0);
    assert.equal(report.invariantViolations.spot_withdrawals_vs_journal, 2);
  } finally { db.close(); simulator.close(); }
});

test('an uncertain send with no durable acceptance is quarantined without retransmission or release', t => {
  const directory = mkdtempSync(join(tmpdir(), 'spot-withdrawal-ambiguous-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { db, dispatch, simulator, permit } = prepareLab(join(directory, 'lab'));
  try {
    allowDestination(dispatch, permit);
    approve(dispatch, permit);
    assert.equal(dispatch.admit(wallet, permit, rules)?.status, 'HELD');
    let attempts = 0;
    simulator.accept = () => { attempts++; throw new Error('acknowledgement lost'); };
    assert.equal(dispatch.send(operationId), 'BROADCAST_UNKNOWN');
    assert.equal(dispatch.send(operationId), 'BROADCAST_UNKNOWN');
    assert.equal(dispatch.review(operationId), 'BROADCAST_UNKNOWN');
    assert.equal(attempts, 1);
    assert.equal(simulator.lookup(operationId), null);
    assert.equal(balance(new SpotLedger(db), SPOT_WITHDRAWAL_RESERVE), gross);
    assert.deepEqual(settlementRows(db), []);
  } finally { db.close(); simulator.close(); }
});

test('restart and pre-claim restore settle once from paired durable evidence after sender death', { timeout: 20_000 }, t => {
  const directory = mkdtempSync(join(tmpdir(), 'spot-withdrawal-sender-death-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = fileURLToPath(new URL('./fixtures/spot-withdrawal-dispatch-child.ts', import.meta.url));
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', fixture, 'accept-then-die', directory],
    { timeout: 15_000, encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', child.stderr);

  const lab = join(directory, 'lab');
  const evidence = new SandboxWithdrawalEvidenceReader(join(lab, 'simulator.sqlite'));
  t.after(() => evidence.close());
  const substituteFile = join(directory, 'substitute.sqlite');
  const substitute = new SandboxWithdrawalSimulator(substituteFile, 2);
  try {
    const acceptance = evidence.lookup(operationId);
    assert.ok(acceptance);
    substitute.accept(acceptance);
    substitute.confirm(operationId, 2);
  } finally { substitute.close(); }
  const wrongEvidence = new SandboxWithdrawalEvidenceReader(substituteFile);
  t.after(() => wrongEvidence.close());
  assert.throws(() => SandboxSpotWithdrawalDispatch.createLab(lab, 2), { code: 'EEXIST' });
  for (const [file, initial] of [[join(lab, 'spot.sqlite'), 'BROADCAST_UNKNOWN'], [join(directory, 'held.sqlite'), 'HELD']] as const) {
    const db = openDatabase(file);
    try {
      const ledger = new SpotLedger(db);
      const isolated = SandboxSpotWithdrawalDispatch.reviewCopy(db, null);
      assert.equal(isolated.review(operationId), initial);
      assert.throws(() => isolated.send(operationId), /review-only/);
      assert.equal(balance(ledger, SPOT_WITHDRAWAL_RESERVE), gross);
      assert.equal(SandboxSpotWithdrawalDispatch.reviewCopy(db, wrongEvidence).review(operationId), initial);
      const restored = SandboxSpotWithdrawalDispatch.reviewCopy(db, evidence);
      assert.throws(() => restored.send(operationId), /review-only/);
      assert.equal(restored.review(operationId), 'COMPLETED');
      assert.equal(restored.review(operationId), 'COMPLETED');
      assert.deepEqual(settlementRows(db), ['0.249500000000000001', '0.0005']);
      assert.deepEqual(ledger.reconcile(), []);
    } finally { db.close(); }
  }
  const early = openDatabase(join(directory, 'approved.sqlite'));
  try {
    const restored = SandboxSpotWithdrawalDispatch.reviewCopy(early, evidence);
    assert.equal(restored.review(operationId), null);
    const permit = evidence.lookup(operationId)!;
    const approval = { ...permit, decision: 'ALLOW', expiresAtMs: 2000 };
    assert.throws(() => restored.recordApproval(approval, primaryOperator), /review-only/);
    assert.throws(() => restored.recordReview(approval, reviewOperator), /review-only/);
    assert.throws(() => allowDestination(restored, approval), /review-only/);
    assert.throws(() => restored.admit(wallet, permit, rules), /review-only/);
    assert.throws(() => restored.send(operationId), /review-only/);
    assert.equal(balance(new SpotLedger(early), wallet), '1');
  } finally { early.close(); }
});
