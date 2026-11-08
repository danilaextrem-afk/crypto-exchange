/**
 * Phase 6: database backups. A backup taken WHILE the server runs is a consistent, verified copy;
 * a server started on that copy has the same accounts, sessions and orders (restore works);
 * rotation keeps the newest N; a damaged file is never accepted as a backup.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { backupDatabase, verifyBackup } from '../src/ops/backup.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

const dir = mkdtempSync(join(tmpdir(), 'vx-backup-'));
const fake = new FakeBybitServer({ deltaIntervalMs: 50 });
after(async () => {
  await fake.stop();
});

describe('Phase 6: database backup and restore', () => {
  it('backup while running → verified copy → a new server on the copy has the same users, session and orders', async () => {
    const feed = await fake.start();
    const dbPath = join(dir, 'live.db');
    const live = await startStack(feed, { DATABASE_PATH: dbPath });
    await waitLive(live);
    const user = await register(live);
    const order = await http(live, '/v1/demo/orders', jsonPost({ clientOrderId: 'backup-order-01', side: 'BUY', quantity: '0.001' }, user.auth));
    assert.equal(order.status, 201);

    // Taken while the server is running and writing.
    const report = await backupDatabase(dbPath, join(dir, 'backups'), 3, new Date('2026-11-08T10:00:00Z'));
    assert.match(report.file, /veltrix-20261108-100000\.db$/);
    assert.equal(report.integrity, 'ok');
    assert.ok(report.users >= 1);
    assert.equal(report.orders, 1);
    assert.ok(report.schemaVersion >= 9);
    assert.equal(statSync(report.file).mode & 0o777, 0o600, 'readable by the owner only');
    assert.ok(!readdirSync(join(dir, 'backups')).some((n) => n.endsWith('.partial')));
    // A change after the backup is not in it.
    await http(live, '/v1/demo/orders', jsonPost({ clientOrderId: 'after-backup-01', side: 'BUY', quantity: '0.001' }, user.auth));
    await live.app.stop();

    // Restore = start a server on the backup file.
    const restored = await startStack(feed, { DATABASE_PATH: report.file });
    try {
      await waitLive(restored);
      const me = await http(restored, '/v1/me', { headers: user.auth });
      assert.equal(me.status, 200, 'the session from before the backup still works');
      const orders = await http(restored, '/v1/demo/orders', { headers: user.auth });
      assert.deepEqual(orders.body.data.items.map((o: { clientOrderId: string }) => o.clientOrderId), ['backup-order-01']);
      const login = await http(restored, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }));
      assert.equal(login.status, 200);
    } finally {
      await restored.app.stop();
    }
  });

  it('rotation keeps the newest N backups', async () => {
    const out = join(dir, 'rot');
    const src = join(dir, 'live.db');
    for (let h = 0; h < 5; h++) await backupDatabase(src, out, 2, new Date(Date.UTC(2026, 10, 8, h)));
    assert.deepEqual(readdirSync(out).sort(), ['veltrix-20261108-030000.db', 'veltrix-20261108-040000.db']);
  });

  it('a damaged or foreign file is not a backup; nothing is left behind', async () => {
    const bad = join(dir, 'bad.db');
    writeFileSync(bad, 'not a database at all');
    assert.throws(() => verifyBackup(bad));
    await assert.rejects(backupDatabase(bad, join(dir, 'bad-out'), 3));
    assert.deepEqual(readdirSync(join(dir, 'bad-out')), []);
    await assert.rejects(backupDatabase(join(dir, 'missing.db'), join(dir, 'x'), 3), /database not found/);
    await assert.rejects(backupDatabase(':memory:', join(dir, 'x'), 3), /nothing to back up/);
  });
});

describe('Phase 6: scheduled backups inside the server', () => {
  it('BACKUP_INTERVAL_HOURS makes a verified copy on schedule; off by default', async () => {
    const { ManualClock } = await import('../src/common/clock.ts');
    const { createApp } = await import('../src/app.ts');
    const { loadConfig } = await import('../src/config/config.ts');
    const { silentLogger } = await import('../src/common/logger.ts');
    const base = { NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', MARKET_DATA_MODE: 'simulated', BYBIT_WS_URL: 'ws://127.0.0.1:9/', ALLOW_INSECURE_FEED: 'true', INSTRUMENTS_FETCH: 'false' };
    assert.equal(loadConfig({ ...base, DATABASE_PATH: join(dir, 'x.db') }).backup.intervalHours, 0);
    assert.throws(() => loadConfig({ ...base, DATABASE_PATH: ':memory:', BACKUP_INTERVAL_HOURS: '1' }), /BACKUP_INTERVAL_HOURS needs a database file/);

    const out = join(dir, 'scheduled');
    const clock = new ManualClock(Date.UTC(2026, 10, 8, 12));
    const app = createApp(loadConfig({ ...base, DATABASE_PATH: join(dir, 'sched.db'), BACKUP_INTERVAL_HOURS: '6', BACKUP_DIR: out, BACKUP_KEEP: '2' }), { clock, logger: silentLogger });
    await app.start();
    try {
      clock.advance(6 * 3_600_000);
      for (let i = 0; i < 50 && !(await import('node:fs')).existsSync(out); i++) await new Promise((r) => setTimeout(r, 50));
      for (let i = 0; i < 50 && readdirSync(out).filter((n) => n.endsWith('.db')).length === 0; i++) await new Promise((r) => setTimeout(r, 50));
      const files = readdirSync(out).filter((n) => n.endsWith('.db'));
      assert.equal(files.length, 1, `one backup after 6 h, got ${files.join(', ')}`);
      assert.equal(verifyBackup(join(out, files[0] ?? '')).integrity, 'ok');
    } finally {
      await app.stop();
    }
  });
});
