import { verify, type KeyObject } from 'node:crypto';
import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import { isSpotUserAccountId, SpotLedger } from './spot-ledger.ts';

export interface TransferIntent {
  id: string;
  sender: string;
  recipient: string;
  asset: string;
  amount: string;
  issuedAt: number;
  expiresAt: number;
}

export function transferPayload(intent: TransferIntent): string {
  const { id, sender, recipient, asset, amount, issuedAt, expiresAt } = intent;
  const quantity = Decimal.tryParse(amount);
  const wallet = (v: string) => isSpotUserAccountId(v) && /^[a-zA-Z0-9._:-]+$/.test(v);
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
      !wallet(sender) || !wallet(recipient) || sender === recipient ||
      typeof asset !== 'string' || !/^[A-Z0-9]{1,16}$/.test(asset) ||
      !quantity?.isPositive() || quantity.toString() !== amount ||
      !Number.isSafeInteger(issuedAt) || issuedAt < 0 || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= issuedAt || expiresAt - issuedAt > 300_000) throw new RangeError('Invalid transfer');
  return JSON.stringify({ domain: 'VeltriX/sandbox/transfer/v1', id, sender, recipient, asset, amount, issuedAt, expiresAt });
}

interface TransferPolicy {
  walletKey: (account: string) => KeyObject | undefined;
  reviewerKey: KeyObject;
  halt: SandboxHaltSource;
  now: () => number;
}

function checkSignature(key: KeyObject | undefined, payload: string, signature: string) {
  if (key?.type !== 'public' || key.asymmetricKeyType !== 'ed25519' ||
      typeof signature !== 'string' || !/^[a-f0-9]{128}$/.test(signature) ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, 'hex'))) {
    throw new Error('Invalid transfer signature');
  }
  return key;
}

export function verifyTransferApproval(policy: Pick<TransferPolicy, 'walletKey' | 'reviewerKey'>,
  intent: TransferIntent, ownerSignature: string, reviewerSignature: string): void {
  const payload = transferPayload(intent);
  const { sender, recipient } = intent;
  const owner = checkSignature(policy.walletKey(sender), payload, ownerSignature);
  const reviewer = checkSignature(policy.reviewerKey, payload, reviewerSignature);
  const destination = policy.walletKey(recipient);
  if (destination?.type !== 'public' || destination.asymmetricKeyType !== 'ed25519' ||
      reviewer.equals(owner) || reviewer.equals(destination) || owner.equals(destination)) {
    throw new Error('Independent registered keys required');
  }
}

/** Trusted offline driver supplies the key registry and clock independently of the signed request. */
export function sandboxTransfer(db: Database, policy: TransferPolicy, request: TransferIntent,
  ownerSignature: string, reviewerSignature: string) {
  const intent = { ...request };
  const payload = transferPayload(intent);
  const { sender, recipient, asset, amount, id } = intent;
  verifyTransferApproval(policy, intent, ownerSignature, reviewerSignature);
  const reference = 'sandbox-transfer:' + id;
  return db.transaction(() => {
    const prior = db.get<{ payload: string; committed_at: number }>(
      'SELECT payload, committed_at FROM exchange_spot_transfers WHERE reference = ?', reference);
    if (prior) {
      if (prior.payload !== payload) throw new Error('Transfer conflict');
      return { reference, committedAt: prior.committed_at };
    }
    if (!policy.halt || !sandboxScopeOpen(policy.halt, 'PAYOUTS') || !sandboxScopeOpen(policy.halt, 'TRADING')) {
      throw new Error('Transfers halted');
    }
    const committedAt = policy.now();
    if (!Number.isSafeInteger(committedAt) || committedAt < intent.issuedAt || committedAt >= intent.expiresAt) {
      throw new Error('Transfer outside approval window');
    }
    db.run(`INSERT INTO exchange_spot_transfers
      (reference, payload, owner_signature, reviewer_signature, committed_at) VALUES (?, ?, ?, ?, ?)`,
      reference, payload, ownerSignature, reviewerSignature, committedAt);
    new SpotLedger(db).postBatch(reference, [{
      asset, amount, from: { accountId: sender, bucket: 'AVAILABLE' }, to: { accountId: recipient, bucket: 'AVAILABLE' },
    }]);
    return { reference, committedAt };
  });
}
