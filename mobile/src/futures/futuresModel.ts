/**
 * Futures simulator (DEMO) — pure helpers of the screen. No React Native imports: tested in Node.
 * Money is only ever shown or passed on as decimal strings; the server does all the arithmetic
 * (the only calculation here is splitting a quantity by a percent, done on integers).
 */
import type { FuturesCloseReason, FuturesPosition, FuturesRisk, FuturesSide } from '../api/contracts';

export const LEVERAGE_PRESETS: readonly number[] = [1, 2, 3, 5, 10, 15, 20];
export const CLOSE_PERCENTS: readonly number[] = [25, 50, 75, 100];

export const RISK_NOTE = 'Демо-режим: средства виртуальные. Плечо увеличивает и результат, и убыток; при достижении цены ликвидации вся маржа позиции списывается. Исход не гарантирован.';

export const SIDE_LABEL: Record<FuturesSide, string> = { LONG: 'Лонг', SHORT: 'Шорт' };
export const STATUS_LABEL: Record<FuturesPosition['status'], string> = { OPEN: 'Открыта', CLOSED: 'Закрыта', LIQUIDATED: 'Ликвидирована' };
export const CLOSE_REASON_LABEL: Record<FuturesCloseReason, string> = { USER: 'закрыта вручную', LIQUIDATION: 'ликвидация', STOP_LOSS: 'сработал стоп-лосс', TAKE_PROFIT: 'сработал тейк-профит' };
export const RISK_LABEL: Record<FuturesRisk, string> = { LOW: 'Низкий риск', MEDIUM: 'Средний риск', HIGH: 'Высокий риск' };

/** The server's `features.futures`; older servers without the field keep the section (as the other flags do). */
export function futuresEnabled(features: { futures?: boolean } | null | undefined): boolean {
  return features?.futures !== false;
}

/** «5x» → 5; anything outside 1..max or not whole → null. */
export function parseLeverage(text: string, max: number): number | null {
  const cleaned = text.trim().replace(/[xх×]$/i, '');
  if (!/^\d{1,2}$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return value >= 1 && value <= max ? value : null;
}

/** Keeps digits and one separator (comma becomes a dot), at most `maxFraction` fraction digits. */
export function sanitizeAmount(text: string, maxFraction = 2): string {
  const normalized = text.replace(',', '.').replace(/[^\d.]/g, '');
  const [int = '', ...rest] = normalized.split('.');
  if (rest.length === 0) return int.replace(/^0+(?=\d)/, '');
  return `${int === '' ? '0' : int.replace(/^0+(?=\d)/, '')}.${rest.join('').slice(0, maxFraction)}`;
}

export function isPositiveAmount(text: string): boolean {
  return /^\d+(\.\d+)?$/.test(text) && /[1-9]/.test(text);
}

/** Compares two non-negative decimal strings exactly (-1, 0, 1). */
export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const [ai = '0', af = ''] = a.split('.');
  const [bi = '0', bf = ''] = b.split('.');
  const n = Math.max(af.length, bf.length);
  const x = BigInt(ai + af.padEnd(n, '0'));
  const y = BigInt(bi + bf.padEnd(n, '0'));
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface OpenFormIssue {
  readonly field: 'margin' | 'leverage' | 'funds';
  readonly message: string;
}

/** What can be said before asking the server (the server stays the judge). */
export function openFormIssue(input: { margin: string; leverage: number | null; available: string | null; maxLeverage: number }): OpenFormIssue | null {
  if (input.leverage === null || input.leverage < 1 || input.leverage > input.maxLeverage) return { field: 'leverage', message: `Плечо — целое число от 1 до ${input.maxLeverage}` };
  if (input.margin === '') return null;
  if (!isPositiveAmount(input.margin)) return { field: 'margin', message: 'Введите сумму маржи числом больше нуля' };
  if (input.available !== null && compareDecimal(input.margin, input.available) > 0) return { field: 'funds', message: 'Маржа больше свободных виртуальных средств' };
  return null;
}

/** A request key the server accepts (8–64 of letters, digits, _ and -). One per user action. */
export function newRequestId(prefix: 'open' | 'close' | 'protect', random: () => number = Math.random, now: () => number = Date.now): string {
  const noise = Array.from({ length: 3 }, () => Math.floor(random() * 36 ** 4).toString(36).padStart(4, '0')).join('');
  return `${prefix}-${now().toString(36)}-${noise}`;
}

function scaleOf(text: string): number {
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

/**
 * The quantity to close for «N % of the position», rounded down to the quantity step.
 * null = the whole position (100 %, or when the share would be zero / leave dust below `minQuantity`).
 */
export function quantityForPercent(quantity: string, percent: number, step: string, minQuantity: string): string | null {
  if (!Number.isInteger(percent) || percent <= 0 || percent >= 100) return null;
  if (!/^\d+(\.\d+)?$/.test(quantity) || !/^\d+(\.\d+)?$/.test(step) || !/^\d+(\.\d+)?$/.test(minQuantity)) return null;
  const scale = Math.max(scaleOf(quantity), scaleOf(step), scaleOf(minQuantity));
  const toInt = (v: string) => {
    const [i = '0', f = ''] = v.split('.');
    return BigInt(i + f.padEnd(scale, '0'));
  };
  const total = toInt(quantity);
  const stepInt = toInt(step);
  if (stepInt === 0n) return null;
  const part = ((total * BigInt(percent)) / 100n / stepInt) * stepInt;
  const rest = total - part;
  const min = toInt(minQuantity);
  if (part < min || rest < min) return null;
  const digits = part.toString().padStart(scale + 1, '0');
  const text = scale === 0 ? digits : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** Appends a page to the list without repeating a position that is already there. */
export function mergePage(current: readonly FuturesPosition[], next: readonly FuturesPosition[]): FuturesPosition[] {
  const seen = new Set(current.map((p) => p.positionId));
  return [...current, ...next.filter((p) => !seen.has(p.positionId))];
}

/** Share of the way from entry to liquidation, 0–100, for the risk bar (the server's maintenance/equity ratio). */
export function riskBarPercent(ratio: string | null): number {
  if (ratio === null || !/^\d+(\.\d+)?$/.test(ratio)) return 0;
  return Math.max(0, Math.min(100, Math.round(Number(ratio))));
}

export function closeSummary(r: { liquidated: boolean; closedQuantity: string; pnl: string; closeReason?: FuturesCloseReason | null }, base: string): string {
  if (r.closeReason === 'STOP_LOSS' || r.closeReason === 'TAKE_PROFIT') return `${r.closeReason === 'STOP_LOSS' ? 'Сработал стоп-лосс' : 'Сработал тейк-профит'}: закрыто ${r.closedQuantity} ${base} (демо).`;
  if (r.liquidated) return `Позиция ликвидирована: маржа списана (демо). Закрыто ${r.closedQuantity} ${base}.`;
  return `Закрыто ${r.closedQuantity} ${base}. Результат: ${r.pnl.startsWith('-') ? '−' + r.pnl.slice(1) : r.pnl} USDT (демо).`;
}

/** The entry (profile menu, side navigation): shown while the flag is on, or while closing positions is still needed. */
export function futuresEntryVisible(flagOn: boolean, openPositions: number): boolean {
  return flagOn || openPositions > 0;
}

export interface ProtectionIssue {
  readonly field: 'stopLoss' | 'takeProfit';
  readonly message: string;
}

/**
 * A quick local check of a stop loss / take profit against the prices the server sent (the server stays the judge and
 * also checks the tick grid): LONG — liquidation < stop loss < mark < take profit; SHORT — the mirror image.
 * Empty text means «not set». Without a mark price nothing can be said.
 */
export function protectionIssue(input: { side: FuturesSide; stopLoss: string; takeProfit: string; mark: string | null; liquidation: string | null }): ProtectionIssue | null {
  const { side, stopLoss, takeProfit, mark, liquidation } = input;
  const long = side === 'LONG';
  if (stopLoss !== '') {
    if (!isPositiveAmount(stopLoss)) return { field: 'stopLoss', message: 'Стоп-лосс — число больше нуля' };
    if (mark !== null && compareDecimal(stopLoss, mark) !== (long ? -1 : 1)) return { field: 'stopLoss', message: long ? 'Стоп-лосс лонга должен быть ниже текущей цены' : 'Стоп-лосс шорта должен быть выше текущей цены' };
    if (liquidation !== null && compareDecimal(stopLoss, liquidation) !== (long ? 1 : -1)) return { field: 'stopLoss', message: long ? 'Стоп-лосс должен быть выше цены ликвидации' : 'Стоп-лосс должен быть ниже цены ликвидации' };
  }
  if (takeProfit !== '') {
    if (!isPositiveAmount(takeProfit)) return { field: 'takeProfit', message: 'Тейк-профит — число больше нуля' };
    if (mark !== null && compareDecimal(takeProfit, mark) !== (long ? 1 : -1)) return { field: 'takeProfit', message: long ? 'Тейк-профит лонга должен быть выше текущей цены' : 'Тейк-профит шорта должен быть ниже текущей цены' };
  }
  return null;
}

/** «+12,3 USDT» → the estimate line shown next to a level; null estimate = nothing to show. */
export function levelEstimate(label: string, pnl: string | null): string | null {
  if (pnl === null) return null;
  return `${label}: ${pnl.startsWith('-') ? '−' + pnl.slice(1) : pnl} USDT после комиссии`;
}
