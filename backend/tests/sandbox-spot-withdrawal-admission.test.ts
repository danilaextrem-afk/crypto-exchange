import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { reconcile } from '../scripts/spot-reconcile-report.ts';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_WITHDRAWAL_HOLD_PREFIX, SPOT_WITHDRAWAL_RESERVE, SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';
import { SandboxSpotWithdrawals } from '../src/funding/sandbox-spot-withdrawals.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';

const D = Decimal.parse;
const wallet = 'synthetic-wallet';
const available = { accountId: wallet, bucket: 'AVAILABLE' } as const;
const reserve = { accountId: SPOT_WITHDRAWAL_RESERVE, bucket: 'AVAILABLE' } as const;
const orderLock = { accountId: wallet, bucket: 'LOCKED' } as const;
const rules = { minAmount: D('0.01'), maxAmount: D('3'), dailyLimit: D('3'), globalDailyLimit: D('3'), fee: D('0.0005') };
const approval = (chain: SandboxChain) => ({
  operationId: 'offline-hold-01', asset: 'BTC', address: chain.newAddress('BTC', 'recipient'),
  gross: '0.250000000000000001', wallet, decision: 'ALLOW', expiresAtMs: 2000,
});

const run = promisify(execFile);
const child = fileURLToPath(new URL('./fixtures/spot-withdrawal-admission-child.ts', import.meta.url));

function runAdmissionChild(directory: string, role: 'holder' | 'contender', permit: ReturnType<typeof approval>, limits: typeof rules) {
  return run(process.execPath, ['--experimental-strip-types', '--no-warnings', child, directory, role,
    JSON.stringify(permit), permit.wallet, JSON.stringify(limits)], { timeout: 15_000 });
}

function allowDestination(service: SandboxSpotWithdrawals, permit: ReturnType<typeof approval>) {
  service.recordDestinationDecision({
    wallet: permit.wallet, asset: permit.asset, address: permit.address,
    sequence: 1, decision: 'ALLOW', startsAtMs: 0, expiresAtMs: 172_800_000,
  });
}

const primaryOperator = 'offline-operator-a';
const reviewOperator = 'offline-operator-b';

function approve(service: SandboxSpotWithdrawals, permit: ReturnType<typeof approval>) {
  service.recordApproval(permit, primaryOperator);
  service.recordReview(permit, reviewOperator);
}

test('one approved intent can reserve once and an exact replay receives the recorded hold', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  let now = 1999;
  const service = new SandboxSpotWithdrawals(db, chain, () => now);
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  const permit = approval(chain);
  assert.equal(service.admit(wallet, permit, rules), null);
  allowDestination(service, permit);
  approve(service, permit);
  approve(service, permit);
  const denied = { ...permit, operationId: 'offline-denied', decision: 'DENY' };
  service.recordApproval(denied, primaryOperator);
  assert.equal(service.admit(wallet, denied, rules), null);
  assert.throws(() => service.recordApproval({ ...denied, decision: 'ALLOW' }, primaryOperator), /approval conflict/);
  for (const clock of [2000, NaN, -1]) {
    now = clock;
    assert.equal(service.admit(wallet, permit, rules), null);
  }
  now = 1999;
  assert.equal(service.admit('different-wallet', permit, rules), null);
  const changes = [
    { operationId: 'unknown-approval' }, { asset: 'USDT' },
    { address: chain.newAddress('BTC', 'other') }, { gross: '0.250000000000000002' },
  ];
  for (const change of changes) assert.equal(service.admit(wallet, { ...permit, ...change }, rules), null);
  assert.equal(ledger.balance(available, 'BTC'), '1');
  assert.equal(ledger.balance(reserve, 'BTC'), '0');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawals')?.n, 0);

  const held = service.admit(wallet, permit, rules);
  assert.deepEqual(held, {
    operationId: permit.operationId, asset: 'BTC', address: permit.address,
    wallet, gross: permit.gross, fee: '0.0005', status: 'HELD',
  });
  now = 5000;
  assert.deepEqual(service.admit(wallet, { ...permit, gross: permit.gross + '0' }, { ...rules, fee: D('0.02') }), held);
  for (const change of changes) assert.equal(service.admit(wallet, { ...permit, ...change }, rules), null);
  assert.equal(service.admit('different-wallet', permit, rules), null);
  assert.equal(ledger.balance(available, 'BTC'), '0.749999999999999999');
  assert.equal(ledger.balance(reserve, 'BTC'), permit.gross);
  assert.equal(ledger.balance(orderLock, 'BTC'), '0');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawals')?.n, 1);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_journal')?.n, 2);
  assert.deepEqual(ledger.reconcile(), []);
});

test('an exact withdrawal approval cannot reserve to an unlisted destination', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  const ledger = new SpotLedger(db);
  const service = new SandboxSpotWithdrawals(db, chain, () => 1);
  const permit = approval(chain);
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  approve(service, permit);
  assert.equal(service.admit(wallet, permit, rules), null);
  assert.equal(ledger.balance(available, 'BTC'), '1');
});

test('destination policy binds the wallet and asset, and enforces validity and revocation', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  let now = 9;
  const service = new SandboxSpotWithdrawals(db, chain, () => now);
  const ledger = new SpotLedger(db);
  const first = approval(chain);
  const second = { ...first, operationId: 'offline-hold-02' };
  const entry = {
    wallet, asset: first.asset, address: first.address, sequence: 1,
    decision: 'ALLOW' as const, startsAtMs: 10, expiresAtMs: 20,
  };
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  for (const permit of [first, second]) approve(service, permit);
  service.recordDestinationDecision({ ...entry, wallet: 'different-wallet', startsAtMs: 0 });
  service.recordDestinationDecision({ ...entry, asset: 'USDT', startsAtMs: 0 });
  assert.equal(service.admit(wallet, first, rules), null);

  service.recordDestinationDecision(entry);
  service.recordDestinationDecision(entry);
  assert.throws(() => service.recordDestinationDecision({ ...entry, expiresAtMs: 21 }), /decision conflict/);
  assert.equal(service.admit(wallet, first, rules), null);
  now = 10;
  assert.equal(service.admit(wallet, first, rules)?.status, 'HELD');
  now = 20;
  assert.equal(service.admit(wallet, second, rules), null);

  const renewed = { ...entry, sequence: 2, startsAtMs: 20, expiresAtMs: 30 };
  service.recordDestinationDecision(renewed);
  service.recordDestinationDecision({ ...renewed, sequence: 3, decision: 'DENY', startsAtMs: 25 });
  assert.throws(() => service.recordDestinationDecision(renewed), /decision conflict/);
  assert.equal(service.admit(wallet, second, rules), null, 'revocation takes effect immediately');
  assert.equal(service.admit(wallet, first, rules)?.status, 'HELD');
  service.recordDestinationDecision({ ...renewed, sequence: 4 });
  assert.equal(service.admit(wallet, second, rules)?.status, 'HELD');
  assert.equal(ledger.balance(reserve, 'BTC'), '0.500000000000000002');
  assert.deepEqual(ledger.reconcile(), []);
});

test('a single operator approval cannot reserve funds for a listed destination', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  const ledger = new SpotLedger(db);
  const service = new SandboxSpotWithdrawals(db, chain, () => 1);
  const permit = approval(chain);
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  allowDestination(service, permit);
  service.recordApproval(permit, primaryOperator);
  assert.equal(service.admit(wallet, permit, rules), null);
  assert.equal(ledger.balance(available, 'BTC'), '1');
});

test('a second decision binds the original intent and uses a distinct operator', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  let now = 9;
  const service = new SandboxSpotWithdrawals(db, chain, () => now);
  const ledger = new SpotLedger(db);
  const permit = approval(chain);
  const expiredReview = { ...permit, operationId: 'offline-hold-expired' };
  const deniedReview = { ...permit, operationId: 'offline-hold-denied' };
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  allowDestination(service, permit);
  for (const intent of [permit, expiredReview, deniedReview]) service.recordApproval(intent, primaryOperator);

  assert.throws(() => service.recordReview(permit, primaryOperator), /independent approval/);
  assert.throws(() => service.recordReview(permit, primaryOperator + "\n"), /Invalid sandbox withdrawal review/);
  assert.throws(() => service.recordReview({ ...permit, gross: '0.25' }, reviewOperator), /independent approval/);
  assert.throws(() => service.recordReview({ ...permit, address: chain.newAddress('BTC', 'other') }, reviewOperator), /independent approval/);
  service.recordReview({ ...expiredReview, expiresAtMs: 9 }, reviewOperator);
  service.recordReview({ ...deniedReview, decision: 'DENY' }, reviewOperator);
  assert.equal(service.admit(wallet, expiredReview, rules), null, 'review expiry is exclusive');
  assert.equal(service.admit(wallet, deniedReview, rules), null);
  assert.throws(() => service.recordReview(deniedReview, reviewOperator), /review conflict/);

  const review = { ...permit, expiresAtMs: 10 };
  service.recordReview(review, reviewOperator);
  service.recordReview(review, reviewOperator);
  assert.equal(service.admit(wallet, permit, rules)?.status, 'HELD');
  now = 10;
  assert.equal(service.admit(wallet, permit, rules)?.status, 'HELD', 'a replay only reads an existing hold');
  assert.equal(ledger.balance(reserve, 'BTC'), permit.gross);
  assert.deepEqual(ledger.reconcile(), []);
});

test('an aborted reservation restores the approval, operation and exact balance', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const chain = new SandboxChain();
  const service = new SandboxSpotWithdrawals(db, chain, () => 1);
  const ledger = new SpotLedger(db);
  const permit = approval(chain);
  allowDestination(service, permit);
  approve(service, permit);
  ledger.issueSandbox('seed', wallet, 'BTC', '1');
  assert.throws(() => ledger.reserveSandboxWithdrawal(permit.operationId), /admitted wallet operation/);
  assert.throws(() => ledger.issueSandbox('seed', reserve.accountId, 'BTC', '1'), /require a held operation/);
  assert.throws(() => ledger.postBatch('manual', [{ asset: 'BTC', from: available, to: reserve, amount: '1' }]), /require a held operation/);
  assert.throws(() => ledger.postBatch(SPOT_WITHDRAWAL_HOLD_PREFIX + permit.operationId,
    [{ asset: 'BTC', from: available, to: orderLock, amount: '1' }]), /require a held operation/);
  db.exec(`CREATE TEMP TRIGGER abort_hold BEFORE INSERT ON exchange_spot_journal
    BEGIN SELECT RAISE(ABORT, 'fixture hold failed'); END`);
  assert.throws(() => service.admit(wallet, permit, rules), /fixture hold failed/);
  assert.equal(ledger.balance(available, 'BTC'), '1');
  assert.equal(ledger.balance(reserve, 'BTC'), '0');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawals')?.n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawal_approvals')?.n, 1);
  db.exec('DROP TRIGGER abort_hold');
  assert.equal(service.admit(wallet, permit, rules)?.status, 'HELD');
  assert.equal(ledger.balance(reserve, 'BTC'), permit.gross);
  assert.throws(() => ledger.postBatch('manual', [{ asset: 'BTC', from: reserve, to: available, amount: '0.01' }]), /require a held operation/);
});

test('the per-wallet daily limit uses committed gross amounts and exact decimals across handles', t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-withdrawal-limit-'));
  const file = join(dir, 'spot.sqlite');
  const db = openDatabase(file);
  const second = openDatabase(file);
  t.after(() => { second.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = new SandboxChain();
  let now = 1;
  const original = new SandboxSpotWithdrawals(db, chain, () => now);
  const parallel = new SandboxSpotWithdrawals(second, chain, () => now);
  const firstPermit = { ...approval(chain), expiresAtMs: 86_400_010 };
  const secondPermit = { ...firstPermit, operationId: 'offline-hold-02', gross: '0.15' };
  allowDestination(original, firstPermit);
  approve(original, firstPermit);
  approve(original, secondPermit);
  new SpotLedger(db).issueSandbox('seed', wallet, 'BTC', '1');
  const limited = { ...rules, dailyLimit: D('0.4') };
  assert.equal(original.admit(wallet, firstPermit, limited)?.status, 'HELD');
  assert.equal(parallel.admit(wallet, secondPermit, limited), null);
  now = 86_400_000;
  assert.equal(parallel.admit(wallet, secondPermit, limited)?.status, 'HELD');
  assert.equal(new SpotLedger(db).balance(reserve, 'BTC'), '0.400000000000000001');
});

test('a shared daily asset limit counts exact committed withdrawals across wallets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-withdrawal-global-'));
  const file = join(dir, 'spot.sqlite');
  const db = openDatabase(file);
  const second = openDatabase(file);
  t.after(() => { second.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const chain = new SandboxChain();
  let now = 1;
  const original = new SandboxSpotWithdrawals(db, chain, () => now);
  const parallel = new SandboxSpotWithdrawals(second, chain, () => now);
  const firstPermit = { ...approval(chain), expiresAtMs: 86_400_010 };
  const secondPermit = { ...firstPermit, operationId: 'offline-hold-02', wallet: 'second-wallet', gross: '0.15' };
  const otherAsset = {
    ...secondPermit, operationId: 'offline-hold-usdt', asset: 'USDT', address: chain.newAddress('USDT', 'other'),
  };
  const ledger = new SpotLedger(db);
  ledger.issueSandbox('seed-first', wallet, 'BTC', '1');
  ledger.issueSandbox('seed-second', secondPermit.wallet, 'BTC', '1');
  ledger.issueSandbox('seed-other', otherAsset.wallet, 'USDT', '1');
  for (const permit of [firstPermit, secondPermit, otherAsset]) {
    allowDestination(original, permit);
    approve(original, permit);
  }

  const limited = { ...rules, globalDailyLimit: D('0.4') };
  assert.equal(original.admit(wallet, firstPermit, limited)?.status, 'HELD');
  assert.equal(parallel.admit(secondPermit.wallet, secondPermit, limited), null);
  assert.equal(ledger.balance({ accountId: secondPermit.wallet, bucket: 'AVAILABLE' }, 'BTC'), '1');
  assert.equal(ledger.balance(reserve, 'BTC'), firstPermit.gross);
  assert.equal(original.admit(otherAsset.wallet, otherAsset, limited)?.status, 'HELD');

  const stopped = { ...limited, globalDailyLimit: D('0') };
  now = 86_400_000;
  assert.equal(parallel.admit(secondPermit.wallet, secondPermit, stopped), null);
  assert.equal(original.admit(wallet, firstPermit, stopped)?.status, 'HELD', 'reading the recorded hold never reserves again');
  assert.equal(parallel.admit(secondPermit.wallet, secondPermit, limited)?.status, 'HELD');
  assert.equal(ledger.balance(reserve, 'BTC'), '0.400000000000000001');
  assert.deepEqual(ledger.reconcile(), []);
});

test('concurrent processes contend for one approval and return the same single committed hold', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-withdrawal-contention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'spot.sqlite');
  const chain = new SandboxChain();
  const permit = approval(chain);
  const db = openDatabase(file);
  try {
    new SpotLedger(db).issueSandbox('seed', wallet, 'BTC', '1');
    const service = new SandboxSpotWithdrawals(db, chain, () => 1);
    allowDestination(service, permit);
    approve(service, permit);
  } finally { db.close(); }
  const [holder, contender] = await Promise.allSettled([
    runAdmissionChild(dir, 'holder', permit, rules),
    runAdmissionChild(dir, 'contender', permit, rules),
  ]);
  if (holder.status === 'rejected') throw holder.reason;
  if (contender.status === 'rejected') throw contender.reason;
  const reply = JSON.parse(holder.value.stdout);
  assert.equal(reply.status, 'HELD');
  assert.deepEqual(JSON.parse(contender.value.stdout), reply);
  const reopened = openDatabase(file);
  try {
    const ledger = new SpotLedger(reopened);
    assert.equal(ledger.balance(available, 'BTC'), '0.749999999999999999');
    assert.equal(ledger.balance(reserve, 'BTC'), permit.gross);
    assert.equal(reopened.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawals')?.n, 1);
    assert.equal(reopened.get('SELECT COUNT(*) AS n FROM exchange_spot_journal WHERE reference = ?',
      SPOT_WITHDRAWAL_HOLD_PREFIX + permit.operationId)?.n, 1);
    assert.deepEqual(ledger.reconcile(), []);
  } finally { reopened.close(); }
});

test('two processes cannot consume the same asset budget with different approvals', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-withdrawal-asset-contention-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'spot.sqlite');
  const chain = new SandboxChain();
  const first = approval(chain);
  const second = { ...first, operationId: 'offline-hold-02', wallet: 'second-wallet', gross: '0.15' };
  const db = openDatabase(file);
  try {
    const ledger = new SpotLedger(db);
    const service = new SandboxSpotWithdrawals(db, chain, () => 1);
    for (const permit of [first, second]) {
      ledger.issueSandbox(permit.operationId, permit.wallet, permit.asset, '1');
      allowDestination(service, permit);
      approve(service, permit);
    }
  } finally { db.close(); }

  const limited = { ...rules, globalDailyLimit: D('0.4') };
  const results = await Promise.allSettled([
    runAdmissionChild(dir, 'holder', first, limited),
    runAdmissionChild(dir, 'contender', second, limited),
  ]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  const [holder, contender] = results;
  assert.ok(holder?.status === 'fulfilled' && contender?.status === 'fulfilled');
  assert.equal(JSON.parse(holder.value.stdout).status, 'HELD');
  assert.equal(JSON.parse(contender.value.stdout), null);

  const reopened = openDatabase(file);
  try {
    const ledger = new SpotLedger(reopened);
    assert.equal(ledger.balance(reserve, 'BTC'), first.gross);
    assert.equal(ledger.balance({ accountId: second.wallet, bucket: 'AVAILABLE' }, 'BTC'), '1');
    assert.equal(reopened.get('SELECT COUNT(*) AS n FROM exchange_spot_withdrawals')?.n, 1);
    assert.deepEqual(ledger.reconcile(), []);
  } finally { reopened.close(); }
});

test('separate order and withdrawal reserves survive verified reopen and restore', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'spot-withdrawal-reserve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'spot.sqlite');
  const chain = new SandboxChain();
  const permit = { ...approval(chain), asset: 'USDT', address: chain.newAddress('USDT', 'recipient'), gross: '2.25' };
  const db = openDatabase(file);
  try {
    const ledger = new SpotLedger(db);
    ledger.issueSandbox('seed', wallet, 'USDT', '20');
    const market = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.01', minNotional: '1' };
    const worker = new SpotSettlement(db, market);
    const queue = new SpotCommandQueue(db);
    const command = queue.enqueue(wallet, 'open-order',
      { kind: 'place', side: 'BUY', symbol: market.symbol, quantity: '1', limitPrice: '10', tif: 'GTC' });
    assert.equal(worker.processNext(), command.sequence);
    const service = new SandboxSpotWithdrawals(db, chain, () => 1);
    allowDestination(service, permit);
    approve(service, permit);
    assert.equal(service.admit(wallet, permit, rules)?.status, 'HELD');
    assert.equal(ledger.balance(orderLock, 'USDT'), '10');
    const spendsReserve = queue.enqueue(wallet, 'spend-withdrawal-reserve',
      { kind: 'place', side: 'BUY', symbol: market.symbol, quantity: '1', limitPrice: '8', tif: 'GTC' });
    assert.equal(worker.processNext(), spendsReserve.sequence);
    assert.deepEqual(queue.get(wallet, spendsReserve.sequence)?.result, { reason: 'INSUFFICIENT_FUNDS' });
  } finally { db.close(); }
  const reopened = openDatabase(file);
  try {
    assert.equal(new SandboxSpotWithdrawals(reopened, chain, () => 4000).admit(wallet, permit, rules)?.status, 'HELD');
    assert.equal(new SpotLedger(reopened).balance(reserve, 'USDT'), permit.gross);
  } finally { reopened.close(); }

  const backup = await backupDatabase(file, join(dir, 'backups'));
  assert.equal(verifyBackup(backup.file, { requireSpot: true }).integrity, 'ok');
  assert.equal(reconcile(backup.file).ok, true);
  const missingTrigger = join(dir, 'missingTrigger.sqlite');
  copyFileSync(backup.file, missingTrigger);
  const missingTriggerDb = openDatabase(missingTrigger);
  try {
    missingTriggerDb.exec(`DROP TRIGGER exchange_spot_withdrawal_destinations_no_deletes;
      PRAGMA journal_mode = DELETE`);
  } finally { missingTriggerDb.close(); }
  assert.throws(() => verifyBackup(missingTrigger, { requireSpot: true }), /missing trigger exchange_spot_withdrawal_destinations_no_deletes/);

  const copy = join(dir, 'restored.sqlite');
  copyFileSync(backup.file, copy);
  const oldLayout = openDatabase(copy);
  try {
    oldLayout.exec(`DROP TABLE exchange_spot_withdrawal_dispatch; DROP TABLE exchange_spot_withdrawal_lab;
      DELETE FROM schema_migrations WHERE version = 45;
      DROP TRIGGER exchange_spot_withdrawals_review_required;
      DROP TABLE exchange_spot_withdrawal_reviews;
      ALTER TABLE exchange_spot_withdrawal_approvals DROP COLUMN approved_by;
      DELETE FROM schema_migrations WHERE version = 47;
      DROP TABLE exchange_spot_withdrawal_destinations;
      DELETE FROM schema_migrations WHERE version = 46;
      DROP INDEX exchange_spot_orders_open_account;
      DELETE FROM schema_migrations WHERE version = 38;
      UPDATE schema_migrations SET version = 38 WHERE version = 43;
      PRAGMA journal_mode = DELETE`);
  } finally { oldLayout.close(); }
  assert.equal(verifyBackup(copy, { requireSpot: true }).integrity, 'ok');
  const restored = openDatabase(copy);
  assert.deepEqual(restored.all('SELECT version, name FROM schema_migrations WHERE version IN (38, 43) ORDER BY version').map(row => ({ ...row })), [
    { version: 38, name: 'independent sandbox spot open orders per account index' },
    { version: 43, name: 'offline synthetic spot withdrawal reserves' },
  ]);
  try {
    assert.equal(new SandboxSpotWithdrawals(restored, chain, () => 4000).admit(wallet, permit, rules)?.status, 'HELD');
    const ledger = new SpotLedger(restored);
    assert.equal(ledger.balance(available, 'USDT'), '7.75');
    assert.equal(ledger.balance(orderLock, 'USDT'), '10');
    assert.equal(ledger.balance(reserve, 'USDT'), '2.25');
    restored.run('DELETE FROM exchange_spot_withdrawals WHERE operation_id = ?', permit.operationId);
    restored.exec('PRAGMA journal_mode = DELETE');
  } finally { restored.close(); }
  const damaged = reconcile(copy);
  assert.equal(damaged.ok, false);
  assert.equal(damaged.invariantViolations.spot_journal_vs_balance, 0);
  assert.equal(damaged.invariantViolations.spot_locked_vs_orders, 0);
  assert.equal(damaged.invariantViolations.spot_withdrawals_vs_journal, 1);
});

test('the admission service rejects non-sandbox address rules before use', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const isValidAddress = () => { throw new Error('address rules must not be used'); };
  for (const source of [{ sandbox: false, network: 'sandbox' }, { sandbox: true, network: 'mainnet' }]) {
    assert.throws(() => new SandboxSpotWithdrawals(db, { ...source, isValidAddress }), /require offline sandbox address rules/);
  }
});
