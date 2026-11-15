/**
 * OPT-IN smoke test of the Bybit V5 adapter against Bybit TESTNET (never mainnet, never in CI).
 *
 *   BYBIT_TESTNET_SMOKE=yes LIVE_SMOKE_API_KEY=… LIVE_SMOKE_API_SECRET=… \
 *     node --experimental-strip-types scripts/live-testnet-smoke.ts [--place]
 *
 * Read-only by default: server time / clock offset, key info (with the same validation as linking),
 * wallet balance, open orders, recent executions. With --place it also places ONE far-from-market
 * PostOnly limit BUY of the instrument minimum on BTCUSDT and cancels it (testnet funds only).
 * It uses the production adapter (src/live-trading/bybit) with the host fixed to testnet. Nothing is
 * written to any database. Status: NOT RUN in this repository (no testnet keys were available).
 */
import { randomBytes } from 'node:crypto';
import { systemClock } from '../src/common/clock.ts';
import { createLogger } from '../src/common/logger.ts';
import { registerSecretValue } from '../src/common/logger.ts';
import { validateKeyInfo } from '../src/live-trading/access.ts';
import { BYBIT_HOSTS, BybitV5Venue } from '../src/live-trading/bybit/bybit-v5-venue.ts';
import { bybitLiveRules, outboundTransport } from '../src/live-trading/bybit/transport.ts';

async function main(): Promise<void> {
  if (process.env.BYBIT_TESTNET_SMOKE !== 'yes') {
    console.log('Skipped: set BYBIT_TESTNET_SMOKE=yes plus LIVE_SMOKE_API_KEY / LIVE_SMOKE_API_SECRET (testnet keys) to run.');
    return;
  }
  const apiKey = process.env.LIVE_SMOKE_API_KEY ?? '';
  const apiSecret = process.env.LIVE_SMOKE_API_SECRET ?? '';
  if (apiKey === '' || apiSecret === '') throw new Error('LIVE_SMOKE_API_KEY and LIVE_SMOKE_API_SECRET are required');
  registerSecretValue(apiKey);
  registerSecretValue(apiSecret);
  const logger = createLogger({ level: 'info' });
  const hosts = BYBIT_HOSTS.testnet;
  const venue = new BybitV5Venue({ env: 'testnet', restUrl: hosts.rest, wsUrl: hosts.ws, transport: outboundTransport(bybitLiveRules(hosts.rest)), clock: systemClock, logger });
  const creds = { apiKey, apiSecret };
  const info = await venue.getKeyInfo(creds);
  const check = validateKeyInfo(info, apiKey);
  console.log('key info:', { readOnly: info.readOnly, uta: info.uta, ipBound: info.ips.length > 0, problems: check.problems });
  console.log('clock offset ms:', venue.health().clockOffsetMs);
  console.log('balances:', (await venue.getBalances(creds)).map((b) => `${b.coin}=${b.walletBalance}`).join(', ') || '(none)');
  console.log('open spot orders:', (await venue.getOpenOrders(creds, 'spot')).length);
  console.log('executions (7 days):', (await venue.getExecutions(creds, { category: 'spot' })).length);
  if (process.argv.includes('--place')) {
    const rules = await venue.getInstrument('spot', 'BTCUSDT');
    const orderLinkId = `vx-smoke-${randomBytes(8).toString('hex')}`;
    const ack = await venue.placeOrder(creds, { category: 'spot', symbol: 'BTCUSDT', side: 'BUY', orderType: 'LIMIT', qty: rules.minQty, price: rules.tickSize === '0.01' ? '1000.00' : '1000', timeInForce: 'POST_ONLY', orderLinkId });
    console.log('placed:', ack);
    console.log('status:', (await venue.getOrderStatus(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId }))?.venueStatus);
    console.log('cancel:', await venue.cancelOrder(creds, { category: 'spot', symbol: 'BTCUSDT', orderLinkId }));
  }
  console.log('health:', venue.health());
}

main().catch((error: unknown) => {
  console.error('Smoke test failed:', error instanceof Error ? `${error.name}: ${error.message}` : 'error');
  process.exitCode = 1;
});
