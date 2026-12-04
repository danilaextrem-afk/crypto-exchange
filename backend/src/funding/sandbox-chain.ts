/**
 * Phase 12 — an in-memory imitation of a blockchain for the funding rules. No sockets, no keys, no
 * network: blocks are «mined» by calling mine(), transfers are created by tests.
 */
import { randomBytes } from 'node:crypto';
import type { Decimal } from '../common/decimal.ts';
import { BroadcastRejectedError } from './chain-adapter.ts';
import type { BroadcastAssociation, BroadcastResult, ChainAdapter, ChainTransfer } from './chain-adapter.ts';

interface Stored {
  readonly txId: string;
  readonly asset: string;
  readonly address: string;
  readonly amount: Decimal;
  readonly incoming: boolean;
  /** Height of the block that includes it; null while unconfirmed. */
  block: number | null;
  canonical: boolean;
}

export class SandboxChain implements ChainAdapter {
  readonly network: string = 'sandbox';
  readonly sandbox = true;
  readonly finality: number;
  private readonly namespace = randomBytes(8).toString('hex');
  private height = 100;
  private counter = 0;
  private readonly transfers = new Map<string, Stored>();
  private readonly addresses = new Map<string, string>();
  private readonly payouts = new Map<string, string>();
  /** Makes the next broadcast fail (a node that refuses the transaction). */
  failNextBroadcast = false;

  constructor(finality = 3) {
    this.finality = finality;
  }

  newAddress(asset: string, reference: string): string {
    const key = `${asset}:${reference}`;
    const known = this.addresses.get(key);
    if (known !== undefined) return known;
    const address = `sbx1${asset.toLowerCase()}${this.namespace}${String(this.addresses.size + 1).padStart(6, '0')}`;
    this.addresses.set(key, address);
    return address;
  }

  isValidAddress(address: string): boolean {
    return /^sbx1[a-z0-9]{6,40}$/.test(address);
  }

  getBroadcastAssociation(operationId: string): BroadcastAssociation | null {
    const txId = this.payouts.get(operationId);
    return txId === undefined ? null : { operationId, txId };
  }

  getTransfer(txId: string): ChainTransfer | null {
    const t = this.transfers.get(txId);
    if (t === undefined) return null;
    return { txId: t.txId, asset: t.asset, address: t.address, amount: t.amount, confirmations: t.block === null || !t.canonical ? 0 : this.height - t.block + 1, canonical: t.canonical };
  }

  /** Outbound payments aren't eligible as inbound funding observations. */
  getIncoming(txId: string): ChainTransfer | null {
    return this.transfers.get(txId)?.incoming ? this.getTransfer(txId) : null;
  }

  broadcast(operationId: string, asset: string, toAddress: string, amount: Decimal): BroadcastResult {
    const known = this.payouts.get(operationId);
    if (known !== undefined) return { txId: known };
    if (this.failNextBroadcast) {
      this.failNextBroadcast = false;
      throw new BroadcastRejectedError('sandbox node refused the transaction');
    }
    const txId = this.record(asset, toAddress, amount, false);
    this.payouts.set(operationId, txId);
    return { txId };
  }

  // ---- controls of the imitation (tests only)

  /** A transfer appears in the mempool. */
  incoming(asset: string, address: string, amount: Decimal): string {
    return this.record(asset, address, amount, true);
  }

  private record(asset: string, address: string, amount: Decimal, incoming: boolean): string {
    const txId = `sbxtx${this.namespace}${String(++this.counter).padStart(8, '0')}`;
    this.transfers.set(txId, { txId, asset, address, amount, incoming, block: null, canonical: true });
    return txId;
  }

  /** `blocks` new blocks; unconfirmed transfers enter the first of them. */
  mine(blocks = 1): void {
    for (let i = 0; i < blocks; i++) {
      this.height += 1;
      for (const t of this.transfers.values()) if (t.block === null && t.canonical) t.block = this.height;
    }
  }

  /** A chain reorganization drops the transfer. */
  reorgOut(txId: string): void {
    const t = this.transfers.get(txId);
    if (t !== undefined) {
      t.canonical = false;
      t.block = null;
    }
  }
}
