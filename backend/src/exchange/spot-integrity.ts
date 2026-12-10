import { Decimal } from '../common/decimal.ts';
import type { Database } from '../db/database.ts';
import type { IntegrityViolation } from '../ops/integrity.ts';
import { SPOT_FEE_ACCOUNT } from './spot-fees.ts';
import {
  isSpotUserAccountId, SPOT_WITHDRAWAL_FEE, SPOT_WITHDRAWAL_HOLD_PREFIX, SPOT_WITHDRAWAL_PAYOUT,
  SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_SETTLE_PREFIX, SpotLedger,
} from './spot-ledger.ts';

type Total = { accountId: string; asset: string; expected: Decimal; actual: Decimal };

/** Rebuild sandbox balance expectations from the journal, open orders and stored fills. */
export function checkSpotIntegrity(db: Database, report: (violation: IntegrityViolation) => void): void {
  db.transaction(() => {
    try {
      for (const mismatch of new SpotLedger(db).reconcile()) {
        report({ check: 'spot_journal_vs_balance', userId: mismatch.accountId, asset: mismatch.asset,
          detail: `spot journal differs from the ${mismatch.bucket} projection` });
      }
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      report({ check: 'spot_invalid_amount', userId: null, asset: null, detail: 'spot journal or balance contains an invalid amount' });
    }

    checkDeposits(db, report);
    checkWithdrawalReserves(db, report);
    checkWithdrawalSettlements(db, report);

    const totals = new Map<string, Total>();
    const record = (accountId: string, asset: string, text: string, field: 'expected' | 'actual') => {
      const amount = Decimal.tryParse(text);
      if (amount === null || amount.isNegative()) {
        report({ check: 'spot_invalid_amount', userId: accountId, asset, detail: 'spot reserve or fee amount is invalid' });
        return;
      }
      const key = JSON.stringify([accountId, asset]);
      const item = totals.get(key) ?? { accountId, asset, expected: Decimal.ZERO, actual: Decimal.ZERO };
      item[field] = item[field].add(amount);
      totals.set(key, item);
    };

    for (const order of db.iterate<{ accountId: string; side: 'BUY' | 'SELL'; price: string; resting: string; base: string; quote: string }>(
      `SELECT o.account_id AS accountId, o.side, o.price, o.resting,
         i.rules ->> '$.base' AS base, i.rules ->> '$.quote' AS quote
       FROM exchange_spot_orders o JOIN exchange_spot_instruments i ON i.symbol = o.symbol WHERE o.resting <> '0'`,
    )) {
      const price = Decimal.tryParse(order.price);
      const resting = Decimal.tryParse(order.resting);
      const asset = order.side === 'BUY' ? order.quote : order.base;
      if (!price?.isPositive() || !resting?.isPositive()) {
        report({ check: 'spot_invalid_amount', userId: order.accountId, asset, detail: 'open spot order contains an invalid price or quantity' });
        continue;
      }
      record(order.accountId, asset, (order.side === 'BUY' ? price.mul(resting) : resting).toString(), 'expected');
    }
    for (const fill of db.iterate<{ side: 'BUY' | 'SELL'; makerFee: string; takerFee: string; base: string; quote: string }>(
      `SELECT o.side, t.maker_fee AS makerFee, t.taker_fee AS takerFee,
         i.rules ->> '$.base' AS base, i.rules ->> '$.quote' AS quote
       FROM exchange_spot_trades t JOIN exchange_spot_instruments i ON i.symbol = t.symbol
       JOIN exchange_spot_orders o ON o.seq = t.taker_seq
       WHERE t.maker_fee <> '0' OR t.taker_fee <> '0'`,
    )) {
      record(SPOT_FEE_ACCOUNT, fill.base, fill.side === 'BUY' ? fill.takerFee : fill.makerFee, 'expected');
      record(SPOT_FEE_ACCOUNT, fill.quote, fill.side === 'BUY' ? fill.makerFee : fill.takerFee, 'expected');
    }
    for (const balance of db.iterate<{ accountId: string; asset: string; amount: string }>(
      "SELECT account_id AS accountId, asset, amount FROM exchange_spot_balances WHERE bucket = 'LOCKED' OR (account_id = ? AND bucket = 'AVAILABLE')",
      SPOT_FEE_ACCOUNT,
    )) {
      record(balance.accountId, balance.asset, balance.amount, 'actual');
    }
    for (const { accountId, asset, expected, actual } of totals.values()) {
      if (actual.eq(expected)) continue;
      const fees = accountId === SPOT_FEE_ACCOUNT;
      report({ check: fees ? 'spot_fees_vs_trades' : 'spot_locked_vs_orders', userId: accountId, asset,
        detail: fees ? 'spot fee account differs from recorded trade fees' : 'spot locked funds differ from open orders' });
    }
  });
}

function checkWithdrawalReserves(db: Database, report: (violation: IntegrityViolation) => void): void {
  const installed = db.all(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('exchange_spot_withdrawal_approvals', 'exchange_spot_withdrawals')`).length;
  const check = 'spot_withdrawals_vs_journal';
  if (installed !== 2) {
    if (installed === 1) report({ check, userId: null, asset: null, detail: 'spot withdrawal reserve schema is incomplete' });
    for (const row of db.iterate<{ asset: string }>(
      'SELECT asset FROM exchange_spot_journal WHERE reference GLOB ? OR from_account = ? OR to_account = ?',
      SPOT_WITHDRAWAL_HOLD_PREFIX + '*', SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_RESERVE,
    )) {
      report({ check, userId: null, asset: row.asset, detail: 'spot withdrawal reserve has no admitted operation' });
    }
    return;
  }
  for (const row of db.iterate<{
    wallet: string | null; asset: string | null; gross: string | null; fee: string; validPosting: number | null;
  }>(`
    SELECT a.wallet, a.asset, a.gross, w.fee,
      a.decision = 'ALLOW' AND w.admitted_at < a.expires_at AND j.from_account = a.wallet AND
      j.from_bucket = 'AVAILABLE' AND j.to_account = ? AND j.to_bucket = 'AVAILABLE' AND
      j.asset = a.asset AND j.amount = a.gross AS validPosting
    FROM exchange_spot_withdrawals w LEFT JOIN exchange_spot_withdrawal_approvals a USING (operation_id)
    LEFT JOIN exchange_spot_journal j ON j.reference = ? || w.operation_id AND j.line = 0
  `, SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_HOLD_PREFIX)) {
    const gross = Decimal.tryParse(row.gross);
    const fee = Decimal.tryParse(row.fee);
    if (row.validPosting !== 1 || row.wallet === null || !isSpotUserAccountId(row.wallet) ||
        gross === null || fee === null || fee.isNegative() || !gross.gt(fee) ||
        gross.toString() !== row.gross || fee.toString() !== row.fee) {
      report({ check, userId: row.wallet, asset: row.asset, detail: 'spot withdrawal hold differs from recorded admission' });
    }
  }
  for (const row of db.iterate<{ asset: string }>(`
    SELECT j.asset FROM exchange_spot_journal j
    LEFT JOIN exchange_spot_withdrawals w ON j.reference GLOB ? AND w.operation_id = substr(j.reference, ?)
    WHERE (j.reference GLOB ? OR ((j.from_account = ? OR j.to_account = ?) AND j.reference NOT GLOB ?))
      AND (w.operation_id IS NULL OR j.line <> 0)
  `, SPOT_WITHDRAWAL_HOLD_PREFIX + '*', SPOT_WITHDRAWAL_HOLD_PREFIX.length + 1,
  SPOT_WITHDRAWAL_HOLD_PREFIX + '*', SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_RESERVE, SPOT_WITHDRAWAL_SETTLE_PREFIX + '*')) {
    report({ check, userId: null, asset: row.asset, detail: 'unexpected spot withdrawal reserve posting' });
  }
}

function checkWithdrawalSettlements(db: Database, report: (violation: IntegrityViolation) => void): void {
  const check = 'spot_withdrawals_vs_journal';
  const installed = db.all(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name IN ('exchange_spot_withdrawal_lab', 'exchange_spot_withdrawal_dispatch')`).length;
  const expected = new Map<string, { asset: string; toAccount: string; amount: string }>();
  const postingKey = (reference: string, line: number) => reference + ':' + line;
  if (installed === 1) report({ check, userId: null, asset: null, detail: 'spot withdrawal dispatch schema is incomplete' });
  if (installed === 2) {
    for (const row of db.iterate<{
      operationId: string; status: string; txId: string | null; simulatorId: string | null; asset: string | null;
      wallet: string | null; gross: string | null; fee: string | null;
    }>(`
      SELECT d.operation_id AS operationId, d.status, d.tx_id AS txId, l.simulator_id AS simulatorId,
        a.asset, a.wallet, a.gross, w.fee FROM exchange_spot_withdrawal_dispatch d
      LEFT JOIN exchange_spot_withdrawals w USING(operation_id)
      LEFT JOIN exchange_spot_withdrawal_approvals a USING(operation_id)
      LEFT JOIN exchange_spot_withdrawal_lab l USING(simulator_id)
    `)) {
      const gross = Decimal.tryParse(row.gross), fee = Decimal.tryParse(row.fee);
      const knownTx = row.txId !== null && /^sbxout-[0-9a-f]{32}$/.test(row.txId);
      const validState = row.status === 'BROADCAST_UNKNOWN' ? row.txId === null
        : (row.status === 'BROADCAST' || row.status === 'COMPLETED') && knownTx;
      if (!validState || !row.simulatorId || !/^[0-9a-f]{32}$/.test(row.simulatorId) ||
          row.asset === null || !gross || !fee || fee.isNegative() || !gross.gt(fee)) {
        report({ check, userId: row.wallet, asset: row.asset, detail: 'invalid spot withdrawal dispatch record' });
        continue;
      }
      if (row.status !== 'COMPLETED') continue;
      const reference = SPOT_WITHDRAWAL_SETTLE_PREFIX + row.operationId;
      expected.set(postingKey(reference, 0), { asset: row.asset, toAccount: SPOT_WITHDRAWAL_PAYOUT, amount: gross.sub(fee).toString() });
      if (fee.isPositive()) expected.set(postingKey(reference, 1),
        { asset: row.asset, toAccount: SPOT_WITHDRAWAL_FEE, amount: fee.toString() });
    }
  }
  for (const row of db.iterate<{
    reference: string; line: number; asset: string; amount: string;
    from_account: string; from_bucket: string; to_account: string; to_bucket: string;
  }>(`
    SELECT reference, line, asset, amount, from_account, from_bucket, to_account, to_bucket
    FROM exchange_spot_journal WHERE reference GLOB ? OR from_account IN (?, ?) OR to_account IN (?, ?)
  `, SPOT_WITHDRAWAL_SETTLE_PREFIX + '*', SPOT_WITHDRAWAL_PAYOUT, SPOT_WITHDRAWAL_FEE, SPOT_WITHDRAWAL_PAYOUT, SPOT_WITHDRAWAL_FEE)) {
    const key = postingKey(row.reference, row.line);
    const entry = expected.get(key);
    if (!entry || entry.asset !== row.asset || entry.amount !== row.amount || entry.toAccount !== row.to_account ||
        row.from_account !== SPOT_WITHDRAWAL_RESERVE || row.from_bucket !== 'AVAILABLE' || row.to_bucket !== 'AVAILABLE') {
      report({ check, userId: null, asset: row.asset, detail: 'unexpected spot withdrawal settlement posting' });
    }
    expected.delete(key);
  }
  for (const { asset } of expected.values()) {
    report({ check, userId: null, asset, detail: 'missing spot withdrawal settlement posting' });
  }
}

function checkDeposits(db: Database, report: (violation: IntegrityViolation) => void): void {
  const installed = db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'exchange_spot_deposits'");
  if (installed.length === 0) {
    // Older backups have no deposit tables and cannot contain credits issued by the new service.
    for (const credit of db.iterate<{ accountId: string; asset: string }>(
      "SELECT to_account AS accountId, asset FROM exchange_spot_journal WHERE reference GLOB 'sandbox-deposit:*'",
    )) {
      report({ check: 'spot_deposits_vs_journal', userId: credit.accountId, asset: credit.asset, detail: 'spot deposit credit has no operation' });
    }
    return;
  }
  for (const deposit of db.iterate<{ accountId: string; asset: string }>(`
    SELECT a.account_id AS accountId, a.asset
    FROM exchange_spot_deposits d JOIN exchange_spot_deposit_addresses a USING(address)
    LEFT JOIN exchange_spot_journal j ON j.reference = 'sandbox-deposit:' || d.tx_id AND j.line = 0
    WHERE d.credited = 1 AND (
      j.from_account IS NOT '@sandbox' OR j.from_bucket IS NOT 'ISSUANCE' OR
      j.to_account IS NOT a.account_id OR j.to_bucket IS NOT 'AVAILABLE' OR j.asset IS NOT a.asset OR j.amount IS NOT d.amount
    )
  `)) {
    report({ check: 'spot_deposits_vs_journal', userId: deposit.accountId, asset: deposit.asset, detail: 'spot deposit credit differs from recorded operation' });
  }
  for (const credit of db.iterate<{ accountId: string; asset: string }>(`
    SELECT j.to_account AS accountId, j.asset FROM exchange_spot_journal j
    LEFT JOIN exchange_spot_deposits d ON d.tx_id = substr(j.reference, length('sandbox-deposit:') + 1)
    WHERE j.reference GLOB 'sandbox-deposit:*' AND (d.credited IS NOT 1 OR j.line <> 0)
  `)) {
    report({ check: 'spot_deposits_vs_journal', userId: credit.accountId, asset: credit.asset, detail: 'spot deposit credit has no matching credited operation' });
  }
}
