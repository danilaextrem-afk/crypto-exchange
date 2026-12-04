/**
 * Opt-in smoke test against Bybit testnet. --public-only sends no credentials.
 * Authenticated checks are read-only unless --place is supplied.
 * Test credentials belong in the runner's environment. This script never uses mainnet.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { systemClock } from '../src/common/clock.ts';
import { Decimal } from '../src/common/decimal.ts';
import { createLogger, registerSecretValue } from '../src/common/logger.ts';
import { validateKeyInfo } from '../src/live-trading/access.ts';
import { BYBIT_HOSTS, BybitV5Venue } from '../src/live-trading/bybit/bybit-v5-venue.ts';
import { bybitLiveRules, outboundTransport } from '../src/live-trading/bybit/transport.ts';
import { isVenueError } from '../src/live-trading/errors.ts';
import type { OrderRef, VenueCredentials, VenueOrder } from '../src/live-trading/types.ts';

async function checkStream(venue: BybitV5Venue, creds: VenueCredentials): Promise<void> {
  let connected!: () => void;
  const ready = new Promise<void>((resolve) => { connected = resolve; });
  const stream = venue.openPrivateStream(creds, (event) => {
    if (event.kind === 'connected') connected();
  });
  const timer = new AbortController();
  try {
    stream.start();
    await Promise.race([
      ready,
      delay(20_000, undefined, { signal: timer.signal }).then(() => {
        throw new Error('Private WebSocket did not authenticate and subscribe within 20 seconds');
      }),
    ]);
  } finally {
    timer.abort();
    stream.stop();
  }
}

async function waitForOrder(
  venue: BybitV5Venue,
  creds: VenueCredentials,
  ref: OrderRef,
  matches: (order: VenueOrder) => boolean,
): Promise<VenueOrder> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const order = await venue.getOrderStatus(creds, ref);
    if (order !== null && matches(order)) return order;
    if (attempt < 7) await delay(500);
  }
  throw new Error(`Could not confirm the expected testnet order state for ${ref.orderLinkId}`);
}

async function placeAndCancel(venue: BybitV5Venue, creds: VenueCredentials): Promise<void> {
  const symbol = 'BTCUSDT';
  const price = Decimal.tryParse(process.env.LIVE_SMOKE_PRICE);
  const qty = Decimal.tryParse(process.env.LIVE_SMOKE_QTY);
  if (price === null || qty === null || !price.isPositive() || !qty.isPositive()) {
    throw new Error('--place requires positive testnet limit price and quantity via LIVE_SMOKE_PRICE and LIVE_SMOKE_QTY');
  }
  const rules = await venue.getInstrument('spot', symbol);
  const value = price.mul(qty);
  if (!price.isMultipleOf(Decimal.parse(rules.tickSize)) ||
      !qty.isMultipleOf(Decimal.parse(rules.qtyStep)) ||
      (rules.minNotional !== null && value.lt(Decimal.parse(rules.minNotional))) ||
      (rules.maxQty !== null && qty.gt(Decimal.parse(rules.maxQty))) ||
      (rules.maxNotional !== null && value.gt(Decimal.parse(rules.maxNotional)))) {
    throw new Error('Test order does not meet the Bybit testnet instrument limits');
  }
  const ref = { category: 'spot', symbol, orderLinkId: `vx-smoke-${randomBytes(8).toString('hex')}` } as const;
  console.log('Testnet order link:', ref.orderLinkId);

  let mayExist = true;
  try {
    try {
      const ack = await venue.placeOrder(creds, { ...ref, side: 'BUY', orderType: 'LIMIT', qty: qty.toString(), price: price.toString(), timeInForce: 'POST_ONLY' });
      if (ack.orderLinkId !== ref.orderLinkId) throw new Error('Bybit acknowledged an unexpected order link');
    } catch (error: unknown) {
      if (isVenueError(error) && error.definitive) {
        mayExist = false;
        throw error;
      }
      // The venue may have accepted the write before the response was lost. Look it up, never resend.
      console.log('Create acknowledgement unavailable. Checking the original order link.');
    }
    const open = await waitForOrder(venue, creds, ref, (order) => order.state !== 'UNTRIGGERED');
    if (open.state !== 'ACKED' || !Decimal.parse(open.cumExecQty).isZero()) {
      throw new Error(`Expected an unfilled open order, received ${open.venueStatus}`);
    }
  } finally {
    if (mayExist) {
      try {
        await venue.cancelOrder(creds, ref);
      } catch (error: unknown) {
        if (!isVenueError(error)) throw error;
        // An acknowledgement can be lost or the order can already be terminal. Verify via reads.
        console.log(`Cancel acknowledgement unavailable (${error.kind}). Checking the original order link.`);
      }
      const closed = await waitForOrder(venue, creds, ref, (order) => ['CANCELLED', 'FILLED', 'REJECTED'].includes(order.state));
      if (closed.state !== 'CANCELLED' || !Decimal.parse(closed.cumExecQty).isZero()) {
        throw new Error(`Expected cancellation with no fills for ${ref.orderLinkId}, received ${closed.venueStatus}`);
      }
    }
  }
  console.log('Testnet order was opened and cancelled with zero fills.');
}

async function main(): Promise<void> {
  if (process.env.BYBIT_TESTNET_SMOKE !== 'yes') throw new Error('Set BYBIT_TESTNET_SMOKE=yes to run the Bybit testnet smoke explicitly');
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (flag !== '--public-only' && flag !== '--place') throw new Error('Unknown testnet smoke option');
  }
  const publicOnly = flags.has('--public-only');
  const place = flags.has('--place');
  if (publicOnly && place) throw new Error('--public-only and --place cannot be combined');

  const hosts = BYBIT_HOSTS.testnet;
  const venue = new BybitV5Venue({
    env: 'testnet', restUrl: hosts.rest, wsUrl: hosts.ws,
    transport: outboundTransport(bybitLiveRules(hosts.rest)), clock: systemClock, logger: createLogger({ level: 'info' }),
  });
  if (publicOnly) {
    const instrument = await venue.getInstrument('spot', 'BTCUSDT');
    console.log('Bybit testnet public instrument endpoint responded:', {
      symbol: 'BTCUSDT', tickSize: instrument.tickSize, qtyStep: instrument.qtyStep,
    });
    return;
  }

  const apiKey = process.env.LIVE_SMOKE_API_KEY ?? '';
  const apiSecret = process.env.LIVE_SMOKE_API_SECRET ?? '';
  if (apiKey === '' || apiSecret === '') throw new Error('LIVE_SMOKE_API_KEY and LIVE_SMOKE_API_SECRET are required');
  registerSecretValue(apiKey);
  registerSecretValue(apiSecret);
  const creds = { apiKey, apiSecret };
  const check = validateKeyInfo(await venue.getKeyInfo(creds), apiKey);
  if (check.problems.length !== 0) throw new Error(`Testnet API key failed linking requirements: ${check.problems.join(', ')}`);
  if (place && !check.canTrade) throw new Error('--place requires SpotTrade permission and a write-enabled testnet key');

  console.log('Clock offset (ms):', venue.health().clockOffsetMs);
  console.log('Balance entries:', (await venue.getBalances(creds)).length);
  console.log('Open spot orders:', (await venue.getOpenOrders(creds, 'spot')).length);
  console.log('Recent executions:', (await venue.getExecutions(creds, { category: 'spot' })).length);
  await checkStream(venue, creds);
  console.log('Private WebSocket authenticated and subscribed.');
  if (place) await placeAndCancel(venue, creds);
}

main().catch((error: unknown) => {
  if (isVenueError(error)) console.error('Bybit testnet smoke failed:', error.kind, error.retCode ?? '');
  else console.error('Bybit testnet smoke failed:', error instanceof Error ? error.message : 'unrecognized error');
  process.exitCode = 1;
});
