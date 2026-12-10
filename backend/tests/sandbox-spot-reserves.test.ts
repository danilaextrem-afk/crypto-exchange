import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewSandboxSpotReserves } from '../scripts/sandbox-spot-reserves.ts';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { verifyChain } from '../src/integrity/financial-event-chain.ts';
import { readSpotJournalSnapshot, SPOT_SNAPSHOT_CHAIN_ID } from '../src/integrity/spot-journal-snapshot.ts';
import { verifyInclusion } from '../src/reserves/proof-of-reserves.ts';

test('a reconciled sandbox checkpoint commits both Spot balance buckets and the original postings', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  new SpotLedger(db).issueSandbox('seed', 'sandbox-wallet', 'BTC', '1');
  const worker = new SpotSettlement(db, { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01',
    quantityStep: '0.01', minNotional: '1' }, () => 1);
  new SpotCommandQueue(db, () => 1).enqueue('sandbox-wallet', 'sell', {
    kind: 'place', side: 'SELL', symbol: 'BTCUSDT', quantity: '0.5', limitPrice: '10', tif: 'GTC',
  });
  assert.equal(worker.processNext(), '1');
  const context = { asset: 'BTC', decimals: 8, checkpoint: 'sandbox-1', network: 'sandbox' };
  const inventory = { ...context, balances: [{ walletId: 'vault', finalizedAmount: Decimal.ONE }] };
  db.exec('PRAGMA query_only = ON');
  const review = reviewSandboxSpotReserves(db, context, inventory, ['vault']);
  assert.equal(review.state, 'SOLVENT');
  assert.ok('tree' in review);
  assert.equal(review.tree.root.totalLiabilities, '1');
  const proof = review.tree.proofFor('sandbox-wallet')!;
  assert.equal(verifyInclusion(review.tree.root, 'sandbox-wallet', Decimal.ONE, proof).ok, true);
  const manifest = readSpotJournalSnapshot(db);
  assert.deepEqual(manifest.head, review.journalHead);
  assert.equal(verifyChain(SPOT_SNAPSHOT_CHAIN_ID, manifest.entries).ok, true);
  assert.deepEqual(reviewSandboxSpotReserves(db, context, { ...inventory, checkpoint: 'other' }, ['vault']),
    { state: 'UNVERIFIED', reason: 'CHECKPOINT_MISMATCH' });
  db.exec('PRAGMA query_only = OFF');
  db.run("UPDATE exchange_spot_balances SET amount = '2' WHERE account_id = ? AND bucket = 'AVAILABLE'", 'sandbox-wallet');
  assert.deepEqual(reviewSandboxSpotReserves(db, context, inventory, ['vault']),
    { state: 'UNVERIFIED', reason: 'SPOT_RECONCILIATION_FAILED' });
});
