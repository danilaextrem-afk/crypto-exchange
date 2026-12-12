import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { inspectJournal } from './sepolia-journal.mjs';
import { fixture, previous, tx } from './sepolia-fixture.mjs';

const amount = 2n ** 256n - 1n;
const expected = { tx, ordinal: 0, reference: 'first', recipient: '0x' + '2'.repeat(40), amountMicros: String(amount) };

function setup(t, rows = [expected]) {
  const dir = mkdtempSync(join(tmpdir(), 'sepolia-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'journal.sqlite'), manifest = join(dir, 'expected.json');
  const bytes = JSON.stringify(rows);
  writeFileSync(manifest, bytes);
  const pin = createHash('sha256').update(bytes).digest('hex');
  const run = (mode, head) => inspectJournal(mode, db, manifest, pin, head);
  return { db, manifest, pin, run };
}

test('repeated snapshots, two events in a single transaction and one exact network fee', async t => {
  const { receipt, log, logs, item } = fixture(t);
  receipt.logs.push({ ...log, logIndex: '0x4' });
  logs.items.push({ ...item, index: 4 });
  const { db, run } = setup(t, [expected, { ...expected, reference: 'second', ordinal: 1 }]);
  const initial = await run('init');
  await assert.rejects(run('init'));
  const first = await run('refresh', initial.head);
  assert.equal(first.state, 'MATCHED');
  assert.equal(first.events, 2);
  assert.equal(first.transactions, 1);
  assert.equal(first.amountMicros, String(2n * amount));
  assert.equal(first.transactionFeesWei, '32');
  const before = readFileSync(db);
  assert.deepEqual(await run('verify', first.head), first);
  assert.deepEqual(readFileSync(db), before);
  const second = await run('refresh', first.head);
  assert.equal(second.amountMicros, first.amountMicros);
  assert.equal(second.transactionFeesWei, '32');
  await assert.rejects(run('verify', first.head));
  writeFileSync(db, before);
  await assert.rejects(run('verify', second.head));
});

test('missing evidence suppresses totals and a finality reversal remains under review', async t => {
  const { finalized, receipt } = fixture(t);
  const { run } = setup(t);
  const finalBlock = { ...finalized };
  Object.assign(finalized, { hash: previous, number: '0xf' });
  let report = await run('init');
  for (const [status, final, state] of [
    ['0x1', false, 'PENDING'], ['0x1', true, 'MATCHED'], ['0x0', true, 'UNVERIFIED'],
    ['0x1', false, 'REVIEW'], ['0x1', true, 'REVIEW'],
  ]) {
    receipt.status = status;
    Object.assign(finalized, final ? finalBlock : { hash: previous, number: '0xf' });
    report = await run('refresh', report.head);
    assert.equal(report.state, state);
    assert.equal('amountMicros' in report, state === 'MATCHED');
  }
  assert.deepEqual(await run('verify', report.head), report);
});

test('a changed canonical block cannot silently replace an earlier inclusion', async t => {
  const { block, receipt, log, item, finalized } = fixture(t);
  const { run } = setup(t);
  const first = await run('refresh', (await run('init')).head);
  block.hash = receipt.blockHash = log.blockHash = item.block_hash = finalized.hash = previous;
  assert.equal((await run('refresh', first.head)).state, 'REVIEW');
});

test('conflicting duplicate keys, mismatched expectations and edits are never matched', async t => {
  fixture(t);
  await assert.rejects(setup(t, [expected, { ...expected, reference: 'other' }]).run('init'));
  await assert.rejects(setup(t, [expected, { ...expected, ordinal: 2 }]).run('init'));
  for (const override of [{ amountMicros: '42' }, { recipient: '0x' + 'a'.repeat(40) }]) {
    const { run, manifest } = setup(t, [{ ...expected, ...override }]);
    const report = await run('refresh', (await run('init')).head);
    assert.equal(report.state, 'REVIEW');
    writeFileSync(manifest, '[]');
    await assert.rejects(run('verify', report.head));
  }
});

test('interrupted network fetch leaves an incomplete checkpoint, safe to recheck after review', async t => {
  const { db, manifest, pin, run } = setup(t);
  const initial = await run('init');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { inspectJournal } from '${new URL('./sepolia-journal.mjs', import.meta.url).href}';
    globalThis.fetch = () => process.kill(process.pid, 'SIGKILL');
    await inspectJournal('refresh', ...process.argv.slice(1));
  `, db, manifest, pin, initial.head], { timeout: 5000 });
  assert.equal(child.signal, 'SIGKILL');
  await assert.rejects(run('verify', initial.head));
  const pending = await run('inspect', initial.head);
  assert.equal(pending.incomplete, true);
  assert.equal(pending.state, 'REVIEW_SUFFIX');
  assert.equal((await run('verify', pending.candidateHead)).state, 'INCOMPLETE');
  fixture(t);
  const current = await run('refresh', pending.candidateHead);
  assert.equal(current.state, 'MATCHED');
  const archive = new DatabaseSync(db);
  try {
    assert.throws(() => archive.exec('DELETE FROM history'));
    assert.throws(() => archive.exec("UPDATE history SET body = '{}'"));
    const trigger = archive.prepare("SELECT sql FROM sqlite_schema WHERE name='immutable_update'").get().sql;
    archive.exec("DROP TRIGGER immutable_update; UPDATE history SET body = '{}' WHERE seq = 2");
    archive.exec(trigger);
  } finally { archive.close(); }
  await assert.rejects(run('verify', current.head));
});

test('a stale concurrent refresh cannot commit over a newer observation', async t => {
  fixture(t);
  const { run } = setup(t);
  const initial = await run('init');
  const slow = run('refresh', initial.head);
  const pending = await run('inspect', initial.head);
  const next = run('refresh', pending.candidateHead);
  await assert.rejects(slow);
  const current = await next;
  assert.equal(current.state, 'MATCHED');
  assert.deepEqual(await run('verify', current.head), current);
});
