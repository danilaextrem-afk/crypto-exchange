import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { Decimal } from '../common/decimal.ts';
import { Database } from '../db/database.ts';

export type SandboxSend = {
  operationId: string; wallet: string; asset: string; address: string; gross: string; fee: string; net: string;
};
type Acceptance = SandboxSend & { txId: string; confirmations: number };
type Identity = { id: string; finality: number };
export interface SandboxSendEvidence extends Identity {
  lookup(operationId: string): Acceptance | null;
}

const IDENTITY_SQL = 'SELECT id, finality FROM simulator_identity WHERE slot = 1';
const ACCEPTANCE_SQL = `SELECT operation_id AS operationId, wallet, asset, address, gross, fee, net,
  tx_id AS txId, confirmations FROM simulator_acceptance WHERE operation_id = ?`;

/** Separate durable holder of synthetic acceptance. Neither an app backup nor the process owns its lifetime. */
export class SandboxWithdrawalSimulator implements SandboxSendEvidence {
  readonly id: string;
  readonly finality: number;
  private readonly db: Database;

  constructor(file: string, finality: number) {
    if (!Number.isSafeInteger(finality) || finality < 1) throw new RangeError('Invalid sandbox finality');
    this.id = randomBytes(16).toString('hex');
    this.finality = finality;
    this.db = new Database(file);
    try {
      this.db.transaction(() => {
        this.db.exec(`CREATE TABLE simulator_identity (
          slot INTEGER PRIMARY KEY CHECK(slot = 1),
          id TEXT NOT NULL, finality INTEGER NOT NULL CHECK(finality > 0)
        ) STRICT;
        CREATE TABLE simulator_acceptance (
          operation_id TEXT PRIMARY KEY NOT NULL, wallet TEXT NOT NULL, asset TEXT NOT NULL, address TEXT NOT NULL,
          gross TEXT NOT NULL, fee TEXT NOT NULL, net TEXT NOT NULL, tx_id TEXT UNIQUE NOT NULL,
          confirmations INTEGER NOT NULL DEFAULT 0 CHECK(confirmations BETWEEN 0 AND 9007199254740991)
        ) STRICT`);
        this.db.run('INSERT INTO simulator_identity (slot, id, finality) VALUES (1, ?, ?)', this.id, this.finality);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  lookup(operationId: string): Acceptance | null {
    return this.db.get<Acceptance>(ACCEPTANCE_SQL, operationId) ?? null;
  }

  accept(send: SandboxSend): { txId: string } {
    const gross = Decimal.parse(send.gross), fee = Decimal.parse(send.fee);
    if (fee.isNegative() || !gross.gt(fee) || gross.sub(fee).toString() !== send.net) {
      throw new RangeError('Invalid synthetic payout amounts');
    }
    return this.db.transaction(() => {
      const prior = this.lookup(send.operationId);
      if (prior !== null) {
        if (prior.wallet !== send.wallet || prior.asset !== send.asset || prior.address !== send.address ||
            prior.gross !== send.gross || prior.fee !== send.fee || prior.net !== send.net) {
          throw new Error('Synthetic acceptance conflicts with the original operation');
        }
        return { txId: prior.txId };
      }
      const txId = 'sbxout-' + randomBytes(16).toString('hex');
      this.db.run(`INSERT INTO simulator_acceptance (operation_id, wallet, asset, address, gross, fee, net, tx_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, send.operationId, send.wallet, send.asset, send.address,
        send.gross, send.fee, send.net, txId);
      return { txId };
    });
  }

  confirm(operationId: string, confirmations: number): void {
    if (!Number.isSafeInteger(confirmations) || confirmations < 0) throw new RangeError('Invalid synthetic confirmations');
    this.db.run('UPDATE simulator_acceptance SET confirmations = MAX(confirmations, ?) WHERE operation_id = ?',
      confirmations, operationId);
  }

  close(): void {
    this.db.close();
  }
}

export class SandboxWithdrawalEvidenceReader implements SandboxSendEvidence {
  readonly id: string;
  readonly finality: number;
  private readonly db: DatabaseSync;
  private readonly acceptance: StatementSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file, { readOnly: true });
    try {
      this.db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON');
      const identity = this.db.prepare(IDENTITY_SQL).get() as Identity | undefined;
      if (!identity || !/^[0-9a-f]{32}$/.test(identity.id) || !Number.isSafeInteger(identity.finality) || identity.finality < 1) {
        throw new Error('Invalid synthetic acceptance source');
      }
      this.id = identity.id;
      this.finality = identity.finality;
      this.acceptance = this.db.prepare(ACCEPTANCE_SQL);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  lookup(operationId: string): Acceptance | null {
    return (this.acceptance.get(operationId) as Acceptance | undefined) ?? null;
  }

  close(): void {
    this.db.close();
  }
}
