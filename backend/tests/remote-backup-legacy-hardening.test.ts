import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { prepareDatabase } from '../src/app.ts';
import { createLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import { RemoteBackup, sealSnapshot } from '../src/ops/remote-backup.ts';
import type { SnapshotAsset, SnapshotStore } from '../src/ops/remote-backup.ts';
import { TEST_ENV } from './e2e-support.ts';

const KEY = 'test-backup-hardening-key-123456789abcdef';
const OLD = 'veltrix-20261201-100000.vxs';
const NEW = 'veltrix-20261201-110000.vxs';
const FORGED = 'veltrix-20261201-230000.vxs';
const logger = createLogger({ level: 'silent' });

class Store implements SnapshotStore {
  readonly files = new Map<string, string>();
  async list(): Promise<SnapshotAsset[]> {
    // Deliberately unsorted: the restore service must order and filter itself.
    return [...this.files].map(([name, sealed], id) => ({ id, name, size: sealed.length }));
  }
  async download(asset: SnapshotAsset): Promise<string> { return this.files.get(asset.name) ?? ''; }
  async upload(name: string, sealed: string): Promise<void> { this.files.set(name, sealed); }
  async remove(asset: SnapshotAsset): Promise<void> { this.files.delete(asset.name); }
}

async function fixture(dir: string) {
  const dbPath = join(dir, 'source.db');
  const db = openDatabase(dbPath);
  const add = (id: string) => db.run('INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, id + '@example.com', 'T', 'x', 1, 1, 1);
  try {
    add('usr_old');
    const old = readFileSync((await backupDatabase(dbPath, join(dir, 'backup'), 2, new Date('2026-12-01T10:00Z'))).file);
    add('usr_new');
    const latest = readFileSync((await backupDatabase(dbPath, join(dir, 'backup'), 2, new Date('2026-12-01T11:00Z'))).file);
    return { legacy: sealSnapshot(old, KEY), old: sealSnapshot(old, KEY, OLD), latest: sealSnapshot(latest, KEY, NEW) };
  } finally { db.close(); }
}

it('legacy replay cannot supersede a genuine named snapshot, even without a configured floor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vx-legacy-replay-'));
  try {
    const { legacy, latest } = await fixture(dir);
    const store = new Store();
    store.files.set(FORGED, legacy);
    store.files.set(NEW, latest);
    const path = join(dir, 'restored.db');
    const result = await new RemoteBackup({ store, key: KEY, databasePath: path, keep: 10, logger }).restoreIfMissing();
    assert.equal(result?.name, NEW);
    assert.equal(result?.users, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('legacy-only store refuses to start rather than restore stale data or create an empty database', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vx-legacy-only-'));
  try {
    const { legacy } = await fixture(dir);
    const store = new Store();
    store.files.set(FORGED, legacy);
    const path = join(dir, 'restored.db');
    await assert.rejects(new RemoteBackup({ store, key: KEY, databasePath: path, keep: 10, logger }).restoreIfMissing(), /legacy VXS1/);
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(path + '.restore'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('independent minimum survives missing, stale, and forged newer listings; genuine later snapshot remains recoverable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vx-rollback-floor-'));
  try {
    const { old, latest, legacy } = await fixture(dir);
    const store = new Store();
    const path = join(dir, 'restored.db');
    // Exercise actual config → prepareDatabase wiring, not only the service.
    const env = { ...TEST_ENV, DATABASE_PATH: path, REMOTE_BACKUP: 'github', REMOTE_BACKUP_REPO: 'test/backup', REMOTE_BACKUP_TOKEN: 'test-token-123456789abcdef', REMOTE_BACKUP_KEY: KEY, REMOTE_BACKUP_MIN_SNAPSHOT: NEW };
    const config = loadConfig(env);
    assert.throws(() => loadConfig({ ...env, REMOTE_BACKUP_MIN_SNAPSHOT: '../wrong' }), /REMOTE_BACKUP_MIN_SNAPSHOT/);
    const restore = () => prepareDatabase(config, { logger, snapshotStore: store });
    await assert.rejects(restore(), /trusted minimum snapshot unavailable/);
    store.files.set(OLD, old);
    await assert.rejects(restore(), /trusted minimum snapshot unavailable/);
    store.files.set(FORGED, legacy);
    await assert.rejects(restore(), /refusing to start/);
    store.files.set(FORGED, old); // authentic bytes but forged VXS2 name
    await assert.rejects(restore(), /refusing to start/);
    assert.equal(existsSync(path), false);
    store.files.set(NEW, latest);
    await restore();
    const db = openDatabase(path);
    try { assert.equal(db.get<{ n: number }>('SELECT count(*) AS n FROM users')?.n, 2); }
    finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('legacy offline recovery requires trusted digest and correct key, verifies SQLite and never overwrites output', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vx-legacy-manual-'));
  try {
    const { legacy, latest } = await fixture(dir);
    const source = join(dir, 'legacy.vxs');
    const target = join(dir, 'recovered.db');
    writeFileSync(source, legacy);
    const sha = createHash('sha256').update(legacy).digest('hex');
    const run = (digest: string, key = KEY) => spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/recover-legacy-remote-snapshot.ts', source, digest, target], { env: { ...process.env, REMOTE_BACKUP_KEY: key }, encoding: 'utf8' });
    assert.notEqual(run('0'.repeat(64)).status, 0);
    assert.notEqual(run(sha, KEY + '-wrong').status, 0);
    assert.equal(existsSync(target), false);
    const invalid = sealSnapshot(Buffer.from('not SQLite'), KEY);
    writeFileSync(source, invalid);
    assert.notEqual(run(createHash('sha256').update(invalid).digest('hex')).status, 0);
    assert.equal(existsSync(target), false);
    writeFileSync(source, legacy);
    const done = run(sha);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(JSON.parse(done.stdout).users, 1);
    const original = readFileSync(target);
    assert.notEqual(run(sha).status, 0);
    assert.deepEqual(readFileSync(target), original);
    writeFileSync(source, latest);
    assert.notEqual(run(createHash('sha256').update(latest).digest('hex')).status, 0, 'named snapshots must not be decoded by legacy tool');
    assert.deepEqual(readFileSync(target), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
