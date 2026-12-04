import type { IndependentSpotExecution } from './independentSpotAccount.ts';
import { spotExecutionNotional } from './spotPortfolio.ts';

const columns = ['environment', 'trade_id', 'order_id', 'symbol', 'side', 'role', 'price', 'quantity', 'gross_quote_notional', 'fee', 'fee_asset', 'executed_at_utc'];

/** RFC 4180 CSV; no floating-point conversions or account identifiers. Import as text for precision. */
function cell(value: string): string {
  // Protect spreadsheet consumers even if future columns allow free-form text.
  const protectedValue = /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + protectedValue.replace(/"/g, '""') + '"';
}

export function spotExecutionsCsv(rows: readonly IndependentSpotExecution[]): string {
  return [columns, ...rows.map(row => [
    'sandbox', row.id, row.orderId, row.symbol, row.side, row.role, row.price, row.quantity,
    spotExecutionNotional(row), row.fee, row.feeAsset, new Date(row.executedAt).toISOString(),
  ])].map(values => values.map(cell).join(',')).join('\r\n') + '\r\n';
}
