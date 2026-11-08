/**
 * Phase 3 AI scenarios with a MOCKED provider (tests/mock-ai-server.ts — scripted answers, not a
 * model): long dialogs and the history window, the daily limit, parallel load and the concurrency
 * cap measured at the provider side. The same scenarios against a real model are in
 * tests-live/ai-live.test.ts.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack } from './e2e-support.ts';
import { MockAiServer } from './mock-ai-server.ts';

const MOCK_KEY = 'mock-key-for-the-local-test-server-only-0001';
let bybit: FakeBybitServer;
let feedUrl: string;
const cleanup: Array<() => Promise<void>> = [];

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
  feedUrl = await bybit.start();
});

after(async () => {
  for (const stop of cleanup) await stop();
  await bybit.stop();
});

async function aiStack(env: Record<string, string> = {}): Promise<{ stack: Stack; mock: MockAiServer }> {
  const mock = new MockAiServer();
  const url = await mock.start();
  const stack = await startStack(feedUrl, { AI_PROVIDER: 'anthropic', AI_API_KEY: MOCK_KEY, AI_MODEL: 'claude-haiku-5-5', AI_BASE_URL: url, ...env });
  cleanup.push(async () => {
    await stack.app.stop();
    await mock.stop();
  });
  return { stack, mock };
}

async function dialog(stack: Stack, user: TestUser): Promise<string> {
  const res = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, user.auth));
  return res.body.data.conversation.id as string;
}

describe('AI scenarios with a MOCKED provider (Phase 3)', () => {
  it('long dialog: 30 exchanges are kept, only the last AI_HISTORY_MESSAGES go to the provider, in order', async () => {
    const { stack, mock } = await aiStack({ AI_HISTORY_MESSAGES: '6', AI_USER_REQUESTS_PER_MIN: '600', AI_USER_DAILY_REQUESTS: '1000', AI_USER_DAILY_TOKENS: '10000000' });
    const user = await register(stack);
    const id = await dialog(stack, user);
    for (let i = 1; i <= 30; i += 1) {
      mock.queue({ text: `Ответ ${i}` });
      const res = await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text: `Вопрос ${i}` }, user.auth));
      assert.equal(res.status, 201);
    }
    assert.equal(mock.requests.length, 30, `provider calls: ${mock.requests.length}`);
    const last = mock.requests.at(-1)?.body as { messages: Array<{ role: string; content: string }> };
    assert.equal(last.messages.length, 7, '6 history messages + the new question');
    assert.deepEqual(last.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    assert.equal(last.messages[0]?.content, 'Вопрос 27');
    assert.equal(last.messages.at(-1)?.content, 'Вопрос 30');
    const stored = await http(stack, `/v1/ai/conversations/${id}`, { headers: user.auth });
    assert.equal(stored.body.data.conversation.messages.length, 60);
  });

  it('daily limit: the request after the limit is refused before the provider and says when it resets', async () => {
    const { stack, mock } = await aiStack({ AI_USER_DAILY_REQUESTS: '2' });
    const user = await register(stack);
    const id = await dialog(stack, user);
    for (const text of ['Первый', 'Второй']) assert.equal((await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text }, user.auth))).status, 201);
    const third = await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text: 'Третий' }, user.auth));
    assert.equal(third.status, 429);
    assert.equal(third.body.error.details.limit, 'USER_DAILY');
    assert.ok(Number(third.headers.get('retry-after')) > 0);
    assert.equal(mock.requests.length, 2);
    const other = await register(stack);
    const otherId = await dialog(stack, other);
    assert.equal((await http(stack, `/v1/ai/conversations/${otherId}/messages`, jsonPost({ text: 'Мой вопрос' }, other.auth))).status, 201, 'limits are per user');
  });

  it('parallel load: 12 users at once never exceed AI_MAX_CONCURRENT at the provider; the rest get a clear 429', async () => {
    const { stack, mock } = await aiStack({ AI_MAX_CONCURRENT: '3' });
    let active = 0;
    let peak = 0;
    const original = mock.defaultText;
    // Measure concurrency where it matters: requests that are open at the provider at the same time.
    const users = await Promise.all(Array.from({ length: 12 }, () => register(stack)));
    const ids = await Promise.all(users.map((u) => dialog(stack, u)));
    for (let i = 0; i < 12; i += 1) mock.queue({ text: original, delayMs: 150 });
    const server = (mock as unknown as { server: import('node:http').Server }).server;
    server.on('request', (_req, res) => {
      active += 1;
      peak = Math.max(peak, active);
      res.on('close', () => {
        active -= 1;
      });
    });
    const results = await Promise.all(users.map((u, i) => http(stack, `/v1/ai/conversations/${ids[i]}/messages`, jsonPost({ text: `Параллельно ${i}` }, u.auth))));
    const ok = results.filter((r) => r.status === 201).length;
    const busy = results.filter((r) => r.status === 429 && r.body.error.details.limit === 'SERVER_BUSY').length;
    assert.ok(peak <= 3, `peak concurrency at the provider: ${peak}`);
    assert.equal(ok + busy, 12, 'every request either answered or refused with SERVER_BUSY');
    assert.ok(ok >= 3);
  });
});
