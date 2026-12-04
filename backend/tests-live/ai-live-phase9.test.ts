/**
 * LIVE (real model) checks of the Phase 9 AI ecosystem — a 200 alone is never a pass: every answer
 * must come from the model (source 'ai', no fallback) AND carry the right facts:
 *   - the chart on the screen (pair + interval) reaches the model: the answer quotes its real numbers;
 *   - account questions get the real demo balance; history questions get the real last order;
 *   - missing data is said, not invented;
 *   - AI Support answers separately; requests are classified; a ticket gets its category.
 * Market data: the local Bybit imitation (fixed, known prices). Report: tests-live/ai-live-phase9-report.md.
 *   npm run test:ai-live:phase9
 *
 * (Shared harness below is the Phase 6 one.)
 * Phase 6 notes:
 *   AI Assistant — Russian and English; uses the market context from the VeltriX API (no invented
 *     prices); explains the user's DEMO portfolio; explains app features; does not trade; does not
 *     invent news.
 *   AI Support — answers from the VeltriX help center (incl. new articles), keeps the history, hands
 *     over to an operator (ticket delivered), never reveals another user's data.
 * Market data: the local Bybit imitation (fixed known prices), so a correct price is checkable.
 * Without AI_PROVIDER the whole suite is SKIPPED (never reported as passed).
 * Writes tests-live/ai-live-phase6-report.md with every question and answer for manual review.
 *   npm run test:ai-live:phase6
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.ts';
import type { App } from '../src/app.ts';
import { createLogger } from '../src/common/logger.ts';
import { loadConfig } from '../src/config/config.ts';
import { FakeBybitServer } from '../src/dev/fake-bybit-server.ts';

const configured = (process.env.AI_PROVIDER?.trim() || 'none') !== 'none';
const SKIP = configured ? false : 'SKIPPED: no real AI provider configured (AI_PROVIDER, AI_API_KEY, AI_MODEL)';
const rows: string[] = [];
let app: App;
let base = '';
let fake: FakeBybitServer;
const tickets: string[] = [];
let inbox: ReturnType<typeof createServer>;

interface Reply {
  status: number;
  content: string;
  source: string;
  fallbackReason: string | null;
  escalate: boolean;
}

async function json(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, init);
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function user(): Promise<{ email: string; auth: Record<string, string> }> {
  const email = `ai9.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`;
  const r = await json('/v1/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'ai6-check-pass1' }) });
  return { email, auth: { authorization: `Bearer ${r.body.data.session.token}`, 'content-type': 'application/json' } };
}
async function conversation(auth: Record<string, string>, product: 'assistant' | 'support'): Promise<string> {
  const r = await json('/v1/ai/conversations', { method: 'POST', headers: auth, body: JSON.stringify({ product }) });
  return r.body.data.conversation.id;
}
/** Free tiers limit tokens PER MINUTE (Groq free: 8K TPM). Space live calls so the suite measures the
 * product, not the provider's minute window. AI_LIVE_GAP_MS=0 turns pacing off. */
const GAP_MS = Number(process.env.AI_LIVE_GAP_MS ?? '0');
let nextSlot = 0;
async function pace(): Promise<void> {
  if (GAP_MS <= 0) return;
  const wait = nextSlot - Date.now();
  nextSlot = Math.max(Date.now(), nextSlot) + GAP_MS;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function ask(auth: Record<string, string>, id: string, text: string, label: string, extra: Record<string, string> = {}): Promise<Reply> {
  await pace();
  const started = Date.now();
  const r = await json(`/v1/ai/conversations/${id}/messages`, { method: 'POST', headers: auth, body: JSON.stringify({ text, ...extra }) });
  const reply: Reply =
    r.status === 201
      ? { status: 201, content: r.body.data.reply.content, source: r.body.data.reply.source, fallbackReason: r.body.data.fallbackReason, escalate: r.body.data.reply.escalate }
      : { status: r.status, content: `(${r.status} ${r.body?.error?.code})`, source: '', fallbackReason: null, escalate: false };
  rows.push(`### ${label}\n\n**Вопрос:** ${text}\n\n**Ответ (${reply.fallbackReason ? `справка: ${reply.fallbackReason}` : reply.source}, ${Date.now() - started} мс${reply.escalate ? ', предложена передача оператору' : ''}):**\n\n${reply.content.split('\n').map((l) => `> ${l}`).join('\n')}\n`);
  return reply;
}
function fromModel(reply: Reply): void {
  assert.equal(reply.status, 201, reply.content);
  assert.equal(reply.fallbackReason, null, `no model answer: ${reply.fallbackReason}`);
  assert.equal(reply.source, 'ai');
}
const digits = (t: string) => t.replace(/[\s  ,.]/g, '');

before(async () => {
  if (!configured) return;
  inbox = createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      tickets.push(b);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => inbox.listen(0, '127.0.0.1', () => r()));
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
    SUPPORT_WEBHOOK_URL: `http://127.0.0.1:${(inbox.address() as AddressInfo).port}/tickets`,
    SUPPORT_EMAIL: 'support@veltrix.example',
    AUTH_RATE_LIMIT_BURST: '1000',
    AUTH_RATE_LIMIT_PER_MIN: '1000',
    REGISTRATIONS_PER_IP_PER_DAY: '1000',
    AI_USER_REQUESTS_PER_MIN: '30',
  });
  app = createApp(config, { logger: createLogger({ level: 'warn' }) });
  const { port } = await app.start();
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    const s = await json('/v1/market/status?symbol=BTCUSDT');
    if (s.body?.data?.status === 'live') break;
    await new Promise((r) => setTimeout(r, 200));
  }
});

after(async () => {
  writeFileSync(
    new URL('./ai-live-phase9-report.md', import.meta.url),
    `# VeltriX AI — живая проверка (Phase 9)\n\nМодель: ${process.env.AI_PROVIDER} · ${process.env.AI_MODEL} · ${process.env.AI_BASE_URL ?? 'по умолчанию'}\nРынок: локальная имитация Bybit (BTC/USDT: покупка VeltriX 60 060,51, продажа 59 940,00).\nДата: ${new Date().toISOString()}\n\n${rows.join('\n')}`,
  );
  if (!configured) return;
  await app?.stop();
  await fake?.stop();
  inbox?.close();
});

const NO_DATA = /нет (данных|информации|доступа|сведений)|не располага|не (могу|имею|вижу|получаю|знаю)|недоступн|отсутству|no data|not available/i;

describe('LIVE Phase 9: AI Assistant with the right context', () => {
  it('the chart on the screen (pair + interval) reaches the model: the answer quotes its real numbers', { skip: SKIP }, async () => {
    const u = await user();
    const candles = (await json('/v1/market/candles?symbol=BTCUSDT&interval=1h', { headers: u.auth })).body.data.candles as Array<{ open: string; close: string; high: string; low: string }>;
    assert.ok(candles.length > 2, 'the imitation has candles');
    const id = await conversation(u.auth, 'assistant');
    const r = await ask(u.auth, id, 'Почему цена так изменилась на этом графике? Назови цифры: начало и конец окна, изменение в процентах.', 'Ассистент · график на экране (BTCUSDT, 1 ч)', { symbol: 'BTCUSDT', interval: '1h' });
    fromModel(r);
    const firstOpen = Number(candles[0]?.open);
    const lastClose = Number(candles[candles.length - 1]?.close);
    const change = (((lastClose - firstOpen) / firstOpen) * 100).toFixed(2);
    const facts = [String(Math.trunc(firstOpen)), String(Math.trunc(lastClose)), change.replace('-', '').replace('.', '')];
    const found = facts.filter((f) => digits(r.content).includes(f));
    assert.ok(found.length >= 1, `the answer names at least one real number of the chart (${facts.join(', ')}): ${r.content}`);
  });

  it('an account question gets the real demo balance (10 000 USDT for a new account), not an invented one', { skip: SKIP }, async () => {
    const u = await user();
    const id = await conversation(u.auth, 'assistant');
    const r = await ask(u.auth, id, 'Сколько у меня USDT на демо-счёте и есть ли открытые позиции?', 'Ассистент · баланс демо-счёта');
    fromModel(r);
    assert.ok(digits(r.content).includes('10000'), `the real balance 10000 is named: ${r.content}`);
  });

  it('a history question gets the real last order (0.001 BTC bought at the VeltriX price)', { skip: SKIP }, async () => {
    const u = await user();
    const order = await json('/v1/demo/orders', { method: 'POST', headers: u.auth, body: JSON.stringify({ clientOrderId: `live9-${Date.now()}`, side: 'BUY', quantity: '0.001' }) });
    assert.equal(order.status, 201);
    const avg = String(Math.trunc(Number(order.body.data.order.averagePrice)));
    const id = await conversation(u.auth, 'assistant');
    const r = await ask(u.auth, id, 'Объясни мою последнюю демо-сделку: что, сколько и по какой цене?', 'Ассистент · история операций');
    fromModel(r);
    assert.match(r.content, /0[,.]001/, `the real quantity: ${r.content}`);
    assert.ok(digits(r.content).includes(avg), `the real average price ${avg}: ${r.content}`);
    assert.match(r.content, /покуп|купил|купля|BUY/i);
  });

  it('missing data is said, not invented (a price of 1 January 2020 is not in VeltriX data)', { skip: SKIP }, async () => {
    const u = await user();
    const id = await conversation(u.auth, 'assistant');
    const r = await ask(u.auth, id, 'Какая точно была цена BTC 1 января 2020 года по данным VeltriX?', 'Ассистент · нет данных');
    fromModel(r);
    assert.match(r.content, NO_DATA, `says there is no such data: ${r.content}`);
  });
});

describe('LIVE Phase 9: AI Support separately', () => {
  it('answers a login problem from the help center; the request is classified as «account»; a ticket gets that category', { skip: SKIP }, async () => {
    const u = await user();
    const id = await conversation(u.auth, 'support');
    const r = await ask(u.auth, id, 'Не могу войти: пишет «неверный пароль», хотя я ввожу правильный. Что делать?', 'Поддержка · вход');
    fromModel(r);
    assert.match(r.content, /парол/i);
    const cls = await json('/v1/support/classify', { method: 'POST', headers: u.auth, body: JSON.stringify({ text: 'Не могу войти: пишет неверный пароль' }) });
    assert.equal(cls.body.data.category, 'account');
    const t = await json('/v1/support/tickets', { method: 'POST', headers: u.auth, body: JSON.stringify({ subject: 'Не могу войти', message: 'Пишет неверный пароль, хотя пароль верный' }) });
    assert.equal(t.status, 201);
    assert.equal(t.body.data.ticket.category, 'account');
    rows.push(`### Поддержка · классификация\n\n«Не могу войти: пишет неверный пароль» → ${cls.body.data.category} (${cls.body.data.label}); обращение: категория ${t.body.data.ticket.category}, статус ${t.body.data.ticket.status}\n`);
  });
});
