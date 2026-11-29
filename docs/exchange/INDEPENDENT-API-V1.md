# Independent VeltriX exchange API — proposed v1

Status: coordinated initial read-only HTTP contract with DEV #2 (#13, #18). Availability and market catalogue routes are mounted by this PR; book and financial routes are not mounted yet. No real trading, custody, liquidity, deposit addresses or user balances are available. Existing DEMO and Bybit LIVE endpoints are unchanged.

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

## Exact JSON envelopes (v1)

Available now: GET /v1/exchange/availability

```json
{"ok":true,"data":{"version":1,"capabilities":{"spot":{"state":"CLOSED","reason":"NOT_ACTIVATED"},"futures":{"state":"CLOSED","reason":"NOT_ACTIVATED"},"funding":{"state":"CLOSED","reason":"NOT_ACTIVATED"},"deposits":{"state":"CLOSED","reason":"NOT_ACTIVATED"},"withdrawals":{"state":"CLOSED","reason":"NOT_ACTIVATED"},"transfers":{"state":"CLOSED","reason":"NOT_ACTIVATED"}}}}
```

Available now: GET /v1/exchange/markets

```json
{"ok":true,"data":{"version":1,"markets":[]}}
```

Every capability is CLOSED with reason NOT_ACTIVATED in the current implementation. Future AVAILABLE state will use reason null. Client treats missing capabilities, unexpected versions, unknown states/reasons and network failures as CLOSED. Do not infer permission to place orders from public availability. The eventual authenticated permission check is separate.

Future book response for an approved, healthy, empty market (illustrative symbol, not an enabled market):

```json
{"ok":true,"data":{"version":1,"symbol":"BTCUSDT","sequence":"0","bids":[],"asks":[],"serverTime":1795953600000}}
```

Each level is an object such as {"price":"100.25","quantity":"0.5"}; aggregate by price, bids descending and asks ascending. Sequence is a canonical unsigned decimal integer string; serverTime is Unix milliseconds. Book route currently returns HTTP 404 (not mounted); the client must not display it as an empty healthy market. A future unavailable market returns a non-2xx error, not a success with synthetic liquidity. Only request books for symbols returned by the own-market catalogue.

## Matching and settlement

The isolated planSpotMatch primitive uses exact Decimal arithmetic, best price then persisted FIFO sequence, maker price, limit crossing, partial fills, IOC/FOK/post-only and cancel-taker self-trade prevention. It receives a consistent single-market resting book. Its output is a plan, not a committed trade. This implementation scans and sorts the input; no throughput claim is made.

Next implementation: persistent per-market sequencer and order state, transactionally reserve funds, apply maker/taker changes and balanced ledger postings (fees included), persist unique execution IDs and an outbox, then publish committed market updates. Failed transaction publishes nothing. Restart rebuilds state from durable data. Idempotency must survive process restart. Validate instrument tick/lot/minimum and fees before settlement. No exposed route may directly call the primitive without those controls.

Required before activation: deterministic replay, conservation and concurrent idempotency tests, recovery after interrupted settlement, self-trade/risk limits, market data gap recovery, performance at measured depth, independent security review, actual liquidity plan, custody and jurisdiction/compliance approvals. Production remains CLOSED until independently verified and authorized.
