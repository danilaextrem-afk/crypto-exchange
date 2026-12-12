import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeUsdc } from './sepolia-usdc.mjs';

import { tx, blockHash, previous, fixture } from './sepolia-fixture.mjs';

test('replays preserve identity, full uint256 amounts and per-transaction fees', async t => {
  const { log, item, finalized } = fixture(t);
  const event = await observeUsdc(tx, 0);
  assert.equal(event.amountMicros, (2n ** 256n - 1n).toString());
  assert.equal(event.transactionFeeWei, '32');
  assert.equal(event.confirmations, '3');
  assert.equal(event.state, 'FINALIZED');
  log.logIndex = '0x5';
  item.index = 5;
  assert.deepEqual(await observeUsdc(tx, 0, blockHash), event);
  assert.equal((await observeUsdc(tx, 0, previous)).state, 'BLOCK_CHANGED');
  finalized.hash = previous;
  finalized.number = '0xf';
  assert.equal((await observeUsdc(tx, 0)).state, 'PENDING');
});

for (const [label, change] of Object.entries({
  reverted: x => { x.receipt.status = '0x0'; },
  removed: x => { x.log.removed = true; },
  reorg: x => { x.block.hash = previous; },
  'wrong transaction': x => { x.block.transactions = [previous]; },
  'wrong token': x => { x.log.address = '0x' + 'a'.repeat(40); },
  'wrong fee': x => { x.summary.fee.value = '31'; },
  'different event': x => { x.item.data = previous; },
  'partial page': x => { x.logs.next_page_params = { index: 4 }; },
  'missing receipt': x => { x.receipt.logs = []; },
  'conflicting finality': x => { x.finalized.hash = previous; },
})) {
  test('refuses ' + label, async t => {
    change(fixture(t));
    await assert.rejects(observeUsdc(tx, 0), /Unverified/);
  });
}
