import { parseIndependentSpotBook, parseSpotExecutions } from './independentSpot.ts';
import type { IndependentSpotBook } from './independentSpot.ts';
import type { SocketLike } from './marketStream.ts';

export type SpotStreamState =
  | { status: 'connecting' | 'reconnecting' | 'unavailable'; book: null }
  | { status: 'live'; book: IndependentSpotBook };

export interface SpotStreamOptions {
  url: string;
  symbol: string;
  onState: (state: SpotStreamState) => void;
  /** Reload history after a fresh anchor or a committed trade. */
  onHistoryChanged: () => void;
  socketFactory?: (url: string) => SocketLike;
  heartbeatMs?: number;
  timeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function sequence(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(value)) return null;
  const n = BigInt(value);
  return n <= 9223372036854775807n ? n : null;
}

/**
 * One public independent Spot subscription per screen. Never share legacy quote data.
 * Reconnect from a new authoritative snapshot, not a potentially stale HTTP or WS cursor.
 * Book snapshots can be ahead of the event cursor while the server drains batches.
 */
export function subscribeSpotMarket(options: SpotStreamOptions): () => void {
  let stopped = false;
  let socket: SocketLike | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let attempt = 0;
  let cursor: bigint | null = null;
  let bookVersion: bigint | null = null;
  let pendingBookSince: number | null = null;
  let pendingBookVersion: bigint | null = null;
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 25_000;

  function detach() {
    if (watchdog !== null) clearInterval(watchdog);
    watchdog = null;
    const current = socket;
    socket = null;
    if (current) {
      current.onopen = current.onmessage = current.onclose = current.onerror = null;
      try { current.close(); } catch { /* already closed */ }
    }
    cursor = bookVersion = pendingBookVersion = null;
    pendingBookSince = null;
  }

  function recover(terminal = false) {
    if (stopped) return;
    detach();
    options.onState({ status: terminal ? 'unavailable' : 'reconnecting', book: null });
    if (terminal || stopped || retry !== null) return;
    const base = options.reconnectBaseMs ?? 500;
    const cap = Math.min(options.reconnectMaxMs ?? 15_000, base * 2 ** Math.min(attempt++, 10));
    const delay = Math.max(1, Math.floor(cap / 2 + Math.random() * cap / 2));
    retry = setTimeout(() => { retry = null; connect(); }, delay);
  }

  function connect() {
    if (stopped) return;
    let current: SocketLike;
    try {
      current = (options.socketFactory ?? ((url) => new WebSocket(url) as unknown as SocketLike))(options.url);
    } catch { recover(); return; }
    socket = current;
    const startedAt = Date.now();
    let lastPong = startedAt;
    let opened = false;
    const active = () => !stopped && socket === current;
    function send(message: Record<string, unknown>) {
      try { current.send(JSON.stringify(message)); } catch { if (active()) recover(); }
    }
    current.onopen = () => {
      if (!active()) return;
      opened = true;
      send({ op: 'subscribe', channel: 'spot_market', symbol: options.symbol });
    };
    current.onclose = current.onerror = () => { if (active()) recover(); };
    current.onmessage = ({ data }) => {
      if (!active()) return;
      if (typeof data !== 'string' || data.length > 256_000) { recover(); return; }
      let message: Record<string, unknown> | null;
      try { message = record(JSON.parse(data)); } catch { recover(); return; }
      if (!message) { recover(); return; }
      if (message.type === 'pong') {
        if (typeof message.serverTime === 'number' && Number.isSafeInteger(message.serverTime)) lastPong = Date.now();
        return;
      }
      if (message.type === 'error') {
        recover(message.code === 'FEATURE_DISABLED' || message.code === 'UNKNOWN_SYMBOL');
        return;
      }
      if (message.type === 'spot_market_snapshot' || message.type === 'spot_market_book') {
        const book = parseIndependentSpotBook(message.data, options.symbol);
        const version = sequence(book?.sequence);
        if (!book || version === null) { recover(); return; }
        if (message.type === 'spot_market_snapshot') {
          if (cursor !== null) { recover(); return; }
          cursor = bookVersion = version;
          attempt = 0;
          lastPong = Date.now();
          options.onState({ status: 'live', book });
          if (active()) options.onHistoryChanged();
        } else {
          if (cursor === null || bookVersion === null || version < cursor || version < bookVersion) { recover(); return; }
          bookVersion = version;
          if (pendingBookVersion !== null && version >= pendingBookVersion) {
            pendingBookVersion = null;
            pendingBookSince = null;
          }
          options.onState({ status: 'live', book });
        }
        return;
      }
      if (message.type === 'spot_market_event') {
        const event = record(message.data);
        const next = sequence(event?.sequence);
        if (!event || event.symbol !== options.symbol || cursor === null ||
            sequence(message.previousSequence) !== cursor || next !== cursor + 1n ||
            (event.kind !== 'book' && event.kind !== 'trade') ||
            (event.kind === 'trade' && !parseSpotExecutions({ items: [event] }, options.symbol))) {
          recover(); return;
        }
        cursor = next;
        if (event.kind === 'trade') options.onHistoryChanged();
        if (event.kind === 'book' && (bookVersion === null || next > bookVersion)) {
          pendingBookVersion = next;
          pendingBookSince ??= Date.now();
        }
      }
      // hello, status and subscribed do not change the own-market book.
    };
    watchdog = setInterval(() => {
      if (!active()) return;
      const now = Date.now();
      if ((cursor === null && now - startedAt >= timeoutMs) || now - lastPong >= timeoutMs ||
          (pendingBookSince !== null && now - pendingBookSince >= timeoutMs)) {
        recover();
      } else if (opened) send({ op: 'ping' });
    }, heartbeatMs);
  }

  options.onState({ status: 'connecting', book: null });
  connect();
  return () => {
    stopped = true;
    if (retry !== null) clearTimeout(retry);
    retry = null;
    detach();
  };
}
