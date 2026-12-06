import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from '../common/decimal.ts';
import { isBlocked } from '../custody/operation-gate.ts';
import type { OperationGate } from '../custody/operation-gate.ts';
import { openDatabase } from '../db/database.ts';
import type { Database } from '../db/database.ts';
import { checkSpotIntegrity } from '../exchange/spot-integrity.ts';
import { SpotLedger } from '../exchange/spot-ledger.ts';
import { broadcastWithdrawal, reviewUnknownWithdrawal } from './processing.ts';
import type { WithdrawalOperation } from './processing.ts';
import { SandboxChain } from './sandbox-chain.ts';
import { SandboxSpotWithdrawals } from './sandbox-spot-withdrawals.ts';
import { SandboxWithdrawalEvidenceReader, SandboxWithdrawalSimulator } from './sandbox-withdrawal-simulator.ts';
import type { SandboxSendEvidence } from './sandbox-withdrawal-simulator.ts';

type State = 'HELD' | 'BROADCAST_UNKNOWN' | 'BROADCAST' | 'COMPLETED';
type Stored = { wallet: string; asset: string; address: string; gross: string; fee: string; status: State; txId: string | null };
type FreshLab = { admission: SandboxSpotWithdrawals; sender: SandboxWithdrawalSimulator };

/** Recovered databases can use evidence to settle a hold, but can't acquire a new send right. */
export class SandboxSpotWithdrawalDispatch {
  private readonly db: Database;
  private readonly evidence: SandboxSendEvidence | null;
  private readonly fresh: FreshLab | null;
  private readonly ledger: SpotLedger;
  private readonly gate: OperationGate | null;
  private readonly freshApprovals = new Set<string>();
  private readonly sendable = new Set<string>();

  private constructor(db: Database, evidence: SandboxSendEvidence | null, fresh: FreshLab | null, gate: OperationGate | null = null) {
    this.db = db;
    this.gate = gate;
    this.evidence = evidence;
    this.fresh = fresh;
    this.ledger = new SpotLedger(db);
  }

  /** A send-capable lab starts with two newly created, separately durable SQLite files. */
  static createLab(directory: string, finality: number, now: () => number = Date.now, gate: OperationGate | null = null) {
    mkdirSync(directory, { mode: 0o700 });
    const simulator = new SandboxWithdrawalSimulator(join(directory, 'simulator.sqlite'), finality);
    try {
      const db = openDatabase(join(directory, 'spot.sqlite'));
      try {
        db.run('INSERT INTO exchange_spot_withdrawal_lab (slot, simulator_id, finality) VALUES (1, ?, ?)',
          simulator.id, simulator.finality);
        const addresses = new SandboxChain(finality);
        const dispatch = new SandboxSpotWithdrawalDispatch(db, simulator, {
          admission: new SandboxSpotWithdrawals(db, addresses, now, gate), sender: simulator,
        }, gate);
        return { db, simulator, addresses, dispatch };
      } catch (error) {
        db.close();
        throw error;
      }
    } catch (error) {
      simulator.close();
      throw error;
    }
  }

  static reviewCopy(db: Database, evidence: SandboxWithdrawalEvidenceReader | null): SandboxSpotWithdrawalDispatch {
    if (evidence !== null && !(evidence instanceof SandboxWithdrawalEvidenceReader)) {
      throw new Error('Spot withdrawal review requires read-only simulator evidence');
    }
    return new SandboxSpotWithdrawalDispatch(db, evidence, null);
  }

  recordApproval(...args: Parameters<SandboxSpotWithdrawals['recordApproval']>): void {
    const [approval] = args;
    if (this.freshLab().admission.recordApproval(...args) && approval.decision === 'ALLOW') {
      this.freshApprovals.add(approval.operationId);
    }
  }

  recordDestinationDecision(...args: Parameters<SandboxSpotWithdrawals['recordDestinationDecision']>): void {
    this.freshLab().admission.recordDestinationDecision(...args);
  }

  recordReview(...args: Parameters<SandboxSpotWithdrawals['recordReview']>): void {
    this.freshLab().admission.recordReview(...args);
  }

  admit(...args: Parameters<SandboxSpotWithdrawals['admit']>) {
    const lab = this.freshLab();
    const operationId = args[1].operationId;
    const { hadHold, held } = this.db.transaction(() => {
      const hadHold = this.get(operationId) !== undefined;
      return { hadHold, held: lab.admission.admit(...args) };
    });
    if (held !== null && this.freshApprovals.delete(operationId) && !hadHold) this.sendable.add(operationId);
    return held;
  }

  status(operationId: string): State | null {
    return this.get(operationId)?.status ?? null;
  }

  send(operationId: string): State | null {
    const lab = this.freshLab();
    // Signing is frozen separately from admission: a reserve admitted before the freeze must not be sent during it.
    // The send right is NOT consumed, so lifting the freeze (by quorum) lets this same process continue.
    // Settling an already-sent withdrawal from evidence (review) is deliberately not gated: it only records what happened.
    const pending = this.get(operationId);
    if (pending !== undefined && isBlocked(this.gate, 'SIGNING', { asset: pending.asset, walletId: pending.wallet, network: 'sandbox' })) {
      return this.status(operationId);
    }
    if (!this.sendable.delete(operationId)) return this.status(operationId);
    const claimed = this.db.transaction(() => {
      const row = this.get(operationId);
      if (!row || row.status !== 'HELD' || !this.ledgerHealthy()) return null;
      const operation = asOperation(operationId, row);
      if (operation === null) return null;
      this.db.run(`INSERT INTO exchange_spot_withdrawal_dispatch (operation_id, simulator_id, status)
        VALUES (?, ?, 'BROADCAST_UNKNOWN')`, operationId, lab.sender.id);
      return { row, operation };
    });
    if (claimed === null) return this.status(operationId);
    // The restart state is already committed. A thrown error or process loss can't authorize another call.
    const { row, operation } = claimed;
    const result = broadcastWithdrawal(operation, {
      broadcast: (id, asset, address, amount) => lab.sender.accept({
        operationId: id, asset, address, net: amount.toString(),
        wallet: row.wallet, gross: row.gross, fee: row.fee,
      }),
    });
    // Acceptance is the only durable simulator outcome. Other outcomes retain the reserve for review.
    return result.operation.status === 'BROADCAST'
      ? this.reviewWithTx(operationId, result.operation.txId) : this.status(operationId);
  }

  review(operationId: string): State | null {
    return this.reviewWithTx(operationId, null);
  }

  private freshLab(): FreshLab {
    if (this.fresh === null) throw new Error('Restored Spot withdrawal lab is review-only');
    return this.fresh;
  }

  private reviewWithTx(operationId: string, acknowledgedTx: string | null): State | null {
    const evidence = this.evidence;
    return this.db.transaction(() => {
      const row = this.get(operationId);
      if (!row || row.status === 'COMPLETED' || evidence === null) return row?.status ?? null;
      const lab = this.db.get<{ id: string; finality: number }>(
        'SELECT simulator_id AS id, finality FROM exchange_spot_withdrawal_lab WHERE slot = 1',
      );
      if (!lab || lab.id !== evidence.id || lab.finality !== evidence.finality) return row.status;
      const operation = asOperation(operationId, row);
      if (operation === null) return row.status;
      let proof;
      try { proof = evidence.lookup(operationId); } catch { return row.status; }
      if (proof === null || proof.operationId !== operationId || proof.wallet !== row.wallet || proof.asset !== row.asset ||
          proof.address !== row.address || proof.gross !== row.gross || proof.fee !== row.fee ||
          !/^sbxout-[0-9a-f]{32}$/.test(proof.txId) || (row.txId !== null && proof.txId !== row.txId) ||
          (acknowledgedTx !== null && proof.txId !== acknowledgedTx)) return row.status;
      const amount = Decimal.tryParse(proof.net);
      if (amount === null || amount.toString() !== proof.net) return row.status;
      const transfer = { txId: proof.txId, asset: proof.asset, address: proof.address, amount,
        confirmations: proof.confirmations, canonical: true };
      const next = reviewUnknownWithdrawal({ ...operation, status: 'BROADCAST_UNKNOWN' }, {
        sandbox: true, finality: evidence.finality,
        getBroadcastAssociation: () => ({ operationId: proof.operationId, txId: proof.txId }),
        getTransfer: () => transfer,
      });
      const { status, txId } = next.operation;
      if (status !== 'BROADCAST' && status !== 'COMPLETED') return row.status;
      if (status === row.status || !this.ledgerHealthy()) return row.status;
      const prior = this.db.get<{ operationId: string }>(
        'SELECT operation_id AS operationId FROM exchange_spot_withdrawal_dispatch WHERE tx_id = ?', txId,
      );
      if (prior !== undefined && prior.operationId !== operationId) return row.status;
      this.db.run(`INSERT INTO exchange_spot_withdrawal_dispatch (operation_id, simulator_id, status, tx_id)
        VALUES (?, ?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET status = excluded.status, tx_id = excluded.tx_id`,
      operationId, evidence.id, status, txId);
      if (status === 'COMPLETED') this.ledger.settleSandboxWithdrawal(operationId);
      return status;
    });
  }

  private get(operationId: string): Stored | undefined {
    return this.db.get<Stored>(
      `SELECT a.wallet, a.asset, a.address, a.gross, w.fee, COALESCE(d.status, 'HELD') AS status, d.tx_id AS txId
       FROM exchange_spot_withdrawals w JOIN exchange_spot_withdrawal_approvals a USING (operation_id)
       LEFT JOIN exchange_spot_withdrawal_dispatch d USING (operation_id)
       WHERE w.operation_id = ? AND a.decision = 'ALLOW' AND w.admitted_at < a.expires_at`, operationId,
    );
  }

  private ledgerHealthy(): boolean {
    let healthy = true;
    checkSpotIntegrity(this.db, () => { healthy = false; });
    return healthy;
  }
}

function asOperation(operationId: string, row: Stored): WithdrawalOperation | null {
  const amount = Decimal.tryParse(row.gross), fee = Decimal.tryParse(row.fee);
  if (!amount || !fee || fee.isNegative() || !amount.gt(fee) || amount.toString() !== row.gross || fee.toString() !== row.fee) {
    return null;
  }
  return { operationId, asset: row.asset, address: row.address, amount, fee, status: row.status, txId: row.txId };
}
