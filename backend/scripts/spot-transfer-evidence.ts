import { createHash, createPublicKey } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { transferPayload, verifyTransferApproval, type TransferIntent } from '../src/exchange/spot-transfer.ts';

interface Evidence {
  id: string;
  payloadSha256: string;
  committedAt: number;
  owner: string;
  recipient: string;
  reviewer: string;
}

export type TransferManifest = ReadonlyMap<string, Evidence>;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);

// Only raw 32-byte Ed25519 public keys. Do not accept PEM or private key material.
function publicKey(hex: string) {
  if (!digest(hex)) throw new Error('Invalid public key');
  return createPublicKey({ format: 'der', type: 'spki', key: Buffer.from('302a300506032b6570032100' + hex, 'hex') });
}

/** The trusted pin and registry must come from outside the SQLite archive. */
export function readTransferManifest(path: string, expected: string): TransferManifest {
  const stat = lstatSync(path);
  if (!isAbsolute(path) || !stat.isFile() || stat.size > 16 * 1024 * 1024 || !digest(expected)) {
    throw new Error('Invalid manifest input');
  }
  const bytes = readFileSync(path);
  if (hash(bytes) !== expected) throw new Error('Manifest fingerprint mismatch');
  const records = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(records)) throw new Error('Invalid transfer manifest');
  const entries = new Map<string, Evidence>();
  for (const row of records) {
    if (typeof row?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(row.id) || entries.has(row.id) ||
        !Number.isSafeInteger(row.committedAt) || row.committedAt < 0 || !digest(row.payloadSha256) ||
        !digest(row.owner) || !digest(row.recipient) || !digest(row.reviewer)) throw new Error('Invalid evidence');
    entries.set(row.id, row);
  }
  return entries;
}

/** Count unverified records without returning wallet IDs, monetary values or keys. */
export function transferViolations(db: DatabaseSync, manifest?: TransferManifest): number {
  const installed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='exchange_spot_transfers'").get();
  const expected = new Set(manifest?.keys());
  if (!installed) {
    const orphan = db.prepare("SELECT 1 FROM exchange_spot_journal WHERE reference GLOB 'sandbox-transfer:*' LIMIT 1").get();
    return expected.size + (orphan ? 1 : 0);
  }
  let failures = 0;
  for (const row of db.prepare(`
    SELECT t.reference, t.payload, t.committed_at, t.owner_signature, t.reviewer_signature,
           j.asset, j.amount, j.from_account, j.to_account, j.from_bucket, j.to_bucket
      FROM exchange_spot_transfers t LEFT JOIN exchange_spot_journal j
        ON j.reference = t.reference AND j.line = 0`).iterate()) {
    try {
      const intent: TransferIntent = JSON.parse(String(row.payload));
      const payload = transferPayload(intent);
      const record = manifest?.get(intent.id);
      if (!record || !expected.delete(intent.id) || payload !== row.payload || hash(payload) !== record.payloadSha256 ||
          row.reference !== 'sandbox-transfer:' + intent.id || row.committed_at !== record.committedAt ||
          record.committedAt < intent.issuedAt || record.committedAt >= intent.expiresAt ||
          row.asset !== intent.asset || row.amount !== intent.amount || row.from_account !== intent.sender ||
          row.to_account !== intent.recipient || row.from_bucket !== 'AVAILABLE' || row.to_bucket !== 'AVAILABLE') {
        failures++;
        continue;
      }
      verifyTransferApproval({
        walletKey: account => publicKey(account === intent.sender ? record.owner : record.recipient),
        reviewerKey: publicKey(record.reviewer),
      }, intent, String(row.owner_signature), String(row.reviewer_signature));
    } catch { failures++; }
  }
  const extra = db.prepare(`SELECT COUNT(*) AS n FROM exchange_spot_journal j
    LEFT JOIN exchange_spot_transfers t ON t.reference = j.reference
    WHERE j.reference GLOB 'sandbox-transfer:*' AND (j.line <> 0 OR t.reference IS NULL)`).get()!;
  return failures + expected.size + Number(extra.n);
}
