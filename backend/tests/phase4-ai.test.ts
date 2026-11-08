/**
 * Phase 4, M5: rating AI answers (👍/👎). MOCKED provider (tests/mock-ai-server.ts): proves the
 * server logic — ownership, validation, storage, monitoring — not a real model.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, json, jsonPost, register, startStack } from './e2e-support.ts';
import { MockAiServer } from './mock-ai-server.ts';

const OPS = 'ops-token-for-tests-only-0123456789abcdef';
let bybit: FakeBybitServer;
let mock: MockAiServer;
let stack: Stack;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 200 });
  mock = new MockAiServer();
  stack = await startStack(await bybit.start(), { AI_PROVIDER: 'anthropic', AI_API_KEY: 'mock-key-for-the-local-test-server-only-0001', AI_MODEL: 'claude-haiku-5-5', AI_BASE_URL: await mock.start(), OPS_TOKEN: OPS, AI_MAX_RETRIES: '0' });
});

after(async () => {
  await stack.app.stop();
  await mock.stop();
  await bybit.stop();
});

async function exchange(user: TestUser, text = 'Что такое спред?') {
  const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, user.auth));
  const id = conv.body.data.conversation.id as string;
  const res = await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text }, user.auth));
  assert.equal(res.status, 201);
  return { conversationId: id, question: res.body.data.userMessage.id as string, answer: res.body.data.reply.id as string, source: res.body.data.reply.source as string };
}

const rate = (user: TestUser, id: string, rating: string) => http(stack, `/v1/ai/messages/${id}/feedback`, jsonPost({ rating }, user.auth));

describe('Phase 4: feedback on AI answers', () => {
  it('the owner rates an answer, changes and clears it; the rating comes back with the dialog', async () => {
    const user = await register(stack);
    const ex = await exchange(user);
    const up = await rate(user, ex.answer, 'up');
    assert.equal(up.status, 200);
    assert.deepEqual(up.body.data, { messageId: ex.answer, feedback: 'up' });
    let detail = await http(stack, `/v1/ai/conversations/${ex.conversationId}`, { headers: user.auth });
    const reply = detail.body.data.conversation.messages.find((m: { id: string }) => m.id === ex.answer);
    assert.equal(reply.feedback, 'up');
    assert.equal(detail.body.data.conversation.messages.find((m: { id: string }) => m.id === ex.question).feedback, null);

    assert.equal((await rate(user, ex.answer, 'down')).body.data.feedback, 'down');
    assert.equal((await rate(user, ex.answer, 'none')).body.data.feedback, null);
    detail = await http(stack, `/v1/ai/conversations/${ex.conversationId}`, { headers: user.auth });
    assert.equal(detail.body.data.conversation.messages.find((m: { id: string }) => m.id === ex.answer).feedback, null);
  });

  it('only AI answers of one\'s own dialogs; invalid input is refused', async () => {
    const a = await register(stack);
    const b = await register(stack);
    const ex = await exchange(a);
    assert.equal((await rate(b, ex.answer, 'down')).status, 404, 'someone else\'s answer');
    assert.equal((await rate(a, ex.question, 'up')).status, 400, 'a question is not an answer');
    assert.equal((await rate(a, 'aim_does-not-exist', 'up')).status, 404);
    assert.equal((await rate(a, '../etc', 'up')).status, 404);
    assert.equal((await rate(a, ex.answer, 'love')).status, 400);
    assert.equal((await http(stack, `/v1/ai/messages/${ex.answer}/feedback`, jsonPost({ rating: 'up', extra: 1 }, a.auth))).status, 400);
    assert.equal((await http(stack, `/v1/ai/messages/${ex.answer}/feedback`, jsonPost({ rating: 'up' }))).status, 401);
  });

  it('the operator sees ratings split by AI answers and help-center answers; deleted dialogs take their ratings along', async () => {
    const user = await register(stack);
    const ops = { authorization: `Bearer ${OPS}` };
    const before = (await http(stack, '/v1/ops/ai', { headers: ops })).body.data.feedback.last24h;
    const good = await exchange(user, 'Вопрос один');
    mock.queue({ status: 500 });
    const bad = await exchange(user, 'Вопрос два');
    assert.equal(bad.source, 'fallback');
    await rate(user, good.answer, 'up');
    await rate(user, bad.answer, 'down');
    const after1 = (await http(stack, '/v1/ops/ai', { headers: ops })).body.data.feedback.last24h;
    assert.equal(after1.up - before.up, 1);
    assert.equal(after1.aiUp - before.aiUp, 1);
    assert.equal(after1.fallbackDown - before.fallbackDown, 1);
    assert.equal((await http(stack, `/v1/ai/conversations/${good.conversationId}`, json('DELETE', {}, user.auth))).status, 200);
    const after2 = (await http(stack, '/v1/ops/ai', { headers: ops })).body.data.feedback.last24h;
    assert.equal(after2.up, before.up, 'deleted with the dialog');
  });
});
