/**
 * Security audit SA-06: rollback of the off-site snapshot. Snapshots are authenticated (AES-GCM), but the file NAME,
 * which decides which one is "the newest", was not bound to the content. Whoever can write to the snapshot store
 * (a leaked REMOTE_BACKUP_TOKEN) could copy an OLD valid snapshot under a NEWER name; after the next disk loss the
 * server would restore stale data (spent balances back, bans undone). The name is now part of the authenticated data.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '../src/common/logger.ts';
import { openDatabase } from '../src/db/database.ts';
import { RemoteBackup, openSnapshot, sealSnapshot } from '../src/ops/remote-backup.ts';
import type { SnapshotAsset, SnapshotStore } from '../src/ops/remote-backup.ts';

const KEY = 'audit-rollback-key-0123456789abcdefgh';
const silent = createLogger({ level: 'silent' });

class Store implements SnapshotStore {
  readonly files = new Map<string, string>();
  async list(): Promise<SnapshotAsset[]> {
    return [...this.files.keys()].sort().reverse().map((name, id) => ({ id, name, size: 1 }));
  }
  async upload(name: string, sealed: string): Promise<void> {
    this.files.set(name, sealed);
  }
  async download(asset: SnapshotAsset): Promise<string> {
    return this.files.get(asset.name) ?? '';
  }
  async remove(asset: SnapshotAsset): Promise<void> {
    this.files.delete(asset.name);
  }
}

const addUser = (db: ReturnType<typeof openDatabase>, id: string) =>
  db.run('INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at, password_changed_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, `${id}@example.com`, 'T', 'x', 1, 1, 1);

describe('snapshot rollback', () => {
  it('a snapshot is bound to its name: an old snapshot renamed as newer is refused, the real newest is restored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vx-rollback-'));
    try {
      const path = join(dir, 'v.db');
      const store = new Store();
      let t = Date.UTC(2026, 11, 1, 10, 0, 0);
      const backup = new RemoteBackup({ store, key: KEY, databasePath: path, keep: 10, logger: silent, now: () => new Date(t) });
      const db = openDatabase(path);
      addUser(db, 'usr_old');
      await backup.push('t1');
      t += 3_600_000;
      addUser(db, 'usr_new');
      await backup.push('t2');
      db.close();
      const [newest, oldest] = [...store.files.keys()].sort().reverse() as [string, string];

      // The attacker re-uploads the OLD content under a name that sorts after the real newest.
      store.files.set('veltrix-20261201-230000.vxs', store.files.get(oldest) as string);
      for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
      const restored = await new RemoteBackup({ store, key: KEY, databasePath: path, keep: 10, logger: silent }).restoreIfMissing();

      assert.ok(restored !== null && existsSync(path));
      assert.equal(restored.name, newest, 'the forged "newest" name is skipped');
      assert.equal(restored.users, 2, 'the restored data is the real newest state, not the old one');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sealing with a name: a wrong name fails to open; legacy opens only in explicit nameless recovery', () => {
    const plain = Buffer.from('payload '.repeat(40));
    const named = sealSnapshot(plain, KEY, 'veltrix-20261201-100000.vxs');
    assert.deepEqual(openSnapshot(named, KEY, 'veltrix-20261201-100000.vxs'), plain);
    assert.throws(() => openSnapshot(named, KEY, 'veltrix-20261201-230000.vxs'), /damaged|wrong/);
    assert.throws(() => openSnapshot(named, KEY), /damaged|wrong/, 'a named snapshot cannot be opened as a nameless one');
    const legacy = sealSnapshot(plain, KEY);
    assert.deepEqual(openSnapshot(legacy, KEY), plain, 'legacy remains readable offline');
    assert.throws(() => openSnapshot(legacy, KEY, 'veltrix-20261201-100000.vxs'), /legacy VXS1/);
  });
});
