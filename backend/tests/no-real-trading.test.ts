/**
 * Guard: the backend must stay a DEMO system. It may read Bybit's PUBLIC market data (WebSocket
 * order books and the public instruments-info REST endpoint) and nothing else from the exchange:
 * no trading/account/asset endpoints, no exchange API keys, no private streams. Every outgoing
 * HTTP request goes through one allow-listed client.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { outboundRules } from '../src/app.ts';
import { loadConfig } from '../src/config/config.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
  });
}

const sources = files(SRC).map((path) => ({ path: path.slice(SRC.length).replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }));

/** [pattern, what, files allowed to contain it] */
const FORBIDDEN: Array<[RegExp, string, readonly string[]]> = [
  [/\/v5\/(order|position|account|asset|execution|user|spot-margin|lending|ins-loan|broker)\b/i, 'Bybit trading/account endpoint', []],
  [/v5\/private|stream\.bybit\.com\/v5\/private/i, 'Bybit private stream', []],
  [/X-BAPI-|BYBIT_API_(KEY|SECRET)|BYBIT_SECRET|bapi[_-]?sign/i, 'exchange API key material', []],
  [/api\.bybit\.com|api\.bytick\.com|api-testnet\.bybit\.com/i, 'Bybit REST host', ['config/config.ts']],
  [/\bfetch\s*\(/, 'outgoing HTTP request (fetch)', ['common/outbound-http.ts']],
  [/from 'node:https'|import\s+(\*\s+as\s+)?\w+\s+from\s+'node:http'/, 'node:http(s) client module import', []],
  [/import\s*\{[^}]*\b(request|get)\b[^}]*\}\s*from\s*'node:https?'/, 'node:http client import', []],
  [/\bnet\.(connect|createConnection)\(|from 'node:net'.*\b(connect|createConnection)\b/, 'raw outgoing socket', []],
  // Phase 12: src/funding holds the SANDBOX rules of deposit/withdrawal processing. Allowed only there;
  // tests/phase12-funding.test.ts proves it has no network code and that nothing in the app imports it.
  [/withdraw|transfer\s*\(|wallet-balance/i, 'funds movement', ['funding/chain-adapter.ts', 'funding/processing.ts', 'funding/sandbox-chain.ts']],
  // Phase 12: the reference venues (OKX, Kraken, Coinbase) are read through their PUBLIC tickers only.
  [/OK-ACCESS-|CB-ACCESS-|API-Sign\b|\/api\/v5\/(trade|account|asset|users)\b|\/0\/private\/|\/(orders|accounts|fills)\b.*coinbase/i, 'reference venue private endpoint or key header', []],
];

describe('No real trading is possible', () => {
  it('scans every backend source file', () => {
    assert.ok(sources.length >= 40, `found ${sources.length} files`);
  });

  for (const [pattern, what, allowed] of FORBIDDEN) {
    it(`contains no ${what}${allowed.length > 0 ? ` outside ${allowed.join(', ')}` : ''}`, () => {
      const hits = sources.filter((s) => pattern.test(s.text) && !allowed.includes(s.path)).map((s) => s.path);
      assert.deepEqual(hits, []);
    });
  }

  it('the only exchange stream is the public spot WebSocket', () => {
    const urls = sources.flatMap((s) => [...s.text.matchAll(/wss?:\/\/[^'"`\s]+/g)].map((m) => m[0]));
    const external = urls.filter((u) => !u.includes('127.0.0.1') && !u.includes('${') && !u.includes('.local') && !u.includes('.invalid'));
    assert.deepEqual([...new Set(external)], ['wss://stream.bybit.com/v5/public/spot']);
  });

  it('the outgoing allow-list gives the exchange GET on public market data only', () => {
    for (const env of [{}, { AI_PROVIDER: 'anthropic', AI_API_KEY: 'k'.repeat(30), AI_MODEL: 'm-1', SUPPORT_WEBHOOK_URL: 'https://hooks.example.com/x' }]) {
      const rules = outboundRules(loadConfig(env));
      const exchange = rules.filter((r) => /bybit|bytick/.test(r.origin));
      assert.equal(exchange.length, 1);
      assert.deepEqual(exchange[0]?.methods, ['GET']);
      assert.deepEqual(exchange[0]?.pathPrefixes, ['/v5/market/']);
      const marketData = rules.filter((r) => /coingecko/.test(r.origin));
      assert.ok(marketData.every((r) => r.methods.length === 1 && r.methods[0] === 'GET'));
    }
  });

  it('the production code never loads the local imitations (fake Bybit, CoinGecko, AI) from src/dev', () => {
    const offenders = sources.filter((s) => !s.path.startsWith('dev/') && /from '\.{1,2}\/(\.\.\/)*dev\//.test(s.text)).map((s) => s.path);
    assert.deepEqual(offenders, []);
  });

  it('every demo money object is labelled DEMO by type', () => {
    const contracts = readFileSync(new URL('../src/contracts/api-types.ts', import.meta.url), 'utf8');
    for (const name of ['DemoAccount', 'DemoTrade', 'DemoOrder', 'DemoLedgerEntry', 'DemoPortfolio']) {
      const body = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(contracts)?.[1] ?? '';
      assert.match(body, /mode: DemoMode;/, name);
    }
  });
});
