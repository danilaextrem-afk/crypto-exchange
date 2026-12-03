import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Decimal } from '../src/common/decimal.ts';
import { openDatabase } from '../src/db/database.ts';
import { SpotCommandQueue } from '../src/exchange/spot-command-queue.ts';
import { SPOT_FEE_ACCOUNT } from '../src/exchange/spot-fees.ts';
import { SpotLedger } from '../src/exchange/spot-ledger.ts';
import { SpotSettlement } from '../src/exchange/spot-settlement.ts';
import { checkIntegrity } from '../src/ops/integrity.ts';

const market = {
  symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT',
  tickSize: '0.0000000000000001', quantityStep: '0.00000001', minNotional: '0.0001',
};
const price = '100.1234567890123456';
const initialQuoteHold = '0.002005472839483917282368';
const residualQuoteHold = '0.001003237037025903702912';
const buyerFinalQuote = '0.998997764197541986420544';

const scenarios = [
  {
    label: 'two fills round fees separately',
    fills: [
      { quantity: '0.00000499', makerFee: '0', takerFee: '0.00000099' },
      { quantity: '0.00000502', makerFee: '0', takerFee: '0.000001' },
    ],
    btcFee: '0', quoteFee: '0.00000199',
    buyerBtc: '0.00001001', sellerQuote: '0.001000245802458013579456',
  },
  {
    label: 'one fill of the same volume crosses both fee rounding boundaries',
    fills: [{ quantity: '0.00001001', makerFee: '0.00000001', takerFee: '0.000002' }],
    btcFee: '0.00000001', quoteFee: '0.000002',
    buyerBtc: '0.00001', sellerQuote: '0.001000235802458013579456',
  },
] as const;

for (const scenario of scenarios) {
  test(`maximum-scale spot reserve and cancellation conserve both assets: ${scenario.label}`, (t) => {
    const db = openDatabase(':memory:');
    t.after(() => db.close());
    const queue = new SpotCommandQueue(db);
    const ledger = new SpotLedger(db);
    const worker = new SpotSettlement(db, market, () => 1000);
    ledger.issueSandbox('buyer-seed', 'buyer', 'USDT', '1');
    ledger.issueSandbox('seller-seed', 'seller', 'BTC', '1');

    const balance = (accountId: string, asset: string, bucket: 'AVAILABLE' | 'LOCKED' = 'AVAILABLE') =>
      ledger.balance({ accountId, bucket }, asset);
    const assertConserved = () => {
      for (const asset of [market.base, market.quote]) {
        let total = Decimal.parse(balance(SPOT_FEE_ACCOUNT, asset));
        for (const account of ['buyer', 'seller']) {
          total = total.add(Decimal.parse(balance(account, asset)));
          total = total.add(Decimal.parse(balance(account, asset, 'LOCKED')));
        }
        assert.equal(total.toString(), '1', `${asset} total across participants and fees`);
      }
    };
    const submit = (account: string, key: string, command: Parameters<SpotCommandQueue['enqueue']>[2]) => {
      const queued = queue.enqueue(account, key, command);
      assert.equal(worker.processNext(), queued.sequence);
      const receipt = queue.enqueue(account, key, command);
      assert.equal(receipt.state, 'PROCESSED');
      assertConserved();
      return receipt;
    };

    const bid = submit('buyer', 'bid', {
      kind: 'place', symbol: market.symbol, side: 'BUY', tif: 'GTC', limitPrice: price, quantity: '0.00002003',
    });
    assert.equal(balance('buyer', 'USDT', 'LOCKED'), initialQuoteHold);
    const entryFill = { kind: 'place', symbol: market.symbol, side: 'SELL', tif: 'IOC', limitPrice: price } as const;
    for (const [index, fill] of scenario.fills.entries()) {
      const receipt = submit('seller', `take:${index}`, { ...entryFill, quantity: fill.quantity });
      assert.deepEqual(receipt.result, { orderId: receipt.sequence, filled: fill.quantity, resting: '0', cancelled: '0', reason: 'COMPLETE' });
    }
    const trades = db.all<{ quantity: string; makerFee: string; takerFee: string }>(
      'SELECT quantity, maker_fee AS makerFee, taker_fee AS takerFee FROM exchange_spot_trades ORDER BY id',
    );
    assert.deepEqual(trades.map((row) => ({ ...row })), scenario.fills);
    assert.equal(balance('buyer', 'USDT', 'LOCKED'), residualQuoteHold);
    assert.equal(balance('buyer', 'BTC'), scenario.buyerBtc);
    assert.equal(balance('seller', 'USDT'), scenario.sellerQuote);
    assert.equal(balance('seller', 'BTC'), '0.99998999');
    assert.equal(balance(SPOT_FEE_ACCOUNT, 'BTC'), scenario.btcFee);
    assert.equal(balance(SPOT_FEE_ACCOUNT, 'USDT'), scenario.quoteFee);
    assert.deepEqual(worker.snapshot().bids, [{ price, quantity: '0.00001002' }]);

    const cancel = { kind: 'cancel', symbol: market.symbol, orderId: bid.sequence } as const;
    const cancelled = submit('buyer', 'cancel', cancel);
    assert.deepEqual(queue.enqueue('buyer', 'cancel', cancel), cancelled);
    assert.equal(worker.processNext(), null);
    assert.equal(balance('buyer', 'USDT', 'LOCKED'), '0');
    assert.equal(balance('buyer', 'USDT'), buyerFinalQuote);
    assert.equal(balance('seller', 'BTC', 'LOCKED'), '0');
    assert.deepEqual(worker.snapshot().bids, []);
    assert.deepEqual(worker.snapshot().asks, []);
    assertConserved();
    assert.deepEqual(ledger.reconcile(), []);
    assert.equal(checkIntegrity(db, () => 1000, true).ok, true);
  });
}
