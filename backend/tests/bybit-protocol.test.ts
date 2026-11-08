import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildPingMessage, buildSubscribeMessage, parseBybitMessage, topicFor } from '../src/market-data/bybit-protocol.ts';

const TOPIC = topicFor(50, 'BTCUSDT');

function orderbook(overrides: Record<string, unknown> = {}, data: Record<string, unknown> = {}): string {
  return JSON.stringify({
    topic: TOPIC,
    type: 'snapshot',
    ts: 1672304484978,
    data: { s: 'BTCUSDT', b: [['16493.50', '0.006']], a: [['16611.00', '0.029']], u: 18521288, seq: 7961638724, ...data },
    cts: 1672304484976,
    ...overrides,
  });
}

describe('Bybit protocol', () => {
  it('builds subscribe and ping messages', () => {
    assert.equal(TOPIC, 'orderbook.50.BTCUSDT');
    assert.deepEqual(JSON.parse(buildSubscribeMessage(TOPIC)), { op: 'subscribe', args: [TOPIC] });
    assert.deepEqual(JSON.parse(buildPingMessage()), { op: 'ping' });
  });

  it('parses a snapshot', () => {
    const message = parseBybitMessage(orderbook(), TOPIC, 'BTCUSDT');
    assert.equal(message.kind, 'orderbook');
    if (message.kind !== 'orderbook') return;
    assert.equal(message.type, 'snapshot');
    assert.equal(message.updateId, 18521288);
    assert.equal(message.seq, 7961638724);
    assert.equal(message.exchangeTs, 1672304484978);
    assert.equal(message.bids[0]?.price.toString(), '16493.5');
    assert.equal(message.asks[0]?.size.toString(), '0.029');
  });

  it('parses a delta with a zero-size deletion', () => {
    const message = parseBybitMessage(orderbook({ type: 'delta' }, { b: [['16493.50', '0']], a: [] }), TOPIC, 'BTCUSDT');
    assert.equal(message.kind, 'orderbook');
    if (message.kind !== 'orderbook') return;
    assert.equal(message.type, 'delta');
    assert.equal(message.bids[0]?.size.isZero(), true);
  });

  it('recognises subscribe acknowledgements', () => {
    assert.deepEqual(parseBybitMessage('{"success":true,"ret_msg":"subscribe","conn_id":"x","op":"subscribe"}', TOPIC, 'BTCUSDT'), {
      kind: 'subscribe',
      success: true,
      message: 'subscribe',
    });
    const failed = parseBybitMessage('{"success":false,"ret_msg":"error:handler not found","op":"subscribe"}', TOPIC, 'BTCUSDT');
    assert.equal(failed.kind === 'subscribe' && failed.success, false);
  });

  it('recognises pong in both Bybit formats', () => {
    assert.equal(parseBybitMessage('{"success":true,"ret_msg":"pong","conn_id":"x","op":"ping"}', TOPIC, 'BTCUSDT').kind, 'pong');
    assert.equal(parseBybitMessage('{"op":"pong","args":["1675418560633"]}', TOPIC, 'BTCUSDT').kind, 'pong');
  });

  it('ignores other topics and unknown messages', () => {
    assert.equal(parseBybitMessage(orderbook({ topic: 'orderbook.1.ETHUSDT' }), TOPIC, 'BTCUSDT').kind, 'other');
    assert.equal(parseBybitMessage('{"hello":"world"}', TOPIC, 'BTCUSDT').kind, 'other');
  });

  it('marks malformed input as invalid instead of throwing', () => {
    const cases: string[] = [
      'not json',
      '[]',
      '42',
      orderbook({ type: 'weird' }),
      orderbook({}, { s: 'ETHUSDT' }),
      orderbook({}, { u: -1 }),
      orderbook({}, { u: 1.5 }),
      orderbook({}, { u: '5x' }),
      orderbook({}, { u: '-5' }),
      orderbook({ ts: 'now' }),
      orderbook({ ts: '' }),
      orderbook({ ts: '1.5' }),
      orderbook({}, { b: 'nope' }),
      orderbook({}, { b: [['abc', '1']] }),
      orderbook({}, { b: [['1e3', '1']] }),
      orderbook({}, { b: [[1000, 1]] }),
      orderbook({}, { b: [['-5', '1']] }),
      orderbook({}, { b: [['0', '1']] }),
      orderbook({}, { a: [['5', '-1']] }),
      orderbook({}, { a: [['5']] }),
      orderbook({ data: null }),
    ];
    for (const raw of cases) {
      const message = parseBybitMessage(raw, TOPIC, 'BTCUSDT');
      assert.equal(message.kind, 'invalid', `expected invalid for ${raw.slice(0, 80)}`);
    }
  });

  it('accepts ts and u sent as digit strings (Bybit spot example shows ts as a string)', () => {
    const message = parseBybitMessage(orderbook({ ts: '1772694601512' }, { u: '42', seq: '7' }), TOPIC, 'BTCUSDT');
    assert.equal(message.kind, 'orderbook');
    if (message.kind !== 'orderbook') return;
    assert.equal(message.exchangeTs, 1772694601512);
    assert.equal(message.updateId, 42);
    assert.equal(message.seq, 7);
  });

  it('rejects oversized messages', () => {
    assert.equal(parseBybitMessage('x'.repeat(1_000_001), TOPIC, 'BTCUSDT').kind, 'invalid');
  });
});
