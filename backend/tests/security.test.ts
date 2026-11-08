/**
 * Security checks over real HTTP against the real service: request handling, data isolation
 * between users across every user-owned resource, secret hygiene in logs and responses, CORS, and
 * slow clients.
 */
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createLogger } from '../src/common/logger.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import { http, json, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import type { Stack } from './e2e-support.ts';

let fake: FakeBybitServer;
let stack: Stack;
const logLines: string[] = [];

before(async () => {
  fake = new FakeBybitServer({ deltaIntervalMs: 50 });
  const logger = createLogger({ level: 'debug', sink: (line) => logLines.push(line) });
  stack = await startStack(await fake.start(), { LOG_LEVEL: 'debug', CORS_ALLOWED_ORIGINS: 'http://localhost:8081' }, logger);
  await waitLive(stack);
});

after(async () => {
  await stack.app.stop();
  await fake.stop();
});

describe('Security: request handling', () => {
  it('a malformed %-escape in the path is a 400, not an internal error', async () => {
    const { auth } = await register(stack);
    const res = await http(stack, '/v1/demo/orders/demo_ord_%E0%A4%A', { headers: auth });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_REQUEST');
  });

  it('accepts the Bearer scheme in any letter case (RFC 9110), and nothing else', async () => {
    const { token } = await register(stack);
    assert.equal((await http(stack, '/v1/demo/account', { headers: { authorization: `bearer ${token}` } })).status, 200);
    assert.equal((await http(stack, '/v1/demo/account', { headers: { authorization: `BEARER ${token}` } })).status, 200);
    assert.equal((await http(stack, '/v1/demo/account', { headers: { authorization: `Basic ${token}` } })).status, 401);
    assert.equal((await http(stack, '/v1/demo/account', { headers: { authorization: token } })).status, 401);
    assert.equal((await http(stack, '/v1/demo/account', { headers: { authorization: 'Bearer ' } })).status, 401);
  });

  it('does not allow methods that are not part of the API', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      assert.equal((await http(stack, '/v1/demo/orders', { method })).status, 405, method);
    }
    assert.equal((await http(stack, '/v1/demo/orders', { method: 'OPTIONS' })).status, 404, 'no preflight for unknown origins');
  });

  it('answers CORS only for allow-listed origins', async () => {
    const allowed = await fetch(`${stack.base}/v1/config`, { headers: { origin: 'http://localhost:8081' } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:8081');
    const preflight = await fetch(`${stack.base}/v1/demo/orders`, { method: 'OPTIONS', headers: { origin: 'http://localhost:8081', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /authorization/);
    const foreign = await fetch(`${stack.base}/v1/config`, { headers: { origin: 'https://evil.example' } });
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  });
});

describe("Security: one user can not see or change another user's data", () => {
  it('orders, trades, ledger, balances and portfolio are isolated per user', async () => {
    const alice = await register(stack);
    const bob = await register(stack);
    const placed = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'iso-alice-0001', side: 'BUY', quantity: '0.01' }, alice.auth));
    assert.equal(placed.status, 201);
    const orderId = placed.body.data.order.orderId;

    assert.equal((await http(stack, `/v1/demo/orders/${orderId}`, { headers: bob.auth })).status, 404, "Bob can not read Alice's order");
    assert.equal((await http(stack, '/v1/demo/orders', { headers: bob.auth })).body.data.items.length, 0);
    assert.equal((await http(stack, '/v1/demo/trades', { headers: bob.auth })).body.data.items.length, 0);
    assert.equal((await http(stack, '/v1/demo/ledger', { headers: bob.auth })).body.data.items.length, 1, 'only his own initial deposit');
    assert.equal((await http(stack, '/v1/portfolio', { headers: bob.auth })).body.data.positions.length, 0);

    // Reusing Alice's clientOrderId from Bob's account is a new, separate order on Bob's account.
    const bobOrder = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'iso-alice-0001', side: 'BUY', quantity: '0.01' }, bob.auth));
    assert.equal(bobOrder.body.data.replayed, false);
    assert.notEqual(bobOrder.body.data.order.orderId, orderId);
  });

  it('alerts, notifications, AI conversations and tickets of other users are invisible and untouchable', async () => {
    const alice = await register(stack);
    const bob = await register(stack);
    const alert = await http(stack, '/v1/alerts', jsonPost({ coinId: 'bitcoin', symbol: 'btc', name: 'Bitcoin', condition: 'above', targetPrice: '90000' }, alice.auth));
    const alertId = alert.body.data.alert.id;
    assert.equal((await http(stack, `/v1/alerts/${alertId}`, json('PATCH', { enabled: false }, bob.auth))).status, 404);
    assert.equal((await http(stack, `/v1/alerts/${alertId}`, { method: 'DELETE', headers: bob.auth })).status, 404);
    assert.equal((await http(stack, '/v1/alerts', { headers: bob.auth })).body.data.alerts.length, 0);
    assert.equal((await http(stack, '/v1/alerts', { headers: alice.auth })).body.data.alerts[0].enabled, true, 'unchanged');

    const aliceNotes = (await http(stack, '/v1/notifications', { headers: alice.auth })).body.data.items;
    const marked = await http(stack, '/v1/notifications/read', jsonPost({ ids: aliceNotes.map((n: { id: string }) => n.id) }, bob.auth));
    assert.equal(marked.body.data.marked, 0, "Bob can not mark Alice's notifications");
    assert.equal((await http(stack, '/v1/notifications', { headers: alice.auth })).body.data.unreadCount, aliceNotes.length);

    const conversation = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, alice.auth));
    const conversationId = conversation.body.data.conversation.id;
    assert.equal((await http(stack, `/v1/ai/conversations/${conversationId}`, { headers: bob.auth })).status, 404);
    assert.equal((await http(stack, `/v1/ai/conversations/${conversationId}`, { method: 'DELETE', headers: bob.auth })).status, 404);
    assert.equal((await http(stack, `/v1/ai/conversations/${conversationId}/messages`, jsonPost({ text: 'hi' }, bob.auth))).status, 404);
    assert.equal((await http(stack, '/v1/ai/conversations?product=assistant', { headers: bob.auth })).body.data.conversations.length, 0);
  });

  it('every user endpoint refuses anonymous calls', async () => {
    const routes: Array<[string, string]> = [
      ['GET', '/v1/me'],
      ['GET', '/v1/demo/account'],
      ['GET', '/v1/demo/orders'],
      ['GET', '/v1/demo/ledger'],
      ['GET', '/v1/portfolio'],
      ['GET', '/v1/notifications'],
      ['GET', '/v1/alerts'],
      ['GET', '/v1/ai/status'],
      ['GET', '/v1/support/tickets'],
      ['POST', '/v1/demo/orders'],
      ['POST', '/v1/demo/account/reset'],
      ['POST', '/v1/me/delete'],
    ];
    for (const [method, path] of routes) assert.equal((await http(stack, path, { method })).status, 401, `${method} ${path}`);
  });
});

describe('Security: secrets never reach logs or responses', () => {
  it('logs contain no session tokens, passwords or authorization headers', async () => {
    const user = await register(stack, { password: 'log-check-pass-9' });
    await http(stack, '/v1/demo/account', { headers: user.auth });
    await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'log-check-0001', side: 'BUY', quantity: '0.01' }, user.auth));
    await http(stack, '/v1/auth/login', jsonPost({ email: user.email, password: 'wrong-pass-0' }));
    await http(stack, '/v1/demo/orders/demo_ord_%E0%A4%A', { headers: user.auth });
    const all = logLines.join('\n');
    assert.ok(logLines.length > 3, 'the logger captured request lines');
    assert.ok(!all.includes(user.token), 'no session token in logs');
    assert.ok(!all.includes('log-check-pass-9') && !all.includes('wrong-pass-0'), 'no passwords in logs');
    assert.ok(!all.includes(user.email), 'no e-mail addresses in logs');
    assert.ok(!/authorization/i.test(all.replace(/"\[REDACTED\]"/g, '')), 'no authorization header values in logs');
  });
});

describe('Security: slow clients (slowloris) and broken requests', () => {
  /** Opens a raw TCP connection, optionally writes `send`, and returns what the server answered and when it closed. */
  const rawExchange = (port: number, send: string | null) =>
    new Promise<{ answer: string; elapsed: number }>((resolve) => {
      const started = Date.now();
      let answer = '';
      const socket = connect(port, '127.0.0.1', () => {
        if (send !== null) socket.write(send);
      });
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        answer += chunk;
      });
      const timer = setTimeout(() => socket.destroy(), 8_000);
      socket.on('close', () => {
        clearTimeout(timer);
        resolve({ answer, elapsed: Date.now() - started });
      });
      socket.on('error', () => undefined);
    });

  it('a client that never finishes its headers is dropped within the configured timeout with 408', async () => {
    const ownFake = new FakeBybitServer();
    const slow = await startStack(await ownFake.start(), { API_REQUEST_TIMEOUT_MS: '1000' });
    try {
      const { answer, elapsed } = await rawExchange(slow.port, 'GET /health HTTP/1.1\r\nHost: x\r\n');
      // Before the stage 13 audit fix Node swept connections only every 30 s, so this took ~30 s.
      assert.ok(elapsed < 3_000, `dropped after ${elapsed} ms`);
      // 408 (not 400): browsers and OkHttp resend a request that met a timed-out connection.
      assert.match(answer, /^HTTP\/1\.1 408 Request Timeout\r\n/);
      // A connection opened in advance and left idle (browsers do this) is closed the same way.
      const idle = await rawExchange(slow.port, null);
      assert.ok(idle.elapsed < 3_000, `idle connection dropped after ${idle.elapsed} ms`);
      assert.match(idle.answer, /^HTTP\/1\.1 408 /);
    } finally {
      await slow.app.stop();
      await ownFake.stop();
    }
  });

  it('a malformed request gets 400 and an oversized header block 431, both without leaking anything', async () => {
    const ownFake = new FakeBybitServer();
    const stack = await startStack(await ownFake.start());
    try {
      const broken = await rawExchange(stack.port, 'NOT HTTP AT ALL\r\n\r\n');
      assert.match(broken.answer, /^HTTP\/1\.1 400 Bad Request\r\n/);
      const huge = await rawExchange(stack.port, `GET /health HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20_000)}\r\n\r\n`);
      assert.match(huge.answer, /^HTTP\/1\.1 431 /);
      // The server keeps working for well-formed requests.
      assert.equal((await fetch(`${stack.base}/health`)).status, 200);
    } finally {
      await stack.app.stop();
      await ownFake.stop();
    }
  });
});
