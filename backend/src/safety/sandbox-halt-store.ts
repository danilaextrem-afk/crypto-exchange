import type { Database } from '../db/database.ts';
import { FinancialEventChain, type ChainEntry, type ChainStore, type Checkpoint, type CheckpointSigner, type JsonValue } from '../integrity/financial-event-chain.ts';
import { EmergencyHalt, type HaltConfig, type HaltEvent, type HaltSnapshot } from './emergency-halt.ts';
import type { SandboxHaltSource } from './sandbox-halt.ts';

type TrustedAnchor = () => { checkpoint: Checkpoint; publicKeyPem: string } | null;

export const SANDBOX_HALT_READ_SQL =
  `SELECT seq, at, event_id AS eventId, kind, payload, prev_hash AS prevHash, hash
   FROM sandbox_halt_log WHERE seq BETWEEN COALESCE(?, -9223372036854775808) AND COALESCE(?, 9223372036854775807)
   ORDER BY seq`;

export const SANDBOX_HALT_SCHEMA = `CREATE TABLE sandbox_halt_log (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
        prev_hash TEXT NOT NULL, hash TEXT NOT NULL UNIQUE
      ) STRICT;
      CREATE TRIGGER sandbox_halt_no_replacement BEFORE INSERT ON sandbox_halt_log
        WHEN NEW.seq <= (SELECT COALESCE(MAX(seq), 0) FROM sandbox_halt_log)
        BEGIN SELECT RAISE(ABORT, 'Sandbox halt log is append-only'); END;
      CREATE TRIGGER sandbox_halt_no_update BEFORE UPDATE ON sandbox_halt_log
        BEGIN SELECT RAISE(ABORT, 'Sandbox halt log is append-only'); END;
      CREATE TRIGGER sandbox_halt_no_delete BEFORE DELETE ON sandbox_halt_log
        BEGIN SELECT RAISE(ABORT, 'Sandbox halt log is append-only'); END;`;

/** Call only after validating the chain containing this entry. */
export function readSandboxHaltSnapshot(entry: ChainEntry): HaltSnapshot {
  const { snapshot } = JSON.parse(entry.payload) as { snapshot?: HaltSnapshot };
  if (entry.kind !== 'sandbox.halt' || snapshot?.version !== 1 || !Number.isSafeInteger(snapshot.seq) ||
      snapshot.seq <= 0 || entry.eventId !== String(snapshot.seq)) throw new Error('Invalid sandbox halt snapshot');
  return snapshot;
}

/**
 * Persist sandbox control decisions in an operator database separate from the trading ledger.
 * The caller authenticates operator IDs and supplies the last trusted sequence from outside the DB.
 */
export class SandboxHaltStore {
  private readonly db: Database;
  private readonly config: Omit<HaltConfig, 'onEvent'>;
  private readonly trustedSequence: () => number;
  private readonly chainId: string;
  private readonly trustedAnchor: TrustedAnchor | undefined;
  private highWater = 0;
  private headHash: string | null = null;
  private readonly store: ChainStore;

  constructor(db: Database, chainId: string, config: Omit<HaltConfig, 'onEvent'>, trustedSequence: () => number,
    trustedAnchor?: TrustedAnchor) {
    this.db = db;
    this.config = config;
    this.trustedSequence = trustedSequence;
    this.chainId = chainId;
    this.trustedAnchor = trustedAnchor;
    this.store = {
      length: () => db.get<{ seq: number }>('SELECT COALESCE(MAX(seq), 0) AS seq FROM sandbox_halt_log')!.seq,
      at: (seq) => db.get<ChainEntry>(SANDBOX_HALT_READ_SQL, seq, seq),
      append: (entry) => {
        db.run('INSERT INTO sandbox_halt_log VALUES (?, ?, ?, ?, ?, ?, ?)',
          entry.seq, entry.at, entry.eventId, entry.kind, entry.payload, entry.prevHash, entry.hash);
      },
    };
  }

  /** Explicit bootstrap for a new synthetic sandbox. Opens only after the normal release quorum. */
  initialize(): void {
    this.db.transaction(() => {
      this.db.exec(SANDBOX_HALT_SCHEMA);
      if (this.minimum() !== 0 || this.trustedAnchor !== undefined) throw new Error('Cannot initialize an anchored sandbox');
      const events: HaltEvent[] = [];
      const policy = new EmergencyHalt({ ...this.config, onEvent: (event) => events.push(event) });
      policy.halt({ id: 'sandbox-bootstrap', role: 'SYSTEM' }, ['DEPOSITS', 'PAYOUTS', 'TRADING'], 'sandbox bootstrap');
      this.write(this.chain(), policy.snapshot(), events);
    });
  }

  /** A failed lookup, rollback or invalid record leaves the consuming scopes closed. */
  source(): SandboxHaltSource {
    return () => this.db.transaction(() => this.restore(this.chain()), 'deferred');
  }

  checkpoint(signer: CheckpointSigner): Checkpoint {
    return this.db.transaction(() => {
      const chain = this.chain();
      this.restore(chain);
      return chain.checkpoint(signer);
    }, 'deferred');
  }

  change(apply: (halt: EmergencyHalt) => void): HaltSnapshot {
    return this.db.transaction(() => {
      const events: HaltEvent[] = [];
      const chain = this.chain();
      const policy = this.restore(chain, (event) => events.push(event));
      const prior = policy.snapshot().seq;
      const result = apply(policy);
      if (result !== undefined) throw new Error('Sandbox halt edits must be synchronous and return void');
      const next = policy.snapshot();
      if (next.seq > prior) this.write(chain, next, events);
      return next;
    });
  }

  private chain(): FinancialEventChain {
    const trust = this.trustedAnchor?.();
    if (this.trustedAnchor !== undefined && (!trust || trust.checkpoint.seq <= 0)) {
      throw new Error('Missing independent halt checkpoint');
    }
    return new FinancialEventChain({
      chainId: this.chainId, store: this.store, now: this.config.clock,
      ...(trust && { verify: { checkpoints: [trust.checkpoint], publicKeyPem: trust.publicKeyPem } }),
    });
  }

  private minimum(): number {
    const trusted = this.trustedSequence();
    if (!Number.isSafeInteger(trusted) || trusted < 0) throw new Error('Invalid trusted sandbox halt sequence');
    return Math.max(trusted, this.highWater);
  }

  private restore(chain: FinancialEventChain, onEvent?: (event: HaltEvent) => void): EmergencyHalt {
    const head = chain.head();
    const entry = this.store.at(head.seq);
    if (entry === undefined) throw new Error('Missing sandbox halt snapshot');
    const snapshot = readSandboxHaltSnapshot(entry);
    const policy = new EmergencyHalt({ ...this.config, ...(onEvent && { onEvent }) }, snapshot, { minSeq: this.minimum() });
    const restored = policy.snapshot();
    if (restored.seq !== snapshot.seq ||
        (snapshot.seq === this.highWater && this.headHash !== entry.hash)) {
      throw new Error('Invalid or regressed sandbox halt snapshot');
    }
    this.highWater = snapshot.seq;
    this.headHash = entry.hash;
    return policy;
  }

  private write(chain: FinancialEventChain, snapshot: HaltSnapshot, events: readonly HaltEvent[]): void {
    const payload = JSON.parse(JSON.stringify({ snapshot, events })) as JsonValue;
    chain.append(String(snapshot.seq), 'sandbox.halt', payload);
  }
}
