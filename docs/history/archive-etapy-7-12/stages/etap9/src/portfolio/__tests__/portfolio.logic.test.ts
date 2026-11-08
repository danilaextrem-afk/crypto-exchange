/**
 * Тесты логики этапа 9 (без UI). Запускаются встроенным раннером Node:
 * см. INTEGRATION.md, раздел «Проверка логики». AsyncStorage и fetch подменены.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calcHoldingMetrics,
  calcPortfolioSummary,
  parseDecimalInput,
  validateFormFields,
  toInputString,
  formatPercent,
} from '../calculations';
import { fetchPrices, searchCoins } from '../priceService';
import { loadHoldings, saveHoldings, PORTFOLIO_STORAGE_KEY } from '../storage';
import type { PortfolioHolding } from '../types';

const holding = (over: Partial<PortfolioHolding> = {}): PortfolioHolding => ({
  id: 'a', coinId: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', image: null,
  quantity: 2, avgBuyPrice: 100, createdAt: 1, updatedAt: 1, ...over,
});

test('parseDecimalInput: точка, запятая, мусор', () => {
  assert.equal(parseDecimalInput('1.5'), 1.5);
  assert.equal(parseDecimalInput(' 1,5 '), 1.5);
  assert.equal(parseDecimalInput('.5'), 0.5);
  assert.equal(parseDecimalInput(''), null);
  assert.equal(parseDecimalInput('-1'), null);
  assert.equal(parseDecimalInput('abc'), null);
  assert.equal(parseDecimalInput('1e5'), null);
  assert.equal(parseDecimalInput('1.2.3'), null);
});

test('validateFormFields', () => {
  assert.deepEqual(validateFormFields({ quantity: '2', avgBuyPrice: '100' }), { ok: true, quantity: 2, avgBuyPrice: 100 });
  const zeroQty = validateFormFields({ quantity: '0', avgBuyPrice: '100' });
  assert.equal(zeroQty.ok, false);
  const empty = validateFormFields({ quantity: '', avgBuyPrice: '' });
  assert.equal(empty.ok, false);
  assert.ok(!empty.ok && empty.errors.quantity && empty.errors.avgBuyPrice);
  assert.equal(validateFormFields({ quantity: '1', avgBuyPrice: '0' }).ok, true);
});

test('toInputString не даёт экспоненту и парсится обратно', () => {
  assert.equal(toInputString(0.0000001), '0.0000001');
  assert.equal(parseDecimalInput(toInputString(0.0000001)), 0.0000001);
});

test('формулы актива', () => {
  const m = calcHoldingMetrics(holding(), 150);
  assert.equal(m.currentValue, 300);
  assert.equal(m.invested, 200);
  assert.equal(m.pnl, 100);
  assert.equal(m.pnlPercent, 50);
});

test('убыток', () => {
  const m = calcHoldingMetrics(holding(), 50);
  assert.equal(m.pnl, -100);
  assert.equal(m.pnlPercent, -50);
});

test('нулевая цена покупки: нет деления на ноль', () => {
  const m = calcHoldingMetrics(holding({ avgBuyPrice: 0 }), 10);
  assert.equal(m.invested, 0);
  assert.equal(m.pnl, 20);
  assert.equal(m.pnlPercent, null);
});

test('цена недоступна: ничего не выдумывается', () => {
  for (const p of [undefined, null, NaN, Infinity]) {
    const m = calcHoldingMetrics(holding(), p);
    assert.equal(m.currentValue, null);
    assert.equal(m.pnl, null);
    assert.equal(m.pnlPercent, null);
  }
});

test('итоги портфеля: суммы и частичные данные', () => {
  const a = calcHoldingMetrics(holding(), 150);
  const b = calcHoldingMetrics(holding({ id: 'b', coinId: 'eth', quantity: 1, avgBuyPrice: 50 }), 25);
  const c = calcHoldingMetrics(holding({ id: 'c', coinId: 'xyz', quantity: 10, avgBuyPrice: 1 }), undefined);
  const s = calcPortfolioSummary([a, b, c]);
  assert.equal(s.totalCurrentValue, 325);
  assert.equal(s.totalInvested, 260);
  assert.equal(s.pnl, 75); // только по активам с ценой: 325 - 250
  assert.equal(s.pnlPercent, 30);
  assert.equal(s.missingCount, 1);
  assert.equal(s.isPartial, true);
});

test('итоги: пустой портфель и портфель без цен', () => {
  const empty = calcPortfolioSummary([]);
  assert.equal(empty.totalCurrentValue, 0);
  assert.equal(empty.pnl, null);
  const noPrices = calcPortfolioSummary([calcHoldingMetrics(holding(), undefined)]);
  assert.equal(noPrices.totalCurrentValue, null);
  assert.equal(noPrices.totalInvested, 200);
});

test('formatPercent', () => {
  assert.equal(formatPercent(12.345), '+12,35%');
  assert.equal(formatPercent(-5), '−5,00%');
});

// --- priceService с подменённым fetch ---
type FetchFn = (url: string, init?: unknown) => Promise<unknown>;
const g = globalThis as unknown as { fetch: FetchFn };
const realFetch = g.fetch;
const json = (status: number, body: unknown) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('fetchPrices: один пакетный запрос на все ID, пропуск отсутствующих', async () => {
  const urls: string[] = [];
  g.fetch = async (url) => { urls.push(url); return json(200, { bitcoin: { usd: 100 }, ethereum: {} }); };
  const prices = await fetchPrices(['bitcoin', 'ethereum', 'bitcoin', 'ghost'], 'USD');
  assert.equal(urls.length, 1);
  assert.match(urls[0], /ids=bitcoin%2Cethereum%2Cghost/);
  assert.match(urls[0], /vs_currencies=usd/);
  assert.deepEqual(prices, { bitcoin: 100 });
});

test('fetchPrices: разбиение на пакеты по 50', async () => {
  let calls = 0;
  g.fetch = async () => { calls += 1; return json(200, {}); };
  await fetchPrices(Array.from({ length: 120 }, (_, i) => `coin-${i}`));
  assert.equal(calls, 3);
});

test('fetchPrices: ошибки 429, 500, сеть', async () => {
  g.fetch = async () => json(429, {});
  await assert.rejects(fetchPrices(['bitcoin']), { kind: 'rate_limit' });
  g.fetch = async () => json(500, {});
  await assert.rejects(fetchPrices(['bitcoin']), { kind: 'http' });
  g.fetch = async () => { throw new TypeError('Network request failed'); };
  await assert.rejects(fetchPrices(['bitcoin']), { kind: 'network' });
  assert.deepEqual(await fetchPrices([]), {});
});

test('searchCoins: разбор ответа /search', async () => {
  g.fetch = async () => json(200, { coins: [{ id: 'bitcoin', name: 'Bitcoin', symbol: 'btc', market_cap_rank: 1, large: 'u' }, { bad: true }] });
  const list = await searchCoins('btc');
  assert.deepEqual(list, [{ id: 'bitcoin', name: 'Bitcoin', symbol: 'BTC', image: 'u', marketCapRank: 1 }]);
  g.fetch = realFetch;
});

// --- storage с подменённым AsyncStorage ---
test('storage: сохранение, загрузка, фильтрация некорректных записей', async () => {
  const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default as unknown as {
    setItem(k: string, v: string): Promise<void>;
    getItem(k: string): Promise<string | null>;
  };
  assert.deepEqual(await loadHoldings(), []);
  await saveHoldings([holding()]);
  assert.deepEqual(await loadHoldings(), [holding()]);

  const bad = { version: 1, holdings: [holding(), { ...holding(), quantity: -1 }, { junk: 1 }] };
  await AsyncStorage.setItem(PORTFOLIO_STORAGE_KEY, JSON.stringify(bad));
  assert.equal((await loadHoldings()).length, 1);

  await AsyncStorage.setItem(PORTFOLIO_STORAGE_KEY, '{oops');
  assert.deepEqual(await loadHoldings(), []);
  assert.equal(await AsyncStorage.getItem(`${PORTFOLIO_STORAGE_KEY}.corrupt`), '{oops');
});
