import {
  cancelResting, applyTrade, matchAgainstBook, newRestingOrder, round, simulateOco, simulateStop,
  type SampleBook, type Side, type StopKind,
} from './sim';

/** Interactive scenarios: pure step generators; the screen only renders steps. Sample numbers only. */

export interface ScenarioStep {
  title: string;
  text: string;
  rows?: { label: string; value: string }[];
  tone?: 'neutral' | 'positive' | 'negative' | 'warning';
}

export interface ScenarioParam {
  key: string;
  label: string;
  options: { value: string; label: string }[];
}

export interface Scenario {
  id: string;
  title: string;
  summary: string;
  params: ScenarioParam[];
  run(values: Record<string, string>): ScenarioStep[];
}

export const SAMPLE_NOTICE = 'Учебный пример: пара EXAMPLE/USDT и все числа выдуманы, это не рыночные данные. DEMO.';

export const SAMPLE_BOOK: SampleBook = {
  asks: [
    { price: 100.2, qty: 0.5 },
    { price: 100.4, qty: 0.8 },
    { price: 100.7, qty: 1.2 },
    { price: 101.0, qty: 2.0 },
  ],
  bids: [
    { price: 100.0, qty: 0.6 },
    { price: 99.8, qty: 1.0 },
    { price: 99.5, qty: 1.5 },
    { price: 99.0, qty: 2.0 },
  ],
};

export function fmt(n: number, digits = 3): string {
  const s = round(n, digits).toFixed(digits).replace(/\.?0+$/, '');
  return s.replace('.', ',');
}
const price = (n: number) => fmt(n, 2);

function asSide(v: string | undefined): Side {
  return v === 'SELL' ? 'SELL' : 'BUY';
}
function num(v: string | undefined, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function sideWord(side: Side): string {
  return side === 'BUY' ? 'покупка' : 'продажа';
}

const SIDE_PARAM: ScenarioParam = { key: 'side', label: 'Сторона', options: [{ value: 'BUY', label: 'Покупка' }, { value: 'SELL', label: 'Продажа' }] };

function bookRows(): { label: string; value: string }[] {
  return [
    ...SAMPLE_BOOK.asks.slice().reverse().map((l) => ({ label: `ask ${price(l.price)}`, value: fmt(l.qty) })),
    ...SAMPLE_BOOK.bids.map((l) => ({ label: `bid ${price(l.price)}`, value: fmt(l.qty) })),
  ];
}

const limitVsBook: Scenario = {
  id: 'limit-vs-book',
  title: 'LIMIT против стакана',
  summary: 'Куда попадёт лимитная заявка при разных ценах',
  params: [
    SIDE_PARAM,
    { key: 'price', label: 'Лимитная цена', options: ['99.5', '100.0', '100.4', '100.7', '101.0'].map((v) => ({ value: v, label: v.replace('.', ',') })) },
    { key: 'qty', label: 'Количество', options: ['0.5', '1', '2'].map((v) => ({ value: v, label: v.replace('.', ',') })) },
  ],
  run(values) {
    const side = asSide(values.side);
    const limit = num(values.price, 100);
    const qty = num(values.qty, 1);
    const result = matchAgainstBook(SAMPLE_BOOK, side, qty, limit);
    const best = side === 'BUY' ? SAMPLE_BOOK.asks[0]!.price : SAMPLE_BOOK.bids[0]!.price;
    const steps: ScenarioStep[] = [
      { title: '1. Стакан', text: `${SAMPLE_NOTICE} Сверху — предложения продавцов (ask), снизу — покупателей (bid). Количество указано напротив цены.`, rows: bookRows() },
      { title: '2. Ваша заявка', text: `LIMIT, ${sideWord(side)} ${fmt(qty)} по цене не ${side === 'BUY' ? 'выше' : 'ниже'} ${price(limit)}. Лучшая встречная цена сейчас ${price(best)}.` },
    ];
    if (result.fills.length === 0) {
      steps.push({ title: '3. Подходящих цен нет', text: `Встречных заявок по вашей цене нет, ничего не исполнено. Заявка получает статус NEW и становится в стакан, а резерв закрепляется за ней.`, tone: 'neutral' });
    } else {
      for (const f of result.fills) {
        steps.push({ title: `3. Исполнение по ${price(f.price)}`, text: `Цена ${price(f.price)} не хуже вашего лимита: исполнено ${fmt(f.qty)}.`, tone: 'positive' });
      }
    }
    if (result.status === 'FILLED') {
      steps.push({ title: '4. Итог: FILLED', text: `Заявка исполнена полностью, средняя цена ${price(result.avgPrice ?? 0)}.`, tone: 'positive' });
    } else if (result.status === 'PARTIALLY_FILLED') {
      steps.push({ title: '4. Итог: PARTIALLY_FILLED', text: `Исполнено ${fmt(result.filledQty)}, остаток ${fmt(result.remainingQty)} ждёт в стакане по цене ${price(limit)}. Следующий уровень хуже вашего лимита, поэтому заявка к нему не пошла.`, tone: 'warning' });
    } else {
      steps.push({ title: '4. Итог: NEW', text: `Заявка ждёт. Исполнение не гарантировано: цена может не дойти до вашего уровня.`, tone: 'warning' });
    }
    return steps;
  },
};

const marketSweep: Scenario = {
  id: 'market-sweep',
  title: 'MARKET проходит по стакану',
  summary: 'Средняя цена и проскальзывание, остаток при нехватке объёма',
  params: [SIDE_PARAM, { key: 'qty', label: 'Количество', options: ['0.4', '1.5', '3', '8'].map((v) => ({ value: v, label: v.replace('.', ',') })) }],
  run(values) {
    const side = asSide(values.side);
    const qty = num(values.qty, 1);
    const result = matchAgainstBook(SAMPLE_BOOK, side, qty, null);
    const best = side === 'BUY' ? SAMPLE_BOOK.asks[0]!.price : SAMPLE_BOOK.bids[0]!.price;
    const steps: ScenarioStep[] = [
      { title: '1. Стакан', text: `${SAMPLE_NOTICE}`, rows: bookRows() },
      { title: '2. Ваша заявка', text: `MARKET, ${sideWord(side)} ${fmt(qty)}. Заявка берёт объём с лучшей цены (${price(best)}) и переходит на следующие уровни.` },
    ];
    for (const f of result.fills) steps.push({ title: `3. Уровень ${price(f.price)}`, text: `Взято ${fmt(f.qty)} по ${price(f.price)}.`, tone: 'positive' });
    if (result.avgPrice !== null) {
      const slip = (Math.abs(result.avgPrice - best) / best) * 100;
      steps.push({ title: '4. Средняя цена', text: `Средняя цена ${price(result.avgPrice)}, лучшая была ${price(best)}. Проскальзывание около ${fmt(slip, 2)}%.`, tone: slip > 0 ? 'warning' : 'neutral' });
    }
    if (result.status === 'PARTIALLY_FILLED') steps.push({ title: '5. Итог: PARTIALLY_FILLED', text: `Видимого объёма не хватило: исполнено ${fmt(result.filledQty)}, остаток ${fmt(result.remainingQty)} отменяется, а не ждёт, как у LIMIT.`, tone: 'warning' });
    else if (result.status === 'FILLED') steps.push({ title: '5. Итог: FILLED', text: 'Заявка исполнена полностью.', tone: 'positive' });
    return steps;
  },
};

const STOP_LEVELS: Record<string, number> = { 'STOP_MARKET:SELL': 98, 'STOP_LIMIT:SELL': 98, 'TAKE_PROFIT:SELL': 102, 'STOP_MARKET:BUY': 102, 'STOP_LIMIT:BUY': 102, 'TAKE_PROFIT:BUY': 98 };

export function stopScenarioPath(stopPrice: number): number[] {
  const dir = stopPrice > 100 ? 1 : -1;
  return [0, 0.8, 1.5, 2.2, 2.6, 2.1].map((d) => round(100 + dir * d, 2));
}

const stopTrigger: Scenario = {
  id: 'stop-trigger',
  title: 'Как срабатывает STOP',
  summary: 'STOP_MARKET, STOP_LIMIT и TAKE_PROFIT на пути цены',
  params: [
    { key: 'kind', label: 'Тип', options: [{ value: 'STOP_MARKET', label: 'STOP_MARKET' }, { value: 'STOP_LIMIT', label: 'STOP_LIMIT' }, { value: 'TAKE_PROFIT', label: 'TAKE_PROFIT' }] },
    SIDE_PARAM,
  ],
  run(values) {
    const kind = (['STOP_MARKET', 'STOP_LIMIT', 'TAKE_PROFIT'].includes(values.kind ?? '') ? values.kind : 'STOP_MARKET') as StopKind;
    const side = asSide(values.side);
    const stop = STOP_LEVELS[`${kind}:${side}`] ?? 98;
    const path = stopScenarioPath(stop);
    const run = simulateStop(kind, side, stop, path);
    const dirWord = stop < 100 ? 'опустится до' : 'поднимется до';
    const steps: ScenarioStep[] = [
      { title: '1. Заявка ждёт', text: `${SAMPLE_NOTICE} Условная заявка ${kind}, ${sideWord(side)}, стоп-цена ${price(stop)}. Она сработает, когда цена ${dirWord} ${price(stop)}. Пока ждёт — статус NEW.` },
    ];
    run.ticks.forEach((t, i) => {
      if (run.triggerIndex === null || i <= run.triggerIndex) {
        const hit = i === run.triggerIndex;
        steps.push({ title: `${i + 2}. Цена ${price(t.price)}`, text: hit ? `Стоп-цена ${price(stop)} достигнута: заявка срабатывает.` : `Стоп-цена ${price(stop)} ещё не достигнута, заявка ждёт.`, tone: hit ? 'warning' : 'neutral' });
      }
    });
    if (run.triggerIndex !== null) {
      const text = kind === 'STOP_LIMIT'
        ? `Заявка превращается в LIMIT по лимитной цене ${price(side === 'SELL' ? stop - 0.2 : stop + 0.2)}. Если цена уже ушла дальше, лимитная часть может ждать и не исполниться.`
        : 'Заявка исполняется как рыночная, в пределах границы проскальзывания. Цена исполнения может отличаться от стоп-цены.';
      steps.push({ title: `${path.length + 2}. После срабатывания`, text, tone: 'neutral' });
    }
    return steps;
  },
};

const OCO_PATHS: Record<string, number[]> = {
  up: [100, 101, 102, 103.2, 102.5],
  down: [100, 99, 98, 96.8, 97.5],
  flat: [100, 100.6, 99.5, 100.2, 100.4],
};

const ocoPair: Scenario = {
  id: 'oco-pair',
  title: 'OCO: вторая нога отменяется',
  summary: 'Лимит выше и стоп ниже: сработала одна — отменилась другая',
  params: [{ key: 'path', label: 'Куда пойдёт цена', options: [{ value: 'up', label: 'Вверх' }, { value: 'down', label: 'Вниз' }, { value: 'flat', label: 'Боковик' }] }],
  run(values) {
    const path = OCO_PATHS[values.path ?? 'up'] ?? OCO_PATHS.up!;
    const run = simulateOco('SELL', 103, 97, path);
    const steps: ScenarioStep[] = [
      { title: '1. Пара заявок', text: `${SAMPLE_NOTICE} Позиция на продажу. Нога LIMIT: продать по 103,00 или выше. Нога STOP: продать при падении до 97,00. Резерв общий.` },
    ];
    run.ticks.forEach((t, i) => {
      if (run.winnerIndex === null || i <= run.winnerIndex) {
        const hit = i === run.winnerIndex;
        steps.push({
          title: `${i + 2}. Цена ${price(t.price)}`,
          text: hit
            ? run.winner === 'LIMIT' ? 'Лимитная нога исполнилась. Стоп-нога отменена (CANCELLED).' : 'Стоп-нога сработала. Лимитная нога отменена (CANCELLED).'
            : 'Ни одна нога не сработала, обе ждут (NEW).',
          rows: [{ label: 'LIMIT', value: t.limit }, { label: 'STOP', value: t.stop }],
          tone: hit ? (run.winner === 'LIMIT' ? 'positive' : 'warning') : 'neutral',
        });
      }
    });
    steps.push({ title: `${steps.length + 1}. Итог`, text: run.winner === null ? 'Цена осталась между уровнями: обе ноги продолжают ждать.' : 'Обе ноги не могут исполниться: сработавшая отменяет вторую автоматически.', tone: 'neutral' });
    return steps;
  },
};

const PARTIAL_TRADES = [0.3, 0.25, 0.45];

const partialFill: Scenario = {
  id: 'partial-fill',
  title: 'Частичное исполнение',
  summary: 'Лимитная заявка получает сделки по частям; ждать или отменить',
  params: [{ key: 'action', label: 'Что делать после второй сделки', options: [{ value: 'wait', label: 'Ждать' }, { value: 'cancel', label: 'Отменить остаток' }] }],
  run(values) {
    const cancel = values.action === 'cancel';
    let order = newRestingOrder(1);
    const steps: ScenarioStep[] = [
      { title: '1. Заявка в стакане', text: `${SAMPLE_NOTICE} LIMIT на покупку 1 по 99,80. Статус NEW, исполнено 0, под заявку зарезервированы средства.`, rows: [{ label: 'Статус', value: order.status }, { label: 'Исполнено', value: '0 из 1' }] },
    ];
    PARTIAL_TRADES.forEach((t, i) => {
      if (cancel && i >= 2) return;
      order = applyTrade(order, t);
      steps.push({
        title: `${i + 2}. Сделка на ${fmt(t)}`,
        text: order.status === 'FILLED' ? 'Остаток исполнен целиком.' : 'Часть заявки исполнена, остаток продолжает ждать.',
        rows: [{ label: 'Статус', value: order.status }, { label: 'Исполнено', value: `${fmt(order.filledQty)} из 1` }],
        tone: order.status === 'FILLED' ? 'positive' : 'warning',
      });
    });
    if (cancel) {
      const res = cancelResting(order);
      steps.push({
        title: '4. Отмена остатка',
        text: `Вы отменили заявку. Исполненные ${fmt(res.order.filledQty)} остаются у вас, резерв под ${fmt(res.released)} возвращается. Статус — CANCELLED.`,
        rows: [{ label: 'Статус', value: res.order.status }, { label: 'Исполнено', value: `${fmt(res.order.filledQty)} из 1` }, { label: 'Резерв возвращён', value: fmt(res.released) }],
        tone: 'neutral',
      });
    }
    return steps;
  },
};

export const SCENARIOS: readonly Scenario[] = [limitVsBook, marketSweep, stopTrigger, ocoPair, partialFill];

export function getScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

export function defaultValues(s: Scenario): Record<string, string> {
  return Object.fromEntries(s.params.map((p) => [p.key, p.options[0]!.value]));
}
