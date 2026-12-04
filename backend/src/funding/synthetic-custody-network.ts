import type { Decimal } from '../common/decimal.ts';
import { BroadcastRejectedError } from './chain-adapter.ts';
import type { BroadcastResult } from './chain-adapter.ts';
import { SandboxChain } from './sandbox-chain.ts';

const PROFILES = {
  bitcoin: { asset: 'BTC', scale: 8, confirmations: 3 },
  ethereum: { asset: 'ETH', scale: 18, confirmations: 4 },
  tron: { asset: 'TRX', scale: 6, confirmations: 2 },
  solana: { asset: 'SOL', scale: 9, confirmations: 1 },
} as const;

type Network = keyof typeof PROFILES;

/** In-memory contract fixture. Its addresses and confirmation thresholds are synthetic. */
export class SyntheticCustodyNetwork extends SandboxChain {
  override readonly network: Network;

  constructor(network: Network) {
    super(PROFILES[network].confirmations);
    this.network = network;
  }

  private get prefix(): string {
    return `sbx-${this.network}-`;
  }

  override newAddress(asset: string, reference: string): string {
    if (asset !== PROFILES[this.network].asset) throw new RangeError('Asset is outside this synthetic network');
    return this.prefix + super.newAddress(asset, reference);
  }

  override isValidAddress(address: string): boolean {
    return address.startsWith(this.prefix) && super.isValidAddress(address.slice(this.prefix.length));
  }

  private validTransfer(asset: string, address: string, amount: Decimal): boolean {
    const profile = PROFILES[this.network];
    return asset === profile.asset && this.isValidAddress(address) && amount.isPositive() && amount.scale <= profile.scale;
  }

  override incoming(asset: string, address: string, amount: Decimal): string {
    if (!this.validTransfer(asset, address, amount)) throw new RangeError('Invalid synthetic transfer');
    return super.incoming(asset, address, amount);
  }

  override broadcast(operationId: string, asset: string, address: string, amount: Decimal): BroadcastResult {
    const previous = this.getBroadcastAssociation(operationId);
    if (previous !== null) {
      const transfer = this.getTransfer(previous.txId);
      if (transfer?.asset === asset && transfer.address === address && transfer.amount.eq(amount)) return { txId: previous.txId };
      // The operation has an existing association, so this cannot be a proven pre-send rejection.
      throw new Error('Conflicting synthetic operation');
    }
    if (!this.validTransfer(asset, address, amount)) throw new BroadcastRejectedError('Invalid synthetic transfer');
    return super.broadcast(operationId, asset, address, amount);
  }
}
