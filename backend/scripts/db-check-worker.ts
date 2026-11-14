/**
 * Worker thread of db-check.ts: its own connection to the same database file.
 *   reader: history page + open orders + balances of random users for `durationMs`
 *   writer: market orders for `durationMs` (own connection => real lock contention)
 */
import { parentPort, workerData } from 'node:worker_threads';
import { isBusy, marketOrder, nowMs, openStack } from './db-check-lib.ts';

interface Job {
  readonly path: string;
  readonly role: 'reader' | 'writer';
  readonly id: string;
  readonly durationMs: number;
  readonly users: readonly string[];
  readonly busyTimeoutMs: number;
}

const job = workerData as Job;
const stack = openStack(job.path, `${job.id}-`, false);
stack.db.exec(`PRAGMA busy_timeout = ${job.busyTimeoutMs}`);
const samples: number[] = [];
const at: number[] = [];
let ok = 0;
let busy = 0;
let other = 0;
const otherMessages = new Map<string, number>();
const end = nowMs() + job.durationMs;
let i = 0;
while (nowMs() < end) {
  const user = job.users[i % job.users.length] ?? 'x';
  const t = nowMs();
  try {
    if (job.role === 'reader') {
      stack.ledger.openOrders(user, null);
      stack.ledger.listOrders(user, { limit: 50, before: null, symbol: null });
      stack.ledger.balances(user);
    } else {
      marketOrder(stack.ledger, user, `${job.id}-w`, Math.floor(i / job.users.length));
    }
    ok += 1;
    samples.push(nowMs() - t);
    at.push(Date.now());
  } catch (error) {
    if (isBusy(error)) busy += 1;
    else {
      other += 1;
      const m = String((error as Error).message).slice(0, 120);
      otherMessages.set(m, (otherMessages.get(m) ?? 0) + 1);
    }
  }
  i += 1;
}
stack.db.close();
parentPort?.postMessage({ role: job.role, id: job.id, ok, busy, other, otherMessages: [...otherMessages], samples, at });
