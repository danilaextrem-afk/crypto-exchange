/**
 * Database check of VeltriX: measures the SQLite layer on a temporary database of realistic volume and
 * writes the numbers to docs/final/db-check-result.json (these are LOCAL measurements, not production).
 *
 *   node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/db-check.ts \
 *        [--users 5000] [--ledger-rows 500000] [--out ../docs/final/db-check-result.json]
 *
 * Real DemoLedger + SystemLedger + ReconciliationService on a real SQLite file (WAL, synchronous=NORMAL,
 * exactly the pragmas of src/db/database.ts). Nothing is asserted here except at the end: the script exits
 * non-zero when an integrity, reconciliation, backup or crash-recovery check fails.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, freemem, tmpdir, totalmem, platform, arch, release } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Database, migrate } from '../src/db/database.ts';
import { CommunityService } from '../src/community/community-service.ts';
import { POST_FROM } from '../src/community/community-service.ts';
import { FuturesService } from '../src/futures/futures-service.ts';
import { NotificationsService } from '../src/notifications/notifications-service.ts';
import { Decimal } from '../src/common/decimal.ts';
import { silentLogger } from '../src/common/logger.ts';
import { demoConfig } from '../tests/ledger-harness.ts';
import { openDatabase } from '../src/db/database.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { WAKE_QUERY } from '../src/demo-trading/demo-ledger.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';
import { limitOrder } from '../tests/ledger-harness.ts';
import { addUsers, isBusy, marketOrder, nowMs, openStack, stats } from './db-check-lib.ts';
import type { Stack, Stats } from './db-check-lib.ts';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? fallback) : fallback;
};
const USERS = Number(arg('users', '5000'));
const LEDGER_TARGET = Number(arg('ledger-rows', '500000'));
const OUT = resolve(arg('out', new URL('../../docs/final/db-check-result.json', import.meta.url).pathname));
const dir = mkdtempSync(join(tmpdir(), 'vx-dbcheck-'));
const failures: string[] = [];
const fail = (message: string): void => {
  failures.push(message);
  console.error('FAIL:', message);
};
const log = (message: string): void => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${message}`);
const started = Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const count = (db: Database, table: string): number => Number(db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0);
const mb = (bytes: number): number => Math.round((bytes / 1048576) * 10) / 10;
const sizeOf = (path: string): number => ['', '-wal'].reduce((sum, ext) => sum + (existsSync(path + ext) ? statSync(path + ext).size : 0), 0);

const TABLES = ['users', 'demo_accounts', 'demo_balances', 'demo_orders', 'demo_trades', 'demo_ledger', 'demo_positions', 'system_ledger', 'system_balances'];

function checksum(db: Database, table: string): string {
  const hash = createHash('sha256');
  const hasSeq = ['demo_orders', 'demo_trades', 'demo_ledger', 'system_ledger'].includes(table);
  if (!hasSeq) {
    for (const row of db.all(`SELECT * FROM ${table} ORDER BY 1, 2`)) hash.update(JSON.stringify(row));
    return hash.digest('hex');
  }
  let last = 0;
  for (;;) {
    const rows = db.all<{ seq: number }>(`SELECT * FROM ${table} WHERE seq > ? ORDER BY seq LIMIT 50000`, last);
    if (rows.length === 0) break;
    for (const row of rows) hash.update(JSON.stringify(row));
    last = Number(rows[rows.length - 1]?.seq);
  }
  return hash.digest('hex');
}

const snapshot = (db: Database) => Object.fromEntries(TABLES.map((t) => [t, { rows: count(db, t), sha256: checksum(db, t) }]));

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t = nowMs();
  const value = fn();
  return { value, ms: Math.round((nowMs() - t) * 100) / 100 };
}

function measure(iterations: number, fn: (i: number) => void, warmup = 200): Stats {
  for (let i = 0; i < warmup; i++) fn(i);
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const t = nowMs();
    fn(i);
    samples.push(nowMs() - t);
  }
  return stats(samples);
}

interface WorkerResult {
  role: string;
  id: string;
  ok: number;
  busy: number;
  other: number;
  otherMessages: Array<[string, number]>;
  samples: number[];
  at: number[];
}

function runWorker(path: string, role: 'reader' | 'writer', id: string, durationMs: number, users: readonly string[], busyTimeoutMs = 5000): Promise<WorkerResult> {
  return new Promise((resolveWorker, reject) => {
    const worker = new Worker(new URL('./db-check-worker.ts', import.meta.url), { workerData: { path, role, id, durationMs, users, busyTimeoutMs } });
    worker.once('message', (m: WorkerResult) => resolveWorker(m));
    worker.once('error', reject);
  });
}

const inWindow = (r: WorkerResult, from: number, to: number): number[] => r.samples.filter((_, i) => (r.at[i] ?? 0) >= from && (r.at[i] ?? 0) <= to);

function planOf(db: Database, sql: string, params: Array<string | number>): { plan: string[]; fullScans: string[] } {
  const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
  return { plan, fullScans: plan.filter((d) => /^SCAN /.test(d) && !/USING (COVERING )?INDEX/.test(d)) };
}

async function main(): Promise<void> {
  const result: Record<string, unknown> = {};
  const dbPath = join(dir, 'main.db');

  // ---- 0. machine ------------------------------------------------------------------------------------------
  result.machine = {
    note: 'LOCAL measurement on a shared sandbox, not production. The generator and the database run on the same machine.',
    cpus: cpus().length,
    cpuModel: cpus()[0]?.model ?? 'unknown',
    totalMemMb: Math.round(totalmem() / 1048576),
    freeMemMbAtStart: Math.round(freemem() / 1048576),
    platform: `${platform()} ${release()} ${arch()}`,
    node: process.version,
    tempDir: 'os.tmpdir() (filesystem not recorded)',
    startedAt: new Date(started).toISOString(),
  };

  // ---- 1. migration: empty -> latest, idempotent ------------------------------------------------------------
  {
    const path = join(dir, 'migrate.db');
    const db = new Database(path);
    const first = timed(() => migrate(db));
    const schema1 = JSON.stringify(db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'));
    const second = timed(() => migrate(db));
    const schema2 = JSON.stringify(db.all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'));
    const versions = db.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version').map((r) => Number(r.version));
    const integrity = db.all<{ integrity_check: string }>('PRAGMA integrity_check').map((r) => r.integrity_check);
    const fk = db.all('PRAGMA foreign_key_check');
    const expected = MIGRATIONS.map((m) => m.version);
    const idempotent = second.value.applied.length === 0 && schema1 === schema2;
    if (!idempotent) fail('migration re-run changed something');
    if (JSON.stringify(versions) !== JSON.stringify(expected)) fail('recorded versions differ from MIGRATIONS');
    if (integrity[0] !== 'ok' || fk.length !== 0) fail('migrated empty database failed integrity/foreign_key_check');
    result.migration = {
      fromEmptyAppliedCount: first.value.applied.length,
      latestVersion: first.value.version,
      firstRunMs: first.ms,
      rerunApplied: second.value.applied,
      rerunMs: second.ms,
      schemaUnchangedByRerun: schema1 === schema2,
      recordedVersionsMatchMigrations: JSON.stringify(versions) === JSON.stringify(expected),
      integrityCheck: integrity[0],
      foreignKeyViolations: fk.length,
    };
    db.close();
  }

  // ---- 2. seed ---------------------------------------------------------------------------------------------
  const stack: Stack = openStack(dbPath, 's-');
  const { db, ledger } = stack;
  const users = addUsers(db, 'u-', USERS);
  const counters = new Array<number>(USERS).fill(0);
  let placed = 0;
  const seedStart = nowMs();
  for (;;) {
    for (let i = 0; i < 5000; i++) {
      const u = placed % USERS;
      marketOrder(ledger, users[u] ?? 'x', 'm', counters[u] ?? 0);
      counters[u] = (counters[u] ?? 0) + 1;
      placed += 1;
    }
    if (count(db, 'demo_ledger') >= LEDGER_TARGET) break;
    if (placed % 50000 === 0) log(`seeded ${placed} market orders`);
  }
  const marketOrders = placed;
  let limitCount = 0;
  for (let u = 0; u < USERS; u++) {
    for (let k = 0; k < 3; k++) {
      ledger.placeOrder(users[u] ?? 'x', limitOrder(`l-${k}`, 'BUY', '0.001', '40000.00'));
      limitCount += 1;
    }
  }
  const seedMs = nowMs() - seedStart;
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.exec('PRAGMA optimize');
  log(`seed done: ${marketOrders} market + ${limitCount} limit orders in ${(seedMs / 1000).toFixed(0)}s`);
  const sizes = Object.fromEntries(['users', 'demo_orders', 'demo_trades', 'demo_ledger', 'system_ledger', 'demo_balances', 'demo_positions'].map((t) => [t, count(db, t)]));
  result.dataset = {
    users: USERS,
    rows: sizes,
    openLimitOrders: Number(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM demo_orders WHERE is_open = 1')?.n),
    fileMb: mb(sizeOf(dbPath)),
    seedThroughputOrdersPerSec: Math.round(((marketOrders + limitCount) / seedMs) * 1000),
    note: 'Built through the real DemoLedger (market and limit orders), so every row is a real posting with its system-ledger counterpart. Requested ledger rows: ' + LEDGER_TARGET,
    pragmas: {
      journal_mode: db.get<{ journal_mode: string }>('PRAGMA journal_mode')?.journal_mode,
      synchronous: db.get<{ synchronous: number }>('PRAGMA synchronous')?.synchronous,
      busy_timeout: db.get<{ timeout: number }>('PRAGMA busy_timeout')?.timeout,
      foreign_keys: db.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys,
      secure_delete: db.get<{ secure_delete: number }>('PRAGMA secure_delete')?.secure_delete,
      page_size: db.get<{ page_size: number }>('PRAGMA page_size')?.page_size,
    },
  };

  // ---- 3. hot read queries ---------------------------------------------------------------------------------
  const pick = (i: number): string => users[(i * 2654435761) % USERS] ?? 'x';
  const cursors = new Map<string, number | null>();
  const cursorOf = (u: string): number | null => {
    if (!cursors.has(u)) {
      const first = ledger.listOrders(u, { limit: 10, before: null, symbol: null });
      cursors.set(u, first.nextCursor === null ? null : Number(first.nextCursor));
    }
    return cursors.get(u) ?? null;
  };
  const N = 3000;
  const queries: Record<string, Stats> = {};
  queries['idempotency lookup (user_id, client_order_id)'] = measure(N, (i) => db.get('SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', pick(i), 'm-0'));
  queries['open orders of a user (INDEXED BY demo_orders_user_open)'] = measure(N, (i) => ledger.openOrders(pick(i), null));
  queries['open orders of a user, one symbol'] = measure(N, (i) => ledger.openOrders(pick(i), 'BTCUSDT'));
  queries['open-order count of a user (placement pre-check)'] = measure(N, (i) => db.get("SELECT COUNT(*) AS n FROM demo_orders WHERE user_id = ? AND is_open = 1", pick(i)));
  queries['order history, first page (50)'] = measure(N, (i) => ledger.listOrders(pick(i), { limit: 50, before: null, symbol: null }));
  queries['order history, second page via cursor (50)'] = measure(N, (i) => ledger.listOrders(pick(i), { limit: 50, before: cursorOf(pick(i)), symbol: null }));
  queries['order history, first page filtered by symbol'] = measure(N, (i) => ledger.listOrders(pick(i), { limit: 50, before: null, symbol: 'BTCUSDT' }));
  queries['trade history, first page (50)'] = measure(N, (i) => ledger.listTrades(pick(i), { limit: 50, before: null, symbol: null }));
  queries['ledger history, first page (50)'] = measure(N, (i) => ledger.listLedger(pick(i), { limit: 50, before: null }));
  queries['balances of a user'] = measure(N, (i) => ledger.balances(pick(i)));
  queries['single order by id'] = measure(N, (i) => db.get('SELECT payload FROM demo_orders WHERE user_id = ? AND order_id = ?', pick(i), 'nope'));
  queries['matcher wake query (market at 60000: no waiting order is due; 15000 are open)'] = measure(500, () =>
    db.all(WAKE_QUERY, 'BTCUSDT', 'BUY', 'DOWN', 60060.5, 'BTCUSDT', 'BUY', 'UP', 60060.5, 'BTCUSDT', 'SELL', 'UP', 59940, 'BTCUSDT', 'SELL', 'DOWN', 59940),
  );
  queries['user ledger sum (reconciliation, per user)'] = measure(N, (i) => db.all('SELECT asset, amount FROM demo_ledger WHERE user_id = ?', pick(i)));
  result.hotQueriesLocal = { iterations: N, randomUsers: true, queries };
  log('hot queries done');

  // ---- 3b. futures (open / close) and the community feed ---------------------------------------------------
  {
    let fid = 0;
    const futures = new FuturesService({ db, config: demoConfig({ maxOpenOrders: 50, maxNotional: Decimal.parse('1000000') }), quoteAsset: 'USDT', pairs: stack.directory, ledger, clock: stack.clock, logger: silentLogger, idFactory: () => `fx-${++fid}`, accounting: stack.system });
    const FU = Math.min(USERS, 1000);
    const D2 = (t: string): Decimal => Decimal.parse(t);
    // Seed: every futures user gets 3 closed positions (history) and 1 open one; the open/close are the real service calls.
    const seedFut = nowMs();
    for (let u = 0; u < FU; u++) {
      const uid = users[u] ?? 'x';
      for (let k = 0; k < 3; k++) {
        const pos = futures.open(uid, { clientRequestId: `fs-o-${k}`, symbol: 'BTCUSDT', side: k % 2 === 0 ? 'LONG' : 'SHORT', leverage: 5, margin: D2('100') }).position;
        futures.close(uid, { clientRequestId: `fs-c-${k}`, positionId: pos.positionId, quantity: null });
      }
      futures.open(uid, { clientRequestId: 'fs-open', symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: D2('100') });
    }
    const futSeedMs = nowMs() - seedFut;
    let fk = 0;
    const futOpenClose: number[] = [];
    const futOpen: number[] = [];
    const futClose: number[] = [];
    for (let i = 0; i < 1500; i++) {
      const uid = users[(i * 7) % FU] ?? 'x';
      fk += 1;
      const t0 = nowMs();
      const pos = futures.open(uid, { clientRequestId: `fm-o-${fk}`, symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: D2('50') }).position;
      const t1 = nowMs();
      futures.close(uid, { clientRequestId: `fm-c-${fk}`, positionId: pos.positionId, quantity: null });
      const t2 = nowMs();
      futOpen.push(t1 - t0);
      futClose.push(t2 - t1);
      futOpenClose.push(t2 - t0);
    }
    const futQueries: Record<string, Stats> = {
      'futures open (full service call, one transaction)': stats(futOpen),
      'futures close (full service call, one transaction)': stats(futClose),
      'futures open + close pair': stats(futOpenClose),
      'futures open positions of a user (incl. liquidation check)': measure(N, (i) => futures.openPositions(users[(i * 7) % FU] ?? 'x')),
      'futures history, first page (50)': measure(N, (i) => futures.history(users[(i * 7) % FU] ?? 'x', { limit: 50, before: null })),
      'futures liquidation check (all open positions)': measure(500, () => futures.checkLiquidations()),
    };

    // Community: 300 profiles, 30000 posts (4 comments on the first 10000), a feed whose author filter is selective.
    const notifications = new NotificationsService({ db, clock: stack.clock });
    let cid = 0;
    const community = new CommunityService({ db, clock: stack.clock, notifications, audit: () => undefined, idFactory: () => `c${++cid}` });
    const AUTHORS = 300;
    const POSTS = 30000;
    const t = Date.now();
    db.transaction(() => {
      for (let a = 0; a < AUTHORS; a++) db.run('INSERT INTO community_profiles (user_id, id, display_name, name_key, bio, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', users[a] ?? 'x', `prof-${a}`, `Trader ${a}`, `trader ${a}`, '', t, t);
      for (let i = 0; i < POSTS; i++) {
        // Author 0 posted once in the first 10 posts only: the selective-author case a reader opens from a profile page.
        const author = users[i === 3 ? 0 : 1 + (i % (AUTHORS - 1))] ?? 'x';
        db.run('INSERT INTO community_posts (id, author_id, body, text_key, created_at, deleted_at, hidden_at) VALUES (?, ?, ?, ?, ?, ?, ?)', `post-${i}`, author, `post body ${i} `.repeat(10), `k${i}`, t + i, i % 50 === 0 ? t : null, i % 97 === 0 ? t : null);
      }
      for (let i = 0; i < 10000; i++) for (let k = 0; k < 4; k++) db.run('INSERT INTO community_comments (id, post_id, author_id, body, text_key, created_at) VALUES (?, ?, ?, ?, ?, ?)', `cm-${i}-${k}`, `post-${i * 3 + 1}`, users[1 + ((i + k) % (AUTHORS - 1))] ?? 'x', 'comment', `ck${i}-${k}`, t + i);
    });
    const viewer = users[5] ?? 'x';
    const selective = 'prof-0';
    const feedCursor = Number(community.listPosts(viewer, { limit: 20, before: null, authorProfileId: null }).nextCursor);
    const feedQueries: Record<string, Stats> = {
      'community feed, first page (20)': measure(1000, () => community.listPosts(viewer, { limit: 20, before: null, authorProfileId: null })),
      'community feed, second page via cursor (20)': measure(1000, () => community.listPosts(viewer, { limit: 20, before: feedCursor, authorProfileId: null })),
      'community feed filtered by an author with 1 post (oldest of 30000)': measure(100, () => community.listPosts(viewer, { limit: 20, before: null, authorProfileId: selective })),
      'community feed filtered by a typical author (100 posts)': measure(1000, (i) => community.listPosts(viewer, { limit: 20, before: null, authorProfileId: `prof-${1 + (i % (AUTHORS - 1))}` })),
      'comments of a post (20)': measure(1000, (i) => community.listComments(viewer, `post-${((i % 9000) * 3 + 1) % 50 === 0 || ((i % 9000) * 3 + 1) % 97 === 0 ? 1 : (i % 9000) * 3 + 1}`, { limit: 20, after: null })),
    };
    const oldSql = POST_FROM + ' WHERE x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? AND (? IS NULL OR x.author_id = ?) ORDER BY x.seq DESC LIMIT ?';
    const oldForm = measure(100, () => db.all(oldSql, Number.MAX_SAFE_INTEGER, users[0] ?? 'x', users[0] ?? 'x', 21));
    const feedBase = "SELECT x.seq FROM community_posts x JOIN community_profiles p ON p.user_id = x.author_id WHERE x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ?";
    const feedPlanBefore = planOf(db, feedBase + ' AND (? IS NULL OR x.author_id = ?) ORDER BY x.seq DESC LIMIT ?', [1e15, 'u-0', 'u-0', 21]);
    const feedPlanAfter = planOf(db, "SELECT x.seq FROM community_posts x JOIN community_profiles p ON p.user_id = x.author_id WHERE x.author_id = ? AND x.deleted_at IS NULL AND x.hidden_at IS NULL AND x.seq < ? ORDER BY x.seq DESC LIMIT ?", ['u-0', 1e15, 21]);
    result.futuresAndCommunity = {
      futures: { usersSeeded: FU, seedMs: Math.round(futSeedMs), rows: { futures_positions: count(db, 'futures_positions') }, queries: futQueries },
      community: { profiles: AUTHORS, posts: count(db, 'community_posts'), comments: count(db, 'community_comments'), queries: feedQueries, authorFilterPlanOldQueryOrNullForm: feedPlanBefore, authorFilterPlanCurrentQuery: feedPlanAfter, oldFormAuthorWith1PostLatency: oldForm, note: 'the author filter used to be (? IS NULL OR author_id = ?), which the planner cannot index (it walked posts by seq, so the cost grew with the table); the current code uses a separate statement on community_posts_author. Queries above are the current code.' },
    };
    log('futures and community done');
  }

  // ---- 4. write throughput: the order-placement transaction --------------------------------------------------
  const writeSamples: number[] = [];
  const writeStart = nowMs();
  const WRITES = 20000;
  for (let i = 0; i < WRITES; i++) {
    const u = (i * 7919) % USERS;
    const t = nowMs();
    marketOrder(ledger, users[u] ?? 'x', 'm', counters[u] ?? 0);
    writeSamples.push(nowMs() - t);
    counters[u] = (counters[u] ?? 0) + 1;
  }
  const writeSec = (nowMs() - writeStart) / 1000;
  const limitSamples: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t = nowMs();
    ledger.placeOrder(users[i % USERS] ?? 'x', limitOrder(`lw-${i}`, 'BUY', '0.001', '40000.00'));
    limitSamples.push(nowMs() - t);
  }
  const replaySamples: number[] = [];
  for (let i = 0; i < 2000; i++) {
    const t = nowMs();
    ledger.placeOrder(users[0] ?? 'x', { clientOrderId: 'm-0', symbol: null, side: 'BUY', quantity: (await import('../src/common/decimal.ts')).Decimal.parse('0.001'), maxSlippagePercent: null, type: 'MARKET' });
    replaySamples.push(nowMs() - t);
  }
  result.writeThroughput = {
    scope: 'single connection, sequential, synchronous=NORMAL, WAL, on the dataset above',
    marketOrderTransaction: { ...stats(writeSamples), ordersPerSec: Math.round(WRITES / writeSec), note: 'one BEGIN IMMEDIATE: idempotency check, balances, 2 user ledger rows, fee row, trade, position, system ledger rows' },
    limitOrderPlacement: stats(limitSamples),
    idempotentReplay: stats(replaySamples),
  };
  log(`writes: ${Math.round(WRITES / writeSec)} market orders/s`);

  // ---- 5. reconciliation and integrity at volume -------------------------------------------------------------
  const full = [0, 1, 2].map(() => timed(() => stack.reconciliation.run({ users: 'all' })));
  const sampled = measure(20, () => stack.reconciliation.run({ users: 50 }), 2);
  const integrityFull = timed(() => checkIntegrity(db));
  const pragmaIntegrity = timed(() => db.all<{ integrity_check: string }>('PRAGMA integrity_check'));
  const quick = timed(() => db.all<{ quick_check: string }>('PRAGMA quick_check'));
  const fkCheck = timed(() => db.all('PRAGMA foreign_key_check'));
  if (!full.every((f) => f.value.ok)) fail('reconciliation not ok on the large dataset');
  if (!integrityFull.value.ok) fail('checkIntegrity not ok on the large dataset');
  if (pragmaIntegrity.value.length !== 1 || pragmaIntegrity.value[0]?.integrity_check !== 'ok') fail('PRAGMA integrity_check not ok');
  if (fkCheck.value.length !== 0) fail('foreign_key_check reports violations');
  result.reconciliation = {
    fullRunMs: full.map((f) => f.ms),
    fullRunOk: full.every((f) => f.value.ok),
    usersChecked: full[0]?.value.users.checked,
    sampledRun50Users: sampled,
    holdsWriteLock: 'ReconciliationService.run wraps its reads in db.transaction() = BEGIN IMMEDIATE: a full run blocks writers for its whole duration (measured below).',
  };
  result.integrity = {
    pragmaIntegrityCheck: { result: pragmaIntegrity.value[0]?.integrity_check, ms: pragmaIntegrity.ms },
    pragmaQuickCheckMs: quick.ms,
    foreignKeyCheck: { violations: fkCheck.value.length, ms: fkCheck.ms },
    ledgerIntegrity: { ok: integrityFull.value.ok, checkedAccounts: integrityFull.value.checkedAccounts, violations: integrityFull.value.violations.length, ms: integrityFull.ms },
  };
  log('reconciliation + integrity done');

  // ---- 6. query plans on the populated database -------------------------------------------------------------
  const PLANS: Array<[string, string, Array<string | number>]> = [
    ['session lookup by token', 'SELECT id, user_id FROM sessions WHERE token_hash = ?', ['h']],
    ['idempotency lookup', 'SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', ['u', 'c']],
    ['order by id for a user', 'SELECT payload FROM demo_orders WHERE user_id = ? AND order_id = ?', ['u', 'o']],
    ['open orders of a user', 'SELECT payload FROM demo_orders INDEXED BY demo_orders_user_open WHERE user_id = ? AND is_open = 1 ORDER BY seq ASC', ['u']],
    ['open-order count of a user', 'SELECT COUNT(*) FROM demo_orders WHERE user_id = ? AND is_open = 1', ['u']],
    ['order history page', 'SELECT * FROM demo_orders WHERE user_id = ? AND seq < ? ORDER BY seq DESC LIMIT 51', ['u', 1e9]],
    ['order history page by symbol', 'SELECT * FROM demo_orders WHERE user_id = ? AND seq < ? AND symbol = ? ORDER BY seq DESC LIMIT 51', ['u', 1e9, 'BTCUSDT']],
    ['trade history page', 'SELECT * FROM demo_trades WHERE user_id = ? AND seq < ? ORDER BY seq DESC LIMIT 51', ['u', 1e9]],
    ['ledger history page', 'SELECT * FROM demo_ledger WHERE user_id = ? AND seq < ? ORDER BY seq DESC LIMIT 51', ['u', 1e9]],
    ['balances of a user', 'SELECT asset, amount, locked FROM demo_balances WHERE user_id = ?', ['u']],
    ['matcher wake query', WAKE_QUERY, ['BTCUSDT', 'BUY', 'DOWN', 1, 'BTCUSDT', 'BUY', 'UP', 1, 'BTCUSDT', 'SELL', 'UP', 1, 'BTCUSDT', 'SELL', 'DOWN', 1]],
    ['expiry sweep', 'SELECT user_id, order_id FROM demo_orders INDEXED BY demo_orders_expire WHERE is_open = 1 AND expire_at IS NOT NULL AND expire_at <= ? ORDER BY expire_at ASC LIMIT 500', [1]],
    ['reconciliation: per-user ledger sum', 'SELECT asset, amount FROM demo_ledger WHERE user_id = ?', ['u']],
    ['reconciliation: open order reservations', "SELECT payload, locked FROM demo_orders WHERE is_open = 1 AND locked != '0'", []],
    ['reconciliation: all balances (global identity)', 'SELECT user_id, asset, amount FROM demo_balances', []],
    ['reconciliation: system ledger sums (global identity)', 'SELECT account, asset, amount FROM system_ledger', []],
    ['FK cascade lookup: trades of a deleted order', 'SELECT 1 FROM demo_trades WHERE order_id = ?', ['o']],
    ['ledger rows of an order', 'SELECT entry_id FROM demo_ledger WHERE order_id = ?', ['o']],
    ['system ledger rows of an order', 'SELECT account FROM system_ledger WHERE order_id = ?', ['o']],
    ['admin: trades in the last 24 h', 'SELECT COUNT(*) FROM demo_trades WHERE created_at > ?', [1]],
    ['admin: open orders total', 'SELECT COUNT(*) FROM demo_orders WHERE is_open = 1', []],
    ['notifications page', 'SELECT * FROM notifications WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
    ['audit trail of a user', 'SELECT event FROM audit_log WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
    ['alerts to evaluate', 'SELECT * FROM price_alerts WHERE enabled = 1 AND currency = ?', ['usd']],
  ];
  const plans = PLANS.map(([name, sql, params]) => ({ name, ...planOf(db, sql, params) }));
  result.queryPlans = {
    note: 'EXPLAIN QUERY PLAN on the populated database after PRAGMA optimize. fullScans lists SCAN rows that do not use an index (covering or not).',
    fullScanQueries: plans.filter((p) => p.fullScans.length > 0).map((p) => p.name),
    plans,
  };

  // ---- 7. account reset / delete cost at volume (with and without the FK index of migration 23) -------------------
  {
    const orders = count(db, 'demo_orders');
    const trades = count(db, 'demo_trades');
    const resetAndDelete = (resetUser: string, deleteUser: string) => ({
      resetAccountMs: timed(() => ledger.resetAccount(resetUser)).ms,
      deleteUserMs: timed(() => db.transaction(() => { ledger.burnFunds(deleteUser); db.run('DELETE FROM users WHERE id = ?', deleteUser); })).ms,
    });
    db.exec('DROP INDEX demo_trades_order');
    const without = resetAndDelete(users[1] ?? 'x', users[2] ?? 'x');
    db.exec('CREATE INDEX demo_trades_order ON demo_trades(order_id)');
    const withIndex = resetAndDelete(users[4] ?? 'x', users[5] ?? 'x');
    result.accountResetAndDelete = {
      ordersInDatabase: orders,
      tradesInDatabase: trades,
      withoutIndexDemoTradesOrder: without,
      withIndexDemoTradesOrder: withIndex,
      note: 'resetAccount and user deletion delete demo_orders rows; demo_trades.order_id is a foreign key with ON DELETE CASCADE. The index is migration 23.',
    };
    if (!stack.reconciliation.run({ users: 'all' }).ok) fail('reconciliation not ok after account reset/delete');
    log(`reset/delete without index ${JSON.stringify(without)}, with ${JSON.stringify(withIndex)}`);
  }

  // ---- 8. concurrency ------------------------------------------------------------------------------------------------
  {
    const sample = users.slice(10, 2010);
    // 8a: readers alone, then a writer on the main thread while 2 readers run on their own connections.
    const readersAlone = await Promise.all([runWorker(dbPath, 'reader', 'ra1', 2500, sample), runWorker(dbPath, 'reader', 'ra2', 2500, sample)]);
    const aloneMs = readersAlone.flatMap((r) => r.samples);
    const writerAloneSamples: number[] = [];
    const wa = nowMs();
    let wi = 0;
    while (nowMs() - wa < 3000) {
      const t = nowMs();
      marketOrder(ledger, sample[wi % sample.length] ?? 'x', 'wa', Math.floor(wi / sample.length));
      writerAloneSamples.push(nowMs() - t);
      wi += 1;
    }
    const readerJobs = [runWorker(dbPath, 'reader', 'rb1', 6000, sample), runWorker(dbPath, 'reader', 'rb2', 6000, sample)];
    await sleep(1500);
    const from = Date.now();
    const writerWithReaders: number[] = [];
    const wb = nowMs();
    let wj = 0;
    while (nowMs() - wb < 3000) {
      const t = nowMs();
      marketOrder(ledger, sample[wj % sample.length] ?? 'x', 'wb', Math.floor(wj / sample.length));
      writerWithReaders.push(nowMs() - t);
      wj += 1;
    }
    const to = Date.now();
    const readersBusy = await Promise.all(readerJobs);
    const readerDuring = readersBusy.flatMap((r) => inWindow(r, from, to));
    const readerErrors = readersBusy.reduce((s, r) => s + r.busy + r.other, 0);
    if (readerErrors > 0) fail('readers got errors during a writer (WAL should not block readers)');
    result.concurrentReadersAndWriter = {
      note: 'worker threads, each with its own connection to the same file; the machine has ' + cpus().length + ' cores, so 3 busy threads already compete for CPU',
      readersAlone: { threads: 2, ...stats(aloneMs), unit: 'one iteration = openOrders + order page + balances' },
      writerAlone: { ...stats(writerAloneSamples), ordersPerSec: Math.round(writerAloneSamples.length / 3) },
      writerWhileTwoReadersRun: { ...stats(writerWithReaders), ordersPerSec: Math.round(writerWithReaders.length / 3) },
      readersWhileWriterRuns: { threads: 2, ...stats(readerDuring) },
      readerErrorsOfAnyKind: readerErrors,
    };
    log('concurrent readers/writer done');

    // 8b: three writer threads on three connections: SQLITE_BUSY handling, busy_timeout 5000 (the app's) vs 0.
    const contention: Record<string, unknown> = {};
    for (const timeout of [5000, 0]) {
      const results = await Promise.all([1, 2, 3].map((k) => runWorker(dbPath, 'writer', `wc${timeout}-${k}`, 3000, Array.from({ length: 100 }, (_, j) => users[(2100 + k * 100 + j) % USERS] ?? 'x'), timeout)));
      const lat = results.flatMap((r) => r.samples);
      const ok = results.reduce((s, r) => s + r.ok, 0);
      const busy = results.reduce((s, r) => s + r.busy, 0);
      const other = results.reduce((s, r) => s + r.other, 0);
      contention[`busyTimeout${timeout}`] = { writers: 3, durationSec: 3, committed: ok, committedPerSec: Math.round(ok / 3), sqliteBusyErrors: busy, otherErrors: other, otherErrorMessages: results.flatMap((r) => r.otherMessages), ...stats(lat) };
      if (other > 0) fail(`unexpected non-BUSY errors in writer contention (timeout ${timeout})`);
      if (timeout === 5000 && busy > 0) fail('SQLITE_BUSY surfaced although busy_timeout=5000');
    }
    result.writerContention = { note: 'three connections writing at once: BEGIN IMMEDIATE queues behind the lock for busy_timeout ms, then fails with SQLITE_BUSY. The production Database class sets 5000.', ...contention };
    const recC = stack.reconciliation.run({ users: 'all' });
    if (!recC.ok || !checkIntegrity(db).ok) fail('books do not balance after concurrent writers');
    (result.writerContention as Record<string, unknown>).booksBalancedAfterwards = recC.ok;
    log('writer contention done');

    // 8c: how long does a full reconciliation stall a writer on another connection?
    const writerJob = runWorker(dbPath, 'writer', 'wr', 7000, users.slice(3000, 3200));
    await sleep(2500);
    const recStart = Date.now();
    const recRun = timed(() => stack.reconciliation.run({ users: 'all' }));
    const recEnd = Date.now();
    const wres = await writerJob;
    const during = inWindow(wres, recStart - 50, recEnd + 50);
    const all = wres.samples;
    result.writerStallDuringFullReconciliation = {
      fullReconciliationMs: recRun.ms,
      writerOrdersTotal: wres.ok,
      writerMaxLatencyMs: stats(all).maxMs,
      writerP50MsOverall: stats(all).p50Ms,
      writerBusyErrors: wres.busy,
      writerOrdersCompletedDuringRun: during.length,
    };
    log('stall measurement done');
  }

  // ---- 9. backup -> restore -> verify -------------------------------------------------------------------------------
  {
    const backups = join(dir, 'backups');
    // (a) idle database: the restored copy is identical, table by table
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = snapshot(db);
    const idle = await (async () => {
      const t = nowMs();
      const report = await backupDatabase(dbPath, backups, 5, new Date('2026-11-13T10:00:00Z'));
      return { report, ms: Math.round(nowMs() - t) };
    })();
    const restoredPath = join(dir, 'restored.db');
    copyFileSync(idle.report.file, restoredPath);
    const restored = openDatabase(restoredPath);
    const after = snapshot(restored);
    const same = JSON.stringify(before) === JSON.stringify(after);
    const recR = new (await import('../src/accounting/reconciliation.ts')).ReconciliationService({ db: restored, system: new (await import('../src/accounting/system-ledger.ts')).SystemLedger({ db: restored, clock: { now: () => 0 } as never, logger: (await import('../src/common/logger.ts')).silentLogger }), clock: { now: () => 0 } as never, logger: (await import('../src/common/logger.ts')).silentLogger }).run({ users: 'all' });
    const integR = checkIntegrity(restored);
    if (!same) fail('restored database differs from the source (row counts / checksums)');
    if (!recR.ok || !integR.ok) fail('restored database fails reconciliation/integrity');
    restored.close();
    // (b) backup while a writer thread is committing orders
    const writerJob = runWorker(dbPath, 'writer', 'bk', 5000, users.slice(3300, 3500));
    await sleep(1500);
    const t = nowMs();
    const live = await backupDatabase(dbPath, backups, 5, new Date('2026-11-13T10:00:01Z'));
    const liveMs = Math.round(nowMs() - t);
    const w = await writerJob;
    const livePath = join(dir, 'restored-live.db');
    copyFileSync(live.file, livePath);
    const liveDb = openDatabase(livePath);
    const sys = new (await import('../src/accounting/system-ledger.ts')).SystemLedger({ db: liveDb, clock: { now: () => 0 } as never, logger: (await import('../src/common/logger.ts')).silentLogger });
    const recL = new (await import('../src/accounting/reconciliation.ts')).ReconciliationService({ db: liveDb, system: sys, clock: { now: () => 0 } as never, logger: (await import('../src/common/logger.ts')).silentLogger }).run({ users: 'all' });
    const integL = checkIntegrity(liveDb);
    if (!recL.ok || !integL.ok) fail('backup taken during writes is not a consistent snapshot');
    const liveOrders = count(liveDb, 'demo_orders');
    liveDb.close();
    result.backupRestore = {
      idle: {
        backupMs: idle.ms,
        backupMb: mb(idle.report.bytes),
        verifyReportIntegrity: idle.report.integrity,
        restoredEqualsSourceForEveryTable: same,
        perTable: Object.fromEntries(TABLES.map((tb) => [tb, { rows: before[tb]?.rows, restoredRows: after[tb]?.rows, sha256Equal: before[tb]?.sha256 === after[tb]?.sha256 }])),
        restoredReconciliationOk: recR.ok,
        restoredLedgerIntegrityOk: integR.ok,
      },
      duringWrites: {
        backupMs: liveMs,
        backupMb: mb(live.bytes),
        writerCommittedWhileBackingUp: w.ok,
        writerBusyErrors: w.busy,
        restoredOrders: liveOrders,
        restoredReconciliationOk: recL.ok,
        restoredLedgerIntegrityOk: integL.ok,
      },
    };
    log('backup/restore done');
  }

  db.close();

  // ---- 10. crash recovery: SIGKILL of a writer ----------------------------------------------------------------------
  {
    const killPath = join(dir, 'kill.db');
    const k = openStack(killPath, 'k-');
    const kUsers = addUsers(k.db, 'ku-', 300);
    for (let i = 0; i < 6000; i++) marketOrder(k.ledger, kUsers[i % 300] ?? 'x', 'seed', Math.floor(i / 300));
    k.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const seedRows = { orders: count(k.db, 'demo_orders'), ledger: count(k.db, 'demo_ledger') };
    k.db.close();
    const rounds: Array<Record<string, unknown>> = [];
    const spawnChild = (mode: string): Promise<{ stop: () => Promise<void> }> =>
      new Promise((res, rej) => {
        const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', new URL('./db-check-child.ts', import.meta.url).pathname, killPath, mode, 'ku-', '300'], { stdio: ['ignore', 'pipe', 'inherit'] });
        child.once('error', rej);
        child.stdout.once('data', () => res({ stop: () => new Promise<void>((done) => { child.once('exit', () => done()); child.kill('SIGKILL'); }) }));
      });
    for (let round = 0; round < 8; round++) {
      const mode = round === 7 ? 'open-tx' : 'orders';
      const child = await spawnChild(mode);
      await sleep(150 + ((round * 97) % 400));
      await child.stop();
      const r = openDatabase(killPath);
      const stack2 = openStack(killPath, `kr${round}-`, false);
      const integ = checkIntegrity(r);
      const rec = stack2.reconciliation.run({ users: 'all' });
      const partial = count(r, 'demo_ledger') - Number(r.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_ledger WHERE entry_id NOT LIKE 'partial-%'")?.n);
      const filledWithoutLedger = Number(r.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders o WHERE o.status = 'FILLED' AND NOT EXISTS (SELECT 1 FROM demo_ledger l WHERE l.order_id = o.order_id)")?.n);
      const tradesWithoutSystem = Number(r.get<{ n: number }>("SELECT COUNT(*) AS n FROM demo_orders o WHERE o.status = 'FILLED' AND o.is_open = 0 AND NOT EXISTS (SELECT 1 FROM system_ledger s WHERE s.order_id = o.order_id)")?.n);
      const ok = integ.ok && rec.ok && partial === 0 && filledWithoutLedger === 0 && tradesWithoutSystem === 0;
      if (!ok) fail(`crash recovery round ${round} (${mode}) found an inconsistency`);
      rounds.push({ round, mode, orders: count(r, 'demo_orders'), ledgerRows: count(r, 'demo_ledger'), integrityOk: integ.ok, reconciliationOk: rec.ok, partialEntries: partial, filledOrdersWithoutLedgerRows: filledWithoutLedger, filledOrdersWithoutSystemRows: tradesWithoutSystem });
      stack2.db.close();
      r.close();
    }
    result.crashRecovery = {
      scope: `separate database of ${seedRows.orders} orders / ${seedRows.ledger} ledger rows; a child process places market orders in a loop (or holds an uncommitted transaction of 2000 ledger rows) and is killed with SIGKILL, then the file is reopened`,
      killsAttempted: rounds.length,
      allConsistent: rounds.every((r) => r.integrityOk === true && r.reconciliationOk === true && r.partialEntries === 0 && r.filledOrdersWithoutLedgerRows === 0 && r.filledOrdersWithoutSystemRows === 0),
      rounds,
    };
    log('crash recovery done');
  }

  result.generatedAt = new Date().toISOString();
  result.totalRuntimeSec = Math.round((Date.now() - started) / 1000);
  result.failures = failures;
  result.requestedLedgerRows = LEDGER_TARGET;
  writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
  log(`written ${OUT}`);
}

try {
  await main();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (failures.length > 0) {
  console.error(`${failures.length} check(s) failed`);
  process.exit(1);
}
void isBusy;
