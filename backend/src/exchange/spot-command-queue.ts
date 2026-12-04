import type { Database } from '../db/database.ts';
import type { SpotSide, SpotTif } from './spot-match.ts';

export type SpotCommand =
  | { kind: 'place'; symbol: string; side: SpotSide; limitPrice: string; quantity: string; tif: SpotTif }
  | { kind: 'cancel'; symbol: string; orderId: string };

type Json = null | boolean | string | number | Json[] | { [key: string]: Json };
type CommandRow = { sequence: string; accountId: string; payload: string; result: string | null };

function receipt(row: Pick<CommandRow, 'sequence' | 'result'>) {
  return {
    sequence: row.sequence,
    state: row.result === null ? 'PENDING' as const : 'PROCESSED' as const,
    result: row.result === null ? null : JSON.parse(row.result) as Json,
  };
}

export function isSpotSequence(value: string): boolean {
  return /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

// Sandbox client admission limits. Cancellation has reserved capacity but is
// also bounded, because bogus cancellations can otherwise flood the same queue.
export const SPOT_PENDING_LIMITS = Object.freeze({
  account: 64, accountWithCancelReserve: 80, market: 1024, marketWithCancelReserve: 1152,
});

export class SpotQueueFull extends Error {
  readonly scope: 'account' | 'market';
  constructor(scope: 'account' | 'market') {
    super('Spot command queue is busy; retry the same request later');
    this.name = 'SpotQueueFull';
    this.scope = scope;
  }
}

export class SpotCommandConflict extends Error {
  constructor() {
    super('Idempotency key already used with a different spot command');
    this.name = 'SpotCommandConflict';
  }
}

function validIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
}

function validateIntake(accountId: string, key: string, command: SpotCommand): void {
  if (!validIdentity(accountId) || accountId.startsWith('@') || !validIdentity(key) ||
      command === null || typeof command !== 'object' ||
      typeof command.symbol !== 'string' || !/^[A-Z0-9]{2,24}$/.test(command.symbol)) {
    throw new RangeError('Invalid spot command envelope');
  }
  // Reject malformed wire shapes before persistence. Business rules (ticks, funds,
  // prices and order ownership) remain the responsibility of the settlement worker.
  if (command.kind === 'place') {
    if ((command.side !== 'BUY' && command.side !== 'SELL') ||
        !['GTC', 'IOC', 'FOK', 'POST_ONLY'].includes(command.tif) ||
        typeof command.limitPrice !== 'string' || command.limitPrice.length > 48 ||
        typeof command.quantity !== 'string' || command.quantity.length > 48) {
      throw new RangeError('Invalid spot place envelope');
    }
  } else if (command.kind === 'cancel') {
    if (typeof command.orderId !== 'string' || command.orderId.length > 19) {
      throw new RangeError('Invalid spot cancel envelope');
    }
  } else {
    throw new RangeError('Invalid spot command kind');
  }
}

export class SpotCommandQueue {
  private readonly db: Database;

  private readonly now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.now = now;
    this.db = db;
  }

  // Internal fixture/offline producers may use unbounded enqueue. Every HTTP
  // submission must request bounded admission.
  enqueue(accountId: string, key: string, command: SpotCommand, bounded = false): { sequence: string; state: 'PENDING' | 'PROCESSED'; result: Json; replayed: boolean } {
    validateIntake(accountId, key, command);
    // Project known fields in a fixed order so semantically identical requests replay.
    const payload = JSON.stringify(command.kind === 'place'
      ? { kind: command.kind, symbol: command.symbol, side: command.side, limitPrice: command.limitPrice, quantity: command.quantity, tif: command.tif }
      : { kind: command.kind, symbol: command.symbol, orderId: command.orderId });
    return this.db.transaction(() => {
      const find = () => this.db.get<CommandRow>(
        'SELECT CAST(seq AS TEXT) AS sequence, payload, result FROM exchange_spot_commands WHERE account_id = ? AND idempotency_key = ?',
        accountId, key,
      );
      const prior = find();
      if (prior !== undefined) {
        if (prior.payload !== payload) throw new SpotCommandConflict();
        return { ...receipt(prior), replayed: true };
      }
      if (bounded) {
        const cancel = command.kind === 'cancel';
        const marketLimit = cancel ? SPOT_PENDING_LIMITS.marketWithCancelReserve : SPOT_PENDING_LIMITS.market;
        const accountLimit = cancel ? SPOT_PENDING_LIMITS.accountWithCancelReserve : SPOT_PENDING_LIMITS.account;
        // The existing partial index contains pending rows only. First bound
        // the market scan, including on databases with an old oversized backlog.
        if (this.db.get(
          'SELECT 1 FROM exchange_spot_commands INDEXED BY exchange_spot_commands_pending WHERE symbol = ? AND result IS NULL LIMIT 1 OFFSET ?',
          command.symbol, marketLimit - 1,
        ) !== undefined) throw new SpotQueueFull('market');
        if (this.db.get(
          'SELECT 1 FROM exchange_spot_commands INDEXED BY exchange_spot_commands_pending WHERE symbol = ? AND result IS NULL AND account_id = ? LIMIT 1 OFFSET ?',
          command.symbol, accountId, accountLimit - 1,
        ) !== undefined) throw new SpotQueueFull('account');
      }
      const timestamp = this.now();
      const enqueuedAt = Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : null;
      this.db.run(
        'INSERT INTO exchange_spot_commands(account_id, idempotency_key, symbol, payload, enqueued_at) VALUES (?, ?, ?, ?, ?)',
        accountId, key, command.symbol, payload, enqueuedAt,
      );
      return { ...receipt(find()!), replayed: false };
    });
  }

  get(accountId: string, sequence: string) {
    if (!isSpotSequence(sequence)) return null;
    const row = this.db.get<Pick<CommandRow, 'sequence' | 'result'>>(
      'SELECT CAST(seq AS TEXT) AS sequence, result FROM exchange_spot_commands WHERE seq = ? AND account_id = ?',
      sequence, accountId,
    );
    return row === undefined ? null : receipt(row);
  }

  /**
   * A future settlement worker must use the same database synchronously and perform only
   * transactional writes. The outcome and committed events become readable together.
   */
  processNext(symbol: string, settle: (command: SpotCommand, accountId: string, sequence: string) =>
    { result: Json; events: readonly Json[] }): string | null {
    return this.db.transaction(() => {
      const row = this.db.get<CommandRow>(
        'SELECT CAST(seq AS TEXT) AS sequence, account_id AS accountId, payload, result FROM exchange_spot_commands WHERE symbol = ? AND result IS NULL ORDER BY seq LIMIT 1',
        symbol,
      );
      if (row === undefined) return null;
      const outcome = settle(JSON.parse(row.payload) as SpotCommand, row.accountId, row.sequence);
      let sequence = BigInt(this.db.get<{ sequence: string }>(
        'SELECT CAST(COALESCE(MAX(seq), 0) AS TEXT) AS sequence FROM exchange_spot_outbox WHERE symbol = ?', symbol,
      )!.sequence);
      for (const event of outcome.events) {
        this.db.run('INSERT INTO exchange_spot_outbox(symbol, seq, command_seq, payload) VALUES (?, ?, ?, ?)',
          symbol, ++sequence, row.sequence, JSON.stringify(event));
      }
      this.db.run('UPDATE exchange_spot_commands SET result = ? WHERE seq = ?', JSON.stringify(outcome.result), row.sequence);
      return row.sequence;
    });
  }

  /** Cursor-based delivery is at least once. Consumers deduplicate by symbol and sequence. */
  readEvents(symbol: string, after: string, limit = 100): { sequence: string; payload: Json }[] {
    if (!/^(0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > 9223372036854775807n) throw new RangeError('Invalid event cursor');
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('Invalid event limit');
    return this.db.all<{ sequence: string; payload: string }>(
      'SELECT CAST(seq AS TEXT) AS sequence, payload FROM exchange_spot_outbox WHERE symbol = ? AND seq > ? ORDER BY seq LIMIT ?',
      symbol, after, limit,
    ).map((row) => ({ sequence: row.sequence, payload: JSON.parse(row.payload) as Json }));
  }
}
