/**
 * The adapter's HTTP seam. Production: OutboundHttp (the backend's one HTTP client) with a LIVE-only
 * allow-list. Tests inject a spy to prove that nothing is sent while the gates are closed.
 */
import { OutboundBlockedError, OutboundError, OutboundHttp } from '../../common/outbound-http.ts';
import type { FetchLike, OutboundRule } from '../../common/outbound-http.ts';
import { VenueError } from '../errors.ts';

export interface VenueHttpRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs: number;
}

export interface VenueHttpResponse {
  readonly status: number;
  header(name: string): string | null;
  readonly text: string;
}

export type VenueTransport = (request: VenueHttpRequest) => Promise<VenueHttpResponse>;

/** Exactly the paths the adapter uses; no asset/withdraw/transfer path can be reached through it. */
export const BYBIT_LIVE_PATHS: Readonly<Record<'GET' | 'POST', readonly string[]>> = {
  GET: ['/v5/market/time', '/v5/market/instruments-info', '/v5/order/realtime', '/v5/order/history', '/v5/execution/list', '/v5/account/wallet-balance', '/v5/position/list', '/v5/user/query-api'],
  POST: ['/v5/order/create', '/v5/order/amend', '/v5/order/cancel'],
};

export function bybitLiveRules(restUrl: string): OutboundRule[] {
  const origin = new URL(restUrl).origin;
  return [
    { origin, methods: ['GET'], pathPrefixes: [...BYBIT_LIVE_PATHS.GET] },
    { origin, methods: ['POST'], pathPrefixes: [...BYBIT_LIVE_PATHS.POST] },
  ];
}

export function outboundTransport(rules: readonly OutboundRule[], fetchImpl?: FetchLike): VenueTransport {
  const http = new OutboundHttp({ rules, timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024, ...(fetchImpl ? { fetchImpl } : {}) });
  return async (request) => {
    try {
      const response = await http.request(request.method, request.url, { headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}), timeoutMs: request.timeoutMs });
      return { status: response.status, header: (name) => response.headers.get(name), text: response.text };
    } catch (error) {
      // Blocked by the allow-list: nothing left this process.
      if (error instanceof OutboundBlockedError) throw new VenueError('REJECTED', error.message, { definitive: true });
      if (error instanceof OutboundError && error.kind === 'timeout') throw new VenueError('TIMEOUT', 'Venue request timed out', { definitive: false });
      if (error instanceof OutboundError && error.kind === 'too-large') throw new VenueError('MALFORMED_RESPONSE', 'Venue response too large', { definitive: false });
      throw new VenueError('NETWORK', 'Venue request failed (network)', { definitive: false });
    }
  };
}
