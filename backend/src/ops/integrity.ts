import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import { checkSpotIntegrity } from '../exchange/spot-integrity.ts';

/**
 * Data integrity check of the DEMO accounting (Phase 10). Read-only; safe on a live database.
 *
 * Invariants (the same ones the ledger tests assert, now checkable on real data):
 *  1. PRAGMA integrity_check is "ok" and PRAGMA foreign_key_check is empty.
 *  2. For every (user, asset): the sum of demo_ledger.amount equals the FREE balance (demo_balances.amount).
 *  3. For every (user, asset): demo_balances.locked equals what the open orders still reserve.
 *  4. No negative free or locked amounts; every stored amount parses as a decimal.
 *  5. An open order (is_open = 1) has a non-final status; a closed one reserves nothing.
 *
 * The report names the invariant and the account id, never e-mail addresses or amounts of other users.
 */
export interface IntegrityViolation {
  readonly check: string;
  readonly userId: string | null;
  readonly asset: string | null;
  readonly detail: string;
}

export interface IntegrityReport {
  readonly ok: boolean;
  readonly checkedAccounts: number;
  readonly violations: readonly IntegrityViolation[];
  /** true when more violations exist than the list holds. */
  readonly truncated: boolean;
  readonly durationMs: number;
}

const MAX_VIOLATIONS = 100;

function dec(value: string): Decimal | null {
  return Decimal.tryParse(value);
}

export function checkIntegrity(db: Database, now: () => number = Date.now, sandboxSpot = false): IntegrityReport {
  const started = now();
  const violations: IntegrityViolation[] = [];
  let total = 0;
  const add = (check: string, userId: string | null, asset: string | null, detail: string): void => {
    total += 1;
    if (violations.length < MAX_VIOLATIONS) violations.push({ check, userId, asset, detail });
  };

  const integrity = db.all<{ integrity_check: string }>('PRAGMA integrity_check');
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') add('sqlite_integrity', null, null, `integrity_check reported ${integrity.length} problem(s)`);
  for (const row of db.all<{ table: string }>('PRAGMA foreign_key_check').slice(0, 20)) add('foreign_key', null, null, 'a row in table ' + String(row.table) + ' points to a missing parent');

  const free = new Map<string, Decimal>();
  const lockedStored = new Map<string, Decimal>();
  const accounts = new Set<string>();
  const key = (userId: string, asset: string): string => `${userId}\u0000${asset}`;

  for (const row of db.all<{ user_id: string; asset: string; amount: string; locked: string }>('SELECT user_id, asset, amount, locked FROM demo_balances')) {
    accounts.add(row.user_id);
    const a = dec(row.amount);
    const l = dec(row.locked);
    if (a === null || l === null) {
      add('decimal_format', row.user_id, row.asset, 'balance is not a decimal number');
      continue;
    }
    if (a.isNegative()) add('negative_balance', row.user_id, row.asset, 'free amount is negative');
    if (l.isNegative()) add('negative_locked', row.user_id, row.asset, 'locked amount is negative');
    free.set(key(row.user_id, row.asset), a);
    lockedStored.set(key(row.user_id, row.asset), l);
  }

  const ledgerSum = new Map<string, Decimal>();
  for (const row of db.all<{ user_id: string; asset: string; amount: string }>('SELECT user_id, asset, amount FROM demo_ledger')) {
    const a = dec(row.amount);
    if (a === null) {
      add('decimal_format', row.user_id, row.asset, 'ledger amount is not a decimal number');
      continue;
    }
    const k = key(row.user_id, row.asset);
    ledgerSum.set(k, (ledgerSum.get(k) ?? Decimal.ZERO).add(a));
  }

  const reserved = new Map<string, Decimal>();
  for (const row of db.all<{ user_id: string; order_id: string; locked: string; asset: string | null; is_open: number; status: string }>(
    "SELECT user_id, order_id, locked, json_extract(payload, '$.lockedAsset') AS asset, is_open, status FROM demo_orders WHERE is_open = 1 OR locked <> '0'",
  )) {
    const l = dec(row.locked);
    if (l === null || row.asset === null) {
      add('decimal_format', row.user_id, row.asset, 'order reservation is unreadable');
      continue;
    }
    if (Number(row.is_open) !== 1 && !l.isZero()) add('closed_order_reserves', row.user_id, row.asset, 'a closed order still holds a reservation');
    if (Number(row.is_open) === 1 && ['FILLED', 'CANCELED', 'CANCELLED', 'REJECTED', 'EXPIRED'].includes(row.status)) add('open_but_final', row.user_id, row.asset, `order is open but status is ${row.status}`);
    const k = key(row.user_id, row.asset);
    reserved.set(k, (reserved.get(k) ?? Decimal.ZERO).add(l));
  }

  const keys = new Set([...free.keys(), ...ledgerSum.keys(), ...lockedStored.keys(), ...reserved.keys()]);
  for (const k of keys) {
    const [userId = '', asset = ''] = k.split('\u0000');
    const f = free.get(k) ?? Decimal.ZERO;
    const s = ledgerSum.get(k) ?? Decimal.ZERO;
    if (f.toString() !== s.toString()) add('ledger_vs_balance', userId, asset, 'the ledger does not add up to the free balance');
    const l = lockedStored.get(k) ?? Decimal.ZERO;
    const r = reserved.get(k) ?? Decimal.ZERO;
    if (l.toString() !== r.toString()) add('locked_vs_orders', userId, asset, 'locked funds differ from what open orders reserve');
    accounts.add(userId);
  }

  if (sandboxSpot) checkSpotIntegrity(db, ({ check, userId, asset, detail }) => add(check, userId, asset, detail));
  return { ok: total === 0, checkedAccounts: accounts.size, violations, truncated: total > violations.length, durationMs: now() - started };
}
