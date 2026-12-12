import { buildAssistantContext, topicsOf } from './ai/assistant-context.ts';
import type { AssistantRequestContext } from './ai/assistant-context.ts';
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { AccountsService } from './accounts/accounts-service.ts';
import { AiService } from './ai/ai-service.ts';
import { createAiProvider } from './ai/provider.ts';
import { createEmailSender, RESEND_URL } from './accounts/email-sender.ts';
import { AuditLog } from './security/audit-log.ts';
import { ServerSecrets } from './security/server-secrets.ts';
import { SecurityMonitor } from './security/security-monitor.ts';
import { HealthWatcher } from './ops/health-watcher.ts';
import { checkIntegrity } from './ops/integrity.ts';
import { IncidentNotifier } from './ops/incidents.ts';
import { Metrics } from './ops/metrics.ts';
import type { MetricSample } from './ops/metrics.ts';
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
import type { RouteInfo } from './api/http-api.ts';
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
import { MfaService } from './accounts/mfa-service.ts';
import { AdminService } from './admin/admin-service.ts';
import { FeatureFlags } from './admin/feature-flags.ts';
import { FuturesService } from './futures/futures-service.ts';
import { CommunityService } from './community/community-service.ts';
import { createCompliance, defaultProviders } from './compliance/compliance-service.ts';
import type { ComplianceBundle, ComplianceProviders } from './compliance/compliance-service.ts';
import { defaultComplianceConfig } from './compliance/config.ts';
import { LiquidityAggregator } from './liquidity/aggregator.ts';
import { VENUES } from './liquidity/venues.ts';
import { loadIntelligence, pairIntelligence } from './market-data/intelligence.ts';
import { MarketMoveWatcher } from './market-data/market-move-watcher.ts';
import { JournalService } from './journal/journal-service.ts';
import { PortfolioService } from './portfolio/portfolio-service.ts';
import { WsApiServer } from './websocket/ws-api-server.ts';
import { PasskeyService } from './security/webauthn/passkey-service.ts';
import { readPasskeyConfig } from './security/webauthn/passkey-config.ts';
import { createLiveMode } from './api/mode-router.ts';
import type { LiveTradingDeps, LiveTradingModule } from './api/mode-router.ts';
import { SandboxSpot } from './exchange/sandbox-spot.ts';
import { SandboxFuturesScheduler, type FuturesCycle } from './exchange/futures-scheduler.ts';
import { SandboxFuturesSettlement, type FuturesInstrument } from './exchange/futures-settlement.ts';
import type { SpotInstrument } from './exchange/spot-settlement.ts';
import type { SandboxHaltSource } from './safety/sandbox-halt.ts';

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
  /** LIVE trading test hooks (transport spy, mock venue, gates file, compliance). Production uses none. */
  readonly live?: Partial<Pick<LiveTradingDeps, 'transport' | 'venue' | 'wsFactory' | 'compliance' | 'readFile' | 'sleep' | 'priceReference' | 'venueTimeoutMs' | 'streamTiming'>>;
  /**
   * Replaces the compliance providers (identity, sanctions screening, GeoIP). Production never sets it:
   * only the Null providers exist there. Providers of kind 'test' are refused when NODE_ENV=production.
   */
  readonly complianceProviders?: Partial<ComplianceProviders>;
  /** One local sandbox instrument, supplied only by the development runner or tests. */
  readonly sandboxSpot?: SpotInstrument | readonly SpotInstrument[];
  readonly sandboxHalt?: SandboxHaltSource;
  readonly sandboxFutures?: {
    instrument: FuturesInstrument;
    intervalMs: number;
    ratePercent: string;
    insuranceLimit?: string;
    report: (cycle: FuturesCycle) => void;
  };
}

export interface App {
  readonly server: Server;
  readonly db: Database;
  readonly hub: MarketHub;
  readonly accounts: AccountsService;
  readonly ledger: DemoLedger;
  readonly futures: FuturesService;
  /** The real HTTP route table (method, pattern, auth): lets tests enumerate every route. */
  readonly httpRoutes: readonly RouteInfo[];
  readonly flags: FeatureFlags;
  /** Compliance layer; `compliance.gate` is the port live-trading code must ask before every live action (default: denies). */
  readonly compliance: ComplianceBundle;
  readonly portfolio: PortfolioService;
  readonly notifications: NotificationsService;
  readonly alerts: AlertsService;
  readonly alertMonitor: AlertMonitor;
  readonly gateway: CoinGeckoGateway;
  readonly ai: AiService;
  readonly audit: AuditLog;
  /** Phase 10: request counters and latency histograms. */
  readonly metrics: Metrics;
  /** Phase 10: scanner and guessing detection. */
  readonly securityMonitor: SecurityMonitor;
  /** Phase 10: outage notices (log, and a webhook when INCIDENT_WEBHOOK_URL is set). */
  readonly incidents: IncidentNotifier;
  readonly watchlist: WatchlistService;
  readonly support: SupportService;
  readonly wsApi: WsApiServer;
  /** Phase 12: reference price venues and the price check. */
  readonly liquidity: LiquidityAggregator;
  /** Phase 12: the check that the DEMO books balance. */
  readonly reconciliation: ReconciliationService;
  /** Off-site snapshots (REMOTE_BACKUP=github), or null when off. */
  readonly remoteBackup: RemoteBackup | null;
  /** LIVE trading (closed unless every release gate holds). */
  readonly live: LiveTradingModule;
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
  if (config.incidents?.webhookUrl !== undefined) {
    const hook = new URL(config.incidents.webhookUrl);
    rules.push({ origin: hook.origin, methods: ['POST'], pathPrefixes: [hook.pathname] });
  }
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
  return new RemoteBackup({ store: snapshots, key: rb.key, databasePath: config.databasePath, keep: rb.keep, logger, minSnapshot: rb.minSnapshot });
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
  const futuresLab = deps.sandboxFutures;
  if (futuresLab && (!deps.sandboxSpot || typeof deps.sandboxHalt !== 'function' || typeof futuresLab.report !== 'function')) {
    throw new Error('Independent Futures scheduler requires Spot sandbox, a halt source and a cycle reporter');
  }
  if (deps.sandboxSpot && (config.nodeEnv === 'production' || config.host !== '127.0.0.1' ||
      config.markets.dataMode !== 'simulated' || config.live?.enabled)) {
    throw new Error('Independent spot sandbox requires a local simulated backend with LIVE disabled');
  }
  const clock = deps.clock ?? systemClock;
  const logger = deps.logger ?? createLogger({ level: config.logLevel });
  const ids = deps.idFactory ? { idFactory: deps.idFactory } : {};
  const http = new OutboundHttp({ rules: outboundRules(config), timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024, ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}) });
  const db = openDatabase(config.databasePath);
  let sandboxSpot: SandboxSpot | undefined;
  let sandboxFuturesInstrument: FuturesInstrument | undefined;
  let futuresScheduler: SandboxFuturesScheduler | undefined;
  try {
    const spotLab = deps.sandboxSpot;
    if (spotLab) db.transaction(() => {
      sandboxSpot = new SandboxSpot(db, spotLab, () => clock.now(), deps.sandboxHalt);
      if (futuresLab && deps.sandboxHalt) {
        const underlying = futuresLab.instrument.symbol.slice(0, -5);
        if (!sandboxSpot?.findSettlement(underlying)) throw new Error('Synthetic Futures requires its matching Spot market');
        new SandboxFuturesSettlement(db, futuresLab.instrument, { haltSource: deps.sandboxHalt });
        futuresScheduler = new SandboxFuturesScheduler(db, deps.sandboxHalt, clock, futuresLab);
        // Settlement has checked that the stored rules match its canonical instrument.
        const verified = db.get<{ rules: string }>('SELECT rules FROM exchange_futures_rules WHERE id = 1');
        if (verified === undefined) throw new Error('Synthetic Futures instrument rules are missing');
        sandboxFuturesInstrument = JSON.parse(verified.rules) as FuturesInstrument;
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }
  const remoteBackup = createRemoteBackup(config, logger, http, deps.snapshotStore);

  const hub = new MarketHub({ config, clock, logger, http, ...(deps.wsFactory ? { wsFactory: deps.wsFactory } : {}) });
  const notifications = new NotificationsService({ db, clock, ...ids });
  const secrets = new ServerSecrets(db, config.auth.serverSecret);
  if (config.nodeEnv === 'production' && !secrets.external) {
    logger.warn('SERVER_SECRET is not set: the key of the IP and e-mail-code hashes is stored in the database, so a copy of the database or of a backup contains it. Set SERVER_SECRET (see .env.example).');
  }
  const audit = new AuditLog({ db, clock, secrets });
  if (config.nodeEnv === 'production' && config.trustProxy && (config.trustProxyHops ?? 0) === 0) {
    logger.warn('TRUST_PROXY=true without TRUST_PROXY_HOPS: the LEFTMOST X-Forwarded-For entry is used, and a client can forge it (rate limits, lockouts and WebSocket limits can be bypassed). Set TRUST_PROXY_HOPS to the number of proxies in front of the server.');
  }
  const metrics = new Metrics();
  const securityMonitor = new SecurityMonitor({
    config: config.securityMonitor ?? { notFoundPerMin: 30, unauthorizedPerMin: 30, rateLimitedPerMin: 60 },
    clock,
    logger: logger.child({ component: 'security-monitor' }),
    audit,
  });
  const incidentConfig = config.incidents ?? { webhookUrl: undefined, cooldownMs: 30 * 60_000, marketDownAfterMs: 120_000, errorBurstPerMin: 20 };
  const incidents = new IncidentNotifier({ http, url: incidentConfig.webhookUrl, cooldownMs: incidentConfig.cooldownMs, clock, logger: logger.child({ component: 'incidents' }) });
  const startedAt = clock.now();
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  let lastBackupAt = 0;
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
  const futures = new FuturesService({ db, config: config.demo, quoteAsset: config.markets.quoteAsset, pairs: hub, ledger, clock, logger: logger.child({ component: 'futures' }), accounting, priceGuard: (symbol) => liquidity.blockReason(symbol),
    onLiquidated: (userId, position) => {
      audit.record('futures.liquidated', { userId, details: { positionId: position.positionId, symbol: position.symbol, side: position.side, leverage: position.leverage } });
      notifications.create(userId, { kind: 'system', title: `Демо-позиция ликвидирована: ${position.symbol}`, body: `${position.side === 'LONG' ? 'Лонг' : 'Шорт'} ${position.leverage}x достиг цены ликвидации, вся маржа позиции списана. Средства виртуальные (DEMO).`, data: { symbol: position.symbol } });
    },
    onTriggered: (userId, position, reason) => {
      const stop = reason === 'STOP_LOSS';
      audit.record(stop ? 'futures.stop_loss' : 'futures.take_profit', { userId, details: { positionId: position.positionId, symbol: position.symbol, side: position.side, closePrice: position.closePrice, realizedPnl: position.realizedPnl } });
      notifications.create(userId, { kind: 'system', title: `${stop ? 'Сработал стоп-лосс' : 'Сработал тейк-профит'}: ${position.symbol}`, body: `${position.side === 'LONG' ? 'Лонг' : 'Шорт'} ${position.leverage}x закрыт по цене ${position.closePrice ?? '—'}, результат ${position.realizedPnl} ${config.markets.quoteAsset}. Средства виртуальные (DEMO).`, data: { symbol: position.symbol } });
    }, ...ids });
  const portfolio = new PortfolioService({ futures, ledger, marks, config: config.demo, quoteAsset: config.markets.quoteAsset, db, clock });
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

  // Final release: two-factor sign-in (TOTP), seeds sealed with the server secret.
  const mfa = new MfaService({
    db,
    clock,
    secrets,
    maxFailures: config.auth.maxLoginFailures,
    lockoutMs: config.auth.lockoutMs,
    audit: (event, context) => {
      audit.record(event, context);
      const userId = context.userId;
      if (userId === undefined) return;
      if (event === 'auth.mfa_enabled') notifications.create(userId, { kind: 'security', title: 'Двухфакторный вход включён', body: 'Теперь при входе нужен код из приложения-аутентификатора. Сохраните коды восстановления в надёжном месте.' });
      if (event === 'auth.mfa_disabled') notifications.create(userId, { kind: 'security', title: 'Двухфакторный вход выключен', body: 'Если это были не вы — смените пароль и завершите все сеансы в разделе «Безопасность».' });
      if (event === 'auth.mfa_recovery_used') notifications.create(userId, { kind: 'security', title: 'Использован код восстановления', body: 'Вход выполнен по одноразовому коду восстановления. Если это были не вы — смените пароль.' });
    },
  });
  accounts.setMfa(mfa);
  // Passkeys (WebAuthn): additions and removals leave a security notice, like two-factor changes.
  const passkeys = new PasskeyService({
    db,
    clock,
    secrets,
    // Older code that builds AppConfig by hand: the safe defaults (on only outside production).
    config: config.passkeys ?? readPasskeyConfig({}, config.nodeEnv === 'production', []),
    audit: (event, context) => {
      audit.record(event, context);
      const userId = context.userId;
      if (userId === undefined) return;
      if (event === 'auth.passkey_added') notifications.create(userId, { kind: 'security', title: 'Добавлен ключ доступа', body: 'К аккаунту добавлен ключ доступа (passkey). Если это были не вы — удалите его, смените пароль и завершите все сеансы.' });
      if (event === 'auth.passkey_removed') notifications.create(userId, { kind: 'security', title: 'Ключ доступа удалён', body: 'Из аккаунта удалён ключ доступа (passkey). Если это были не вы — смените пароль и завершите все сеансы.' });
      if (event === 'auth.passkey_counter_regression') notifications.create(userId, { kind: 'security', title: 'Ключ доступа заблокирован', body: 'Счётчик ключа доступа пошёл назад — возможно, ключ скопирован. Ключ больше не принимается: удалите его в разделе «Безопасность» и добавьте заново.' });
    },
  });
  accounts.setPasskeyProbe((userId) => passkeys.hasUsable(userId));
  // Final release: staff roles and actions; feature flags and maintenance mode.
  const flags = new FeatureFlags({ db, clock });
  const admin = new AdminService({ db, clock, audit: (event, context) => audit.record(event, context), bootstrapAdmins: config.ops.adminEmails });
  const providers: ComplianceProviders = { ...defaultProviders(), ...deps.complianceProviders };
  if (config.nodeEnv === 'production' && Object.values(providers).some((p) => p.kind === 'test')) throw new Error('A test compliance provider can not be used when NODE_ENV=production');
  const compliance = createCompliance({
    db,
    clock,
    audit: (event, context) => audit.record(event, context),
    config: config.compliance ?? defaultComplianceConfig(),
    newId: deps.idFactory ?? (() => randomUUID()),
    ipHash: (ip) => secrets.ipHash(ip),
    providers,
  });
  const community = new CommunityService({ db, clock, notifications, audit: (event, context) => audit.record(event, context), ...ids });
  accounts.setHooks({
    // Final release: every sign-in leaves a notice, so a stranger's sign-in does not go unnoticed.
    onSignedIn: (userId, client) =>
      notifications.create(userId, { kind: 'security', title: 'Новый вход в аккаунт', body: `Вход выполнен: ${client.slice(0, 60)}, ${new Date(clock.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC. Если это были не вы — смените пароль и завершите все сеансы.` }),
    // Phase 12: a deleted account returns its DEMO funds to the system side, so the books still balance.
    onBeforeDelete: (userId) => {
      live.assertAccountCanDelete(userId);
      sandboxSpot?.assertAccountCanDelete(userId);
      ledger.burnFunds(userId);
      // Compliance records outlive the account for their retention period; the erasure request starts the clock.
      compliance.onAccountDeleted(userId);
    },
    onUserCreated: (userId) => {
      admin.bootstrap();
      ledger.ensureAccount(userId);
      sandboxSpot?.fund(userId);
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
    trustProxyHops: config.trustProxyHops ?? 0,
    staleAfterMs: config.market.staleAfterMs,
    markets: hub,
    spotMarket: sandboxSpot,
    clock,
    logger: logger.child({ component: 'ws-api' }),
  });

  const dbPing = (): void => {
    if (db.get<{ ok: number }>('SELECT 1 AS ok')?.ok !== 1) throw new Error('database ping returned nothing');
  };
  const fileSize = (path: string): number => {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  };
  /** Gauges of the other subsystems for GET /v1/ops/metrics. Cheap reads only. */
  const gauges = (): MetricSample[] => {
    const memory = process.memoryUsage();
    const out: MetricSample[] = [];
    const g = (name: string, help: string, value: number, labels?: Record<string, string>, type: 'gauge' | 'counter' = 'gauge') => out.push({ name, help, type, value, ...(labels ? { labels } : {}) });
    g('veltrix_uptime_seconds', 'Seconds since the server started.', (clock.now() - startedAt) / 1000);
    g('process_resident_memory_bytes', 'Resident set size.', memory.rss);
    g('nodejs_heap_used_bytes', 'V8 heap in use.', memory.heapUsed);
    g('nodejs_eventloop_lag_p99_ms', 'Event loop delay, 99th percentile since the last scrape, ms.', loopDelay.count > 0 ? loopDelay.percentile(99) / 1e6 : 0);
    loopDelay.reset();
    const pingStart = performance.now();
    let up = 1;
    try {
      dbPing();
    } catch {
      up = 0;
    }
    g('veltrix_db_up', '1 when the database answers.', up);
    g('veltrix_db_ping_ms', 'Time of SELECT 1, ms.', performance.now() - pingStart);
    if (config.databasePath !== ':memory:') {
      g('veltrix_db_size_bytes', 'Size of the database file.', fileSize(config.databasePath));
      g('veltrix_db_wal_bytes', 'Size of the write-ahead log (grows if checkpoints do not keep up).', fileSize(`${config.databasePath}-wal`));
    }
    const count = (sql: string, ...params: Array<string | number>): number => {
      try {
        return Number(db.get<{ n: number }>(sql, ...params)?.n ?? 0);
      } catch {
        return 0;
      }
    };
    g('veltrix_users_total', 'Registered accounts.', count('SELECT COUNT(*) AS n FROM users'));
    g('veltrix_sessions_active', 'Sessions that have not expired.', count('SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', clock.now()));
    g('veltrix_open_orders', 'Open DEMO limit orders.', count('SELECT COUNT(*) AS n FROM demo_orders WHERE is_open = 1'));
    g('veltrix_auth_failures_tracked', 'Counters of failed logins and password checks currently kept.', count('SELECT COUNT(*) AS n FROM auth_failures'));
    for (const pair of hub.pairs) g('veltrix_market_live', '1 when market data of the pair is live.', pair.market.getState().status === 'live' ? 1 : 0, { symbol: pair.symbol });
    g('veltrix_ws_clients', 'Connected WebSocket clients.', wsApi.clientCount);
    for (const [reason, value] of Object.entries(securityMonitor.snapshot())) g('veltrix_suspicious_requests_total', 'Suspicious traffic detections by reason.', value, { reason }, 'counter');
    g('veltrix_security_monitor_addresses', 'Addresses the monitor currently tracks.', securityMonitor.trackedAddresses());
    for (const [result, value] of Object.entries(incidents.stats)) g('veltrix_incident_notices_total', 'Incident webhook notices by result.', value, { result }, 'counter');
    g('veltrix_last_backup_timestamp_seconds', 'Unix time of the last successful local backup (0 = none since start).', lastBackupAt / 1000);
    return out;
  };

  // LIVE trading: built by the mode router; every gate defaults to closed (docs/live/RELEASE-GATES.md).
  const live = createLiveMode({
    config: config.live,
    db,
    clock,
    logger,
    secrets,
    flags,
    // The SESSION must have been authenticated with a second factor (TOTP step or passkey), still enrolled.
    strongAuth: (userId, sessionId) => {
      const factor = accounts.sessionSecondFactor(sessionId, userId);
      return factor === 'totp' ? (accounts.mfaService?.enabledFor(userId) ?? false) : factor === 'passkey' ? passkeys.hasUsable(userId) : false;
    },
    priceReference: (symbol) => {
      const result = hub.pairs.find((p) => p.symbol === symbol)?.quotes.getQuote();
      // The quote service refuses stale books: an ok quote is live at this moment.
      return result !== undefined && result.ok ? { price: result.quote.ask.toString(), observedAt: clock.now() } : null;
    },
    audit: (event, context) => {
      audit.record(event, context);
      const details = context.details;
      if (event === 'live.release_gate_changed' && details?.open === false) {
        void incidents.notify({
          kind: 'live-release-gate',
          severity: 'warning',
          message: `LIVE release gate is closed (${details.venueEnv}): ${details.reasons}.`,
        });
      }
    },
    // The compliance layer's gate (default wiring denies every live action).
    compliance: compliance.gate,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.idFactory ? { idFactory: deps.idFactory } : {}),
    ...deps.live,
  });
  const httpLog = logger.child({ component: 'http-api' });
  const integrity = () => checkIntegrity(db, () => clock.now(), sandboxSpot !== undefined);
  const api = createHttpHandler({ config, clock, logger: httpLog, hub, accounts, ledger, portfolio, notifications, alerts, gateway, ai, support, audit, watchlist, candles, marketStats, metrics, securityMonitor, gauges, dbPing, integrity, journal, liquidity, reconciliation, admin, flags, futures, community, compliance, passkeys, live, sandboxSpot, sandboxFuturesInstrument, adminStatus: () => ({
    markets: hub.pairs.map((p) => ({ symbol: p.symbol, status: p.market.getState().status })),
    liquidity: liquidity.enabled ? liquidity.views().map((v) => ({ symbol: v.symbol, quality: v.quality, sources: v.consensus.sources })) : [],
    books: reconciliation.lastReport === null ? null : { ok: reconciliation.lastReport.ok, checkedAt: reconciliation.lastReport.checkedAt },
    ai: { assistant: ai.status(null).assistant.available, support: ai.status(null).support.available },
    flags: flags.list().map((f) => ({ key: f.key, enabled: f.enabled })),
  }) });
  // Phase 6: the website is served by the same server (one origin for site, API and WebSocket).
  const site = config.api.webDistDir === '' ? null : new StaticSite(config.api.webDistDir, config.api.hstsMaxAgeSeconds);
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
  let complianceTimer: unknown = null;
  let snapshotTimer: unknown = null;
  let matchTimer: unknown = null;
  let sandboxSpotTimer: unknown = null;
  let sandboxPortfolioTimer: unknown = null;
  let backupTimer: unknown = null;
  let remoteTimer: unknown = null;
  let watchTimer: unknown = null;
  /** Every 15 s: is something broken that nobody would notice from a single request? */
  const watcher = new HealthWatcher({
    clock,
    logger,
    incidents,
    dbPing,
    marketStatuses: () => hub.pairs.map((p) => ({ symbol: p.symbol, status: p.market.getState().status })),
    serverErrorsLastMinute: () => metrics.recentServerErrors(clock.now(), 60_000),
    marketDownAfterMs: incidentConfig.marketDownAfterMs,
    errorBurstPerMin: incidentConfig.errorBurstPerMin,
  });

  return {
    server,
    db,
    hub,
    accounts,
    ledger,
    futures,
    httpRoutes: api.routes,
    flags,
    compliance,
    portfolio,
    notifications,
    alerts,
    alertMonitor,
    gateway,
    ai,
    support,
    audit,
    metrics,
    securityMonitor,
    incidents,
    watchlist,
    wsApi,
    remoteBackup,
    liquidity,
    reconciliation,
    live,
    async start() {
      if (started) throw new Error('App already started');
      started = true;
      hub.start();
      wsApi.start();
      alertMonitor.start();
      marketMoves.start();
      liquidity.start();
      accounting.ensureOpening();
      admin.bootstrap();
      if (config.ops.reconcileIntervalMs > 0) reconciliation.start(config.ops.reconcileIntervalMs, config.ops.reconcileSampleUsers);
      support.start();
      ai.start();
      live.start();
      loopDelay.enable();
      // Housekeeping: audit trail past its retention, expired sessions of everybody, finished lockout counters.
      const housekeeping = (): void => {
        try {
          audit.purge();
          accounts.purgeSessions();
          accounts.purgeFailures();
          futures.pruneRequests();
          passkeys.purge();
          db.exec('PRAGMA optimize');
          const report = integrity();
          if (!report.ok) void incidents.notify({ kind: 'integrity', severity: 'critical', message: `Accounting integrity check FAILED: ${report.violations.length}${report.truncated ? '+' : ''} violation(s), first: ${report.violations[0]?.check ?? 'unknown'}. GET /v1/ops/integrity for details.` });
        } catch (error) {
          logger.warn('Housekeeping failed', { error });
        }
      };
      housekeeping();
      auditTimer = clock.setInterval(housekeeping, 6 * 3_600_000);
      // Compliance: KYC expiry, periodic sanctions re-screening, retention purge.
      complianceTimer = clock.setInterval(() => void compliance.runPeriodic(), 3_600_000);
      watchTimer = clock.setInterval(() => watcher.tick(), 15_000);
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
            .then((report) => {
              lastBackupAt = clock.now();
              logger.info('Database backup created', { file: report.file, bytes: report.bytes, users: report.users, orders: report.orders, removed: report.removed.length });
            })
            .catch((error: unknown) => {
              logger.error('Database backup FAILED', { error: error instanceof Error ? error.message : String(error) });
              void incidents.notify({ kind: 'backup', severity: 'critical', message: 'The scheduled database backup FAILED. Check disk space and BACKUP_DIR; the next attempt is at the next interval.' });
            });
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
        try {
          futures.checkTriggers();
        } catch (error) {
          logger.warn('Futures trigger check failed', { error });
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
      const localSpot = sandboxSpot;
      if (localSpot) {

        const captureDuePortfolios = () => {
          if (flags.isOn('maintenance')) return;
          try {
            localSpot.processPortfolioAutoCaptureBatch(() => logger.warn('Sandbox portfolio observation deferred'));
          } catch (error) {
            logger.warn('Sandbox portfolio scheduler failed', { error });
          }
        };
        captureDuePortfolios();
        sandboxPortfolioTimer = clock.setInterval(captureDuePortfolios, 60_000);
        sandboxSpotTimer = clock.setInterval(() => {
          try {
            localSpot.processBatch();
          } catch (error) {
            logger.error('Sandbox spot settlement failed; pending command will be retried', { error });
          }
        }, 100);
      }
      if (futuresLab && futuresScheduler) {
        futuresScheduler.start(1000, futuresLab.report, error => logger.error('Synthetic Futures cycle failed', { error }));
      }
      logger.info('VeltriX backend started (DEMO trading only)', { ...toSafeSummary(config), port: address.port });
      return { port: address.port, host: config.host };
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      support.stop();
      ai.stop();
      live.stop();
      loopDelay.disable();
      if (watchTimer !== null) clock.clearInterval(watchTimer);
      if (auditTimer !== null) clock.clearInterval(auditTimer);
      if (complianceTimer !== null) clock.clearInterval(complianceTimer);
      if (snapshotTimer !== null) clock.clearInterval(snapshotTimer);
      if (matchTimer !== null) clock.clearInterval(matchTimer);
      if (sandboxSpotTimer !== null) clock.clearInterval(sandboxSpotTimer);
      futuresScheduler?.stop();
      if (sandboxPortfolioTimer !== null) clock.clearInterval(sandboxPortfolioTimer);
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
