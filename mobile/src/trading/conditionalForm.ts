import type { OrderSide, OrderType, PlaceOcoRequest, PlaceOrderRequest } from '../api/contracts';

/**
 * Phase 11: the order form for every order type. Pure rules, mirrored from the server (which checks
 * them again): where a stop must be relative to the current VeltriX price of the side, what is
 * reserved, and the request to send. SELL watches the bid, BUY the ask.
 */
export type FormKind = 'MARKET' | 'LIMIT' | 'STOP_MARKET' | 'TAKE_PROFIT' | 'STOP_LIMIT' | 'OCO';

export const STOP_KINDS: readonly FormKind[] = ['STOP_MARKET', 'TAKE_PROFIT', 'STOP_LIMIT', 'OCO'];

export const KIND_LABEL: Record<FormKind, string> = {
  MARKET: 'По рынку',
  LIMIT: 'Лимит',
  STOP_MARKET: 'Стоп-лосс',
  TAKE_PROFIT: 'Тейк-профит',
  STOP_LIMIT: 'Стоп-лимит',
  OCO: 'OCO',
};

export const KIND_HINT: Record<FormKind, string> = {
  MARKET: 'Сразу по лучшей цене VeltriX.',
  LIMIT: 'По вашей цене или лучше; ждёт, пока цена дойдёт.',
  STOP_MARKET: 'Stop-Market: когда цена дойдёт до стопа, заявка исполнится по рынку, но не хуже границы проскальзывания.',
  TAKE_PROFIT: 'Когда цена дойдёт до цели в вашу пользу, заявка исполнится по рынку (с той же границей).',
  STOP_LIMIT: 'Когда цена дойдёт до стопа, выставится лимитная заявка по вашей цене.',
  OCO: 'Две заявки с одним резервом: лимит (цель) и стоп. Сработала одна — вторая отменяется.',
};

export function isStopKind(kind: FormKind): boolean {
  return STOP_KINDS.includes(kind);
}

export function needsLimit(kind: FormKind): boolean {
  return kind === 'LIMIT' || kind === 'STOP_LIMIT' || kind === 'OCO';
}

export function needsStop(kind: FormKind): boolean {
  return kind === 'STOP_MARKET' || kind === 'TAKE_PROFIT' || kind === 'STOP_LIMIT' || kind === 'OCO';
}

export type Where = 'above' | 'below' | 'any';

/** Where the stop must be against the current price of the side. */
export function stopWhere(kind: FormKind, side: OrderSide): Where {
  if (kind === 'STOP_LIMIT') return 'any';
  const sell = side === 'SELL';
  if (kind === 'STOP_MARKET') return sell ? 'below' : 'above';
  if (kind === 'TAKE_PROFIT') return sell ? 'above' : 'below';
  if (kind === 'OCO') return sell ? 'below' : 'above';
  return 'any';
}

/** OCO: where the limit (target) leg must be. */
export function ocoLimitWhere(side: OrderSide): Where {
  return side === 'SELL' ? 'above' : 'below';
}

export type Check = { ok: true } | { ok: false; message: string };

const word = (w: Where) => (w === 'above' ? 'выше' : 'ниже');

export function checkStop(kind: FormKind, side: OrderSide, stop: number | null, current: number | null): Check {
  if (!needsStop(kind)) return { ok: true };
  if (stop === null || !Number.isFinite(stop) || stop <= 0) return { ok: false, message: 'Введите цену срабатывания (стоп)' };
  if (current === null) return { ok: false, message: 'Нет текущей цены: дождитесь котировки LIVE' };
  if (stop === current) return { ok: false, message: 'Стоп равен текущей цене — сработает сразу; выберите рыночную или лимитную заявку' };
  const where = stopWhere(kind, side);
  if (where === 'above' && !(stop > current)) return { ok: false, message: `Стоп должен быть ${word(where)} текущей цены ${current}` };
  if (where === 'below' && !(stop < current)) return { ok: false, message: `Стоп должен быть ${word(where)} текущей цены ${current}` };
  return { ok: true };
}

export function checkOcoLimit(side: OrderSide, limitPrice: number | null, current: number | null): Check {
  if (limitPrice === null || !Number.isFinite(limitPrice) || limitPrice <= 0) return { ok: false, message: 'Введите цену цели (лимит)' };
  if (current === null) return { ok: false, message: 'Нет текущей цены: дождитесь котировки LIVE' };
  const where = ocoLimitWhere(side);
  if (where === 'above' ? !(limitPrice > current) : !(limitPrice < current)) return { ok: false, message: `Цель OCO должна быть ${word(where)} текущей цены ${current}` };
  return { ok: true };
}

/** Where the stop goes for each side — the phone has separate «Продать» and «Купить» buttons. */
export function stopRuleHint(kind: FormKind, bid: string | null, ask: string | null): string {
  if (kind === 'STOP_LIMIT') return 'Стоп — в любую сторону от цены; после срабатывания выставится лимит.';
  const sellWhere = stopWhere(kind, 'SELL') === 'above' ? 'выше' : 'ниже';
  const buyWhere = stopWhere(kind, 'BUY') === 'above' ? 'выше' : 'ниже';
  if (kind === 'OCO') return `Продажа: цель выше ${bid ?? '—'}, стоп ниже. Покупка: цель ниже ${ask ?? '—'}, стоп выше.`;
  return `Продажа: стоп ${sellWhere} цены продажи ${bid ?? '—'}. Покупка: стоп ${buyWhere} цены покупки ${ask ?? '—'}.`;
}

/** What the trigger watches, in words. */
export function triggerText(kind: FormKind, side: OrderSide, stop: string, current: number | null): string {
  const watched = side === 'SELL' ? 'цена продажи' : 'цена покупки';
  if (kind === 'STOP_LIMIT') {
    const up = current !== null && Number(stop) > current;
    return `Сработает, когда ${watched} ${up ? 'вырастет' : 'упадёт'} до ${stop}.`;
  }
  return `Сработает, когда ${watched} ${stopWhere(kind, side) === 'above' ? 'вырастет' : 'упадёт'} до ${stop}.`;
}

/** Worst price of a triggered STOP_MARKET / TAKE_PROFIT: stop ± slippage, on the tick grid. */
export function slippageBound(side: OrderSide, stop: number, slippagePercent: number, tick: number): number {
  const raw = side === 'BUY' ? stop * (1 + slippagePercent / 100) : stop * (1 - slippagePercent / 100);
  const steps = side === 'BUY' ? Math.ceil(raw / tick - 1e-9) : Math.floor(raw / tick + 1e-9);
  return Number((steps * tick).toFixed(12));
}

/** What the order reserves now: quote with fee for BUY (at the worst price), the coin for SELL. */
export function reserveEstimate(kind: FormKind, side: OrderSide, quantity: number, prices: { stop: number | null; limit: number | null; slippagePercent: number; tick: number; feePercent: number }): number | null {
  if (side === 'SELL') return quantity;
  let at: number | null = null;
  if (kind === 'LIMIT' || kind === 'STOP_LIMIT') at = prices.limit;
  else if (kind === 'STOP_MARKET' || kind === 'TAKE_PROFIT') at = prices.stop === null ? null : slippageBound(side, prices.stop, prices.slippagePercent, prices.tick);
  else if (kind === 'OCO') {
    const bound = prices.stop === null ? null : slippageBound(side, prices.stop, prices.slippagePercent, prices.tick);
    at = bound === null || prices.limit === null ? null : Math.max(bound, prices.limit);
  }
  if (at === null) return null;
  const notional = quantity * at;
  return notional + (notional * prices.feePercent) / 100;
}

export type Built = { kind: 'order'; body: PlaceOrderRequest } | { kind: 'oco'; body: PlaceOcoRequest };

/** The request for the server. */
/** Final release: how long a LIMIT order stays in the book. */
export type Expiry = 'gtc' | '1d' | '7d';
export const EXPIRY_OPTIONS: readonly { value: Expiry; label: string }[] = [
  { value: 'gtc', label: 'До отмены' },
  { value: '1d', label: '1 день' },
  { value: '7d', label: '7 дней' },
];
/** expiresAt for the server (ms), or null for good-till-cancelled. */
export function expiryAt(choice: Expiry, now: number): number | null {
  if (choice === '1d') return now + 86_400_000;
  if (choice === '7d') return now + 7 * 86_400_000;
  return null;
}

export function buildRequest(kind: FormKind, input: { clientOrderId: string; symbol: string; side: OrderSide; quantity: string; limitPrice: string | null; stopPrice: string | null; expiresAt?: number | null }): Built {
  const base = { clientOrderId: input.clientOrderId, symbol: input.symbol, side: input.side, quantity: input.quantity };
  if (kind === 'OCO') return { kind: 'oco', body: { ...base, limitPrice: input.limitPrice ?? '', stopPrice: input.stopPrice ?? '' } };
  const type: OrderType = kind;
  return {
    kind: 'order',
    body: {
      ...base,
      type,
      ...(needsLimit(kind) && input.limitPrice !== null ? { limitPrice: input.limitPrice } : {}),
      ...(needsStop(kind) && input.stopPrice !== null ? { stopPrice: input.stopPrice } : {}),
      ...(kind === 'LIMIT' && typeof input.expiresAt === 'number' ? { expiresAt: input.expiresAt } : {}),
    },
  };
}

/** Short label of an order's type for lists («Стоп-лосс · стоп 59 000 · ждёт»). */
export function orderTypeLabel(order: { type: OrderType; side: OrderSide; stopPrice?: string | null; triggered?: boolean; ocoGroupId?: string | null }): string {
  const name = order.type === 'STOP_MARKET' ? (order.side === 'SELL' ? 'Стоп-лосс' : 'Стоп-маркет') : order.type === 'TAKE_PROFIT' ? 'Тейк-профит' : order.type === 'STOP_LIMIT' ? 'Стоп-лимит' : order.type === 'LIMIT' ? 'Лимит' : 'Рынок';
  const oco = order.ocoGroupId ? 'OCO · ' : '';
  if (order.stopPrice === undefined || order.stopPrice === null) return `${oco}${name}`;
  return `${oco}${name} · стоп ${order.stopPrice}${order.triggered === false ? ' · ждёт' : ' · сработал'}`;
}
