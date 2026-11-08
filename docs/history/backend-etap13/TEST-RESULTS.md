# Результаты проверок

Фактический вывод команд, выполненных перед упаковкой `veltrix-1-13-stabilized.zip`.
Окружение: Linux, Node.js 22.23.4, TypeScript 6.0.3 (из `devDependencies`).

| Команда | Тестов | Прошло | Упало | Пропущено | Время |
|---|---|---|---|---|---|
| `npm test` | 208 | 208 | 0 | 0 | 19.0 с |
| `npm run test:mobile` | 63 | 63 | 0 | 0 | 0.7 с |
| `NODE_OPTIONS=--no-experimental-strip-types npm test` (условия Node 22.16) | 208 | 208 | 0 | 0 | 17.3 с |

Прочие команды:

| Команда | Результат |
|---|---|
| `npm run typecheck` | без ошибок (backend + клиент этапа 13 в `mobile/src/demoTrading`) |
| `npm run build` | без ошибок; собранный `dist/dev/run-fake.js` отдал котировку и исполнил демо-заявку (HTTP 201, `FILLED`, `DEMO`) |
| `API_SHARED_SECRET=short node dist/main.js` | код 1, перечислены ошибки конфигурации (ожидаемо) |
| `npm run smoke:bybit` | **FAIL**: нет сетевого доступа к `stream.bybit.com` из среды разработки; клиент переподключался с нарастающей паузой |

## Соответствие требованиям

| Требование | Группы тестов |
|---|---|
| Snapshot/delta | `OrderBook snapshot/delta`, `MarketDataService synchronisation`, `Bybit protocol` |
| Переподключение, heartbeat, тайм-ауты | `BybitFeed connection lifecycle`, `E2E: resilience…` |
| Синхронизация стакана | `MarketDataService synchronisation`, `E2E: sequence gap` |
| Неполный или устаревший стакан не выдаётся | `MarketDataService freshness`, `MarketDataService: incomplete books are never quoted`, `E2E: stale data…` |
| Расчёт спреда, округление, шаг цены | `SpreadEngine pricing/quotes/depth adjustment`, `Decimal` |
| Частичное исполнение, комиссии, история | `Demo trading: execution against depth`, `Demo trading: history and limits` |
| Недостаточный баланс, некорректные суммы | `Demo trading: balance checks`, `E2E: validates requests strictly` |
| Повторная заявка | `Demo trading: replay protection`, `E2E: places an order, replays it safely…` |
| Атомарность при ошибках | `Demo trading: atomicity on errors` |
| Одновременные заявки | `Demo trading: concurrency`, `E2E: 20 simultaneous HTTP orders` |
| Изоляция пользователей, секреты, slowloris | `Security: …` |
| Нет реальной торговли | `No real trading is possible` |
| Документация соответствует коду | `docs/API.md matches the code`, `.env.example`, `API contracts shared with the mobile app` |

## Полный список: `npm test`

```
▶ BybitFeed connection lifecycle
  ✔ connects, then subscribes to the order book topic once the socket is open
  ✔ does not open a second connection when started twice
  ✔ switches to streaming on the first order book message and forwards it
  ✔ sends application-level pings on the heartbeat interval
  ✔ keeps the connection while pongs keep arriving
  ✔ drops and reconnects a connection that goes silent (heartbeat timeout)
  ✔ reconnects when no order book data arrives after subscribing
  ✔ reconnects when Bybit rejects the subscription
  ✔ reconnects after the server closes the socket
  ✔ uses exponential backoff capped at the maximum
  ✔ applies jitter inside the documented bounds
  ✔ resets the backoff after a connection that stayed up long enough
  ✔ does not reset the backoff after a short-lived connection
  ✔ ignores late events from an abandoned socket
  ✔ stop() closes the socket and cancels any reconnect
  ✔ stop() while connected closes the live socket
  ✔ resync() drops the connection and reconnects for a fresh snapshot
  ✔ resync() is a no-op while not connected
  ✔ abandons a socket that never opens (connect timeout) and retries
  ✔ a socket error triggers one reconnect, even if the close event never comes
  ✔ retries when the socket cannot even be created
  ✔ reports binary and malformed messages as invalid
  ✔ survives a throwing handler
✔ BybitFeed connection lifecycle
▶ Bybit protocol
  ✔ builds subscribe and ping messages
  ✔ parses a snapshot
  ✔ parses a delta with a zero-size deletion
  ✔ recognises subscribe acknowledgements
  ✔ recognises pong in both Bybit formats
  ✔ ignores other topics and unknown messages
  ✔ marks malformed input as invalid instead of throwing
  ✔ accepts ts and u sent as digit strings (Bybit spot example shows ts as a string)
  ✔ rejects oversized messages
✔ Bybit protocol
▶ Node.js version guard
  ✔ accepts 22.9 and newer, including later major versions
  ✔ rejects older versions with a clear message
  ✔ reports an unparsable version
✔ Node.js version guard
▶ backoffDelay
  ✔ grows exponentially and is capped
  ✔ full jitter stays within [0, cap]
  ✔ equal jitter stays within [cap/2, cap]
✔ backoffDelay
▶ RateLimiter
  ✔ allows a burst, then refills over time
  ✔ keeps memory bounded by evicting the least recently used key
✔ RateLimiter
▶ KeyedMutex
  ✔ serialises work for the same key even across awaits
  ✔ runs different keys in parallel
  ✔ releases the lock when the task throws
✔ KeyedMutex
▶ Logger
  ✔ redacts secrets at any depth
  ✔ writes structured JSON lines and honours the level
  ✔ serialises errors without stack traces
✔ Logger
▶ Signal
  ✔ keeps notifying other listeners when one throws
✔ Signal
▶ config
  ✔ has safe defaults for BTCUSDT spot, depth 50
  ✔ is secure by default: a long secret is mandatory for both token modes
  ✔ allows disabled auth only outside production
  ✔ supports separate bid and ask spreads
  ✔ requires wss:// for the feed unless explicitly allowed outside production
  ✔ reports every problem at once
  ✔ rejects numbers in exponent notation and other non-plain decimals
  ✔ checks relations between settings
  ✔ allows every Bybit spot depth (1, 50, 200, 1000) and nothing else
  ✔ treats empty variables as unset
  ✔ never leaks the secret in errors or in the safe summary
✔ config
▶ .env.example
  ✔ documents every setting the code reads
  ✔ contains no secret and loads cleanly once a secret is added
✔ .env.example
▶ API contracts shared with the mobile app
  ✔ mobile-types/veltrix-demo-api.ts is an exact copy of src/contracts/api-types.ts
  ✔ mobile/src/demoTrading/api-types.ts is an exact copy too
  ✔ contains types only (safe to copy into React Native)
✔ API contracts shared with the mobile app
▶ Decimal
  ✔ parses plain decimals and normalises them
  ✔ rejects anything that is not plain decimal notation
  ✔ does exact arithmetic where floats fail
  ✔ divides with explicit rounding
  ✔ rounds to scale and to a step (tick size)
  ✔ checks multiples of a step
  ✔ compares and orders values with different scales
  ✔ formats with fixed decimals
  ✔ serialises to a string in JSON
✔ Decimal
▶ Demo trading: execution against depth
  ✔ new accounts start with the configured virtual balance
  ✔ fills a market buy across several levels at VeltriX prices, with fee and exact balances
  ✔ sells at the VeltriX bid (rounded down) and pays the fee out of the proceeds
  ✔ partially fills when the visible depth runs out and cancels the rest
  ✔ partially fills when the next level would exceed the slippage limit
  ✔ respects the quantity step of each level (never fills dust below the step)
✔ Demo trading: execution against depth
▶ Demo trading: balance checks
  ✔ rejects a buy without enough virtual USDT and changes nothing
  ✔ includes the fee in the funds check
  ✔ rejects a sell without enough virtual BTC
  ✔ enforces minimum and maximum order value
  ✔ validates the quantity and slippage before touching market data
✔ Demo trading: balance checks
▶ Demo trading: replay protection
  ✔ executes a clientOrderId only once and replays the stored result
  ✔ refuses to reuse a clientOrderId with different parameters
  ✔ replays rejected orders too (a retry needs a new clientOrderId)
  ✔ clientOrderIds are scoped per account
✔ Demo trading: replay protection
▶ Demo trading: stale market data guard
  ✔ refuses to execute on stale data and records nothing, so the same key can be retried
  ✔ refuses to execute when there is no book side
  ✔ stores the quote the order was executed against
✔ Demo trading: stale market data guard
▶ Demo trading: atomicity on errors
  ✔ a failure while reading market data changes nothing and records nothing
  ✔ after a crash the same clientOrderId is still free to use
  ✔ balances always equal the start balance plus the sum of recorded changes
✔ Demo trading: atomicity on errors
▶ Demo trading: concurrency
  ✔ 50 simultaneous buys: exactly the affordable ones fill and the balance never goes negative
  ✔ the same clientOrderId sent 20 times at once executes exactly once
  ✔ a mix of simultaneous buys and sells keeps balances equal to the sum of recorded changes
✔ Demo trading: concurrency
▶ Demo trading: history and limits
  ✔ lists orders and trades newest first, with a limit
  ✔ keeps history bounded
  ✔ caps the number of demo accounts
✔ Demo trading: history and limits
▶ docs/API.md matches the code
  ✔ documents every HTTP route the server implements, and no others
  ✔ documents every WebSocket server message type from the contracts, and no others
  ✔ documents every error code the API can return
✔ docs/API.md matches the code
▶ E2E: market data over HTTP
  ✔ serves health, readiness and public config
  ✔ returns a VeltriX quote that keeps the raw Bybit price separate and explains the spread
  ✔ returns the order book with VeltriX and raw levels side by side
✔ E2E: market data over HTTP
▶ E2E: DEMO trading over HTTP (demo-token mode)
  ✔ a device gets its own signed token and starts with virtual funds
  ✔ places an order, replays it safely and shows history
  ✔ rejects an order that the virtual balance can not pay for
  ✔ 20 simultaneous HTTP orders from one device: balance stays consistent
  ✔ requires a valid token and ignores attempts to pick another account
  ✔ validates requests strictly
✔ E2E: DEMO trading over HTTP (demo-token mode)
▶ E2E: WebSocket API
  ✔ streams quotes and order books with transparent spread data
  ✔ answers ping, reports bad messages and stops after unsubscribe
  ✔ closes a connection that keeps sending invalid messages
  ✔ rejects bad handshakes, unknown paths and foreign browser origins
  ✔ limits connections per IP
✔ E2E: WebSocket API
▶ E2E: resilience of the market data engine
  ✔ stale data: quotes and orders are refused, clients are told, and it recovers
  ✔ sequence gap: the book is thrown away and rebuilt from a fresh snapshot
  ✔ dropped connection: reconnects with backoff and resynchronises
  ✔ dead connection (no data, no pongs): detected by the heartbeat and replaced
✔ E2E: resilience of the market data engine
▶ E2E: other auth modes and rate limits
  ✔ shared-secret mode: a trusted backend chooses the account, sessions are disabled
  ✔ limits request rate per IP with Retry-After
  ✔ limits order rate per account and new sessions per IP
✔ E2E: other auth modes and rate limits
▶ MarketDataService synchronisation
  ✔ walks connecting -> syncing -> live
  ✔ exposes the best bid/ask and the exchange timestamp
  ✔ applies deltas and notifies listeners
  ✔ skips duplicate deltas without resyncing
  ✔ detects a sequence gap, discards the book and recovers via a fresh snapshot
  ✔ recovers after a dropped connection and forgets the old book
  ✔ ignores deltas that arrive before any snapshot, and resyncs if it keeps happening
  ✔ resyncs on a crossed book
  ✔ resyncs when a malformed message arrives on a synchronised book
  ✔ does not resync on malformed noise while there is no book yet
✔ MarketDataService synchronisation
▶ MarketDataService freshness
  ✔ turns stale when no market data arrives, and live again on the next update
  ✔ reports the age of the data
  ✔ stop() leaves nothing running
✔ MarketDataService freshness
▶ MarketDataService: incomplete books are never quoted
  ✔ a snapshot with an empty side gives no top of book and no quote
  ✔ a delta that empties one side stops quoting until liquidity returns
  ✔ no quote while syncing, stale or disconnected
✔ MarketDataService: incomplete books are never quoted
▶ Mobile integration layer (mobile/src/demoTrading)
  ✔ parses the backend address from .env
  ✔ formats decimal strings without floating point
  ✔ checks the quantity input like the server does
  ✔ generates clientOrderIds the server accepts
  ✔ creates a demo session once, stores the token and trades through the real API
  ✔ maps server errors to typed, human-readable errors
  ✔ replaces a token the server no longer accepts
  ✔ reports network failures and timeouts
  ✔ live quote stream: live, then unavailable on stale data, then live again
  ✔ live quote stream reconnects after a server restart
  ✔ live quote stream marks a silent stream as unavailable and reconnects
✔ Mobile integration layer (mobile/src/demoTrading)
▶ No real trading is possible
  ✔ scans every backend source file
  ✔ contains no Bybit REST API host
  ✔ contains no Bybit trading/account endpoint
  ✔ contains no Bybit private stream
  ✔ contains no exchange API key material
  ✔ contains no outgoing HTTP request (fetch)
  ✔ contains no outgoing HTTP request (node:http client)
  ✔ contains no node:http client import
  ✔ contains no raw outgoing socket
  ✔ the only exchange connection is the public spot WebSocket
  ✔ every demo order and trade is labelled DEMO by type
✔ No real trading is possible
▶ OrderBook snapshot/delta
  ✔ builds sorted sides from a snapshot
  ✔ ignores zero-size levels in a snapshot
  ✔ applies deltas: update, insert and delete
  ✔ treats "59999.50" and "59999.5000" as the same level
  ✔ deleting a level that does not exist is harmless
  ✔ skips duplicate or old deltas without touching the book
  ✔ detects a sequence gap, clears the book and requires a resync
  ✔ does not accept deltas before the first snapshot
  ✔ treats u = 1 on a delta as a service restart
  ✔ detects a crossed book after a delta and clears it
  ✔ rejects a crossed snapshot
  ✔ refuses unbounded growth
  ✔ a new snapshot overwrites the old book completely
  ✔ returns depth-limited views
✔ OrderBook snapshot/delta
▶ Security: request handling
  ✔ a malformed %-escape in the path is a 400, not an internal error
  ✔ accepts the Bearer scheme in any letter case (RFC 9110), and nothing else
  ✔ does not allow methods that are not part of the API
✔ Security: request handling
▶ Security: one user can not see or change another user's demo data
  ✔ orders, trades and balances are isolated per demo account
  ✔ a token signed for one account can not be edited to reach another
✔ Security: one user can not see or change another user's demo data
▶ Security: secrets never reach logs or responses
  ✔ logs contain no tokens, no secret and no authorization headers
  ✔ no response body ever contains the server secret
✔ Security: secrets never reach logs or responses
▶ Security: slow clients (slowloris)
  ✔ a client that never finishes its headers is dropped within the configured timeout
✔ Security: slow clients (slowloris)
▶ SpreadEngine pricing
  ✔ applies the spread to bid and ask separately
  ✔ rounds to the tick size in VeltriX favour (bid down, ask up)
  ✔ supports a coarse tick size
  ✔ works with zero spread
  ✔ refuses nonsense configuration
  ✔ returns null when a bid would not be a positive price
✔ SpreadEngine pricing
▶ SpreadEngine quotes
  ✔ builds a transparent quote that keeps raw and VeltriX prices apart
  ✔ never quotes a spread narrower than the configured one
  ✔ refuses stale data
  ✔ refuses a missing book
  ✔ refuses crossed and locked raw markets
  ✔ refuses non-positive raw prices
  ✔ refuses an abnormally wide raw spread
✔ SpreadEngine quotes
▶ SpreadEngine depth adjustment
  ✔ adjusts every level and keeps ordering
  ✔ merges levels that collapse onto the same VeltriX price
✔ SpreadEngine depth adjustment
▶ WebSocket handshake
  ✔ computes the RFC 6455 example accept key
  ✔ validates client keys
✔ WebSocket handshake
▶ WebSocket frames
  ✔ parses a masked text frame
  ✔ handles frames split across chunks and several frames in one chunk
  ✔ round-trips 16-bit and 64-bit payload lengths
  ✔ server frames are unmasked and parse on the client side
  ✔ rejects unmasked client frames
  ✔ rejects oversized frames from the header alone
  ✔ rejects reserved bits, unknown opcodes and bad control frames
  ✔ encodes close frames with a code
✔ WebSocket frames
```

## Полный список: `npm run test:mobile`

```
▶ decimal
  ✔ parses plain, comma and exponent forms
  ✔ rejects negatives and garbage
  ✔ multiplies exactly (no float artefacts)
  ✔ divides with many significant digits and never by zero
  ✔ rounds half up
✔ decimal
▶ amount input
  ✔ blocks negative sign and junk
  ✔ normalises leading zeros and separators
  ✔ limits length
  ✔ empty is null, zero is zero
✔ amount input
▶ formatting
  ✔ formats fiat with 2 decimals and grouping
  ✔ keeps significant digits for tiny values
  ✔ formats crypto by magnitude and trims zeros
  ✔ formats rates
✔ formatting
▶ rate computation
  ✔ crypto → fiat uses the direct quote
  ✔ fiat → crypto inverts the quote
  ✔ crypto → crypto is the USD cross-rate
  ✔ fiat → fiat bridges through BTC
  ✔ timestamp is unknown if any quote lacks it
  ✔ missing quote → missing_rate error (never a fake number)
  ✔ missing price in one fiat → missing_rate
  ✔ does not assume tickers are unique: key is the CoinGecko id
  ✔ required ids: one request covers both coins, BTC bridges two fiats
  ✔ inverted rate keeps the same snapshot
✔ rate computation
▶ search
  ✔ finds by ticker, name and CoinGecko id, exact matches first
  ✔ merges remote results without duplicates
  ✔ empty query returns everything, fiat first
✔ search
▶ service (mocked fetch)
  ✔ uses ONE request for a crypto pair and builds the right URL
  ✔ sends the demo key header when configured
  ✔ maps network failure to offline
  ✔ maps 429 to rate_limited and pauses further requests
  ✔ maps 401/403 to auth and 5xx to server
  ✔ empty body for an unknown coin → missing_rate, not a fake rate
  ✔ same currency needs no network
  ✔ abort signal stops the request
  ✔ timeout is reported as timeout
✔ service (mocked fetch)
✔ parseDecimalInput: точка, запятая, мусор
✔ validateFormFields
✔ toInputString не даёт экспоненту и парсится обратно
✔ формулы актива
✔ убыток
✔ нулевая цена покупки: нет деления на ноль
✔ цена недоступна: ничего не выдумывается
✔ итоги портфеля: суммы и частичные данные
✔ итоги: пустой портфель и портфель без цен
✔ formatPercent
✔ fetchPrices: один пакетный запрос на все ID, пропуск отсутствующих
✔ fetchPrices: разбиение на пакеты по 50
✔ fetchPrices: ошибки 429, 500, сеть
✔ searchCoins: разбор ответа /search
✔ storage: сохранение, загрузка, фильтрация некорректных записей
✔ parseDecimalInput и валидация формы
✔ валидация: дубликаты и лимит
✔ срабатывание «выше», включая точное равенство
✔ срабатывание «ниже»
✔ нет повторных срабатываний при тех же ценах
✔ повторное срабатывание только после отхода цены за запас
✔ повторное срабатывание для «ниже»
✔ неизвестная цена и выключенные оповещения не срабатывают
✔ правка и включение сбрасывают срабатывание
✔ текст уведомления
✔ fetchPrices: один пакетный запрос, ошибки не превращаются в цены
✔ хранилище: сохранение, фильтрация, повреждённые данные
✔ уведомление: без разрешения не отправляется; с разрешением отправляется один раз
```
