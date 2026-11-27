/**
 * Child process of db-check.ts: writes until it is killed (SIGKILL), to test crash recovery.
 *   mode "orders":  market orders in a loop (every order is one transaction)
 *   mode "open-tx": opens a transaction, writes ledger rows, prints READY and never commits
 */
import { marketOrder, openStack } from './db-check-lib.ts';

const [path = '', mode = 'orders', userPrefix = 'u-', userCount = '10'] = process.argv.slice(2);
const stack = openStack(path, `c${process.pid}-`, false);
const users = Array.from({ length: Number(userCount) }, (_, i) => `${userPrefix}${i}`);
if (mode === 'open-tx') {
  stack.db.exec('BEGIN IMMEDIATE');
  for (let i = 0; i < 2000; i++) {
    const user = users[i % users.length] ?? 'x';
    stack.db.run("INSERT INTO demo_ledger (entry_id, user_id, kind, asset, amount, balance_after, order_id, created_at) VALUES (?, ?, 'TEST', 'USDT', '1', '1', NULL, 0)", `partial-${process.pid}-${i}`, user);
    stack.db.run("UPDATE demo_balances SET amount = amount WHERE user_id = ?", user);
  }
  process.stdout.write('READY\n');
  setInterval(() => undefined, 1000);
} else {
  process.stdout.write('READY\n');
  for (let i = 0; ; i++) marketOrder(stack.ledger, users[i % users.length] ?? 'x', `kill${process.pid}`, i);
}
