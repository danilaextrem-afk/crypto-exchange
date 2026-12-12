import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSpotAccountingReport } from '../spotAccountingEvidence.ts';

function fixture() {
  return { kind: 'ready', evidence: {
    market: { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' }, verifiedCompleteHistory: true,
    openingLots: [{ quantity: '1', quoteCost: null }], closingQuantity: '1.1996', serverTime: 1000,
    executions: { items: [{ id: '1', orderId: '2', symbol: 'BTCUSDT', side: 'BUY', role: 'taker',
      quantity: '0.2', price: '100', fee: '0.0004', feeAsset: 'BTC', executedAt: 900 }], nextCursor: null as string | null },
    mark: { symbol: 'BTCUSDT', price: '100', executedAt: 900 },
  } };
}
test('valid server evidence calculates known acquisition cost and preserves unknown opening cost', () => {
  const result = parseSpotAccountingReport(fixture(), 'BTCUSDT');
  assert.equal(result?.kind, 'ready');
  if (result?.kind !== 'ready') throw Error('missing report');
  assert.equal(result.knownRemainingQuantity, '0.1996');
  assert.equal(result.snapshotAt, 1000);
  assert.equal(result.unknownRemainingQuantity, '1');
  assert.equal(result.remainingKnownCost, '20');
  assert.equal(result.unrealized, null);
});
test('unavailable responses never return partial financial data', () => {
  for (const reason of ['HISTORY_LIMIT', 'JOURNAL_MISMATCH', 'HIDDEN_BALANCES']) {
    assert.deepEqual(parseSpotAccountingReport({ kind: 'unavailable', reason }, 'BTCUSDT'), { kind: 'unavailable', reason });
  }
  assert.equal(parseSpotAccountingReport({ kind: 'unavailable', reason: 'UNKNOWN' }, 'BTCUSDT'), null);
  assert.equal(parseSpotAccountingReport({ kind: 'unavailable', reason: 'HIDDEN_BALANCES', evidence: fixture().evidence }, 'BTCUSDT'), null);
});
test('never accepts generic executions, unverified or paged evidence, or another market', () => {
  assert.equal(parseSpotAccountingReport(fixture().evidence.executions, 'BTCUSDT'), null);
  assert.equal(parseSpotAccountingReport(fixture(), 'ETHUSDT'), null);
  const f = fixture(); f.evidence.verifiedCompleteHistory = false;
  assert.equal(parseSpotAccountingReport(f, 'BTCUSDT'), null);
  f.evidence.verifiedCompleteHistory = true; f.evidence.executions.nextCursor = '1';
  assert.equal(parseSpotAccountingReport(f, 'BTCUSDT'), null);
});
test('malformed quantities, dates, mark and oversized lot lists are rejected', () => {
  const f = fixture(); f.evidence.closingQuantity = '1e2';
  assert.equal(parseSpotAccountingReport(f, 'BTCUSDT'), null);
  f.evidence.closingQuantity = '1.1996'; f.evidence.mark.executedAt = 1001;
  assert.equal(parseSpotAccountingReport(f, 'BTCUSDT'), null);
  f.evidence.mark.executedAt = 900; f.evidence.openingLots = Array.from({ length: 201 }, () => ({ quantity: '1', quoteCost: null }));
  assert.equal(parseSpotAccountingReport(f, 'BTCUSDT'), null);
});
test('mathematically inconsistent evidence cannot produce a ready report', () => {
  const f = fixture(); f.evidence.closingQuantity = '2';
  assert.deepEqual(parseSpotAccountingReport(f, 'BTCUSDT'), { kind: 'unavailable', reason: 'BALANCE_MISMATCH' });
});
