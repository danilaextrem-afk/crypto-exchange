/**
 * LIVE trading module: wires the venue adapter, gates, account linking, the order pipeline, private
 * streams and the background reconciliation. Built by the mode router (src/api/mode-router.ts); nothing
 * in the DEMO engine imports it and it imports nothing from the DEMO engine.
 *
 * Background work runs only while the GLOBAL gates are open; when they close, every private stream is
 * stopped and no venue call is made (the venue itself is wrapped by gatedVenue as a second line).
 */
import type { Clock } from '../common/clock.ts';
import { Decimal } from '../common/decimal.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { OutboundHttp } from '../common/outbound-http.ts';
import type { FetchLike } from '../common/outbound-http.ts';
import type { LiveConfig } from '../config/config.ts';
import type { Database } from '../db/database.ts';
import type { ServerSecrets } from '../security/server-secrets.ts';
import { ApiKeyAccessProvider, BrokerOAuthAccessProvider, BYBIT_OAUTH, LinkService } from './access.ts';
import { BYBIT_HOSTS, BybitV5Venue } from './bybit/bybit-v5-venue.ts';
import type { WsFactory } from './bybit/private-stream.ts';
import { bybitLiveRules, outboundTransport } from './bybit/transport.ts';
import type { VenueTransport } from './bybit/transport.ts';
import { DenyAllGate } from './compliance.ts';
import type { ComplianceGate } from './compliance.ts';
import type { ExecutionVenue, PrivateStream } from './execution-venue.ts';
import { acceptLiveReleaseSequence } from './release-sequence.ts';
import { gatedVenue, LiveClosedError } from './gated-venue.ts';
import { LiveGates } from './gates.ts';
import { LiveOrderService } from './orders.ts';
import type { LinkRow } from './store.ts';
import { LiveStore } from './store.ts';
import type { PrivateEvent, VenueCredentials } from './types.ts';

/** The defaults used when AppConfig has no `live` section (older code): everything closed. */
export const CLOSED_LIVE_CONFIG: LiveConfig = {
  enabled: false,
  venueEnv: 'testnet',
  restUrlOverride: undefined,
  wsUrlOverride: undefined,
  gatesFile: undefined,
  gatesFileSha256: undefined,
  gatesPublicKey: undefined,
  gatesSignatureFile: undefined,
  gatesAuthorityFile: undefined,
  allowedSymbols: [],
  derivativesEnabled: false,
  maxOrderNotional: Decimal.parse('100'),
  maxDailyNotionalPerUser: Decimal.parse('1000'),
  maxDailyNotionalGlobal: Decimal.parse('10000'),
  marketPriceBufferPercent: Decimal.parse('2'),
  recvWindowMs: 5_000,
  reconcileIntervalMs: 60_000,
  unknownGraceMs: 120_000,
  brokerId: undefined,
  oauth: { clientId: undefined, clientSecret: undefined, redirectUri: undefined },
};

export interface LiveTradingDeps {
  readonly config: LiveConfig;
  readonly db: Database;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly secrets: ServerSecrets;
  /** Admin flags (read on every request). */
  readonly flags: { isLiveOn(key: 'live_trading' | 'live_derivatives'): boolean };
  /** Two-factor sign-in or a usable passkey. */
  /** THIS session carries a second-factor or passkey authentication. */
  readonly strongAuth: (userId: string, sessionId: string) => boolean;
  readonly compliance?: ComplianceGate;
  /** FRESH reference price (e.g. best ask of the live public book) with the time it was observed. */
  readonly priceReference: (symbol: string) => { readonly price: string; readonly observedAt: number } | null;
  /** Tests: replace the HTTP transport (a spy proves nothing is sent while closed). */
  readonly transport?: VenueTransport;
  readonly fetchImpl?: FetchLike;
  readonly wsFactory?: WsFactory;
  /** Tests: replace the venue entirely. */
  readonly venue?: ExecutionVenue;
  readonly readFile?: (path: string) => string | null;
  readonly idFactory?: () => string;
  readonly audit?: (event: 'live.reconciliation_issue' | 'live.release_gate_changed', context: { userId?: string | null; details?: Record<string, string | number | boolean | null> }) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Tests: shorter venue timeouts and stream timing. */
  readonly venueTimeoutMs?: number;
  readonly streamTiming?: { readonly reconnect?: { readonly baseMs: number; readonly maxMs: number }; readonly stepTimeoutMs?: number; readonly pingIntervalMs?: number; readonly heartbeatTimeoutMs?: number };
}

export class LiveTradingModule {
  readonly config: LiveConfig;
  readonly store: LiveStore;
  readonly gates: LiveGates;
  /** The raw adapter (health only); every call that reaches the venue goes through `venue`. */
  readonly rawVenue: ExecutionVenue;
  readonly venue: ExecutionVenue;
  readonly links: LinkService;
  readonly apiKeys: ApiKeyAccessProvider;
  readonly oauth: BrokerOAuthAccessProvider;
  readonly orders: LiveOrderService;
  private readonly d: LiveTradingDeps;
  private readonly streams = new Map<string, { stream: PrivateStream; userId: string }>();
  private timer: unknown = null;
  private running = false;
  private recovered = false;
  private lastReconcileAt = 0;
  private lastGateState: string | null = null;

  constructor(deps: LiveTradingDeps) {
    this.d = deps;
    this.config = deps.config;
    const hosts = BYBIT_HOSTS[deps.config.venueEnv];
    const restUrl = deps.config.restUrlOverride ?? hosts.rest;
    const wsUrl = deps.config.wsUrlOverride ?? hosts.ws;
    this.store = new LiveStore({ db: deps.db, clock: deps.clock, ...(deps.idFactory ? { idFactory: deps.idFactory } : {}) });
    const compliance = deps.compliance ?? new DenyAllGate(() => deps.clock.now());
    this.gates = new LiveGates({
      config: deps.config,
      liveFlagOn: () => deps.flags.isLiveOn('live_trading'),
      hasActiveLink: (userId) => this.store.activeLink(userId) !== undefined,
      strongAuth: deps.strongAuth,
      compliance,
      now: () => deps.clock.now(),
      acceptSequence: (environment, sequence, digest) => acceptLiveReleaseSequence(deps.db, environment, sequence, digest),
      ...(deps.readFile ? { readFile: deps.readFile } : {}),
    });
    const logger = deps.logger.child({ component: 'live-trading' });
    this.rawVenue =
      deps.venue ??
      new BybitV5Venue({
        env: deps.config.venueEnv,
        restUrl,
        wsUrl,
        transport: deps.transport ?? outboundTransport(bybitLiveRules(restUrl), deps.fetchImpl),
        clock: deps.clock,
        logger,
        recvWindowMs: deps.config.recvWindowMs,
        ...(deps.config.brokerId !== undefined ? { brokerId: deps.config.brokerId } : {}),
        ...(deps.wsFactory ? { wsFactory: deps.wsFactory } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
        ...(deps.venueTimeoutMs !== undefined ? { timeoutMs: deps.venueTimeoutMs } : {}),
        ...(deps.streamTiming ? { stream: deps.streamTiming } : {}),
      });
    this.venue = gatedVenue(this.rawVenue, () => this.gates.global(), () => this.gates.cancelPath());
    this.links = new LinkService({ store: this.store, secrets: deps.secrets, venue: this.venue, venueEnv: deps.config.venueEnv, clock: deps.clock, logger });
    this.apiKeys = new ApiKeyAccessProvider(this.links);
    const oauthConfigured = deps.config.oauth.clientId !== undefined && deps.config.oauth.clientSecret !== undefined && deps.config.oauth.redirectUri !== undefined;
    const oauthHttp = oauthConfigured
      ? new OutboundHttp({
          rules: [
            { origin: new URL(BYBIT_OAUTH.token).origin, methods: ['POST'], pathPrefixes: [new URL(BYBIT_OAUTH.token).pathname] },
            { origin: new URL(BYBIT_OAUTH.openapi).origin, methods: ['GET'], pathPrefixes: [new URL(BYBIT_OAUTH.openapi).pathname] },
          ],
          timeoutMs: 10_000,
          maxBytes: 64 * 1024,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        })
      : null;
    this.oauth = new BrokerOAuthAccessProvider({ config: deps.config.oauth, links: this.links, store: this.store, secrets: deps.secrets, http: oauthHttp, clock: deps.clock });
    this.orders = new LiveOrderService({
      store: this.store,
      links: this.links,
      venue: this.venue,
      clock: deps.clock,
      logger,
      risk: {
        allowedSymbols: deps.config.allowedSymbols,
        derivativesAllowed: () => deps.config.derivativesEnabled && deps.flags.isLiveOn('live_derivatives'),
        maxOrderNotional: deps.config.maxOrderNotional,
        maxDailyNotionalPerUser: deps.config.maxDailyNotionalPerUser,
        maxDailyNotionalGlobal: deps.config.maxDailyNotionalGlobal,
        marketPriceBufferPercent: deps.config.marketPriceBufferPercent,
      },
      priceReference: deps.priceReference,
      unknownGraceMs: deps.config.unknownGraceMs,
      onIssue: (kind, userId) => deps.audit?.('live.reconciliation_issue', { userId, details: { kind } }),
    });
  }

  /** Status for GET /v1/live/status: which gates are closed; no secrets, no venue payloads. */
  status(userId: string, sessionId: string, ip: string | null = null): Record<string, unknown> {
    const global = this.gates.global();
    const user = this.gates.forUser(userId, { requireLink: true, action: 'live.trade_spot', sessionId, ip });
    const link = this.store.activeLink(userId);
    return {
      mode: 'LIVE',
      venue: 'bybit',
      venueEnv: this.config.venueEnv,
      open: user.open,
      global: { open: global.open, reasons: global.reasons, releaseGates: global.releaseGates },
      user: { open: user.open, reasons: user.reasons.filter((r) => !global.reasons.includes(r)) },
      link: link === undefined ? null : this.links.view(link),
      access: { api_key: this.apiKeys.availability(), broker_oauth: this.oauth.availability() },
      custody: 'VeltriX holds no client funds: balances and positions are read from the venue.',
    };
  }

  // ------------------------------------------------------------------ background work
  start(intervalMs = 10_000): void {
    if (this.timer !== null) return;
    this.timer = this.d.clock.setInterval(() => void this.tick(), intervalMs);
    void this.tick();
  }

  stop(): void {
    if (this.timer !== null) this.d.clock.clearInterval(this.timer);
    this.timer = null;
    this.stopStreams();
  }

  stopStreams(): void {
    for (const { stream } of this.streams.values()) stream.stop();
    this.streams.clear();
  }

  /** One pass: closed → stop everything; open → recover once, keep streams, reconcile on schedule. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const global = this.gates.global();
      if (!global.open) {
        this.stopStreams();
        this.recovered = false;
      }
      if (this.config.enabled) this.observeReleaseGate(global);
      if (!global.open) return;
      if (!this.recovered) {
        const result = await this.orders.recover();
        this.recovered = true;
        if (result.notSent + result.resolved + result.stillUnknown > 0) this.d.logger.info('LIVE crash recovery finished', result);
      }
      this.syncStreams();
      if (this.d.clock.now() - this.lastReconcileAt >= this.config.reconcileIntervalMs) {
        this.lastReconcileAt = this.d.clock.now();
        await this.orders.reconcile((linkId) => this.streams.get(linkId)?.stream.markTrusted());
      }
    } catch (error) {
      if (!(error instanceof LiveClosedError)) this.d.logger.warn('LIVE background pass failed', { error });
    } finally {
      this.running = false;
    }
  }

  private observeReleaseGate(global: ReturnType<LiveGates['global']>): void {
    const reasons = global.reasons.map(({ code, gate }) => gate === undefined ? code : `${code}:${gate}`).join(',');
    const state = `${global.open}:${reasons}`;
    if (this.lastGateState === state) return;
    const event = 'live.release_gate_changed';
    const details = { venueEnv: this.config.venueEnv, open: global.open, reasons };
    this.d.audit?.(event, { details });
    this.lastGateState = state;
    if (global.open) this.d.logger.info('LIVE release gate changed', { event, ...details });
    else this.d.logger.warn('LIVE release gate changed', { event, ...details });
  }

  /** A stream per active link; streams of unlinked accounts are stopped. */
  syncStreams(): void {
    const active = new Map(this.store.activeLinks().map((l) => [l.id, l]));
    for (const [linkId, entry] of this.streams) {
      if (!active.has(linkId)) {
        entry.stream.stop();
        this.streams.delete(linkId);
      }
    }
    for (const link of active.values()) {
      if (this.streams.has(link.id)) continue;
      const opened = this.links.open(link);
      if (opened === null) continue;
      const holder: { stream: PrivateStream | null } = { stream: null };
      const stream = this.venue.openPrivateStream(opened.creds, (event) => this.onStreamEvent(link, opened.creds, holder.stream, event));
      holder.stream = stream;
      this.streams.set(link.id, { stream, userId: link.user_id });
      stream.start();
    }
  }

  streamFor(linkId: string): PrivateStream | undefined {
    return this.streams.get(linkId)?.stream;
  }

  private onStreamEvent(link: LinkRow, creds: VenueCredentials, stream: PrivateStream | null, event: PrivateEvent): void {
    try {
      switch (event.kind) {
        case 'order':
          for (const o of event.orders) this.orders.applyVenueOrder(o, 'venue_ws', link.id);
          return;
        case 'execution':
          this.orders.applyExecutions(event.executions, 'venue_ws', link.id);
          return;
        case 'wallet':
          this.store.upsertBalances(link.id, link.user_id, event.balances, event.at);
          return;
        case 'position':
          this.store.upsertPositions(link.id, link.user_id, event.positions);
          return;
        case 'connected':
          // Not trusted until the REST resync (open orders, executions since last seen, balances, positions) is done.
          this.orders
            .resync(link, creds)
            .then(() => stream?.markTrusted())
            .catch((error: unknown) => this.d.logger.warn('LIVE resync after reconnect failed; the stream stays untrusted until the next pass', { linkId: link.id, error: error instanceof Error ? error.name : 'error' }));
          return;
        case 'disconnected':
          return;
      }
    } catch (error) {
      this.d.logger.warn('LIVE stream event could not be applied', { kind: event.kind, error: error instanceof Error ? error.message : 'error' });
    }
  }

  /** Called inside the account-deletion transaction before it removes venue credentials. */
  assertAccountCanDelete(userId: string): void {
    if (this.store.hasOpenOrdersForUser(userId)) {
      throw new AppError(ErrorCodes.LIVE_OPEN_ORDERS, 'Сначала отмените открытые заявки LIVE и дождитесь подтверждения их статуса.', 409);
    }
  }

  /**
   * Unlink: refused while orders placed with this link are not terminal (their fills would no longer be
   * recorded); otherwise stop the stream and wipe the sealed secret. Sends nothing to the venue.
   */
  unlink(userId: string, linkId: string): boolean {
    const link = this.store.link(userId, linkId);
    if (link === undefined) return false;
    const open = this.store.openOrdersOfLink(linkId);
    if (open.length > 0) throw new AppError(ErrorCodes.LIVE_OPEN_ORDERS, 'This venue link still has open orders: cancel them first (POST /v1/live/links/{id}/cancel-all), then unlink', 409, { orders: open.map((o) => ({ orderId: o.id, state: o.state })) });
    const entry = this.streams.get(linkId);
    if (entry !== undefined && entry.userId === userId) {
      entry.stream.stop();
      this.streams.delete(linkId);
    }
    return this.links.unlink(userId, linkId);
  }

  /** Cancels every non-terminal order of the user's link (risk-reducing; see the cancel path in gates.ts). */
  async cancelAll(userId: string, linkId: string): Promise<Array<{ orderId: string; state: string; error: string | null }>> {
    if (this.store.link(userId, linkId) === undefined) throw new AppError(ErrorCodes.NOT_FOUND, 'Not found', 404);
    const out: Array<{ orderId: string; state: string; error: string | null }> = [];
    for (const order of this.store.openOrdersOfLink(linkId)) {
      try {
        const view = await this.orders.cancel(userId, order.id);
        out.push({ orderId: order.id, state: view.state, error: null });
      } catch (error) {
        out.push({ orderId: order.id, state: order.state, error: error instanceof AppError ? error.code : error instanceof LiveClosedError ? 'LIVE_TRADING_CLOSED' : 'VENUE_UNAVAILABLE' });
      }
    }
    return out;
  }
}
