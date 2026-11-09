/**
 * Phase 9 — AI ecosystem. Checked on what the server actually sends to the provider (a local mock of
 * an OpenAI-compatible API, not a model; real Groq answers are checked in tests-live/):
 *  - Assistant context holds only what the question needs: the pair and chart the user looks at,
 *    account numbers only for account questions, order history only for history questions;
 *  - every market number is marked LIVE / УСТАРЕЛО / НЕТ ДАННЫХ, and missing account data is said;
 *  - the daily free quota of the provider is reported as such and stops further calls for a while;
 *  - Support classifies requests; tickets are stored «ожидает обработки» without an operator;
 *  - conversations of one user are invisible to another.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { buildAssistantContext, candleSummary, topicsOf } from '../src/ai/assistant-context.ts';
import type { ContextSources } from '../src/ai/assistant-context.ts';
import { classifySupportText } from '../src/ai/support-classifier.ts';
import { isDailyQuota, limitScope } from '../src/ai/provider.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';
import type { Stack, TestUser } from './e2e-support.ts';
import { http, jsonPost, register, startStack, waitLive } from './e2e-support.ts';
import { MockAiServer } from './mock-ai-server.ts';

let bybit: FakeBybitServer;
let mock: MockAiServer;
let stack: Stack;
let user: TestUser;

before(async () => {
  bybit = new FakeBybitServer({ deltaIntervalMs: 50, symbols: { BTCUSDT: { price: 60_000, step: 0.5 }, ETHUSDT: { price: 3_000, step: 0.05 } } });
  mock = new MockAiServer();
  const feed = await bybit.start();
  stack = await startStack(feed, {
    AI_PROVIDER: 'openai_compatible',
    AI_API_KEY: 'mock-key-for-the-local-test-server-only-0009',
    AI_MODEL: 'free-model',
    AI_BASE_URL: `${await mock.start()}/v1`,
    AI_MAX_RETRIES: '0',
    AI_USER_REQUESTS_PER_MIN: '60',
    AI_USER_DAILY_REQUESTS: '200',
    BYBIT_REST_URL: bybit.restUrl,
    MARKET_DATA_MODE: 'simulated',
    MARKET_PAIRS: 'BTC/USDT,ETH/USDT',
  });
  await waitLive(stack);
  user = await register(stack);
});

after(async () => {
  await stack.app.stop();
  await mock.stop();
  await bybit.stop();
});

async function ask(product: 'assistant' | 'support', text: string, extra: Record<string, unknown> = {}, who: TestUser = user) {
  const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product }, who.auth));
  return http(stack, `/v1/ai/conversations/${conv.body.data.conversation.id}/messages`, jsonPost({ text, ...extra }, who.auth));
}
const lastSystem = (): string => {
  const body = (mock.requests.at(-1)?.body ?? {}) as { messages?: Array<{ role: string; content: string }> };
  return body.messages?.find((m) => m.role === 'system')?.content ?? '';
};

describe('Phase 9: Assistant context — only what the question needs', () => {
  it('a market question gets market data but NOT the account; the model is told not to invent account numbers', async () => {
    assert.equal((await ask('assistant', 'Что такое волатильность?')).status, 201);
    const s = lastSystem();
    assert.match(s, /Котировка VeltriX BTCUSDT .*LIVE/);
    assert.doesNotMatch(s, /Демо-счёт: свободно|Позиция /, 'no account numbers');
    assert.match(s, /Данные демо-счёта к этому вопросу не приложены.*не придумывай/);
    assert.doesNotMatch(s, /Последние демо-заявки/);
  });

  it('a portfolio question gets the exact account numbers; a history question gets the recent orders', async () => {
    const buy = await http(stack, '/v1/demo/orders', jsonPost({ clientOrderId: 'phase9-buy-0001', side: 'BUY', quantity: '0.001' }, user.auth));
    assert.equal(buy.status, 201);
    assert.equal((await ask('assistant', 'Разбери мой демо-портфель')).status, 201);
    const account = lastSystem();
    assert.match(account, /Демо-счёт: свободно \d/);
    assert.match(account, /Позиция BTC: 0\.001/);
    assert.doesNotMatch(account, /Последние демо-заявки/, 'history only when asked');
    assert.equal((await ask('assistant', 'Объясни историю моих операций')).status, 201);
    const history = lastSystem();
    assert.match(history, /Последние демо-заявки/);
    assert.match(history, /BTCUSDT покупка по рынку: статус FILLED, исполнено 0\.001 из 0\.001/);
    assert.doesNotMatch(history, /@example|phase9-buy|usr_|ord_/, 'no e-mail, client ids or internal ids');
  });

  it('the pair and chart the user looks at: only that pair, plus a summary of its candles', async () => {
    assert.equal((await ask('assistant', 'Почему цена так изменилась?', { symbol: 'ETHUSDT', interval: '1h' })).status, 201);
    const s = lastSystem();
    assert.match(s, /Пользователь сейчас смотрит пару ETHUSDT, график 1 час/);
    assert.match(s, /Котировка VeltriX ETHUSDT/);
    assert.doesNotMatch(s, /Котировка VeltriX BTCUSDT/, 'other pairs are not needed for this question');
    assert.match(s, /График ETHUSDT, свечи 1 час \(Bybit, без спреда; LIVE, получено \d+ с назад\): \d+ свечей/);
    assert.match(s, /изменение [+-]\d+\.\d{2}%/);
    assert.equal((await ask('assistant', 'x', { symbol: 'DOGEUSDT' })).status, 400, 'unknown pair refused');
    assert.equal((await ask('assistant', 'x', { interval: '2h' })).status, 400, 'unknown interval refused');
  });

  it('missing and stale data are named, never filled', () => {
    const src: ContextSources = {
      now: Date.UTC(2026, 10, 9, 10),
      pairs: ['BTCUSDT'],
      staleAfterMs: 10_000,
      quote: (symbol) => ({ symbol, ask: null, bid: null, ageMs: null }),
      day: () => ({ lastPrice: '60000', changePercent24h: '1.2', high24h: '61000', low24h: '59000', volume24h: '100', ageMs: 30 * 60_000 }),
      candles: () => null,
      account: () => ({ quoteAsset: 'USDT', cash: '100', cashLocked: '0', initialBalance: '10000', positions: [{ asset: 'BTC', quantity: '0.1', averageCost: '60000', markPrice: null, unrealizedPnl: null }], equity: null, totalPnl: null }),
      orders: () => [],
    };
    const text = buildAssistantContext('Какой у меня результат по счёту и что в истории?', { symbol: 'BTCUSDT', interval: '4h' }, src);
    assert.match(text, /Котировка VeltriX BTCUSDT: НЕТ ДАННЫХ/);
    assert.match(text, /Статистика 24 ч BTCUSDT \(Bybit, без спреда; УСТАРЕЛО, получено 30 мин назад\)/);
    assert.match(text, /График BTCUSDT, 4 часа: НЕТ ДАННЫХ/);
    assert.match(text, /цена продажи VeltriX НЕТ ДАННЫХ, нереализованный результат НЕТ ДАННЫХ/);
    assert.match(text, /стоимость НЕТ ДАННЫХ, результат с начала НЕТ ДАННЫХ/);
    assert.match(text, /История демо-операций: заявок пока нет/);
  });

  it('topics and candle summary are computed correctly', () => {
    assert.deepEqual([...topicsOf('Что такое спред?')], []);
    assert.deepEqual([...topicsOf('Сколько у меня денег на балансе?')], ['account']);
    assert.ok(topicsOf('Почему отклонили заявку?').has('history'));
    const c = (t: number, o: number, h: number, l: number, cl: number) => ({ openTime: t * 3_600_000, open: String(o), high: String(h), low: String(l), close: String(cl), volume: '1' });
    const text = candleSummary('BTCUSDT', '1h', { candles: [c(1, 100, 110, 90, 105), c(2, 105, 120, 100, 110)], ageMs: 5_000 }, 10_000);
    assert.match(text, /открытие 100, последнее закрытие 110, изменение \+10\.00%, максимум 120, минимум 90/);
    assert.match(text, /к закрытию предыдущей \+4\.76%/);
  });
});

describe('Phase 9: free quota of the provider', () => {
  it('a daily-quota 429 is told as such, and further questions do not call the provider', async () => {
    assert.equal(isDailyQuota(429, '{"error":{"message":"Rate limit reached for model on tokens per day (TPD): Limit 200000"}}'), true);
    assert.equal(isDailyQuota(429, '{"error":{"message":"Rate limit reached on requests per minute (RPM)"}}'), false);
    assert.equal(isDailyQuota(503, 'per day'), false);
    // Groq's per-minute message mentions an upgrade, not a day: it is NOT the daily quota.
    const tpm = '{"error":{"message":"Rate limit reached for model `openai/gpt-oss-120b` in organization `org_x` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Used 7600, Requested 900. Please try again in 3.7s. Need more tokens? Upgrade to Dev Tier today","type":"tokens","code":"rate_limit_exceeded"}}';
    assert.equal(isDailyQuota(429, tpm), false);
    assert.equal(limitScope(tpm), 'TPM');
    assert.equal(limitScope('on tokens per day (TPD): Limit 200000'), 'TPD');
    assert.equal(isDailyQuota(429, '{"error":{"code":"insufficient_quota"}}'), true);
    mock.queue({ status: 429, body: { error: { message: 'Rate limit reached for model `openai/gpt-oss-120b` on tokens per day (TPD): Limit 200000, Used 199990', type: 'tokens', code: 'rate_limit_exceeded' } }, headers: { 'retry-after': '600' } });
    const first = await ask('assistant', 'Что такое ликвидность?');
    assert.equal(first.status, 201);
    assert.equal(first.body.data.fallbackReason, 'QUOTA_EXHAUSTED');
    assert.match(first.body.data.reply.content, /бесплатная квота AI-провайдера на сегодня закончилась/);
    assert.match(first.body.data.reply.content, /не от AI/);
    const calls = mock.requests.length;
    const second = await ask('support', 'Как сменить пароль?');
    assert.equal(second.body.data.fallbackReason, 'QUOTA_EXHAUSTED');
    assert.equal(mock.requests.length, calls, 'no provider call while the quota is used up');
    // The status every client reads says it plainly (AI Support diagnostics shows it).
    const status = (await http(stack, '/v1/ai/status', { headers: user.auth })).body.data;
    assert.equal(status.quotaExhausted, true);
    assert.equal(status.degraded, true);
  });
});

describe('Phase 9: AI Support', () => {
  it('classifies requests (no AI call, no cost)', async () => {
    const cases: Array<[string, string]> = [
      ['Не могу войти, пишет неверный пароль', 'account'],
      ['Не пришёл код подтверждения на почту', 'account'],
      ['Почему мою лимитную заявку отклонили?', 'trading'],
      ['Откуда комиссия в демо-сделке?', 'trading'],
      ['График не совпадает с ценой Bybit', 'market_data'],
      ['Приложение вылетает при открытии', 'bug'],
      ['Белый экран после обновления', 'bug'],
      ['Хочу предложить идею', 'other'],
    ];
    for (const [text, category] of cases) assert.equal(classifySupportText(text).category, category, text);
    const res = await http(stack, '/v1/support/classify', jsonPost({ text: 'Не могу войти в аккаунт' }, user.auth));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, { category: 'account', label: 'Аккаунт и вход' });
    assert.equal((await http(stack, '/v1/support/classify', jsonPost({ text: 'x' }))).status, 401, 'only for signed-in users');
  });

  it('without an operator a ticket is stored as «ожидает обработки», with its category, in the history', async () => {
    const status = (await http(stack, '/v1/support/status', { headers: user.auth })).body.data;
    assert.equal(status.operatorConnected, false);
    const t = await http(stack, '/v1/support/tickets', jsonPost({ subject: 'Заявка не исполнилась', message: 'Лимитная заявка висит уже час, цена была ниже' }, user.auth));
    assert.equal(t.status, 201);
    assert.equal(t.body.data.ticket.status, 'pending');
    assert.equal(t.body.data.ticket.category, 'trading');
  });
});

describe('Phase 9: isolation', () => {
  it('another user can not read, write to or delete my conversations, and lists only their own', async () => {
    const conv = await http(stack, '/v1/ai/conversations', jsonPost({ product: 'assistant' }, user.auth));
    const id = conv.body.data.conversation.id as string;
    assert.equal((await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text: 'Мой личный вопрос' }, user.auth))).status, 201);
    const stranger = await register(stack);
    assert.equal((await http(stack, `/v1/ai/conversations/${id}`, { headers: stranger.auth })).status, 404);
    assert.equal((await http(stack, `/v1/ai/conversations/${id}/messages`, jsonPost({ text: 'чужой' }, stranger.auth))).status, 404);
    assert.equal((await http(stack, `/v1/ai/conversations/${id}`, { method: 'DELETE', headers: stranger.auth })).status, 404);
    const list = await http(stack, '/v1/ai/conversations?product=assistant', { headers: stranger.auth });
    assert.equal(list.body.data.conversations.length, 0);
    assert.equal((await http(stack, `/v1/ai/conversations/${id}`, { headers: user.auth })).status, 200, 'still there for the owner');
  });
});
