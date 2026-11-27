/**
 * Local imitation of the Bybit V5 PRIVATE REST API and private WebSocket, built only from the documented
 * request/response shapes (docs/live/BYBIT-INTEGRATION-REPORT.md). FOR TESTS ONLY — lives in tests/, never
 * in src/. It verifies every signature exactly as the docs describe, enforces the recv_window rule against
 * its own (optionally skewed) clock, sends rate-limit headers, and can inject the failures the adapter
 * must survive: timeouts, 5xx, 403, retCodes, malformed bodies, dropped sockets, duplicate executions.
 */
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { systemClock } from '../src/common/clock.ts';
import { silentLogger } from '../src/common/logger.ts';
import { WsConnection } from '../src/websocket/ws-connection.ts';
import { acceptUpgrade } from '../src/websocket/ws-protocol.ts';

export type Fault =
  | { kind: 'timeout'; delayMs: number }
  | { kind: 'http'; status: number; body?: string }
  | { kind: 'retCode'; retCode: number; retMsg?: string }
  | { kind: 'malformed' }
  /** Executes the request (e.g. creates the order) and then never answers in time. */
  | { kind: 'applyThenTimeout'; delayMs: number };

export interface MockKey {
  apiKey: string;
  apiSecret: string;
  readOnly: 0 | 1;
  permissions: Record<string, string[]>;
  ips: string[];
  uta: 0 | 1;
}

export interface MockOrder {
  orderId: string;
  orderLinkId: string;
  category: string;
  symbol: string;
  side: 'Buy' | 'Sell';
  orderType: 'Market' | 'Limit';
  price: string;
  qty: string;
  orderStatus: string;
  avgPrice: string;
  cumExecQty: string;
  cumExecValue: string;
  leavesQty: string;
  rejectReason: string;
  triggerPrice: string;
  takeProfit: string;
  stopLoss: string;
  createdTime: string;
  updatedTime: string;
}

export interface MockExecution {
  execId: string;
  orderId: string;
  orderLinkId: string;
  category: string;
  symbol: string;
  side: 'Buy' | 'Sell';
  execPrice: string;
  execQty: string;
  execValue: string;
  execFee: string;
  feeCurrency: string;
  execType: string;
  execTime: string;
  isMaker: boolean;
}

interface Peer {
  conn: WsConnection;
  authed: boolean;
  subscribed: boolean;
}

const dec = (n: number, digits = 8): string => {
  const text = n.toFixed(digits);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
};

export class MockBybitV5 {
  readonly keys = new Map<string, MockKey>();
  readonly orders = new Map<string, MockOrder>();
  /** Spot orderFilter of each order (Order | StopOrder | tpslOrder); listing and cancel need the matching filter. */
  readonly filters = new Map<string, string>();
  /** Raw create bodies (to check what the adapter sent). */
  readonly createBodies: Array<Record<string, unknown>> = [];
  readonly executions: MockExecution[] = [];
  balances: Array<{ coin: string; walletBalance: string; locked: string; equity: string; usdValue: string }> = [{ coin: 'USDT', walletBalance: '1000', locked: '0', equity: '1000', usdValue: '1000' }];
  /** Server clock = local clock + this. */
  serverOffsetMs = 0;
  private filterOk(o: MockOrder, q: URLSearchParams | Record<string, unknown>): boolean {
    if (o.category !== 'spot') return true;
    const wanted = q instanceof URLSearchParams ? (q.get('orderFilter') ?? 'Order') : String(q.orderFilter ?? 'Order');
    return (this.filters.get(o.orderId) ?? 'Order') === wanted;
  }

  /** Requests seen (path + whether the signature was valid). */
  readonly requests: Array<{ method: string; path: string; query: string; body: string; signed: boolean; signatureOk: boolean; headers: Record<string, string> }> = [];
  readonly faults = new Map<string, Fault[]>();
  limitRemaining = 9;
  limit = 10;
  /** While false, WS events are not delivered (simulates messages missed during a disconnect). */
  deliverWs = true;
  readonly peers = new Set<Peer>();
  wsConnections = 0;
  wsAuthFailures = 0;
  private server: Server | null = null;
  private nextOrder = 1_000_000;
  private nextExec = 5_000_000;
  url = '';
  wsUrl = '';

  addKey(key: Partial<MockKey> & { apiKey: string; apiSecret: string }): MockKey {
    const full: MockKey = { readOnly: 0, permissions: { Spot: ['SpotTrade'], Wallet: [], ContractTrade: [], Derivatives: [], Options: [], Exchange: [] }, ips: ['203.0.113.10'], uta: 1, ...key };
    this.keys.set(full.apiKey, full);
    return full;
  }

  fault(path: string, fault: Fault): void {
    const list = this.faults.get(path) ?? [];
    list.push(fault);
    this.faults.set(path, list);
  }

  now(): number {
    return Date.now() + this.serverOffsetMs;
  }

  async start(): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        this.handle(req, res, Buffer.concat(chunks).toString('utf8')).catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
        });
      });
    });
    server.on('upgrade', (req, socket, head) => {
      if (!(req.url ?? '').startsWith('/v5/private')) {
        socket.destroy();
        return;
      }
      if (!acceptUpgrade(req, socket)) return;
      this.wsConnections += 1;
      const peer: Peer = { conn: null as unknown as WsConnection, authed: false, subscribed: false };
      peer.conn = new WsConnection(
        socket,
        { maxMessageBytes: 65_536, maxBufferedBytes: 8 * 1024 * 1024, clock: systemClock, logger: silentLogger, onMessage: (text) => this.onWs(peer, text), onClose: () => this.peers.delete(peer) },
        head,
      );
      this.peers.add(peer);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    const port = (server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${port}`;
    this.wsUrl = `ws://127.0.0.1:${port}/v5/private`;
  }

  async stop(): Promise<void> {
    for (const p of this.peers) p.conn.terminate();
    this.peers.clear();
    const server = this.server;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Closes every private socket (the client must reconnect and resync). */
  dropAll(): void {
    for (const p of this.peers) p.conn.terminate();
    this.peers.clear();
  }

  private send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(text);
  }

  private envelope(result: unknown, retCode = 0, retMsg = 'OK'): unknown {
    return { retCode, retMsg, result, retExtInfo: {}, time: this.now() };
  }

  private limitHeaders(): Record<string, string> {
    return { 'X-Bapi-Limit-Status': String(Math.max(0, this.limitRemaining)), 'X-Bapi-Limit': String(this.limit), 'X-Bapi-Limit-Reset-Timestamp': String(this.now()) };
  }

  private async handle(req: IncomingMessage, res: ServerResponse, body: string): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const query = url.search.slice(1);
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)]));
    const apiKey = headers['x-bapi-api-key'];
    const signed = apiKey !== undefined;
    let signatureOk = false;
    let key: MockKey | undefined;
    if (signed) {
      key = this.keys.get(apiKey);
      const ts = headers['x-bapi-timestamp'] ?? '';
      const recv = headers['x-bapi-recv-window'] ?? '';
      const payload = req.method === 'GET' ? query : body;
      if (key !== undefined) signatureOk = createHmac('sha256', key.apiSecret).update(`${ts}${apiKey}${recv}${payload}`).digest('hex') === headers['x-bapi-sign'];
    }
    this.requests.push({ method: req.method ?? '', path, query, body, signed, signatureOk, headers });

    const queue = this.faults.get(path);
    const fault = queue?.shift();
    if (fault !== undefined) {
      if (fault.kind === 'timeout') {
        await new Promise((r) => setTimeout(r, fault.delayMs));
        if (!res.destroyed) this.send(res, 504, 'gateway timeout');
        return;
      }
      if (fault.kind === 'http') return this.send(res, fault.status, fault.body ?? '', this.limitHeaders());
      if (fault.kind === 'retCode') return this.send(res, 200, this.envelope({}, fault.retCode, fault.retMsg ?? 'error'), fault.retCode === 10006 ? { 'X-Bapi-Limit-Status': '0', 'X-Bapi-Limit': String(this.limit), 'X-Bapi-Limit-Reset-Timestamp': String(this.now() + 300) } : this.limitHeaders());
      if (fault.kind === 'malformed') return this.send(res, 200, { retCode: 0, retMsg: 'OK', result: { list: [{ orderId: 42, orderStatus: 'Nope' }], orderId: 7 } }, this.limitHeaders());
    }

    if (path === '/v5/market/time') return this.send(res, 200, this.envelope({ timeSecond: String(Math.floor(this.now() / 1000)), timeNano: `${this.now()}000000` }));
    if (path === '/v5/market/instruments-info') {
      const symbol = url.searchParams.get('symbol') ?? '';
      if (url.searchParams.get('category') === 'linear') {
        return this.send(res, 200, this.envelope({ category: 'linear', list: symbol === 'BTCUSDT' ? [{ symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', status: 'Trading', lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '1190', maxMktOrderQty: '500', minNotionalValue: '5' }, priceFilter: { tickSize: '0.10', minPrice: '0.10', maxPrice: '1999999.80' } }] : [] }));
      }
      return this.send(res, 200, this.envelope({ category: 'spot', list: symbol === 'BTCUSDT' ? [{ symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', status: 'Trading', lotSizeFilter: { basePrecision: '0.000001', quotePrecision: '0.00000001', minOrderQty: '0.000048', maxOrderQty: '71.73956243', minOrderAmt: '1', maxOrderAmt: '2000000' }, priceFilter: { tickSize: '0.01' } }] : [] }));
    }
    // ---- everything below is private: authenticate like the docs say
    if (!signed || key === undefined) return this.send(res, 200, this.envelope({}, 10003, 'API key is invalid.'));
    if (!signatureOk) return this.send(res, 200, this.envelope({}, 10004, 'error sign!'));
    const ts = Number(headers['x-bapi-timestamp']);
    const recv = Number(headers['x-bapi-recv-window'] ?? '5000');
    const serverTime = this.now();
    if (!(serverTime - recv <= ts && ts < serverTime + 1000)) return this.send(res, 200, this.envelope({}, 10002, 'invalid request, please check your server timestamp or recv_window param'));
    if (this.limitRemaining <= 0) return this.send(res, 200, this.envelope({}, 10006, 'Too many visits!'), { 'X-Bapi-Limit-Status': '0', 'X-Bapi-Limit': String(this.limit), 'X-Bapi-Limit-Reset-Timestamp': String(serverTime + 300) });

    const apply = (): unknown => this.route(path, url.searchParams, body, key as MockKey);
    if (fault?.kind === 'applyThenTimeout') {
      apply();
      await new Promise((r) => setTimeout(r, fault.delayMs));
      if (!res.destroyed) this.send(res, 504, 'gateway timeout');
      return;
    }
    const result = apply();
    if (typeof result === 'object' && result !== null && 'retCode' in (result as object)) return this.send(res, 200, result, this.limitHeaders());
    return this.send(res, 200, this.envelope(result), this.limitHeaders());
  }

  private route(path: string, q: URLSearchParams, body: string, key: MockKey): unknown {
    const json = (): Record<string, unknown> => (body === '' ? {} : (JSON.parse(body) as Record<string, unknown>));
    switch (path) {
      case '/v5/user/query-api':
        return { id: '1', note: 'test', apiKey: key.apiKey, readOnly: key.readOnly, secret: '', permissions: key.permissions, ips: key.ips, type: 1, deadlineDay: 83, expiredAt: '2027-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', unified: 0, uta: key.uta, userID: 1, isMaster: true, parentUid: '0', kycLevel: 'LEVEL_1', kycRegion: 'XX' };
      case '/v5/account/wallet-balance':
        return { list: [{ accountType: 'UNIFIED', totalEquity: '1000', totalWalletBalance: '1000', coin: this.balances.map((b) => ({ ...b, unrealisedPnl: '0', cumRealisedPnl: '0', borrowAmount: '0', spotBorrow: '0' })) }] };
      case '/v5/position/list':
        return { category: q.get('category'), list: [], nextPageCursor: '' };
      case '/v5/order/realtime': {
        const link = q.get('orderLinkId');
        const list = [...this.orders.values()].filter((o) => this.filterOk(o, q) && (link !== null ? o.orderLinkId === link && ['New', 'PartiallyFilled', 'Untriggered'].includes(o.orderStatus) : ['New', 'PartiallyFilled', 'Untriggered'].includes(o.orderStatus)));
        return { category: q.get('category'), list, nextPageCursor: '' };
      }
      case '/v5/order/history': {
        const link = q.get('orderLinkId');
        const list = [...this.orders.values()].filter((o) => this.filterOk(o, q) && (link !== null ? o.orderLinkId === link : true) && !['New', 'PartiallyFilled', 'Untriggered'].includes(o.orderStatus));
        return { category: q.get('category'), list, nextPageCursor: '' };
      }
      case '/v5/execution/list': {
        const start = Number(q.get('startTime') ?? '0');
        const link = q.get('orderLinkId');
        return { category: q.get('category'), list: this.executions.filter((e) => Number(e.execTime) >= start && (link === null || e.orderLinkId === link)), nextPageCursor: '' };
      }
      case '/v5/order/create': {
        const b = json();
        const orderLinkId = String(b.orderLinkId ?? '');
        if ([...this.orders.values()].some((o) => o.orderLinkId === orderLinkId)) return this.envelope({}, 170141, 'Duplicate clientOrderId');
        if (key.readOnly === 1) return this.envelope({}, 10005, 'Permission denied');
        const now = String(this.now());
        this.createBodies.push(b);
        const conditional = b.triggerPrice !== undefined;
        const order: MockOrder = { orderId: String(this.nextOrder++), orderLinkId, category: String(b.category), symbol: String(b.symbol), side: b.side as 'Buy' | 'Sell', orderType: b.orderType as 'Market' | 'Limit', price: String(b.price ?? '0'), qty: String(b.qty), orderStatus: conditional ? 'Untriggered' : 'New', avgPrice: '', cumExecQty: '0', cumExecValue: '0', leavesQty: String(b.qty), rejectReason: 'EC_NoError', triggerPrice: String(b.triggerPrice ?? ''), takeProfit: String(b.takeProfit ?? ''), stopLoss: String(b.stopLoss ?? ''), createdTime: now, updatedTime: now };
        this.orders.set(order.orderId, order);
        if (order.category === 'spot') this.filters.set(order.orderId, String(b.orderFilter ?? 'Order'));
        this.push('order', [order]);
        return { orderId: order.orderId, orderLinkId };
      }
      case '/v5/order/amend': {
        const b = json();
        const order = [...this.orders.values()].find((o) => o.orderLinkId === b.orderLinkId);
        if (order === undefined) return this.envelope({}, 170213, 'Order does not exist.');
        if (!['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus)) return this.envelope({}, 110008, 'The order has been completed or cancelled.');
        if (typeof b.price === 'string') order.price = b.price;
        if (typeof b.triggerPrice === 'string') order.triggerPrice = b.triggerPrice;
        if (typeof b.qty === 'string') {
          order.qty = b.qty;
          order.leavesQty = dec(Number(b.qty) - Number(order.cumExecQty));
        }
        order.updatedTime = String(this.now());
        this.push('order', [order]);
        return { orderId: order.orderId, orderLinkId: order.orderLinkId };
      }
      case '/v5/order/cancel': {
        const b = json();
        const order = [...this.orders.values()].find((o) => o.orderLinkId === b.orderLinkId && this.filterOk(o, b));
        if (order === undefined) return this.envelope({}, 170213, 'Order does not exist.');
        if (!['New', 'PartiallyFilled', 'Untriggered'].includes(order.orderStatus)) return this.envelope({}, 110008, 'The order has been completed or cancelled.');
        order.orderStatus = order.orderStatus === 'Untriggered' ? 'Deactivated' : Number(order.cumExecQty) > 0 ? 'PartiallyFilledCanceled' : 'Cancelled';
        order.leavesQty = '0';
        order.updatedTime = String(this.now() + 1);
        this.push('order', [order]);
        return { orderId: order.orderId, orderLinkId: order.orderLinkId };
      }
      default:
        return this.envelope({}, 10017, 'Route not found');
    }
  }

  /** The trigger price was reached: Untriggered → Triggered → New (same orderId), pushed on the stream. */
  trigger(orderLinkId: string): MockOrder {
    const order = [...this.orders.values()].find((o) => o.orderLinkId === orderLinkId);
    if (order === undefined || order.orderStatus !== 'Untriggered') throw new Error(`mock: ${orderLinkId} is not untriggered`);
    order.orderStatus = 'Triggered';
    order.updatedTime = String(this.now() + 1);
    this.push('order', [{ ...order }]);
    order.orderStatus = 'New';
    order.updatedTime = String(this.now() + 2);
    this.push('order', [{ ...order }]);
    return order;
  }

  /** Fills part of an order: one execution, order update; both pushed on the private stream. */
  fill(orderLinkId: string, qty: string, price: string, options: { duplicateWs?: boolean; fee?: string } = {}): MockExecution {
    const order = [...this.orders.values()].find((o) => o.orderLinkId === orderLinkId);
    if (order === undefined) throw new Error(`mock: no order ${orderLinkId}`);
    const cum = Number(order.cumExecQty) + Number(qty);
    const value = Number(order.cumExecValue) + Number(qty) * Number(price);
    order.cumExecQty = dec(cum);
    order.cumExecValue = dec(value, 6);
    order.avgPrice = dec(value / cum, 6);
    order.leavesQty = dec(Number(order.qty) - cum);
    order.orderStatus = Number(order.leavesQty) <= 0 ? 'Filled' : 'PartiallyFilled';
    order.updatedTime = String(this.now() + this.executions.length + 1);
    const execution: MockExecution = { execId: `e-${this.nextExec++}`, orderId: order.orderId, orderLinkId, category: order.category, symbol: order.symbol, side: order.side, execPrice: price, execQty: qty, execValue: dec(Number(qty) * Number(price), 6), execFee: options.fee ?? dec(Number(qty) * 0.001, 8), feeCurrency: order.side === 'Buy' ? 'BTC' : 'USDT', execType: 'Trade', execTime: String(this.now()), isMaker: order.orderType === 'Limit' };
    this.executions.push(execution);
    this.push('execution', options.duplicateWs ? [execution, execution] : [execution]);
    if (options.duplicateWs) this.push('execution', [execution]);
    this.push('order', [order]);
    return execution;
  }

  push(topic: string, data: unknown[]): void {
    if (!this.deliverWs) return;
    const message = JSON.stringify({ id: `${topic}-${Date.now()}`, topic, creationTime: this.now(), data });
    for (const p of this.peers) if (p.authed && p.subscribed) p.conn.send(message);
  }

  private onWs(peer: Peer, text: string): void {
    let m: { op?: string; args?: unknown[]; req_id?: string };
    try {
      m = JSON.parse(text) as typeof m;
    } catch {
      return;
    }
    if (m.op === 'auth') {
      const [apiKey, expires, signature] = m.args ?? [];
      const key = typeof apiKey === 'string' ? this.keys.get(apiKey) : undefined;
      const ok = key !== undefined && typeof expires === 'number' && expires > this.now() && createHmac('sha256', key.apiSecret).update(`GET/realtime${expires}`).digest('hex') === signature;
      if (!ok) this.wsAuthFailures += 1;
      peer.authed = ok;
      peer.conn.send(JSON.stringify({ success: ok, ret_msg: ok ? '' : 'Params Error', op: 'auth', conn_id: 'mock' }));
      return;
    }
    if (m.op === 'subscribe') {
      peer.subscribed = peer.authed;
      peer.conn.send(JSON.stringify({ success: peer.authed, ret_msg: '', op: 'subscribe', conn_id: 'mock' }));
      return;
    }
    if (m.op === 'ping') peer.conn.send(JSON.stringify({ req_id: m.req_id ?? '', op: 'pong', args: [String(this.now())], conn_id: 'mock' }));
  }
}
