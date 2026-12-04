import { REMOTE_SNAPSHOT_NAME_RE } from '../ops/remote-backup.ts';
import type { RemoteBackupConfig } from '../ops/remote-backup.ts';
import type { JitterMode } from '../common/backoff.ts';
import { Decimal } from '../common/decimal.ts';
import { ConfigError } from '../common/errors.ts';
import type { LogLevel } from '../common/logger.ts';
import { readPasskeyConfig } from '../security/webauthn/passkey-config.ts';
import type { PasskeyConfig } from '../security/webauthn/passkey-config.ts';
import type { ComplianceConfig } from '../compliance/config.ts';
import { normalizeCountry } from '../compliance/config.ts';

export type Env = Readonly<Record<string, string | undefined>>;

export interface RateLimitConfig {
  readonly capacity: number;
  readonly refillPerSec: number;
}

/** Feed settings of ONE pair (MarketDataService works per pair). */
export interface MarketConfig {
  readonly wsUrl: string;
  readonly symbol: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  readonly depth: number;
  readonly staleAfterMs: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
  readonly subscribeTimeoutMs: number;
  readonly connectTimeoutMs: number;
  readonly reconnect: { readonly baseMs: number; readonly maxMs: number; readonly jitter: JitterMode };
  readonly stableConnectionMs: number;
  readonly maxBookLevelsPerSide: number;
}

export interface PairConfig {
  readonly symbol: string;
  readonly baseAsset: string;
  readonly quoteAsset: string;
  /**
   * CoinGecko id of the base asset ("bitcoin"). The app links a coin to this pair by id, never by
   * ticker: tickers are not unique on CoinGecko (bridged and look-alike tokens reuse "ETH", "SOL").
   * null = the pair is not linked to any coin page.
   */
  readonly coinId: string | null;
}

/** CoinGecko ids of well-known base assets; other assets need an explicit id in MARKET_PAIRS. */
export const KNOWN_COIN_IDS: Readonly<Record<string, string>> = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  SOL: 'solana',
  XRP: 'ripple',
  BNB: 'binancecoin',
  DOGE: 'dogecoin',
  ADA: 'cardano',
  TRX: 'tron',
  TON: 'the-open-network',
  LTC: 'litecoin',
  AVAX: 'avalanche-2',
  DOT: 'polkadot',
  LINK: 'chainlink',
};

/** Trading rules of a pair. Taken from Bybit's public instruments-info when possible. */
export interface PairRules {
  readonly tickSize: Decimal;
  readonly qtyStep: Decimal;
  readonly minQty: Decimal;
}

export interface MarketsConfig {
  readonly pairs: readonly PairConfig[];
  /** All pairs share one quote asset: balances and the portfolio are valued in it. */
  readonly quoteAsset: string;
  /** live = real Bybit/CoinGecko; simulated = local imitations (dev only, shown in the app as such). */
  readonly dataMode: 'live' | 'simulated';
  readonly restUrl: string;
  readonly fetchInstruments: boolean;
  readonly instrumentsRefreshMs: number;
  readonly fallbackRules: PairRules;
}

export interface SpreadSettings {
  readonly bidPercent: Decimal;
  readonly askPercent: Decimal;
  readonly maxRawSpreadPercent: Decimal;
}

/** FUTURES_MAX_LEVERAGE_BY_PAIR="BTCUSDT:20,ETHUSDT:10": per-pair maximum leverage (1–20, a configured pair only). */
function futuresLeverageByPair(r: Reader, symbols: readonly string[]): Record<string, number> {
  const text = r.str('FUTURES_MAX_LEVERAGE_BY_PAIR', '', /^([A-Z0-9]{4,20}:\d{1,2})?(,[A-Z0-9]{4,20}:\d{1,2})*$/);
  const out: Record<string, number> = {};
  for (const part of text === '' ? [] : text.split(',')) {
    const [symbol = '', value = ''] = part.split(':');
    const leverage = Number(value);
    if (!symbols.includes(symbol) || !Number.isInteger(leverage) || leverage < 1 || leverage > 20) {
      r.problems.push(`FUTURES_MAX_LEVERAGE_BY_PAIR entry "${part}" must be a configured pair with leverage 1–20`);
      continue;
    }
    out[symbol] = leverage;
  }
  return out;
}

export interface DemoConfig {
  readonly feePercent: Decimal;
  readonly initialQuoteBalance: Decimal;
  readonly minNotional: Decimal;
  readonly maxNotional: Decimal;
  readonly defaultMaxSlippagePercent: Decimal;
  readonly maxSlippagePercentLimit: Decimal;
  /** Fractional digits kept for amounts in the quote asset (USDT). */
  readonly quotePrecision: number;
  /** Phase 5: open limit orders per account. */
  readonly maxOpenOrders: number;
  /** Phase 5: a limit price may differ from the current VeltriX price by at most this, %. */
  readonly limitPriceBandPercent: Decimal;
  /** Phase 5: how often open limit orders are checked against the live price, ms. */
  readonly limitCheckMs: number;
  /** Futures simulator risk limits (virtual funds): open positions per account. */
  readonly futuresMaxOpenPositions: number;
  /** Futures simulator: total isolated margin may be at most this share (%) of the account's DEMO equity. */
  readonly futuresMaxMarginSharePercent: Decimal;
  /** Futures simulator: a lower maximum leverage for some pairs (symbol → leverage); other pairs use the global maximum. */
  readonly futuresMaxLeverageByPair: Readonly<Record<string, number>>;
}

export interface ApiConfig {
  readonly bodyLimitBytes: number;
  readonly requestTimeoutMs: number;
  readonly rateLimit: RateLimitConfig;
  readonly orderRateLimit: RateLimitConfig;
  readonly corsAllowedOrigins: readonly string[];
  /** Phase 6: folder with the website build (expo export -p web); empty = the server serves no site. */
  readonly webDistDir: string;
  /** Phase 10: Strict-Transport-Security max-age in seconds; 0 = the header is not sent. */
  readonly hstsMaxAgeSeconds: number;
}

export interface AuthConfig {
  /** log2 of the scrypt cost N. */
  readonly scryptCost: number;
  readonly sessionTtlMs: number;
  /**
   * Website sessions (Phase 6): the token travels in an HttpOnly cookie, never readable by page
   * scripts. `Secure` must stay on in production (https); WEB_COOKIE_SECURE=false only for http dev.
   */
  readonly webCookieSecure: boolean;
  /** Register/login attempts per IP. */
  readonly rateLimit: { readonly capacity: number; readonly perMinute: number };
  /** Failed logins in a row for one e-mail FROM ONE ADDRESS before that pair is locked (Phase 10). */
  readonly maxLoginFailures: number;
  readonly lockoutMs: number;
  /** New accounts per IP address in 24 h (sliding). Generous: mobile carriers share addresses. */
  readonly registrationsPerIpPerDay: number;
  /**
   * Phase 10. Hard limit on a session's age: a sliding session never lives longer than this, even if
   * it is used every day. Optional so that older code and tests keep working; default 90 days.
   */
  readonly sessionMaxAgeMs?: number;
  /**
   * Phase 10. Failed logins for one e-mail from ANY addresses before the e-mail is locked for everybody.
   * Much higher than `maxLoginFailures`, so one attacker can not lock somebody else's account.
   * Default 10 x maxLoginFailures.
   */
  readonly maxLoginFailuresPerEmail?: number;
  /**
   * Phase 10. Secret kept OUTSIDE the database (SERVER_SECRET). It keys the hashes of IP addresses and
   * e-mail codes. Without it a key stored in the database itself is used, and a copy of the database
   * then contains everything needed to undo those hashes.
   */
  readonly serverSecret?: string | undefined;
}

export type EmailProviderName = 'none' | 'log' | 'outbox' | 'resend' | 'webhook';

/** E-mail address verification. Unverified accounts can use everything except AI. */
export interface EmailConfig {
  readonly verification: 'required' | 'off';
  readonly provider: EmailProviderName;
  /** Sender address (resend). Not a secret. */
  readonly from: string | undefined;
  /** Secret of the e-mail service (resend). Never logged or returned. */
  readonly apiKey: string | undefined;
  /** Own relay that sends the e-mail (JSON POST). Secret: never returned. */
  readonly webhookUrl: string | undefined;
  /** Development and tests only: codes are appended to this JSON-lines file instead of being e-mailed. */
  readonly outboxPath: string | undefined;
  readonly codeTtlMs: number;
  readonly resendCooldownMs: number;
  readonly maxSendsPerDay: number;
  readonly maxAttempts: number;
}

/**
 * Operator access to monitoring (/v1/ops/*). Without any token the endpoints do not exist.
 * `token` may do everything (including the paid AI probe); `readOnlyToken` (Phase 10) may only read:
 * dashboards and alerting get that one, so a leaked monitoring token can not spend money.
 */
export interface OpsConfig {
  readonly token: string | undefined;
  /** Phase 12: how often the books are reconciled (0 — only on request) and how many users are checked in detail each time. */
  /** Final release: these accounts get the admin role (when they exist / register). Lower-case e-mails. */
  readonly adminEmails: readonly string[];
  readonly reconcileIntervalMs: number;
  readonly reconcileSampleUsers: number;
  readonly readOnlyToken?: string | undefined;
}

export interface WsConfig {
  readonly path: string;
  readonly maxClients: number;
  readonly maxConnectionsPerIp: number;
  readonly maxPayloadBytes: number;
  readonly allowedOrigins: readonly string[];
  readonly broadcastIntervalMs: number;
  readonly pingIntervalMs: number;
  readonly maxBufferedBytes: number;
  readonly maxDepth: number;
  readonly messageRate: RateLimitConfig;
}

export interface CoinGeckoConfig {
  readonly baseUrl: string;
  readonly apiKey: string | undefined;
  readonly plan: 'demo' | 'pro';
  readonly upstreamPerMinute: number;
  readonly cacheMaxEntries: number;
  readonly staleMaxMs: number;
  readonly timeoutMs: number;
}

export interface AlertsConfig {
  readonly checkIntervalMs: number;
  readonly maxPerUser: number;
}

/** none = AI off; anthropic = Claude Messages API; openai_compatible = any OpenAI-style Chat Completions API. */
export type AiProviderName = 'none' | 'anthropic' | 'openai_compatible';

export interface AiConfig {
  readonly provider: AiProviderName;
  /** Server-side secret. Never logged, never sent to the app. Optional only for a local model on this machine. */
  readonly apiKey: string | undefined;
  readonly model: string | undefined;
  readonly baseUrl: string;
  readonly maxOutputTokens: number;
  /** For reasoning models (Groq gpt-oss, Qwen 3): how much to think before answering. 'default' = not sent. */
  readonly reasoningEffort: 'default' | 'none' | 'low' | 'medium' | 'high';
  readonly temperature: number;
  /** Total time for one answer, retries included. */
  readonly timeoutMs: number;
  /** Extra attempts after a quick transient failure (5xx, overload, 429 with Retry-After, network). */
  readonly maxRetries: number;
  readonly userDailyRequests: number;
  readonly userDailyTokens: number;
  readonly globalDailyTokens: number;
  readonly userRequestsPerMinute: number;
  readonly maxConcurrent: number;
  readonly maxInputChars: number;
  readonly historyMessages: number;
  /** Dialogs untouched for this many days are deleted; 0 = keep until the user deletes them. */
  readonly historyRetentionDays: number;
  /** Provider price in USD per million tokens (from the provider's price list); null = cost not tracked. */
  readonly priceInputPerMTok: number | null;
  readonly priceOutputPerMTok: number | null;
  /** Server-wide daily spend cap in USD (needs both prices); null = only the token budget applies. */
  readonly dailyCostLimitUsd: number | null;
}

const AI_DEFAULT_BASE_URL: Record<AiProviderName, string> = {
  none: 'https://api.anthropic.com',
  anthropic: 'https://api.anthropic.com',
  openai_compatible: 'https://api.openai.com/v1',
};

/** A model server on this machine (e.g. a self-hosted model) may use plain http and needs no key. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch {
    return false;
  }
}

export interface SupportConfig {
  /** Public contact address shown in the app. Not a secret. */
  readonly email: string | undefined;
  /** Where new tickets are forwarded (helpdesk or chat webhook). Secret: it is never returned by the API. */
  readonly webhookUrl: string | undefined;
}

/** Phase 12: reference price sources next to the execution feed (see src/liquidity). */
export type LiquidityVenueId = 'okx' | 'kraken' | 'coinbase';
export interface LiquidityConfig {
  /** Empty = the comparison is off. */
  readonly sources: readonly LiquidityVenueId[];
  readonly baseUrls: Readonly<Record<LiquidityVenueId, string>>;
  readonly pollMs: number;
  readonly timeoutMs: number;
  /** A venue's price older than this is not used. */
  readonly staleAfterMs: number;
  readonly maxBackoffMs: number;
  /** A larger difference between the execution price and the venues' median is reported. */
  readonly maxDeviationPercent: Decimal;
  /** How many live venues make a comparison (one alone could be the wrong one). */
  readonly minSources: number;
  /** off — no check; warn — report; block — also refuse new DEMO orders on that pair. */
  readonly guard: 'off' | 'warn' | 'block';
}

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly trustProxy: boolean;
  /**
   * Phase 10 (TRUST_PROXY_HOPS). How many trusted proxies sit in front of the server. 0 = legacy: the
   * LEFTMOST X-Forwarded-For entry is used, which a client can forge. N >= 1: the entry N places from
   * the right (the one your own proxy wrote). Optional so that older code and tests keep working.
   */
  readonly trustProxyHops?: number;
  readonly databasePath: string;
  /** Phase 6: automatic verified database backups (intervalHours 0 = off). */
  readonly backup: { readonly intervalHours: number; readonly dir: string; readonly keep: number };
  /** Off-site encrypted snapshots for hosting without a persistent disk (src/ops/remote-backup.ts). */
  readonly remoteBackup: RemoteBackupConfig;
  /** Feed settings; `symbol`/`baseAsset` are those of the first (default) pair. */
  readonly market: MarketConfig;
  readonly markets: MarketsConfig;
  readonly spread: SpreadSettings;
  readonly demo: DemoConfig;
  readonly api: ApiConfig;
  readonly auth: AuthConfig;
  readonly ws: WsConfig;
  readonly coingecko: CoinGeckoConfig;
  readonly alerts: AlertsConfig;
  readonly ai: AiConfig;
  readonly support: SupportConfig;
  readonly email: EmailConfig;
  readonly ops: OpsConfig;
  readonly liquidity: LiquidityConfig;
  /** Passkeys (WebAuthn): RP ID, allowed origins; optional so that older code and tests keep working. */
  readonly passkeys?: PasskeyConfig;
  /** Compliance layer (KYC/AML readiness); optional so that older code and tests keep working (then: everything live is denied). */
  readonly compliance?: ComplianceConfig;
  /** Phase 10: notices about outages and suspicious traffic (optional for older code and tests). */
  readonly incidents?: IncidentConfig;
  /** LIVE trading infrastructure (src/live-trading). Off by default; optional for older code and tests. */
  readonly live?: LiveConfig;
  readonly securityMonitor?: SecurityMonitorConfig;
}

/** Phase 10: where outage notices go. Without a webhook they are only logged. */
export interface IncidentConfig {
  readonly webhookUrl: string | undefined;
  /** The same kind of notice is not repeated more often than this, ms. */
  readonly cooldownMs: number;
  /** Market data that stays not-live this long is an incident, ms. */
  readonly marketDownAfterMs: number;
  /** This many server errors (5xx) within one minute is an incident. */
  readonly errorBurstPerMin: number;
}

/**
 * LIVE trading (docs/live/LIVE-ARCHITECTURE.md). Everything defaults to CLOSED: LIVE_TRADING_ENABLED is
 * only one of several gates (docs/live/RELEASE-GATES.md); no venue request is made while any is closed.
 */
export interface LiveConfig {
  readonly enabled: boolean;
  readonly venueEnv: 'mainnet' | 'testnet';
  /** Loopback-only overrides for local contract tests (refused in production). */
  readonly restUrlOverride: string | undefined;
  readonly wsUrlOverride: string | undefined;
  /** Signed-off release gates (JSON). Absent = every gate closed. */
  readonly gatesFile: string | undefined;
  /** Ed25519 public key (base64 of the SPKI DER) that must have signed the gates file. Absent = all gates closed. */
  readonly gatesPublicKey: string | undefined;
  /** Detached signature of the gates file (base64). Default: the gates file path + ".sig". */
  readonly gatesSignatureFile: string | undefined;
  /** Read-only external approval trust policy. Required for mainnet. */
  readonly gatesAuthorityFile: string | undefined;
  /** Optional SHA-256 (hex) the gates file must match. */
  readonly gatesFileSha256: string | undefined;
  /** Symbols LIVE orders may use; empty = none. */
  readonly allowedSymbols: readonly string[];
  /** Derivatives (linear) need this AND the admin flag live_derivatives. */
  readonly derivativesEnabled: boolean;
  readonly maxOrderNotional: Decimal;
  readonly maxDailyNotionalPerUser: Decimal;
  readonly maxDailyNotionalGlobal: Decimal;
  /** Market orders: notional is estimated at the reference price plus this buffer, %. */
  readonly marketPriceBufferPercent: Decimal;
  readonly recvWindowMs: number;
  readonly reconcileIntervalMs: number;
  /** An order still UNKNOWN (venue has no record of its orderLinkId) after this long is closed as REJECTED and flagged. */
  readonly unknownGraceMs: number;
  /** API Broker id for the documented Referer header; undefined = not sent. */
  readonly brokerId: string | undefined;
  readonly oauth: { readonly clientId: string | undefined; readonly clientSecret: string | undefined; readonly redirectUri: string | undefined };
}

/** Phase 10: thresholds of the suspicious-traffic monitor (per address, per minute). */
export interface SecurityMonitorConfig {
  readonly notFoundPerMin: number;
  readonly unauthorizedPerMin: number;
  readonly rateLimitedPerMin: number;
}

class Reader {
  readonly problems: string[] = [];
  private readonly env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  private raw(name: string): string | undefined {
    const value = this.env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  }

  str(name: string, fallback: string, pattern?: RegExp): string {
    const value = this.raw(name) ?? fallback;
    if (pattern !== undefined && !pattern.test(value)) {
      this.problems.push(`${name} has an invalid format`);
      return fallback;
    }
    return value;
  }

  optionalStr(name: string): string | undefined {
    return this.raw(name);
  }

  int(name: string, fallback: number, min: number, max: number): number {
    const text = this.raw(name);
    if (text === undefined) return fallback;
    if (!/^-?\d+$/.test(text)) {
      this.problems.push(`${name} must be an integer`);
      return fallback;
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      this.problems.push(`${name} must be between ${min} and ${max}`);
      return fallback;
    }
    return value;
  }

  dec(name: string, fallback: string, min: string, max: string, options: { exclusiveMin?: boolean } = {}): Decimal {
    const text = this.raw(name) ?? fallback;
    const value = Decimal.tryParse(text);
    const lo = Decimal.parse(min);
    const hi = Decimal.parse(max);
    if (value === null) {
      this.problems.push(`${name} must be a plain decimal number (no exponent)`);
      return Decimal.parse(fallback);
    }
    const belowMin = options.exclusiveMin === true ? value.lte(lo) : value.lt(lo);
    if (belowMin || value.gt(hi)) {
      this.problems.push(`${name} must be ${options.exclusiveMin === true ? '>' : '>='} ${min} and <= ${max}`);
      return Decimal.parse(fallback);
    }
    return value;
  }

  optionalDec(name: string, min: string, max: string): Decimal | undefined {
    if (this.raw(name) === undefined) return undefined;
    return this.dec(name, min, min, max);
  }

  bool(name: string, fallback: boolean): boolean {
    const text = this.raw(name)?.toLowerCase();
    if (text === undefined) return fallback;
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
    this.problems.push(`${name} must be true or false`);
    return fallback;
  }

  oneOf<T extends string>(name: string, fallback: T, allowed: readonly T[]): T {
    const text = this.raw(name);
    if (text === undefined) return fallback;
    const match = allowed.find((candidate) => candidate === text);
    if (match === undefined) {
      this.problems.push(`${name} must be one of: ${allowed.join(', ')}`);
      return fallback;
    }
    return match;
  }

  list(name: string, fallback = ''): string[] {
    const text = this.raw(name) ?? fallback;
    return text.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  }

  url(name: string, fallback: string | undefined, options: { httpsOnly: boolean }): string | undefined {
    const text = this.raw(name) ?? fallback;
    if (text === undefined) return undefined;
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      this.problems.push(`${name} must be an absolute URL`);
      return fallback;
    }
    const allowed = options.httpsOnly ? ['https:'] : ['https:', 'http:'];
    if (!allowed.includes(parsed.protocol) || parsed.username !== '' || parsed.password !== '') {
      this.problems.push(`${name} must be an ${options.httpsOnly ? 'https://' : 'http(s)://'} URL without credentials`);
      return fallback;
    }
    return text.replace(/\/+$/, '');
  }
}

const PAIR_RE = /^([A-Z0-9]{2,10})\/([A-Z0-9]{2,10})(?:=([a-z0-9][a-z0-9-]{0,79}))?$/;

/**
 * Reads and validates the environment. Every problem is reported at once. Nothing secret is ever
 * echoed in an error message.
 */
export function loadConfig(env: Env): AppConfig {
  const r = new Reader(env);

  const nodeEnv = r.oneOf('NODE_ENV', 'development', ['development', 'test', 'production'] as const);
  const production = nodeEnv === 'production';
  const allowInsecureUpstreams = r.bool('ALLOW_INSECURE_FEED', false) && !production;

  // ---- markets
  const pairs: PairConfig[] = [];
  for (const item of r.list('MARKET_PAIRS', 'BTC/USDT,ETH/USDT,SOL/USDT')) {
    const match = PAIR_RE.exec(item);
    if (match === null) {
      r.problems.push('MARKET_PAIRS must be a comma-separated list like BTC/USDT,ETH/USDT (optionally with a CoinGecko id: ARB/USDT=arbitrum)');
      continue;
    }
    const baseAsset = match[1] ?? '';
    const quoteAsset = match[2] ?? '';
    const coinId = match[3] ?? KNOWN_COIN_IDS[baseAsset] ?? null;
    if (!pairs.some((p) => p.symbol === `${baseAsset}${quoteAsset}`)) pairs.push({ symbol: `${baseAsset}${quoteAsset}`, baseAsset, quoteAsset, coinId });
  }
  if (pairs.length === 0) r.problems.push('MARKET_PAIRS must contain at least one pair');
  if (pairs.length > 20) r.problems.push('MARKET_PAIRS supports at most 20 pairs');
  const quoteAsset = pairs[0]?.quoteAsset ?? 'USDT';
  if (pairs.some((p) => p.quoteAsset !== quoteAsset)) r.problems.push('All MARKET_PAIRS must use the same quote asset');
  if (pairs.some((p) => p.baseAsset === quoteAsset)) r.problems.push('A base asset in MARKET_PAIRS can not equal the quote asset');
  const dataMode = r.oneOf('MARKET_DATA_MODE', 'live', ['live', 'simulated'] as const);
  if (dataMode === 'simulated' && production) r.problems.push('MARKET_DATA_MODE=simulated is not allowed when NODE_ENV=production');

  const wsUrl = r.str('BYBIT_WS_URL', 'wss://stream.bybit.com/v5/public/spot');
  if (!/^wss?:\/\/[^\s]+$/.test(wsUrl)) r.problems.push('BYBIT_WS_URL must be a ws:// or wss:// URL');
  if (wsUrl.startsWith('ws://') && !allowInsecureUpstreams) {
    r.problems.push('BYBIT_WS_URL must use wss:// (ws:// is allowed only with ALLOW_INSECURE_FEED=true outside production)');
  }
  const restUrl = r.url('BYBIT_REST_URL', 'https://api.bybit.com', { httpsOnly: !allowInsecureUpstreams }) ?? 'https://api.bybit.com';
  const depth = r.int('ORDERBOOK_DEPTH', 50, 1, 1000);
  if (![1, 50, 200, 1000].includes(depth)) r.problems.push('ORDERBOOK_DEPTH must be 1, 50, 200 or 1000 for Bybit spot');

  const heartbeatIntervalMs = r.int('HEARTBEAT_INTERVAL_MS', 20_000, 1_000, 60_000);
  const heartbeatTimeoutMs = r.int('HEARTBEAT_TIMEOUT_MS', 45_000, 2_000, 300_000);
  if (heartbeatTimeoutMs <= heartbeatIntervalMs) r.problems.push('HEARTBEAT_TIMEOUT_MS must be greater than HEARTBEAT_INTERVAL_MS');
  const reconnectBaseMs = r.int('RECONNECT_BASE_MS', 1_000, 100, 60_000);
  const reconnectMaxMs = r.int('RECONNECT_MAX_MS', 30_000, 100, 600_000);
  if (reconnectMaxMs < reconnectBaseMs) r.problems.push('RECONNECT_MAX_MS must not be smaller than RECONNECT_BASE_MS');
  const jitter = r.oneOf('RECONNECT_JITTER', 'equal', ['equal', 'full', 'none'] as const);
  const staleAfterMs = r.int('MARKET_STALE_MS', 5_000, 500, 600_000);
  const first = pairs[0] ?? { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT' };

  const market: MarketConfig = {
    wsUrl,
    symbol: first.symbol,
    baseAsset: first.baseAsset,
    quoteAsset: first.quoteAsset,
    depth,
    staleAfterMs,
    heartbeatIntervalMs,
    heartbeatTimeoutMs,
    subscribeTimeoutMs: r.int('SUBSCRIBE_TIMEOUT_MS', 10_000, 500, 120_000),
    connectTimeoutMs: r.int('CONNECT_TIMEOUT_MS', 10_000, 500, 120_000),
    reconnect: { baseMs: reconnectBaseMs, maxMs: reconnectMaxMs, jitter },
    stableConnectionMs: r.int('STABLE_CONNECTION_MS', 30_000, 1_000, 3_600_000),
    maxBookLevelsPerSide: Math.max(depth * 2, 100),
  };

  const qtyStep = r.dec('QTY_STEP', '0.000001', '0', '1000', { exclusiveMin: true });
  const minQty = r.dec('MIN_ORDER_QTY', '0.00005', '0', '1000000', { exclusiveMin: true });
  if (!minQty.isMultipleOf(qtyStep)) r.problems.push('MIN_ORDER_QTY must be a multiple of QTY_STEP');
  const markets: MarketsConfig = {
    pairs,
    quoteAsset,
    dataMode,
    restUrl,
    fetchInstruments: r.bool('INSTRUMENTS_FETCH', true),
    instrumentsRefreshMs: r.int('INSTRUMENTS_REFRESH_MS', 3_600_000, 60_000, 86_400_000),
    fallbackRules: { tickSize: r.dec('TICK_SIZE', '0.01', '0', '1000', { exclusiveMin: true }), qtyStep, minQty },
  };

  // ---- spread
  const spreadPercent = r.dec('SPREAD_PERCENT', '0.10', '0', '10');
  const bidOverride = r.optionalDec('BID_SPREAD_PERCENT', '0', '10');
  const askOverride = r.optionalDec('ASK_SPREAD_PERCENT', '0', '10');
  const spread: SpreadSettings = {
    bidPercent: bidOverride ?? spreadPercent,
    askPercent: askOverride ?? spreadPercent,
    maxRawSpreadPercent: r.dec('MAX_RAW_SPREAD_PERCENT', '1', '0', '50', { exclusiveMin: true }),
  };

  // ---- demo trading
  const minNotional = r.dec('MIN_ORDER_NOTIONAL', '5', '0', '1000000000');
  const maxNotional = r.dec('MAX_ORDER_NOTIONAL', '100000', '0', '1000000000', { exclusiveMin: true });
  if (minNotional.gt(maxNotional)) r.problems.push('MIN_ORDER_NOTIONAL must not exceed MAX_ORDER_NOTIONAL');
  const demo: DemoConfig = {
    feePercent: r.dec('DEMO_FEE_PERCENT', '0.10', '0', '5'),
    initialQuoteBalance: r.dec('DEMO_INITIAL_QUOTE_BALANCE', '10000', '0', '1000000000'),
    minNotional,
    maxNotional,
    defaultMaxSlippagePercent: r.dec('DEMO_DEFAULT_MAX_SLIPPAGE_PERCENT', '1', '0', '10', { exclusiveMin: true }),
    maxSlippagePercentLimit: r.dec('DEMO_MAX_SLIPPAGE_PERCENT_LIMIT', '10', '0', '100', { exclusiveMin: true }),
    quotePrecision: r.int('QUOTE_PRECISION', 8, 0, 12),
    maxOpenOrders: r.int('DEMO_MAX_OPEN_ORDERS', 50, 1, 500),
    limitPriceBandPercent: r.dec('DEMO_LIMIT_PRICE_BAND_PERCENT', '50', '0', '95', { exclusiveMin: true }),
    limitCheckMs: r.int('DEMO_LIMIT_CHECK_MS', 1_000, 100, 60_000),
    futuresMaxOpenPositions: r.int('FUTURES_MAX_OPEN_POSITIONS', 20, 1, 100),
    futuresMaxMarginSharePercent: r.dec('FUTURES_MAX_MARGIN_SHARE_PERCENT', '90', '0', '100', { exclusiveMin: true }),
    futuresMaxLeverageByPair: futuresLeverageByPair(r, pairs.map((p) => p.symbol)),
  };
  if (demo.defaultMaxSlippagePercent.gt(demo.maxSlippagePercentLimit)) {
    r.problems.push('DEMO_DEFAULT_MAX_SLIPPAGE_PERCENT must not exceed DEMO_MAX_SLIPPAGE_PERCENT_LIMIT');
  }

  // ---- HTTP API and accounts
  const corsAllowedOrigins = r.list('CORS_ALLOWED_ORIGINS');
  if (corsAllowedOrigins.some((origin) => origin === '*' || !/^https?:\/\/[^\s/]+$/.test(origin))) {
    r.problems.push('CORS_ALLOWED_ORIGINS must list exact origins like https://app.example.com ("*" is not allowed)');
  }
  const api: ApiConfig = {
    bodyLimitBytes: r.int('API_BODY_LIMIT_BYTES', 16_384, 1_024, 1_048_576),
    requestTimeoutMs: r.int('API_REQUEST_TIMEOUT_MS', 15_000, 1_000, 120_000),
    rateLimit: { capacity: r.int('RATE_LIMIT_BURST', 60, 1, 10_000), refillPerSec: r.int('RATE_LIMIT_PER_SEC', 20, 1, 10_000) },
    orderRateLimit: { capacity: r.int('ORDER_RATE_LIMIT_BURST', 10, 1, 1_000), refillPerSec: r.int('ORDER_RATE_LIMIT_PER_SEC', 2, 1, 1_000) },
    corsAllowedOrigins,
    webDistDir: r.str('WEB_DIST_DIR', ''),
    // 180 days in production (browsers ignore the header on plain http, so it is harmless behind a proxy).
    hstsMaxAgeSeconds: r.int('HSTS_MAX_AGE_SECONDS', production ? 15_552_000 : 0, 0, 63_072_000),
  };
  const scryptCost = r.int('PASSWORD_SCRYPT_COST', 15, 10, 20);
  if (production && scryptCost < 15) r.problems.push('PASSWORD_SCRYPT_COST must be at least 15 when NODE_ENV=production');
  if (production && !r.bool('WEB_COOKIE_SECURE', true)) r.problems.push('WEB_COOKIE_SECURE=false is for http development only, not for NODE_ENV=production');
  const sessionTtlMs = r.int('SESSION_TTL_DAYS', 30, 1, 365) * 86_400_000;
  const sessionMaxAgeMs = r.int('SESSION_MAX_AGE_DAYS', 90, 1, 3_650) * 86_400_000;
  if (sessionMaxAgeMs < sessionTtlMs) r.problems.push('SESSION_MAX_AGE_DAYS must not be smaller than SESSION_TTL_DAYS');
  const maxLoginFailures = r.int('LOGIN_MAX_FAILURES', 5, 1, 100);
  const serverSecret = r.optionalStr('SERVER_SECRET');
  if (serverSecret !== undefined && !/^[^\s]{32,256}$/.test(serverSecret)) r.problems.push('SERVER_SECRET must be 32-256 characters without spaces (for example: openssl rand -base64 48)');
  const auth: AuthConfig = {
    scryptCost,
    sessionTtlMs,
    sessionMaxAgeMs,
    webCookieSecure: r.bool('WEB_COOKIE_SECURE', true),
    rateLimit: { capacity: r.int('AUTH_RATE_LIMIT_BURST', 10, 1, 10_000), perMinute: r.int('AUTH_RATE_LIMIT_PER_MIN', 10, 1, 10_000) },
    maxLoginFailures,
    maxLoginFailuresPerEmail: r.int('LOGIN_MAX_FAILURES_PER_EMAIL', maxLoginFailures * 10, 1, 10_000),
    lockoutMs: r.int('LOGIN_LOCKOUT_MS', 900_000, 1_000, 86_400_000),
    registrationsPerIpPerDay: r.int('REGISTRATIONS_PER_IP_PER_DAY', 20, 1, 100_000),
    serverSecret,
  };

  // ---- WebSocket API
  const ws: WsConfig = {
    path: r.str('WS_PATH', '/ws', /^\/[A-Za-z0-9/_-]*$/),
    maxClients: r.int('WS_MAX_CLIENTS', 1_000, 1, 100_000),
    maxConnectionsPerIp: r.int('WS_MAX_CONNECTIONS_PER_IP', 20, 1, 10_000),
    maxPayloadBytes: r.int('WS_MAX_PAYLOAD_BYTES', 4_096, 128, 1_048_576),
    allowedOrigins: r.list('WS_ALLOWED_ORIGINS'),
    broadcastIntervalMs: r.int('WS_BROADCAST_INTERVAL_MS', 250, 20, 10_000),
    pingIntervalMs: r.int('WS_PING_INTERVAL_MS', 20_000, 1_000, 300_000),
    maxBufferedBytes: r.int('WS_MAX_BUFFERED_BYTES', 1_048_576, 1_024, 67_108_864),
    maxDepth: Math.min(r.int('WS_MAX_BOOK_DEPTH', 25, 1, 1000), depth),
    messageRate: { capacity: r.int('WS_MESSAGE_BURST', 20, 1, 1_000), refillPerSec: r.int('WS_MESSAGES_PER_SEC', 5, 1, 1_000) },
  };

  // ---- CoinGecko gateway
  const coingecko: CoinGeckoConfig = {
    baseUrl: r.url('COINGECKO_BASE_URL', 'https://api.coingecko.com/api/v3', { httpsOnly: !allowInsecureUpstreams }) ?? 'https://api.coingecko.com/api/v3',
    apiKey: r.optionalStr('COINGECKO_API_KEY'),
    plan: r.oneOf('COINGECKO_API_PLAN', 'demo', ['demo', 'pro'] as const),
    upstreamPerMinute: r.int('COINGECKO_UPSTREAM_PER_MIN', 25, 1, 10_000),
    cacheMaxEntries: r.int('COINGECKO_CACHE_MAX_ENTRIES', 1_000, 10, 100_000),
    staleMaxMs: r.int('COINGECKO_STALE_MAX_MS', 3_600_000, 0, 86_400_000),
    timeoutMs: r.int('COINGECKO_TIMEOUT_MS', 8_000, 500, 60_000),
  };

  const alerts: AlertsConfig = {
    checkIntervalMs: r.int('ALERTS_CHECK_INTERVAL_MS', 60_000, 1_000, 3_600_000),
    maxPerUser: r.int('ALERTS_MAX_PER_USER', 50, 1, 1_000),
  };

  // ---- AI gateway
  const aiProvider: AiProviderName = r.oneOf('AI_PROVIDER', 'none', ['none', 'anthropic', 'openai_compatible'] as const);
  const aiBaseUrlRaw = env.AI_BASE_URL?.trim();
  const aiLoopback = aiBaseUrlRaw !== undefined && aiBaseUrlRaw !== '' && isLoopbackUrl(aiBaseUrlRaw);
  const aiBaseUrl = r.url('AI_BASE_URL', AI_DEFAULT_BASE_URL[aiProvider], { httpsOnly: !allowInsecureUpstreams && !aiLoopback }) ?? AI_DEFAULT_BASE_URL[aiProvider];
  const aiApiKey = r.optionalStr('AI_API_KEY');
  const aiModel = r.optionalStr('AI_MODEL');
  if (aiApiKey !== undefined && (aiApiKey.length < 20 || aiApiKey.length > 512 || /\s/.test(aiApiKey))) {
    r.problems.push('AI_API_KEY looks invalid (expected 20-512 characters without spaces)');
  }
  if (aiProvider !== 'none' && aiApiKey === undefined && !(aiProvider === 'openai_compatible' && aiLoopback)) {
    r.problems.push('AI_API_KEY must be set when AI_PROVIDER is not none (only a local openai_compatible model on 127.0.0.1/localhost may run without a key)');
  }
  if (aiProvider !== 'none' && (aiModel === undefined || !/^[A-Za-z0-9._:/-]{2,100}$/.test(aiModel))) {
    r.problems.push('AI_MODEL must be set to the provider model id when AI_PROVIDER is not none');
  }
  const ai: AiConfig = {
    provider: aiProvider,
    apiKey: aiApiKey,
    model: aiModel,
    baseUrl: aiBaseUrl,
    maxOutputTokens: r.int('AI_MAX_OUTPUT_TOKENS', 800, 50, 8_000),
    reasoningEffort: r.oneOf('AI_REASONING_EFFORT', 'default', ['default', 'none', 'low', 'medium', 'high'] as const),
    temperature: Number(r.dec('AI_TEMPERATURE', '0.3', '0', '1').toString()),
    timeoutMs: r.int('AI_TIMEOUT_MS', 30_000, 1_000, 120_000),
    maxRetries: r.int('AI_MAX_RETRIES', 1, 0, 3),
    userDailyRequests: r.int('AI_USER_DAILY_REQUESTS', 30, 1, 10_000),
    userDailyTokens: r.int('AI_USER_DAILY_TOKENS', 40_000, 100, 10_000_000),
    globalDailyTokens: r.int('AI_GLOBAL_DAILY_TOKENS', 2_000_000, 1_000, 1_000_000_000),
    userRequestsPerMinute: r.int('AI_USER_REQUESTS_PER_MIN', 6, 1, 600),
    maxConcurrent: r.int('AI_MAX_CONCURRENT', 4, 1, 100),
    maxInputChars: r.int('AI_MAX_INPUT_CHARS', 2_000, 100, 20_000),
    historyMessages: r.int('AI_HISTORY_MESSAGES', 12, 0, 100),
    historyRetentionDays: r.int('AI_HISTORY_RETENTION_DAYS', 180, 0, 3650),
    priceInputPerMTok: toNumber(r.optionalDec('AI_PRICE_INPUT_PER_MTOK', '0', '1000')),
    priceOutputPerMTok: toNumber(r.optionalDec('AI_PRICE_OUTPUT_PER_MTOK', '0', '1000')),
    dailyCostLimitUsd: toNumber(r.optionalDec('AI_DAILY_COST_LIMIT_USD', '0.01', '1000000')),
  };
  if (ai.dailyCostLimitUsd !== null && (ai.priceInputPerMTok === null || ai.priceOutputPerMTok === null)) {
    r.problems.push('AI_DAILY_COST_LIMIT_USD needs AI_PRICE_INPUT_PER_MTOK and AI_PRICE_OUTPUT_PER_MTOK (prices from the provider price list)');
  }

  const supportEmail = r.optionalStr('SUPPORT_EMAIL');
  if (supportEmail !== undefined && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[A-Za-z]{2,24}$/.test(supportEmail)) r.problems.push('SUPPORT_EMAIL must be an e-mail address');
  const support: SupportConfig = {
    email: supportEmail,
    webhookUrl: r.url('SUPPORT_WEBHOOK_URL', undefined, { httpsOnly: !allowInsecureUpstreams }),
  };

  // ---- e-mail verification
  const verification = r.oneOf('EMAIL_VERIFICATION', 'required', ['required', 'off'] as const);
  const emailProvider = r.oneOf('EMAIL_PROVIDER', (production ? 'none' : 'log') as EmailProviderName, ['none', 'log', 'outbox', 'resend', 'webhook'] as const);
  const emailFrom = r.optionalStr('EMAIL_FROM');
  const emailApiKey = r.optionalStr('EMAIL_API_KEY');
  const emailWebhook = r.url('EMAIL_WEBHOOK_URL', undefined, { httpsOnly: !allowInsecureUpstreams });
  const outboxPath = r.optionalStr('EMAIL_OUTBOX_PATH');
  if (production && (emailProvider === 'log' || emailProvider === 'outbox')) r.problems.push(`EMAIL_PROVIDER=${emailProvider} is for development only, not for NODE_ENV=production`);
  if (production && verification === 'required' && emailProvider === 'none') {
    r.problems.push('EMAIL_VERIFICATION=required needs EMAIL_PROVIDER=resend or webhook in production (or EMAIL_VERIFICATION=off, which leaves AI open to throwaway accounts)');
  }
  if (emailProvider === 'resend' && (emailApiKey === undefined || emailFrom === undefined)) r.problems.push('EMAIL_PROVIDER=resend needs EMAIL_API_KEY and EMAIL_FROM');
  if (emailProvider === 'webhook' && emailWebhook === undefined) r.problems.push('EMAIL_PROVIDER=webhook needs EMAIL_WEBHOOK_URL');
  if (emailProvider === 'outbox' && outboxPath === undefined) r.problems.push('EMAIL_PROVIDER=outbox needs EMAIL_OUTBOX_PATH');
  if (emailFrom !== undefined && !/^([^<>\r\n]{1,80} <)?[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[A-Za-z]{2,24}>?$/.test(emailFrom)) r.problems.push('EMAIL_FROM must be an address like "VeltriX <no-reply@example.com>"');
  const email: EmailConfig = {
    verification,
    provider: emailProvider,
    from: emailFrom,
    apiKey: emailApiKey,
    webhookUrl: emailWebhook,
    outboxPath,
    codeTtlMs: r.int('EMAIL_CODE_TTL_MIN', 30, 5, 1_440) * 60_000,
    resendCooldownMs: r.int('EMAIL_RESEND_COOLDOWN_SEC', 60, 10, 3_600) * 1_000,
    maxSendsPerDay: r.int('EMAIL_MAX_SENDS_PER_DAY', 5, 1, 100),
    maxAttempts: r.int('EMAIL_CODE_MAX_ATTEMPTS', 5, 1, 20),
  };

  const opsToken = r.optionalStr('OPS_TOKEN');
  if (opsToken !== undefined && !/^[A-Za-z0-9_-]{32,256}$/.test(opsToken)) r.problems.push('OPS_TOKEN must be 32-256 characters: letters, digits, "-" or "_"');
  const opsReadOnlyToken = r.optionalStr('OPS_READONLY_TOKEN');
  if (opsReadOnlyToken !== undefined && !/^[A-Za-z0-9_-]{32,256}$/.test(opsReadOnlyToken)) r.problems.push('OPS_READONLY_TOKEN must be 32-256 characters: letters, digits, "-" or "_"');
  if (opsReadOnlyToken !== undefined && opsReadOnlyToken === opsToken) r.problems.push('OPS_READONLY_TOKEN must differ from OPS_TOKEN (otherwise it is not read-only)');
  const ops: OpsConfig = { token: opsToken, readOnlyToken: opsReadOnlyToken, adminEmails: r.list('ADMIN_EMAILS', '').map((e) => e.trim().toLowerCase()).filter((e) => e !== ''), reconcileIntervalMs: r.int('RECONCILE_INTERVAL_MS', 600_000, 0, 86_400_000), reconcileSampleUsers: r.int('RECONCILE_SAMPLE_USERS', 200, 0, 100_000) };

  const port = r.int('PORT', 8080, 0, 65_535);
  const host = r.str('HOST', '127.0.0.1', /^[A-Za-z0-9.:-]{1,253}$/);
  const logLevel = r.oneOf('LOG_LEVEL', 'info', ['debug', 'info', 'warn', 'error', 'silent'] as const);
  const trustProxy = r.bool('TRUST_PROXY', false);
  const trustProxyHops = r.int('TRUST_PROXY_HOPS', 0, 0, 10);
  if (trustProxyHops > 0 && !trustProxy) r.problems.push('TRUST_PROXY_HOPS needs TRUST_PROXY=true');
  const incidentWebhook = r.optionalStr('INCIDENT_WEBHOOK_URL');
  if (incidentWebhook !== undefined) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(incidentWebhook);
    } catch {
      parsed = null;
    }
    if (parsed === null || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') r.problems.push('INCIDENT_WEBHOOK_URL must be an https URL without credentials in it');
  }
  const incidents: IncidentConfig = {
    webhookUrl: incidentWebhook,
    cooldownMs: r.int('INCIDENT_COOLDOWN_MIN', 30, 1, 1_440) * 60_000,
    marketDownAfterMs: r.int('INCIDENT_MARKET_DOWN_SEC', 120, 10, 86_400) * 1_000,
    errorBurstPerMin: r.int('INCIDENT_ERRORS_PER_MIN', 20, 1, 100_000),
  };
  const securityMonitor: SecurityMonitorConfig = {
    notFoundPerMin: r.int('SUSPICIOUS_404_PER_MIN', 30, 5, 100_000),
    unauthorizedPerMin: r.int('SUSPICIOUS_401_PER_MIN', 30, 5, 100_000),
    rateLimitedPerMin: r.int('SUSPICIOUS_429_PER_MIN', 60, 5, 100_000),
  };
  const databasePath = r.str('DATABASE_PATH', './data/veltrix.db', /^(:memory:|[^\0]{1,1024})$/);
  if (production && databasePath === ':memory:') r.problems.push('DATABASE_PATH=:memory: is not allowed when NODE_ENV=production');

  const backup = { intervalHours: r.int('BACKUP_INTERVAL_HOURS', 0, 0, 168), dir: r.str('BACKUP_DIR', './data/backups'), keep: r.int('BACKUP_KEEP', 14, 1, 1000) };
  if (backup.intervalHours > 0 && databasePath === ':memory:') r.problems.push('BACKUP_INTERVAL_HOURS needs a database file (DATABASE_PATH is :memory:)');
  const remoteBackup: RemoteBackupConfig = {
    provider: r.oneOf('REMOTE_BACKUP', 'off', ['off', 'github'] as const),
    repo: r.optionalStr('REMOTE_BACKUP_REPO'),
    token: r.optionalStr('REMOTE_BACKUP_TOKEN'),
    key: r.optionalStr('REMOTE_BACKUP_KEY'),
    tag: r.str('REMOTE_BACKUP_TAG', 'veltrix-db', /^[A-Za-z0-9._-]{1,100}$/),
    intervalMin: r.int('REMOTE_BACKUP_INTERVAL_MIN', 5, 1, 1_440),
    keep: r.int('REMOTE_BACKUP_KEEP', 48, 1, 500),
    minSnapshot: r.optionalStr('REMOTE_BACKUP_MIN_SNAPSHOT'),
  };
  if (remoteBackup.minSnapshot !== undefined && (remoteBackup.provider !== 'github' || !REMOTE_SNAPSHOT_NAME_RE.test(remoteBackup.minSnapshot))) r.problems.push('REMOTE_BACKUP_MIN_SNAPSHOT requires REMOTE_BACKUP=github and a name veltrix-YYYYMMDD-HHMMSS.vxs');
  if (remoteBackup.provider === 'github') {
    if (remoteBackup.repo === undefined || !/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(remoteBackup.repo)) r.problems.push('REMOTE_BACKUP_REPO must be "owner/repository" (a PRIVATE repository used only for snapshots)');
    if (remoteBackup.token === undefined || remoteBackup.token.length < 20 || remoteBackup.token.length > 512 || /\s/.test(remoteBackup.token)) r.problems.push('REMOTE_BACKUP_TOKEN must be a GitHub token with "Contents: read and write" on REMOTE_BACKUP_REPO');
    if (remoteBackup.key === undefined || remoteBackup.key.length < 32) r.problems.push('REMOTE_BACKUP_KEY must be a random secret of at least 32 characters (snapshots are encrypted with it; keep a copy, without it they can not be restored)');
    if (databasePath === ':memory:') r.problems.push('REMOTE_BACKUP needs a database file (DATABASE_PATH is :memory:)');
  }
  // ---- Phase 12: reference price sources (public market data, GET only, no keys)
  const venueIds = ['okx', 'kraken', 'coinbase'] as const;
  const liquiditySources: LiquidityVenueId[] = [];
  // In tests nothing goes to the real venues unless a test points the URLs at a local imitation.
  for (const item of r.list('LIQUIDITY_SOURCES', nodeEnv === 'test' ? 'off' : 'okx,kraken,coinbase')) {
    const id = item.toLowerCase();
    if (id === 'off' || id === 'none') continue;
    if ((venueIds as readonly string[]).includes(id)) {
      if (!liquiditySources.includes(id as LiquidityVenueId)) liquiditySources.push(id as LiquidityVenueId);
    } else r.problems.push(`LIQUIDITY_SOURCES: unknown source "${item}" (known: ${venueIds.join(', ')}; "off" disables the comparison)`);
  }
  const venueUrl = (value: string | undefined, fallback: string) => (value ?? fallback).replace(/\/+$/, '');
  const liquidity: LiquidityConfig = {
    sources: liquiditySources,
    baseUrls: {
      okx: venueUrl(r.url('OKX_REST_URL', 'https://www.okx.com', { httpsOnly: !allowInsecureUpstreams }), 'https://www.okx.com'),
      kraken: venueUrl(r.url('KRAKEN_REST_URL', 'https://api.kraken.com', { httpsOnly: !allowInsecureUpstreams }), 'https://api.kraken.com'),
      coinbase: venueUrl(r.url('COINBASE_REST_URL', 'https://api.exchange.coinbase.com', { httpsOnly: !allowInsecureUpstreams }), 'https://api.exchange.coinbase.com'),
    },
    pollMs: r.int('LIQUIDITY_POLL_MS', 5_000, 200, 600_000),
    timeoutMs: r.int('LIQUIDITY_TIMEOUT_MS', 4_000, 100, 60_000),
    staleAfterMs: r.int('LIQUIDITY_STALE_AFTER_MS', 20_000, 500, 3_600_000),
    maxBackoffMs: r.int('LIQUIDITY_MAX_BACKOFF_MS', 60_000, 200, 3_600_000),
    maxDeviationPercent: r.dec('LIQUIDITY_MAX_DEVIATION_PERCENT', '1', '0.01', '50'),
    minSources: r.int('LIQUIDITY_MIN_SOURCES', 2, 1, 3),
    guard: r.oneOf('LIQUIDITY_GUARD', 'warn', ['off', 'warn', 'block'] as const),
  };
  // Passkeys (WebAuthn): see src/security/webauthn/passkey-config.ts.
  const passkeys = readPasskeyConfig(
    { PASSKEYS: r.optionalStr('PASSKEYS'), PASSKEY_RP_ID: r.optionalStr('PASSKEY_RP_ID'), PASSKEY_RP_NAME: r.optionalStr('PASSKEY_RP_NAME'), PASSKEY_ORIGINS: r.optionalStr('PASSKEY_ORIGINS'), PASSKEY_USER_VERIFICATION: r.optionalStr('PASSKEY_USER_VERIFICATION') },
    production,
    r.problems,
  );
  // ---- LIVE trading (default: closed)
  const liveRestOverride = r.optionalStr('LIVE_BYBIT_REST_URL');
  const liveWsOverride = r.optionalStr('LIVE_BYBIT_WS_URL');
  for (const [name, value] of [['LIVE_BYBIT_REST_URL', liveRestOverride], ['LIVE_BYBIT_WS_URL', liveWsOverride]] as const) {
    if (value !== undefined && (production || !isLoopbackUrl(value))) r.problems.push(`${name} is for local tests only: a loopback URL outside production (the venue host is chosen by LIVE_VENUE_ENV)`);
  }
  const liveSymbols = r.list('LIVE_ALLOWED_SYMBOLS').map((s) => s.toUpperCase());
  if (liveSymbols.some((s) => !/^[A-Z0-9]{4,20}$/.test(s))) r.problems.push('LIVE_ALLOWED_SYMBOLS must list symbols like BTCUSDT');
  const gatesSha = r.optionalStr('LIVE_GATES_SHA256');
  if (gatesSha !== undefined && !/^[a-f0-9]{64}$/.test(gatesSha)) r.problems.push('LIVE_GATES_SHA256 must be 64 lower-case hex characters');
  const brokerId = r.optionalStr('LIVE_BYBIT_BROKER_ID');
  if (brokerId !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(brokerId)) r.problems.push('LIVE_BYBIT_BROKER_ID has an invalid format');
  const live: LiveConfig = {
    enabled: r.bool('LIVE_TRADING_ENABLED', false),
    venueEnv: r.oneOf('LIVE_VENUE_ENV', 'testnet', ['mainnet', 'testnet'] as const),
    restUrlOverride: liveRestOverride,
    wsUrlOverride: liveWsOverride,
    gatesFile: r.optionalStr('LIVE_GATES_FILE'),
    gatesFileSha256: gatesSha,
    gatesPublicKey: r.optionalStr('LIVE_GATES_PUBLIC_KEY'),
    gatesSignatureFile: r.optionalStr('LIVE_GATES_SIGNATURE_FILE'),
    gatesAuthorityFile: r.optionalStr('LIVE_GATES_AUTHORITY_FILE'),
    allowedSymbols: liveSymbols,
    derivativesEnabled: r.bool('LIVE_DERIVATIVES_ENABLED', false),
    maxOrderNotional: r.dec('LIVE_MAX_ORDER_NOTIONAL', '100', '0', '10000000', { exclusiveMin: true }),
    maxDailyNotionalPerUser: r.dec('LIVE_MAX_DAILY_NOTIONAL_PER_USER', '1000', '0', '100000000', { exclusiveMin: true }),
    maxDailyNotionalGlobal: r.dec('LIVE_MAX_DAILY_NOTIONAL_GLOBAL', '10000', '0', '1000000000', { exclusiveMin: true }),
    marketPriceBufferPercent: r.dec('LIVE_MARKET_PRICE_BUFFER_PERCENT', '2', '0', '50'),
    recvWindowMs: r.int('LIVE_RECV_WINDOW_MS', 5_000, 1_000, 20_000),
    reconcileIntervalMs: r.int('LIVE_RECONCILE_INTERVAL_MS', 60_000, 5_000, 3_600_000),
    unknownGraceMs: r.int('LIVE_UNKNOWN_GRACE_MS', 120_000, 10_000, 86_400_000),
    brokerId,
    oauth: { clientId: r.optionalStr('LIVE_BROKER_OAUTH_CLIENT_ID'), clientSecret: r.optionalStr('LIVE_BROKER_OAUTH_CLIENT_SECRET'), redirectUri: r.url('LIVE_BROKER_OAUTH_REDIRECT_URI', undefined, { httpsOnly: true }) },
  };
  if (live.maxOrderNotional.gt(live.maxDailyNotionalPerUser)) r.problems.push('LIVE_MAX_ORDER_NOTIONAL must not exceed LIVE_MAX_DAILY_NOTIONAL_PER_USER');
  if (live.maxDailyNotionalPerUser.gt(live.maxDailyNotionalGlobal)) r.problems.push('LIVE_MAX_DAILY_NOTIONAL_PER_USER must not exceed LIVE_MAX_DAILY_NOTIONAL_GLOBAL');
  // Venue credentials are sealed with the server secret; it must live outside the database.
  if (live.enabled && (production || live.venueEnv === 'mainnet') && serverSecret === undefined) r.problems.push('LIVE_TRADING_ENABLED=true needs SERVER_SECRET in production and with LIVE_VENUE_ENV=mainnet (venue keys are encrypted with it)');
  // Compliance (KYC/AML readiness): every default is the restrictive one; see src/compliance/config.ts.
  const countryList = (name: string, items: string[]): string[] => {
    const out: string[] = [];
    for (const item of items) {
      const code = normalizeCountry(item);
      if (code === null) r.problems.push(`${name} must be a comma-separated list of two-letter ISO country codes`);
      else if (!out.includes(code)) out.push(code);
    }
    return out;
  };
  const complianceSecret = r.str('COMPLIANCE_KYC_WEBHOOK_SECRET', '');
  if (complianceSecret !== '' && complianceSecret.length < 32) r.problems.push('COMPLIANCE_KYC_WEBHOOK_SECRET must be at least 32 characters');
  const complianceLiveEnabled = r.bool('COMPLIANCE_LIVE_ENABLED', false);
  if (complianceLiveEnabled && production) r.problems.push('COMPLIANCE_LIVE_ENABLED=true is not accepted by this build: no identity, screening or broker provider is integrated');
  const compliance: ComplianceConfig = {
    liveEnabled: complianceLiveEnabled,
    allowedCountries: countryList('COMPLIANCE_ALLOWED_COUNTRIES', r.list('COMPLIANCE_ALLOWED_COUNTRIES')),
    deniedCountries: countryList('COMPLIANCE_DENIED_COUNTRIES', r.list('COMPLIANCE_DENIED_COUNTRIES')),
    kycProvider: r.oneOf('COMPLIANCE_KYC_PROVIDER', 'none', ['none'] as const),
    screeningProvider: r.oneOf('COMPLIANCE_SCREENING_PROVIDER', 'none', ['none'] as const),
    geoIpProvider: r.oneOf('COMPLIANCE_GEOIP_PROVIDER', 'none', ['none'] as const),
    kycWebhookSecret: complianceSecret,
    webhookToleranceMs: r.int('COMPLIANCE_WEBHOOK_TOLERANCE_SECONDS', 300, 30, 3_600) * 1000,
    kycValidityMs: r.int('COMPLIANCE_KYC_VALIDITY_DAYS', 365, 1, 3_650) * 86_400_000,
    screeningIntervalMs: r.int('COMPLIANCE_SCREENING_INTERVAL_HOURS', 24, 1, 8_760) * 3_600_000,
    screeningMaxAgeMs: r.int('COMPLIANCE_SCREENING_MAX_AGE_HOURS', 72, 1, 8_760) * 3_600_000,
    monitor: {
      maxOrderNotional: r.dec('COMPLIANCE_MAX_ORDER_NOTIONAL', '0', '0', '1000000000'),
      maxDailyNotional: r.dec('COMPLIANCE_MAX_DAILY_NOTIONAL', '0', '0', '1000000000'),
      maxOrdersPerHour: r.int('COMPLIANCE_MAX_ORDERS_PER_HOUR', 0, 0, 100_000),
    },
    retentionDays: {
      kyc: r.int('COMPLIANCE_RETENTION_KYC_DAYS', 1825, 1, 36_500),
      aml: r.int('COMPLIANCE_RETENTION_AML_DAYS', 1825, 1, 36_500),
      consent: r.int('COMPLIANCE_RETENTION_CONSENT_DAYS', 1825, 1, 36_500),
      monitoring: r.int('COMPLIANCE_RETENTION_MONITORING_DAYS', 365, 1, 36_500),
    },
  };
  if (compliance.screeningMaxAgeMs < compliance.screeningIntervalMs) r.problems.push('COMPLIANCE_SCREENING_MAX_AGE_HOURS must not be shorter than COMPLIANCE_SCREENING_INTERVAL_HOURS');
  if (r.problems.length > 0) throw new ConfigError(r.problems);
  return { nodeEnv, host, port, logLevel, trustProxy, trustProxyHops, databasePath, backup, remoteBackup, market, markets, spread, demo, api, auth, ws, coingecko, alerts, ai, support, email, ops, incidents, securityMonitor, liquidity, passkeys, compliance, live };
}

function toNumber(value: Decimal | undefined): number | null {
  return value === undefined ? null : Number(value.toString());
}

/** Configuration summary that is safe to log or return: secrets are replaced by booleans. */
export function toSafeSummary(config: AppConfig): Record<string, unknown> {
  return {
    nodeEnv: config.nodeEnv,
    listen: `${config.host}:${config.port}`,
    pairs: config.markets.pairs.map((p) => p.symbol),
    dataMode: config.markets.dataMode,
    feedUrl: config.market.wsUrl,
    depth: config.market.depth,
    database: config.databasePath === ':memory:' ? ':memory:' : 'file',
    backups: config.backup.intervalHours > 0 ? `every ${config.backup.intervalHours} h, keep ${config.backup.keep}` : 'off',
    remoteBackup: config.remoteBackup.provider === 'off' ? 'off' : `${config.remoteBackup.provider} ${config.remoteBackup.repo ?? ''}, every ${config.remoteBackup.intervalMin} min, keep ${config.remoteBackup.keep}`,
    spread: { bidPercent: config.spread.bidPercent.toString(), askPercent: config.spread.askPercent.toString() },
    demoFeePercent: config.demo.feePercent.toString(),
    coingeckoKeyConfigured: config.coingecko.apiKey !== undefined,
    aiProvider: config.ai.provider,
    aiModel: config.ai.provider === 'none' ? null : (config.ai.model ?? null),
    aiKeyConfigured: config.ai.apiKey !== undefined,
    supportWebhookConfigured: config.support.webhookUrl !== undefined,
    emailVerification: config.email.verification,
    emailProvider: config.email.provider,
    aiCostTracked: config.ai.priceInputPerMTok !== null && config.ai.priceOutputPerMTok !== null,
    aiDailyCostLimitUsd: config.ai.dailyCostLimitUsd,
    opsEndpoint: config.ops.token !== undefined,
    liquiditySources: config.liquidity.sources.length > 0 ? `${config.liquidity.sources.join(', ')} (reference only, guard ${config.liquidity.guard})` : 'off',
    opsReadOnlyEndpoint: config.ops.readOnlyToken !== undefined,
    serverSecretConfigured: config.auth.serverSecret !== undefined,
    hstsMaxAgeSeconds: config.api.hstsMaxAgeSeconds,
    sessionMaxAgeDays: Math.round((config.auth.sessionMaxAgeMs ?? 0) / 86_400_000),
    trustProxy: config.trustProxy,
    trustProxyHops: config.trustProxyHops ?? 0,
    incidentWebhookConfigured: config.incidents?.webhookUrl !== undefined,
    corsAllowedOrigins: config.api.corsAllowedOrigins,
    wsAllowedOrigins: config.ws.allowedOrigins,
    liveTradingEnv: config.live?.enabled === true ? `on (${config.live.venueEnv}; every other release gate still applies)` : 'off',
  };
}
