import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeUsdc } from './sepolia-usdc.mjs';

const tx = '0x' + '1'.repeat(64);
const blockHash = '0x' + '2'.repeat(64);
const previous = '0x' + '3'.repeat(64);
const address = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';
const topics = ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  '0x' + '0'.repeat(24) + '1'.repeat(40), '0x' + '0'.repeat(24) + '2'.repeat(40)];
const data = '0x' + 'f'.repeat(64);

function fixture(t) {
  const log = { address, topics, data, transactionHash: tx, blockHash, blockNumber: '0x10', logIndex: '0x3', removed: false };
  const receipt = { transactionHash: tx, blockHash, blockNumber: '0x10', transactionIndex: '0x0',
    status: '0x1', gasUsed: '0x10', effectiveGasPrice: '0x2', logs: [log] };
  const block = { hash: blockHash, number: '0x10', transactions: [tx] };
  const finalized = { hash: blockHash, number: '0x10' };
  const item = { index: 3, address: { hash: address }, topics: [...topics, null], data, transaction_hash: tx,
    block_hash: blockHash, block_number: 16 };
  const logs = { items: [item], next_page_params: null };
  const summary = { hash: tx, block_number: 16, status: 'ok', fee: { type: 'actual', value: '32' } };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (!options.body) {
      assert.ok(url.startsWith('https://eth-sepolia.blockscout.com/api/v2/transactions/' + tx));
      return Response.json(url.endsWith('/logs') ? logs : summary);
    }
    const { method, params } = JSON.parse(options.body);
    const result = { eth_chainId: '0xaa36a7', eth_getTransactionReceipt: receipt, eth_blockNumber: '0x12',
      eth_getBlockByNumber: params[0] === 'finalized' ? finalized : block }[method];
    assert.ok(result);
    return Response.json({ jsonrpc: '2.0', id: 1, result });
  });
  return { receipt, log, block, finalized, summary, logs, item };
}

test('replays preserve identity, full uint256 amounts and per-transaction fees', async t => {
  const { log, item, finalized } = fixture(t);
  const event = await observeUsdc(tx, 0);
  assert.equal(event.amountMicros, (2n ** 256n - 1n).toString());
  assert.equal(event.transactionFeeWei, '32');
  assert.equal(event.confirmations, '3');
  assert.equal(event.state, 'FINALIZED');
  log.logIndex = '0x5';
  item.index = 5;
  assert.deepEqual(await observeUsdc(tx, 0, blockHash), event);
  assert.equal((await observeUsdc(tx, 0, previous)).state, 'BLOCK_CHANGED');
  finalized.hash = previous;
  finalized.number = '0xf';
  assert.equal((await observeUsdc(tx, 0)).state, 'PENDING');
});

for (const [label, change] of Object.entries({
  reverted: x => { x.receipt.status = '0x0'; },
  removed: x => { x.log.removed = true; },
  reorg: x => { x.block.hash = previous; },
  'wrong transaction': x => { x.block.transactions = [previous]; },
  'wrong token': x => { x.log.address = '0x' + 'a'.repeat(40); },
  'wrong fee': x => { x.summary.fee.value = '31'; },
  'different event': x => { x.item.data = previous; },
  'partial page': x => { x.logs.next_page_params = { index: 4 }; },
  'missing receipt': x => { x.receipt.logs = []; },
  'conflicting finality': x => { x.finalized.hash = previous; },
})) {
  test('refuses ' + label, async t => {
    change(fixture(t));
    await assert.rejects(observeUsdc(tx, 0), /Unverified/);
  });
}

function paged(t, mutate = () => {}) {
  const { receipt, log, item } = fixture(t);
  const fallback = globalThis.fetch;
  const pages = [];
  receipt.logs = Array.from({ length: 117 }, (_, i) => ({ ...log, logIndex: '0x' + (i + 3).toString(16) }));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (options.body || !url.includes('/logs')) return fallback(url, options);
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://eth-sepolia.blockscout.com');
    assert.equal(parsed.pathname, '/api/v2/transactions/' + tx + '/logs');
    const start = pages.length * 50;
    assert.equal(parsed.search, start ? '?index=' + (start + 2) + '&block_number=16' : '');
    pages.push(start);
    const items = receipt.logs.slice(start, start + 50).map((_, i) => ({ ...item, index: start + i + 3 }));
    const result = { items, next_page_params: start < 100 ? { index: start + 52, block_number: 16 } : null };
    mutate(result, start);
    return Response.json(result);
  });
  return pages;
}

test('reconciles all pages before returning an event from the last page', async t => {
  const pages = paged(t);
  const result = await observeUsdc(tx, 116);
  assert.equal(result.eventId, 'sepolia:USDC:' + tx + ':116');
  assert.equal(result.state, 'FINALIZED');
  assert.deepEqual(pages, [0, 50, 100]);
});

for (const [label, mutate] of Object.entries({
  duplicate: p => { p.items[0].index--; },
  gap: p => { p.items.shift(); },
  'wrong block': p => { p.items[1].block_hash = previous; },
  'backwards cursor': p => { p.next_page_params.index = 52; },
  'untrusted cursor fields': p => { p.next_page_params.url = 'https://example.invalid'; },
  'premature end': p => { p.next_page_params = null; },
  'empty page': p => { p.items = []; },
})) {
  test('refuses ' + label + ' after the requested event', async t => {
    const pages = paged(t, (page, start) => { if (start === 50) mutate(page); });
    await assert.rejects(observeUsdc(tx, 0), /Unverified/);
    assert.equal(pages.length, 2);
  });
}
