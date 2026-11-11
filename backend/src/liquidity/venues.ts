/**
 * Phase 12 — external price sources for COMPARISON. Each venue is described by three pure things:
 * how it names a pair, where its public best-bid/ask lives, and how to read the answer. No keys, no
 * private endpoints, GET only (the outgoing allow-list is built from `pathPrefix`).
 *
 * VeltriX never executes on these venues and never shows their prices as its own: DEMO orders fill
 * on the Bybit book with the VeltriX spread, the venues below are a reference.
 */
import { Decimal } from '../common/decimal.ts';

export type VenueId = 'okx' | 'kraken' | 'coinbase';

export interface VenueTop {
  readonly bid: Decimal;
  readonly ask: Decimal;
  /** Time of the quote by the venue's clock, when the venue gives one. */
  readonly exchangeTs: number | null;
}

export type VenueAnswer = { readonly ok: true; readonly top: VenueTop } | { readonly ok: false; readonly reason: string; readonly unsupported: boolean };

export interface Venue {
  readonly id: VenueId;
  readonly name: string;
  readonly defaultBaseUrl: string;
  /** Every request of this venue starts with this path (public market data). */
  readonly pathPrefix: string;
  /** The venue's own name of the pair («BTC-USDT», «XBTUSDT»). */
  symbol(baseAsset: string, quoteAsset: string): string;
  url(baseUrl: string, venueSymbol: string): string;
  parse(status: number, text: string): VenueAnswer;
}

const bad = (reason: string, unsupported = false): VenueAnswer => ({ ok: false, reason, unsupported });

function json(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const record = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A top of book is usable only if both sides are positive numbers and the book is not crossed. */
function top(bidRaw: unknown, askRaw: unknown, exchangeTs: number | null): VenueAnswer {
  const bid = typeof bidRaw === 'string' ? Decimal.tryParse(bidRaw) : null;
  const ask = typeof askRaw === 'string' ? Decimal.tryParse(askRaw) : null;
  if (bid === null || ask === null) return bad('the answer has no bid/ask');
  if (!bid.isPositive() || !ask.isPositive()) return bad('bid/ask is not positive');
  if (ask.lt(bid)) return bad('crossed book (ask below bid)');
  return { ok: true, top: { bid, ask, exchangeTs: exchangeTs !== null && Number.isFinite(exchangeTs) && exchangeTs > 0 ? exchangeTs : null } };
}

/** Kraken keeps the ISO 4217-style codes for a few assets. */
const KRAKEN_ASSET: Record<string, string> = { BTC: 'XBT', DOGE: 'XDG' };

export const VENUES: Record<VenueId, Venue> = {
  okx: {
    id: 'okx',
    name: 'OKX',
    defaultBaseUrl: 'https://www.okx.com',
    pathPrefix: '/api/v5/market/',
    symbol: (base, quote) => `${base}-${quote}`,
    url: (baseUrl, s) => `${baseUrl}/api/v5/market/ticker?instId=${encodeURIComponent(s)}`,
    parse(status, text) {
      const body = record(json(text));
      if (body === null) return bad(`HTTP ${status}, not JSON`);
      if (body.code !== '0') {
        const code = String(body.code ?? status);
        // 51001: the instrument does not exist on OKX.
        return bad(`OKX ${code}: ${String(body.msg ?? '').slice(0, 80)}`, code === '51001');
      }
      const row = Array.isArray(body.data) ? record(body.data[0]) : null;
      if (row === null) return bad('OKX: empty data');
      return top(row.bidPx, row.askPx, Number(row.ts));
    },
  },
  kraken: {
    id: 'kraken',
    name: 'Kraken',
    defaultBaseUrl: 'https://api.kraken.com',
    pathPrefix: '/0/public/',
    symbol: (base, quote) => `${KRAKEN_ASSET[base] ?? base}${KRAKEN_ASSET[quote] ?? quote}`,
    url: (baseUrl, s) => `${baseUrl}/0/public/Ticker?pair=${encodeURIComponent(s)}`,
    parse(status, text) {
      const body = record(json(text));
      if (body === null) return bad(`HTTP ${status}, not JSON`);
      const errors = Array.isArray(body.error) ? body.error.map(String) : [];
      if (errors.length > 0) return bad(`Kraken: ${errors.join('; ').slice(0, 80)}`, errors.some((e) => /Unknown asset pair/i.test(e)));
      // The key is Kraken's canonical pair name, not always the one that was asked: take the only entry.
      const rows = Object.values(record(body.result) ?? {});
      const row = rows.length === 1 ? record(rows[0]) : null;
      if (row === null) return bad('Kraken: empty result');
      // a = [ask price, whole lot volume, lot volume], b = the same for the bid. No time in the answer.
      return top(Array.isArray(row.b) ? row.b[0] : undefined, Array.isArray(row.a) ? row.a[0] : undefined, null);
    },
  },
  coinbase: {
    id: 'coinbase',
    name: 'Coinbase',
    defaultBaseUrl: 'https://api.exchange.coinbase.com',
    pathPrefix: '/products/',
    symbol: (base, quote) => `${base}-${quote}`,
    url: (baseUrl, s) => `${baseUrl}/products/${encodeURIComponent(s)}/ticker`,
    parse(status, text) {
      const body = record(json(text));
      if (body === null) return bad(`HTTP ${status}, not JSON`);
      if (status === 404) return bad(`Coinbase: ${String(body.message ?? 'NotFound').slice(0, 80)}`, true);
      if (status !== 200) return bad(`Coinbase HTTP ${status}: ${String(body.message ?? '').slice(0, 80)}`);
      return top(body.bid, body.ask, typeof body.time === 'string' ? Date.parse(body.time) : null);
    },
  },
};

export const VENUE_IDS = Object.keys(VENUES) as VenueId[];
