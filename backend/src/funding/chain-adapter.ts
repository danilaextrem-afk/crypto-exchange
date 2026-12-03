/**
 * Phase 12 — the blockchain integration layer, as a PORT.
 *
 * This file is the whole surface through which VeltriX would ever talk to a chain: watch incoming
 * transfers to deposit addresses and broadcast outgoing ones. Nothing in the server implements it for
 * a real network. The only implementation is SandboxChain (sandbox-chain.ts): an in-memory imitation
 * for tests and for designing the processing rules.
 *
 * Connecting a real network means writing another implementation of this interface AND an explicit
 * decision of the project owner (custody, licences, key management). Until then VeltriX stays DEMO:
 * `tests/no-real-trading.test.ts` fails the build if this directory starts importing network code or
 * if the application starts using it.
 */
import type { Decimal } from '../common/decimal.ts';

export interface ChainTransfer {
  /** Unique id of the transfer on the chain (transaction hash + output index). */
  readonly txId: string;
  readonly asset: string;
  readonly address: string;
  readonly amount: Decimal;
  /** How many blocks confirm it now. 0 — seen, not yet in a block. */
  readonly confirmations: number;
  /** False after a chain reorganization dropped the transfer. */
  readonly canonical: boolean;
}

export interface BroadcastResult {
  readonly txId: string;
}

/**
 * The adapter can prove this operation was rejected before a transfer was accepted.
 * A timeout, missing acknowledgement, or any uncertain outcome must never use this error.
 */
export class BroadcastRejectedError extends Error {
  override readonly name = 'BroadcastRejectedError';
}

/** An operation-to-transaction association from the adapter's own send records, not user input. */
export interface BroadcastAssociation {
  readonly operationId: string;
  readonly txId: string;
}

export interface ChainAdapter {
  readonly network: string;
  /** True only for the in-memory imitation. A real adapter must say false — and is not allowed yet. */
  readonly sandbox: boolean;
  /** How many confirmations make a transfer final on this network. */
  readonly finality: number;
  /** A fresh deposit address bound to `reference` (an internal operation id, never a user's e-mail). */
  newAddress(asset: string, reference: string): string;
  /** Whether `address` is a well-formed address of this network. */
  isValidAddress(address: string): boolean;
  /**
   * Read the exact association recorded when this operation was accepted.
   * Returning null or throwing is not evidence that no transfer was sent.
   */
  getBroadcastAssociation(operationId: string): BroadcastAssociation | null;
  /** The current state of a transfer, or null if the chain does not know it. */
  getTransfer(txId: string): ChainTransfer | null;
  /**
   * Sends funds out. Must be idempotent by `operationId`: the same id never pays twice.
   * Throw BroadcastRejectedError only for proven pre-acceptance rejection. Any other error is uncertain.
   */
  broadcast(operationId: string, asset: string, toAddress: string, amount: Decimal): BroadcastResult;
}
