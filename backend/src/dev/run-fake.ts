/**
 * Runs the whole backend against LOCAL IMITATIONS of Bybit and CoinGecko: no internet, no keys,
 * no real money.   npm run dev:fake
 *
 * The data is synthetic and static. The backend reports MARKET_DATA_MODE=simulated, and the app
 * shows a "simulated data" banner on every screen, so these numbers can not be mistaken for quotes.
 * Support tickets go to a local receiver that prints them here.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.ts';
import { createLogger } from '../common/logger.ts';
import { loadConfig } from '../config/config.ts';
import { FakeAiProvider } from './fake-ai-provider.ts';
import { FakeBybitServer } from './fake-bybit-server.ts';
import { FakeCoinGeckoServer } from './fake-coingecko-server.ts';
import { FakeVenuesServer } from './fake-venues-server.ts';
import { startFakeControl } from './fake-control.ts';

const independentSpot = process.env.INDEPENDENT_SPOT_SANDBOX === '1';
const multiMarket = process.env.INDEPENDENT_SPOT_MULTI_MARKET === '1';
if (multiMarket && !independentSpot) throw new Error('Multi-market dev mode requires the independent Spot sandbox');
const btc = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
const eth = { ...btc, symbol: 'ETHUSDT', base: 'ETH' };

const bybit = new FakeBybitServer({
  deltaIntervalMs: 200,
  symbols: { BTCUSDT: { price: 60_000, step: 0.5 }, ETHUSDT: { price: 3_000, step: 0.05 }, SOLUSDT: { price: 150, step: 0.01 } },
});
const feedUrl = await bybit.start();
const coingecko = new FakeCoinGeckoServer();
const coingeckoUrl = await coingecko.start();
// Phase 12: local imitations of the reference venues (OKX, Kraken, Coinbase), a little apart from each other.
const venues = new FakeVenuesServer({ prices: { BTCUSDT: 60_000, ETHUSDT: 3_000, SOLUSDT: 150 } });
const venuesUrl = await venues.start();

const tickets = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    process.stdout.write(`\n[local support inbox] ${Buffer.concat(chunks).toString('utf8')}\n`);
    res.writeHead(204).end();
  });
});
await new Promise<void>((resolve) => tickets.listen(0, '127.0.0.1', resolve));
const ticketsUrl = `http://127.0.0.1:${(tickets.address() as AddressInfo).port}/tickets`;

process.umask(0o077); // the dev database holds accounts and AI conversations too
const config = loadConfig({
  DATABASE_PATH: './data/veltrix-dev.db',
  ...process.env,
  NODE_ENV: 'development',
  MARKET_DATA_MODE: 'simulated',
  MARKET_PAIRS: 'BTC/USDT,ETH/USDT,SOL/USDT',
  BYBIT_WS_URL: feedUrl,
  BYBIT_REST_URL: bybit.restUrl,
  ALLOW_INSECURE_FEED: 'true',
  INSTRUMENTS_FETCH: 'false',
  COINGECKO_BASE_URL: coingeckoUrl,
  OKX_REST_URL: venuesUrl,
  KRAKEN_REST_URL: venuesUrl,
  COINBASE_REST_URL: venuesUrl,
  LIQUIDITY_POLL_MS: process.env.LIQUIDITY_POLL_MS ?? '2000',
  SUPPORT_WEBHOOK_URL: process.env.SUPPORT_WEBHOOK_URL ?? ticketsUrl,
  ...(independentSpot ? {
    HOST: '127.0.0.1', DATABASE_PATH: multiMarket ? './data/veltrix-independent-multi-market.db' : './data/veltrix-independent-sandbox.db',
    LIVE_TRADING_ENABLED: 'false', REMOTE_BACKUP: 'off', EMAIL_VERIFICATION: 'off',
  } : {}),
});
// FAKE_AI=1: chat screens get answers from a local imitation (says so in every answer).
// FAKE_AI=down: an imitation of a provider that does not answer — the app shows help-center fallbacks.
// Without it, AI follows AI_PROVIDER as usual (none by default: the app shows "not connected").
const fakeAiMode = process.env.FAKE_AI === '1' ? 'on' : process.env.FAKE_AI === 'down' ? 'down' : null;
const fakeAi = fakeAiMode !== null;
const app = createApp(config, {
  logger: createLogger({ level: config.logLevel }),
  ...(fakeAi ? { aiProvider: new FakeAiProvider({ down: fakeAiMode === 'down', delayMs: Number(process.env.FAKE_AI_DELAY_MS ?? 0) || 0 }) } : {}),
  ...(independentSpot ? { sandboxSpot: multiMarket ? [btc, eth] : btc } : {}),
});
const { port, host } = await app.start();
const base = `http://${host}:${port}`;

process.stdout.write(
  [
    '',
    'Legacy DEMO routes use local Bybit and CoinGecko imitations with synthetic data.',
    `  Health:      curl ${base}/health`,
    `  Config:      curl ${base}/v1/config`,
    ...(independentSpot ? [`  Independent sandbox markets: curl ${base}/v1/exchange/markets`] : []),
    `  Quote:       curl "${base}/v1/market/quote?symbol=ETHUSDT"`,
    `  Register:    curl -X POST -H "Content-Type: application/json" -d '{"email":"me@example.com","password":"demo-pass-1"}' ${base}/v1/auth/register`,
    `  WebSocket:   ws://${host}:${port}${config.ws.path}  then send {"op":"subscribe","channel":"quote","symbol":"BTCUSDT"}`,
    `  Database:    ${config.databasePath}`,
    fakeAi ? `  AI:          LOCAL IMITATION (FAKE_AI=${process.env.FAKE_AI}), not a real model` : '  AI:          not connected (FAKE_AI=1 turns on a local imitation for the chat screens, FAKE_AI=down a failing one)',
    host === '127.0.0.1' && !independentSpot ? '  For a phone on the same Wi-Fi start with: HOST=0.0.0.0 npm run dev:fake' : '',
    'Press Ctrl+C to stop.',
    '',
  ].join('\n'),
);

// FAKE_CONTROL_PORT=<port>: test-only control channel (see fake-control.ts); refused in a production configuration.
const control = await startFakeControl(process.env, bybit);

const stop = async () => {
  await app.stop();
  await bybit.stop();
  await coingecko.stop();
  await venues.stop();
  tickets.close();
  control?.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
