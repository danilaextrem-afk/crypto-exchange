/**
 * Phase 10: the hot queries must use an index (no full table scan) on the real schema.
 * EXPLAIN QUERY PLAN is run on the migrated database; a "SCAN <table>" row for a listed table fails the test.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db/database.ts';

const HOT: Array<[string, string, Array<string | number>]> = [
  ['session lookup by token', 'SELECT id, user_id FROM sessions WHERE token_hash = ?', ['h']],
  ['sessions of a user', 'SELECT id FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_used_at DESC', ['u', 1]],
  ['idempotency lookup', 'SELECT fingerprint, payload FROM demo_orders WHERE user_id = ? AND client_order_id = ?', ['u', 'c']],
  ['order by id for a user', 'SELECT payload FROM demo_orders WHERE user_id = ? AND order_id = ?', ['u', 'o']],
  ['order by id (matcher re-read)', 'SELECT payload, is_open FROM demo_orders WHERE order_id = ?', ['o']],
  ['open orders of a symbol (matcher)', 'SELECT order_id FROM demo_orders WHERE is_open = 1 AND symbol = ? ORDER BY seq ASC', ['BTCUSDT']],
  ['open orders of a user', 'SELECT payload FROM demo_orders WHERE user_id = ? AND is_open = 1 ORDER BY seq ASC', ['u']],
  ['order history page', 'SELECT payload FROM demo_orders WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
  ['trade history page', 'SELECT payload FROM demo_trades WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
  ['ledger page', 'SELECT amount FROM demo_ledger WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
  ['balances of a user', 'SELECT asset, amount, locked FROM demo_balances WHERE user_id = ?', ['u']],
  ['login lockout counter', 'SELECT count, first_at FROM auth_failures WHERE scope = ? AND key_hash = ?', ['s', 'k']],
  ['audit trail of a user', 'SELECT event FROM audit_log WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
  ['audit trail by event', 'SELECT COUNT(*) FROM audit_log WHERE event = ? AND at >= ?', ['e', 1]],
  ['audit retention purge', 'DELETE FROM audit_log WHERE at < ?', [1]],
  ['expired sessions purge', 'DELETE FROM sessions WHERE expires_at <= ?', [1]],
  ['registrations per address', 'SELECT COUNT(*) FROM registration_log WHERE ip_hash = ? AND created_at >= ?', ['i', 1]],
  ['notifications page', 'SELECT * FROM notifications WHERE user_id = ? ORDER BY seq DESC LIMIT 50', ['u']],
  ['alerts to evaluate', 'SELECT * FROM price_alerts WHERE enabled = 1 AND currency = ?', ['usd']],
];

describe('Phase 10: hot queries use an index', () => {
  const db = openDatabase(':memory:');
  for (const [name, sql, params] of HOT) {
    it(name, () => {
      const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
      const scans = plan.filter((d) => /^SCAN /.test(d) && !/USING (COVERING )?INDEX/.test(d));
      assert.deepEqual(scans, [], `full table scan: ${plan.join(' | ')}`);
    });
  }

  it('control: the detector does see a full scan (a filter on an unindexed column)', () => {
    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT payload FROM demo_orders WHERE status = 'x'").map((r) => r.detail);
    assert.ok(plan.some((d) => /^SCAN /.test(d) && !/USING (COVERING )?INDEX/.test(d)), plan.join(' | '));
  });
});
