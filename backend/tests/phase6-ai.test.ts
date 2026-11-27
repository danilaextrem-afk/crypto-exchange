/**
 * Phase 6 AI additions, checked on what the server actually sends to the provider (local mock of an
 * OpenAI-compatible API — not a model; the live suites in tests-live/ check real answers):
 *  - RU/EN switch: the chosen reply language reaches the system prompt; bad values are refused;
 *  - market context: the assistant gets current VeltriX quotes AND 24h statistics with their age;
 *    the support product does not get account or market data;
 *  - provider unavailable / key rejected: the user gets help-center articles, never a fake answer.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { MockAiServer } from './mock-ai-server.ts';

let bybit: FakeBybitServer;
let mock: MockAiServer;
let stack: Stack;
let user: TestUser;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 50 });
  mock = new MockAiServer();
  const feed = await bybit.start();
  stack = await startStack(feed, {
    AI_PROVIDER: 'openai_compatible',
    AI_API_KEY: 'mock-key-for-the-local-test-server-only-0002',
    AI_MODEL: 'free-model',
    AI_BASE_URL: `${await mock.start()}/v1`,
    AI_MAX_RETRIES: '0',
    AI_USER_REQUESTS_PER_MIN: '60',
    BYBIT_REST_URL: bybit.restUrl,
    MARKET_DATA_MODE: 'simulated',
  });
  await waitLive(stack);
  user = await register(stack);
});

after(async () => {
  await stack.app.stop();
  await mock.stop();
  await bybit.stop();
});

async function ask(product: 'assistant' | 'support', text: string, extra: Record<string, unknown> = {}) {
  const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product }, user.auth));
  return http(stack, `/v1/ai/conversations/${conv.body.data.conversation.id}/messages`, jsonPost({ text, ...extra }, user.auth));
}
const lastSystem = (): string => {
  const body = (mock.requests.at(-1)?.body ?? {}) as { messages?: Array<{ role: string; content: string }> };
  return body.messages?.find((m) => m.role === 'system')?.content ?? '';
};

describe('Phase 6: AI language switch', () => {
  it('en / ru reach the system prompt; auto adds nothing; other values are refused', async () => {
    assert.equal((await ask('assistant', 'What is a spread?', { language: 'en' })).status, 201);
    assert.match(lastSystem(), /answer ONLY in English/);
    assert.equal((await ask('support', 'Как войти?', { language: 'ru' })).status, 201);
    assert.match(lastSystem(), /отвечай только по-русски/);
    assert.equal((await ask('assistant', 'Что такое спред?')).status, 201);
    assert.doesNotMatch(lastSystem(), /answer ONLY in English|отвечай только по-русски/);
    const bad = await ask('assistant', 'x', { language: 'de' });
    assert.equal(bad.status, 400);
  });
});

describe('Phase 6: market context for the assistant', () => {
  it('current VeltriX quotes and 24h statistics with their age; support gets neither', async () => {
    assert.equal((await ask('assistant', 'Как дела у BTC за сутки?')).status, 201);
    const system = lastSystem();
    assert.match(system, /Котировка VeltriX BTCUSDT \(Bybit \+ спред VeltriX; LIVE\): покупка 60060\.51, продажа 59940/);
    assert.match(system, /Статистика 24 ч BTCUSDT \(Bybit, без спреда; LIVE, получено \d+ с назад\): последняя цена 60000, изменение 1\.61%, максимум 61260, минимум 58740/);
    assert.equal((await ask('support', 'Как работает график?')).status, 201);
    assert.doesNotMatch(lastSystem(), /Котировка VeltriX|Демо-счёт:/, 'support does not receive account or market data');
    assert.match(lastSystem(), /Свечной график, стакан и лента сделок/, 'support gets the new help article');
  });
});

describe('Phase 6: provider unavailable', () => {
  for (const [label, step, reason] of [
    ['a rejected key (401)', { status: 401 }, 'auth'],
    ['a retired service answering 200 "OK" in plain text (what GitHub Models does since 2026-07-30)', { body: 'OK', headers: { 'content-type': 'text/plain' } }, 'invalid'],
    ['a provider outage (503)', { status: 503 }, 'unavailable'],
  ] as const) {
    it(`${label}: help-center articles marked as such, never an invented answer`, async () => {
      mock.queue(step);
      const r = await ask('support', 'Не могу войти в аккаунт, что делать?');
      assert.equal(r.status, 201);
      assert.notEqual(r.body.data.fallbackReason, null, `${reason}: must fall back`);
      assert.notEqual(r.body.data.reply.source, 'ai');
      assert.ok(r.body.data.reply.articles.length > 0, 'help articles are offered');
    });
  }
});

describe('Phase 7: answer polish on the real model (Groq gpt-oss)', () => {
  it('a garbled brand name is restored; other words starting with "Vel" are left alone', async () => {
    const { fixBrand } = await import('../src/ai/guard.ts');
    assert.equal(fixBrand('A limit order in VelveltiX and VelveliX, also Veltrix.'), 'A limit order in VeltriX and VeltriX, also VeltriX.');
    assert.equal(fixBrand('Velux, velvet, Velocity, Vela'), 'Velux, velvet, Velocity, Vela');
  });

  it('the instructions list the real app sections and forbid inventing others (no news section)', async () => {
    const { ASSISTANT_SYSTEM_PROMPT, SUPPORT_SYSTEM_PROMPT } = await import('../src/ai/prompts.ts');
    for (const prompt of [ASSISTANT_SYSTEM_PROMPT, SUPPORT_SYSTEM_PROMPT]) {
      assert.match(prompt, /Разделы приложения и сайта: Главная, Рынок \(с рыночной аналитикой[^)]*\), Торговля \(.*стоп-маркет.*OCO\), Портфель \(с аналитикой результатов\), Журнал сделок/);
      assert.match(prompt, /новостей, депозитов, выводов/);
    }
  });
});
