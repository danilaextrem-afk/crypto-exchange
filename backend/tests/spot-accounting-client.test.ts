import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { SandboxSpot } from '../src/exchange/sandbox-spot.ts';
import { parseSpotAccountingReport } from '../../mobile/src/api/spotAccountingEvidence.ts';

// Cross-package integration tests are type-checked using the existing Expo/bundler
// configuration, not the backend's NodeNext/verbatimModuleSyntax configuration.
test('actual settled SQLite evidence passes the client FIFO wire decoder', t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const btc = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', tickSize: '0.01', quantityStep: '0.001', minNotional: '1' };
  const now = 1700000000000;
  const spot = new SandboxSpot(db, btc, () => now);
  for (const user of ['alice', 'bob']) {
    db.run('INSERT INTO users (id,email,display_name,password_hash,created_at,updated_at,password_changed_at) VALUES (?,?,?,?,?,?,?)',
      user, user + '@example.test', 'T', 'x', 1, 1, 1);
    spot.fund(user);
  }
  spot.enqueue('bob', 'sell', { kind: 'place', symbol: btc.symbol, side: 'SELL', quantity: '0.2', limitPrice: '100', tif: 'GTC' });
  spot.processBatch();
  spot.enqueue('alice', 'buy', { kind: 'place', symbol: btc.symbol, side: 'BUY', quantity: '0.2', limitPrice: '100', tif: 'GTC' });
  spot.processBatch();
  const wire = JSON.parse(JSON.stringify(spot.accountingEvidence('alice', btc.symbol))) as unknown;
  const report = parseSpotAccountingReport(wire, btc.symbol);
  if (report?.kind !== 'ready') throw Error('missing report');
  assert.equal(report.snapshotAt, now);
  assert.equal(report.knownRemainingQuantity, '0.1996');
  assert.equal(report.unknownRemainingQuantity, '1');
  assert.equal(report.remainingKnownCost, '20');
  assert.equal(report.unrealized, null);
});
