// A test-only bridge posts Phase 12 effects to the same Spot ledger used by the matcher.
// Payout and withdrawal-fee destinations below are synthetic ledger accounts.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import type { SpotBalance } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { advanceDeposit, advanceWithdrawal, broadcastWithdrawal, detectDeposit, requestWithdrawal } from '../src/funding/processing.ts';
import type { LedgerEffect } from '../src/funding/processing.ts';
import { SandboxChain } from '../src/funding/sandbox-chain.ts';

test('one synthetic wallet trades the confirmed deposit and withdraws the acquired asset', t => {
  const directory = mkdtempSync(join(tmpdir(), 'spot-funding-ledger-'));
  const db = openDatabase(join(directory, 'spot.sqlite'));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const ledger = new SpotLedger(db);
  const chain = new SandboxChain(2);
  const D = Decimal.parse;
  const account = (accountId: string, bucket: SpotBalance['bucket'] = 'AVAILABLE'): SpotBalance => ({ accountId, bucket });
  const wallet = account('trader');
  const locked = account(wallet.accountId, 'LOCKED');
  const payout = account('fixture-payout');
  const withdrawalFee = account('fixture-withdrawal-fee');
  const post = (reference: string, effects: readonly LedgerEffect[]) => {
    for (const effect of effects) {
      const { asset, amount } = effect;
      switch (effect.kind) {
        case 'CREDIT': ledger.issueSandbox(reference, wallet.accountId, asset, amount.toString()); break;
        case 'HOLD': ledger.postBatch(reference, [{ asset, from: wallet, to: locked, amount: amount.toString() }]); break;
        case 'SETTLE': ledger.postBatch(reference, [
          { asset, from: locked, to: payout, amount: amount.sub(effect.fee).toString() },
          { asset, from: locked, to: withdrawalFee, amount: effect.fee.toString() },
        ]); break;
        default: assert.fail('Unexpected effect in successful withdrawal');
      }
    }
  };

  const depositId = 'fixture-deposit';
  const tx = chain.incoming('USDT', chain.newAddress('USDT', depositId), D('100'));
  const detected = detectDeposit(depositId, chain.getTransfer(tx)!, { minAmount: D('1') })!;
  chain.mine();
  const pending = advanceDeposit(detected.operation, chain.getTransfer(tx), chain);
  assert.deepEqual(pending.effects, []);
  assert.equal(ledger.balance(wallet, 'USDT'), '0');
  chain.mine();
  const confirmed = advanceDeposit(pending.operation, chain.getTransfer(tx), chain);
  assert.equal(confirmed.operation.status, 'CREDITED');
  const creditRef = 'fixture:deposit:' + tx;
  post(creditRef, confirmed.effects);
  post(creditRef, confirmed.effects); // Redelivery of the original credit at the ledger boundary.
  assert.deepEqual(advanceDeposit(confirmed.operation, chain.getTransfer(tx), chain).effects, []);
  assert.equal(ledger.balance(wallet, 'USDT'), '100');

  const symbol = 'BTCUSDT';
  const worker = new SpotSettlement(db, { symbol, base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.01', minNotional: '1' });
  const queue = new SpotCommandQueue(db);
  const maker = account('maker');
  ledger.issueSandbox('fixture:maker', maker.accountId, 'BTC', '2');
  const ask = queue.enqueue(maker.accountId, 'ask', { kind: 'place', symbol, side: 'SELL', quantity: '2', limitPrice: '9.5', tif: 'POST_ONLY' });
  assert.equal(worker.processNext(), ask.sequence);
  const bid = queue.enqueue(wallet.accountId, 'bid', { kind: 'place', symbol, side: 'BUY', quantity: '4', limitPrice: '10', tif: 'GTC' });
  assert.equal(worker.processNext(), bid.sequence);
  assert.deepEqual(queue.get(wallet.accountId, bid.sequence)?.result,
    { orderId: bid.sequence, filled: '2', resting: '2', cancelled: '0', reason: 'RESTING' });
  const trades = db.all('SELECT price, quantity, maker_fee, taker_fee FROM exchange_spot_trades');
  assert.deepEqual(trades.map(r => ({ ...r })), [{ price: '9.5', quantity: '2', maker_fee: '0.019', taker_fee: '0.004' }]);
  assert.equal(ledger.balance(wallet, 'BTC'), '1.996');
  assert.equal(ledger.balance(locked, 'USDT'), '20');

  const withdrawalId = 'fixture-withdrawal';
  const held = requestWithdrawal({ operationId: withdrawalId, address: chain.newAddress('BTC', withdrawalId),
    asset: 'BTC', amount: D('1.5'), freeBalance: D(ledger.balance(wallet, 'BTC')) },
  { minAmount: D('0.01'), maxAmount: D('2'), dailyRemaining: D('2'), fee: D('0.0005') }, chain);
  assert.equal(held.operation.status, 'HELD');
  post('fixture:hold:' + withdrawalId, held.effects);
  assert.equal(ledger.balance(locked, 'BTC'), '1.5');
  const sent = broadcastWithdrawal(held.operation, chain);
  assert.equal(sent.operation.status, 'BROADCAST');
  chain.mine(2);
  const observed = chain.getTransfer(sent.operation.txId!)!;
  assert.equal(observed.amount.toString(), '1.4995');
  const settled = advanceWithdrawal(sent.operation, observed, chain);
  assert.equal(settled.operation.status, 'COMPLETED');
  post('fixture:settle:' + withdrawalId, settled.effects);
  assert.deepEqual(advanceWithdrawal(settled.operation, observed, chain).effects, []);

  const fees = account(SPOT_FEE_ACCOUNT);
  const checkAsset = (asset: string, accounts: SpotBalance[], expected: string[], issued: string) => {
    const actual = accounts.map(a => ledger.balance(a, asset));
    assert.deepEqual(actual, expected);
    assert.equal(actual.reduce((sum, value) => sum.add(D(value)), Decimal.ZERO).toString(), issued);
  };
  checkAsset('USDT', [wallet, locked, maker, fees], ['61', '20', '18.981', '0.019'], '100');
  checkAsset('BTC', [wallet, locked, maker, account('maker', 'LOCKED'), fees, payout, withdrawalFee],
    ['0.496', '0', '0', '0', '0.004', '1.4995', '0.0005'], '2');
  assert.deepEqual(worker.snapshot().bids, [{ price: '10', quantity: '2' }]);
  assert.deepEqual(ledger.reconcile(), []);
});
