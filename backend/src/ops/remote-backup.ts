import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Logger } from '../common/logger.ts';
import type { OutboundHttp, OutboundRule } from '../common/outbound-http.ts';
import { backupDatabase, verifyBackup } from './backup.ts';

/**
 * Off-site database snapshots for hosting without a persistent disk (free plans: the container's
 * files are lost on every restart or redeploy).
 *
 *  - Every REMOTE_BACKUP_INTERVAL_MIN the server takes a consistent online copy (backup.ts), and if the
 *    data changed since the last upload: gzip → AES-256-GCM → upload as an asset of one release in a
 *    PRIVATE GitHub repository that holds nothing else. The newest REMOTE_BACKUP_KEEP are kept.
 *  - On shutdown (the platform sends SIGTERM before stopping the container) one last snapshot is sent.
 *  - On start, when the database file does not exist, the newest snapshot that decrypts and passes
 *    integrity_check is restored BEFORE the database is opened.
 *  - If snapshots exist but none can be restored (network, wrong key), the server REFUSES to start:
 *    starting empty would later upload an empty database over the real data.
 *
 * The token only needs "Contents: read and write" on that one data repository; the key never leaves
 * the server, so the files in the repository are unreadable without it.
 */

export interface RemoteBackupConfig {
  readonly provider: 'off' | 'github';
  readonly repo: string | undefined;
  readonly token: string | undefined;
  readonly key: string | undefined;
  readonly tag: string;
  readonly intervalMin: number;
  readonly keep: number;
  /** Independently recorded last known good VXS2 name; a rollback floor, never from the store. */
  readonly minSnapshot?: string;
}

export const GITHUB_API = 'https://api.github.com';
export const GITHUB_UPLOADS = 'https://uploads.github.com';
/** Where GitHub redirects release-asset downloads (signed, short-lived URLs). */
export const GITHUB_ASSET_HOSTS = ['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'];
const MAX_SNAPSHOT_BYTES = 200 * 1024 * 1024;
const MAGIC = Buffer.from('VXS1');
const AAD = Buffer.from('veltrix-db-snapshot-v1');
/** Format 2: the snapshot NAME (which decides "the newest") is part of the authenticated data, so a copy of an old snapshot renamed as newer fails to open. */
const MAGIC_NAMED = Buffer.from('VXS2');
const namedAad = (name: string): Buffer => Buffer.from(`veltrix-db-snapshot-v2|${name}`, 'utf8');
export const REMOTE_SNAPSHOT_NAME_RE = /^veltrix-\d{8}-\d{6}\.vxs$/;

export function remoteBackupRules(config: RemoteBackupConfig): OutboundRule[] {
  if (config.provider !== 'github' || config.repo === undefined) return [];
  const prefix = `/repos/${config.repo}/releases`;
  return [
    { origin: GITHUB_API, methods: ['GET', 'POST', 'DELETE'], pathPrefixes: [prefix] },
    { origin: GITHUB_UPLOADS, methods: ['POST'], pathPrefixes: [prefix] },
    ...GITHUB_ASSET_HOSTS.map((origin) => ({ origin, methods: ['GET'] as const, pathPrefixes: ['/'] })),
  ];
}

// ---- encryption -------------------------------------------------------------------------------

function keyBytes(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

/**
 * gzip + AES-256-GCM. Layout: magic(4) | iv(12) | tag(16) | ciphertext, returned as base64 text.
 * With a `name` the format is "VXS2" and the name is authenticated; without one it is the legacy "VXS1".
 */
export function sealSnapshot(plain: Buffer, secret: string, name?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBytes(secret), iv, { authTagLength: 16 });
  cipher.setAAD(name === undefined ? AAD : namedAad(name));
  const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()]);
  return Buffer.concat([name === undefined ? MAGIC : MAGIC_NAMED, iv, cipher.getAuthTag(), body]).toString('base64');
}

/** Automatic recovery supplies a name and accepts only VXS2. Nameless VXS1 is reserved for explicit offline recovery. */
export function openSnapshot(sealed: string, secret: string, name?: string): Buffer {
  const raw = Buffer.from(sealed.trim(), 'base64');
  const named = raw.length >= 32 && raw.subarray(0, 4).equals(MAGIC_NAMED);
  if (raw.length < 32 || !(named || raw.subarray(0, 4).equals(MAGIC))) throw new Error('not a VeltriX snapshot');
  if (named && name === undefined) throw new Error('named snapshot requires its authenticated file name; wrong recovery mode');
  if (!named && name !== undefined) throw new Error('legacy VXS1 snapshot is not eligible for automatic recovery; independently verify and recover it offline');
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(secret), raw.subarray(4, 16), { authTagLength: 16 });
  decipher.setAAD(named ? namedAad(name ?? '') : AAD);
  decipher.setAuthTag(raw.subarray(16, 32));
  let packed: Buffer;
  try {
    packed = Buffer.concat([decipher.update(raw.subarray(32)), decipher.final()]);
  } catch {
    throw new Error('snapshot can not be decrypted: wrong REMOTE_BACKUP_KEY, damaged file, or the snapshot was renamed');
  }
  return gunzipSync(packed);
}

// ---- storage ----------------------------------------------------------------------------------

export interface SnapshotAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
}

export interface SnapshotStore {
  list(): Promise<SnapshotAsset[]>;
  upload(name: string, sealed: string): Promise<void>;
  download(asset: SnapshotAsset): Promise<string>;
  remove(asset: SnapshotAsset): Promise<void>;
}

export class GithubReleaseStore implements SnapshotStore {
  private readonly http: OutboundHttp;
  private readonly repo: string;
  private readonly token: string;
  private readonly tag: string;
  private releaseId: number | null = null;

  constructor(options: { http: OutboundHttp; repo: string; token: string; tag: string }) {
    this.http = options.http;
    this.repo = options.repo;
    this.token = options.token;
    this.tag = options.tag;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...extra };
  }

  private fail(what: string, status: number, text: string): Error {
    let message = '';
    try {
      message = String((JSON.parse(text) as { message?: unknown }).message ?? '');
    } catch {
      // not JSON
    }
    const hint = status === 401 ? ' (token invalid or expired)' : status === 403 || status === 404 ? ' (repository not found or the token has no "Contents: read and write" access to it)' : '';
    return new Error(`GitHub ${what} failed: HTTP ${status}${hint}${message ? `: ${message.slice(0, 160)}` : ''}`);
  }

  private async release(): Promise<number> {
    if (this.releaseId !== null) return this.releaseId;
    const base = `${GITHUB_API}/repos/${this.repo}/releases`;
    const found = await this.http.request('GET', `${base}/tags/${encodeURIComponent(this.tag)}`, { headers: this.headers() });
    if (found.status === 200) {
      this.releaseId = Number((JSON.parse(found.text) as { id: number }).id);
      return this.releaseId;
    }
    if (found.status !== 404) throw this.fail('release lookup', found.status, found.text);
    const created = await this.http.request('POST', base, {
      headers: this.headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ tag_name: this.tag, name: 'VeltriX database snapshots', body: 'Encrypted automatic snapshots of the VeltriX database. Unreadable without REMOTE_BACKUP_KEY. Do not edit.', prerelease: true }),
    });
    if (created.status !== 201) throw this.fail('release creation (the data repository must have at least one commit, e.g. a README)', created.status, created.text);
    this.releaseId = Number((JSON.parse(created.text) as { id: number }).id);
    return this.releaseId;
  }

  async list(): Promise<SnapshotAsset[]> {
    const id = await this.release();
    const res = await this.http.request('GET', `${GITHUB_API}/repos/${this.repo}/releases/${id}/assets?per_page=100`, { headers: this.headers() });
    if (res.status !== 200) throw this.fail('snapshot list', res.status, res.text);
    return (JSON.parse(res.text) as Array<{ id: number; name: string; size: number }>)
      .filter((a) => REMOTE_SNAPSHOT_NAME_RE.test(a.name))
      .map((a) => ({ id: a.id, name: a.name, size: a.size }))
      .sort((a, b) => (a.name < b.name ? 1 : -1));
  }

  async upload(name: string, sealed: string): Promise<void> {
    const id = await this.release();
    const res = await this.http.request('POST', `${GITHUB_UPLOADS}/repos/${this.repo}/releases/${id}/assets?name=${encodeURIComponent(name)}`, {
      headers: this.headers({ 'content-type': 'application/octet-stream' }),
      body: sealed,
      timeoutMs: 60_000,
    });
    if (res.status !== 201) throw this.fail('snapshot upload', res.status, res.text);
  }

  async download(asset: SnapshotAsset): Promise<string> {
    const first = await this.http.request('GET', `${GITHUB_API}/repos/${this.repo}/releases/assets/${asset.id}`, {
      headers: this.headers({ accept: 'application/octet-stream' }),
      redirect: 'manual',
      maxBytes: MAX_SNAPSHOT_BYTES,
      timeoutMs: 60_000,
    });
    if (first.status === 200) return first.text;
    const location = first.headers.get('location');
    if (first.status < 300 || first.status > 399 || location === null) throw this.fail('snapshot download', first.status, first.text);
    // The signed URL carries its own short-lived authorisation: the token is NOT sent there.
    const res = await this.http.request('GET', location, { maxBytes: MAX_SNAPSHOT_BYTES, timeoutMs: 60_000 });
    if (res.status !== 200) throw this.fail('snapshot download', res.status, '');
    return res.text;
  }

  async remove(asset: SnapshotAsset): Promise<void> {
    const res = await this.http.request('DELETE', `${GITHUB_API}/repos/${this.repo}/releases/assets/${asset.id}`, { headers: this.headers() });
    if (res.status !== 204 && res.status !== 404) throw this.fail('old snapshot removal', res.status, res.text);
  }
}

// ---- service ----------------------------------------------------------------------------------

function stamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}-${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
}

export interface PushResult {
  readonly outcome: 'uploaded' | 'unchanged';
  readonly name?: string;
  readonly bytes?: number;
  readonly removed?: number;
}

export class RemoteBackup {
  private readonly store: SnapshotStore;
  private readonly key: string;
  private readonly databasePath: string;
  private readonly keep: number;
  private readonly minSnapshot: string | undefined;
  private readonly logger: Logger;
  private readonly workDir: string;
  private readonly now: () => Date;
  private lastHash: string | null = null;
  private running: Promise<PushResult> | null = null;
  /** For the operator report: when the last snapshot reached the store, and the last failure. */
  lastUploadAt: string | null = null;
  lastError: string | null = null;

  constructor(options: { store: SnapshotStore; key: string; databasePath: string; keep: number; logger: Logger; now?: () => Date; minSnapshot?: string }) {
    this.store = options.store;
    this.key = options.key;
    this.databasePath = options.databasePath;
    this.keep = options.keep;
    if (options.minSnapshot !== undefined && !REMOTE_SNAPSHOT_NAME_RE.test(options.minSnapshot)) throw new Error('invalid REMOTE_BACKUP_MIN_SNAPSHOT');
    this.minSnapshot = options.minSnapshot;
    this.logger = options.logger;
    this.workDir = join(dirname(options.databasePath), '.remote-backup');
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Restores the newest usable snapshot when the database file is missing. Returns what was restored,
   * or null when there was nothing to do (file present, or a brand-new installation with no snapshots).
   * Throws when snapshots exist but none can be restored — the caller must NOT start on an empty database.
   */
  async restoreIfMissing(): Promise<{ name: string; users: number; orders: number } | null> {
    if (existsSync(this.databasePath)) return null;
    const assets = (await this.store.list()).filter((asset) => REMOTE_SNAPSHOT_NAME_RE.test(asset.name)).sort((a, b) => a.name < b.name ? 1 : a.name > b.name ? -1 : 0);
    const eligible = assets.filter((asset) => this.minSnapshot === undefined || asset.name >= this.minSnapshot);
    if (eligible.length === 0 && this.minSnapshot !== undefined) {
      throw new Error('Remote backup: trusted minimum snapshot unavailable; refusing to start (empty or stale snapshot listing)');
    }
    if (assets.length === 0) {
      this.logger.info('Remote backup: no snapshots yet, starting with a new database');
      return null;
    }
    mkdirSync(dirname(this.databasePath), { recursive: true, mode: 0o700 });
    const errors: string[] = [];
    for (const asset of eligible.slice(0, 3)) {
      const temp = `${this.databasePath}.restore`;
      try {
        const plain = openSnapshot(await this.store.download(asset), this.key, asset.name);
        writeFileSync(temp, plain, { mode: 0o600 });
        const report = verifyBackup(temp);
        renameSync(temp, this.databasePath);
        this.lastHash = createHash('sha256').update(plain).digest('hex');
        this.logger.info('Remote backup: database restored', { snapshot: asset.name, users: report.users, orders: report.orders });
        return { name: asset.name, users: report.users, orders: report.orders };
      } catch (error) {
        rmSync(temp, { force: true });
        errors.push(`${asset.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`Remote backup: snapshots exist but none could be restored; refusing to start on an empty database. ${errors.join('; ')}`);
  }

  /** Takes a snapshot and uploads it if the data changed. Concurrent calls share one run. */
  push(reason: string): Promise<PushResult> {
    if (this.running !== null) return this.running;
    this.running = this.pushOnce(reason).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pushOnce(reason: string): Promise<PushResult> {
    const now = this.now();
    try {
      const copy = await backupDatabase(this.databasePath, this.workDir, 1, now);
      let plain: Buffer;
      try {
        plain = readFileSync(copy.file);
      } finally {
        rmSync(copy.file, { force: true });
      }
      const hash = createHash('sha256').update(plain).digest('hex');
      if (hash === this.lastHash) return { outcome: 'unchanged' };
      const name = `veltrix-${stamp(now)}.vxs`;
      if (this.minSnapshot !== undefined && name < this.minSnapshot) throw new Error('snapshot clock is older than REMOTE_BACKUP_MIN_SNAPSHOT');
      const sealed = sealSnapshot(plain, this.key, name);
      await this.store.upload(name, sealed);
      this.lastHash = hash;
      this.lastUploadAt = now.toISOString();
      this.lastError = null;
      const old = (await this.store.list()).slice(this.keep);
      for (const asset of old) await this.store.remove(asset);
      this.logger.info('Remote backup: snapshot uploaded', { reason, snapshot: name, bytes: sealed.length, users: copy.users, orders: copy.orders, removed: old.length });
      return { outcome: 'uploaded', name, bytes: sealed.length, removed: old.length };
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.logger.error('Remote backup FAILED', { reason, error: this.lastError });
      throw error;
    }
  }
}
