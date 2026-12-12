import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observe } from './testnet-observer.mjs';

test('rejects a wrong network before reading its height', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ jsonrpc: '2.0', id: 1, result: '0x1' }));
  await assert.rejects(observe('sepolia'), /Unexpected network/);
  await assert.rejects(observe('mainnet'), /Unknown network/);
  assert.equal(mock.mock.callCount(), 1);
});

test('rejects RPC errors, wrong response IDs and unsafe heights', async t => {
  const replies = [{ id: 1, error: {} }, { id: 2, result: '0x61' }, { id: 1, result: '0x61' },
    { id: 1, result: '0x20000000000000' }];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ jsonrpc: '2.0', ...replies.shift() }));
  await assert.rejects(observe('bscTestnet'), /Invalid RPC/);
  await assert.rejects(observe('bscTestnet'), /Invalid RPC/);
  await assert.rejects(observe('bscTestnet'), /Invalid height/);
});

test('reads only the pinned chain identity and block number', async t => {
  const methods = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://ethereum-sepolia-rpc.publicnode.com');
    assert.equal(options.redirect, 'error');
    methods.push(JSON.parse(options.body).method);
    return Response.json({ jsonrpc: '2.0', id: 1, result: methods.length === 1 ? '0xaa36a7' : '0x21' });
  });
  assert.deepEqual(await observe('sepolia'), { network: 'sepolia', height: 33 });
  assert.deepEqual(methods, ['eth_chainId', 'eth_blockNumber']);
});
