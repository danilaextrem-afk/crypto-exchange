# VeltriX LIVE — architecture

Status: **built and tested, OFF**. No real connection to any exchange exists, no licence or partner
approval exists, and no real order has ever been sent. What it takes to switch it on:
[RELEASE-GATES.md](RELEASE-GATES.md) and [PRODUCTION-ACTIVATION-BLOCKERS.md](PRODUCTION-ACTIVATION-BLOCKERS.md).
What the Bybit documentation confirms and what it does not: [BYBIT-INTEGRATION-REPORT.md](BYBIT-INTEGRATION-REPORT.md).

## 1. Two modes, one seam

| | SANDBOX (DEMO) | LIVE |
|---|---|---|
| Funds | virtual, held in the DEMO ledger | the user's own funds **at the venue**; VeltriX holds none |
| Execution | in-house engine (`src/demo-trading`) on the public Bybit book | the user's Bybit account through the `ExecutionVenue` port |
| Routes | `/v1/demo/*`, `/v1/futures/*` | `/v1/live/*`, `/v1/admin/live/*` |
| Tables | `demo_*`, system ledger, futures | `live_*` only (migration 26) |
| Types | `src/contracts/api-types.ts` (`mode: 'DEMO'`) | `src/live-trading/types.ts` (`mode: 'LIVE'`) |
| Default | on | **closed** |

`src/api/mode-router.ts` is the only file outside `src/live-trading` that imports it. DEMO modules
(`demo-trading`, `accounting`, `futures`, `funding`, `portfolio`, `journal`, `spread-engine`,
`order-book`) never import LIVE and LIVE imports none of them. LIVE SQL names only `live_*` tables.
`backend/tests/no-real-trading.test.ts` enforces all of this statically and at database level (a LIVE
order lifecycle leaves every non-LIVE table byte-identical; DEMO trading leaves every `live_*` table empty).

## 2. Components (`backend/src/live-trading/`)

| File | Role |
|---|---|
| `execution-venue.ts` | the port: balances, open orders, history, executions, positions, place/amend/cancel, order status, instrument rules, key info, private stream, health |
| `bybit/bybit-v5-venue.ts` | Bybit V5 adapter: HMAC signing, clock-offset correction, rate-limit tracking (`X-Bapi-Limit-*`), bounded retries for reads only, retCode → typed errors, mainnet/testnet hosts only |
| `bybit/private-stream.ts` | private WebSocket: auth, subscribe (`order`, `execution`, `wallet`, `position`), 20 s ping, heartbeat timeout, reconnect with backoff, generation counter, untrusted until resynced |
| `bybit/parse.ts` | strict validation of every answer; unknown enum values and malformed fields fail the whole answer |
| `bybit/transport.ts` | the one HTTP seam (production: `OutboundHttp` with a LIVE-only allow-list of exactly the used paths) |
| `gated-venue.ts` | wraps the venue: every call re-checks the global gates (closed → `LiveClosedError`, nothing sent); `cancelOrder`/`getOrderStatus` use the narrower cancel path (env on + valid signed gates file), so existing orders can be cancelled after the kill switch |
| `gates.ts` | activation gates (env, signed gates file, admin flag; per user: link, 2FA/passkey, compliance) |
| `compliance.ts` | adapter to the compliance layer's `ComplianceGate` (`src/compliance`, default: deny) |
| `access.ts` | `VenueAccessProvider`: user API key (validated, sealed) and Broker OAuth (documented flow; NOT_AVAILABLE without approval) |
| `orders.ts` | order pipeline, venue event application, resync, reconciliation, crash recovery |
| `store.ts` | the only reader/writer of `live_*` tables |
| `module.ts` | wiring, private streams per link, background pass |
| `live-routes.ts` | HTTP routes (documented in `backend/docs/API.md`) |

## 3. What VeltriX records vs what stays at the venue

| Data | Where it lives | VeltriX copy |
|---|---|---|
| Funds, balances | venue (Unified Trading Account) | `live_balance_snapshots`: venue-reported values + `venue_reported_at` + `fetched_at`; never computed, never edited |
| Positions (derivatives) | venue | `live_position_snapshots`, same rule |
| Orders | venue is authoritative for state and fills | `live_orders`: the request, server-generated `orderLinkId`, local state machine, venue status, cumulative fill as reported |
| State transitions | — | `live_order_events`: append-only (UPDATE/DELETE refused by triggers) |
| Fills and fees | venue | `live_executions`: one row per venue `execId` (duplicates ignored), fees as reported; append-only |
| API key + secret | user's venue account | `live_venue_links.sealed_credentials`: AES-256-GCM with a per-link purpose (`SERVER_SECRET`), wiped on unlink; key hint = last 4 chars |
| Differences | — | `live_reconciliation_issues`: flagged for a human, never auto-fixed |

There are **no deposit, withdrawal or transfer routes** and the LIVE HTTP client cannot reach any
`/v5/asset/*` path. A key that can withdraw or transfer is refused at link time.

## 4. Order pipeline

1. Gates (all, every request) → 403 `LIVE_TRADING_CLOSED` with reasons when any is closed.
2. Strict body validation; idempotency key lookup (same key + same payload → the same order, no venue call; different payload → 409).
3. Risk: allowed symbols (empty = none), spot only unless `LIVE_DERIVATIVES_ENABLED` **and** flag `live_derivatives`, venue instrument rules (step, minimum, tick, notional), per order / per user per day / global per day notional. Notional = qty × max(limit price, **fresh** reference price) for LIMIT orders of either side (a SELL far below the market still moves the market value), qty × reference × (1 + buffer) for MARKET; no reference price younger than 5 s → refused, never estimated from a cache. A rate-limit window of this account → 429, the order is neither recorded nor sent.
   - **UTC rollover is conservative:** open orders from earlier days keep counting in both daily limits; orders closed today count through the end of the UTC day (except definitive rejects with no trades). Late trades on older terminal orders also restore the reservation on the day of execution or first recording. Each order is counted once, not once per fill. Each included order reserves at least the larger of cumulative venue-reported execution value and the sum of deduplicated Trade executions, even when its original estimate was lower. An amendment also considers realized value plus the unfilled quantity at the new estimated price, and cannot reduce quantity below observed fills. This is an estimated exposure cap, not an exact daily executed-volume ledger.
4. One synchronous SQLite transaction: limits re-checked, order inserted as `CREATED` with a fresh `orderLinkId` (`vx-` + 32 hex), then `SENT` — **before** the request leaves.
5. One `POST /v5/order/create`. Ack → `ACKED`. Definitive refusal → `REJECTED` (typed reason) — only for retCodes on an explicit allow-list verified on the official error-code page (`src/live-trading/errors.ts`). Timeout, network error, 5xx, unreadable answer, duplicate `orderLinkId`, retCodes 10000 / 10016 / 170007 (server timeouts) and every code not on the list → `UNKNOWN` (the daily-limit reservation is kept), then resolved by querying `orderLinkId` (open orders, then history). **Never re-sent.** Still no venue record after `LIVE_UNKNOWN_GRACE_MS` → `REJECTED` (`VENUE_NO_RECORD`) **and** a reconciliation issue; if the order appears later, the conflict is flagged again.
6. An asynchronous venue reject after the ack moves `ACKED → REJECTED` (reservation released).
   - **No second order while one is unknown.** While an order of the same link and symbol is `UNKNOWN` (or `SENT` for more than 30 s: the process stopped mid-request), a new order with a different `idempotencyKey` is not sent: `409 ORDER_OUTCOME_PENDING`. Otherwise a retry after a lost answer could execute twice if the first order did reach the venue. A request in flight (`SENT`, younger than 30 s) does not block. The same key still replays the first result.
   - **A no-record close keeps its reservation.** An `UNKNOWN` order that the venue still does not know after the grace period is closed as `REJECTED / VENUE_NO_RECORD` and flagged; it keeps counting in the daily limits, because it may still surface. If it does, the conflict is flagged again and its fills are recorded (deduplicated by `execId`) — never dropped.
7. Amend: limit check and reservation of the LARGER notional in one transaction before sending. A definitive refusal restores the previous reservation; an unknown outcome or acknowledged amendment retains the high-water reservation. Reducing quantity or price does not restore the daily budget, even after confirmation: the previous exposure may already have traded. The order quantity and price still follow venue status independently of this conservative reservation.
8. Every venue call for an order uses the link the order was placed with. Unlinking is refused (`409 LIVE_OPEN_ORDERS`) while the link has non-terminal orders; `POST /v1/live/links/{id}/cancel-all` first.
9. Fills: private stream and REST executions, matched by (link, `orderLinkId`) — an event of another link is flagged, not applied — deduplicated by `execId`; the order's state follows the venue's order status through allowed transitions only; stale updates (older `updatedTime`) are ignored; impossible transitions are flagged, not applied.

## 5. Failure handling

New order and amendment requests re-evaluate current session assurance and category-specific compliance after asynchronous instrument validation, before persisting a reservation or sending a trade. Amendments also re-check the current allowed symbols and derivatives flag; cancellation remains exempt from these risk-increasing gates.

| Failure | Behaviour |
|---|---|
| Gates close mid-request | `gatedVenue` throws before sending; an order already `SENT` is marked `REJECTED` (`LIVE_TRADING_CLOSED`) only when nothing left the process |
| Kill switch (flag `live_trading` off) | place and amend closed at once; cancelling one's own existing orders stays possible (session + ownership + the order's link); background streams stop |
| Clock skew | offset measured from `/v5/market/time` before the first signed call, refreshed every 5 min and after retCode 10002 (reads retry once after resync; writes do not) |
| Rate limits | per (API key = UID, endpoint) as the docs define them (`X-Bapi-Limit-*`, retCode 10006): one account's limit never blocks another; an open window → "not sent, retry later" (429), never a recorded refusal; reads wait ≤ 2 s. HTTP 403 "access too frequent" (per IP) → every request waits 10 minutes |
| HTTP 403 | `VENUE_UNAVAILABLE_REGION` (or IP rate-limit variant). No proxies, no alternate or regional hosts |
| WebSocket drop | reconnect with backoff; on every (re)connect a full REST resync (open orders, pending orders by `orderLinkId`, executions since the last seen one minus 1 min overlap, balances, positions) before the stream is trusted again |
| Malformed stream event | not applied; the socket is dropped, which forces reconnect + resync |
| Crash | startup recovery: `CREATED` (never sent) → `REJECTED`; `SENT`/`UNKNOWN` → `UNKNOWN` → resolved by query. Runs on the first background pass with open gates |
| Venue down | reads return the last venue-reported copy with `stale: true`; orders are not accepted while the venue cannot be reached for instrument rules |

## 6. Reconciliation and the SQLite write path

Measured on the DEMO side (docs/final/DATABASE.md): a full ledger reconciliation at 515 000 ledger
rows holds `BEGIN IMMEDIATE` and blocks writers for about 4.4 s. LIVE reconciliation is designed not to
repeat that: it works **per link, incrementally** (venue reads happen outside any transaction; each
local change is its own short transaction; the fill-sum check reads at most 500 recently FILLED orders
of one link per pass; executions are fetched from the last seen time only). It has **not** been
measured at production volume — that is a Financial/Operations gate item ([RELEASE-GATES.md](RELEASE-GATES.md)).
The DEMO reconciliation itself is unchanged by this work.

## 7. Account linking

- **API key (implemented):** refused unless `SERVER_SECRET` is set outside the database (any environment); session authenticated with a second factor + password re-check → `GET /v5/user/query-api` → refused for
  any Wallet permission (withdraw/transfer), permission groups outside trading (unknown groups fail closed),
  no IP binding (empty or `*`), non-UTA account → sealed → never returned or logged (the logger masks the
  signature headers and every registered secret value).
- **Broker OAuth (interface + documented calls):** `NOT_AVAILABLE` until Bybit approves VeltriX and client
  credentials are configured; the key it yields passes the same validation. The permission model of that key
  is not documented (see the integration report).
- **Unlink:** second-factor session + password; refused while the link has open orders; then stops the stream and wipes the sealed secret; works even while LIVE is closed.
- **Strong authentication:** the per-user gate requires that THIS session was authenticated with TOTP or a passkey (`sessions.second_factor`, migration 26), not merely that one is enrolled.

## 8. Tests

`tests/live-bybit-contract.test.ts` (adapter + pipeline + stream against `tests/mock-bybit-v5.ts`, a mock
built from the documented shapes that verifies every signature), `tests/live-http.test.ts` (closed by
default with a transport spy, admin flag, open-gate HTTP flow, IDOR, secrets), `tests/live-access.test.ts`
(key rules, OAuth, log redaction), `tests/no-real-trading.test.ts` (guard suite). All run without network.
The Bybit testnet smoke script (`npm run smoke:live-testnet`) is opt-in and has **not been run**.
