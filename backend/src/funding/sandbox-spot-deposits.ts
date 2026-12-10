import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { SpotLedger } from '../exchange/spot-ledger.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import type { ChainAdapter, ChainTransfer } from './chain-adapter.ts';
import { advanceDeposit, detectDeposit } from './processing.ts';
import type { DepositStatus } from './processing.ts';

type DepositSource = Pick<ChainAdapter, 'sandbox' | 'network' | 'finality' | 'isValidAddress'> & {
  /** Read an inbound event by stable ID. A reorg is reported as canonical=false, not as missing evidence. */
  getIncoming(txId: string): ChainTransfer | null;
};

type Binding = { accountId: string; asset: string; minimum: string };
type Deposit = Omit<Binding, 'minimum'> & { address: string; amount: string; status: DepositStatus; confirmations: number; credited: number };

/** Durable deposits for the offline synthetic Spot ledger. The service has no app or HTTP wiring. */
export class SandboxSpotDeposits {
  private readonly db: Database;
  private readonly chain: DepositSource;
  private readonly ledger: SpotLedger;
  private readonly haltSource: SandboxHaltSource | undefined;

  constructor(db: Database, chain: DepositSource, haltSource?: SandboxHaltSource) {
    if (chain.sandbox !== true || chain.network !== 'sandbox' ||
        !Number.isSafeInteger(chain.finality) || chain.finality <= 0) {
      throw new RangeError('Spot deposits require an offline sandbox source with valid finality');
    }
    this.db = db;
    this.chain = chain;
    this.haltSource = haltSource;
    this.ledger = new SpotLedger(db);
  }

  /** Bind a trusted lab-created address to one asset and wallet, with no reassignment. */
  bindAddress(address: string, accountId: string, asset: string, minimum: Decimal): void {
    if (!this.chain.isValidAddress(address) || !accountId || accountId.length > 128 ||
        accountId.startsWith('@') || accountId.trim() !== accountId || !/^[A-Z0-9]{1,16}$/.test(asset) ||
        !minimum.isPositive()) {
      throw new RangeError('Invalid sandbox deposit address binding');
    }
    this.db.transaction(() => {
      const minimumText = minimum.toString();
      const stored = this.db.get<Binding>(
        'SELECT account_id AS accountId, asset, minimum FROM exchange_spot_deposit_addresses WHERE address = ?', address,
      );
      if (stored === undefined) {
        this.db.run('INSERT INTO exchange_spot_deposit_addresses VALUES (?, ?, ?, ?)', address, accountId, asset, minimumText);
      } else if (stored.accountId !== accountId || stored.asset !== asset || stored.minimum !== minimumText) {
        throw new Error('Sandbox deposit address binding conflict');
      }
    });
  }

  /** Refresh a deposit from trusted synthetic evidence and commit its state with any issuance. */
  observe(txId: string): DepositStatus | null {
    if (!/^[A-Za-z0-9:_-]{1,120}$/.test(txId)) throw new RangeError('Invalid sandbox transfer ID');
    return this.db.transaction(() => {
      const stored = this.db.get<Deposit>(
        `SELECT a.account_id AS accountId, a.asset, d.address, d.amount, d.status, d.confirmations, d.credited
         FROM exchange_spot_deposits d JOIN exchange_spot_deposit_addresses a USING(address) WHERE d.tx_id = ?`, txId,
      );
      if (stored?.status === 'DROPPED' || stored?.status === 'REVIEW') return stored.status;
      const evidence = this.chain.getIncoming(txId);
      // An unavailable or restarted simulator does not prove that a transfer was removed.
      if (evidence === null) return stored?.status ?? null;

      const deposit = stored ?? this.detect(txId, evidence);
      if (deposit === null) return null;
      const next = advanceDeposit({
        operationId: txId, txId, asset: deposit.asset, address: deposit.address, amount: Decimal.parse(deposit.amount),
        status: deposit.status, confirmations: deposit.confirmations,
      }, evidence, this.chain);
      const credit = next.effects.find(effect => effect.kind === 'CREDIT');
      if (credit && !sandboxScopeOpen(this.haltSource, 'DEPOSITS')) {
        return stored?.status ?? null;
      }
      if (credit) this.ledger.issueSandbox(`sandbox-deposit:${txId}`, deposit.accountId, credit.asset, credit.amount.toString());
      this.db.run(
        `INSERT INTO exchange_spot_deposits (tx_id, address, amount, status, confirmations, credited)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tx_id) DO UPDATE SET
         status = excluded.status, confirmations = excluded.confirmations, credited = excluded.credited`,
        txId, deposit.address, deposit.amount, next.operation.status, next.operation.confirmations, credit ? 1 : deposit.credited,
      );
      return next.operation.status;
    });
  }

  private detect(txId: string, evidence: ChainTransfer): Deposit | null {
    if (evidence.txId !== txId) return null;
    const binding = this.db.get<Binding>(
      'SELECT account_id AS accountId, asset, minimum FROM exchange_spot_deposit_addresses WHERE address = ?', evidence.address,
    );
    if (binding === undefined || binding.asset !== evidence.asset) return null;
    const detected = detectDeposit(txId, evidence, { minAmount: Decimal.parse(binding.minimum) });
    return detected === null ? null : {
      accountId: binding.accountId, asset: binding.asset, address: evidence.address, amount: detected.operation.amount.toString(),
      status: detected.operation.status, confirmations: 0, credited: 0,
    };
  }
}
