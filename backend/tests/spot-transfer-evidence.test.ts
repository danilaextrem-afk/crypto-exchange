import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectSpotOfflineRestore } from '../scripts/spot-offline-restore-preflight.ts';
import { readTransferManifest } from '../scripts/spot-transfer-evidence.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { sandboxTransfer, transferPayload } from '../src/exchange/spot-transfer.ts';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const raw = (key: KeyObject) => Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url').toString('hex');

test('offline preflight requires pinned independent evidence for every transfer', t => {
  const dir = mkdtempSync(join(tmpdir(), 'transfer-proof-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'archive.sqlite');
  const manifest = join(dir, 'evidence.json');
  const owner = generateKeyPairSync('ed25519'), reviewer = generateKeyPairSync('ed25519');
  const recipient = generateKeyPairSync('ed25519').publicKey;
  const db = openDatabase(path);
  const intent = { id: 'secret-id', sender: 'alice', recipient: 'bob', asset: 'USDT', amount: '1', issuedAt: 10, expiresAt: 20 };
  const payload = transferPayload(intent);
  const signature = (key: KeyObject) => sign(null, Buffer.from(payload), key).toString('hex');
  try {
    new SpotLedger(db).issueSandbox('seed', 'alice', 'USDT', '10');
    sandboxTransfer(db, {
      walletKey: account => account === 'alice' ? owner.publicKey : recipient, reviewerKey: reviewer.publicKey,
      halt: () => ({ isOpen: () => true }), now: () => 12,
    }, intent, signature(owner.privateKey), signature(reviewer.privateKey));
    db.exec('PRAGMA journal_mode = DELETE');
  } finally { db.close(); }
  const record = { id: intent.id, payloadSha256: digest(payload), committedAt: 12, owner: raw(owner.publicKey),
    recipient: raw(recipient), reviewer: raw(reviewer.publicKey) };
  const args = ['--offline-copy', path];
  function evidence(records: typeof record[]) {
    const bytes = JSON.stringify(records);
    writeFileSync(manifest, bytes);
    return readTransferManifest(manifest, digest(bytes));
  }
  const before = readFileSync(path);
  const check = (records: typeof record[]) => inspectSpotOfflineRestore(args, digest(readFileSync(path)), evidence(records));
  assert.equal(inspectSpotOfflineRestore(args).decision, 'NO-GO');
  assert.equal(check([]).decision, 'NO-GO');
  assert.equal(check([{ ...record, reviewer: record.owner }]).decision, 'NO-GO');
  assert.equal(check([{ ...record, owner: record.recipient }]).decision, 'NO-GO');
  assert.equal(check([{ ...record, committedAt: 13 }]).decision, 'NO-GO');
  assert.equal(check([record, { ...record, id: 'missing' }]).decision, 'NO-GO');
  assert.throws(() => evidence([record, record]), /Invalid evidence/);
  assert.equal(check([record]).decision, 'GO');

  const cli = fileURLToPath(new URL('../scripts/spot-offline-restore-preflight.ts', import.meta.url));
  for (const valid of [true, false]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', cli, ...args,
      '--sha256', digest(before), '--transfer-manifest', manifest, '--manifest-sha256',
      valid ? digest(readFileSync(manifest)) : '0'.repeat(64)], { encoding: 'utf8' });
    assert.equal(result.status, valid ? 0 : 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).decision, valid ? 'GO' : 'NO-GO');
    assert.doesNotMatch(result.stdout, /alice|bob|secret-id|archive.sqlite/);
  }
  assert.deepEqual(readFileSync(path), before);
  // Simulate a forged archive whose schema and double-entry balances are still intact.
  for (const sql of ["UPDATE exchange_spot_transfers SET reviewer_signature = owner_signature",
    "UPDATE exchange_spot_transfers SET owner_signature = reviewer_signature",
    "UPDATE exchange_spot_transfers SET committed_at = 20",
    "UPDATE exchange_spot_transfers SET payload = json_set(payload, '$.amount', '2')"]) {
    writeFileSync(path, before);
    const copy = new DatabaseSync(path);
    try {
      const trigger = copy.prepare("SELECT sql FROM sqlite_schema WHERE name='exchange_spot_transfer_no_update'").get()!;
      copy.exec('DROP TRIGGER exchange_spot_transfer_no_update');
      copy.exec(sql);
      copy.exec(String(trigger.sql));
    } finally { copy.close(); }
    const result = check([record]);
    assert.equal(result.stages.schema, 'pass');
    assert.equal(result.decision, 'NO-GO');
    assert.equal(result.accounting?.invariantViolations.spot_transfer_evidence, 1);
  }
});
