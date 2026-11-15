/**
 * Account linking: how VeltriX gets user-delegated access to the user's OWN venue account.
 *
 *   VenueAccessProvider (port), two implementations:
 *   (a) ApiKeyAccessProvider   — the user pastes an API key + secret created on the venue.
 *   (b) BrokerOAuthAccessProvider — Bybit's documented broker OAuth flow (report §2.9). NOT_AVAILABLE
 *       unless VeltriX has been approved and its client credentials are configured; the permissions of
 *       the key it yields are not documented, so that key passes the SAME validation as (a).
 *
 * Validation of every key (GET /v5/user/query-api): refused when it can move funds (any Wallet
 * permission: AccountTransfer, SubMemberTransfer, Withdraw, …) or carries any other permission group
 * outside trading, when it has no IP restriction (empty list or "*"), or when it is not a Unified
 * Trading Account key. The secret is sealed with ServerSecrets (AES-256-GCM), never returned, never
 * logged; unlinking wipes it.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Clock } from '../common/clock.ts';
import { AppError, ErrorCodes } from '../common/errors.ts';
import type { Logger } from '../common/logger.ts';
import { registerSecretValue, unregisterSecretValue } from '../common/logger.ts';
import type { OutboundHttp } from '../common/outbound-http.ts';
import type { ServerSecrets } from '../security/server-secrets.ts';
import { isVenueError } from './errors.ts';
import type { ExecutionVenue } from './execution-venue.ts';
import type { LinkRow, LiveStore } from './store.ts';
import type { KeyInfo, VenueCredentials, VenueEnv } from './types.ts';

export type AccessMethod = 'api_key' | 'broker_oauth';

export interface LinkView {
  readonly mode: 'LIVE';
  readonly linkId: string;
  readonly venue: 'bybit';
  readonly venueEnv: VenueEnv;
  readonly method: AccessMethod;
  /** Last 4 characters of the API key. The key and the secret are never returned. */
  readonly keyHint: string;
  readonly canTrade: boolean;
  readonly permissions: Record<string, string[]>;
  readonly status: 'ACTIVE' | 'UNLINKED';
  readonly createdAt: number;
  readonly validatedAt: number;
  readonly unlinkedAt: number | null;
}

export interface VenueAccessProvider {
  readonly method: AccessMethod;
  availability(): { readonly available: boolean; readonly reason: string | null };
}

/** Permission groups a linked key may carry (trading only). Everything else must be empty. */
const ALLOWED_PERMISSIONS: Readonly<Record<string, readonly string[]>> = {
  Spot: ['SpotTrade'],
  ContractTrade: ['Order', 'Position'],
  Derivatives: ['DerivativesTrade'],
  Exchange: ['ExchangeHistory'],
};

export type KeyProblem = 'KEY_MISMATCH' | 'WITHDRAW_OR_TRANSFER_PERMISSION' | 'FORBIDDEN_PERMISSION' | 'NO_IP_RESTRICTION' | 'NOT_UNIFIED_ACCOUNT';

export function validateKeyInfo(info: KeyInfo, apiKey: string): { problems: KeyProblem[]; canTrade: boolean; forbidden: string[] } {
  const problems: KeyProblem[] = [];
  const forbidden: string[] = [];
  if (info.apiKey !== apiKey) problems.push('KEY_MISMATCH');
  if ((info.permissions.Wallet ?? []).length > 0) problems.push('WITHDRAW_OR_TRANSFER_PERMISSION');
  for (const [group, values] of Object.entries(info.permissions)) {
    if (group === 'Wallet' || values.length === 0) continue;
    const allowed = ALLOWED_PERMISSIONS[group];
    if (allowed === undefined || values.some((v) => !allowed.includes(v))) forbidden.push(group);
  }
  if (forbidden.length > 0) problems.push('FORBIDDEN_PERMISSION');
  if (info.ips.length === 0 || info.ips.some((ip) => ip.trim() === '' || ip.includes('*'))) problems.push('NO_IP_RESTRICTION');
  if (!info.uta) problems.push('NOT_UNIFIED_ACCOUNT');
  const canTrade = !info.readOnly && (info.permissions.Spot ?? []).includes('SpotTrade');
  return { problems, canTrade, forbidden };
}

const purpose = (linkId: string) => `live-venue-credentials:${linkId}`;

export class LinkService {
  private readonly o: { store: LiveStore; secrets: ServerSecrets; venue: ExecutionVenue; venueEnv: VenueEnv; clock: Clock; logger: Logger };

  constructor(options: { store: LiveStore; secrets: ServerSecrets; venue: ExecutionVenue; venueEnv: VenueEnv; clock: Clock; logger: Logger }) {
    this.o = options;
  }

  view(row: LinkRow): LinkView {
    let permissions: Record<string, string[]> = {};
    try {
      permissions = JSON.parse(row.permissions) as Record<string, string[]>;
    } catch {
      permissions = {};
    }
    return { mode: 'LIVE', linkId: row.id, venue: row.venue, venueEnv: row.venue_env, method: row.method, keyHint: row.key_hint, canTrade: row.can_trade === 1, permissions, status: row.status, createdAt: row.created_at, validatedAt: row.validated_at, unlinkedAt: row.unlinked_at };
  }

  /** Validates the key with the venue and stores it sealed. Throws VENUE_KEY_REJECTED with the problems. */
  async link(userId: string, method: AccessMethod, creds: VenueCredentials): Promise<LinkView> {
    // Sealing with a key stored in the same database would protect nothing: SERVER_SECRET is required.
    if (!this.o.secrets.external) throw new AppError(ErrorCodes.LIVE_NOT_AVAILABLE, 'Linking a venue account needs SERVER_SECRET set outside the database', 403, { reason: 'SERVER_SECRET_REQUIRED' });
    if (this.o.store.activeLink(userId) !== undefined) throw new AppError(ErrorCodes.INVALID_REQUEST, 'A venue account is already linked; unlink it first', 409);
    let info: KeyInfo;
    try {
      info = await this.o.venue.getKeyInfo(creds);
    } catch (error) {
      if (isVenueError(error) && (error.kind === 'AUTH' || error.kind === 'IP_NOT_ALLOWED' || error.kind === 'PERMISSION')) throw new AppError(ErrorCodes.VENUE_KEY_REJECTED, 'The venue did not accept this key', 422, { problems: [error.kind] });
      throw toAppError(error);
    }
    const check = validateKeyInfo(info, creds.apiKey);
    if (check.problems.length > 0) throw new AppError(ErrorCodes.VENUE_KEY_REJECTED, 'This key can not be linked: create a trade-only key, without withdrawal or transfer permission, bound to the server IP addresses', 422, { problems: check.problems, forbiddenPermissions: check.forbidden });
    const id = this.o.store.newId('live_lnk');
    const now = this.o.clock.now();
    const sealed = this.o.secrets.seal(purpose(id), JSON.stringify({ apiKey: creds.apiKey, apiSecret: creds.apiSecret }));
    try {
      this.o.store.insertLink({ id, user_id: userId, venue: 'bybit', venue_env: this.o.venueEnv, method, key_hint: creds.apiKey.slice(-4), sealed_credentials: sealed, permissions: JSON.stringify(info.permissions), can_trade: check.canTrade ? 1 : 0, created_at: now, validated_at: now });
    } catch {
      throw new AppError(ErrorCodes.INVALID_REQUEST, 'A venue account is already linked; unlink it first', 409);
    }
    return this.view(this.o.store.linkById(id) as LinkRow);
  }

  /** Opens the sealed credentials of the user's active link (in memory only). */
  credentials(userId: string): { link: LinkRow; creds: VenueCredentials } | null {
    const link = this.o.store.activeLink(userId);
    if (link === undefined || link.sealed_credentials === null) return null;
    return this.open(link);
  }

  open(link: LinkRow): { link: LinkRow; creds: VenueCredentials } | null {
    if (link.sealed_credentials === null) return null;
    const plain = this.o.secrets.open(purpose(link.id), link.sealed_credentials);
    if (plain === null) {
      this.o.logger.error('Sealed venue credentials can not be opened (wrong SERVER_SECRET or tampered row)', { linkId: link.id });
      return null;
    }
    const parsed = JSON.parse(plain) as VenueCredentials;
    registerSecretValue(parsed.apiSecret);
    registerSecretValue(parsed.apiKey);
    return { link, creds: parsed };
  }

  unlink(userId: string, linkId: string): boolean {
    const link = this.o.store.link(userId, linkId);
    if (link === undefined) return false;
    const opened = link.sealed_credentials === null ? null : this.o.secrets.open(purpose(link.id), link.sealed_credentials);
    const ok = this.o.store.unlink(userId, linkId);
    if (opened !== null) {
      const creds = JSON.parse(opened) as VenueCredentials;
      unregisterSecretValue(creds.apiSecret);
      unregisterSecretValue(creds.apiKey);
    }
    return ok;
  }
}

export class ApiKeyAccessProvider implements VenueAccessProvider {
  readonly method = 'api_key' as const;
  private readonly links: LinkService;

  constructor(links: LinkService) {
    this.links = links;
  }

  availability(): { available: boolean; reason: string | null } {
    return { available: true, reason: null };
  }

  link(userId: string, creds: VenueCredentials): Promise<LinkView> {
    return this.links.link(userId, 'api_key', creds);
  }
}

export const BYBIT_OAUTH = {
  authorize: 'https://www.bybit.com/en/oauth',
  token: 'https://api2.bybit.com/oauth/v1/public/access_token',
  openapi: 'https://api2.bybit.com/oauth/v1/resource/restrict/openapi',
} as const;

export interface OAuthConfig {
  readonly clientId: string | undefined;
  readonly clientSecret: string | undefined;
  readonly redirectUri: string | undefined;
}

/**
 * Broker OAuth (report §2.9): implements only the documented calls. Without approved client
 * credentials every call answers LIVE_NOT_AVAILABLE. Token and code are never stored.
 */
export class BrokerOAuthAccessProvider implements VenueAccessProvider {
  readonly method = 'broker_oauth' as const;
  private readonly o: { config: OAuthConfig; links: LinkService; store: LiveStore; secrets: ServerSecrets; http: OutboundHttp | null; clock: Clock };

  constructor(options: { config: OAuthConfig; links: LinkService; store: LiveStore; secrets: ServerSecrets; http: OutboundHttp | null; clock: Clock }) {
    this.o = options;
  }

  availability(): { available: boolean; reason: string | null } {
    const c = this.o.config;
    if (c.clientId === undefined || c.clientSecret === undefined || c.redirectUri === undefined || this.o.http === null) return { available: false, reason: 'BROKER_OAUTH_NOT_CONFIGURED' };
    return { available: true, reason: null };
  }

  private require(): { clientId: string; clientSecret: string; redirectUri: string; http: OutboundHttp } {
    const a = this.availability();
    const c = this.o.config;
    if (!a.available || c.clientId === undefined || c.clientSecret === undefined || c.redirectUri === undefined || this.o.http === null) throw new AppError(ErrorCodes.LIVE_NOT_AVAILABLE, 'Broker OAuth is not available: VeltriX has no approved Bybit broker OAuth application', 403, { reason: a.reason });
    return { clientId: c.clientId, clientSecret: c.clientSecret, redirectUri: c.redirectUri, http: this.o.http };
  }

  authorizeUrl(userId: string): { url: string; expiresAt: number } {
    const c = this.require();
    const state = randomBytes(24).toString('base64url');
    const expiresAt = this.o.clock.now() + 10 * 60_000;
    this.o.store.saveOAuthState(userId, this.o.secrets.hash('live-oauth-state', state), expiresAt);
    const q = new URLSearchParams({ client_id: c.clientId, response_type: 'code', redirect_uri: c.redirectUri, scope: 'openapi', state });
    return { url: `${BYBIT_OAUTH.authorize}?${q.toString()}`, expiresAt };
  }

  async callback(userId: string, code: string, state: string): Promise<LinkView> {
    const c = this.require();
    if (!this.o.store.takeOAuthState(userId, this.o.secrets.hash('live-oauth-state', state))) throw new AppError(ErrorCodes.INVALID_REQUEST, 'OAuth state is invalid or expired; start again', 400);
    const form = new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, code }).toString();
    const tokenResponse = await c.http.request('POST', BYBIT_OAUTH.token, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
    const token = safeJson(tokenResponse.text) as { access_token?: unknown } | null;
    if (tokenResponse.status !== 200 || typeof token?.access_token !== 'string' || token.access_token.length < 8) throw new AppError(ErrorCodes.VENUE_UNAVAILABLE, 'Broker OAuth token exchange failed', 502);
    const keyResponse = await c.http.request('GET', BYBIT_OAUTH.openapi, { headers: { authorization: `Bearer ${token.access_token}` } });
    const body = safeJson(keyResponse.text) as { ret_code?: unknown; result?: { api_key?: unknown; api_secret?: unknown } } | null;
    const apiKey = body?.result?.api_key;
    const apiSecret = body?.result?.api_secret;
    if (keyResponse.status !== 200 || body?.ret_code !== 0 || typeof apiKey !== 'string' || typeof apiSecret !== 'string' || !/^[A-Za-z0-9]{8,64}$/.test(apiKey) || apiSecret.length < 8 || apiSecret.length > 256) {
      throw new AppError(ErrorCodes.VENUE_UNAVAILABLE, 'Broker OAuth did not return usable credentials', 502);
    }
    return this.o.links.link(userId, 'broker_oauth', { apiKey, apiSecret });
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Maps a venue failure to the HTTP answer; messages carry no venue payloads. */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (!isVenueError(error)) return new AppError(ErrorCodes.VENUE_UNAVAILABLE, 'Venue request failed', 502);
  switch (error.kind) {
    case 'UNAVAILABLE_REGION':
      return new AppError(ErrorCodes.VENUE_UNAVAILABLE_REGION, 'The venue refuses access from this server (regional restriction). VeltriX does not work around it.', 503, { venueKind: error.kind });
    case 'RATE_LIMITED':
    case 'LOCAL_RATE_LIMITED':
      return new AppError(ErrorCodes.RATE_LIMITED, 'Venue rate limit reached; try again later', 429, { retryAfterMs: error.retryAt === null ? 1_000 : Math.max(1_000, error.retryAt - Date.now()), venueKind: error.kind });
    case 'TIMEOUT':
    case 'NETWORK':
    case 'SERVER_ERROR':
    case 'MALFORMED_RESPONSE':
    case 'UNKNOWN_RETCODE':
    case 'DUPLICATE_ORDER_LINK_ID':
      return new AppError(ErrorCodes.VENUE_UNAVAILABLE, 'The venue did not answer usably', 502, { venueKind: error.kind });
    default:
      return new AppError(ErrorCodes.VENUE_REJECTED, 'The venue refused the request', 422, { venueKind: error.kind, retCode: error.retCode });
  }
}

/** sha256 hex of a canonical request (idempotency comparison). */
export function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}
