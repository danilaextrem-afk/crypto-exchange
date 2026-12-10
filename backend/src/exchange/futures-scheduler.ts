import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { sandboxScopeOpen, type SandboxHaltSource } from '../safety/sandbox-halt.ts';
import { OfflineFundingInsufficientCollateral, parseOfflineFundingRate, SandboxFuturesFunding, type OfflineFundingResult } from './futures-funding.ts';
import { SandboxFuturesReductions } from './futures-reduction.ts';

type Schedule = {
  interval: number;
  rate: string;
  insuranceLimit: string;
  observedAt: number | null;
  fundedSlot: number | null;
  fillCursor: bigint;
  fillCeiling: bigint;
  protectionCursor: bigint;
  protectionCeiling: bigint;
};
type FundingStatus = 'ALREADY_SETTLED' | 'SETTLED' | 'INSUFFICIENT_COLLATERAL' |
  Extract<OfflineFundingResult, { state: 'UNAVAILABLE' }>['reason'];
export type FuturesCycle =
  | { state: 'PAUSED'; reason: 'HALTED' | 'CLOCK_REGRESSION' }
  | { state: 'CHECKED'; funding: FundingStatus; inspected: number; exits: number; unavailableMarks: number; deficits: string[] };

// Limit both scans independently. Freezing the upper bound per pass lets old lots be revisited
// even if more rows arrive than can be scanned in one cycle.
const SCAN_LIMIT = 16;

/** Offline-only orchestration over the synthetic journal, using the existing settlement paths. */
export class SandboxFuturesScheduler {
  private readonly db: Database;
  private readonly halt: SandboxHaltSource;
  private readonly clock: Clock;
  private readonly funding: SandboxFuturesFunding;
  private readonly reductions: SandboxFuturesReductions;
  private timer: { handle: unknown } | null = null;

  constructor(db: Database, halt: SandboxHaltSource, clock: Clock,
    plan: { intervalMs: number; ratePercent: string; insuranceLimit?: string }) {
    if (typeof halt !== 'function') throw new TypeError('An offline sandbox halt source is required');
    if (!Number.isSafeInteger(plan.intervalMs) || plan.intervalMs < 1000 || plan.intervalMs > 86_400_000) {
      throw new RangeError('Invalid synthetic funding interval');
    }
    const rate = parseOfflineFundingRate(plan.ratePercent).toString();
    const insuranceLimit = Decimal.parse(plan.insuranceLimit ?? '0').toString();
    this.db = db;
    this.halt = halt;
    this.clock = clock;
    this.funding = new SandboxFuturesFunding(db, halt);
    this.reductions = new SandboxFuturesReductions(db, halt, insuranceLimit);
    db.transaction(() => {
      db.run(`INSERT INTO exchange_futures_schedule(slot, funding_interval_ms, funding_rate, insurance_limit)
        VALUES (1, ?, ?, ?) ON CONFLICT(slot) DO NOTHING`, plan.intervalMs, rate, insuranceLimit);
      const stored = this.schedule();
      if (stored.interval !== plan.intervalMs || stored.rate !== rate || stored.insuranceLimit !== insuranceLimit) {
        throw new Error('Stored synthetic Futures schedule differs');
      }
    });
  }

  start(pollMs: number, report: (cycle: FuturesCycle) => void, onError: (error: unknown) => void): void {
    if (this.timer !== null) throw new Error('Synthetic Futures scheduler is already running');
    if (!Number.isSafeInteger(pollMs) || pollMs < 100 || pollMs > 30_000) throw new RangeError('Invalid risk poll interval');
    this.timer = { handle: this.clock.setInterval(() => {
      try { report(this.tick()); } catch (error) { onError(error); }
    }, pollMs) };
  }

  stop(): void {
    if (this.timer === null) return;
    this.clock.clearInterval(this.timer.handle);
    this.timer = null;
  }

  tick(): FuturesCycle {
    return this.db.transaction(() => {
      const now = this.clock.now();
      const state = this.schedule();
      if (!Number.isSafeInteger(now) || now < (state.observedAt ?? 0)) {
        return { state: 'PAUSED', reason: 'CLOCK_REGRESSION' };
      }
      this.db.run('UPDATE exchange_futures_schedule SET observed_at = ? WHERE slot = 1', now);
      if (!sandboxScopeOpen(this.halt, 'TRADING')) return { state: 'PAUSED', reason: 'HALTED' };

      // Use the current UTC slot only. Historical holdings and rates cannot be reconstructed here.
      const slot = now - now % state.interval;
      const funding = state.fundedSlot === slot ? 'ALREADY_SETTLED' : this.fund(slot);
      const risk = this.scanRisk(state, now);
      return { state: 'CHECKED', funding, ...risk };
    });
  }

  private fund(slot: number): FundingStatus {
    try {
      const result = this.funding.settleScheduledSlot();
      if (result.state === 'UNAVAILABLE') return result.reason;
      this.db.run('UPDATE exchange_futures_schedule SET last_funded_slot = ? WHERE slot = 1', slot);
      return result.replayed ? 'ALREADY_SETTLED' : 'SETTLED';
    } catch (error) {
      if (error instanceof OfflineFundingInsufficientCollateral) return 'INSUFFICIENT_COLLATERAL';
      throw error;
    }
  }

  private scanRisk(state: Schedule, now: number) {
    const restartFills = state.fillCursor === state.fillCeiling;
    const restartProtections = state.protectionCursor === state.protectionCeiling;
    const fillCeiling = restartFills ? BigInt(this.db.get<{ id: string }>(
      'SELECT CAST(COALESCE(MAX(id), 0) AS TEXT) AS id FROM exchange_futures_fills')!.id) : state.fillCeiling;
    const protectionCeiling = restartProtections ? BigInt(this.db.get<{ id: string }>(
      'SELECT CAST(COALESCE(MAX(rowid), 0) AS TEXT) AS id FROM exchange_futures_protection')!.id) : state.protectionCeiling;
    const fills = this.db.all<{ id: string; buyer: string }>(
      `SELECT CAST(fill.id AS TEXT) AS id, fill.buyer FROM exchange_futures_fills fill
       WHERE fill.id > ? AND fill.id <= ? ORDER BY fill.id LIMIT ?`,
      restartFills ? 0n : state.fillCursor, fillCeiling, SCAN_LIMIT,
    );
    const protections = this.db.all<{ row: string; id: string; fillId: string; active: number }>(
      `SELECT CAST(rowid AS TEXT) AS row, id, CAST(fill_id AS TEXT) AS fillId,
        cancelled = 0 AND accepted_by IS NOT NULL AS active
       FROM exchange_futures_protection WHERE rowid > ? AND rowid <= ?
       ORDER BY rowid LIMIT ?`,
      restartProtections ? 0n : state.protectionCursor, protectionCeiling, SCAN_LIMIT,
    );
    const deficits = new Set<string>();
    let exits = 0;
    let unavailableMarks = 0;
    const record = (fillId: string, result: ReturnType<SandboxFuturesReductions['liquidate']>) => {
      if (result.state === 'SETTLED' && !result.replayed) exits += 1;
      if (result.state === 'UNAVAILABLE') unavailableMarks += 1;
      if (result.state === 'DEFERRED' && result.reason === 'DEFICIT') deficits.add(fillId);
    };
    for (const fill of fills) record(fill.id, this.reductions.liquidate(fill.buyer, fill.id, now));
    for (const protection of protections) {
      if (protection.active) record(protection.fillId, this.reductions.executeProtection(protection.id, now));
    }
    this.db.run(`UPDATE exchange_futures_schedule SET fill_cursor = ?, fill_ceiling = ?,
      protection_cursor = ?, protection_ceiling = ? WHERE slot = 1`,
    fills.length < SCAN_LIMIT ? fillCeiling : BigInt(fills.at(-1)!.id), fillCeiling,
    protections.length < SCAN_LIMIT ? protectionCeiling : BigInt(protections.at(-1)!.row), protectionCeiling);
    return { inspected: fills.length + protections.length, exits, unavailableMarks, deficits: [...deficits] };
  }

  private schedule(): Schedule {
    const stored = this.db.get<Omit<Schedule, 'fillCursor' | 'fillCeiling' | 'protectionCursor' | 'protectionCeiling'> &
      { fillCursor: string; fillCeiling: string; protectionCursor: string; protectionCeiling: string }>(
      `SELECT funding_interval_ms AS interval, funding_rate AS rate, insurance_limit AS insuranceLimit,
       observed_at AS observedAt, last_funded_slot AS fundedSlot,
       CAST(fill_cursor AS TEXT) AS fillCursor, CAST(fill_ceiling AS TEXT) AS fillCeiling,
       CAST(protection_cursor AS TEXT) AS protectionCursor, CAST(protection_ceiling AS TEXT) AS protectionCeiling
       FROM exchange_futures_schedule WHERE slot = 1`,
    );
    if (stored === undefined) throw new Error('Synthetic Futures schedule is missing');
    return { ...stored, fillCursor: BigInt(stored.fillCursor), fillCeiling: BigInt(stored.fillCeiling),
      protectionCursor: BigInt(stored.protectionCursor), protectionCeiling: BigInt(stored.protectionCeiling) };
  }
}
