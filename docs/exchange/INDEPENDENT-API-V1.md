# Independent VeltriX exchange API — proposed v1

Status: design for coordination with DEV #2 (#13, #18). The public availability route is mounted; the remaining exchange routes below are proposals. No real trading, custody, liquidity, deposit addresses or user balances are available. Existing DEMO and Bybit LIVE endpoints are unchanged.

## Namespace and availability

Proposed /v1/exchange/* is exclusively VeltriX-owned execution. Never fall back to /v1/demo/* or /v1/live/* for an own-exchange request. External reference prices must be labelled separately and cannot be reported as own-market bids, asks or executions.

- GET /v1/exchange/availability: public, version 1, per-capability state CLOSED or AVAILABLE and machine-readable reason. Initial spot, futures, funding, deposits, withdrawals and transfers all CLOSED. Unknown/missing capability is CLOSED on the client. No personal information.
- GET /v1/exchange/markets: enabled own-market instruments only; empty list if none. Each includes symbol, base, quote, tickSize, qtyStep, minQty, minNotional, state. Prices and quantities are plain decimal strings.
- GET /v1/exchange/markets/{symbol}/book: own-market snapshot with sequence (decimal integer string), bids, asks, serverTime; an empty healthy book is distinct from a CLOSED/unavailable market. No externally synthesized depth.
- GET /v1/exchange/markets/{symbol}/trades and /candles: derived from committed executions only. Empty market must not invent trades or candles.
- Own WebSocket stream: snapshot then strictly increasing committed per-market sequence; event includes previous sequence. On gap, duplicate ambiguity or reconnect discard local depth and fetch fresh snapshot. Public trade events must omit private account/order identifiers.
- GET /v1/exchange/accounts: authenticated; actual available and reserved amounts by asset and account type (funding, spot, futures). No synthetic zeros when ledger unavailable.
- POST /v1/exchange/spot/orders: authenticated, client idempotency key, symbol, side, limitPrice, quantity, timeInForce (GTC/IOC/FOK/POST_ONLY). Initial implementation will be limit only; market orders need explicit slippage caps and separate specification. Same key and payload replays result; changed payload conflicts. Never blindly retry uncertain execution.
- GET /v1/exchange/spot/orders and /{id}; POST /v1/exchange/spot/orders/{id}/cancel: owner-only, idempotent cancellation, quantity breakdown and monotonic status. Existing orders must remain cancellable through an approved risk-reducing path during normal trading halt.
- GET /v1/exchange/spot/executions: authenticated, owner-only, stable cursor, execution ID, side, maker/taker, price, quantity, fee and feeAsset from ledger.
- Funding, withdrawals, transfers and derivatives: reserved for later reviewed contracts; no write routes until custody, compliance and risk approvals.

Use existing success/error envelope. Availability and method-specific codes must be explicitly agreed before routing. Closed capability must fail server-side (not just hide buttons). Do not include placeholder private data in error details.

## Matching and settlement

The isolated planSpotMatch primitive uses exact Decimal arithmetic, best price then persisted FIFO sequence, maker price, limit crossing, partial fills, IOC/FOK/post-only and cancel-taker self-trade prevention. It receives a consistent single-market resting book. Its output is a plan, not a committed trade. This implementation scans and sorts the input; no throughput claim is made.

Next implementation: persistent per-market sequencer and order state, transactionally reserve funds, apply maker/taker changes and balanced ledger postings (fees included), persist unique execution IDs and an outbox, then publish committed market updates. Failed transaction publishes nothing. Restart rebuilds state from durable data. Idempotency must survive process restart. Validate instrument tick/lot/minimum and fees before settlement. No exposed route may directly call the primitive without those controls.

Required before activation: deterministic replay, conservation and concurrent idempotency tests, recovery after interrupted settlement, self-trade/risk limits, market data gap recovery, performance at measured depth, independent security review, actual liquidity plan, custody and jurisdiction/compliance approvals. Production remains CLOSED until independently verified and authorized.


## Client wire contract and persistence

[JSON Schema 2020-12](independent-v1.schemas.json) defines envelope and response payloads for `Availability`, `OrderBook`, `Balances`, `Orders` and `Trades`. Only `Availability` is implemented. Its current closed reason is `ENGINE_NOT_ENABLED`. A healthy empty book is represented by empty arrays after the market opens; such a response is never synthesized from external market data. A public trade does not contain private account or order IDs.

Migration 30 creates a private SQLite command queue and a per-symbol outbox. Accepted commands replay by account and idempotency key. A changed command conflicts. A worker may commit its synchronous database writes, command result and events in a single transaction. Failed processing leaves the command pending with no committed events. Event reads are at least once and consumers deduplicate by symbol and sequence. Neither the worker nor the queue is exposed via HTTP. Ledger settlement and publishing to the WebSocket gateway remain separate integration tasks.

### Sandbox spot ledger

Migration 31 creates separate journal and balance tables. Every journal line stores a debit and a credit of the same exact amount in one asset. A batch reference is idempotent against its ordered, canonical postings. The journal and both balance legs update inside the same SQLite transaction. An insufficient balance aborts the entire batch.

Reservations move funds between AVAILABLE and LOCKED. Sandbox fixture funding posts against its own issuance account. These tables have no binding to DEMO or custody balances. The settlement worker can use the command sequence as a journal reference and post inside the command/outbox transaction. Reconciliation rebuilds all balances from the journal and reports mismatches. Orders, fee policy, reconciliation scheduling and trading activation require further wiring.

### Sandbox settlement worker

Migration 32 records instrument rules, order quantities and committed trades. The internal worker
processes one queued limit placement or cancellation per call. It validates tick, quantity step and
minimum notional, reserves the required balance, settles both assets at maker prices, and releases
the excess reservation on execution or cancellation. Order changes, trade records, ledger postings,
outbox entries and the returned command outcome share one transaction. A failed transaction leaves
the command pending. The worker can reopen the same database and read a depth snapshot with the
current outbox cursor. Trade events use a separate trade ID and exclude private order and account IDs.

The worker must be invoked explicitly. It has no HTTP writes, WebSocket subscription, fee policy,
funding integration or live liquidity. It scans the resting book for each placement. Availability
remains CLOSED.

Run the single-writer, on-disk SQLite workload with
`node --experimental-strip-types --disable-warning=ExperimentalWarning backend/scripts/bench-independent-spot.ts 1000`
from the repository root. It starts with 1,000 resting orders at one price, settles them one by
one, and checks the final depth, trade count and ledger. Timings cover enqueue plus processing.
