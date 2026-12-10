import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson, ZERO_HASH } from '../../src/custody/canonical.ts';
import { eventHash } from '../../src/custody/emergency-freeze.ts';
import type { QuorumConfig, QuorumMember } from '../../src/custody/emergency-freeze.ts';
import { Database } from '../../src/db/database.ts';

/** Synthetic operator with a throwaway Ed25519 key. Real keys never exist in this repository. */
export interface Operator extends QuorumMember {
  signMessage(message: string): string;
}

export function operator(id: string, role: string): Operator {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    id, role,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    signMessage: (message) => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64'),
  };
}

export function quorumOf(operators: readonly Operator[], overrides: Partial<QuorumConfig> = {}): QuorumConfig {
  return {
    members: operators.map(({ id, role, publicKey }) => ({ id, role, publicKey })),
    threshold: 2, minRoles: 2, minFreezeMs: 0, requestTtlMs: 3_600_000, ...overrides,
  };
}

export const memoryDb = (): Database => new Database(':memory:');

export function clock(start = 1_800_000_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms) => { current += ms; } };
}

/** Writes a row straight into the log the way an attacker with database access would (valid hash chain, no checks). */
export function forgeEvent(db: Database, kind: string, payload: Record<string, unknown>, at: number): void {
  const last = db.get<{ seq: number; hash: string; at: number }>('SELECT seq, hash, at FROM custody_freeze_events ORDER BY seq DESC LIMIT 1');
  const prevHash = last?.hash ?? ZERO_HASH;
  const when = Math.max(at, Number(last?.at ?? 0));
  db.run('INSERT INTO custody_freeze_events (seq, kind, at, payload, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)',
    Number(last?.seq ?? 0) + 1, kind, when, canonicalJson(payload), prevHash, eventHash(prevHash, kind, when, payload));
}
