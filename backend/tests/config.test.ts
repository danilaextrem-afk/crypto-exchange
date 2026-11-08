import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseEnv } from 'node:util';
import { ConfigError } from '../src/common/errors.ts';
import { loadConfig, toSafeSummary } from '../src/config/config.ts';

function problems(env: Record<string, string>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe('config', () => {
  it('has safe defaults: three USDT pairs, live data, loopback, file database', () => {
    const c = loadConfig({});
    assert.deepEqual(c.markets.pairs.map((p) => p.symbol), ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']);
    assert.equal(c.markets.quoteAsset, 'USDT');
    assert.equal(c.markets.dataMode, 'live');
    assert.equal(c.market.symbol, 'BTCUSDT', 'default pair = first pair');
    assert.equal(c.market.depth, 50);
    assert.equal(c.market.wsUrl, 'wss://stream.bybit.com/v5/public/spot');
    assert.equal(c.markets.restUrl, 'https://api.bybit.com');
    assert.equal(c.host, '127.0.0.1', 'binds to loopback by default');
    assert.equal(c.databasePath, './data/veltrix.db');
    assert.equal(c.spread.bidPercent.toString(), '0.1');
    assert.equal(c.markets.fallbackRules.tickSize.toString(), '0.01');
    assert.equal(c.auth.scryptCost, 15);
    assert.equal(c.ai.provider, 'none', 'AI is off until configured');
    assert.equal(c.support.webhookUrl, undefined);
    assert.equal(c.trustProxy, false);
  });

  it('parses MARKET_PAIRS and rejects mixed quote assets and bad formats', () => {
    assert.deepEqual(loadConfig({ MARKET_PAIRS: 'ETH/USDT' }).markets.pairs, [{ symbol: 'ETHUSDT', baseAsset: 'ETH', quoteAsset: 'USDT', coinId: 'ethereum' }]);
    // Phase 4: pairs carry the CoinGecko id of the coin; unknown assets need it explicitly.
    assert.deepEqual(loadConfig({ MARKET_PAIRS: 'ARB/USDT=arbitrum,FOO/USDT' }).markets.pairs, [
      { symbol: 'ARBUSDT', baseAsset: 'ARB', quoteAsset: 'USDT', coinId: 'arbitrum' },
      { symbol: 'FOOUSDT', baseAsset: 'FOO', quoteAsset: 'USDT', coinId: null },
    ]);
    assert.throws(() => loadConfig({ MARKET_PAIRS: 'ARB/USDT=Arbitrum One' }), /MARKET_PAIRS/);
    assert.ok(problems({ MARKET_PAIRS: 'BTC/USDT,ETH/BTC' }).some((p) => p.includes('same quote asset')));
    assert.ok(problems({ MARKET_PAIRS: 'BTCUSDT' }).length > 0);
    assert.ok(problems({ MARKET_PAIRS: 'USDT/USDT' }).length > 0);
  });

  it('allows simulated market data only outside production', () => {
    assert.equal(loadConfig({ MARKET_DATA_MODE: 'simulated' }).markets.dataMode, 'simulated');
    assert.ok(problems({ MARKET_DATA_MODE: 'simulated', NODE_ENV: 'production' }).some((p) => p.includes('production')));
  });

  it('requires wss:// / https:// upstreams unless explicitly allowed outside production', () => {
    assert.ok(problems({ BYBIT_WS_URL: 'ws://localhost:1' }).length > 0);
    assert.ok(problems({ COINGECKO_BASE_URL: 'http://localhost:1/api/v3' }).length > 0);
    assert.equal(loadConfig({ BYBIT_WS_URL: 'ws://localhost:1', ALLOW_INSECURE_FEED: 'true' }).market.wsUrl, 'ws://localhost:1');
    assert.equal(loadConfig({ COINGECKO_BASE_URL: 'http://localhost:1/api/v3', ALLOW_INSECURE_FEED: 'true' }).coingecko.baseUrl, 'http://localhost:1/api/v3');
    assert.ok(problems({ BYBIT_WS_URL: 'ws://localhost:1', ALLOW_INSECURE_FEED: 'true', NODE_ENV: 'production' }).length > 0);
    assert.ok(problems({ BYBIT_WS_URL: 'https://example.com' }).length > 0);
    assert.ok(problems({ SUPPORT_WEBHOOK_URL: 'https://user:pass@example.com/hook' }).length > 0, 'no credentials in URLs');
  });

  it('enforces production-grade password hashing and a persistent database in production', () => {
    assert.ok(problems({ NODE_ENV: 'production', PASSWORD_SCRYPT_COST: '12' }).some((p) => p.includes('PASSWORD_SCRYPT_COST')));
    assert.equal(loadConfig({ PASSWORD_SCRYPT_COST: '10' }).auth.scryptCost, 10);
    assert.ok(problems({ NODE_ENV: 'production', DATABASE_PATH: ':memory:' }).length > 0);
  });

  it('requires a key and a model when an AI provider is selected', () => {
    const list = problems({ AI_PROVIDER: 'anthropic' });
    assert.ok(list.some((p) => p.includes('AI_API_KEY')));
    assert.ok(list.some((p) => p.includes('AI_MODEL')));
    const c = loadConfig({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'some-model-1' });
    assert.equal(c.ai.provider, 'anthropic');
    assert.equal(c.ai.baseUrl, 'https://api.anthropic.com');
  });

  it('AI provider settings: OpenAI-compatible APIs, a local model without a key, sane limits', () => {
    const hosted = loadConfig({ AI_PROVIDER: 'openai_compatible', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'gpt-model-1' });
    assert.equal(hosted.ai.baseUrl, 'https://api.openai.com/v1', 'default base URL follows the provider');
    assert.ok(problems({ AI_PROVIDER: 'openai_compatible', AI_MODEL: 'gpt-model-1' }).some((p) => p.includes('AI_API_KEY')), 'a hosted API needs a key');
    const local = loadConfig({ NODE_ENV: 'production', PASSWORD_SCRYPT_COST: '15', AI_PROVIDER: 'openai_compatible', AI_MODEL: 'llama3.1:8b', AI_BASE_URL: 'http://127.0.0.1:11434/v1', EMAIL_PROVIDER: 'webhook', EMAIL_WEBHOOK_URL: 'https://mail.example.com/send' });
    assert.equal(local.ai.apiKey, undefined, 'a model on this machine may run without a key, over plain http');
    assert.ok(problems({ AI_PROVIDER: 'openai_compatible', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'm-1', AI_BASE_URL: 'http://models.example.com/v1' }).some((p) => p.includes('AI_BASE_URL')), 'plain http only for loopback');
    assert.ok(problems({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'short', AI_MODEL: 'm-1' }).some((p) => p.includes('AI_API_KEY')));
    assert.ok(problems({ AI_PROVIDER: 'anthropic', AI_API_KEY: `${'k'.repeat(20)} x`, AI_MODEL: 'm-1' }).some((p) => p.includes('AI_API_KEY')), 'no spaces in a key');
    assert.ok(problems({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'bad model' }).some((p) => p.includes('AI_MODEL')));
    assert.ok(problems({ AI_TEMPERATURE: '1.5' }).some((p) => p.includes('AI_TEMPERATURE')));
    assert.ok(problems({ AI_MAX_RETRIES: '9' }).some((p) => p.includes('AI_MAX_RETRIES')));
    assert.ok(problems({ AI_PROVIDER: 'openai' }).some((p) => p.includes('AI_PROVIDER')));
    const defaults = loadConfig({}).ai;
    assert.deepEqual([defaults.temperature, defaults.timeoutMs, defaults.maxRetries, defaults.userRequestsPerMinute, defaults.maxConcurrent], [0.3, 30_000, 1, 6, 4]);
    const summary = JSON.stringify(toSafeSummary(loadConfig({ AI_PROVIDER: 'anthropic', AI_API_KEY: 'secret-value-'.padEnd(40, 'x'), AI_MODEL: 'claude-haiku-5-5' })));
    assert.ok(!summary.includes('secret-value-'), 'the startup log never shows the key');
    assert.match(summary, /"aiModel":"claude-haiku-5-5"/);
  });

  it('refuses wildcard CORS', () => {
    assert.ok(problems({ CORS_ALLOWED_ORIGINS: '*' }).length > 0);
    assert.deepEqual(loadConfig({ CORS_ALLOWED_ORIGINS: 'http://localhost:8081, https://app.example.com' }).api.corsAllowedOrigins, ['http://localhost:8081', 'https://app.example.com']);
  });

  it('supports separate bid and ask spreads', () => {
    const c = loadConfig({ SPREAD_PERCENT: '0.2', BID_SPREAD_PERCENT: '0.3' });
    assert.equal(c.spread.bidPercent.toString(), '0.3');
    assert.equal(c.spread.askPercent.toString(), '0.2');
  });

  it('reports every problem at once', () => {
    const list = problems({ SPREAD_PERCENT: '-1', TICK_SIZE: '0', PORT: 'abc', ORDERBOOK_DEPTH: '7', MARKET_STALE_MS: '1' });
    assert.ok(list.length >= 5, `got ${list.length}: ${list.join(' | ')}`);
  });

  it('rejects numbers in exponent notation and other non-plain decimals', () => {
    assert.ok(problems({ SPREAD_PERCENT: '1e-1' }).length > 0);
    assert.ok(problems({ DEMO_FEE_PERCENT: '0,1' }).length > 0);
  });

  it('checks relations between settings', () => {
    assert.ok(problems({ HEARTBEAT_INTERVAL_MS: '30000', HEARTBEAT_TIMEOUT_MS: '20000' }).length > 0);
    assert.ok(problems({ RECONNECT_BASE_MS: '5000', RECONNECT_MAX_MS: '1000' }).length > 0);
    assert.ok(problems({ QTY_STEP: '0.001', MIN_ORDER_QTY: '0.0015' }).length > 0);
    assert.ok(problems({ MIN_ORDER_NOTIONAL: '500', MAX_ORDER_NOTIONAL: '100' }).length > 0);
  });

  it('allows every Bybit spot depth (1, 50, 200, 1000) and nothing else', () => {
    for (const depth of ['1', '50', '200', '1000']) assert.equal(loadConfig({ ORDERBOOK_DEPTH: depth }).market.depth, Number(depth));
    assert.ok(problems({ ORDERBOOK_DEPTH: '100' }).length > 0);
  });

  it('treats empty variables as unset', () => {
    assert.equal(loadConfig({ SPREAD_PERCENT: '', PORT: '  ' }).port, 8080);
  });

  it('never leaks secrets in errors or in the safe summary', () => {
    const key = 'secret-key-value-0123456789abcdef';
    try {
      loadConfig({ AI_PROVIDER: 'anthropic', AI_API_KEY: key, SPREAD_PERCENT: 'x' });
      assert.fail('should throw');
    } catch (error) {
      assert.ok(error instanceof ConfigError);
      assert.ok(!error.message.includes(key));
    }
    const config = loadConfig({ AI_PROVIDER: 'anthropic', AI_API_KEY: key, AI_MODEL: 'm-1', COINGECKO_API_KEY: 'cg-key-123456', SUPPORT_WEBHOOK_URL: 'https://hooks.example.com/secret-path-123' });
    const summary = JSON.stringify(toSafeSummary(config));
    for (const secret of [key, 'cg-key-123456', 'secret-path-123']) assert.ok(!summary.includes(secret), secret);
    assert.ok(summary.includes('"aiKeyConfigured":true'));
  });
});

describe('.env.example', () => {
  const example = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'));
  const source = readFileSync(new URL('../src/config/config.ts', import.meta.url), 'utf8');
  const used = [...source.matchAll(/r\.(?:int|dec|str|bool|oneOf|list|url|optionalStr|optionalDec)\('([A-Z0-9_]+)'/g)].map((m) => m[1] ?? '');

  it('documents every setting the code reads, and nothing else', () => {
    assert.ok(used.length > 60, `found ${used.length}`);
    const missing = used.filter((name) => !(name in example));
    assert.deepEqual(missing, []);
    const unknown = Object.keys(example).filter((name) => !used.includes(name));
    assert.deepEqual(unknown, []);
  });

  it('contains no secrets and loads cleanly as is', () => {
    for (const name of ['AI_API_KEY', 'COINGECKO_API_KEY', 'SUPPORT_WEBHOOK_URL']) assert.equal(example[name], '', name);
    const config = loadConfig({ ...example });
    assert.equal(config.market.symbol, 'BTCUSDT');
    assert.equal(config.ai.provider, 'none');
  });
});
