import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from '../../src/common/decimal.ts';
import { SpotLedger } from '../../src/exchange/spot-ledger.ts';
import type { SandboxWithdrawalApproval } from '../../src/funding/processing.ts';
import { SandboxSpotWithdrawalDispatch } from '../../src/funding/sandbox-spot-withdrawal-dispatch.ts';
import { backupDatabase } from '../../src/ops/backup.ts';

const D = Decimal.parse;
export const wallet = 'offline-dispatch-wallet';
export const operationId = 'offline-dispatch-operation';
export const gross = '0.250000000000000001';
export const rules = { minAmount: D('0.01'), maxAmount: D('1'), dailyLimit: D('1'), globalDailyLimit: D('1'), fee: D('0.0005') };
export const primaryOperator = 'offline-dispatch-operator-a';
export const reviewOperator = 'offline-dispatch-operator-b';

export function allowDestination(dispatch: SandboxSpotWithdrawalDispatch, permit: SandboxWithdrawalApproval): void {
  const { wallet, asset, address } = permit;
  dispatch.recordDestinationDecision({ wallet, asset, address, sequence: 1, decision: 'ALLOW', startsAtMs: 0, expiresAtMs: 2000 });
}

export function approve(dispatch: SandboxSpotWithdrawalDispatch, permit: SandboxWithdrawalApproval): void {
  dispatch.recordApproval(permit, primaryOperator);
  dispatch.recordReview(permit, reviewOperator);
}

export function prepareLab(directory: string) {
  const lab = SandboxSpotWithdrawalDispatch.createLab(directory, 2, () => 1);
  const permit = { operationId, wallet, gross, asset: 'BTC', address: lab.addresses.newAddress('BTC', 'recipient'),
    decision: 'ALLOW', expiresAtMs: 2000 };
  new SpotLedger(lab.db).issueSandbox('seed', wallet, 'BTC', '1');
  return { ...lab, permit };
}

if (process.argv[2] === 'accept-then-die') {
  const directory = process.argv[3];
  assert.ok(directory);
  const lab = prepareLab(join(directory, 'lab'));
  allowDestination(lab.dispatch, lab.permit);
  approve(lab.dispatch, lab.permit);
  const snapshot = async (label: string) => {
    const backup = await backupDatabase(lab.db.path, join(directory, 'snapshots-' + label));
    copyFileSync(backup.file, join(directory, label + '.sqlite'));
  };
  await snapshot('approved');
  assert.equal(lab.dispatch.admit(wallet, lab.permit, rules)?.status, 'HELD');
  await snapshot('held');
  const accept = lab.simulator.accept.bind(lab.simulator);
  lab.simulator.accept = (send) => {
    accept(send);
    lab.simulator.confirm(send.operationId, 2);
    process.kill(process.pid, 'SIGKILL');
    throw new Error('test sender survived SIGKILL');
  };
  lab.dispatch.send(operationId);
  throw new Error('test sender returned without accepting');
}
