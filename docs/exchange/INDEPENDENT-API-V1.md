# Independent VeltriX exchange API — proposed v1

Status for DEV #2 (#13, #18): the local independent sandbox exposes availability, market catalog, book, trades, candles and a WebSocket stream, along with authenticated spot balances, limit placement, cancellation, command status, order listing and lookup, and private executions.

## Namespace and availability

Proposed /v1/exchange/* is exclusively VeltriX-owned execution. Never fall back to /v1/demo/* or /v1/live/* for an own-exchange request. External reference prices must be labelled separately and cannot be reported as own-market bids, asks or executions.

- GET /v1/exchange/availability: public, version 1, per-capability state CLOSED or AVAILABLE and machine-readable reason. Only spot can be AVAILABLE, and only on the opt-in loopback sandbox outside maintenance. Unknown or missing capability is CLOSED on the client. No personal information.
- GET /v1/exchange/markets: `{ ok: true, data: { items: [...] } }` with the sandbox's configured independent instruments. Each includes symbol, base, quote, tickSize, qtyStep, minQty, minNotional, state. Prices and quantities are plain decimal strings. The current minimum quantity equals one lot step. The catalog also publishes makerFeePercent and takerFeePercent as decimal percentage strings from the settlement fee schedule; older responses omit both. The mobile order form supports all four limit execution modes and estimates fees at the submitted price and quantity (not a guaranteed charge).
- GET /v1/exchange/markets/{symbol}/book: own-market snapshot with sequence (decimal integer string), bids, asks, serverTime; an empty healthy book is distinct from a CLOSED/unavailable market. No externally synthesized depth. The app validates strictly descending bids and ascending asks and rejects duplicate or crossed price levels. It displays 5, 10, 20 or 50 visible levels per side, exact cumulative base quantities and a spread in quote units and percentage of the midpoint (only when both sides exist). Depth bars share the larger visible cumulative quantity as their scale.
- GET /v1/exchange/markets/{symbol}/trades: public committed executions, newest first. `limit` 1–200 (default 50). Pass the previous page's `data.nextCursor` as `before`; it is an exclusive outbox sequence string. Public results contain a trade ID and omit order and account identifiers. The app shows ten executions per page with full UTC timestamps and an exclusive sequence cursor; historical pages stay fixed until returning to the latest trades.
- GET /v1/exchange/markets/{symbol}/candles: public UTC OHLCV from committed executions. `interval` is one of 1m, 5m, 15m, 1h, 4h, 1d or 1w (default 1m). Weeks start Monday UTC. `limit` spans 1–200 intervals (default 120), ending at the next candle boundary or at an optional aligned `before` timestamp in milliseconds. Returns `{symbol, interval, from, until, candles}`, where the window includes `from` and excludes `until`. Use `from` as `before` for the preceding window. Volume is traded base quantity. Empty periods have no candle. The current candle can change. Ties in execution time are ordered by trade ID. The app provides all seven intervals, displays the last 24 buckets (without fabricating empty periods), and exposes exact OHLCV for a selected candle. Stream-triggered refreshes keep the selected interval. Period statistics (last trade price, high/low, base volume, and change from the first populated candle open) and volume bars use only these committed candles. SMA 7/14 and Wilder RSI 14 are aligned to the selected candle; gaps reset indicator warm-up, and missing data displays no indicator. SMA is rounded to at least eight decimal places and RSI/change to two decimals. No external indicators or trading signals are substituted.
- WebSocket `/ws`, channel `spot_market`: subscribe with the catalog symbol. A snapshot is followed by strictly increasing committed outbox events with `previousSequence`. The server also publishes the latest book when its depth changes.
- GET /v1/exchange/accounts: authenticated sandbox balances for all configured assets (shared quote balance listed once). Available and reserved amounts come from the independent sandbox ledger.
- GET /v1/exchange/spot/account-view: authenticated caller-only consistent read of `{balances, serverTime, orders: {items, nextCursor}}` in a single SQLite transaction. `limit` is 1–200 (default 5); the same independent order cursor can be used for older pages with /spot/orders. No-store; no account identifier or private information on the public market stream. The focused app refreshes on committed trade/placement/cancellation hints and every 5 seconds after the previous response, including changes on other pairs; coalesces bursts with at most one snapshot in flight and at least 1 second between requests. It cancels requests on background/blur/account switch, hides failed reads, and preserves loaded history and expanded rows while refreshing. Histories longer than 200 rows pause automatic history updates with an explicit return-to-recent control (balances still update).
- POST /v1/exchange/spot/orders: authenticated. Submit `{ clientRequestId, symbol, type: "LIMIT", side, limitPrice, quantity, timeInForce }`. The supported time-in-force values are GTC, IOC, FOK and POST_ONLY. Price and quantity are positive decimal strings. The sandbox worker permits at most 200 resting orders per account across instruments; at the limit a new GTC or POST_ONLY command is durably processed with result `{ "reason": "OPEN_ORDER_LIMIT_REACHED" }` before matching, even if it might have filled immediately. IOC/FOK and cancellation remain available. Existing over-limit accounts can cancel or let orders fill; retries with the same key return the same original outcome.
- POST /v1/exchange/spot/orders/{id}/cancel: authenticated. Submit `{ clientRequestId }`. The worker cancels only the caller's own resting order. During maintenance the server refuses new placements and accepts cancellations.
- GET /v1/exchange/spot/commands/{id}: authenticated receipt for the caller's own command. The ID is the receipt's `sequence`. A successful placement's `result.orderId` is the ID used for cancellation.
- GET /v1/exchange/spot/orders: authenticated committed orders for the caller only, newest first by order sequence. `limit` is 1–200 (default 50); use `data.nextCursor` as the exclusive `before` cursor and keep the status filter unchanged between pages. Optional `status` is `OPEN`, `PARTIALLY_FILLED` (still resting), `FILLED` or `CANCELLED` (may have executions). Rejected requests and pending placements remain visible through their command receipts only. The order model uses exact decimal strings; `createdAt` and `updatedAt` are UTC milliseconds of committed settlement changes. For orders already stored before migration 35, unknown timestamps are `0`; a later fill or cancellation records its actual update time. A page is a current view of mutable order status, not a frozen snapshot.
- GET /v1/exchange/spot/orders/{id}: authenticated read of a committed order for the caller. Returns the same order fields as a list item, directly as `data` (`OrderLookup` envelope). IDs are exact positive signed-64-bit integer strings, with no leading zeroes. A malformed, unknown, uncommitted or foreign order ID returns the same HTTP 404 `NOT_FOUND`; pending and rejected placements remain available through their command receipts. Reads stay available during sandbox maintenance.
- GET /v1/exchange/spot/executions: authenticated, caller's executions only, newest first. `limit` 1–200 (default 50). Use `data.nextCursor` as exclusive `before` on the next page. Each record includes `id`, `orderId`, `symbol`, `side`, `role` (`maker` or `taker`), gross `price` and `quantity`, recorded `fee`, `feeAsset` and `executedAt` in UTC milliseconds. IDs, prices, quantities and fees are strings. The account UI displays ten private executions per page, grouped page fees by actual currency, and exact gross execution notionals. Latest executions refresh while focused; historical pages are fetched on demand. Account changes, blur and background clear/abort private reads. Each balance shows exact available plus locked quantity and the locked share of that asset, not an invented fiat valuation.
- Funding, withdrawals, transfers and derivatives: reserved for later reviewed contracts; no write routes until custody, compliance and risk approvals.

The sandbox uses the existing success/error envelope. The authenticated exchange routes are mounted only on the opt-in loopback origin. The public market data routes return HTTP 503 when closed.

## Matching and settlement

The isolated planSpotMatch primitive uses exact Decimal arithmetic, best price then persisted FIFO sequence, maker price, limit crossing, partial fills, IOC/FOK/post-only and cancel-taker self-trade prevention. It receives a consistent single-market resting book. Its output is a plan, not a committed trade. This implementation scans and sorts the input; no throughput claim is made.

The sandbox worker consumes commands in per-market order, with round-robin scheduling and a total maximum of 16 commands per tick. Explicit local test injection supports 1–8 unique base assets sharing a quote asset; the default developer launcher remains BTCUSDT only unless explicitly started in two-market mode. New registrations receive one unit of each configured base and one grant of 10,000 shared quote units. Prior accounts are not automatically refilled. Account admission limits apply across configured markets; per-market admission limits also remain in force. Order and execution history spans configured markets, with each execution recording its own fee asset. It validates tick, lot and minimum notional, reserves funds and commits order changes, balanced ledger postings, trade IDs and outbox events atomically. Failed transactions publish nothing. Restart reloads the durable state and pending commands.

The sandbox fee schedule is 0.1% maker and 0.2% taker, rounded down to eight decimal places on each fill. The buyer pays in the base asset and the seller pays in the quote asset. The settlement splits each received amount between the account's net credit and the spot fee account. Reservations are based on the gross order amount. Cancelled or unfilled quantity incurs no fee. For example, a taker buying 0.2 BTC against a maker at 10 USDT receives 0.1996 BTC and pays 0.0004 BTC in fees. The maker receives 1.998 USDT and pays 0.002 USDT in fees. Public prices, trade sizes and candle volumes use gross executions.

Required before activation: deterministic replay, conservation and concurrent idempotency tests, recovery after interrupted settlement, self-trade/risk limits, market data gap recovery, performance at measured depth, independent security review, actual liquidity plan, custody and jurisdiction/compliance approvals. Production remains CLOSED until independently verified and authorized.


## Client wire contract and persistence

[JSON Schema 2020-12](independent-v1.schemas.json) defines envelopes and response payloads. `Availability`, `Markets`, `OrderBook`, `Trades`, `Candles`, `Balances`, `AccountView`, `SpotCommandReceipt`, `Orders`, `OrderLookup` and `Executions` are implemented. The catalog's `state: AVAILABLE` means that market data can be read. Use `availability.capabilities.spot` to decide whether order entry is available. It returns `CLOSED` with reason `ENGINE_NOT_ENABLED` outside the sandbox or `MAINTENANCE` during sandbox maintenance.

Run `INDEPENDENT_SPOT_SANDBOX=1 PORT=8787 npm run dev:fake --prefix backend` from the repository root. The sandbox origin is `http://127.0.0.1:8787`. Its database is `backend/data/veltrix-independent-sandbox.db` and persists across restarts. Each new user receives 1 test BTC and 10,000 test USDT from the sandbox issuance account in the registration transaction. To exercise the two-market mobile/web UI, also set `INDEPENDENT_SPOT_MULTI_MARKET=1`. The dev runner uses a separate `backend/data/veltrix-independent-multi-market.db` database, lists BTCUSDT and ETHUSDT, and grants 1 test BTC, 1 test ETH, and 10,000 shared test USDT at registration. The pair picker retains its selection on market refresh and clears pair-specific views when switching. Real funds remain disabled. A newly initialized empty book returns:

```json
{"ok":true,"data":{"symbol":"BTCUSDT","sequence":"0","bids":[],"asks":[],"serverTime":1795930000000}}
```

The timestamp is server time in milliseconds. An unknown sandbox symbol returns HTTP 404 with `error.code: UNKNOWN_SYMBOL`. Outside the sandbox the market-data read routes return HTTP 503 with `error.code: FEATURE_DISABLED` and `error.details.reason: ENGINE_NOT_ENABLED`. Book levels and the cursor come from one database transaction over committed sandbox orders and outbox entries.

Connect to `ws://127.0.0.1:8787/ws` and send:

```json
{"op":"subscribe","channel":"spot_market","symbol":"BTCUSDT"}
```

The server acknowledges with `subscribed` and sends `spot_market_snapshot` with the same data fields as the HTTP book, limited to the configured depth. Subsequent `spot_market_event` messages have `previousSequence` and `data` with `kind: "trade"` or `kind: "book"`. A trade carries the same fields as the HTTP trade item. A book event carries its symbol and sequence. After a batch containing a book change the server sends `spot_market_book` with the latest depth. One independent Spot subscription per connection is active at a time. Subscribing to another catalog symbol replaces it and starts with a new snapshot. An unsubscribe for a different symbol does not change the active subscription. Track the event cursor and book snapshot version independently for each symbol. On a gap or reconnect, discard the previous event cursor and subscribe again. The server drops the subscription on a detected gap and sends `MARKET_DATA_UNAVAILABLE`. Outside sandbox the subscription returns `FEATURE_DISABLED`. The mobile/web screen first reads a REST snapshot, then opens a separate public Spot stream for its selected pair. The provisional REST book is labelled as a snapshot. It validates exact 64-bit event sequences and independent nondecreasing book versions (which may be ahead during batch draining), hides depth on disconnect or invalid data, checks heartbeat replies even on an idle market, and reconnects from a new snapshot with bounded backoff. A committed trade or renewed snapshot schedules a coalesced refresh of trade and candle history. Feature-disabled/unknown-symbol errors stop the subscription until the user refreshes the market. No legacy quote or venue fallback.

Register two users on the sandbox origin with the normal auth endpoints. Use their bearer tokens or the standard Web session flow. One user can place a resting sell and another can place a crossing buy. For example, submit this sell:

```json
{"clientRequestId":"seller-order-1","symbol":"BTCUSDT","type":"LIMIT","side":"SELL","limitPrice":"10","quantity":"0.6","timeInForce":"GTC"}
```

Both POST routes respond with HTTP 202 and this receipt while the command is pending:

```json
{"ok":true,"data":{"sequence":"1","state":"PENDING","result":null,"replayed":false}}
```

Poll `GET /v1/exchange/spot/commands/1` for HTTP 200 and `state: PROCESSED`. The result includes a machine-readable reason. A placement that reaches matching has `orderId`, `filled`, `resting` and `cancelled`; a successful cancellation has `orderId` and `cancelled`. A command rejected by business validation can return only `reason`, such as `INSUFFICIENT_FUNDS`, `INVALID_ORDER` or `ORDER_NOT_OPEN`. The latter also covers a cancellation of another user's order. HTTP acceptance confirms durable queueing. It does not confirm execution.

The client supplies a unique `clientRequestId` of up to 128 characters from letters, digits, dot, underscore, colon and hyphen. The same key and normalized payload returns the same receipt, with `replayed: true`, even after restart. A changed payload or action under the same key returns HTTP 409 `IDEMPOTENCY_CONFLICT`. A timeout can be resolved by repeating the same request and key. Use separate keys for placement and cancellation.

Sandbox admission also limits pending commands per account and market: 64/1024 for new placements, with cancellation capacity reserved up to 80/1152 respectively. New commands at capacity receive HTTP 429 `RATE_LIMITED` with `retryAfterMs` and `scope` (account or market); no receipt is created. Retry with the same key after the queue drains. Already accepted command replays do not consume capacity (other HTTP rate limits still apply). This bounds pending client commands, not retained history or aggregate traffic across markets.

Migration 30 creates a private SQLite command queue and a per-symbol outbox. Accepted commands replay by account and idempotency key. A changed command conflicts. The worker commits its synchronous database writes, command result and events in a single transaction. Failed processing leaves the command pending with no committed events. Internal event reads are at least once and consumers deduplicate by symbol and sequence.

### Sandbox spot ledger

Migration 31 creates separate journal and balance tables. Every journal line stores a debit and a credit of the same exact amount in one asset. A batch reference is idempotent against its ordered, canonical postings. The journal and both balance legs update inside the same SQLite transaction. An insufficient balance aborts the entire batch.

Reservations move funds between AVAILABLE and LOCKED. Sandbox fixture funding posts against its own issuance account. The settlement worker uses the command sequence as a journal reference and posts inside the command/outbox transaction. Migration 34 adds stored maker and taker fees. Migrated fills read as zero fee because they settled before fees were collected. Existing open orders retain their gross reserves and incur fees on subsequent fills.

The existing operator integrity endpoint, startup check and six-hour housekeeping include spot reconciliation in the sandbox. The checks compare ledger projections against the journal, locked balances against open orders, and the spot fee account against fees recorded on executions. This check reports discrepancies and leaves correction to the operator.

### Sandbox settlement worker

Migration 32 records instrument rules, order quantities and committed trades. The internal worker
processes one queued limit placement or cancellation per call. It validates tick, quantity step and
minimum notional, reserves the required balance, settles both assets at maker prices, and releases
the excess reservation on execution or cancellation. Order changes, trade records, ledger postings,
outbox entries and the returned command outcome share one transaction. A failed transaction leaves
the command pending. The worker can reopen the same database and read a depth snapshot with the
current outbox cursor. Trade events use a separate trade ID and exclude private order and account IDs.

The local sandbox starts the worker with the HTTP server and drains pending commands in bounded batches. It scans the resting book for each placement. Custody remains pending.

Run the single-writer, on-disk SQLite workload with
`node --experimental-strip-types --disable-warning=ExperimentalWarning backend/scripts/bench-independent-spot.ts 1000`
from the repository root. It starts with 1,000 resting orders at one price, settles them one by
one, and checks the final depth, trade count and ledger. Timings cover enqueue plus processing.
