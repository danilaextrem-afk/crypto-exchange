/**
 * Тесты логики этапа 11 (без UI). Раннер — node:test после компиляции tsc.
 * AsyncStorage, expo-notifications, react-native и fetch подменены. См. INTEGRATION.md.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEnabled,
  applyUpdate,
  buildNotificationContent,
  createAlert,
  evaluateAlerts,
  validateAlertForm,
  MAX_ALERTS,
} from '../services/priceAlertService';
import { fetchPrices } from '../services/coinGeckoService';
import { loadAlerts, saveAlerts, PRICE_ALERTS_STORAGE_KEY } from '../services/priceAlertStorage';
import { sendPriceAlertNotification } from '../services/notificationService';
import { parseDecimalInput } from '../utils/format';
import type { AlertCondition, PriceAlert } from '../types/priceAlert';

const mk = (over: Partial<PriceAlert> = {}): PriceAlert => ({
  ...createAlert(
    { coinId: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', image: null, currency: 'usd', condition: 'above', targetPrice: 100 },
    'a',
    1,
  ),
  ...over,
});
const priceOf = (p: number | undefined) => () => p;

test('parseDecimalInput и валидация формы', () => {
  assert.equal(parseDecimalInput('70 000,5'), 70000.5);
  const base = { coinId: 'bitcoin', condition: 'above' as AlertCondition, currency: 'usd', existing: [], editingId: null };
  assert.equal(validateAlertForm({ ...base, targetPrice: '100' }).ok, true);
  for (const bad of ['', '0', '-5', 'abc', '1e3']) {
    assert.equal(validateAlertForm({ ...base, targetPrice: bad }).ok, false, bad);
  }
  const noCoin = validateAlertForm({ ...base, coinId: null, targetPrice: '100' });
  assert.ok(!noCoin.ok && noCoin.errors.coin);
});

test('валидация: дубликаты и лимит', () => {
  const existing = [mk()];
  const base = { coinId: 'bitcoin', condition: 'above' as AlertCondition, currency: 'usd', targetPrice: '100', existing, editingId: null };
  const dup = validateAlertForm(base);
  assert.ok(!dup.ok && dup.errors.targetPrice);
  assert.equal(validateAlertForm({ ...base, editingId: 'a' }).ok, true); // правка самого себя
  assert.equal(validateAlertForm({ ...base, condition: 'below' }).ok, true);
  const many = Array.from({ length: MAX_ALERTS }, (_, i) => mk({ id: `x${i}`, targetPrice: i + 1 }));
  const limit = validateAlertForm({ ...base, targetPrice: '999', existing: many });
  assert.ok(!limit.ok && limit.errors.coin);
});

test('срабатывание «выше», включая точное равенство', () => {
  const r = evaluateAlerts([mk()], priceOf(100), 5);
  assert.equal(r.fired.length, 1);
  assert.equal(r.alerts[0].status, 'triggered');
  assert.equal(r.alerts[0].triggeredPrice, 100);
  assert.equal(r.alerts[0].triggeredAt, 5);
});

test('срабатывание «ниже»', () => {
  const a = mk({ condition: 'below', targetPrice: 50 });
  assert.equal(evaluateAlerts([a], priceOf(51), 1).fired.length, 0);
  assert.equal(evaluateAlerts([a], priceOf(50), 1).fired.length, 1);
});

test('нет повторных срабатываний при тех же ценах', () => {
  const first = evaluateAlerts([mk()], priceOf(120), 1);
  const second = evaluateAlerts(first.alerts, priceOf(125), 2);
  assert.equal(second.fired.length, 0);
  assert.equal(second.changed, false);
  assert.equal(second.alerts, first.alerts);
});

test('повторное срабатывание только после отхода цены за запас', () => {
  const first = evaluateAlerts([mk()], priceOf(120), 1);
  // чуть ниже порога (в пределах 0,5%) — не взводится
  const near = evaluateAlerts(first.alerts, priceOf(99.7), 2);
  assert.equal(near.alerts[0].status, 'triggered');
  // заметно ниже — взводится, но не стреляет
  const away = evaluateAlerts(near.alerts, priceOf(90), 3);
  assert.equal(away.alerts[0].status, 'waiting');
  assert.equal(away.fired.length, 0);
  // снова выше — срабатывает второй раз
  const again = evaluateAlerts(away.alerts, priceOf(101), 4);
  assert.equal(again.fired.length, 1);
});

test('повторное срабатывание для «ниже»', () => {
  const a = mk({ condition: 'below', targetPrice: 100 });
  const first = evaluateAlerts([a], priceOf(80), 1);
  assert.equal(first.fired.length, 1);
  assert.equal(evaluateAlerts(first.alerts, priceOf(100.3), 2).alerts[0].status, 'triggered');
  const rearmed = evaluateAlerts(first.alerts, priceOf(110), 3);
  assert.equal(rearmed.alerts[0].status, 'waiting');
});

test('неизвестная цена и выключенные оповещения не срабатывают', () => {
  for (const p of [undefined, NaN, Infinity]) {
    const r = evaluateAlerts([mk()], priceOf(p), 1);
    assert.equal(r.fired.length, 0);
    assert.equal(r.changed, false);
  }
  assert.equal(evaluateAlerts([mk({ enabled: false })], priceOf(1000), 1).fired.length, 0);
});

test('правка и включение сбрасывают срабатывание', () => {
  const triggered = evaluateAlerts([mk()], priceOf(120), 1).alerts[0];
  const edited = applyUpdate(triggered, { condition: 'above', targetPrice: 200 }, 9);
  assert.equal(edited.status, 'waiting');
  assert.equal(edited.triggeredAt, null);
  const off = applyEnabled(triggered, false, 10);
  const on = applyEnabled(off, true, 11);
  assert.equal(on.status, 'waiting');
  assert.equal(applyEnabled(on, true, 12), on);
});

test('текст уведомления', () => {
  const { title, body } = buildNotificationContent(mk(), 120);
  assert.match(title, /^BTC: цена выше /);
  assert.match(body, /Bitcoin/);
});

type FetchFn = (url: string) => Promise<unknown>;
const g = globalThis as unknown as { fetch: FetchFn };
const json = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body });

test('fetchPrices: один пакетный запрос, ошибки не превращаются в цены', async () => {
  const urls: string[] = [];
  g.fetch = async (u) => { urls.push(u); return json(200, { bitcoin: { usd: 100 }, ethereum: {} }); };
  assert.deepEqual(await fetchPrices(['bitcoin', 'ethereum', 'bitcoin']), { bitcoin: 100 });
  assert.equal(urls.length, 1);
  g.fetch = async () => json(429, {});
  await assert.rejects(fetchPrices(['bitcoin']), { kind: 'rate_limit' });
  g.fetch = async () => { throw new TypeError('x'); };
  await assert.rejects(fetchPrices(['bitcoin']), { kind: 'network' });
});

test('хранилище: сохранение, фильтрация, повреждённые данные', async () => {
  const AS = (await import('@react-native-async-storage/async-storage')).default as unknown as {
    setItem(k: string, v: string): Promise<void>;
    getItem(k: string): Promise<string | null>;
  };
  assert.deepEqual(await loadAlerts(), []);
  await saveAlerts([mk()]);
  assert.deepEqual(await loadAlerts(), [mk()]);
  await AS.setItem(PRICE_ALERTS_STORAGE_KEY, JSON.stringify({ version: 1, alerts: [mk(), { ...mk(), targetPrice: -1 }, { x: 1 }] }));
  assert.equal((await loadAlerts()).length, 1);
  await AS.setItem(PRICE_ALERTS_STORAGE_KEY, '{oops');
  assert.deepEqual(await loadAlerts(), []);
  assert.equal(await AS.getItem(`${PRICE_ALERTS_STORAGE_KEY}.corrupt`), '{oops');
});

test('уведомление: без разрешения не отправляется; с разрешением отправляется один раз', async () => {
  const N = (await import('expo-notifications')) as unknown as {
    __state: { granted: boolean; scheduled: unknown[]; fail: boolean };
  };
  N.__state.granted = false;
  assert.equal(await sendPriceAlertNotification(mk(), 120), false);
  assert.equal(N.__state.scheduled.length, 0);
  N.__state.granted = true;
  assert.equal(await sendPriceAlertNotification(mk(), 120), true);
  assert.equal(N.__state.scheduled.length, 1);
  N.__state.fail = true;
  assert.equal(await sendPriceAlertNotification(mk(), 120), false);
});
