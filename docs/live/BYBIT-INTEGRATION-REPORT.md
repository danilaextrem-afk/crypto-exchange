# Bybit V5 — integration report (LIVE infrastructure)

Date of reading: 2026-11-15. Sources: only the official documentation site `bybit-exchange.github.io/docs`
and the official Bybit help center (`www.bybit.com/en/help-center`). Pages were read through a fetch tool
that converts the page to text; a few pages were only partly rendered (noted below). Nothing in this report
was confirmed against a live Bybit server: **no request was sent to Bybit mainnet or testnet** from this
environment (no keys exist here). The opt-in smoke script `backend/scripts/live-testnet-smoke.ts` is
**NOT RUN**.

Legend: **VERIFIED (docs)** — read on the page named; **UNVERIFIED** — not found / not rendered / not
documented; the code then fails closed or keeps the feature behind an interface.

## 1. Pages read

| Topic | URL |
|---|---|
| Integration guidance (auth, hosts, envelope) | https://bybit-exchange.github.io/docs/v5/guide |
| Rate limits | https://bybit-exchange.github.io/docs/v5/rate-limit |
| WebSocket connect (auth, ping, limits) | https://bybit-exchange.github.io/docs/v5/ws/connect |
| Place order | https://bybit-exchange.github.io/docs/v5/order/create-order |
| Amend order | https://bybit-exchange.github.io/docs/v5/order/amend-order |
| Cancel order | https://bybit-exchange.github.io/docs/v5/order/cancel-order |
| Open & closed orders (realtime) | https://bybit-exchange.github.io/docs/v5/order/open-order |
| Order history | https://bybit-exchange.github.io/docs/v5/order/order-list |
| Trade history (executions) | https://bybit-exchange.github.io/docs/v5/order/execution |
| Wallet balance (UTA) | https://bybit-exchange.github.io/docs/v5/account/wallet-balance |
| Position info | https://bybit-exchange.github.io/docs/v5/position |
| Instruments info | https://bybit-exchange.github.io/docs/v5/market/instrument |
| Server time | https://bybit-exchange.github.io/docs/v5/market/time |
| API key information | https://bybit-exchange.github.io/docs/v5/user/apikey-info |
| Private WS: order / execution / position / wallet | https://bybit-exchange.github.io/docs/v5/websocket/private/order , …/execution , …/position , …/wallet |
| Enums | https://bybit-exchange.github.io/docs/v5/enum |
| Error codes | https://bybit-exchange.github.io/docs/v5/error |
| Demo trading service | https://bybit-exchange.github.io/docs/v5/demo |
| Broker OAuth integration | https://bybit-exchange.github.io/docs/v5/broker/api-broker/guidance |
| API Broker program FAQ | https://www.bybit.com/en/help-center/article/FAQ-API-Brokers-Program |

## 2. What was verified by reading

### 2.1 Authentication (REST) — VERIFIED (docs: guide)
- Headers: `X-BAPI-API-KEY`, `X-BAPI-TIMESTAMP` (UTC ms), `X-BAPI-SIGN`, `X-BAPI-RECV-WINDOW` (default 5000 ms);
  `X-Referer` or `Referer` "for broker users only".
- Signature payload: GET `timestamp + apiKey + recvWindow + queryString`; POST `timestamp + apiKey + recvWindow + jsonBodyString`.
  HMAC_SHA256, lower-case hex (RSA also exists; not used).
- Timestamp rule: `server_time - recv_window <= timestamp < server_time + 1000`. Server time: `GET /v5/market/time`
  (`result.timeSecond`, `result.timeNano`, top-level `time` in ms).
- Envelope: `retCode`, `retMsg`, `result`, `retExtInfo`, `time`.
- Hosts: mainnet `https://api.bybit.com` (also `api.bytick.com`), testnet `https://api-testnet.bybit.com`.
  The guide also lists region-specific hosts (e.g. Turkey, Japan, Hong Kong). **VeltriX uses only the main
  mainnet host and the testnet host; it never switches hosts to get around a refusal.**
- "IP addresses located in the US or Mainland China are restricted and will return a 403 Forbidden".
  → the adapter maps HTTP 403 to `VENUE_UNAVAILABLE_REGION` (or `VENUE_RATE_LIMITED` when the body says
  "access too frequent") and stops; no proxy, no alternate host.

### 2.2 Rate limits — VERIFIED (docs: rate-limit, error)
- IP: 600 requests / 5 s per IP; a 403 "access too frequent" → close sessions and wait ≥ 10 minutes.
- API (per UID, rolling 1 s, per endpoint): retCode `10006`. → the adapter keeps one bucket per (API key, endpoint);
  the IP-level 403 ban window applies to all keys. Headers `X-Bapi-Limit-Status` (remaining), `X-Bapi-Limit`
  (limit), `X-Bapi-Limit-Reset-Timestamp` (reset time after exceeding, else current time).
- Per endpoint (UTA): create / amend / cancel 10/s linear & inverse (spot "upgradable", spot default value
  not rendered — UNVERIFIED); realtime, history, execution list, wallet-balance, position list 50/s.
- HTTP 429 = "System level frequency protection. Please retry".
- WebSocket: ≤ 500 connections per 5 minutes per domain; "do not frequently connect and disconnect".

### 2.3 Orders — VERIFIED (docs: create/amend/cancel/realtime/history/enum)
- `POST /v5/order/create`: `category`, `symbol`, `side` (Buy/Sell), `orderType` (Market/Limit), `qty` (string);
  `price` (limit, tick size from instruments-info), `timeInForce` (GTC default, IOC, FOK, PostOnly, RPI),
  `orderLinkId` (≤ 36 chars, `[A-Za-z0-9_-]`, "must always be unique"), `marketUnit` (spot market),
  `isLeverage` (0 = spot). Response `orderId`, `orderLinkId`. **"This request is asynchronous"** — an ack is not
  a fill and not even proof of acceptance into the book.
- `POST /v5/order/amend`: `category`, `symbol`, one of `orderId`/`orderLinkId`, optional `qty`, `price`; only
  unfilled / partially filled orders; asynchronous ack.
- `POST /v5/order/cancel`: `category`, `symbol`, one of `orderId`/`orderLinkId`; asynchronous ack.
- `GET /v5/order/realtime`: `openOnly=0` open orders; `openOnly` is ignored when querying by `orderId` /
  `orderLinkId`; after a Bybit restart closed UTA orders must be read from history. `limit` 1–50, `cursor`.
- `GET /v5/order/history`: by `orderLinkId` supported; default window 7 days, max span 7 days; Cancelled /
  Rejected / Deactivated only for 24 h; "data returned from this endpoint may delay".
- `orderStatus`: open `New`, `PartiallyFilled`, `Untriggered`; closed `Rejected`, `PartiallyFilledCanceled`,
  `Filled`, `Cancelled`, `Triggered`, `Deactivated`.
- **Unknown-outcome codes (verified on the error page):** 10000 "Server Timeout", 10016 "Server error",
  170007 "Timeout waiting for response from backend server". These, duplicate-`orderLinkId` codes and every
  code not on the explicit definitive list in `src/live-trading/errors.ts` are treated as UNKNOWN (resolved by
  querying `orderLinkId`), never as a refusal.
- Relevant retCodes: 10001 param error, 10002 time window, 10003 invalid key, 10004 sign error, 10005
  permission denied, 10006 rate limit, 10007 auth failed, 10010 unmatched IP, 10016 server error, 10024
  compliance rules triggered, 10027 transactions banned, 33004 key expired, 110001 / 170213 order does not
  exist, 110007 / 110004 / 110012 / 170131 insufficient balance, 110008 order completed or cancelled, 110072
  / 170141 duplicate orderLinkId, 170121 invalid symbol, 170130 / 170133 / 170134 / 170136 / 170137 / 170140
  order parameter errors, 170142 already cancelled, 170193 / 170194 price limits.

### 2.4 Executions, balances, positions — VERIFIED (docs)
- `GET /v5/execution/list`: filters `orderId`, `orderLinkId`, `startTime`, `endTime` (≤ 7 days), `limit` 1–100,
  `cursor`; fields `execId`, `execPrice`, `execQty`, `execValue`, `execFee`, `feeCurrency`, `execType`,
  `execTime`, `isMaker`, `feeRate`, `seq`, `orderId`, `orderLinkId`, `side`, `symbol`.
- `GET /v5/account/wallet-balance?accountType=UNIFIED`: `list[].coin[]` with `coin`, `equity`, `walletBalance`,
  `locked`, `usdValue`, `unrealisedPnl`, `cumRealisedPnl`, …; `free` and `availableToWithdraw` are
  deprecated (not used).
- `GET /v5/position/list`: `category` linear / inverse / option (no spot); fields `symbol`, `side`, `size`,
  `avgPrice`, `positionValue`, `markPrice`, `unrealisedPnl`, `leverage`, `updatedTime`, `positionIdx`.

### 2.5 Private WebSocket — VERIFIED (docs: ws/connect, private topics)
- Mainnet `wss://stream.bybit.com/v5/private`; testnet `wss://stream-testnet.bybit.com/v5/private` (from the
  page's example, not from its host table).
- Auth: `{"op":"auth","args":[apiKey, expires, signature]}`, signature = HMAC-SHA256 hex of `"GET/realtime" + expires`.
  Success `{"success":true,"op":"auth",…}`.
- Ping `{"op":"ping"}` every 20 s; private pong `{"op":"pong",…}`. Idle connections are cut after 10 minutes;
  `max_active_time` 30 s – 600 s for private streams. "You may get disconnected at any time … reconnect".
- Topics `order`, `execution`, `position`, `wallet` (all-in-one) or categorised (`order.spot`, …); message
  `{id, topic, creationTime, data[]}`. Executions: one message may carry several; `seq` + `symbol` are unique
  together, `execId` identifies the execution. Wallet: no snapshot on subscribe.
- **There is no replay of missed messages** documented → the adapter re-reads state over REST after every
  reconnect before trusting the stream again.

### 2.6 API key information — VERIFIED (docs: user/apikey-info)
- `GET /v5/user/query-api`: `readOnly` (0/1), `permissions` object (`ContractTrade`, `Spot`, `Wallet` with
  `AccountTransfer`, `SubMemberTransfer`, `SubMemberTransferList`, `Withdraw`, `Options`, `Derivatives`,
  `Exchange`, `Earn`, `FiatP2P`, `FiatBitPay`, `FiatConvertBroker`, `BitCard`, `ByXPost`, `Compliance`, …),
  `ips` (bound IP list), `type` (1 personal, 2 third-party app), `uta`, `isMaster`, `deadlineDay`, `expiredAt`.
- **UNVERIFIED:** what `ips` contains for a key without IP binding (commonly `["*"]`, but the page does not
  say). VeltriX treats an empty list or any `*` entry as "no IP restriction" and rejects the key.

### 2.7 Demo trading / testnet — VERIFIED (docs: demo)
- Demo trading: `https://api-demo.bybit.com`, `wss://stream-demo.bybit.com` (private only), own keys, subset of
  endpoints. Testnet is a separate environment. VeltriX supports `mainnet` and `testnet` hosts only; demo
  trading is not wired (not requested).

### 2.8 API Broker program — partly VERIFIED
- Help center FAQ: broker ID is given after providing a Bybit UID; "each order request must carry the Broker
  ID"; example shows a `referer=api.Abc` request parameter. The V5 guide instead names a `X-Referer` / `Referer`
  header. **The two official sources differ.** VeltriX sends `Referer: <LIVE_BYBIT_BROKER_ID>` only when that
  variable is set (default: not sent). Which form Bybit requires for V5 is **UNVERIFIED** and must be confirmed
  with the Bybit broker team (Integration gate).
- Broker approval: application form, manager contact, test orders per product, Bybit verifies the module.
  **No approval exists for VeltriX.**

### 2.9 Broker OAuth — documented flow, access model UNVERIFIED
- Documented: application by e-mail to the broker team (UID + whitelist IP), app setup at
  `www.bybit.com/app/user/oauth-admin`, authorize URL
  `https://www.bybit.com/en/oauth?client_id=…&response_type=code&redirect_uri=…&scope=openapi&state=…`, token
  exchange `POST https://api2.bybit.com/oauth/v1/public/access_token` (form: client_id, client_secret, code),
  token lifetime 86400 s, refresh token 30 days, then `GET https://api2.bybit.com/oauth/v1/resource/restrict/openapi`
  (Bearer) returning `api_key` + `api_secret`. Not supported for Brazil and Argentina international accounts.
- **Not documented:** permissions of the returned key (incl. withdrawal), its IP binding, lifetime, rotation,
  revocation; refresh endpoint; whether a broker ID header is needed.
- Consequence in code: `BrokerOAuthAccessProvider` implements exactly the documented calls, is
  `NOT_AVAILABLE` unless client credentials are configured, and the key it obtains goes through the **same**
  key-info validation as a user-supplied key (rejected with withdrawal/transfer permission or without IP binding).
  The access model is therefore **UNCONFIRMED** until Bybit approves VeltriX and confirms the key's permissions.

## 3. Could NOT be verified

| Item | Status | What the code does |
|---|---|---|
| Spot instruments-info field names (`basePrecision`, `minOrderQty`, `minOrderAmt`, `maxOrderQty`, `tickSize`) | Spot tab not rendered by the fetch tool | Uses the names already parsed by the existing public client (`market-data/instruments.ts`); unknown/missing fields → instrument refused |
| Spot per-endpoint order limits | value not rendered | Relies on `X-Bapi-Limit-*` headers and retCode 10006 only |
| `ips` value for keys without IP binding | not documented | empty or `*` → rejected |
| Broker ID form (header vs parameter) | sources differ | header only when configured; Integration gate |
| Broker OAuth key permissions / IP / revocation | not documented | same validation as user keys; NOT_AVAILABLE without credentials |
| Real behaviour of mainnet/testnet | no keys, no network test from here | contract tests against a local mock built from the documented shapes only |
| Order-history lag after a create timeout | documented as "may delay" only | UNKNOWN orders stay UNKNOWN until a query finds them or a grace period ends; then flagged |

## 4. Region policy

VeltriX does **not** use proxies, alternate hosts or regional domains to reach Bybit. A 403 from the venue is
surfaced as `VENUE_UNAVAILABLE_REGION` (or the rate-limit variant), the order is not retried, and the
Operations runbook decides. Serving users only from allowed jurisdictions is enforced by the compliance
layer's gate (`COMPLIANCE_ALLOWED_COUNTRIES`, empty by default = nobody) and is a Legal-gate decision.
