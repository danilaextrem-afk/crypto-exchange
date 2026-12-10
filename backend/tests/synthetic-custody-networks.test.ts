import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { BroadcastRejectedError } from '../src/funding/chain-adapter.ts';
import { reconcileCustody } from '../src/funding/custody-reconciliation.ts';
import { SyntheticCustodyNetwork } from '../src/funding/synthetic-custody-network.ts';

const fixtures = [
  ['bitcoin', 'BTC', '0.00000001'],
  ['ethereum', 'ETH', '0.000000000000000001'],
  ['tron', 'TRX', '0.000001'],
  ['solana', 'SOL', '0.000000001'],
] as const;

for (const [network, asset, unit] of fixtures) {
  test(`${network} fixture isolates chain, asset, atomic amount and confirmations`, () => {
    const chain = new SyntheticCustodyNetwork(network);
    const foreign = new SyntheticCustodyNetwork(network === 'bitcoin' ? 'ethereum' : 'bitcoin');
    const address = chain.newAddress(asset, 'test-receive');
    assert.equal(chain.sandbox, true);
    assert.equal(chain.newAddress(asset, 'test-receive'), address);
    assert.equal(foreign.isValidAddress(address), false);
    assert.equal(chain.isValidAddress('0x0000000000000000000000000000000000000000'), false);
    assert.throws(() => chain.broadcast('test-send', asset, address, Decimal.parse(unit + '1')), BroadcastRejectedError);
    assert.equal(chain.getBroadcastAssociation('test-send'), null);

    const sent = chain.broadcast('test-send', asset, address, Decimal.parse(unit));
    assert.deepEqual(chain.broadcast('test-send', asset, address, Decimal.parse(unit)), sent);
    assert.throws(() => chain.broadcast('test-send', asset, address, Decimal.ONE), { name: 'Error' });
    assert.equal(chain.getTransfer(sent.txId)?.confirmations, 0);
    chain.mine(chain.finality);
    assert.equal(chain.getTransfer(sent.txId)?.confirmations, chain.finality);
    assert.equal(chain.getIncoming(sent.txId), null);
    chain.reorgOut(sent.txId);
    assert.equal(chain.getTransfer(sent.txId)?.canonical, false);

    const received = chain.incoming(asset, address, Decimal.parse(unit));
    assert.equal(chain.getIncoming(received)?.amount.toString(), unit);
    assert.throws(() => chain.incoming('WRONG_ASSET', address, Decimal.ONE));
  });
}

test('reconciliation distinguishes exact reserves, deficits and unavailable evidence', () => {
  const identity = { network: 'bitcoin', asset: 'BTC', checkpoint: 'offline:100' };
  const balances = [
    { walletId: 'hot', finalizedAmount: Decimal.parse('0.00000001') },
    { walletId: 'warm', finalizedAmount: Decimal.parse('0.00000002') },
    { walletId: 'cold', finalizedAmount: Decimal.parse('0.00000003') },
  ];
  const inventory = { ...identity, balances };
  const liability = { ...identity, customerLiability: Decimal.parse('0.00000006') };
  const expectedWallets = ['hot', 'warm', 'cold'];
  assert.equal(reconcileCustody(inventory, liability, expectedWallets).state, 'MATCHED');

  const deficit = reconcileCustody(inventory, { ...liability, customerLiability: Decimal.parse('0.00000007') }, expectedWallets);
  assert.equal(deficit.state, 'DEFICIT');
  if (deficit.state === 'DEFICIT') assert.equal(deficit.difference.toString(), '-0.00000001');
  assert.equal(reconcileCustody(inventory, { ...liability, customerLiability: Decimal.ZERO }, expectedWallets).state, 'SURPLUS');

  assert.deepEqual(reconcileCustody({ ...inventory, balances: balances.slice(1) }, liability, expectedWallets),
    { state: 'UNVERIFIED', reason: 'INCOMPLETE_INVENTORY' });
  assert.deepEqual(reconcileCustody({ ...inventory, balances: [...balances, balances[0]!] }, liability, expectedWallets),
    { state: 'UNVERIFIED', reason: 'INCOMPLETE_INVENTORY' });
  assert.deepEqual(reconcileCustody(inventory, { ...liability, checkpoint: 'offline:101' }, expectedWallets),
    { state: 'UNVERIFIED', reason: 'CHECKPOINT_MISMATCH' });
});
