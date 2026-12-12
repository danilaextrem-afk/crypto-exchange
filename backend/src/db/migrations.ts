/**
 * Versioned schema migrations. Never edit a migration that has shipped: add a new one instead.
 *
 * Conventions:
 *  - money, prices and quantities are TEXT holding plain decimal strings ("10000.5"); arithmetic
 *    happens in the Decimal class, never in SQL or floating point;
 *  - timestamps are INTEGER Unix milliseconds (UTC);
 *  - every user-owned row references users(id) ON DELETE CASCADE, so deleting an account removes
 *    all of its data in one statement;
 *  - `seq` columns are monotonic cursors for stable newest-first pagination.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  password_changed_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  client TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE demo_accounts (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  reset_at INTEGER
);

CREATE TABLE demo_balances (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (user_id, asset)
);

CREATE TABLE demo_orders (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_order_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  status TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, client_order_id)
);
CREATE INDEX demo_orders_user ON demo_orders(user_id, seq);

CREATE TABLE demo_trades (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_id TEXT NOT NULL UNIQUE,
  order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX demo_trades_user ON demo_trades(user_id, seq);

CREATE TABLE demo_ledger (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  asset TEXT NOT NULL,
  amount TEXT NOT NULL,
  balance_after TEXT NOT NULL,
  order_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX demo_ledger_user ON demo_ledger(user_id, seq);

CREATE TABLE demo_positions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asset TEXT NOT NULL,
  quantity TEXT NOT NULL,
  cost_basis TEXT NOT NULL,
  realized_pnl TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, asset)
);

CREATE TABLE notifications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX notifications_user ON notifications(user_id, seq);

CREATE TABLE price_alerts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  coin_id TEXT NOT NULL,
  coin_symbol TEXT NOT NULL,
  coin_name TEXT NOT NULL,
  coin_image TEXT,
  condition TEXT NOT NULL,
  target_price TEXT NOT NULL,
  currency TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  triggered_at INTEGER,
  triggered_price TEXT,
  last_price TEXT,
  last_checked_at INTEGER
);
CREATE INDEX price_alerts_user ON price_alerts(user_id, seq);
CREATE INDEX price_alerts_enabled ON price_alerts(enabled, currency, coin_id);

CREATE TABLE ai_conversations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX ai_conversations_user ON ai_conversations(user_id, product, seq);

CREATE TABLE ai_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX ai_messages_conversation ON ai_messages(conversation_id, seq);

CREATE TABLE ai_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  requests INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE ai_budget (
  day TEXT PRIMARY KEY,
  requests INTEGER NOT NULL,
  tokens INTEGER NOT NULL
);

CREATE TABLE support_tickets (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX support_tickets_user ON support_tickets(user_id, seq);
`,
  },
  {
    version: 2,
    name: 'ai message source and escalation',
    sql: `
ALTER TABLE ai_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'ai';
ALTER TABLE ai_messages ADD COLUMN escalate INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 3,
    name: 'ai idempotent messages, fallback reason, reference articles',
    sql: `
ALTER TABLE ai_messages ADD COLUMN client_message_id TEXT;
ALTER TABLE ai_messages ADD COLUMN fallback_reason TEXT;
ALTER TABLE ai_messages ADD COLUMN articles TEXT NOT NULL DEFAULT '[]';
CREATE UNIQUE INDEX ai_messages_client_id ON ai_messages (conversation_id, client_message_id) WHERE client_message_id IS NOT NULL;
`,
  },
  {
    version: 4,
    name: 'support ticket delivery attempts',
    sql: `
ALTER TABLE support_tickets ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE support_tickets ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX support_tickets_due ON support_tickets(status, next_attempt_at);
`,
  },
  {
    version: 5,
    name: 'email verification, registration limits, audit log, AI daily statistics',
    sql: `
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;

CREATE TABLE email_verifications (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL,
  sends_day TEXT NOT NULL,
  sends INTEGER NOT NULL DEFAULT 0
);

-- Only a keyed hash of the address is kept, and only for 24 hours.
CREATE TABLE registration_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ip_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX registration_log_ip ON registration_log(ip_hash, created_at);

-- Security events. user_id has no foreign key on purpose: the trail outlives a deleted account
-- (pseudonymous id, no e-mail, IP only as a keyed hash), and is purged after AUDIT_RETENTION_DAYS.
CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  user_id TEXT,
  ip_hash TEXT,
  details TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_log_at ON audit_log(at);
CREATE INDEX audit_log_user ON audit_log(user_id, seq);

CREATE TABLE ai_daily_stats (
  day TEXT PRIMARY KEY,
  provider_calls INTEGER NOT NULL DEFAULT 0,
  ai_answers INTEGER NOT NULL DEFAULT 0,
  fallbacks INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms_total INTEGER NOT NULL DEFAULT 0,
  failures TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE server_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    version: 6,
    name: 'watchlist (favourite coins) on the server',
    sql: `
CREATE TABLE watchlist (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  coin_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, coin_id)
);
CREATE INDEX watchlist_order ON watchlist(user_id, position);
`,
  },
  {
    version: 7,
    name: 'feedback on AI answers (thumbs up / down)',
    sql: `
ALTER TABLE ai_messages ADD COLUMN feedback INTEGER;
ALTER TABLE ai_messages ADD COLUMN feedback_at INTEGER;
CREATE INDEX ai_messages_feedback ON ai_messages(feedback_at) WHERE feedback IS NOT NULL;
`,
  },
  {
    version: 8,
    name: 'daily value snapshots of the DEMO account',
    sql: `
-- One row per account and UTC day: the account value at the last snapshot of that day.
-- Written only when every position had a live price; a day without such a moment stays empty.
CREATE TABLE demo_equity_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  equity TEXT NOT NULL,
  cash TEXT NOT NULL,
  positions_value TEXT NOT NULL,
  taken_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
`,
  },
  {
    version: 9,
    name: 'DEMO limit orders: reserved funds and open orders',
    sql: `
-- demo_balances.amount stays the FREE amount (as before); locked = reserved by open limit orders.
ALTER TABLE demo_balances ADD COLUMN locked TEXT NOT NULL DEFAULT '0';
ALTER TABLE demo_orders ADD COLUMN order_type TEXT NOT NULL DEFAULT 'MARKET';
-- 1 while a limit order waits; the matcher scans only these rows.
ALTER TABLE demo_orders ADD COLUMN is_open INTEGER NOT NULL DEFAULT 0;
-- Funds still reserved by this order (quote for BUY, base for SELL).
ALTER TABLE demo_orders ADD COLUMN locked TEXT NOT NULL DEFAULT '0';
CREATE INDEX demo_orders_open ON demo_orders(is_open, symbol) WHERE is_open = 1;
`,
  },
  {
    version: 10,
    name: 'phase 10: persistent login lockouts, indexes for housekeeping and audit counters',
    sql: `
-- Failed-login and failed-password-check counters survive a restart (before: in memory only).
-- key_hash is a keyed hash: neither e-mail addresses nor IP addresses are stored here.
CREATE TABLE auth_failures (
  scope TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope, key_hash)
);
CREATE INDEX auth_failures_first ON auth_failures(first_at);
-- Purging expired sessions of everybody (before: only the owner's expired sessions on their next login).
CREATE INDEX sessions_expires ON sessions(expires_at);
-- audit_log.count(event, since) and /v1/ops/audit?event=...
CREATE INDEX audit_log_event ON audit_log(event, at);
`,
  },
  {
    // Version 10 belongs to Phase 10 (branch phase-10-security-infrastructure: persistent login
    // lockouts). Phase 11 was first published as 10 too; it is 11 so that both phases merge.
    // database.ts renumbers the row of a database created by that earlier Phase 11 build.
    version: 11,
    name: 'Phase 11: trading journal; percent price alerts',
    sql: `
CREATE TABLE trade_journal (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES demo_orders(order_id) ON DELETE CASCADE,
  note TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  entry_reason TEXT,
  exit_reason TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, order_id)
);
-- «change by N %» alerts keep the percent and the price it was counted from (display only; the
-- target_price is what the checker compares).
ALTER TABLE price_alerts ADD COLUMN change_percent TEXT;
ALTER TABLE price_alerts ADD COLUMN base_price TEXT;
`,
  },
  {
    version: 12,
    name: 'Phase 11: open orders of one user without scanning everybody (placing an order, the open list)',
    sql: `
-- «How many open orders does this user have» and «the open orders of this user» used the index of ALL
-- open orders (demo_orders_open), so placing an order became slower with every waiting order of other
-- users (measured: 0.28 ms with 2 000 waiting orders, 1.6 ms with 10 000).
CREATE INDEX demo_orders_user_open ON demo_orders(user_id, symbol) WHERE is_open = 1;
`,
  },
  {
    version: 13,
    name: 'Phase 12: wake index of open orders (the matching round no longer reads every open order)',
    sql: `
-- The price level that wakes an open order and the side it is crossed from (see conditional.ts, wakeOf).
-- wake_price is a double used only to pre-select candidates; the decision is made on exact decimals.
ALTER TABLE demo_orders ADD COLUMN wake_dir TEXT;
ALTER TABLE demo_orders ADD COLUMN wake_price REAL;
UPDATE demo_orders SET
  wake_dir = CASE
    WHEN json_extract(payload, '$.stopPrice') IS NOT NULL AND json_extract(payload, '$.triggered') = 0 THEN COALESCE(json_extract(payload, '$.trigger'), 'UP')
    WHEN side = 'BUY' THEN 'DOWN' ELSE 'UP' END,
  wake_price = CAST(CASE
    WHEN json_extract(payload, '$.stopPrice') IS NOT NULL AND json_extract(payload, '$.triggered') = 0 THEN json_extract(payload, '$.stopPrice')
    ELSE json_extract(payload, '$.limitPrice') END AS REAL)
WHERE is_open = 1;
CREATE INDEX demo_orders_wake ON demo_orders(symbol, side, wake_dir, wake_price) WHERE is_open = 1;
`,
  },
  {
    version: 14,
    name: 'Phase 12: system accounts — the other side of every DEMO posting (double entry), for reconciliation',
    sql: `
-- No user ids here: the system side survives an account reset or deletion.
CREATE TABLE system_ledger (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL CHECK (account IN ('ISSUANCE', 'RESERVED', 'MARKET', 'SPREAD', 'FEES')),
  asset TEXT NOT NULL,
  amount TEXT NOT NULL,
  kind TEXT NOT NULL,
  order_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX system_ledger_account ON system_ledger(account, asset, seq);
CREATE TABLE system_balances (
  account TEXT NOT NULL,
  asset TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY (account, asset)
) WITHOUT ROWID;
`,
  },
  {
    version: 15,
    name: 'Final release: two-factor sign-in (TOTP), recovery codes, sign-in challenges',
    sql: `
-- The TOTP seed is stored sealed (AES-256-GCM with a key derived from the server secret), never in clear.
ALTER TABLE users ADD COLUMN totp_secret TEXT;
ALTER TABLE users ADD COLUMN totp_pending TEXT;
ALTER TABLE users ADD COLUMN totp_enabled_at INTEGER;
-- The last accepted 30-second step: a code is accepted once (no replay within its validity).
ALTER TABLE users ADD COLUMN totp_last_step INTEGER NOT NULL DEFAULT 0;
-- One-time recovery codes: only keyed hashes are stored.
CREATE TABLE mfa_recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at INTEGER,
  PRIMARY KEY (user_id, code_hash)
) WITHOUT ROWID;
-- After a correct password the second step is bound to a short-lived challenge (only its hash is stored).
CREATE TABLE mfa_challenges (
  challenge_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX mfa_challenges_expires ON mfa_challenges(expires_at);
`,
  },
  {
    version: 16,
    name: 'Final release: staff roles, reversible account suspension, feature flags, ticket progress and priority',
    sql: `
CREATE TABLE user_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('support', 'moderator', 'admin')),
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, role)
) WITHOUT ROWID;
CREATE INDEX user_roles_role ON user_roles(role);
-- Suspension is reversible: the account and its data stay, sign-in is refused.
ALTER TABLE users ADD COLUMN suspended_at INTEGER;
ALTER TABLE users ADD COLUMN suspended_reason TEXT;
CREATE TABLE feature_flags (
  key TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
) WITHOUT ROWID;
-- Staff side of a ticket: how far it is, and how urgent (delivery to a helpdesk stays in status).
ALTER TABLE support_tickets ADD COLUMN progress TEXT NOT NULL DEFAULT 'open' CHECK (progress IN ('open', 'in_progress', 'resolved'));
ALTER TABLE support_tickets ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent'));
CREATE INDEX support_tickets_progress ON support_tickets(progress, priority);
`,
  },
  {
    version: 17,
    name: 'Final release: good-till-date LIMIT orders (EXPIRED status)',
    sql: `
-- When an open LIMIT order expires (ms); NULL = good till cancelled, and always NULL once closed.
ALTER TABLE demo_orders ADD COLUMN expire_at INTEGER;
CREATE INDEX demo_orders_expire ON demo_orders(expire_at) WHERE is_open = 1 AND expire_at IS NOT NULL;
`,
  },
  {
    version: 18,
    name: 'Futures simulator: virtual isolated-margin positions, idempotent open/close requests',
    sql: `
-- DEMO only: margin and PnL are virtual funds of the DEMO account, booked through demo_ledger / system_ledger.
CREATE TABLE futures_positions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  leverage INTEGER NOT NULL CHECK (leverage BETWEEN 1 AND 20),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED', 'LIQUIDATED')),
  quantity TEXT NOT NULL,
  initial_quantity TEXT NOT NULL,
  entry_price TEXT NOT NULL,
  margin TEXT NOT NULL,
  initial_margin TEXT NOT NULL,
  liq_price TEXT NOT NULL,
  -- The liquidation price as a number, only to find candidates fast; the decision is made on decimals.
  liq_wake REAL NOT NULL,
  realized_pnl TEXT NOT NULL DEFAULT '0',
  fees TEXT NOT NULL DEFAULT '0',
  close_price TEXT,
  close_reason TEXT CHECK (close_reason IN ('USER', 'LIQUIDATION')),
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX futures_positions_user_status ON futures_positions(user_id, status, seq);
CREATE INDEX futures_positions_history ON futures_positions(user_id, seq) WHERE status != 'OPEN';
CREATE INDEX futures_positions_wake ON futures_positions(symbol, side, liq_wake) WHERE status = 'OPEN';
CREATE TABLE futures_requests (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_request_id)
) WITHOUT ROWID;
`,
  },
  {
    version: 19,
    name: 'Community: member profiles, posts, comments, reports, mute',
    sql: `
-- Public member profile; the public id (mbr_...) is not the account id, the e-mail is never stored here.
-- name_key makes display names unique across look-alike spellings.
CREATE TABLE community_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  bio TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  muted_until INTEGER,
  muted_reason TEXT
) WITHOUT ROWID;
-- Posts and comments are deleted softly (deleted_at) or hidden by a moderator (hidden_at); text_key finds repeated text.
CREATE TABLE community_posts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  text_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER,
  hidden_at INTEGER,
  hidden_by TEXT,
  hidden_reason TEXT
);
CREATE INDEX community_posts_author ON community_posts(author_id, seq);
CREATE INDEX community_posts_dup ON community_posts(author_id, text_key, created_at);
CREATE TABLE community_comments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  post_id TEXT NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  text_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER,
  deleted_at INTEGER,
  hidden_at INTEGER,
  hidden_by TEXT,
  hidden_reason TEXT
);
CREATE INDEX community_comments_post ON community_comments(post_id, seq);
CREATE INDEX community_comments_author ON community_comments(author_id, seq);
CREATE INDEX community_comments_dup ON community_comments(author_id, text_key, created_at);
-- One report per user per target.
CREATE TABLE community_reports (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('post', 'comment', 'profile')),
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('spam', 'profit_promises', 'signals_selling', 'solicitation', 'abuse', 'other')),
  details TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_by TEXT,
  resolved_at INTEGER,
  resolution TEXT,
  UNIQUE (reporter_id, target_type, target_id)
);
CREATE INDEX community_reports_queue ON community_reports(status, seq);
CREATE INDEX community_reports_target ON community_reports(target_type, target_id, status);
`,
  },
  {
    // 18 futures, 19 community; 20–21 are reserved by parallel work; passkeys take 22 (gaps are allowed: versions only need to be unique and in order).
    version: 22,
    name: 'Passkeys (WebAuthn): credentials, per-user handles, single-use ceremony challenges',
    sql: `
-- A random handle per account is what the authenticator stores as user.id (never the e-mail or the account id).
CREATE TABLE webauthn_user_handles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  handle TEXT NOT NULL UNIQUE
) WITHOUT ROWID;
CREATE TABLE webauthn_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- base64url of the credential id; unique over all accounts (one credential can never be registered twice).
  credential_id TEXT NOT NULL UNIQUE,
  -- SubjectPublicKeyInfo DER, base64url; alg is the COSE algorithm (-7 ES256, -257 RS256).
  public_key TEXT NOT NULL,
  alg INTEGER NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL,
  attestation_format TEXT NOT NULL,
  aaguid TEXT NOT NULL,
  backup_eligible INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  -- Set when the signature counter went backwards (possible clone): the credential is no longer accepted.
  counter_regressed_at INTEGER
);
CREATE INDEX webauthn_credentials_user ON webauthn_credentials(user_id, created_at);
-- Only the keyed hash of a challenge is stored; a row is deleted when it is used (single use).
CREATE TABLE webauthn_challenges (
  challenge_hash TEXT PRIMARY KEY,
  ceremony TEXT NOT NULL CHECK (ceremony IN ('register', 'login', 'mfa')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT,
  bound_to TEXT,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX webauthn_challenges_expires ON webauthn_challenges(expires_at);
`,
  },
  {
    version: 23,
    name: 'Database check: index for the foreign key demo_trades.order_id (account reset and deletion no longer scan every trade)',
    sql: `
-- demo_trades.order_id REFERENCES demo_orders(order_id) ON DELETE CASCADE had no index on the child column, so
-- deleting one order (account reset, account deletion) scanned the whole demo_trades table: measured in
-- docs/final/db-check-result.json (db-check.ts). Versions 18-22 belong to parallel branches.
CREATE INDEX IF NOT EXISTS demo_trades_order ON demo_trades(order_id);
`,
  },
  {
    // 23 is taken by parallel work; 24 adds futures stop loss / take profit.
    version: 24,
    name: 'Futures: stop loss / take profit per position, close reasons STOP_LOSS / TAKE_PROFIT',
    sql: `
-- close_reason has a CHECK that cannot be altered in place, so the table is rebuilt (migration 18 stays untouched).
-- Nothing references futures_positions; rows keep their seq, so history cursors stay valid.
DROP INDEX futures_positions_user_status;
DROP INDEX futures_positions_history;
DROP INDEX futures_positions_wake;
ALTER TABLE futures_positions RENAME TO futures_positions_old;
CREATE TABLE futures_positions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  symbol TEXT NOT NULL,
  quote_asset TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('LONG', 'SHORT')),
  leverage INTEGER NOT NULL CHECK (leverage BETWEEN 1 AND 20),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLOSED', 'LIQUIDATED')),
  quantity TEXT NOT NULL,
  initial_quantity TEXT NOT NULL,
  entry_price TEXT NOT NULL,
  margin TEXT NOT NULL,
  initial_margin TEXT NOT NULL,
  liq_price TEXT NOT NULL,
  liq_wake REAL NOT NULL,
  realized_pnl TEXT NOT NULL DEFAULT '0',
  fees TEXT NOT NULL DEFAULT '0',
  close_price TEXT,
  close_reason TEXT CHECK (close_reason IN ('USER', 'LIQUIDATION', 'STOP_LOSS', 'TAKE_PROFIT')),
  opened_at INTEGER NOT NULL,
  closed_at INTEGER,
  updated_at INTEGER NOT NULL,
  -- Optional protective prices (decimal strings); NULL = not set. Checked with the liquidation price on every tick.
  stop_loss TEXT,
  take_profit TEXT,
  -- The same values as REAL: the wake-up index of the price checker (the decision itself is exact decimal).
  stop_wake REAL,
  take_wake REAL
);
INSERT INTO futures_positions (seq, position_id, user_id, symbol, quote_asset, side, leverage, status, quantity, initial_quantity, entry_price, margin, initial_margin,
    liq_price, liq_wake, realized_pnl, fees, close_price, close_reason, opened_at, closed_at, updated_at)
  SELECT seq, position_id, user_id, symbol, quote_asset, side, leverage, status, quantity, initial_quantity, entry_price, margin, initial_margin,
    liq_price, liq_wake, realized_pnl, fees, close_price, close_reason, opened_at, closed_at, updated_at FROM futures_positions_old;
DROP TABLE futures_positions_old;
CREATE INDEX futures_positions_user_status ON futures_positions(user_id, status, seq);
CREATE INDEX futures_positions_history ON futures_positions(user_id, seq) WHERE status != 'OPEN';
CREATE INDEX futures_positions_wake ON futures_positions(symbol, side, liq_wake) WHERE status = 'OPEN';
CREATE INDEX futures_positions_stop ON futures_positions(symbol, side, stop_wake) WHERE status = 'OPEN' AND stop_wake IS NOT NULL;
CREATE INDEX futures_positions_take ON futures_positions(symbol, side, take_wake) WHERE status = 'OPEN' AND take_wake IS NOT NULL;
`,
  },
  {
    // 18 futures, 19 community; 22 passkeys; 25 community reactions (18, 19, 22, 23, 24 belong to other work).
    version: 25,
    name: 'Community: reactions on posts and comments',
    sql: `
-- One row per (user, target, kind): the primary key makes toggling idempotent and one-reaction-per-kind structural.
-- target_id is a post or comment id (polymorphic, so no foreign key); triggers below remove the rows with their target.
CREATE TABLE community_reactions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL CHECK (target_type IN ('post', 'comment')),
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('like', 'useful', 'question')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, target_type, target_id, kind)
) WITHOUT ROWID;
-- Count queries: all reactions of one target, grouped by kind.
CREATE INDEX community_reactions_target ON community_reactions(target_type, target_id, kind);
CREATE TRIGGER community_reactions_post_gone AFTER DELETE ON community_posts
BEGIN DELETE FROM community_reactions WHERE target_type = 'post' AND target_id = OLD.id; END;
CREATE TRIGGER community_reactions_comment_gone AFTER DELETE ON community_comments
BEGIN DELETE FROM community_reactions WHERE target_type = 'comment' AND target_id = OLD.id; END;
`,
  },
  {
    // 26 is reserved for the LIVE trading infrastructure (18, 19, 22-25 and 27 belong to other work).
    version: 26,
    name: 'LIVE trading: venue links (sealed credentials), orders, append-only order events, executions, venue-reported balances/positions, reconciliation issues',
    sql: `
-- Everything LIVE lives in live_* tables; nothing here is ever written by the DEMO engine and the DEMO
-- tables are never written by LIVE code (tests/live-guard.test.ts). VeltriX holds NO client funds:
-- balances and positions below are copies of what the venue reported, with the time it was read.
CREATE TABLE live_venue_links (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  venue TEXT NOT NULL CHECK (venue IN ('bybit')),
  venue_env TEXT NOT NULL CHECK (venue_env IN ('mainnet', 'testnet')),
  method TEXT NOT NULL CHECK (method IN ('api_key', 'broker_oauth')),
  -- Last 4 characters of the API key, for the user to recognise it. Never the key or the secret.
  key_hint TEXT NOT NULL,
  -- AES-256-GCM (ServerSecrets.seal), purpose bound to the link id. NULL after unlink (wiped).
  sealed_credentials TEXT,
  permissions TEXT NOT NULL,
  can_trade INTEGER NOT NULL CHECK (can_trade IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('ACTIVE', 'UNLINKED')),
  created_at INTEGER NOT NULL,
  validated_at INTEGER NOT NULL,
  unlinked_at INTEGER,
  CHECK ((status = 'ACTIVE') = (sealed_credentials IS NOT NULL))
);
CREATE UNIQUE INDEX live_venue_links_one_active ON live_venue_links(user_id, venue) WHERE status = 'ACTIVE';

-- Retained trading records: no foreign key to users (the retention period is a Legal-gate decision).
CREATE TABLE live_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  -- Generated server-side, persisted BEFORE the order is sent; the venue's client order id.
  order_link_id TEXT NOT NULL UNIQUE,
  venue_order_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('spot', 'linear')),
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  order_type TEXT NOT NULL CHECK (order_type IN ('MARKET', 'LIMIT')),
  qty TEXT NOT NULL,
  price TEXT,
  time_in_force TEXT NOT NULL,
  notional_estimate TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CREATED', 'SENT', 'ACKED', 'REJECTED', 'UNKNOWN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED')),
  venue_status TEXT,
  cum_exec_qty TEXT NOT NULL DEFAULT '0',
  cum_exec_value TEXT NOT NULL DEFAULT '0',
  avg_price TEXT,
  reject_code TEXT,
  reject_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  venue_updated_at INTEGER,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX live_orders_user ON live_orders(user_id, created_at);
CREATE INDEX live_orders_pending ON live_orders(state) WHERE state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'PARTIALLY_FILLED');

-- Append-only audit trail of every state transition (and every amend/cancel request).
CREATE TABLE live_order_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  from_state TEXT,
  to_state TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('api', 'venue_rest', 'venue_ws', 'recovery', 'reconciliation')),
  details TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX live_order_events_order ON live_order_events(order_id, seq);
CREATE TRIGGER live_order_events_no_update BEFORE UPDATE ON live_order_events BEGIN SELECT RAISE(ABORT, 'live_order_events is append-only'); END;
CREATE TRIGGER live_order_events_no_delete BEFORE DELETE ON live_order_events BEGIN SELECT RAISE(ABORT, 'live_order_events is append-only'); END;

-- Fills as the venue reported them; one row per venue execution id (duplicates from REST and WS are ignored).
CREATE TABLE live_executions (
  venue TEXT NOT NULL,
  exec_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  order_id TEXT,
  order_link_id TEXT NOT NULL,
  venue_order_id TEXT NOT NULL,
  category TEXT NOT NULL,
  symbol TEXT NOT NULL,
  side TEXT NOT NULL,
  exec_price TEXT NOT NULL,
  exec_qty TEXT NOT NULL,
  exec_value TEXT NOT NULL,
  exec_fee TEXT NOT NULL,
  fee_currency TEXT,
  exec_type TEXT NOT NULL,
  exec_time INTEGER NOT NULL,
  is_maker INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('venue_rest', 'venue_ws')),
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (venue, exec_id)
) WITHOUT ROWID;
CREATE INDEX live_executions_order ON live_executions(order_id);
CREATE INDEX live_executions_user ON live_executions(user_id, exec_time);
CREATE TRIGGER live_executions_no_update BEFORE UPDATE ON live_executions BEGIN SELECT RAISE(ABORT, 'live_executions is append-only'); END;
CREATE TRIGGER live_executions_no_delete BEFORE DELETE ON live_executions BEGIN SELECT RAISE(ABORT, 'live_executions is append-only'); END;

-- Venue-reported copies. Replaced on every read; never edited by VeltriX.
CREATE TABLE live_balance_snapshots (
  link_id TEXT NOT NULL REFERENCES live_venue_links(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  coin TEXT NOT NULL,
  wallet_balance TEXT NOT NULL,
  locked TEXT NOT NULL,
  equity TEXT NOT NULL,
  usd_value TEXT,
  venue_reported_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (link_id, coin)
) WITHOUT ROWID;
CREATE TABLE live_position_snapshots (
  link_id TEXT NOT NULL REFERENCES live_venue_links(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  symbol TEXT NOT NULL,
  position_idx INTEGER NOT NULL,
  side TEXT NOT NULL,
  size TEXT NOT NULL,
  avg_price TEXT NOT NULL,
  mark_price TEXT NOT NULL,
  unrealised_pnl TEXT NOT NULL,
  venue_updated_at INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (link_id, category, symbol, position_idx)
) WITHOUT ROWID;

CREATE TABLE live_stream_state (
  link_id TEXT PRIMARY KEY REFERENCES live_venue_links(id) ON DELETE CASCADE,
  last_exec_time INTEGER,
  last_resync_at INTEGER,
  resyncs INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Differences between the local records and the venue. Flagged for a human; never silently "fixed".
CREATE TABLE live_reconciliation_issues (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  order_id TEXT,
  kind TEXT NOT NULL,
  local_value TEXT,
  venue_value TEXT,
  details TEXT NOT NULL DEFAULT '{}',
  detected_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT,
  resolution TEXT
);
CREATE INDEX live_reconciliation_open ON live_reconciliation_issues(resolved_at, detected_at);

-- LIVE needs to know whether THIS session was authenticated with a second factor (not only whether one
-- is enrolled): 'totp' or 'passkey', NULL for password-only sessions (and every session older than this).
ALTER TABLE sessions ADD COLUMN second_factor TEXT CHECK (second_factor IS NULL OR second_factor IN ('totp', 'passkey'));

-- Broker OAuth: single-use state values (hash only).
CREATE TABLE live_oauth_states (
  state_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
`,
  },
  {
    // 18 futures, 19 community, 22 passkeys; 23-26 belong to parallel work; compliance takes 27.
    version: 27,
    name: 'Compliance (KYC/AML readiness): identity status, screening, cases, consents, decisions, monitoring',
    sql: `
-- Compliance records deliberately have NO foreign key to users: when an account is deleted they are kept
-- until their retention period ends (COMPLIANCE_RETENTION_*_DAYS, placeholders until legal sets them).
-- They hold pseudonymous ids, statuses, levels, ISO country codes, reason CODES and timestamps ONLY:
-- no document images, no ID numbers, no names, no dates of birth, no addresses, no free text.
CREATE TABLE compliance_kyc (
  user_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_ref TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED')),
  requested_level TEXT NOT NULL CHECK (requested_level IN ('L1', 'L2')),
  level TEXT CHECK (level IN ('L1', 'L2')),
  country TEXT CHECK (country IS NULL OR length(country) = 2),
  age_verified INTEGER NOT NULL DEFAULT 0 CHECK (age_verified IN (0, 1)),
  reason_codes TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER,
  last_event_at INTEGER,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX compliance_kyc_expiry ON compliance_kyc(expires_at) WHERE status = 'APPROVED';
CREATE TABLE compliance_screening (
  user_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('CLEAR', 'POTENTIAL_MATCH', 'MATCH')),
  screened_at INTEGER NOT NULL,
  provider TEXT NOT NULL,
  reference TEXT,
  lists_version TEXT,
  reason_codes TEXT NOT NULL DEFAULT '[]'
) WITHOUT ROWID;
CREATE TABLE compliance_cases (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('SANCTIONS_REVIEW', 'MONITORING_ALERT', 'MANUAL_REVIEW')),
  status TEXT NOT NULL CHECK (status IN ('OPEN', 'CLEARED', 'CONFIRMED')),
  reason_codes TEXT NOT NULL DEFAULT '[]',
  opened_at INTEGER NOT NULL,
  opened_by TEXT NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  decision_reason_code TEXT
);
CREATE INDEX compliance_cases_queue ON compliance_cases(status, seq);
CREATE INDEX compliance_cases_user ON compliance_cases(user_id, status);
CREATE UNIQUE INDEX compliance_cases_one_open ON compliance_cases(user_id, kind) WHERE status = 'OPEN';
-- Append-only log of every compliance decision (the audit trail is purged sooner).
CREATE TABLE compliance_decisions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  outcome TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason_codes TEXT NOT NULL DEFAULT '[]',
  ref TEXT
);
CREATE INDEX compliance_decisions_user ON compliance_decisions(user_id, seq);
CREATE TABLE compliance_consents (
  user_id TEXT NOT NULL,
  doc_key TEXT NOT NULL CHECK (doc_key IN ('terms', 'privacy', 'risk_disclosure', 'derivatives_risk')),
  version TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  -- keyed hash of the IP address (the same key as the audit trail), never the address itself
  ip_hash TEXT,
  PRIMARY KEY (user_id, doc_key, version)
) WITHOUT ROWID;
-- Replay guard of the signed identity webhook: an event id is accepted once.
CREATE TABLE compliance_webhook_events (
  provider TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (provider, event_id)
) WITHOUT ROWID;
CREATE TABLE compliance_monitor_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  notional TEXT NOT NULL
);
CREATE INDEX compliance_monitor_user ON compliance_monitor_events(user_id, at);
CREATE TABLE compliance_profiles (
  user_id TEXT PRIMARY KEY,
  restricted_at INTEGER,
  restricted_reason TEXT,
  erasure_requested_at INTEGER,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;
`,
  },
  {
    // LIVE conditional orders. 28 follows 27; the LIVE tables were created by 26.
    version: 28,
    name: 'LIVE conditional orders: state UNTRIGGERED and the order conditions (trigger, TP/SL) on live_orders',
    sql: `
-- SQLite can not change a CHECK constraint in place: the table is rebuilt with the same rows.
CREATE TABLE live_orders_v28 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_link_id TEXT NOT NULL UNIQUE,
  venue_order_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('spot', 'linear')),
  symbol TEXT NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
  order_type TEXT NOT NULL CHECK (order_type IN ('MARKET', 'LIMIT')),
  qty TEXT NOT NULL,
  price TEXT,
  time_in_force TEXT NOT NULL,
  notional_estimate TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('CREATED', 'SENT', 'ACKED', 'UNTRIGGERED', 'REJECTED', 'UNKNOWN', 'PARTIALLY_FILLED', 'FILLED', 'CANCELLED')),
  venue_status TEXT,
  cum_exec_qty TEXT NOT NULL DEFAULT '0',
  cum_exec_value TEXT NOT NULL DEFAULT '0',
  avg_price TEXT,
  reject_code TEXT,
  reject_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER,
  venue_updated_at INTEGER,
  -- JSON: { trigger?: { kind, price, direction }, takeProfit?: { price, limitPrice }, stopLoss?: { … } }
  conditions TEXT NOT NULL DEFAULT '{}',
  trigger_price TEXT,
  UNIQUE (user_id, idempotency_key)
);
INSERT INTO live_orders_v28 (id, user_id, link_id, idempotency_key, request_hash, order_link_id, venue_order_id, category, symbol, side, order_type, qty, price, time_in_force, notional_estimate, state, venue_status, cum_exec_qty, cum_exec_value, avg_price, reject_code, reject_reason, created_at, updated_at, sent_at, venue_updated_at)
  SELECT id, user_id, link_id, idempotency_key, request_hash, order_link_id, venue_order_id, category, symbol, side, order_type, qty, price, time_in_force, notional_estimate, state, venue_status, cum_exec_qty, cum_exec_value, avg_price, reject_code, reject_reason, created_at, updated_at, sent_at, venue_updated_at FROM live_orders;
DROP TABLE live_orders;
ALTER TABLE live_orders_v28 RENAME TO live_orders;
CREATE INDEX live_orders_user ON live_orders(user_id, created_at);
CREATE INDEX live_orders_pending ON live_orders(state) WHERE state IN ('CREATED', 'SENT', 'UNKNOWN', 'ACKED', 'UNTRIGGERED', 'PARTIALLY_FILLED');
CREATE INDEX live_orders_link_state ON live_orders(link_id, state);
`,
  },
  {
    version: 29,
    name: 'in-app support replies',
    sql: `
ALTER TABLE support_tickets ADD COLUMN staff_reply TEXT;
`,
  },
  {
    version: 30,
    name: 'independent spot command queue and outbox',
    sql: `
CREATE TABLE exchange_spot_commands (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  result TEXT CHECK(result IS NULL OR json_valid(result)),
  UNIQUE(account_id, idempotency_key)
) STRICT;

CREATE INDEX exchange_spot_commands_pending
  ON exchange_spot_commands(symbol, seq) WHERE result IS NULL;

CREATE TABLE exchange_spot_outbox (
  symbol TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq > 0),
  command_seq INTEGER NOT NULL REFERENCES exchange_spot_commands(seq),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  PRIMARY KEY(symbol, seq)
) STRICT;
`,
  },
  {
    version: 31,
    name: 'independent sandbox spot journal and balances',
    sql: `
CREATE TABLE exchange_spot_balances (
  account_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK(bucket IN ('AVAILABLE', 'LOCKED', 'ISSUANCE')),
  amount TEXT NOT NULL,
  CHECK((account_id = '@sandbox') = (bucket = 'ISSUANCE')),
  PRIMARY KEY(account_id, asset, bucket)
) STRICT;

CREATE TABLE exchange_spot_journal (
  reference TEXT NOT NULL,
  line INTEGER NOT NULL CHECK(line >= 0),
  asset TEXT NOT NULL,
  from_account TEXT NOT NULL,
  from_bucket TEXT NOT NULL CHECK(from_bucket IN ('AVAILABLE', 'LOCKED', 'ISSUANCE')),
  to_account TEXT NOT NULL CHECK(to_account <> '@sandbox'),
  to_bucket TEXT NOT NULL CHECK(to_bucket IN ('AVAILABLE', 'LOCKED')),
  amount TEXT NOT NULL,
  CHECK((from_account = '@sandbox') = (from_bucket = 'ISSUANCE')),
  CHECK(from_account <> to_account OR from_bucket <> to_bucket),
  PRIMARY KEY(reference, line)
) STRICT;

CREATE TRIGGER exchange_spot_journal_no_replacements BEFORE INSERT ON exchange_spot_journal
WHEN EXISTS (SELECT 1 FROM exchange_spot_journal WHERE reference = NEW.reference AND line = NEW.line)
BEGIN SELECT RAISE(ABORT, 'Spot journal is append-only'); END;
CREATE TRIGGER exchange_spot_journal_no_updates BEFORE UPDATE ON exchange_spot_journal
BEGIN SELECT RAISE(ABORT, 'Spot journal is append-only'); END;
CREATE TRIGGER exchange_spot_journal_no_deletions BEFORE DELETE ON exchange_spot_journal
BEGIN SELECT RAISE(ABORT, 'Spot journal is append-only'); END;
`,
  },
  {
    version: 32,
    name: 'independent sandbox spot instruments and orders',
    sql: `
CREATE TABLE exchange_spot_instruments (
  symbol TEXT PRIMARY KEY,
  rules TEXT NOT NULL CHECK(json_valid(rules))
) STRICT;
CREATE TABLE exchange_spot_orders (
  seq INTEGER PRIMARY KEY REFERENCES exchange_spot_commands(seq),
  symbol TEXT NOT NULL REFERENCES exchange_spot_instruments(symbol),
  account_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('BUY', 'SELL')),
  price TEXT NOT NULL,
  quantity TEXT NOT NULL,
  filled TEXT NOT NULL,
  resting TEXT NOT NULL,
  cancelled TEXT NOT NULL,
  CHECK(resting <> '0' OR filled <> '0' OR cancelled <> '0')
) STRICT;
CREATE INDEX exchange_spot_orders_open ON exchange_spot_orders(symbol, seq) WHERE resting <> '0';
CREATE TABLE exchange_spot_trades (
  id INTEGER PRIMARY KEY,
  symbol TEXT NOT NULL REFERENCES exchange_spot_instruments(symbol),
  maker_seq INTEGER NOT NULL REFERENCES exchange_spot_orders(seq),
  taker_seq INTEGER NOT NULL REFERENCES exchange_spot_orders(seq),
  price TEXT NOT NULL,
  quantity TEXT NOT NULL,
  executed_at INTEGER NOT NULL CHECK(executed_at >= 0),
  UNIQUE(maker_seq, taker_seq),
  CHECK(maker_seq < taker_seq)
) STRICT;
CREATE INDEX exchange_spot_trades_market ON exchange_spot_trades(symbol, id);
`,
  },
  {
    version: 33,
    name: 'independent sandbox spot market history indexes',
    sql: `
CREATE INDEX exchange_spot_outbox_trades ON exchange_spot_outbox(symbol, seq) WHERE payload ->> '$.kind' = 'trade';
CREATE INDEX exchange_spot_trades_by_time ON exchange_spot_trades(symbol, executed_at, id);
CREATE VIEW exchange_spot_market_events AS
SELECT symbol, seq,
  payload ->> '$.kind' AS kind,
  payload ->> '$.id' AS id,
  payload ->> '$.price' AS price,
  payload ->> '$.quantity' AS quantity,
  payload ->> '$.takerSide' AS takerSide,
  payload ->> '$.executedAt' AS executedAt
FROM exchange_spot_outbox;
`,
  },
  {
    version: 34,
    name: 'independent sandbox spot trade fees',
    sql: `
ALTER TABLE exchange_spot_trades ADD COLUMN maker_fee TEXT NOT NULL DEFAULT '0';
ALTER TABLE exchange_spot_trades ADD COLUMN taker_fee TEXT NOT NULL DEFAULT '0';
CREATE INDEX exchange_spot_orders_account ON exchange_spot_orders(account_id, seq);
CREATE INDEX exchange_spot_trades_taker ON exchange_spot_trades(taker_seq, id);
`,
  },
  {
    version: 35,
    name: 'independent sandbox spot order history timestamps',
    sql: `
ALTER TABLE exchange_spot_orders ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0 CHECK(created_at >= 0);
ALTER TABLE exchange_spot_orders ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0 CHECK(updated_at >= created_at);
`,
  },
  {
    version: 36,
    name: 'optional independent spot command enqueue time',
    sql: `
ALTER TABLE exchange_spot_commands ADD COLUMN enqueued_at INTEGER
  CHECK(enqueued_at BETWEEN 0 AND 9007199254740991);
`,
  },
  {
    version: 37,
    name: 'offline synthetic spot deposits',
    sql: `
CREATE TABLE exchange_spot_deposit_addresses (
  address TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL,
  asset TEXT NOT NULL,
  minimum TEXT NOT NULL
) STRICT;
CREATE TABLE exchange_spot_deposits (
  tx_id TEXT PRIMARY KEY NOT NULL,
  address TEXT NOT NULL REFERENCES exchange_spot_deposit_addresses(address),
  amount TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('DETECTED', 'CONFIRMING', 'CREDITED', 'DROPPED', 'REVIEW')),
  confirmations INTEGER NOT NULL CHECK(confirmations BETWEEN 0 AND 9007199254740991),
  credited INTEGER NOT NULL CHECK(credited IN (0, 1)),
  CHECK(status = 'REVIEW' OR credited = (status = 'CREDITED'))
) STRICT;
`,
  },
  {
    version: 38,
    name: 'independent sandbox spot open orders per account index',
    sql: `
CREATE INDEX exchange_spot_orders_open_account ON exchange_spot_orders(account_id) WHERE resting <> '0';
`,
  },
  {
    version: 39,
    name: 'bind sanctions screening to KYC session',
    sql: `
ALTER TABLE compliance_screening ADD COLUMN kyc_provider_ref TEXT;
`,
  },
  {
    version: 40,
    name: 'private sandbox spot daily portfolio snapshots',
    sql: `
CREATE TABLE exchange_spot_portfolio_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day INTEGER NOT NULL CHECK(day BETWEEN 0 AND 100000000),
  captured_at INTEGER NOT NULL CHECK(captured_at BETWEEN 0 AND 8640000000000000),
  quote_asset TEXT NOT NULL,
  market_scope TEXT NOT NULL,
  subtotal TEXT NOT NULL,
  unpriced INTEGER NOT NULL CHECK(unpriced BETWEEN 0 AND 8),
  CHECK(day = captured_at / 86400000),
  PRIMARY KEY(user_id, day)
) STRICT;
`,
  },
  {
    version: 41,
    name: 'opt-in sandbox spot daily portfolio auto capture',
    sql: `
CREATE TABLE exchange_spot_portfolio_auto (
  user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  next_due_at INTEGER NOT NULL CHECK(next_due_at BETWEEN 0 AND 8640000000000000)
) STRICT;
CREATE INDEX exchange_spot_portfolio_auto_due ON exchange_spot_portfolio_auto(next_due_at, user_id);
`,
  },
  {
    version: 42,
    name: 'caller-owned sandbox accounting journal indexes',
    sql: `
CREATE INDEX exchange_spot_journal_from_account ON exchange_spot_journal(from_account);
CREATE INDEX exchange_spot_journal_to_account ON exchange_spot_journal(to_account);
`,
  },
  {
    version: 43,
    name: 'offline synthetic spot withdrawal reserves',
    sql: `
CREATE TABLE exchange_spot_withdrawal_approvals (
  operation_id TEXT PRIMARY KEY NOT NULL,
  wallet TEXT NOT NULL,
  asset TEXT NOT NULL,
  address TEXT NOT NULL,
  gross TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('ALLOW', 'DENY')),
  expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TRIGGER exchange_spot_withdrawal_approvals_no_replacements BEFORE INSERT ON exchange_spot_withdrawal_approvals
WHEN EXISTS (SELECT 1 FROM exchange_spot_withdrawal_approvals WHERE operation_id = NEW.operation_id)
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal approval is immutable'); END;
CREATE TRIGGER exchange_spot_withdrawal_approvals_no_updates BEFORE UPDATE ON exchange_spot_withdrawal_approvals
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal approval is immutable'); END;
CREATE INDEX exchange_spot_withdrawal_approvals_wallet_asset ON exchange_spot_withdrawal_approvals(wallet, asset);
CREATE TABLE exchange_spot_withdrawals (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES exchange_spot_withdrawal_approvals(operation_id) ON DELETE RESTRICT,
  admitted_at INTEGER NOT NULL CHECK(admitted_at BETWEEN 0 AND 9007199254740991),
  fee TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 44,
    name: 'offline synthetic futures settlement',
    sql: `
CREATE TABLE exchange_futures_rules (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  rules TEXT NOT NULL CHECK(json_valid(rules))
) STRICT;
CREATE TABLE exchange_futures_commands (
  seq INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  result TEXT CHECK(json_valid(result)),
  UNIQUE(account_id, request_id)
) STRICT;
CREATE INDEX exchange_futures_pending ON exchange_futures_commands(seq) WHERE result IS NULL;
CREATE TABLE exchange_futures_orders (
  seq INTEGER PRIMARY KEY REFERENCES exchange_futures_commands(seq),
  account_id TEXT NOT NULL,
  side TEXT NOT NULL CHECK(side IN ('BUY', 'SELL')),
  price TEXT NOT NULL,
  quantity TEXT NOT NULL,
  resting TEXT NOT NULL,
  cancelled TEXT NOT NULL
) STRICT;
CREATE TABLE exchange_futures_fills (
  id INTEGER PRIMARY KEY,
  maker_seq INTEGER NOT NULL REFERENCES exchange_futures_orders(seq),
  taker_seq INTEGER NOT NULL REFERENCES exchange_futures_orders(seq),
  buyer TEXT NOT NULL,
  seller TEXT NOT NULL,
  quantity TEXT NOT NULL,
  price TEXT NOT NULL,
  margin_per_side TEXT NOT NULL,
  fee_per_side TEXT NOT NULL,
  UNIQUE(maker_seq, taker_seq),
  CHECK(maker_seq < taker_seq AND buyer <> seller)
) STRICT;
CREATE TABLE exchange_futures_balances (
  account_id TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK(bucket IN ('AVAILABLE', 'ORDER_LOCK', 'POSITION_LOCK', 'FEES', 'ISSUANCE')),
  amount TEXT NOT NULL,
  PRIMARY KEY(account_id, bucket),
  CHECK((account_id = '@sandbox') = (bucket = 'ISSUANCE')),
  CHECK((account_id = '@fees') = (bucket = 'FEES'))
) STRICT;
CREATE TABLE exchange_futures_journal (
  reference TEXT NOT NULL,
  line INTEGER NOT NULL CHECK(line >= 0),
  from_account TEXT NOT NULL,
  from_bucket TEXT NOT NULL,
  to_account TEXT NOT NULL,
  to_bucket TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY(reference, line),
  FOREIGN KEY(from_account, from_bucket) REFERENCES exchange_futures_balances(account_id, bucket),
  FOREIGN KEY(to_account, to_bucket) REFERENCES exchange_futures_balances(account_id, bucket)
) STRICT;
`,
  },
  {
    version: 45,
    name: 'offline synthetic spot withdrawal dispatch',
    sql: `
CREATE TABLE exchange_spot_withdrawal_lab (
  slot INTEGER PRIMARY KEY CHECK(slot = 1),
  simulator_id TEXT NOT NULL UNIQUE,
  finality INTEGER NOT NULL CHECK(finality BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TABLE exchange_spot_withdrawal_dispatch (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES exchange_spot_withdrawals(operation_id) ON DELETE RESTRICT,
  simulator_id TEXT NOT NULL REFERENCES exchange_spot_withdrawal_lab(simulator_id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('BROADCAST_UNKNOWN', 'BROADCAST', 'COMPLETED')),
  tx_id TEXT UNIQUE,
  CHECK((status = 'BROADCAST_UNKNOWN' AND tx_id IS NULL) OR
        (status IN ('BROADCAST', 'COMPLETED') AND tx_id IS NOT NULL AND length(tx_id) > 0))
) STRICT;
`,
  },
  {
    version: 46,
    name: 'offline synthetic spot withdrawal destination policy',
    sql: `
CREATE TABLE exchange_spot_withdrawal_destinations (
  wallet TEXT NOT NULL,
  asset TEXT NOT NULL,
  address TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
  decision TEXT NOT NULL CHECK(decision IN ('ALLOW', 'DENY')),
  starts_at INTEGER NOT NULL CHECK(starts_at BETWEEN 0 AND 9007199254740991),
  expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY(wallet, asset, address, sequence),
  CHECK(expires_at > starts_at)
) STRICT;
CREATE TRIGGER exchange_spot_withdrawal_destinations_monotonic BEFORE INSERT ON exchange_spot_withdrawal_destinations
WHEN EXISTS (
  SELECT 1 FROM exchange_spot_withdrawal_destinations
  WHERE wallet = NEW.wallet AND asset = NEW.asset AND address = NEW.address AND sequence >= NEW.sequence
)
BEGIN SELECT RAISE(ABORT, 'Spot destination sequence must increase'); END;
CREATE TRIGGER exchange_spot_withdrawal_destinations_no_updates BEFORE UPDATE ON exchange_spot_withdrawal_destinations
BEGIN SELECT RAISE(ABORT, 'Spot destination decisions are immutable'); END;
CREATE TRIGGER exchange_spot_withdrawal_destinations_no_deletes BEFORE DELETE ON exchange_spot_withdrawal_destinations
BEGIN SELECT RAISE(ABORT, 'Spot destination decisions are immutable'); END;
`,
  },
  {
    version: 47,
    name: 'two-person offline spot withdrawal approval',
    sql: `
ALTER TABLE exchange_spot_withdrawal_approvals ADD COLUMN approved_by TEXT CHECK(
  approved_by IS NULL OR (length(approved_by) BETWEEN 3 AND 64 AND approved_by GLOB '[a-z0-9]*' AND approved_by NOT GLOB '*[^a-z0-9_-]*')
);
CREATE TABLE exchange_spot_withdrawal_reviews (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES exchange_spot_withdrawal_approvals(operation_id) ON DELETE RESTRICT,
  reviewer TEXT NOT NULL CHECK(
    length(reviewer) BETWEEN 3 AND 64 AND reviewer GLOB '[a-z0-9]*' AND reviewer NOT GLOB '*[^a-z0-9_-]*'
  ),
  decision TEXT NOT NULL CHECK(decision IN ('ALLOW', 'DENY')),
  expires_at INTEGER NOT NULL CHECK(expires_at BETWEEN 1 AND 9007199254740991)
) STRICT;
CREATE TRIGGER exchange_spot_withdrawal_reviews_independent BEFORE INSERT ON exchange_spot_withdrawal_reviews
WHEN NOT EXISTS (
  SELECT 1 FROM exchange_spot_withdrawal_approvals
  WHERE operation_id = NEW.operation_id AND approved_by IS NOT NULL AND approved_by <> NEW.reviewer
) OR EXISTS (
  SELECT 1 FROM exchange_spot_withdrawal_reviews WHERE operation_id = NEW.operation_id
)
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal review requires a distinct operator and is immutable'); END;
CREATE TRIGGER exchange_spot_withdrawal_reviews_no_updates BEFORE UPDATE ON exchange_spot_withdrawal_reviews
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal review is immutable'); END;
CREATE TRIGGER exchange_spot_withdrawal_reviews_no_deletes BEFORE DELETE ON exchange_spot_withdrawal_reviews
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal review is immutable'); END;
CREATE TRIGGER exchange_spot_withdrawals_review_required BEFORE INSERT ON exchange_spot_withdrawals
WHEN NOT EXISTS (
  SELECT 1 FROM exchange_spot_withdrawal_approvals a JOIN exchange_spot_withdrawal_reviews r USING (operation_id)
  WHERE a.operation_id = NEW.operation_id AND a.approved_by <> r.reviewer
    AND a.decision = 'ALLOW' AND r.decision = 'ALLOW'
    AND a.expires_at > NEW.admitted_at AND r.expires_at > NEW.admitted_at
)
BEGIN SELECT RAISE(ABORT, 'Spot withdrawal needs two current approvals'); END;
`,
  },
  {
    version: 48,
    name: 'monotonic live release policy decisions',
    sql: `
CREATE TABLE live_release_sequences (
  venue_env TEXT PRIMARY KEY NOT NULL CHECK(venue_env IN ('testnet', 'mainnet')),
  sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),
  digest TEXT NOT NULL CHECK(length(digest) = 64 AND digest NOT GLOB '*[^a-f0-9]*')
) STRICT;
`,
  },
  {
    version: 49,
    name: 'offline synthetic futures matched position reductions',
    sql: `
CREATE TABLE exchange_futures_reduction_offers (
  operation_id TEXT PRIMARY KEY NOT NULL,
  fill_id INTEGER NOT NULL REFERENCES exchange_futures_fills(id),
  offered_by TEXT NOT NULL,
  quantity TEXT NOT NULL,
  close_price TEXT NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0, 1))
) STRICT;
CREATE TABLE exchange_futures_reductions (
  id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE REFERENCES exchange_futures_reduction_offers(operation_id),
  fill_id INTEGER NOT NULL REFERENCES exchange_futures_fills(id),
  after_fill_id INTEGER NOT NULL REFERENCES exchange_futures_fills(id),
  released_margin TEXT NOT NULL,
  long_pnl TEXT NOT NULL,
  remaining_quantity TEXT NOT NULL,
  remaining_margin TEXT NOT NULL,
  CHECK(after_fill_id >= fill_id)
) STRICT;
CREATE INDEX exchange_futures_reductions_lot ON exchange_futures_reductions(fill_id, id);
`,
  },
  {
    version: 50,
    name: 'offline synthetic futures funding epochs',
    sql: `
CREATE TABLE exchange_futures_funding_epochs (
  epoch_id TEXT PRIMARY KEY NOT NULL,
  rate_percent TEXT NOT NULL,
  reference_fill_id INTEGER NOT NULL REFERENCES exchange_futures_fills(id),
  reference_price TEXT NOT NULL,
  net_payments TEXT NOT NULL CHECK(json_valid(net_payments) AND json_type(net_payments) = 'array')
) STRICT;
`,
  },
  {
    version: 52,
    name: 'offline futures active orders and wallet fill indexes',
    sql: `
CREATE INDEX exchange_futures_open_orders ON exchange_futures_orders(seq, account_id, side, price, resting)
WHERE resting <> '0';
CREATE INDEX exchange_futures_buyer_fills ON exchange_futures_fills(buyer, id);
CREATE INDEX exchange_futures_seller_fills ON exchange_futures_fills(seller, id);
`,
  },
  {
    version: 53,
    name: 'offline synthetic futures protection and risk exit evidence',
    sql: `
CREATE TABLE exchange_futures_protection (
  id TEXT PRIMARY KEY NOT NULL,
  fill_id INTEGER NOT NULL REFERENCES exchange_futures_fills(id),
  offered_by TEXT NOT NULL,
  stop_loss TEXT,
  take_profit TEXT,
  accepted_by TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0, 1)),
  CHECK(stop_loss IS NOT NULL OR take_profit IS NOT NULL),
  CHECK(accepted_by IS NULL OR accepted_by <> offered_by)
) STRICT;
CREATE TABLE exchange_futures_risk_exits (
  operation_id TEXT PRIMARY KEY NOT NULL REFERENCES exchange_futures_reductions(operation_id),
  protection_id TEXT REFERENCES exchange_futures_protection(id),
  trigger TEXT NOT NULL CHECK(trigger IN ('LIQUIDATION', 'STOP_LOSS', 'TAKE_PROFIT')),
  observed_at INTEGER NOT NULL CHECK(observed_at >= 0),
  trade_sequences TEXT NOT NULL CHECK(json_valid(trade_sequences) AND json_type(trade_sequences) = 'array'),
  CHECK((trigger = 'LIQUIDATION') = (protection_id IS NULL))
) STRICT;
`,
  },
  {
    version: 54,
    name: 'offline synthetic futures schedule and insured exits',
    sql: `
CREATE TABLE exchange_futures_schedule (
  slot INTEGER PRIMARY KEY CHECK(slot = 1),
  funding_interval_ms INTEGER NOT NULL CHECK(funding_interval_ms BETWEEN 1000 AND 86400000),
  funding_rate TEXT NOT NULL,
  insurance_limit TEXT NOT NULL,
  observed_at INTEGER CHECK(observed_at BETWEEN 0 AND 9007199254740991),
  last_funded_slot INTEGER CHECK(last_funded_slot IS NULL OR (observed_at IS NOT NULL AND last_funded_slot BETWEEN 0 AND observed_at)),
  fill_cursor INTEGER NOT NULL DEFAULT 0,
  fill_ceiling INTEGER NOT NULL DEFAULT 0,
  protection_cursor INTEGER NOT NULL DEFAULT 0,
  protection_ceiling INTEGER NOT NULL DEFAULT 0,
  CHECK(fill_cursor BETWEEN 0 AND fill_ceiling),
  CHECK(protection_cursor BETWEEN 0 AND protection_ceiling)
) STRICT;
CREATE TRIGGER exchange_futures_schedule_fixed_plan
BEFORE UPDATE OF funding_interval_ms, funding_rate, insurance_limit ON exchange_futures_schedule
BEGIN SELECT RAISE(ABORT, 'Synthetic futures plan is fixed'); END;
ALTER TABLE exchange_futures_risk_exits ADD COLUMN insurance_paid TEXT NOT NULL DEFAULT '0';
ALTER TABLE exchange_futures_funding_epochs ADD COLUMN scheduled_observed_at INTEGER CHECK(scheduled_observed_at >= 0);
ALTER TABLE exchange_futures_funding_epochs ADD COLUMN scheduled_trade_sequences TEXT
  CHECK(scheduled_trade_sequences IS NULL OR (json_valid(scheduled_trade_sequences) AND json_type(scheduled_trade_sequences) = 'array'));
`,
  },
  {
    version: 55,
    name: 'Offline Spot internal transfer approvals',
    sql: `
CREATE TABLE exchange_spot_transfers (
  reference TEXT PRIMARY KEY,
  line INTEGER NOT NULL DEFAULT 0 CHECK(line = 0),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  owner_signature TEXT NOT NULL,
  reviewer_signature TEXT NOT NULL,
  committed_at INTEGER NOT NULL CHECK(committed_at >= 0),
  FOREIGN KEY(reference, line) REFERENCES exchange_spot_journal(reference, line) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE TRIGGER exchange_spot_transfer_no_update BEFORE UPDATE ON exchange_spot_transfers
BEGIN SELECT RAISE(ABORT, 'Immutable transfer'); END;
CREATE TRIGGER exchange_spot_transfer_no_delete BEFORE DELETE ON exchange_spot_transfers
BEGIN SELECT RAISE(ABORT, 'Immutable transfer'); END;
CREATE TRIGGER exchange_spot_transfer_no_replace BEFORE INSERT ON exchange_spot_transfers
WHEN EXISTS (SELECT 1 FROM exchange_spot_transfers WHERE reference = NEW.reference)
BEGIN SELECT RAISE(ABORT, 'Duplicate transfer'); END;
CREATE TRIGGER exchange_spot_transfer_require_approval BEFORE INSERT ON exchange_spot_journal
WHEN NEW.reference GLOB 'sandbox-transfer:*' AND NOT EXISTS (
  SELECT 1 FROM exchange_spot_transfers WHERE reference = NEW.reference AND NEW.line = 0
    AND NEW.from_bucket = 'AVAILABLE' AND NEW.to_bucket = 'AVAILABLE'
    AND NEW.from_account = json_extract(payload, '$.sender')
    AND NEW.to_account = json_extract(payload, '$.recipient')
    AND NEW.asset = json_extract(payload, '$.asset') AND NEW.amount = json_extract(payload, '$.amount')
)
BEGIN SELECT RAISE(ABORT, 'Missing transfer approval'); END;
`,
  },
  {
    version: 56,
    name: 'Group active spot makers by exact order terms',
    sql: `
CREATE INDEX exchange_spot_orders_open_terms
  ON exchange_spot_orders(symbol, side, price, resting, account_id, filled)
  WHERE resting <> '0';
`,
  },
];
