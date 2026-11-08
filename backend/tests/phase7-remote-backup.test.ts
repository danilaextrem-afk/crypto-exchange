/**
 * Phase 7: off-site encrypted snapshots for free hosting without a persistent disk.
 *  - snapshots are encrypted (AES-256-GCM): the wrong key can not open them;
 *  - the server uploads only when the data changed, keeps the newest N, sends one last snapshot on stop;
 *  - after the container "loses its disk" the newest snapshot is restored BEFORE the database opens:
 *    the same account logs in, the same session works, the same orders are there;
 *  - snapshots exist but can not be restored → the server refuses to start (never starts empty);
 *  - the GitHub client talks only to the data repository, creates the release itself, follows the
 *    download redirect WITHOUT the token, and the outgoing allow-list contains nothing else.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { outboundRules, prepareDatabase } from '../src/app.ts';
import { createLogger } from '../src/common/logger.ts';
import { OutboundHttp } from '../src/common/outbound-http.ts';
import { loadConfig } from '../src/config/config.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { GithubReleaseStore, openSnapshot, remoteBackupRules, sealSnapshot } from '../src/ops/remote-backup.ts';
import type { SnapshotAsset, SnapshotStore } from '../src/ops/remote-backup.ts';
import { TEST_ENV, http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';

const silent = createLogger({ level: 'silent' });
const dir = mkdtempSync(join(tmpdir(), 'vx-remote-'));
const fake = new FakeBybitServer({ deltaIntervalMs: 50 });
after(async () => {
  await fake.stop();
});

const KEY = 'test-remote-backup-key-0123456789abcdef';
const REMOTE = { REMOTE_BACKUP: 'github', REMOTE_BACKUP_REPO: 'owner/veltrix-data', REMOTE_BACKUP_TOKEN: 'github_pat_test_0123456789abcdef', REMOTE_BACKUP_KEY: KEY, REMOTE_BACKUP_KEEP: '2' };

class MemoryStore implements SnapshotStore {
  readonly files = new Map<string, string>();
  private next = 1;
  private readonly ids = new Map<string, number>();
  failDownloads = false;
  async list(): Promise<SnapshotAsset[]> {
    return [...this.files.keys()].sort().reverse().map((name) => ({ id: this.ids.get(name) ?? 0, name, size: this.files.get(name)?.length ?? 0 }));
  }
  async upload(name: string, sealed: string): Promise<void> {
    this.files.set(name, sealed);
    this.ids.set(name, this.next++);
  }
  async download(asset: SnapshotAsset): Promise<string> {
    if (this.failDownloads) throw new Error('network down');
    return this.files.get(asset.name) ?? '';
  }
  async remove(asset: SnapshotAsset): Promise<void> {
    this.files.delete(asset.name);
  }
}

describe('Phase 7: encrypted off-site snapshots', () => {
  it('encryption: round trip; a wrong key or a damaged file is rejected', () => {
    const plain = Buffer.from('SQLite format 3\0 demo bytes '.repeat(50));
    const sealed = sealSnapshot(plain, KEY);
    assert.ok(!Buffer.from(sealed, 'base64').toString('latin1').includes('SQLite format'), 'the database is not readable in the snapshot');
    assert.deepEqual(openSnapshot(sealed, KEY), plain);
    assert.throws(() => openSnapshot(sealed, `${KEY}-other`), /wrong REMOTE_BACKUP_KEY/);
    const bytes = Buffer.from(sealed, 'base64');
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
    assert.throws(() => openSnapshot(bytes.toString('base64'), KEY), /damaged/);
  });

  it('config: REMOTE_BACKUP=github needs a repository, a token and a long key', () => {
    assert.throws(() => loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'c.db'), REMOTE_BACKUP: 'github' }), (e: Error) => /REMOTE_BACKUP_REPO/.test(e.message) && /REMOTE_BACKUP_TOKEN/.test(e.message) && /REMOTE_BACKUP_KEY/.test(e.message));
    assert.throws(() => loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'c.db'), ...REMOTE, REMOTE_BACKUP_KEY: 'short' }), /at least 32/);
    assert.equal(loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'c.db'), ...REMOTE }).remoteBackup.provider, 'github');
  });

  it('lost disk → restore before start: same login, same session, same orders; unchanged data is not re-uploaded; newest N kept', async () => {
    const feed = await fake.start();
    const store = new MemoryStore();
    const dbPath = join(dir, 'host', 'veltrix.db');
    const env = { DATABASE_PATH: dbPath, ...REMOTE };

    await prepareDatabase(loadConfig({ ...TEST_ENV, ...env }), { logger: silent, snapshotStore: store });
    assert.equal(existsSync(dbPath), false, 'a brand-new installation starts empty');
    const first = await startStack(feed, env, silent, { snapshotStore: store });
    await waitLive(first);
    const user = await register(first);
    assert.equal((await http(first, '/v1/demo/orders', jsonPost({ clientOrderId: 'remote-order-01', side: 'BUY', quantity: '0.001' }, user.auth))).status, 201);
    const rb = first.app.remoteBackup;
    assert.ok(rb !== null);
    assert.equal((await rb.push('test')).outcome, 'uploaded');
    assert.equal((await rb.push('test')).outcome, 'unchanged', 'no upload when nothing changed');
    assert.equal((await http(first, '/v1/demo/orders', jsonPost({ clientOrderId: 'remote-order-02', side: 'BUY', quantity: '0.001' }, user.auth))).status, 201);
    await first.app.stop(); // the shutdown snapshot carries order 02
    assert.ok(store.files.size >= 1 && store.files.size <= 2, `keeps at most REMOTE_BACKUP_KEEP=2, has ${store.files.size}`);
    for (const sealed of store.files.values()) assert.doesNotMatch(Buffer.from(sealed, 'base64').toString('latin1'), new RegExp(user.email.replace('.', '\\.')));

    // The platform restarts the container: the disk is empty.
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
    await prepareDatabase(loadConfig({ ...TEST_ENV, ...env }), { logger: silent, snapshotStore: store });
    assert.ok(existsSync(dbPath), 'restored from the newest snapshot');
    const second = await startStack(feed, env, silent, { snapshotStore: store });
    try {
      await waitLive(second);
      assert.equal((await http(second, '/v1/me', { headers: user.auth })).status, 200, 'the old session still works');
      assert.equal((await http(second, '/v1/auth/login', jsonPost({ email: user.email, password: user.password }))).status, 200);
      const orders = await http(second, '/v1/demo/orders', { headers: user.auth });
      assert.deepEqual(orders.body.data.items.map((o: { clientOrderId: string }) => o.clientOrderId).sort(), ['remote-order-01', 'remote-order-02']);
    } finally {
      await second.app.stop();
    }
  });

  it('snapshots exist but can not be restored → refuses to start, creates no empty database', async () => {
    const store = new MemoryStore();
    await store.upload('veltrix-20261108-100000.vxs', sealSnapshot(Buffer.from('x'), KEY));
    store.failDownloads = true;
    const dbPath = join(dir, 'refuse', 'veltrix.db');
    await assert.rejects(prepareDatabase(loadConfig({ ...TEST_ENV, DATABASE_PATH: dbPath, ...REMOTE }), { logger: silent, snapshotStore: store }), /refusing to start/);
    assert.equal(existsSync(dbPath), false);
    store.failDownloads = false; // readable but wrong key
    await assert.rejects(prepareDatabase(loadConfig({ ...TEST_ENV, DATABASE_PATH: dbPath, ...REMOTE, REMOTE_BACKUP_KEY: `${KEY}-wrong` }), { logger: silent, snapshotStore: store }), /refusing to start/);
    assert.equal(existsSync(dbPath), false);
  });

  it('GitHub store: creates the release, uploads, lists, downloads through the signed redirect without the token, deletes', async () => {
    const calls: Array<{ method: string; url: string; auth: string | undefined }> = [];
    const assets = new Map<number, { name: string; body: string }>();
    let releaseId: number | null = null;
    let nextId = 100;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ method: String(init.method), url, auth: headers.authorization });
      const u = new URL(url);
      if (u.origin === 'https://release-assets.githubusercontent.com') return new Response(assets.get(Number(u.searchParams.get('a')))?.body ?? '', { status: 200 });
      const p = u.pathname;
      if (p === '/repos/owner/veltrix-data/releases/tags/veltrix-db') return releaseId === null ? json(404, { message: 'Not Found' }) : json(200, { id: releaseId });
      if (p === '/repos/owner/veltrix-data/releases' && init.method === 'POST') {
        releaseId = 7;
        return json(201, { id: 7 });
      }
      if (u.origin === 'https://uploads.github.com' && p === '/repos/owner/veltrix-data/releases/7/assets') {
        const id = nextId++;
        assets.set(id, { name: u.searchParams.get('name') ?? '', body: String(init.body) });
        return json(201, { id });
      }
      if (p === '/repos/owner/veltrix-data/releases/7/assets') return json(200, [...assets].map(([id, a]) => ({ id, name: a.name, size: a.body.length })));
      const m = /^\/repos\/owner\/veltrix-data\/releases\/assets\/(\d+)$/.exec(p);
      if (m && init.method === 'DELETE') {
        assets.delete(Number(m[1]));
        return new Response(null, { status: 204 });
      }
      if (m) {
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location: `https://release-assets.githubusercontent.com/github-production-release-asset/x?a=${m[1]}&sig=signed` } });
      }
      return json(404, { message: `unexpected ${init.method} ${url}` });
    };
    const config = loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'gh.db'), ...REMOTE });
    const net = new OutboundHttp({ rules: remoteBackupRules(config.remoteBackup), timeoutMs: 5_000, maxBytes: 1_000_000, fetchImpl });
    const store = new GithubReleaseStore({ http: net, repo: 'owner/veltrix-data', token: 'github_pat_test_0123456789abcdef', tag: 'veltrix-db' });
    await store.upload('veltrix-20261108-100000.vxs', 'QUJD');
    await store.upload('veltrix-20261108-110000.vxs', 'REVG');
    const list = await store.list();
    assert.deepEqual(list.map((a) => a.name), ['veltrix-20261108-110000.vxs', 'veltrix-20261108-100000.vxs'], 'newest first');
    assert.equal(await store.download(list[0] as SnapshotAsset), 'REVG');
    await store.remove(list[1] as SnapshotAsset);
    assert.equal((await store.list()).length, 1);
    const signed = calls.filter((c) => c.url.startsWith('https://release-assets.githubusercontent.com'));
    assert.equal(signed.length, 1);
    assert.equal(signed[0]?.auth, undefined, 'the token is never sent to the redirect host');
    assert.ok(calls.filter((c) => !c.url.startsWith('https://release-assets')).every((c) => c.auth === 'Bearer github_pat_test_0123456789abcdef'));
    // Nothing outside the data repository is reachable with these rules.
    await assert.rejects(net.request('GET', 'https://api.github.com/repos/owner/crypto-exchange/releases'), /blocked/);
    await assert.rejects(net.request('DELETE', 'https://api.github.com/repos/owner/veltrix-data/git/refs/heads/main'), /blocked/);
  });

  it('the server allow-list gains only the data repository, and only when REMOTE_BACKUP=github', () => {
    const off = outboundRules(loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'r.db') }));
    assert.ok(!off.some((r) => r.origin.includes('github')));
    const on = outboundRules(loadConfig({ ...TEST_ENV, DATABASE_PATH: join(dir, 'r.db'), ...REMOTE })).filter((r) => r.origin.includes('github'));
    assert.ok(on.length >= 3);
    for (const rule of on) assert.ok(rule.pathPrefixes.every((p) => p === '/' ? rule.methods.join() === 'GET' && rule.origin.endsWith('githubusercontent.com') : p === '/repos/owner/veltrix-data/releases'), JSON.stringify(rule));
  });

  it('render.yaml (free hosting blueprint) uses only documented settings, the free plan, an EU region and no secret values', () => {
    const blueprint = readFileSync(new URL('../../render.yaml', import.meta.url), 'utf8');
    const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
    const keys = [...blueprint.matchAll(/- key: ([A-Z0-9_]+)/g)].map((m) => m[1] as string);
    assert.ok(keys.length >= 10);
    for (const key of keys) assert.match(example, new RegExp(`^${key}=`, 'm'), `${key} is documented in .env.example`);
    assert.match(blueprint, /plan: free/);
    assert.match(blueprint, /region: frankfurt/);
    for (const secret of ['AI_API_KEY', 'REMOTE_BACKUP_TOKEN', 'REMOTE_BACKUP_REPO']) assert.match(blueprint, new RegExp(`key: ${secret}[^\\n]*\\n\\s+sync: false`), `${secret} is entered in Render, not stored here`);
    assert.doesNotMatch(blueprint, /gsk_|github_pat_|ghp_|sk-/);
    const config = loadConfig({ ...TEST_ENV, NODE_ENV: 'production', PASSWORD_SCRYPT_COST: '15', DATABASE_PATH: join(dir, 'render.db'), AI_PROVIDER: 'openai_compatible', AI_BASE_URL: 'https://api.groq.com/openai/v1', AI_MODEL: 'openai/gpt-oss-120b', AI_REASONING_EFFORT: 'low', AI_API_KEY: 'gsk_test_0123456789abcdefghijkl', TRUST_PROXY: 'true', BACKUP_INTERVAL_HOURS: '0', AI_GLOBAL_DAILY_TOKENS: '180000', AI_USER_DAILY_REQUESTS: '20', ...REMOTE });
    assert.equal(config.ai.reasoningEffort, 'low');
  });
});
