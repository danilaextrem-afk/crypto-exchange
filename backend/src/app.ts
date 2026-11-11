import { buildAssistantContext, topicsOf } from './ai/assistant-context.ts';
import type { AssistantRequestContext } from './ai/assistant-context.ts';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { AccountsService } from './accounts/accounts-service.ts';
import { AiService } from './ai/ai-service.ts';
import { createAiProvider } from './ai/provider.ts';
import { createEmailSender, RESEND_URL } from './accounts/email-sender.ts';
import { AuditLog } from './security/audit-log.ts';
import { ServerSecrets } from './security/server-secrets.ts';
import { WatchlistService } from './watchlist/watchlist-service.ts';
import { CandleService } from './market-data/candles.ts';
import { StaticSite } from './api/static-site.ts';
import { backupDatabase } from './ops/backup.ts';
import { GithubReleaseStore, RemoteBackup, remoteBackupRules } from './ops/remote-backup.ts';
import type { SnapshotStore } from './ops/remote-backup.ts';
import { MarketStatsService } from './market-data/market-stats.ts';
import type { AiProvider } from './ai/provider.ts';
import { SupportService } from './ai/support-service.ts';
import { AlertMonitor, AlertsService } from './alerts/alerts-service.ts';
import { createHttpHandler } from './api/http-api.ts';
import { systemClock } from './common/clock.ts';
import type { Clock } from './common/clock.ts';
import { createLogger } from './common/logger.ts';
import type { Logger } from './common/logger.ts';
import { OutboundHttp } from './common/outbound-http.ts';
import { formatAmountRu } from './common/text-format.ts';
import type { FetchLike, OutboundRule } from './common/outbound-http.ts';
import { toSafeSummary } from './config/config.ts';
import type { AppConfig } from './config/config.ts';
import type { DemoOrder } from './contracts/api-types.ts';
import { openDatabase } from './db/database.ts';
import type { Database } from './db/database.ts';
import { DemoLedger } from './demo-trading/demo-ledger.ts';
import type { WebSocketFactory } from './market-data/bybit-feed.ts';
import { CoinGeckoGateway } from './market-data/coingecko-gateway.ts';
import { MarketHub } from './market-data/market-hub.ts';
import { NotificationsService } from './notifications/notifications-service.ts';
import { ReconciliationService } from './accounting/reconciliation.ts';
import { SystemLedger } from './accounting/system-ledger.ts';
import { LiquidityAggregator } from './liquidity/aggregator.ts';
import { VENUES } from './liquidity/venues.ts';
import { loadIntelligence, pairIntelligence } from './market-data/intelligence.ts';
import { MarketMoveWatcher } from './market-data/market-move-watcher.ts';
import { JournalService } from './journal/journal-service.ts';
import { PortfolioService } from './portfolio/portfolio-service.ts';
import { WsApiServer } from './websocket/ws-api-server.ts';

export interface AppDeps {
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly wsFactory?: WebSocketFactory;
  readonly idFactory?: () => string;
  /** Replaces global fetch for every outgoing request (tests point it at local imitations). */
  readonly fetchImpl?: FetchLike;
  /** Overrides the provider built from AI_PROVIDER (tests use a fake). */
  readonly aiProvider?: AiProvider | null;
  /** Overrides the off-site snapshot store built from REMOTE_BACKUP (tests use an in-memory one). */
  readonly snapshotStore?: SnapshotStore;
}

export interface App {
  readonly server: Server;
  readonly db: Database;
  readonly hub: MarketHub;
  readonly accounts: AccountsService;
  readonly ledger: DemoLedger;
  readonly portfolio: PortfolioService;
  readonly notifications: NotificationsService;
  readonly alerts: AlertsService;
  readonly alertMonitor: AlertMonitor;
  readonly gateway: CoinGeckoGateway;
  readonly ai: AiService;
  readonly audit: AuditLog;
  readonly watchlist: WatchlistService;
  readonly support: SupportService;
  readonly wsApi: WsApiServer;
  /** Phase 12: reference price venues and the price check. */
  readonly liquidity: LiquidityAggregator;
  /** Phase 12: the check that the DEMO books balance. */
  readonly reconciliation: ReconciliationService;
  /** Off-site snapshots (REMOTE_BACKUP=github), or null when off. */
  readonly remoteBackup: RemoteBackup | null;
  /** Starts market feeds, background jobs and the HTTP/WebSocket server. Resolves with the bound port. */
  start(): Promise<{ port: number; host: string }>;
  stop(): Promise<void>;
}

/** Allow-list of outgoing requests: public market data GETs, plus the AI provider and support webhook if configured. */
export function outboundRules(config: AppConfig): OutboundRule[] {
  const rules: OutboundRule[] = [
    { origin: config.markets.restUrl, methods: ['GET'], pathPrefixes: ['/v5/market/'] },
    { origin: config.coingecko.baseUrl, methods: ['GET'], pathPrefixes: [`${new URL(config.coingecko.baseUrl).pathname.replace(/\/+$/, '')}/`] },
  ];
  if (config.ai.provider === 'anthropic') rules.push({ origin: new URL(config.ai.baseUrl).origin, methods: ['POST'], pathPrefixes: [`${new URL(config.ai.baseUrl).pathname.replace(/\/+$/, '')}/v1/messages`] });
  if (config.ai.provider === 'openai_compatible') rules.push({ origin: new URL(config.ai.baseUrl).origin, methods: ['POST'], pathPrefixes: [`${new URL(config.ai.baseUrl).pathname.replace(/\/+$/, '')}/chat/completions`] });
  if (config.support.webhookUrl !== undefined) {
    const hook = new URL(config.support.webhookUrl);
    rules.push({ origin: hook.origin, methods: ['POST'], pathPrefixes: [hook.pathname] });
  }
  // Phase 12: reference price venues — GET on their public market data only, no keys.
  for (const id of config.liquidity.sources) rules.push({ origin: new URL(config.liquidity.baseUrls[id]).origin, methods: ['GET'], pathPrefixes: [VENUES[id].pathPrefix] });
  rules.push(...remoteBackupRules(config.remoteBackup));
  if (config.email.provider === 'resend') rules.push({ origin: new URL(RESEND_URL).origin, methods: ['POST'], pathPrefixes: [new URL(RESEND_URL).pathname] });
  if (config.email.provider === 'webhook' && config.email.webhookUrl !== undefined) {
    const relay = new URL(config.email.webhookUrl);
    rules.push({ origin: relay.origin, methods: ['POST'], pathPrefixes: [relay.pathname] });
  }
  return rules;
}


/** The off-site snapshot service for this configuration, or null when REMOTE_BACKUP=off. */
export function createRemoteBackup(config: AppConfig, logger: Logger, http: OutboundHttp, store?: SnapshotStore): RemoteBackup | null {
  const rb = config.remoteBackup;
  if (rb.provider === 'off' || rb.key === undefined) return null;
  const snapshots = store ?? (rb.repo !== undefined && rb.token !== undefined ? new GithubReleaseStore({ http, repo: rb.repo, token: rb.token, tag: rb.tag }) : null);
  if (snapshots === null) return null;
  return new RemoteBackup({ store: snapshots, key: rb.key, databasePath: config.databasePath, keep: rb.keep, logger });
}

/**
 * Runs BEFORE createApp: on hosting without a persistent disk the database file is gone after a
 * restart, so the newest off-site snapshot is put back first. Throws (the server must not start
 * empty) when snapshots exist but none can be restored.
 */
export async function prepareDatabase(config: AppConfig, deps: Pick<AppDeps, 'logger' | 'fetchImpl' | 'snapshotStore'> = {}): Promise<void> {
  const logger = deps.logger ?? createLogger({ level: config.logLevel });
  const http = new OutboundHttp({ rules: remoteBackupRules(config.remoteBackup), timeoutMs: 30_000, maxBytes: 5 * 1024 * 1024, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  await createRemoteBackup(config, logger, http, deps.snapshotStore)?.restoreIfMissing();
}

/** Wires every module together. Nothing here talks to an exchange's trading API. */
export function createApp(config: AppConfig, deps: AppDeps = {}): App {
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger({ level: config.logLevel });
  const ids = deps.idFactory ? { idFactory: deps.idFactory } : {};
  const http = new OutboundHttp({ rules: outboundRules(config), timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  const db = openDatabase(config.databasePath);
  const remoteBackup = createRemoteBackup(config, logger, http, deps.snapshotStore);

  const hub = new MarketHub({ config, clock, logger, http, ...(deps.wsFactory ? { wsFactory: deps.wsFactory } : {}) });
  const notifications = new NotificationsService({ db, clock, ...ids });
  const secrets = new ServerSecrets(db);
  const audit = new AuditLog({ db, clock, secrets });
  // Phase 12: reference venues next to the execution feed (comparison and quality control only).
  const liquidity = new LiquidityAggregator({
    config: config.liquidity,
    pairs: hub.pairs.map((p) => ({ config: p.config, market: p.market })),
    http,
    clock,
    logger: logger.child({ component: 'liquidity' }),
    executionName: config.markets.dataMode === 'simulated' ? 'Имитация Bybit' : 'Bybit',
  });
  // Phase 12: the system side of every posting, and the check that the books balance.
  const accounting = new SystemLedger({ db, clock, logger: logger.child({ component: 'accounting' }) });
  let lastBooksOk = true;
  const reconciliation = new ReconciliationService({
    db,
    system: accounting,
    clock,
    logger: logger.child({ component: 'reconciliation' }),
    onReport: (report) => {
      // One audit row when the books stop balancing (not one per run while they stay broken).
      if (!report.ok && lastBooksOk) audit.record('accounting.mismatch', { details: { assets: report.assets.filter((a) => !a.ok).length, users: report.users.mismatched, system: report.systemMismatches.length } });
      lastBooksOk = report.ok;
    },
  });
  liquidity.onQuality.subscribe((change) => audit.record('liquidity.quality', { details: { symbol: change.symbol, from: change.from, to: change.to, deviation: change.deviationPercent } }));
  const accountsLog = logger.child({ component: 'accounts' });
  const accounts = new AccountsService({
    db,
    config: config.auth,
    clock,
    logger: accountsLog,
    ...ids,
    security: { email: config.email, sender: createEmailSender(config.email, http, accountsLog), secrets, audit },
  });
  const ledger = new DemoLedger({ db, config: config.demo, quoteAsset: config.markets.quoteAsset, pairs: hub, clock, logger: logger.child({ component: 'demo-trading' }), accounting, ...ids });
  const marks = {
    quoteFor: (asset: string) => {
      const pair = hub.pairs.find((p) => p.config.baseAsset === asset);
      return pair === undefined ? undefined : { symbol: pair.symbol, quotes: pair.quotes };
    },
    coinIdFor: (asset: string) => hub.pairs.find((p) => p.config.baseAsset === asset)?.config.coinId ?? null,
  };
  const portfolio = new PortfolioService({ ledger, marks, config: config.demo, quoteAsset: config.markets.quoteAsset, db, clock });
  const journal = new JournalService({ db, clock, events: (userId) => portfolio.events(userId), precision: config.demo.quotePrecision });
  const gateway = new CoinGeckoGateway({ config: config.coingecko, http, clock, logger: logger.child({ component: 'coingecko' }) });
  const alerts = new AlertsService({ db, config: config.alerts, clock, notifications, ...ids });
  const watchlist = new WatchlistService({ db, clock });
  const marketStats = new MarketStatsService({ http, restUrl: config.markets.restUrl, clock, logger: logger.child({ component: 'market-stats' }), source: config.markets.dataMode === 'simulated' ? 'simulated' : 'bybit' });
  const candles = new CandleService({ http, restUrl: config.markets.restUrl, clock, logger: logger.child({ component: 'candles' }), source: config.markets.dataMode === 'simulated' ? 'simulated' : 'bybit' });
  const marketMoves = new MarketMoveWatcher({
    db,
    notifications,
    clock,
    logger: logger.child({ component: 'market-moves' }),
    load: () => loadIntelligence(hub.symbols(), { source: config.markets.dataMode === 'simulated' ? 'simulated' : 'bybit', candles: (s) => candles.get(s, '1h'), ticker: (s) => marketStats.ticker(s) }, clock.now()),
  });
  const alertMonitor = new AlertMonitor({ alerts, gateway, clock, logger: logger.child({ component: 'alerts' }), intervalMs: config.alerts.checkIntervalMs });
  const provider = deps.aiProvider !== undefined ? deps.aiProvider : createAiProvider(config.ai, http, clock);
  const ai = new AiService({
    db,
    config: config.ai,
    provider,
    clock,
    logger: logger.child({ component: 'ai' }),
    assistantContext: (userId, question, request) => assistantContext(userId, question, request),
    prepareContext: async (request, question) => {
      // Fresh 24h statistics (and candles of the chart the user is looking at) before the answer.
      const topics = topicsOf(question);
      const all = hub.pairs.map((p) => p.symbol);
      const pairs = request.symbol !== undefined && hub.pairs.some((p) => p.symbol === request.symbol) && !topics.has('market') ? [request.symbol] : all;
      await Promise.allSettled([
        ...pairs.map((symbol) => marketStats.ticker(symbol)),
        ...(request.symbol !== undefined && request.interval !== undefined && hub.pairs.some((p) => p.symbol === request.symbol) ? [candles.get(request.symbol, request.interval)] : []),
        // Phase 11: a market overview needs the hourly candles of every pair (cached, one request each).
        ...(topics.has('market') ? all.map((symbol) => candles.get(symbol, '1h')) : []),
      ]);
    },
    canUseAi: (userId) => accounts.canUseAi(userId),
    onBlocked: (userId) => audit.record('ai.blocked_unverified', { userId }),
    ...ids,
  });
  const support = new SupportService({ db, config: config.support, http, clock, logger: logger.child({ component: 'support' }), ...ids });

  accounts.setHooks({
    // Phase 12: a deleted account returns its DEMO funds to the system side, so the books still balance.
    onBeforeDelete: (userId) => ledger.burnFunds(userId),
    onUserCreated: (userId) => {
      ledger.ensureAccount(userId);
      notifications.create(userId, {
        kind: 'system',
        title: 'Добро пожаловать в VeltriX',
        body: `На демо-счёт зачислено ${formatAmountRu(config.demo.initialQuoteBalance.toString())} ${config.markets.quoteAsset}. Все сделки — DEMO: реальные деньги не используются.`,
      });
    },
    onPasswordChanged: (userId) => {
      notifications.create(userId, {
        kind: 'security',
        title: 'Пароль изменён',
        body: 'Пароль аккаунта изменён, сеансы на других устройствах завершены. Если это были не вы, смените пароль и выйдите на всех устройствах.',
      });
    },
  });
  ledger.setEvents({
    onOrderExecuted: (userId: string, order: DemoOrder) => {
      if (order.status === 'REJECTED' || !accounts.getSettings(userId).notifyOrderFills) return;
      const action = order.side === 'BUY' ? 'покупка' : 'продажа';
      notifications.create(userId, {
        kind: 'order_filled',
        title: `DEMO: ${action} ${order.baseAsset} ${order.status === 'FILLED' ? 'исполнена' : 'исполнена частично'}`,
        body: `${formatAmountRu(order.filledQuantity, 8)} ${order.baseAsset} по средней цене ${formatAmountRu(order.averagePrice)} ${order.quoteAsset}, комиссия ${formatAmountRu(order.fee, 4)} ${order.quoteAsset}.`,
        data: { orderId: order.orderId, symbol: order.symbol },
      });
    },
    onOrderTriggered: (userId: string, order: DemoOrder) => {
      if (!accounts.getSettings(userId).notifyOrderFills) return;
      const kind = order.type === 'TAKE_PROFIT' ? 'тейк-профит' : order.type === 'STOP_LIMIT' ? 'стоп-лимит' : 'стоп-заявка';
      notifications.create(userId, {
        kind: 'order_filled',
        title: `DEMO: ${kind} ${order.baseAsset} сработала`,
        body: `Цена достигла ${formatAmountRu(order.stopPrice ?? '0')} ${order.quoteAsset}. Заявка исполняется не хуже ${formatAmountRu(order.limitPrice ?? '0')} ${order.quoteAsset}.`,
        data: { orderId: order.orderId, symbol: order.symbol },
      });
    },
  });

  /** Numbers only: no e-mail, name or ids reach the AI provider; only what the question needs (Phase 9). */
  function assistantContext(userId: string, question: string, request: AssistantRequestContext): string {
    return buildAssistantContext(question, request, {
      now: clock.now(),
      pairs: hub.pairs.map((p) => p.symbol),
      staleAfterMs: config.market.staleAfterMs,
      quote: (symbol) => {
        const result = hub.pairs.find((p) => p.symbol === symbol)?.quotes.getQuote();
        // The quote service refuses stale books: a quote it returns is live.
        return result !== undefined && result.ok ? { symbol, ask: result.quote.ask.toString(), bid: result.quote.bid.toString(), ageMs: 0 } : { symbol, ask: null, bid: null, ageMs: null };
      },
      day: (symbol) => {
        const d = marketStats.peekTicker(symbol);
        return d === null ? null : { lastPrice: d.lastPrice, changePercent24h: d.changePercent24h, high24h: d.high24h, low24h: d.low24h, volume24h: d.volume24h, ageMs: clock.now() - d.fetchedAt };
      },
      candles: (symbol, interval) => {
        const c = candles.peek(symbol, interval);
        return c === null ? null : { candles: c.candles, ageMs: clock.now() - c.fetchedAt };
      },
      account: () => {
        const view = portfolio.get(userId);
        return {
          quoteAsset: view.quoteAsset,
          cash: view.cash,
          cashLocked: view.cashLocked,
          initialBalance: view.initialBalance,
          positions: view.positions.map((p) => ({ asset: p.asset, quantity: p.quantity, averageCost: p.averageCost, markPrice: p.markPrice, unrealizedPnl: p.unrealizedPnl })),
          equity: view.totals.equity,
          totalPnl: view.totals.totalPnl,
        };
      },
      orders: (limit) => ledger.listOrders(userId, { limit, before: null, symbol: null }).items,
      performance: () => portfolio.performance(userId, 30),
      openOrders: () => ledger.openOrders(userId, null),
      intelligence: (symbol) => {
        const c = candles.peek(symbol, '1h');
        const t = marketStats.peekTicker(symbol);
        if (c === null && t === null) return null;
        const staleMs = 30 * 60_000;
        const now = clock.now();
        return pairIntelligence({ symbol, candles: c?.candles ?? null, candlesFetchedAt: c?.fetchedAt ?? null, ticker: t, stale: (c !== null && now - c.fetchedAt > staleMs) || (t !== null && now - t.fetchedAt > staleMs) });
      },
    });
  }

  const wsApi = new WsApiServer({
    config: config.ws,
    trustProxy: config.trustProxy,
    staleAfterMs: config.market.staleAfterMs,
    markets: hub,
    clock,
    logger: logger.child({ component: 'ws-api' }),
  });

  const httpLog = logger.child({ component: 'http-api' });
  const api = createHttpHandler({ config, clock, logger: httpLog, hub, accounts, ledger, portfolio, notifications, alerts, gateway, ai, support, audit, watchlist, candles, marketStats, journal, liquidity, reconciliation });
  // Phase 6: the website is served by the same server (one origin for site, API and WebSocket).
  const site = config.api.webDistDir === '' ? null : new StaticSite(config.api.webDistDir);
  const server = createServer(
    {
      requestTimeout: config.api.requestTimeoutMs,
      headersTimeout: Math.min(config.api.requestTimeoutMs, 10_000),
      // Node only enforces the two timeouts above when it sweeps connections; its default sweep is
      // every 30 s, which lets slow clients (slowloris) hold sockets far longer than configured.
      connectionsCheckingInterval: Math.max(250, Math.min(1_000, Math.floor(config.api.requestTimeoutMs / 4))),
      maxHeaderSize: 16_384,
    },
    (req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (site !== null && site.handles(path)) {
        site.serve(req, res, path).catch((error: unknown) => {
          httpLog.error('Static site error', { error });
          if (!res.headersSent) res.writeHead(500).end();
          else res.destroy();
        });
        return;
      }
      api(req, res);
    },
  );
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 50;
  server.on('upgrade', (req, socket, head) => wsApi.handleUpgrade(req, socket, head));
  // Same answers as Node's default handler. A connection that timed out (slow client, or a
  // connection a browser opened in advance and kept idle) gets 408: browsers and OkHttp (React
  // Native on Android) resend the request on a fresh connection. A 400 here would reach the app as
  // a failed request, and a browser would even report it as a CORS error (no CORS headers on it).
  server.on('clientError', (error: NodeJS.ErrnoException, socket) => {
    const code = error.code ?? 'UNKNOWN';
    httpLog.debug('HTTP client error', { code });
    // Typed as a Duplex; in practice it is the net.Socket of the connection.
    const written = (socket as Partial<Socket>).bytesWritten ?? 0;
    if (code !== 'ECONNRESET' && socket.writable && written === 0) {
      const status = code === 'ERR_HTTP_REQUEST_TIMEOUT' ? '408 Request Timeout' : code === 'HPE_HEADER_OVERFLOW' ? '431 Request Header Fields Too Large' : '400 Bad Request';
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
    socket.destroy();
  });

  let started = false;
  let stopped = false;
  let auditTimer: unknown = null;
  let snapshotTimer: unknown = null;
  let matchTimer: unknown = null;
  let backupTimer: unknown = null;
  let remoteTimer: unknown = null;

  return {
    server,
    db,
    hub,
    accounts,
    ledger,
    portfolio,
    notifications,
    alerts,
    alertMonitor,
    gateway,
    ai,
    support,
    audit,
    watchlist,
    wsApi,
    remoteBackup,
    liquidity,
    reconciliation,
    async start() {
      if (started) throw new Error('App already started');
      started = true;
      hub.start();
      wsApi.start();
      alertMonitor.start();
      marketMoves.start();
      liquidity.start();
      accounting.ensureOpening();
      if (config.ops.reconcileIntervalMs > 0) reconciliation.start(config.ops.reconcileIntervalMs, config.ops.reconcileSampleUsers);
      support.start();
      ai.start();
      audit.purge();
      auditTimer = clock.setInterval(() => audit.purge(), 6 * 3_600_000);
      // DEMO value history: once an hour every account gets today's value (if all prices are live),
      // so the history has a point for each day even when the user does not open the app.
      snapshotTimer = clock.setInterval(() => {
        try {
          portfolio.snapshotAll();
        } catch (error) {
          logger.warn('DEMO value snapshot failed', { error });
        }
      }, 3_600_000);
      // Phase 6: automatic verified backups (BACKUP_INTERVAL_HOURS > 0). A failed backup is logged as an
      // error and retried at the next interval; it never stops the server.
      if (config.backup.intervalHours > 0) {
        const runBackup = () => {
          backupDatabase(config.databasePath, config.backup.dir, config.backup.keep)
            .then((report) => logger.info('Database backup created', { file: report.file, bytes: report.bytes, users: report.users, orders: report.orders, removed: report.removed.length }))
            .catch((error: unknown) => logger.error('Database backup FAILED', { error: error instanceof Error ? error.message : String(error) }));
        };
        backupTimer = clock.setInterval(runBackup, config.backup.intervalHours * 3_600_000);
      }
      // Off-site snapshots: only when the data changed; a failure is logged and retried next time.
      if (remoteBackup !== null) {
        remoteTimer = clock.setInterval(() => {
          remoteBackup.push('interval').catch(() => undefined);
        }, config.remoteBackup.intervalMin * 60_000);
      }
      // DEMO limit orders: compared with the live VeltriX price every DEMO_LIMIT_CHECK_MS.
      matchTimer = clock.setInterval(() => {
        try {
          ledger.matchOpenOrders();
        } catch (error) {
          logger.warn('Limit order matching failed', { error });
        }
      }, config.demo.limitCheckMs);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address() as AddressInfo;
      logger.info('VeltriX backend started (DEMO trading only)', { ...toSafeSummary(config), port: address.port });
      return { port: address.port, host: config.host };
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      support.stop();
      ai.stop();
      if (auditTimer !== null) clock.clearInterval(auditTimer);
      if (snapshotTimer !== null) clock.clearInterval(snapshotTimer);
      if (matchTimer !== null) clock.clearInterval(matchTimer);
      if (backupTimer !== null) clock.clearInterval(backupTimer);
      if (remoteTimer !== null) clock.clearInterval(remoteTimer);
      alertMonitor.stop();
      marketMoves.stop();
      liquidity.stop();
      reconciliation.stop();
      wsApi.stop();
      hub.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      // The last word before the container disappears: nothing written after this point is lost.
      if (remoteBackup !== null) {
        await Promise.race([remoteBackup.push('shutdown').catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 20_000))]);
      }
      db.close();
      logger.info('VeltriX backend stopped');
    },
  };
}
