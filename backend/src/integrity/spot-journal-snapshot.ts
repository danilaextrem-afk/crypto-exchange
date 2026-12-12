import type { Database } from '../db/database.ts';
import { FinancialEventChain, InMemoryChainStore, type CheckpointSigner } from './financial-event-chain.ts';

export const SPOT_SNAPSHOT_CHAIN_ID = 'veltrix-spot-snapshot-v1';

type Posting = {
  reference: string;
  line: string;
  asset: string;
  fromAccount: string;
  fromBucket: string;
  toAccount: string;
  toBucket: string;
  amount: string;
};

/** Rebuild a commitment to one fixed snapshot from the original Spot journal. */
export function readSpotJournalSnapshot(db: Pick<Database, 'iterate'>, signer?: CheckpointSigner) {
  const store = new InMemoryChainStore();
  // The SQL journal has no posting timestamps. A fixed value makes rebuilds deterministic.
  const chain = new FinancialEventChain({ chainId: SPOT_SNAPSHOT_CHAIN_ID, store, now: () => 0 });
  let sequence = 0;
  for (const posting of db.iterate<Posting>(
    `SELECT reference, CAST(line AS TEXT) AS line, asset, from_account AS fromAccount, from_bucket AS fromBucket,
       to_account AS toAccount, to_bucket AS toBucket, amount
     FROM exchange_spot_journal ORDER BY reference COLLATE BINARY, exchange_spot_journal.line`,
  )) {
    chain.append(String(++sequence), 'spot.posting', { ...posting });
  }
  return { entries: store.all(), head: chain.head(), ...(signer === undefined ? {} : { checkpoint: chain.checkpoint(signer) }) };
}
