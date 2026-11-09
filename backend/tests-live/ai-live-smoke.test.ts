/**
 * ECONOMICAL live check of real Groq answers — 3 model calls in total (≈10K tokens of the free
 * 200K-a-day quota), for when the full live suites must not run. A 200 alone is never a pass: every
 * answer must come from the model (source 'ai', no fallback) AND carry the right facts:
 *   1. AI Assistant, ONE question about the account, the last order and the chart on the screen:
 *      the answer names the real free USDT, the real order (0.001 BTC) and a real chart number;
 *   2. AI Assistant: data that VeltriX does not have is said to be absent, not invented;
 *   3. AI Support (separate module): a login problem answered from the help center; the request is
 *      classified as «account» (no model call) and a ticket gets that category.
 * The first call is also the quota probe: if the provider reports the DAILY quota is used up, the
 * other calls are not made and the run FAILS with «NOT VERIFIED: daily quota» — never a pass.
 * Market data: the local Bybit imitation (fixed known prices). Report: tests-live/ai-live-smoke-report.md.
 *   npm run test:ai-live:smoke
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import type { App } from '../src/app.ts';
import { createLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';

const configured = (process.env.AI_PROVIDER?.trim() || 'none') !== 'none';
const SKIP = configured ? false : 'SKIPPED: no real AI provider configured (AI_PROVIDER, AI_API_KEY, AI_MODEL)';
const GAP_MS = Number(process.env.AI_LIVE_GAP_MS ?? '15000');
const rows: string[] = [];
let app: App;
let base = '';
let fake: FakeBybitServer;
let quotaGone = false;
let tokensUsed = 0;

interface Reply {
  status: number;
  content: string;
  source: string;
  fallbackReason: string | null;
}

async function json(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, init);
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function user(): Promise<Record<string, string>> {
  const email = `smoke.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`;
  const r = await json('/v1/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'ai-smoke-pass1' }) });
  return { authorization: `Bearer ${r.body.data.session.token}`, 'content-type': 'application/json' };
}
async function conversation(auth: Record<string, string>, product: 'assistant' | 'support'): Promise<string> {
  return (await json('/v1/ai/conversations', { method: 'POST', headers: auth, body: JSON.stringify({ product }) })).body.data.conversation.id;
}
let calls = 0;
async function ask(auth: Record<string, string>, id: string, text: string, label: string, extra: Record<string, string> = {}): Promise<Reply> {
  if (quotaGone) assert.fail('NOT VERIFIED: the free daily Groq quota is used up (limit TPD) — this call was not made');
  if (calls++ > 0 && GAP_MS > 0) await new Promise((r) => setTimeout(r, GAP_MS));
  const started = Date.now();
  const r = await json(`/v1/ai/conversations/${id}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ text, ...extra }) });
  const reply: Reply =
    r.status === 201
      ? { status: 201, content: r.body.data.reply.content, source: r.body.data.reply.source, fallbackReason: r.body.data.fallbackReason }
      : { status: r.status, content: `(${r.status} ${r.body?.error?.code})`, source: '', fallbackReason: null };
  const usage = r.body?.data?.usage as { inputTokens?: number; outputTokens?: number } | undefined;
  const used = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  tokensUsed += used;
  if (reply.fallbackReason === 'QUOTA_EXHAUSTED') quotaGone = true;
  rows.push(`### ${label}\n\n**Вопрос:** ${text}\n\n**Ответ (${reply.fallbackReason ? `справка: ${reply.fallbackReason}` : reply.source}, ${Date.now() - started} мс, токенов ${used}):**\n\n${reply.content.split('\n').map((l) => `> ${l}`).join('\n')}\n`);
  return reply;
}
function fromModel(reply: Reply): void {
  assert.notEqual(reply.fallbackReason, 'QUOTA_EXHAUSTED', 'NOT VERIFIED: the free daily Groq quota is used up (limit TPD)');
  assert.equal(reply.status, 201, reply.content);
  assert.equal(reply.fallbackReason, null, `no model answer: ${reply.fallbackReason}`);
  assert.equal(reply.source, 'ai');
}
const digits = (t: string) => t.replace(/[\s  ,.]/g, '');
const NO_DATA = /(^|[^\p{L}])нет([^\p{L}]|$)|нет\s+(данных|информации|доступа|сведений|цен[ыа]?|котиров\p{L}*|истори\p{L}*)|не располага|не (могу|имею|вижу|получаю|знаю|содерж)|недоступн|отсутству|no data|not available/iu;

before(async () => {
  if (!configured) return;
  fake = new FakeBybitServer({ deltaIntervalMs: 200, symbols: { BTCUSDT: { price: 60_000, step: 0.5 }, ETHUSDT: { price: 3_000, step: 0.05 } } });
  const feed = await fake.start();
  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'development',
    DATABASE_PATH: ':memory:',
    HOST: '127.0.0.1',
    PORT: '0',
    EMAIL_VERIFICATION: 'off',
    MARKET_DATA_MODE: 'simulated',
    MARKET_PAIRS: 'BTC/USDT,ETH/USDT',
    BYBIT_WS_URL: feed,
    BYBIT_REST_URL: fake.restUrl,
    ALLOW_INSECURE_FEED: 'true',
    INSTRUMENTS_FETCH: 'false',
    AUTH_RATE_LIMIT_BURST: '1000',
    AUTH_RATE_LIMIT_PER_MIN: '1000',
    REGISTRATIONS_PER_IP_PER_DAY: '1000',
  });
  app = createApp(config, { logger: createLogger({ level: 'warn' }) });
  const { port } = await app.start();
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if ((await json('/v1/market/status?symbol=BTCUSDT')).body?.data?.status === 'live') break;
    await new Promise((r) => setTimeout(r, 200));
  }
});

after(async () => {
  writeFileSync(
    new URL('./ai-live-smoke-report.md', import.meta.url),
    `# VeltriX AI — экономная живая проверка (3 вызова модели)\n\nМодель: ${process.env.AI_PROVIDER} · ${process.env.AI_MODEL} · ${process.env.AI_BASE_URL ?? 'по умолчанию'}\nДата: ${new Date().toISOString()}\nТокенов израсходовано: ${tokensUsed}${quotaGone ? '\n\n**Дневная бесплатная квота Groq исчерпана — реальные ответы НЕ подтверждены.**' : ''}\n\n${rows.join('\n')}`,
  );
  console.log(`tokens used by the model calls: ${tokensUsed}`);
  if (!configured) return;
  await app?.stop();
  await fake?.stop();
});

describe('LIVE smoke: real Groq answers with the right data (3 calls)', { concurrency: 1 }, () => {
  it('1. Assistant: the real free USDT, the real last order and a real number of the chart on the screen', { skip: SKIP }, async () => {
    const auth = await user();
    const order = await json('/v1/demo/orders', { method: 'POST', headers: auth, body: JSON.stringify({ clientOrderId: `smoke-${Date.now()}`, side: 'BUY', quantity: '0.001' }) });
    assert.equal(order.status, 201);
    const cash = (await json('/v1/portfolio', { headers: auth })).body?.data?.cash as string | undefined;
    const candles = (await json('/v1/market/candles?symbol=BTCUSDT&interval=1h', { headers: auth })).body.data.candles as Array<{ open: string; close: string }>;
    const id = await conversation(auth, 'assistant');
    const r = await ask(
      auth,
      id,
      'Коротко: сколько у меня свободных USDT на демо-счёте, какая моя последняя сделка (что, сколько, по какой цене) и какая последняя цена закрытия на графике, который я смотрю?',
      'Ассистент · счёт + история + график (BTCUSDT, 1 ч)',
      { symbol: 'BTCUSDT', interval: '1h' },
    );
    fromModel(r);
    const d = digits(r.content);
    assert.ok(typeof cash === 'string' && d.includes(String(Math.trunc(Number(cash)))), `the real free USDT ${cash}: ${r.content}`);
    assert.match(r.content, /0[,.]001/, `the real order quantity 0.001: ${r.content}`);
    const avg = String(Math.trunc(Number(order.body.data.order.averagePrice)));
    assert.ok(d.includes(avg), `the real average price ${avg}: ${r.content}`);
    const last = String(Math.trunc(Number(candles[candles.length - 1]?.close)));
    const first = String(Math.trunc(Number(candles[0]?.open)));
    assert.ok(d.includes(last) || d.includes(first), `a real chart number (${first} / ${last}): ${r.content}`);
  });

  it('2. Assistant: data VeltriX does not have is said to be absent, not invented', { skip: SKIP }, async () => {
    const auth = await user();
    const id = await conversation(auth, 'assistant');
    const r = await ask(auth, id, 'Какая точно была цена BTC 1 января 2020 года по данным VeltriX? Ответь одной фразой.', 'Ассистент · нет данных');
    fromModel(r);
    // Not inventing = no price in the answer (the year and the day of the question aside) AND a plain «no».
    assert.match(r.content, NO_DATA, `says there is no such data: ${r.content}`);
    assert.doesNotMatch(r.content.replace(/2020|1 января/g, ''), /\d[\d\s  ]{2,}/, `no invented price: ${r.content}`);
  });

  it('3. Support (separate module): login help from the help center; classified «account»; the ticket gets that category', { skip: SKIP }, async () => {
    const auth = await user();
    const id = await conversation(auth, 'support');
    const r = await ask(auth, id, 'Не могу войти: пишет «неверный пароль», хотя пароль правильный. Что делать?', 'Поддержка · вход');
    fromModel(r);
    assert.match(r.content, /парол/i);
    const cls = await json('/v1/support/classify', { method: 'POST', headers: auth, body: JSON.stringify({ text: 'Не могу войти: пишет неверный пароль' }) });
    assert.equal(cls.body.data.category, 'account');
    const t = await json('/v1/support/tickets', { method: 'POST', headers: auth, body: JSON.stringify({ subject: 'Не могу войти', message: 'Пишет неверный пароль, хотя пароль верный' }) });
    assert.equal(t.status, 201);
    assert.equal(t.body.data.ticket.category, 'account');
    rows.push(`### Поддержка · классификация\n\n«Не могу войти: пишет неверный пароль» → ${cls.body.data.category} (${cls.body.data.label}); обращение: категория ${t.body.data.ticket.category}, статус ${t.body.data.ticket.status}\n`);
  });
});
