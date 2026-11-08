/**
 * Formatting of decimal strings from the VeltriX API («60060.51»). Values are only displayed here,
 * never computed in floating point (except the «≈» hint under the quantity field).
 * No React Native imports: tested in Node.
 */

const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * «60060.51» → «60 060,51» (house style: no-break space between thousands, comma before the
 * fraction, like the rest of the app). Неверная строка → «—». Округление вниз до maxFraction знаков.
 */
export function formatDecimal(value: string | null | undefined, maxFraction = 8, minFraction = 0): string {
  if (value === null || value === undefined || !DECIMAL_RE.test(value)) return '—';
  const negative = value.startsWith('-');
  const body = negative ? value.slice(1) : value;
  const [intPart = '0', fracPart = ''] = body.split('.');
  let fraction = fracPart.slice(0, maxFraction).replace(/0+$/, '');
  if (fraction.length < minFraction) fraction = fraction.padEnd(minFraction, '0');
  const grouped = intPart.replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
  const isZero = /^0*$/.test(intPart) && /^0*$/.test(fraction);
  return `${negative && !isZero ? '−' : ''}${grouped}${fraction.length > 0 ? `,${fraction}` : ''}`;
}

/** Цена в USDT с двумя знаками: «60 060,51 USDT». */
export function formatUsdt(value: string | null | undefined, maxFraction = 2): string {
  const text = formatDecimal(value, maxFraction, Math.min(2, maxFraction));
  return text === '—' ? text : `${text} USDT`;
}

export function formatAsset(value: string | null | undefined, asset: string, maxFraction = 8): string {
  const text = formatDecimal(value, maxFraction);
  return text === '—' ? text : `${text} ${asset}`;
}

/** Signed amount for P&L: «+18,06», «−18,06», «0,00». */
export function formatSigned(value: string | null | undefined, maxFraction = 2): string {
  const text = formatDecimal(value, maxFraction, Math.min(2, maxFraction));
  if (text === '—' || text.startsWith('−') || /^0(,0+)?$/.test(text)) return text;
  return `+${text}`;
}

/** Signed percent: «+1,25 %». */
export function formatSignedPercent(value: string | null | undefined): string {
  const text = formatSigned(value, 2);
  return text === '—' ? text : `${text}\u00A0%`;
}

/** -1, 0 or 1 for colouring P&L. */
export function signOf(value: string | null | undefined): -1 | 0 | 1 {
  if (value === null || value === undefined || !DECIMAL_RE.test(value)) return 0;
  if (/^-?0*(\.0*)?$/.test(value)) return 0;
  return value.startsWith('-') ? -1 : 1;
}

const DATE_TIME = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/** «4 нояб., 21:05». */
export function formatDateTime(ms: number | null | undefined): string {
  return ms === null || ms === undefined || !Number.isFinite(ms) ? '—' : DATE_TIME.format(new Date(ms));
}

/** «0.1» → «0,1 %». */
export function formatPercentString(value: string | null | undefined): string {
  const text = formatDecimal(value, 4);
  return text === '—' ? text : `${text}\u00A0%`;
}

/** Возраст данных для подписи «обновлено N с назад». */
export function formatAge(ageMs: number | null | undefined): string {
  if (ageMs === null || ageMs === undefined || !Number.isFinite(ageMs) || ageMs < 0) return '—';
  if (ageMs < 1_000) return 'только что';
  if (ageMs < 60_000) return `${Math.floor(ageMs / 1_000)} с назад`;
  return `${Math.floor(ageMs / 60_000)} мин назад`;
}

export type QuantityCheck =
  | { readonly ok: true; readonly quantity: string }
  | { readonly ok: false; readonly message: string };

function fractionDigits(step: string): number {
  const dot = step.indexOf('.');
  return dot === -1 ? 0 : step.length - dot - 1;
}

function toScaled(value: string, digits: number): bigint {
  const [i = '0', f = ''] = value.split('.');
  return BigInt(i + f.padEnd(digits, '0').slice(0, digits));
}

/**
 * Checks the quantity typed by the user before sending, against the pair's step and minimum.
 * The server validates again; this only gives a clear message. Both «0,5» and «0.5» are accepted;
 * the result is the API form with a point («0.5»).
 */
export function checkQuantityInput(raw: string, step: string, minQuantity: string, asset = 'BTC'): QuantityCheck {
  const text = raw.trim().replace(',', '.');
  if (text === '') return { ok: false, message: `Введите количество ${asset}` };
  if (!/^\d+(?:\.\d+)?$/.test(text)) return { ok: false, message: 'Только цифры и одна запятая, например 0,001' };
  const digits = fractionDigits(step);
  const fraction = text.includes('.') ? (text.split('.')[1] ?? '') : '';
  if (fraction.replace(/0+$/, '').length > digits) return { ok: false, message: digits === 0 ? 'Только целое количество' : `Не больше ${digits} знаков после запятой` };
  const quantity = toScaled(text, digits);
  if (quantity <= 0n) return { ok: false, message: 'Количество должно быть больше нуля' };
  if (quantity < toScaled(minQuantity, digits)) return { ok: false, message: `Минимум ${formatDecimal(minQuantity)} ${asset}` };
  const normalized = text.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return { ok: true, quantity: normalized };
}

export type PriceCheck = { ok: true; price: string } | { ok: false; message: string };

/**
 * Checks a limit price typed by the user: a positive decimal on the pair's tick grid (Phase 5).
 * Exact (BigInt), so «59000.01» on a 0.01 tick is never rejected by a rounding error.
 */
export function checkPriceInput(raw: string, tickSize: string, quoteAsset = 'USDT'): PriceCheck {
  const text = raw.trim().replace(/\s/g, '').replace(',', '.');
  if (text === '') return { ok: false, message: `Введите цену в ${quoteAsset}` };
  if (!/^\d+(?:\.\d+)?$/.test(text)) return { ok: false, message: 'Только цифры и одна запятая, например 59 000,5' };
  if (!DECIMAL_RE.test(tickSize)) return { ok: false, message: 'Шаг цены пары неизвестен' };
  const digits = Math.max(fractionDigits(tickSize), fractionDigits(text));
  const price = toScaled(text, digits);
  const tick = toScaled(tickSize, digits);
  if (price <= 0n) return { ok: false, message: 'Цена должна быть больше нуля' };
  if (tick > 0n && price % tick !== 0n) return { ok: false, message: `Цена должна быть кратна шагу ${formatDecimal(tickSize)}` };
  const normalized = text.replace(/^0+(?=\d)/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return { ok: true, price: normalized };
}

/**
 * What a limit BUY reserves, as the server computes it: quantity × price + fee (display only).
 * SELL reserves the coins themselves, so its reserve is the quantity.
 */
export function limitReserve(side: 'BUY' | 'SELL', quantity: string, price: string, feePercent: string): string | null {
  if (side === 'SELL') return quantity;
  const notional = Number(quantity) * Number(price);
  const fee = Number(feePercent);
  if (!Number.isFinite(notional) || !Number.isFinite(fee)) return null;
  // Same rounding as the server: up, to 8 digits; trailing zeros dropped (display only).
  const total = Math.ceil(notional * (1 + fee / 100) * 1e8 - 1e-6) / 1e8;
  return total.toFixed(8).replace(/\.?0+$/, '');
}

/** Exact a − b of two decimal strings («60060.51» − «59940» = «120.51»), without floating point. */
export function decimalDifference(a: string, b: string): string | null {
  if (!DECIMAL_RE.test(a) || !DECIMAL_RE.test(b)) return null;
  const digits = Math.max(fractionDigits(a), fractionDigits(b));
  const scaled = (v: string) => (v.startsWith('-') ? -toScaled(v.slice(1), digits) : toScaled(v, digits));
  const diff = scaled(a) - scaled(b);
  const negative = diff < 0n;
  const text = (negative ? -diff : diff).toString().padStart(digits + 1, '0');
  const body = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  return `${negative ? '-' : ''}${body}`;
}

/** Примерная стоимость для подсказки под полем ввода. Только для показа, не для расчётов. */
export function estimateNotional(quantity: string, price: string): string | null {
  const q = Number(quantity);
  const p = Number(price);
  if (!Number.isFinite(q) || !Number.isFinite(p)) return null;
  return (q * p).toFixed(2);
}
