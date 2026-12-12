import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readBitcoinTestnet4Output } from '../../tools/funding-testnet/bitcoin-testnet4.mts';
import type { FetchLike } from '../src/common/outbound-http.ts';

const txId = 'a'.repeat(64);
const blockHash = 'b'.repeat(64);
const txPath = '/tx/' + txId;
const blockPath = '/block-height/396';
const tipPath = '/blocks/tip/height';
const confirmed = { confirmed: true, block_height: 396, block_hash: blockHash };
const transaction = (value: string, status: unknown = confirmed, id = txId) =>
  `{"txid":"${id}","vout":[{"value":100000000},{"value":${value}}],"status":${JSON.stringify(status)}}`;

function fixture(replies: Record<string, string | Response>) {
  const paths: string[] = [];
  const fetchImpl: FetchLike = async (target, init) => {
    const url = new URL(target);
    assert.equal(url.origin, 'https://mempool.space');
    assert.equal(url.search, '');
    assert.equal(url.hash, '');
    assert.ok(url.pathname.startsWith('/testnet4/api/'));
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).has('authorization'), false);
    assert.ok(init.signal instanceof AbortSignal);
    const path = url.pathname.slice('/testnet4/api'.length);
    paths.push(path);
    const response = replies[path];
    assert.ok(response !== undefined, 'unexpected Testnet4 request ' + path);
    return typeof response === 'string' ? new Response(response) : response;
  };
  return { paths, fetchImpl };
}

test('reads the selected output and counts confirmations only for the active Testnet4 block', async () => {
  const { paths, fetchImpl } = fixture({ [txPath]: transaction('1'), [blockPath]: blockHash, [tipPath]: '400\n' });
  assert.deepEqual(await readBitcoinTestnet4Output(txId, 1, fetchImpl), {
    network: 'bitcoin-testnet4', txId, outputIndex: 1, amountSats: '1', amountBtc: '0.00000001',
    confirmed: true, confirmations: 5, blockHeight: 396, blockHash,
  });
  assert.deepEqual(paths, [txPath, tipPath, blockPath]);
});

test('labels a known mempool output unconfirmed without looking up a block', async () => {
  const { paths, fetchImpl } = fixture({ [txPath]: transaction('25000001', { confirmed: false }) });
  assert.deepEqual(await readBitcoinTestnet4Output(txId, 1, fetchImpl), {
    network: 'bitcoin-testnet4', txId, outputIndex: 1, amountSats: '25000001', amountBtc: '0.25000001',
    confirmed: false, confirmations: 0, blockHeight: null, blockHash: null,
  });
  assert.deepEqual(paths, [txPath]);
});

test('validates transaction identifiers and output indices before sending any request', async () => {
  const { paths, fetchImpl } = fixture({});
  for (const id of ['../testnet', txId + '\n', txId.toUpperCase(), '0'.repeat(63), 'z'.repeat(64)]) {
    await assert.rejects(readBitcoinTestnet4Output(id, 1, fetchImpl), /transaction ID/);
  }
  for (const index of [-1, 0.1, NaN, Infinity, 0x100000000]) {
    await assert.rejects(readBitcoinTestnet4Output(txId, index, fetchImpl), /output index/);
  }
  assert.deepEqual(paths, []);
});

test('rejects fractional, exponent, negative or oversized satoshi amounts and missing outputs', async () => {
  for (const raw of ['1.5', '1.00000000000000001', '1e0', '-0', '-1', '"1"', '2100000000000001']) {
    const { paths, fetchImpl } = fixture({ [txPath]: transaction(raw) });
    await assert.rejects(readBitcoinTestnet4Output(txId, 1, fetchImpl), /transaction response|satoshi amount/);
    assert.deepEqual(paths, [txPath]);
  }
  const { fetchImpl } = fixture({ [txPath]: transaction('1') });
  await assert.rejects(readBitcoinTestnet4Output(txId, 2, fetchImpl), /Missing output/);
});

test('rejects substituted transactions and inconsistent confirmation evidence', async () => {
  const foreign = fixture({ [txPath]: transaction('1', confirmed, 'c'.repeat(64)) });
  await assert.rejects(readBitcoinTestnet4Output(txId, 1, foreign.fetchImpl), /Mismatched Bitcoin Testnet4 transaction/);
  for (const badStatus of [{ ...confirmed, block_height: -1 }, { confirmed: true }, { ...confirmed, confirmed: false }]) {
    const { paths, fetchImpl } = fixture({ [txPath]: transaction('1', badStatus) });
    await assert.rejects(readBitcoinTestnet4Output(txId, 1, fetchImpl), /confirmation status|transaction response/);
    assert.deepEqual(paths, [txPath]);
  }
  for (const [tip, activeHash] of [
    ['395', blockHash], ['4e2', blockHash], ['4294967296', blockHash], ['400', 'c'.repeat(64)],
  ] as const) {
    const { fetchImpl } = fixture({ [txPath]: transaction('1'), [blockPath]: activeHash, [tipPath]: tip });
    await assert.rejects(readBitcoinTestnet4Output(txId, 1, fetchImpl), /confirmation evidence is inconsistent/);
  }
});

test('fails closed for missing, redirected and oversized provider responses', async () => {
  for (const status of [302, 404, 429, 503]) {
    const { paths, fetchImpl } = fixture({ [txPath]: new Response('', { status }) });
    await assert.rejects(readBitcoinTestnet4Output(txId, 1, fetchImpl), new RegExp('HTTP ' + status));
    assert.deepEqual(paths, [txPath]);
  }
  const { fetchImpl } = fixture({ [txPath]: new Response('', { headers: { 'content-length': '1048577' } }) });
  await assert.rejects(readBitcoinTestnet4Output(txId, 1, fetchImpl), /Response too large/);
});
