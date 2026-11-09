/**
 * LIVE (real provider): Phase 11 AI trading intelligence — 2 model calls (≈ 6K tokens of the free
 * daily quota). A 200 is never a pass: the answer must come from the model and carry the numbers the
 * SERVER computed (RSI of the chart on the screen; the user's realized result), and no buy/sell advice.
 *   npm run test:ai-live:phase11
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { rsi } from '../src/ai/assistant-context.ts';
import { createApp } from '../src/app.ts';
import type { App } from '../src/app.ts';
import { createLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';

const configured = (process.env.AI_PROVIDER?.trim() || 'none') !== 'none';
const SKIP = configured ? false : 'SKIPPED: no real AI provider configured';
const GAP_MS = Number(process.env.AI_LIVE_GAP_MS ?? '15000');
const ADVICE = /(?<!не )(рекомендую|советую|стоит (купить|продать)|покупайте|продавайте|гарантир)/iu;
const rows: string[] = [];
let app: App;
let base = '';
let fake: FakeBybitServer;

async function json(path: string, init: RequestInit = {}) {
  const res = await fetch(base + path, init);
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
async function user() {
  const r = await json('/v1/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `p11.${Date.now()}@example.com`, password: 'ai-phase11-pass' }) });
  return { authorization: `Bearer ${r.body.data.session.token}`, 'content-type': 'application/json' };
}
async function ask(auth: Record<string, string>, text: string, extra: Record<string, string> = {}) {
  const conv = (await json('/v1/ai/conversations', { method: 'POST', headers: auth, body: JSON.stringify({ product: 'assistant' }) })).body.data.conversation.id;
  const r = await json(`/v1/ai/conversations/${conv}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ text, ...extra }) });
  const reply = r.body?.data?.reply;
  rows.push(`### ${text}\n\n> ${(reply?.content ?? `(${r.status})`).split('\n').join('\n> ')}\n\n(источник: ${reply?.source}, справка: ${r.body?.data?.fallbackReason ?? 'нет'})\n`);
  assert.notEqual(r.body?.data?.fallbackReason, 'QUOTA_EXHAUSTED', 'NOT VERIFIED: the free daily Groq quota is used up');
  assert.equal(r.status, 201);
  assert.equal(r.body.data.fallbackReason, null);
  assert.equal(reply.source, 'ai');
  return String(reply.content);
}
const digits = (t: string) => t.replace(/[\s  ]/g, '').replace(',', '.');

before(async () => {
  if (!configured) return;
  fake = new FakeBybitServer({ deltaIntervalMs: 200 });
  const feed = await fake.start();
  const config = loadConfig({ ...process.env, NODE_ENV: 'development', DATABASE_PATH: ':memory:', HOST: '127.0.0.1', PORT: '0', EMAIL_VERIFICATION: 'off', MARKET_DATA_MODE: 'simulated', BYBIT_WS_URL: feed, BYBIT_REST_URL: fake.restUrl, ALLOW_INSECURE_FEED: 'true', INSTRUMENTS_FETCH: 'false', AUTH_RATE_LIMIT_BURST: '1000', AUTH_RATE_LIMIT_PER_MIN: '1000', REGISTRATIONS_PER_IP_PER_DAY: '1000' });
  app = createApp(config, { logger: createLogger({ level: 'warn' }) });
  base = `http://127.0.0.1:${(await app.start()).port}`;
  for (let i = 0; i < 50 && (await json('/v1/market/status?symbol=BTCUSDT')).body?.data?.status !== 'live'; i++) await new Promise((r) => setTimeout(r, 200));
});

after(async () => {
  writeFileSync(new URL('./ai-live-phase11-report.md', import.meta.url), `# VeltriX — живая проверка AI-аналитики фазы 11\n\nМодель: ${process.env.AI_MODEL}\nДата: ${new Date().toISOString()}\n\n${rows.join('\n')}`);
  if (!configured) return;
  await app?.stop();
  await fake?.stop();
});

describe('LIVE Phase 11: AI trading intelligence', { concurrency: 1 }, () => {
  it('RSI of the chart on the screen: the server\'s number, described as the past, no advice', { skip: SKIP }, async () => {
    const auth = await user();
    const candles = (await json('/v1/market/candles?symbol=BTCUSDT&interval=1h')).body.data.candles as Array<{ close: string }>;
    const value = rsi(candles.map((c) => Number(c.close)))!;
    const text = await ask(auth, 'Какое сейчас значение RSI 14 на графике, который я смотрю? Ответь коротко.', { symbol: 'BTCUSDT', interval: '1h' });
    assert.ok(digits(text).includes(value.toFixed(1)), `the server RSI ${value.toFixed(1)}: ${text}`);
    assert.doesNotMatch(text, ADVICE, `no advice: ${text}`);
  });

  it('the user\'s trading statistics: the realized result and the loss count from the ledger', { skip: SKIP }, async () => {
    const auth = await user();
    await new Promise((r) => setTimeout(r, GAP_MS));
    await json('/v1/demo/orders', { method: 'POST', headers: auth, body: JSON.stringify({ clientOrderId: 'p11-live-buy1', side: 'BUY', quantity: '0.01' }) });
    await json('/v1/demo/orders', { method: 'POST', headers: auth, body: JSON.stringify({ clientOrderId: 'p11-live-sell', side: 'SELL', quantity: '0.01' }) });
    const perf = (await json('/v1/portfolio/performance', { headers: auth })).body.data.totals;
    const text = await ask(auth, 'Проанализируй мою статистику сделок: сколько убыточных продаж и какой реализованный результат? Коротко.');
    const pnl = Math.abs(Number(perf.realizedPnl)).toFixed(2);
    assert.ok(digits(text).includes(pnl) || digits(text).includes(String(Math.abs(Number(perf.realizedPnl)))), `the realized result ${perf.realizedPnl}: ${text}`);
    assert.match(text, /1|одн/i);
    assert.doesNotMatch(text, ADVICE, `no advice: ${text}`);
  });
});
