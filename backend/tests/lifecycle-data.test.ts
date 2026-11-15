/**
 * Re-audit item 5: the new tables (futures, community, passkeys, notifications...) are part of backups and
 * disappear with the account.
 *
 *  - BACKUP: a backup taken while the server runs has EVERY table of the live schema with the same number of
 *    rows (the online backup API copies the whole file; this guards against a future per-table allow-list),
 *    and a new server on the copy serves the user's futures position, community post and passkey.
 *  - DELETION: after POST /v1/me/delete a scan of EVERY table and EVERY text column finds neither the user id
 *    nor the community profile id. Only the audit trail may keep the user id (documented). The demo books still
 *    sum to zero (funds returned to the system side).
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { backupDatabase } from '../src/ops/backup.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { SoftAuthenticator } from './webauthn-authenticator.ts';

const dir = mkdtempSync(join(tmpdir(), 'vx-lifecycle-'));
const fake = new FakeBybitServer({ deltaIntervalMs: 50 });
const stacks: Stack[] = [];
let feedUrl: string | null = null;
const feedOf = async (): Promise<string> => (feedUrl ??= await fake.start());
after(async () => {
  for (const s of stacks) await s.app.stop();
  await fake.stop();
});

const call = (stack: Stack, method: string, path: string, user: TestUser, body?: unknown) =>
  http(stack, path, { method, headers: { ...user.auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

interface Seeded {
  readonly alice: TestUser;
  readonly bob: TestUser;
  readonly aliceProfile: string;
  readonly postId: string;
  readonly positionId: string;
}

async function seed(stack: Stack): Promise<Seeded> {
  const alice = await register(stack);
  const bob = await register(stack);
  for (const u of [alice, bob]) stack.app.db.run('UPDATE users SET created_at = ? WHERE id = ?', Date.now() - 86_400_000, u.userId);
  const position = await http(stack, '/v1/futures/positions', jsonPost({ clientRequestId: 'life-fut-0001', symbol: 'BTCUSDT', side: 'LONG', leverage: 5, margin: '300', stopLoss: '55000' }, alice.auth));
  assert.equal(position.status, 201, JSON.stringify(position.body));
  const a = await call(stack, 'POST', '/v1/community/profile', alice, { displayName: 'Alice Life' });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  const b = await call(stack, 'POST', '/v1/community/profile', bob, { displayName: 'Bob Life' });
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const post = await call(stack, 'POST', '/v1/community/posts', alice, { text: 'alice lifecycle post' });
  const bobPost = await call(stack, 'POST', '/v1/community/posts', bob, { text: 'bob lifecycle post' });
  const postId = post.body.data.id as string;
  assert.equal((await call(stack, 'POST', `/v1/community/posts/${postId}/comments`, bob, { text: 'bob replies to alice' })).status, 201);
  const aliceComment = await call(stack, 'POST', `/v1/community/posts/${bobPost.body.data.id}/comments`, alice, { text: 'alice replies to bob' });
  assert.equal(aliceComment.status, 201, JSON.stringify(aliceComment.body));
  assert.equal((await call(stack, 'POST', `/v1/community/posts/${bobPost.body.data.id}/reactions`, alice, { kind: 'like' })).status, 200);
  assert.equal((await call(stack, 'POST', `/v1/community/comments/${aliceComment.body.data.id}/reactions`, bob, { kind: 'useful' })).status, 200);
  assert.equal((await call(stack, 'POST', '/v1/community/reports', alice, { targetType: 'post', targetId: bobPost.body.data.id, reason: 'spam' })).status, 201);
  assert.equal((await call(stack, 'POST', '/v1/community/reports', bob, { targetType: 'post', targetId: postId, reason: 'other' })).status, 201);
  const authenticator = new SoftAuthenticator();
  const opts = (await http(stack, '/v1/me/passkeys/options', jsonPost({ password: alice.password }, alice.auth))).body.data;
  assert.equal((await http(stack, '/v1/me/passkeys', jsonPost(authenticator.create(opts), alice.auth))).status, 201);
  return { alice, bob, aliceProfile: a.body.data.id as string, postId, positionId: position.body.data.position.positionId as string };
}

const tables = (db: DatabaseSync): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
const count = (db: DatabaseSync, table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n);

describe('re-audit 5: backup and account deletion cover the new tables', () => {
  it('a backup has every table with the same row counts, and a server on the copy serves the new data', async () => {
    const feed = await feedOf();
    const dbPath = join(dir, 'live.db');
    const live = await startStack(feed, { DATABASE_PATH: dbPath });
    stacks.push(live);
    await waitLive(live);
    const s = await seed(live);
    const report = await backupDatabase(dbPath, join(dir, 'backups'), 3, new Date('2026-11-15T10:00:00Z'));
    assert.equal(report.integrity, 'ok');

    const copy = new DatabaseSync(report.file, { readOnly: true });
    const origin = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const names = tables(origin);
      assert.deepEqual(tables(copy), names, 'the backup has every table');
      const must = ['futures_positions', 'community_profiles', 'community_posts', 'community_comments', 'community_reactions', 'community_reports', 'webauthn_credentials', 'compliance_kyc', 'compliance_consents', 'compliance_webhook_events'];
      for (const t of must) assert.ok(names.includes(t), `schema has ${t}`);
      for (const t of names) assert.equal(count(copy, t), count(origin, t), `row count of ${t}`);
      assert.ok(count(copy, 'futures_positions') >= 1 && count(copy, 'community_posts') >= 2 && count(copy, 'webauthn_credentials') >= 1, 'the backup is not empty');
    } finally {
      copy.close();
      origin.close();
    }

    // Restore: a new server on the copy has the position, the post and the passkey.
    const restored = await startStack(feed, { DATABASE_PATH: report.file });
    stacks.push(restored);
    await waitLive(restored);
    // Sessions are in the backup too (documented: revoke all sessions after restoring a stolen/old backup).
    assert.equal((await http(restored, `/v1/futures/positions/${s.positionId}`, { headers: s.alice.auth })).status, 200);
    assert.equal((await http(restored, `/v1/community/posts/${s.postId}`, { headers: s.alice.auth })).status, 200);
    const keys = await http(restored, '/v1/me/passkeys', { headers: s.alice.auth });
    assert.equal(keys.body.data.passkeys.length, 1);
  });

  it('deleting an account leaves no row with its user id or community profile id (audit trail excepted) and the books still balance', async () => {
    const feed = await feedOf();
    const stack = await startStack(feed);
    stacks.push(stack);
    await waitLive(stack);
    const s = await seed(stack);
    const raw = stack.app.db;
    const names = (raw.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map((r) => r.name);
    const scan = (): string[] => {
      const hits: string[] = [];
      for (const t of names) {
        const cols = raw.all<{ name: string; type: string }>(`PRAGMA table_info("${t}")`).filter((c) => !/INT|REAL|BLOB/i.test(c.type));
        for (const c of cols) {
          const n = Number(raw.get<{ n: number }>(`SELECT COUNT(*) AS n FROM "${t}" WHERE "${c.name}" IN (?, ?)`, s.alice.userId, s.aliceProfile)?.n ?? 0);
          if (n > 0) hits.push(`${t}.${c.name} (${n})`);
        }
      }
      return hits;
    };
    const before = scan();
    assert.ok(before.length >= 8, `the scan sees the seeded data: ${before.join(', ')}`);

    const del = await http(stack, '/v1/me/delete', jsonPost({ password: s.alice.password }, s.alice.auth));
    assert.equal(del.status, 200, JSON.stringify(del.body));
    // Kept ON PURPOSE: the audit trail and the compliance records inside their legal retention period (no FK to users;
    // API.md "erasure-request": account deletion starts the same erasure, what is still within retention stays until it ends).
    const after = scan().filter((h) => !h.startsWith('audit_log.') && !h.startsWith('compliance_'));
    assert.deepEqual(after, [], 'rows left behind after deletion');

    // Bob is untouched, his post survives, and the double-entry books reconcile.
    assert.equal((await call(stack, 'GET', '/v1/community/posts', s.bob)).status, 200);
    const report = stack.app.reconciliation.run({ users: 'all' });
    assert.equal(report.ok, true, JSON.stringify(report));
  });
});
