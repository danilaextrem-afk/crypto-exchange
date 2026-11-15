/** LIVE account linking: key validation rules, broker OAuth (documented flow only), log redaction. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createLogger, registerSecretValue, unregisterSecretValue } from '../src/common/logger.ts';
import { validateKeyInfo } from '../src/live-trading/access.ts';
import type { KeyInfo } from '../src/live-trading/types.ts';
import { KEY, liveHarness } from './live-support.ts';

const info = (over: Partial<KeyInfo> = {}): KeyInfo => ({ apiKey: KEY.apiKey, readOnly: false, permissions: { Spot: ['SpotTrade'], Wallet: [], Options: [] }, ips: ['203.0.113.10'], uta: true, type: 1, ...over });

describe('Key validation (GET /v5/user/query-api)', () => {
  it('accepts a trade-only, IP-bound UTA key', () => {
    assert.deepEqual(validateKeyInfo(info(), KEY.apiKey), { problems: [], canTrade: true, forbidden: [] });
  });
  it('refuses any Wallet permission (withdrawal or transfer)', () => {
    for (const p of ['Withdraw', 'AccountTransfer', 'SubMemberTransfer', 'SubMemberTransferList']) {
      assert.ok(validateKeyInfo(info({ permissions: { Spot: ['SpotTrade'], Wallet: [p] } }), KEY.apiKey).problems.includes('WITHDRAW_OR_TRANSFER_PERMISSION'), p);
    }
  });
  it('refuses keys without IP restriction (empty list or "*")', () => {
    assert.ok(validateKeyInfo(info({ ips: [] }), KEY.apiKey).problems.includes('NO_IP_RESTRICTION'));
    assert.ok(validateKeyInfo(info({ ips: ['*'] }), KEY.apiKey).problems.includes('NO_IP_RESTRICTION'));
  });
  it('refuses permission groups outside trading (fail closed on unknown groups) and non-UTA keys', () => {
    const r = validateKeyInfo(info({ permissions: { Spot: ['SpotTrade'], FiatP2P: ['FiatP2POrder'], NewThing: ['X'] }, uta: false }), KEY.apiKey);
    assert.deepEqual(r.forbidden.sort(), ['FiatP2P', 'NewThing']);
    assert.ok(r.problems.includes('NOT_UNIFIED_ACCOUNT'));
  });
  it('a read-only key links but can not trade; a key that is not the one supplied is refused', () => {
    assert.equal(validateKeyInfo(info({ readOnly: true }), KEY.apiKey).canTrade, false);
    assert.ok(validateKeyInfo(info({ apiKey: 'OTHERKEY12345678' }), KEY.apiKey).problems.includes('KEY_MISMATCH'));
  });
});

describe('Broker OAuth', () => {
  it('is NOT_AVAILABLE without an approved client (default)', async () => {
    const h = await liveHarness();
    try {
      assert.deepEqual(h.live.oauth.availability(), { available: false, reason: 'BROKER_OAUTH_NOT_CONFIGURED' });
      assert.throws(() => h.live.oauth.authorizeUrl(h.user()), (e: Error & { code?: string }) => e.code === 'LIVE_NOT_AVAILABLE');
    } finally {
      await h.close();
    }
  });

  it('with client credentials: documented authorize URL, single-use state, token → key → the SAME key validation', async () => {
    const calls: string[] = [];
    let returned = { api_key: KEY.apiKey, api_secret: KEY.apiSecret };
    const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
      calls.push(`${init.method} ${url}`);
      if (url.endsWith('/oauth/v1/public/access_token')) return new Response(JSON.stringify({ access_token: 'access-token-123456', refresh_token: 'r', token_type: 'bearer', expires_in: 86400 }), { status: 200 });
      if (url.endsWith('/oauth/v1/resource/restrict/openapi')) return new Response(JSON.stringify({ ret_code: 0, ret_msg: 'success', result: returned }), { status: 200 });
      return fetch(url, init); // the mock venue on 127.0.0.1
    };
    const h = await liveHarness({ env: { LIVE_BROKER_OAUTH_CLIENT_ID: 'client-1', LIVE_BROKER_OAUTH_CLIENT_SECRET: 'client-secret-1234567', LIVE_BROKER_OAUTH_REDIRECT_URI: 'https://app.example.com/live/oauth' }, deps: { fetchImpl } });
    try {
      h.mock.addKey({ ...KEY });
      h.mock.addKey({ apiKey: 'OAUTHWALLETKEY12', apiSecret: 'OAUTHWALLETSECRET123', permissions: { Spot: ['SpotTrade'], Wallet: ['Withdraw'] } });
      const user = h.user();
      const { url } = h.live.oauth.authorizeUrl(user);
      const parsed = new URL(url);
      assert.equal(parsed.origin + parsed.pathname, 'https://www.bybit.com/en/oauth');
      assert.equal(parsed.searchParams.get('response_type'), 'code');
      assert.equal(parsed.searchParams.get('scope'), 'openapi');
      const state = parsed.searchParams.get('state') ?? '';
      await assert.rejects(h.live.oauth.callback(h.user(), 'code-1', state), /state/);
      await assert.rejects(h.live.oauth.callback(user, 'code-1', state), /state/, 'single use: the failed attempt by another user consumed it');
      // A key carrying withdrawal permission is refused like a pasted one.
      returned = { api_key: 'OAUTHWALLETKEY12', api_secret: 'OAUTHWALLETSECRET123' };
      const s2 = new URL(h.live.oauth.authorizeUrl(user).url).searchParams.get('state') ?? '';
      await assert.rejects(h.live.oauth.callback(user, 'code-2', s2), (e: Error & { code?: string }) => e.code === 'VENUE_KEY_REJECTED');
      returned = { api_key: KEY.apiKey, api_secret: KEY.apiSecret };
      const s3 = new URL(h.live.oauth.authorizeUrl(user).url).searchParams.get('state') ?? '';
      const link = await h.live.oauth.callback(user, 'code-3', s3);
      assert.equal(link.method, 'broker_oauth');
      assert.ok(calls.includes('POST https://api2.bybit.com/oauth/v1/public/access_token'));
      assert.ok(!h.logs.some((l) => l.includes('access-token-123456') || l.includes(KEY.apiSecret)));
    } finally {
      await h.close();
    }
  });
});

describe('Log redaction of venue secrets', () => {
  it('masks signature headers by key and registered secret values anywhere in a line', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) });
    registerSecretValue('SUPERSECRETVALUE-123456');
    try {
      log.warn('request failed for SUPERSECRETVALUE-123456', { headers: { 'X-BAPI-SIGN': 'abc', 'X-BAPI-API-KEY': 'k' }, nested: { text: 'x SUPERSECRETVALUE-123456 y' }, apiSecret: 'z' });
      assert.ok(!lines[0]?.includes('SUPERSECRETVALUE-123456'));
      assert.ok(!lines[0]?.includes('"abc"'));
      assert.match(lines[0] ?? '', /\[REDACTED\]/);
    } finally {
      unregisterSecretValue('SUPERSECRETVALUE-123456');
    }
  });
});
