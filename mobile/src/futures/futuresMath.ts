/**
 * Futures simulator (DEMO) — display-only derivations on exact decimals (BigInt, no floats).
 * The server owns every money figure (margin, fee, liquidation price, PnL). Nothing here is sent as money
 * except a stop-loss / take-profit PRICE that the user chose (and the server validates again).
 */
import type { FuturesCloseReason, FuturesLimits, FuturesPosition, FuturesSide } from '../api/contracts';

interface Dec {
  readonly n: bigint;
  readonly s: number;
}

const DEC = /^(-?)(\d+)(?:\.(\d+))?$/;

function parse(text: string | null | undefined): Dec | null {
  if (text === null || text === undefined) return null;
  const m = DEC.exec(text.trim());
  if (m === null) return null;
  const frac = m[3] ?? '';
  const n = BigInt(`${m[2]}${frac}`);
  return { n: m[1] === '-' ? -n : n, s: frac.length };
}

const pow10 = (k: number): bigint => 10n ** BigInt(k);
const rescale = (d: Dec, s: number): bigint => d.n * pow10(s - d.s);

/** num / den rounded half away from zero. den must be non-zero. */
function divRound(num: bigint, den: bigint): bigint {
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const neg = num < 0n;
  const abs = neg ? -num : num;
  const q = (2n * abs + den) / (2n * den);
  return neg ? -q : q;
}

function format(n: bigint, scale: number): string {
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(scale + 1, '0');
  const body = scale === 0 ? digits : `${digits.slice(0, digits.length - scale)}.${digits.slice(digits.length - scale)}`;
  return neg && /[1-9]/.test(body) ? `-${body}` : body;
}

/** (a / b) × 100 with `fraction` digits; null on bad input or b = 0. */
export function ratioPercent(a: string | null, b: string | null, fraction = 2): string | null {
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return null;
  const s = Math.max(x.s, y.s);
  const den = rescale(y, s);
  if (den === 0n) return null;
  return format(divRound(rescale(x, s) * 100n * pow10(fraction), den), fraction);
}

/** Return on margin, %: unrealized (or realized) PnL ÷ margin × 100. */
export function roePercent(pnl: string | null, margin: string | null): string | null {
  return ratioPercent(pnl, margin, 2);
}

/** How far the price is from liquidation, % of the current price. 0 = at or beyond the liquidation price. */
export function liquidationDistancePercent(side: FuturesSide, mark: string | null, liquidation: string | null): string | null {
  const m = parse(mark);
  const l = parse(liquidation);
  if (m === null || l === null || m.n <= 0n) return null;
  const s = Math.max(m.s, l.s);
  const diff = side === 'LONG' ? rescale(m, s) - rescale(l, s) : rescale(l, s) - rescale(m, s);
  if (diff <= 0n) return '0.00';
  return format(divRound(diff * 100n * 100n, rescale(m, s)), 2);
}

/** Price move from the entry as a % of the entry price (sign: price direction), for the position's own gain direction. */
export function roeAtPrice(side: FuturesSide, entry: string, leverage: number, price: string): string | null {
  const e = parse(entry);
  const p = parse(price);
  if (e === null || p === null || e.n <= 0n || leverage < 1) return null;
  const s = Math.max(e.s, p.s);
  const diff = side === 'LONG' ? rescale(p, s) - rescale(e, s) : rescale(e, s) - rescale(p, s);
  return format(divRound(diff * 100n * BigInt(leverage) * 100n, rescale(e, s)), 2);
}

/** Result at a price before fees (display hint; the server's estimate after fees is shown as well). */
export function pnlAtPrice(side: FuturesSide, entry: string, quantity: string, price: string, fraction = 4): string | null {
  const e = parse(entry);
  const p = parse(price);
  const q = parse(quantity);
  if (e === null || p === null || q === null) return null;
  const s = Math.max(e.s, p.s);
  const diff = side === 'LONG' ? rescale(p, s) - rescale(e, s) : rescale(e, s) - rescale(p, s);
  const scale = s + q.s;
  const raw = diff * q.n; // scale s + q.s
  return format(fraction >= scale ? raw * pow10(fraction - scale) : divRound(raw, pow10(scale - fraction)), fraction);
}

export type LevelKind = 'stopLoss' | 'takeProfit';

/** +1 when the level lies above the entry price, −1 below. */
const direction = (side: FuturesSide, kind: LevelKind): 1 | -1 => ((side === 'LONG') === (kind === 'takeProfit') ? 1 : -1);

function toTick(value: bigint, scale: number, tick: string | null): string | null {
  if (value <= 0n) return null;
  const t = tick === null ? null : parse(tick);
  if (t === null || t.n <= 0n) return format(value, scale);
  const s = Math.max(scale, t.s);
  const v = value * pow10(s - scale);
  const ticks = divRound(v, rescale(t, s));
  const out = ticks * rescale(t, s);
  if (out <= 0n) return null;
  return trimZeros(format(out, s));
}

function trimZeros(text: string): string {
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** Level price for a target return on margin (ROE, %): the price moves by ROE ÷ leverage % of the entry. Nearest tick. */
export function priceForRoe(input: { side: FuturesSide; kind: LevelKind; entry: string; leverage: number; roe: string; tick: string | null }): string | null {
  const e = parse(input.entry);
  const r = parse(input.roe);
  if (e === null || r === null || e.n <= 0n || r.n <= 0n || input.leverage < 1) return null;
  const base = 100n * BigInt(input.leverage) * pow10(r.s);
  const num = e.n * (base + BigInt(direction(input.side, input.kind)) * r.n);
  return toTick(divRound(num, base), e.s, input.tick);
}

/** Level price for a target result in USDT (before fees) on `quantity`: entry ± amount ÷ quantity. Nearest tick. */
export function priceForPnl(input: { side: FuturesSide; kind: LevelKind; entry: string; quantity: string; amount: string; tick: string | null }): string | null {
  const e = parse(input.entry);
  const q = parse(input.quantity);
  const a = parse(input.amount);
  if (e === null || q === null || a === null || e.n <= 0n || q.n <= 0n || a.n <= 0n) return null;
  // exact: a/q = (a.n/10^a.s) / (q.n/10^q.s); express at scale `sc`
  const sc = Math.max(e.s, 8);
  const moveAtSc = divRound(a.n * pow10(sc + q.s), q.n * pow10(a.s));
  const total = e.n * pow10(sc - e.s) + BigInt(direction(input.side, input.kind)) * moveAtSc;
  return toTick(total, sc, input.tick);
}

// ---------------------------------------------------------------- risk

export type RiskState = 'none' | 'low' | 'medium' | 'high' | 'critical';

/** The server's levels (<30 low, <60 medium, else high) plus a «critical» band close to 100 % for the warning. */
export function riskState(ratio: string | null): RiskState {
  const r = parse(ratio);
  if (r === null) return 'none';
  const at = (limit: number) => r.n < BigInt(limit) * pow10(r.s);
  if (at(30)) return 'low';
  if (at(60)) return 'medium';
  if (at(85)) return 'high';
  return 'critical';
}

export type LiquidationAlert = 'none' | 'caution' | 'danger';

/** Warning near liquidation: by the risk ratio or by the distance to the liquidation price. */
export function liquidationAlert(ratio: string | null, distance: string | null): LiquidationAlert {
  const state = riskState(ratio);
  const d = parse(distance);
  const near = (limit: number) => d !== null && d.n < BigInt(limit) * pow10(d.s);
  if (state === 'critical' || near(5)) return 'danger';
  if (state === 'high' || near(10)) return 'caution';
  return 'none';
}

export const ALERT_TEXT: Record<Exclude<LiquidationAlert, 'none'>, string> = {
  caution: 'Цена приближается к цене ликвидации. Можно закрыть часть позиции, чтобы снизить риск.',
  danger: 'Очень близко к ликвидации: при достижении цены ликвидации вся маржа позиции списывается.',
};

// ---------------------------------------------------------------- leverage

/** Highest leverage for a pair: the global limit, lower for pairs listed in `maxLeverageByPair`. */
export function leverageMaxFor(limits: Pick<FuturesLimits, 'maxLeverage' | 'maxLeverageByPair'>, symbol: string): number {
  const own = limits.maxLeverageByPair[symbol];
  return own !== undefined && Number.isInteger(own) && own >= 1 ? Math.min(own, limits.maxLeverage) : limits.maxLeverage;
}

export function clampLeverage(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Slider: a 0..1 position along the track → a whole leverage in [min, max]. */
export function leverageFromFraction(fraction: number, min: number, max: number): number {
  const f = Math.max(0, Math.min(1, fraction));
  return clampLeverage(min + f * (max - min), min, max);
}

export function fractionFromLeverage(leverage: number, min: number, max: number): number {
  return max <= min ? 0 : Math.max(0, Math.min(1, (leverage - min) / (max - min)));
}

// ---------------------------------------------------------------- history

export type HistoryReason = 'ALL' | FuturesCloseReason;
export type HistorySide = 'ALL' | FuturesSide;

export function reasonOf(p: Pick<FuturesPosition, 'status' | 'closeReason'>): FuturesCloseReason {
  if (p.status === 'LIQUIDATED') return 'LIQUIDATION';
  return p.closeReason ?? 'USER';
}

export function filterHistory(items: readonly FuturesPosition[], filter: { reason: HistoryReason; side: HistorySide }): FuturesPosition[] {
  return items.filter((p) => (filter.reason === 'ALL' || reasonOf(p) === filter.reason) && (filter.side === 'ALL' || p.side === filter.side));
}

/** Total realized result of the listed positions (exact). */
export function sumDecimal(values: readonly string[], fraction = 4): string {
  let total = 0n;
  for (const v of values) {
    const d = parse(v);
    if (d === null) continue;
    total += d.s <= fraction ? d.n * pow10(fraction - d.s) : divRound(d.n, pow10(d.s - fraction));
  }
  return format(total, fraction);
}

/** A stale / missing quote makes opening impossible (the server answers MARKET_DATA_UNAVAILABLE). */
export function isMarketDataError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'MARKET_DATA_UNAVAILABLE';
}

/** True when no open position has a live price. */
export function pricesStale(positions: readonly Pick<FuturesPosition, 'markPrice'>[]): boolean {
  return positions.length > 0 && positions.every((p) => p.markPrice === null);
}

/** Shallow equality of two positions: a poll that changes nothing must not re-render the card. */
export function samePosition(a: FuturesPosition, b: FuturesPosition): boolean {
  const keys = Object.keys(a) as (keyof FuturesPosition)[];
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => a[k] === b[k]);
}

/** Keeps the previous object for every unchanged position, so memoised cards skip the re-render. */
export function reconcilePositions(previous: readonly FuturesPosition[] | null, next: readonly FuturesPosition[]): FuturesPosition[] {
  if (previous === null) return [...next];
  const byId = new Map(previous.map((p) => [p.positionId, p]));
  return next.map((p) => {
    const old = byId.get(p.positionId);
    return old !== undefined && samePosition(old, p) ? old : p;
  });
}

/** `percent` % of `amount`, rounded down to `fraction` digits (quick margin shares; never above the amount). */
export function shareOf(amount: string | null, percent: number, fraction = 2): string | null {
  const a = parse(amount);
  if (a === null || a.n < 0 || !Number.isInteger(percent) || percent < 0 || percent > 100) return null;
  const scale = Math.max(a.s, fraction);
  const total = (rescale(a, scale) * BigInt(percent)) / 100n;
  return trimZeros(format(total / pow10(scale - fraction), fraction));
}
