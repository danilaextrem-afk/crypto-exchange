import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { proveTestnet4Output, decodeOutputEvidence } from '../../tools/funding-testnet/bitcoin-testnet4-proof.mts';
import type { FetchLike } from '../src/common/outbound-http.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest();
const double = (bytes: Buffer) => sha(sha(bytes));
const display = (bytes: Buffer) => Buffer.from(bytes).reverse().toString('hex');
const genesis = '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043';
const script = '0014' + '99'.repeat(20);
const pin = sha(Buffer.from(script, 'hex')).toString('hex');

function transaction(parent: string, value: bigint, duplicate = false) {
  const sats = Buffer.alloc(8);
  sats.writeBigUInt64LE(value);
  const input = parent + '0000000000ffffffff';
  const body = (duplicate ? '02' + input.repeat(2) : '01' + input) + '01' + sats.toString('hex') + '16' + script;
  const raw = '02000000' + body + '00000000';
  const witness = '020000000001' + body + '010101' + '00000000';
  const digest = double(Buffer.from(raw, 'hex'));
  return { id: display(digest), digest, raw, witness };
}

function fixture(duplicate = false, amount = 4000n) {
  const parent = transaction('aa'.repeat(32), 5000n);
  const tx = transaction(parent.digest.toString('hex'), amount, duplicate);
  const sibling = Buffer.alloc(32, 1);
  const root = double(Buffer.concat([sibling, tx.digest]));
  const header = Buffer.concat([Buffer.alloc(36), root, Buffer.alloc(12)]);
  const anchor = display(double(header));
  const proof = { pos: 1, block_height: 42, merkle: [display(sibling)] };
  const outputs = [{ value: Number(amount) }];
  const raw = new Map([
    ['/tx/' + parent.id + '/hex', parent.raw],
    ['/tx/' + tx.id + '/hex', duplicate ? tx.raw : tx.witness],
    ['/block/' + anchor + '/header', header.toString('hex')],
  ]);
  const sources = { secondGenesis: genesis, secondBlock: anchor, secondTip: '44', firstBlock: anchor };
  const fetchImpl: FetchLike = async (target, options) => {
    const url = new URL(target);
    assert.ok(['https://mempool.space', 'https://blockstream.info'].includes(url.origin));
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    const second = url.hostname === 'blockstream.info';
    const path = url.pathname.slice('/testnet4/api'.length);
    if (path === '/block-height/0') return new Response(second ? sources.secondGenesis : genesis);
    if (path === '/block-height/42') return new Response(second ? sources.secondBlock : sources.firstBlock);
    if (path === '/blocks/tip/height') return new Response(second ? sources.secondTip : '46');
    if (path === '/tx/' + tx.id) return Response.json({ txid: tx.id, vout: outputs,
      status: { confirmed: true, block_height: 42, block_hash: anchor } });
    if (path === '/tx/' + tx.id + '/merkle-proof') return Response.json(proof);
    assert.ok(raw.has(path));
    return new Response(raw.get(path));
  };
  return { sources, tx, parent, raw, proof, outputs, anchor,
    run: (scriptPin = pin) => proveTestnet4Output(tx.id, 0, anchor, scriptPin, fetchImpl) };
}

test('binds a witness transaction to pinned script and block, takes the lower confirmation count', async () => {
  const { run } = fixture();
  const report = await run();
  assert.equal(report.amountSats, '4000');
  assert.equal(report.transactionFeeSats, '1000');
  assert.equal(report.confirmations, 3);
  assert.equal(report.scriptSha256, pin);
  await assert.rejects(run('0'.repeat(64)), /Unverified/);
});

test('rejects reorg, wrong genesis, stale explorer and conflicting amount', async () => {
  for (const change of [{ secondGenesis: 'f'.repeat(64) }, { secondBlock: 'a'.repeat(64) }, { secondTip: '41' }]) {
    const { sources, run } = fixture();
    Object.assign(sources, change);
    await assert.rejects(run(), /Unverified/);
  }
  const { outputs, run } = fixture();
  outputs[0]!.value++;
  await assert.rejects(run(), /Unverified/);
});

test('rejects tampered Merkle branch, impossible position, block header and input value', async () => {
  const { proof, raw, run, anchor, parent } = fixture();
  proof.pos = 3;
  await assert.rejects(run(), /Unverified/);
  proof.pos = 1;
  proof.merkle = ['ff'.repeat(32)];
  await assert.rejects(run(), /Unverified/);
  proof.merkle = ['01'.repeat(32)];
  const header = '/block/' + anchor + '/header';
  const original = raw.get(header)!;
  raw.set(header, 'ff' + original.slice(2));
  await assert.rejects(run(), /Unverified/);
  raw.set(header, original);
  raw.set('/tx/' + parent.id + '/hex', parent.raw.replace('8813', '8913'));
  await assert.rejects(run(), /Unverified/);
  await assert.rejects(fixture(true).run(), /Unverified/);
  await assert.rejects(fixture(false, 5001n).run(), /Unverified/);
});

test('rejects trailing or missing bytes, non-minimal CompactSize and invalid witness flags', () => {
  const { tx } = fixture();
  for (const hex of [tx.raw + '00', tx.raw.slice(0, -2), tx.witness.slice(0, -12),
    '02000000fd0100' + tx.raw.slice(10), '020000000002' + tx.witness.slice(12)]) {
    assert.throws(() => decodeOutputEvidence(hex, tx.id), /Unverified/);
  }
});
