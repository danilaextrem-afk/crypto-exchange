# VeltriX 1.0 — API

Базовый адрес — адрес сервера, например `http://127.0.0.1:8080`. Типы всех запросов и ответов — в `src/contracts/api-types.ts` (точные копии: `mobile-types/veltrix-api.ts`, `mobile/src/api/contracts.ts`). Тест `tests/docs-consistency.test.ts` сверяет этот документ с кодом: маршруты, отметки 🔒, сообщения WebSocket, коды ошибок, настройки.

## Общие правила

- **Формат.** JSON, `Content-Type: application/json` для тел запросов. Успех: `{ "ok": true, "data": … }`; для демо-торговли и портфеля — `{ "ok": true, "mode": "DEMO", "data": … }`. Ошибка: `{ "ok": false, "error": { "code", "message", "details"? } }`.
- **Числа.** Цены, количества, суммы и проценты — **строки-десятичные** (`"60060.51"`). JSON-числа для денег не принимаются (`INVALID_QUANTITY` / `INVALID_REQUEST`). Время — Unix-миллисекунды UTC.
- **Авторизация.** 🔒 — нужен заголовок `Authorization: Bearer <token>` (схема регистронезависима). Токен выдают `register` и `login`. Без него или с истёкшим токеном — `401 UNAUTHORIZED` и `WWW-Authenticate: Bearer`.
- **Строгая проверка.** Неизвестные поля тела отклоняются (`400`). Значения полей (в том числе пароли) никогда не возвращаются в ошибках.
- **Списки** — от новых к старым, `?limit=` и `?before=<nextCursor>` из предыдущей страницы: `{ "items": [...], "nextCursor": "123" | null }`.
- **Лимиты.** Все запросы — по IP (`RATE_LIMIT_*`); регистрация, вход, смена пароля и удаление — отдельно по IP (`AUTH_RATE_LIMIT_*`); заявки — по пользователю (`ORDER_RATE_LIMIT_*`). Превышение — `429 RATE_LIMITED` и `Retry-After`.
- **Заголовки безопасности** в каждом ответе: `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, CSP, `X-Request-Id`.
- **CORS** — только для адресов из `CORS_ALLOWED_ORIGINS` (веб-версия). Мобильному приложению CORS не нужен.
- **DEMO и LIVE.** В режиме DEMO (`/v1/demo/*`) все операции с деньгами виртуальные. Реальные заявки возможны только через раздел LIVE (`/v1/live/*`, ниже), который по умолчанию **закрыт** и открывается лишь при выполнении всех релизных ворот. Ввода и вывода средств нет ни в одном режиме: VeltriX не хранит средства клиентов (`tests/no-real-trading.test.ts`).

## Сервис

### `GET /health`
Живость процесса: `{ status: "ok", serverTime }`.

### `GET /ready`
`200 { status: "ready", database: "ok", markets, serverTime }`, если база отвечает и поток стакана `live` по каждой паре; иначе `503 MARKET_DATA_UNAVAILABLE` с `details.markets`, а при недоступной базе — `503 INTERNAL_ERROR` с `details.database: "down"`.

### `GET /v1/exchange/availability`

Публичный статус собственных возможностей VeltriX. В `data` возвращаются `version: 1` и `capabilities` с ключами `spot`, `futures`, `funding`, `deposits`, `withdrawals`, `transfers`. Вне локального sandbox все возможности закрыты. В sandbox `spot` доступен для лимитных заявок вне режима обслуживания. Формат закреплён в [JSON Schema](../../docs/exchange/independent-v1.schemas.json).

### `GET /v1/exchange/markets`

Публичный каталог независимых инструментов в локальном sandbox. Возвращает `data.items` с параметрами цены и количества в десятичных строках. Поля `makerFeePercent` и `takerFeePercent` — ставки комиссии в процентах, десятичными строками из расчётного движка. Состояние `AVAILABLE` в каталоге разрешает чтение стакана. Вне sandbox возвращает `503 FEATURE_DISABLED`. Код причины и пример запуска описаны в [контракте независимой биржи](../../docs/exchange/INDEPENDENT-API-V1.md).

### `GET /v1/exchange/markets/{id}/book`

`id` — символ из каталога, например `BTCUSDT`. Возвращает `data.symbol`, `sequence` строкой, `bids`, `asks` и `serverTime` в миллисекундах. Пустой стакан возвращает пустые массивы с HTTP 200. Неизвестный символ в sandbox возвращает `404 UNKNOWN_SYMBOL`. Вне sandbox возвращает `503 FEATURE_DISABLED` с тем же кодом причины, что и каталог.

### `GET /v1/exchange/markets/{id}/trades`

Собственные исполнения sandbox от новых к старым. Возвращает `data.items` и `data.nextCursor`. Передайте `before` из предыдущего ответа для продолжения. `limit` от 1 до 200, по умолчанию 50. Цены, количества, ID сделок и последовательности передаются строками.

### `GET /v1/exchange/markets/{id}/candles`

Свечи из собственных исполнений sandbox, от старых к новым. `interval` по умолчанию `1m`. `limit` задаёт число интервалов окна от 1 до 200, по умолчанию 120. `before` задаёт исключающую верхнюю границу окна на сетке UTC. Возвращает `{ symbol, interval, from, until, candles }`. В пустых интервалах свечей нет.

### 🔒 `GET /v1/exchange/accounts`

Только локальный sandbox. Возвращает `data.balances` с доступным и зарезервированным количеством по каждому активу независимого спота.

### 🔒 `GET /v1/exchange/spot/account-view`

Только локальный независимый sandbox. Атомарный снимок балансов и последних заявок текущего пользователя: `{ balances, serverTime, orders: { items, nextCursor }, valuation: { quoteAsset, marks } }`. Параметр `limit` — от 1 до 200 (по умолчанию 5). Для более старых заявок используйте `nextCursor` в запросе истории. Для каждой настроенной пары valuation.marks содержит symbol, base, price и executedAt последнего исполненного трейда; до первого исполнения цена и время равны null. Вместе с собственными балансами это позволяет показать ориентировочную стоимость тестового портфеля. Клиент исключает отсутствующие, будущие и старше 24 часов цены из суммы, явно отмечая частичную оценку. Ответ не кешируется. Реальные средства и чужие счета недоступны.

### 🔒 `GET /v1/exchange/spot/executions`

Собственные исполнения аккаунта в локальном sandbox, от новых к старым. Возвращает `data.items` и `data.nextCursor`. Передайте `before` из предыдущего ответа. `limit` от 1 до 200, по умолчанию 50. Необязательные фильтры: `symbol` (настроенная пара), `side` (`BUY` или `SELL`), `role` (`maker` или `taker`). Они объединяются через AND и применяются до пагинации. Для следующей страницы сохраняйте те же фильтры. Некорректные фильтры возвращают 400, неизвестная пара — 404. В каждом исполнении есть собственный `orderId`, сторона, роль, валовая цена и количество, фактическая комиссия `fee` и её актив `feeAsset`.

### 🔒 `GET /v1/exchange/spot/orders`

Только локальный sandbox. Возвращает `data.items` и `data.nextCursor` только для текущего аккаунта; `before` — курсор из предыдущей страницы, `limit` от 1 до 200 (по умолчанию 50). Необязательный фильтр `status`: `OPEN`, `PARTIALLY_FILLED`, `FILLED` или `CANCELLED`. Десятичные значения и идентификаторы передаются строками. Необработанные и отклонённые заявки остаются в квитанциях команд.

### 🔒 `GET /v1/exchange/spot/orders/{id}`

Только локальный sandbox. В `data` возвращает свой обработанный ордер с теми же полями, что в списке. Некорректный, неизвестный, необработанный или чужой идентификатор возвращает одинаковый `404 NOT_FOUND`. Чтение доступно в режиме обслуживания.

### 🔒 `POST /v1/exchange/spot/orders`

Только локальный sandbox. Тело `{ clientRequestId, symbol, type, side, limitPrice, quantity, timeInForce }`. Тип `LIMIT`, цена и количество — десятичные строки. Возвращает квитанцию очереди с HTTP 202 для ожидающей команды или HTTP 200 при повторе обработанной команды. Другие параметры с тем же ключом возвращают `409 IDEMPOTENCY_CONFLICT`.

### 🔒 `POST /v1/exchange/spot/orders/{id}/cancel`

Только локальный sandbox. Тело `{ clientRequestId }`. Команда отмены попадает в ту же очередь и работает в режиме обслуживания. Расчёт проверяет владельца заявки.

### 🔒 `GET /v1/exchange/spot/commands/{id}`

Только локальный sandbox. Возвращает `data.sequence`, `state` и `result` своей команды. Чужой или неизвестный идентификатор возвращает HTTP 404. См. формат результата в [контракте независимой биржи](../../docs/exchange/INDEPENDENT-API-V1.md).

### `GET /v1/config`
Публичная конфигурация (`PublicConfig`): `dataMode` (`live` | `simulated` — приложение обязано показать плашку «симуляция»), `defaultSymbol`, `pairs` (id монеты CoinGecko `coinId` или `null` — связывайте страницу монеты с парой только по нему, не по тикеру; шаг цены, шаг и минимум количества, источник правил `exchange` | `config`), спред, параметры демо-торговли, доступность функций (`features.aiAssistant`, `aiSupport`, `supportTickets`, `supportEmail`), префикс шлюза `marketDataPath: "/v1/cg"`.

## Рыночные данные (публичные)

Котировки VeltriX = стакан Bybit spot + спред: цена продажи = bid Bybit − `SPREAD_PERCENT`, округление вниз до шага цены; цена покупки = ask Bybit + спред, округление вверх. Биржевые цены отдаются рядом без изменений. `?symbol=` — одна из `pairs` (по умолчанию `defaultSymbol`), иначе `400 UNKNOWN_SYMBOL`.

### `GET /v1/market/status`
`MarketStatusView`: `status` (`connecting` | `syncing` | `live` | `stale` | `disconnected`), возраст данных, число переподключений и пересинхронизаций.

### `GET /v1/market/quote`
`VeltrixQuote`. Если данных нет, они устарели или стакан некорректен — `503 QUOTE_UNAVAILABLE`, `details.reason`: `NO_BOOK` | `STALE` | `INVALID_PRICE` | `CROSSED_MARKET` | `RAW_SPREAD_TOO_WIDE` | `QUOTE_NOT_POSITIVE`.

### `GET /v1/market/quotes`
Котировки всех пар одним запросом: `{ quotes: [{ symbol, quote | null, unavailable: { reason, market } | null }], serverTime }`.

### `GET /v1/market/orderbook`
`?symbol=&depth=1..ORDERBOOK_DEPTH` (по умолчанию 20). `OrderBookView`: уровни VeltriX (`quote`) и биржи (`source`).

### `GET /v1/market/candles`
`?symbol=&interval=1m|5m|15m|1h|4h|1d|1w` (по умолчанию `1h`). `MarketCandles`: до 200 свечей от старых к новым из публичного `GET /v5/market/kline` Bybit. Цены — **биржевые, без спреда VeltriX** (`priceBasis: "exchange"`); последняя свеча ещё открыта. Кэш 5 с (1m) … 5 мин (1w), один запрос к бирже на пару и период одновременно. Если биржа не ответила — последняя удачная копия с `stale: true` (не старше 30 мин), иначе `503 MARKET_DATA_UNAVAILABLE`. `source: "simulated"` — локальная имитация в режиме разработки.

### `GET /v1/market/liquidity`
Phase 12. `?symbol=` необязателен (без него — все пары). Отдаёт `LiquidityOverview`: откуда берётся цена и как она соотносится с другими биржами.

- `pairs[].sources[0]` — **источник исполнения** (`role: "execution"`): стакан Bybit, по которому VeltriX исполняет DEMO-заявки.
- остальные — **биржи для сравнения** (`role: "reference"`): OKX, Kraken, Coinbase. Публичные лучшие цены покупки и продажи, опрос раз в `LIQUIDITY_POLL_MS`. VeltriX на них не торгует; их цены никогда не используются для исполнения.
- у каждого источника: `status` (`live` · `stale` · `down` · `connecting` · `unsupported` — биржа не торгует парой), `venueSymbol` (как пару называет биржа: `BTC-USDT`, `XBTUSDT`), `bid`/`ask`/`mid` без спреда VeltriX, `deviationPercent` от цены исполнения, `ageMs`, `latencyMs`, `failures` подряд, `lastError`.
- `consensus.mid` — медиана средних цен живых бирж, `consensus.sources` — сколько их участвовало.
- `quality`: `ok` · `deviation` (цена исполнения ушла от медианы дальше `maxDeviationPercent`) · `insufficient` (живых бирж меньше `LIQUIDITY_MIN_SOURCES` — сравнивать не с чем).
- `guard`: `warn` — расхождение только показывается и пишется в журнал безопасности; `block` — новые заявки по паре получают `503 PRICE_CHECK_FAILED`, пока цена не вернётся.
- `disclosure` — постоянный текст: где исполняются заявки и для чего показаны чужие цены.
- `enabled: false` — сравнение выключено (`LIQUIDITY_SOURCES=off`), `pairs` пуст.

Биржа, которая не отвечает, опрашивается всё реже (пауза растёт вдвое до `LIQUIDITY_MAX_BACKOFF_MS`, со случайной добавкой) и возвращается сама.

### `GET /v1/market/intelligence`
Phase 11. Отдаёт `MarketIntelligence` по всем парам VeltriX. Цены биржевые, без спреда (`priceBasis: "exchange"`). Источник — свечи 1 ч и статистика 24 ч из того же кэша, что `candles` и `ticker`.

Для каждой пары:
- волатильность за 24 ч и 7 дн: σ часовых лог-доходностей × √24, в %;
- положение цены в диапазоне 24 ч, 0–100 %;
- изменение за последний час;
- `moveZScore` — движение последнего закрытого часа в σ предыдущих часов;
- `volumeRatio` — объём последнего часа, делённый на медиану 24 предыдущих часов;
- аномалии: `price_move` при |z| ≥ 3, `volume_spike` при объёме ≥ 3 медиан;
- время получения тикера и свечей, отметка `stale`.

Если для какой-то цифры нет данных, она равна `null`. Пара без данных возвращается с `null` и не пропадает.

На этих же цифрах сервер раз в 5 минут проверяет резкие движения. Пользователям с настройкой `notifyMarketMoves` приходит уведомление `price_alert`:
- когда пара за час сдвинулась на 3 % и больше;
- или когда сработала аномалия `price_move`.

Одно и то же движение (пара и направление) не повторяется 2 часа. По устаревшим данным (`stale`) уведомлений нет.

### `GET /v1/market/ticker`
`?symbol=` → `MarketTicker24h`: последняя цена, максимум и минимум за 24 ч, объём (базовый актив) и оборот (USDT), изменение за 24 ч в %. Из публичного `GET /v5/market/tickers` Bybit, **без спреда VeltriX**. Кэш 5 с; при сбое — копия с `stale: true` не старше 5 мин, иначе `503 MARKET_DATA_UNAVAILABLE`.

### `GET /v1/market/trades`
`?symbol=` → `MarketTrades`: 30 последних **публичных сделок биржи** (новые сверху; `side` — сторона инициатора). Из `GET /v5/market/recent-trade` Bybit. Демо-заявки VeltriX здесь не появляются никогда. Кэш 2 с, копия при сбое — как у статистики.

### `GET /v1/cg/{path}`
Шлюз к публичному API CoinGecko. Тело ответа — JSON CoinGecko **без изменений**. Заголовки: `X-VeltriX-Source: coingecko`, `X-VeltriX-Cache: hit | miss | stale`, `X-VeltriX-Fetched-At`, `X-VeltriX-Age-Ms`.

| Путь | Параметры | Кэш |
|---|---|---|
| `coins/markets` | `vs_currency`*, `ids`, `category`, `order`, `per_page` ≤ 250, `page`, `sparkline`, `price_change_percentage`, `precision` | 30 с |
| `coins/{id}/market_chart` | `vs_currency`*, `days`* (`1`…`9999` или `max`), `interval=daily`, `precision` | 1 мин (1 день), 5 мин (≤ 90 дней), 30 мин |
| `coins/categories/list` | — | 6 ч |
| `simple/price` | `ids`*, `vs_currencies`*, `include_market_cap`, `include_24hr_vol`, `include_24hr_change`, `include_last_updated_at`, `precision` | 20 с |
| `search` | `query`* (1–64 символа) | 10 мин |
| `global` | — | 1 мин |

\* обязательный. Другие пути — `404`, неизвестные или неверные параметры — `400`. Если CoinGecko недоступен или исчерпан бюджет `COINGECKO_UPSTREAM_PER_MIN`, отдаются последние данные не старше `COINGECKO_STALE_MAX_MS` с `X-VeltriX-Cache: stale`; если их нет — `503 UPSTREAM_UNAVAILABLE` (`details.reason`: `RATE_LIMITED`, `TIMEOUT`, `NETWORK`, `HTTP_<код>`, `INVALID_JSON`). Неизвестная монета — `404 NOT_FOUND`. Данные никогда не подставляются.

## Аккаунты

### `POST /v1/auth/register`
`{ email, password, displayName? }` → `201 { user, session: { token, expiresAt }, verification? }`. Почта приводится к нижнему регистру. Если сервер требует подтверждения почты (`EMAIL_VERIFICATION=required`, по умолчанию), на адрес уходит 6-значный код, а в ответе есть `verification` (как в `GET /v1/auth/email`). Не больше `REGISTRATIONS_PER_IP_PER_DAY` новых аккаунтов с одного адреса за 24 часа (`429 RATE_LIMITED`). Пароль: 8–128 символов, хотя бы одна буква и одна цифра, не равен почте (`400 WEAK_PASSWORD`). Занятая почта — `409 EMAIL_TAKEN`. При регистрации открывается демо-счёт (`DEMO_INITIAL_QUOTE_BALANCE` USDT) и создаётся приветственное уведомление.

### `POST /v1/auth/login`
`{ email, password }` → `{ user, session }`. Неверная почта и неверный пароль дают одинаковый ответ `401 INVALID_CREDENTIALS` за одинаковое время. После `LOGIN_MAX_FAILURES` неудач подряд для пары «почта + адрес» вход с этого адреса закрыт на `LOGIN_LOCKOUT_MS` (`429`); владелец аккаунта со своего адреса при этом входит как обычно, поэтому чужими неверными паролями аккаунт не заблокировать. Распределённый подбор останавливает второй порог: после `LOGIN_MAX_FAILURES_PER_EMAIL` неудач для одной почты со всех адресов вход по ней закрыт для всех на `LOGIN_LOCKOUT_MS`.

### `POST /v1/auth/mfa`
Финальный релиз. Второй шаг входа, когда у аккаунта включён двухфакторный вход. Тело: `{ "challenge": "vxm_…", "code": "123456" }`; вместо кода из приложения можно передать одноразовый код восстановления `abcd-efgh`. Ответ — как у `login` (сессия, на сайте — cookie).

Как это работает: `POST /v1/auth/login` с верным паролем у такого аккаунта отвечает `401 MFA_REQUIRED` с `details: { challenge, expiresAt }` (5 минут). Вызов принимает не больше 5 кодов; неверные коды считаются на аккаунт и после `LOGIN_MAX_FAILURES` закрывают второй шаг на `LOGIN_LOCKOUT_MS` (`429`). Код принимается один раз: повтор того же 30-секундного кода отклоняется (`MFA_INVALID`). Истёкший вызов — `MFA_INVALID` с `details.restart: true` (войти заново). При неверном пароле ответ одинаковый для аккаунтов с двухфакторным входом и без него.

### `POST /v1/auth/logout` 🔒
Завершает текущий сеанс.

### `POST /v1/auth/logout-all` 🔒
Завершает все сеансы пользователя: `{ revokedSessions }`.

### `GET /v1/auth/email` 🔒
Состояние подтверждения почты: `{ verified, resendAvailableAt, codeExpiresAt, delivered }`. В `user` (ответы входа, регистрации и `GET /v1/me`) есть `emailVerified` и `emailVerificationRequired`: пока второе `true`, AI закрыт (`403 EMAIL_NOT_VERIFIED`), остальные функции работают.

### `POST /v1/auth/email/verify` 🔒
`{ code }` — 6 цифр из письма. Верный код → `{ verified: true, … }`. Неверный — `400 VERIFICATION_CODE_INVALID` с `details.attemptsLeft`; после `EMAIL_CODE_MAX_ATTEMPTS` неудач или по истечении `EMAIL_CODE_TTL_MIN` — `400 VERIFICATION_CODE_EXPIRED` (нужен новый код).

### `POST /v1/auth/email/resend` 🔒
Новый код (прежний перестаёт действовать). Не чаще раза в `EMAIL_RESEND_COOLDOWN_SEC` и не больше `EMAIL_MAX_SENDS_PER_DAY` в сутки (`429 RATE_LIMITED`, `Retry-After`). `delivered: false` — письмо отправить не удалось, можно запросить снова сразу.

### `GET /v1/me` 🔒
`{ user: { id, email, displayName, createdAt }, settings }`.

### `PATCH /v1/me` 🔒
`{ displayName }` (1–40 символов) → `{ user }`.

### `PATCH /v1/me/settings` 🔒
Любое подмножество настроек (только `true`/`false`) → `{ settings }`. Каждая настройка меняет поведение:

| Настройка | По умолчанию | Действие |
|---|---|---|
| `hideBalances` | `false` | приложение скрывает суммы на главной, в портфеле и торговле |
| `confirmOrders` | `true` | приложение спрашивает подтверждение перед отправкой заявки |
| `notifyOrderFills` | `true` | сервер создаёт уведомление об исполнении демо-заявки |
| `deviceNotifications` | `true` | приложение показывает новые уведомления системными, пока оно открыто |
| `notifyMarketMoves` | `false` | сервер присылает уведомление о резком движении пар VeltriX (Phase 11, см. `GET /v1/market/intelligence`) |

### `GET /v1/me/mfa` 🔒
Финальный релиз. `MfaStatusView`: включён ли двухфакторный вход, с какого момента, сколько неиспользованных кодов восстановления.

### `POST /v1/me/mfa/setup` 🔒
Тело `{ "password" }` (повторная проверка пароля, с блокировкой подбора). Отдаёт `MfaSetupView`: секрет base32 и ссылку `otpauth://…` для приложения-аутентификатора. Секрет показывается один раз; в базе хранится только в зашифрованном виде (AES-256-GCM, ключ от секрета сервера). Пока не подтверждён кодом, двухфакторный вход не включён.

### `POST /v1/me/mfa/enable` 🔒
Тело `{ "code" }` — первый код из приложения. Включает двухфакторный вход и один раз отдаёт 8 кодов восстановления (`MfaEnabledView`); в базе хранятся только их хеши. Пользователь получает уведомление «Двухфакторный вход включён».

### `POST /v1/me/mfa/disable` 🔒
Тело `{ "password", "code" }` — нужны и пароль, и действующий код (или код восстановления). Удаляет секрет и коды восстановления, оставляет уведомление.

### `GET /v1/auth/passkey`
Переключатель ключей доступа (passkey, WebAuthn): `{ enabled }`. Экран входа по нему решает, показывать ли кнопку.

### `POST /v1/auth/passkey/options`
Вход без пароля, шаг 1. Тело пустое. Ответ — параметры WebAuthn для `navigator.credentials.get` с одноразовым вызовом (challenge); принимается любой ключ доступа, найденный на устройстве для этого сайта. Действует лимит попыток входа по адресу.

### `POST /v1/auth/passkey`
Вход без пароля, шаг 2: ответ аутентификатора (`id`, `rawId`, `clientDataJSON`, `authenticatorData`, `signature`, `userHandle` — бинарные поля в base64url). Сервер сам проверяет подпись, origin, RP ID, вызов (одноразовый), флаги UP и UV (проверка пользователя обязательна) и счётчик. Ответ — как у `login` (сессия, на сайте — cookie). Работают блокировка входа по почте и приостановка аккаунта; остаются уведомление о входе и запись аудита `auth.login`. Откат счётчика блокирует ключ (`auth.passkey_counter_regression`).

### `POST /v1/auth/passkey/mfa/options`
Второй шаг входа ключом доступа вместо кода TOTP. Тело `{ "challenge": "vxm_…" }` из ответа `MFA_REQUIRED` (в нём при наличии ключа `details.passkey: true`). Ответ — параметры WebAuthn, ограниченные ключами именно этого аккаунта.

### `POST /v1/auth/passkey/mfa`
Завершение второго шага: `{ challenge, …ответ аутентификатора }`. Действуют тот же вызов `vxm_`, лимит в 5 попыток, блокировка второго шага на аккаунт и записи аудита `auth.mfa_failed` / `auth.mfa_locked`, что и для кода. Ответ — как у `login`. Ключ доступа сам по себе двухфакторный вход не включает.

### `GET /v1/me/passkeys` 🔒
`{ enabled, passkeys: [...] }` — ключи доступа аккаунта (имя, создан, последнее использование, заблокирован ли). Секретов в ответе нет.

### `POST /v1/me/passkeys/options` 🔒
Добавление ключа, шаг 1. Тело `{ "password" }` (повторная проверка пароля, с той же блокировкой подбора, что и у 2FA). Ответ — параметры WebAuthn для `navigator.credentials.create`.

### `POST /v1/me/passkeys` 🔒
Добавление ключа, шаг 2: ответ аутентификатора с необязательными `name` и `transports`. Не больше 10 ключей на аккаунт; повторный `credentialId` отклоняется. Пользователь получает уведомление, в аудит пишется запись.

### `PATCH /v1/me/passkeys/{id}` 🔒
`{ "name" }` (до 40 символов) → `{ passkey }`. Пароль не нужен. Чужой `id` — `404`.

### `DELETE /v1/me/passkeys/{id}` 🔒
Тело `{ "password" }`. Удаляет ключ, оставляет уведомление и запись аудита. Чужой `id` — `404`.

Каждый успешный вход оставляет уведомление «Новый вход в аккаунт» с устройством и временем.

### `GET /v1/me/sessions` 🔒
`{ sessions: [{ id, client, createdAt, lastUsedAt, expiresAt, current }] }` — устройства аккаунта (действующие сеансы, недавно использованные первыми). Токен сеанса не возвращается; `current: true` — сеанс, с которым пришёл запрос.

### `DELETE /v1/me/sessions/{id}` 🔒
Завершает один из своих сеансов (другое устройство): `{ revoked: true, current }`. Чужой или несуществующий сеанс — `404 NOT_FOUND`. Если завершён текущий сеанс, куки сайта сбрасывается, как при выходе.

### `POST /v1/me/password` 🔒
`{ currentPassword, newPassword }`. Неверный текущий — `401 INVALID_CREDENTIALS`; после `LOGIN_MAX_FAILURES` неверных паролей подряд проверка пароля для этого аккаунта (смена пароля и удаление) блокируется на `LOGIN_LOCKOUT_MS` — `429 RATE_LIMITED`; вход с верным паролем при этом работает. После смены текущий сеанс остаётся, остальные завершаются, создаётся уведомление `security`.

### `POST /v1/me/delete` 🔒
`{ password }` (неверный пароль считается так же, как при смене пароля). Безвозвратно удаляет аккаунт и связанные с ним сеансы, настройки, демо-счёт, историю DEMO, уведомления и диалоги AI. Записи LIVE и комплаенса подчиняются отдельным правилам хранения. Открытые заявки LIVE и заявки с неизвестным исходом блокируют удаление с `409 LIVE_OPEN_ORDERS`, пока их состояние не выяснится.

Сеанс — случайный 256-битный токен `vxs_…`; в базе хранится только его SHA-256. Срок — `SESSION_TTL_DAYS`, продлевается при использовании, но не дольше `SESSION_MAX_AGE_DAYS` с момента входа: после этого нужен новый вход, даже если сеансом пользуются каждый день. Пароль хранится как хэш scrypt с солью.

## Демо-торговля 🔒

### `GET /v1/demo/account` 🔒
`DemoAccount`: `balances` (котируемая валюта первой, затем базовые активы пар), `initialBalance`, `createdAt`, `resetAt`.

### `POST /v1/demo/account/reset` 🔒
Сброс: история, позиции и балансы удаляются, начальный баланс зачисляется заново (запись `RESET`). Возвращает `DemoAccount`.

### `POST /v1/demo/orders` 🔒
`PlaceOrderRequest`: `{ clientOrderId (8–64 [A-Za-z0-9_-]), symbol?, side: "BUY" | "SELL", type?: "MARKET" | "LIMIT" | "STOP_MARKET" | "STOP_LIMIT" | "TAKE_PROFIT", quantity, maxSlippagePercent? (MARKET, STOP_MARKET, TAKE_PROFIT), limitPrice? (обязательно для LIMIT и STOP_LIMIT), stopPrice? (обязательно для условных), expiresAt? (только LIMIT) }`.

Исполнение: рыночная заявка проходит уровни стакана биржи от лучшего, к каждому уровню применяется спред VeltriX; останавливается, когда количество набрано, видимый объём кончился или следующий уровень дальше `maxSlippagePercent` (по умолчанию `DEMO_DEFAULT_MAX_SLIPPAGE_PERCENT`) от лучшей цены — тогда `PARTIALLY_FILLED`, остаток отменяется. Сумма уровня: покупка — вверх, продажа — вниз до `QUOTE_PRECISION`. Комиссия `DEMO_FEE_PERCENT` в USDT, округление вверх.

- `201` — новая заявка (`FILLED`, `PARTIALLY_FILLED` или `REJECTED` с `rejectReason`: `INSUFFICIENT_FUNDS` | `NO_LIQUIDITY` | `BELOW_MIN_NOTIONAL` | `ABOVE_MAX_NOTIONAL`; отклонённая заявка балансы не меняет).
- `200` с `replayed: true` — этот `clientOrderId` уже обработан, повторно ничего не исполняется.
- `409 IDEMPOTENCY_CONFLICT` — тот же `clientOrderId` с другими параметрами.
- `400 INVALID_QUANTITY` — количество не кратно шагу пары или меньше минимума (в `details`).
- `503 MARKET_DATA_UNAVAILABLE` — данные пары не `live`; заявка не записана, тот же `clientOrderId` можно повторить.

Вся заявка — одна транзакция SQLite: проверка повтора, проверка средств, балансы, записи движения, позиция, заявка, сделки и уведомление сохраняются вместе или не сохраняются вовсе.

**Лимитная заявка (`type: "LIMIT"`, Phase 5).**
- `limitPrice` кратна шагу цены пары и не дальше `DEMO_LIMIT_PRICE_BAND_PERCENT` (50 %) от текущей цены VeltriX, иначе `400 INVALID_PRICE` с границами в `details`.
- При выставлении средства **резервируются**: для покупки — `quantity × limitPrice` (округление вверх) плюс комиссия, для продажи — `quantity` базового актива. Запись `ORDER_LOCK`; в балансе это `locked`.
- Исполняется только по ценам VeltriX не хуже лимита (покупка — ≤, продажа — ≥): сразу на доступный объём, остальное — когда цена дойдёт (проверка каждые `DEMO_LIMIT_CHECK_MS`, только при `live`-данных; без живых данных заявка ждёт). Каждое исполнение оплачивается из резерва (`ORDER_UNLOCK` → `TRADE` → `FEE`); неиспользованный остаток возвращается при полном исполнении или отмене.
- Статусы: `NEW` → `PARTIALLY_FILLED` (`open: true`) → `FILLED`, или `CANCELLED`. Отклонение (`REJECTED`) — как у рыночной, без резерва.
- **Срок действия (финальный выпуск).** `expiresAt` — время в миллисекундах, от 1 минуты до 90 дней вперёд, иначе `400 INVALID_REQUEST` (границы в `details`); без него заявка действует до отмены. Входит в ключ повтора: тот же `clientOrderId` с другим сроком — `409 IDEMPOTENCY_CONFLICT`. Когда срок наступил, заявка закрывается до очередного сопоставления (после срока не исполняется, даже если цена пришла): статус `EXPIRED`, резерв остатка возвращается (`ORDER_UNLOCK`), исполненная часть остаётся.
- Не больше `DEMO_MAX_OPEN_ORDERS` (50) открытых заявок: иначе `409 LIMIT_REACHED`.
- Демо-заявки **не попадают в стакан биржи** и не влияют на цены; объём уровня стакана для каждой заявки свой.

**Условные заявки (Phase 11): `STOP_MARKET`, `TAKE_PROFIT`, `STOP_LIMIT`.**
- Поле `stopPrice` — цена срабатывания. Она кратна шагу цены, лежит в пределах `DEMO_LIMIT_PRICE_BAND_PERCENT` и не равна текущей цене.
- Заявка следит за ценой VeltriX своей стороны: продажа — за bid, покупка — за ask.
- `STOP_MARKET` (Stop Loss / Stop-Market):
  - продажа срабатывает, когда цена **падает** до стопа (стоп ниже цены);
  - покупка срабатывает, когда цена **растёт** до стопа (стоп выше цены).
- `TAKE_PROFIT` работает наоборот:
  - продажа срабатывает при росте цены до стопа;
  - покупка срабатывает при падении цены до стопа.
- Если стоп стоит не с той стороны цены — `400 INVALID_PRICE`; в `details.current` передаётся текущая цена.
- `STOP_LIMIT` срабатывает в любую сторону: направление (`trigger: "UP" | "DOWN"`) фиксируется при выставлении. Нужен `limitPrice`; он должен быть в пределах полосы от стопа.
- У `STOP_MARKET` и `TAKE_PROFIT` поле `limitPrice` вычисляет сервер: это граница проскальзывания = стоп ± `maxSlippagePercent` (по умолчанию `DEMO_DEFAULT_MAX_SLIPPAGE_PERCENT`), округлённая на сетку цены против заявки. Поэтому сделка не пройдёт по неограниченной цене. Что стакан не исполнил в этой границе, ждёт как лимит.
- Резерв ставится при выставлении, как у лимитной: покупка — `quantity × limitPrice` + комиссия, продажа — `quantity`.
- До срабатывания у заявки `status: "NEW"` и `triggered: false`. При срабатывании записываются `triggered: true` и `triggeredAt`, приходит уведомление, и заявка исполняется как лимитная по `limitPrice`.
- Отмена, лимит открытых заявок, сделки и комиссия работают как у лимитной заявки.

### `POST /v1/demo/orders/oco` 🔒
`PlaceOcoRequest`: `{ clientOrderId (8–59), symbol?, side, quantity, limitPrice, stopPrice, stopLimitPrice?, maxSlippagePercent? }` → `201 { ocoGroupId, orders: [лимитная нога, стоп-нога], replayed, balances }`.
- Ноги OCO:
  - лимитная `LIMIT` по `limitPrice`;
  - стоп-нога `STOP_LIMIT` по `stopLimitPrice`, если цена задана, иначе `STOP_MARKET`. Её `clientOrderId` = исходный + `-stop`.
- Расположение цен:
  - продажа — `limitPrice` выше текущей цены, `stopPrice` ниже;
  - покупка — `limitPrice` ниже, `stopPrice` выше.
  
  Иначе `400 INVALID_PRICE`.
- Резерв один на обе ноги, его держит лимитная нога. Для покупки он считается по большей из двух цен.
- Первое исполнение лимитной ноги отменяет стоп-ногу. Срабатывание стоп-ноги отменяет лимитную, и резерв переходит к стоп-ноге: сумма резерва не меняется, записи движения нет.
- Отмена любой ноги отменяет обе.
- Если стоп-нога отклонена, лимитная тоже отменяется, и средства возвращаются. Половина OCO не остаётся.
- Нужно два свободных места из `DEMO_MAX_OPEN_ORDERS`. Повтор того же `clientOrderId` возвращает обе ноги с `replayed: true`.

### `GET /v1/demo/orders` 🔒
`?limit=1..200&before=&symbol=` → страница `DemoOrder`. `?open=true` — все открытые заявки: лимитные, условные и ноги OCO (от старых к новым, `nextCursor: null`).

### `POST /v1/demo/orders/{id}/cancel` 🔒
Отмена открытой лимитной заявки: резерв возвращается (`ORDER_UNLOCK`), статус `CANCELLED`, уже исполненная часть остаётся. Ответ `{ order, balances }`. Повторная отмена возвращает ту же заявку. Исполненная или отклонённая — `409 ORDER_NOT_OPEN`; чужая — `404`. Под тем же ограничителем частоты, что и заявки.

### `GET /v1/demo/orders/{id}` 🔒
`{ order }`; чужая или несуществующая заявка — `404`.

### `GET /v1/demo/trades` 🔒
`?limit&before&symbol` → страница `DemoTrade` (исполнения по уровням).

### `GET /v1/demo/ledger` 🔒
`?limit&before` → страница `DemoLedgerEntry`: `INITIAL_DEPOSIT`, `RESET`, `TRADE` (по активу), `FEE`, `ORDER_LOCK` / `ORDER_UNLOCK` (резерв лимитных заявок). Сумма `amount` по активу равна **свободному** балансу (`free`); `locked` — резерв открытых заявок.

### `GET /v1/portfolio` 🔒
`DemoPortfolio`: свободные USDT, позиции по средней цене (комиссия покупки входит в стоимость), оценка по цене продажи VeltriX (`valuation: "VELTRIX_BID"`, без комиссии будущей продажи), нереализованный и реализованный результат, итог относительно начального баланса, уплаченные комиссии. Если у пары нет живой котировки, её стоимость `null`, `pricesComplete: false` — оценка не подставляется. Поле `futures` — маржа открытых фьючерсных позиций (входит в `equity`) и их нереализованный результат (`null` и `pricesLive: false` без живой цены: тогда в `equity` только маржа).

`analytics` (Phase 4) — из того же снимка цен: `allocation` (активы по убыванию стоимости, затем свободные средства; у актива `coinId` — тот же идентификатор CoinGecko, что на экранах рынка), `investedPercent`, `cashPercent`, `largest`, `concentrationIndex` (индекс Херфиндаля — Хиршмана вложенной части, 0–10 000), `concentration` (`none` | `low` < 1500 | `moderate` 1500–2500 | `high` > 2500 | `unknown`), `unrealizedPnlPercent`. Если у позиции нет живой цены: `complete: false`, доли и показатели риска `null`. Учебные показатели демо-счёта, не совет.

### `GET /v1/portfolio/history` 🔒
`?days=7|30|90` (по умолчанию 30) → `PortfolioHistory`, помечено `mode: "DEMO"`: `points` — стоимость демо-счёта по дням UTC (последний снимок дня), старые первыми; `changePercent` — от первой точки к последней (`null`, если точек меньше двух). Снимок пишется раз в час для всех демо-счетов и при открытии `GET /v1/portfolio` — **только если у всех позиций есть живая цена**; день без такого момента остаётся пропуском, значения не подставляются. Сброс демо-счёта удаляет историю. Другие значения `days` — `400`.

### `GET /v1/portfolio/performance` 🔒
`?days=1..365` (по умолчанию 30 — окно для `feesByDay`) → `TradingPerformance` с `mode: "DEMO"`. Всё считается **только из журнала движения средств** на сервере:
- Каждое исполнение — это записи `TRADE` по базовому активу, `TRADE` по котируемому и `FEE` с одним `order_id` и одним временем. Из них получается событие `TradeEvent`.
- Реализованный результат каждой продажи считается по средней цене с учётом комиссий (то же правило, что у позиции). Сумма результатов совпадает с `realizedPnl` позиции.
- `totals`:
  - число заявок с исполнением, покупок и продаж;
  - объём и комиссии;
  - реализованный, нереализованный (из `/v1/portfolio`) и общий P&L;
  - выигрыши и проигрыши — продажи с результатом > 0 и < 0;
  - `winRatePercent`, средний выигрыш и проигрыш, `profitFactor` (`null`, если проигрышей нет), лучшая и худшая сделка.
- `pairs` — те же цифры по каждой паре.
- `feesByDay` — комиссии по дням UTC.
- `funding` — начальный депозит и сбросы.
- `payoutsSupported: false` — в DEMO нет выводов.
- `recentTrades` — последние 50 исполнений, новые первыми.
- Пустой счёт даёт нули и `null`; соотношения не придумываются.

## Журнал трейдера (Phase 11)
Записи журнала — это заявки пользователя с исполнением. Заметки хранятся в таблице `trade_journal`; цифры берутся из журнала движения средств, клиент их не присылает. Чужая заявка или заявка без исполнения — `404`.

### `GET /v1/journal` 🔒
`?limit=1..200&cursor=&symbol=&tag=` → страница `JournalEntry`, новые первыми. `nextCursor` — смещение для следующей страницы.

### `PATCH /v1/journal/{id}` 🔒
`JournalUpdateRequest`: `{ note?, tags?, entryReason?, exitReason? }` → `{ entry }`.
- Не указанное поле сохраняет значение, `null` его очищает.
- Заметка — до 2000 символов, причины входа и выхода — до 500.
- Тегов не больше 8, каждый до 24 символов: буквы, цифры, пробел, `_ . + # -`. Теги приводятся к нижнему регистру, повторы убираются.
- Управляющие символы удаляются.
- Лишние поля — `400`.

### `DELETE /v1/journal/{id}` 🔒
Удаляет заметки; заявка остаётся. Ответ `{ entry }`.

### `GET /v1/journal/stats` 🔒
`JournalStats`: результаты по тегам (стратегии пользователя) и по парам — выигрыши, проигрыши, доля прибыльных продаж — и число размеченных записей.

### `GET /v1/journal/export` 🔒
`text/csv` (UTF-8 с BOM) со всеми записями. Ячейки, которые начинаются с `= + - @`, экранируются против формул в таблицах; числа остаются числами.

## Симулятор фьючерсов (DEMO)
Виртуальные средства демо-счёта, подробности — `docs/final/FUTURES-SIMULATOR.md`. Флаг `futures` выключен — открытие и расчёт (`preview`) отвечают `403 FEATURE_DISABLED`; чтение своих позиций, история, закрытие (только уменьшение позиции) и установка / изменение / снятие стоп-лосса и тейк-профита (снижают риск) работают. Чужая позиция — `404`.

### `GET /v1/futures/limits` 🔒
Пределы: плечо (`maxLeverageByPair` — более низкое плечо для отдельных пар), комиссия, поддерживающая маржа, минимальный и максимальный объём, число позиций, доля капитала под маржой (`maxMarginSharePercent`).

### `GET /v1/futures/preview` 🔒
`?symbol=&side=LONG|SHORT&leverage=1..20&margin=&stopLoss=&takeProfit=` → расчёт того же открытия без записи: цена входа, размер, маржа, комиссия, цена ликвидации, хватает ли средств; при заданных `stopLoss` / `takeProfit` — проверка значений и оценка результата в каждой точке (`stopLossPnl`, `takeProfitPnl`: PnL после комиссии закрытия, убыток не больше маржи).

### `GET /v1/futures/positions` 🔒
Открытые позиции с живой ценой закрытия, нереализованным результатом и индикатором риска (`null` без живой цены), стоп-лоссом, тейк-профитом и оценкой результата в них.

### `POST /v1/futures/positions` 🔒
`FuturesOpenRequest`: `{ clientRequestId, symbol, side, leverage, margin, stopLoss?, takeProfit? }` → `201 { position, fee, available, replayed }`.
- Повтор с тем же `clientRequestId` — `200` с первым результатом и `replayed: true`; другие параметры — `409 IDEMPOTENCY_CONFLICT`.
- Не хватает свободных средств — `409 INSUFFICIENT_FUNDS`; устаревшая котировка — `503 MARKET_DATA_UNAVAILABLE`; слишком много позиций — `409 LIMIT_REACHED`; плечо выше предела пары — `400 LEVERAGE_LIMIT_EXCEEDED`; вся маржа выше допустимой доли капитала — `409 MARGIN_SHARE_LIMIT_EXCEEDED`.
- `stopLoss` / `takeProfit` — десятичные строки на сетке шага цены. Лонг: `цена ликвидации < stopLoss < цена закрытия` и `takeProfit > цена закрытия`; шорт — зеркально (цена закрытия — bid для лонга, ask для шорта). Иначе `400 INVALID_STOP_LOSS` / `400 INVALID_TAKE_PROFIT` (неверная сторона, за ценой ликвидации, не на сетке, NaN, не положительное число).

### `GET /v1/futures/positions/{id}` 🔒
`{ position }`.

### `POST /v1/futures/positions/{id}/close` 🔒
`FuturesCloseRequest`: `{ clientRequestId, quantity? }` (без `quantity` — вся позиция) → `201 FuturesCloseResponse`. Цена за ценой ликвидации даёт ликвидацию (`liquidated: true`). Повтор ключа — `200` с первым результатом.

### `POST /v1/futures/positions/{id}/protection` 🔒
`FuturesProtectRequest`: `{ clientRequestId, stopLoss?, takeProfit? }` → `201 { position, replayed }`. Отсутствующее поле остаётся как есть, `null` снимает уровень, цена — устанавливает или меняет; нужно хотя бы одно поле. Значения проверяются так же, как при открытии, относительно текущей цены закрытия и цены ликвидации (`400 INVALID_STOP_LOSS` / `INVALID_TAKE_PROFIT`; нет живой цены — `503`). Закрытая позиция — `409`, чужая — `404`. Повтор ключа — `200` с первым результатом, другие параметры — `409 IDEMPOTENCY_CONFLICT`. Работает при выключенном флаге `futures`. Событие аудита `futures.protection_changed`.

Сработавший уровень закрывает позицию по цене закрытия такта проверки (`closeReason: "STOP_LOSS"` / `"TAKE_PROFIT"`), с комиссией закрытия, проводками и уведомлением пользователю; при нескольких условиях на одном такте порядок: ликвидация, стоп-лосс, тейк-профит. Частичное закрытие сохраняет уровни. `closeReason` в истории: `USER`, `LIQUIDATION`, `STOP_LOSS`, `TAKE_PROFIT`.

### `GET /v1/futures/history` 🔒
`?limit=1..200&cursor=` → страница закрытых и ликвидированных позиций, новые первыми.

## Уведомления и ценовые оповещения 🔒

### `GET /v1/notifications` 🔒
`?limit=1..100&before&unreadOnly=true` → `{ items, nextCursor, unreadCount }`. Виды: `order_filled`, `price_alert`, `security`, `system`; в `data` — подсказки для перехода (`orderId`, `symbol`, `alertId`, `coinId`). Хранится 500 последних.

### `POST /v1/notifications/read` 🔒
`{ ids: [...] }` или `{ all: true }` → `{ marked, unreadCount }`. Чужие уведомления не затрагиваются.

### `GET /v1/alerts` 🔒
`{ alerts, maxAlerts, checkIntervalMs }`.

### `POST /v1/alerts` 🔒
`{ coinId (id CoinGecko), symbol, name, image? (https или null), currency? (по умолчанию "usd"), condition: "above" | "below", targetPrice }` → `201 { alert }`. Больше `ALERTS_MAX_PER_USER` — `409 LIMIT_REACHED`.

**Оповещение «изменение на N %» (Phase 11):**
- Вместо `targetPrice` передаётся `changePercent`. Сервер берёт текущую цену монеты из CoinGecko — тот же источник, что у проверки — и ставит цель на N % выше (`above`) или ниже (`below`).
- В ответе `changePercent` и `basePrice`; проверка идёт по `targetPrice`, как у обычного оповещения.
- Если переданы оба поля, или `below` с N ≥ 100, или N > 1000 — `400`.
- Если цены нет — `503 MARKET_DATA_UNAVAILABLE`, ничего не сохраняется.
- Если потом вручную изменить цель или условие, оповещение становится обычным: `changePercent` и `basePrice` становятся `null`.

### `POST /v1/alerts/import` 🔒
`{ alerts: [...] }` (до 100, поля как у создания) — перенос оповещений, созданных на устройстве до 1.0. Дубликаты пропускаются: `{ imported, skipped }`.

### `PATCH /v1/alerts/{id}` 🔒
`{ enabled?, condition?, targetPrice? }`. Изменение условия или цены снова «взводит» оповещение (`waiting`).

### `DELETE /v1/alerts/{id}` 🔒
Удаляет оповещение.

Проверка на сервере каждые `ALERTS_CHECK_INTERVAL_MS` по `simple/price` CoinGecko (через тот же кэш): `waiting` + условие выполнено → `triggered` и одно уведомление `price_alert`; `triggered` + цена отошла от порога больше чем на 0,5% → снова `waiting`. Выключенные оповещения не проверяются. Нет цены — нет проверки.

## Избранное 🔒

Список избранных монет аккаунта — один для всех устройств. Идентификаторы — id CoinGecko (`bitcoin`, `usd-coin`), в порядке добавления, не больше 200. Изменения — по одной монете, поэтому два устройства не затирают друг друга. Удаляется вместе с аккаунтом.

### `GET /v1/watchlist` 🔒
`{ coinIds, max }`.

### `POST /v1/watchlist` 🔒
`{ coinId }` → `{ coinIds, max }`. Повторное добавление ничего не меняет. Сверх `max` — `409 LIMIT_REACHED`.

### `DELETE /v1/watchlist/{id}` 🔒
→ `{ coinIds, max }`. Удаление монеты, которой нет, — не ошибка.

### `POST /v1/watchlist/import` 🔒
`{ coinIds }` (до 500) — список, хранившийся на устройстве до Phase 4. Монеты, которые уже есть, остаются на своих местах, новые добавляются в конец до `max` → `{ coinIds, max, imported, skipped }`.

## AI Assistant и AI Support 🔒

Два продукта на одной инфраструктуре: `assistant` — функции приложения, демо-портфель и общие понятия рынка; `support` — помощь по приложению, ошибки, аккаунт, передача вопроса человеку. Провайдер подключается на сервере (`AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL`); ключ в приложение не попадает. Подключение и контракт — `docs/integration/AI-CONTRACT.md`.

### `GET /v1/ai/status` 🔒
`{ assistant: { available, reason }, support: { available, reason, helpCenter: true }, provider, model, degraded, limits: { maxInputChars, dailyRequests, dailyTokens, usedRequests, usedTokens, requestsPerMinute } }`.
- `provider` — `anthropic` или `openai_compatible`, `null` без провайдера; `model` — идентификатор модели.
- `degraded: true` — провайдер подряд не отвечает или отклонил ключ, вызовы временно приостановлены: ответы приходят из справки (см. ниже).
- `reason: "EMAIL_NOT_VERIFIED"` — AI на сервере работает, но этому аккаунту нужно подтвердить почту.

### `GET /v1/ai/conversations` 🔒
`?product=assistant|support` → `{ conversations }` (до 100, последние сверху). Только свои диалоги.

### `POST /v1/ai/conversations` 🔒
`{ product }` → `201 { conversation }`. Хранится до 50 диалогов на продукт; при превышении удаляется самый старый.

### `GET /v1/ai/conversations/{id}` 🔒
`{ conversation: { …, messages } }`. Сообщение: `{ id, role, content, source, escalate, articles, createdAt }`; `articles` — статьи справки `{ id, title }`, которые сервер передал AI для этого ответа (или процитировал в ответе из справки). Диалог хранит до 200 сообщений (100 вопросов и ответов). Чужой диалог — `404`.

### `DELETE /v1/ai/conversations/{id}` 🔒
Удаляет диалог со всеми сообщениями. Чужой диалог — `404`.

### `DELETE /v1/ai/conversations` 🔒
`?product=assistant|support` → `{ deleted }` — удаляет все свои диалоги этого продукта со всеми сообщениями.

### `POST /v1/ai/conversations/{id}/messages` 🔒
`{ text, clientMessageId?, language?, symbol?, interval? }` (текст до `AI_MAX_INPUT_CHARS`) → `201 { userMessage, reply, redacted, usage, fallbackReason, replayed }`.
- **Повтор без дублей.** `clientMessageId` — ключ сообщения от приложения (8–64 символа: латиница, цифры, `-`, `_`). Повтор с тем же ключом (например, после обрыва связи) возвращает уже сохранённый обмен с `replayed: true`: AI второй раз не вызывается, лимит не расходуется. Тот же ключ с другим текстом — `409 IDEMPOTENCY_CONFLICT`.
- **Размер диалога.** Больше 200 сообщений — `409 LIMIT_REACHED` с `details.limit = CONVERSATION_FULL`: нужно начать новый диалог.
- **Вход.** Пустое сообщение (в том числе из одних невидимых символов) или длиннее лимита — `400 INVALID_REQUEST`, провайдер не вызывается. Из текста удаляются служебные символы и всё, что похоже на блок `<reference_data>`. Почта, телефоны, номера карт (проверка Луна), IBAN и ключи заменяются метками, `redacted: true`. Сохраняется и показывается именно отправленный текст.
- **Контекст.** История — последние `AI_HISTORY_MESSAGES` сообщений диалога, на которые отвечал AI. Справочные данные — в системной части в блоке `<reference_data>`, без почты, имени, идентификаторов и токенов. Текст пользователя туда не попадает.
  - Ассистенту (Phase 9) — только нужное вопросу. `symbol` (пара из `/v1/config`) и `interval` (`1m`…`1w`) — что пользователь смотрит в приложении. Котировка и статистика 24 ч этой пары (без `symbol` — всех пар) с пометкой `LIVE` / `УСТАРЕЛО` (с возрастом) / `НЕТ ДАННЫХ`, сводка свечей выбранного интервала. Цифры демо-счёта — только если вопрос о счёте/портфеле; последние 10 демо-заявок — только если вопрос об истории или заявках. Иначе сказано, что данных счёта нет и их нельзя придумывать.
  - Поддержке — статьи справки по теме вопроса.
- **Ответ.** `reply.source = 'ai'` — ответил провайдер. Перед показом ответ проверяется:
  - из него удаляются персональные данные;
  - ответ, который цитирует служебные инструкции или просит пароль, код, ключ или сид-фразу, заменяется безопасным текстом;
  - ссылки и контакты в мессенджерах (`@имя`) заменяются пометкой: связь с поддержкой — только через обращения в приложении;
  - слишком длинный ответ сокращается.
- **Сбой провайдера** (тайм-аут `AI_TIMEOUT_MS`, перегрузка, ошибка, неверный ключ, непригодный ответ) — тоже `201`: `reply.source = 'fallback'`, текст из справочного центра с пометкой, что это не AI. `fallbackReason` ∈ `TIMEOUT`, `RATE_LIMITED`, `AUTH`, `BAD_REQUEST`, `UNAVAILABLE`, `INVALID_RESPONSE`, `CIRCUIT_OPEN`, `QUOTA_EXHAUSTED`.
  - `QUOTA_EXHAUSTED` — у провайдера закончилась бесплатная суточная квота (429 «per day / TPD / RPD / quota»). Пользователю так и сказано; вызовы приостанавливаются до `Retry-After` (от 5 минут до 1 часа). На платный тариф VeltriX не переключается.
  - Такой ответ не расходует лимит AI и не попадает в историю для провайдера.
  - Перегрузка, 5xx, сетевые ошибки и 429 с коротким `Retry-After` повторяются `AI_MAX_RETRIES` раз в пределах `AI_TIMEOUT_MS`.
  - После 3 сбоев провайдера подряд вызовы приостанавливаются на 1 минуту, после отказа в ключе (401/403) или в модели (404) — на 5 минут (`CIRCUIT_OPEN`, `degraded: true`). Ответ 400/413/422 на конкретный запрос и непригодный по содержанию ответ паузу не включают: один пользователь не может отключить AI для всех.
- **Передача человеку.** Только для `support`: `reply.escalate = true`, если AI предложил обращение, пользователь просит сотрудника или AI не ответил. Приложение показывает кнопку «Создать обращение в поддержку».
- **Без провайдера** — `503 AI_UNAVAILABLE` (`reason: NOT_CONFIGURED`), ничего не сохраняется.
- **AI выключен администратором** (флаг `ai`) — `403 FEATURE_DISABLED`, провайдер не вызывается, ничего не сохраняется.
- **Лимиты** — `429 AI_LIMIT_REACHED` с `details.limit` и `retryAfterMs`:
  - `USER_DAILY` — `AI_USER_DAILY_REQUESTS` или `AI_USER_DAILY_TOKENS` в сутки UTC;
  - `GLOBAL_DAILY` — `AI_GLOBAL_DAILY_TOKENS` на сервер;
  - `USER_RATE` — `AI_USER_REQUESTS_PER_MIN`;
  - `USER_BUSY` — предыдущий вопрос пользователя ещё обрабатывается;
  - `SERVER_BUSY` — одновременно идут `AI_MAX_CONCURRENT` запросов.

## Поддержка


### `POST /v1/ai/messages/{id}/feedback` 🔒
`{ rating: "up" | "down" | "none" }` — оценка ответа AI владельцем диалога (`none` снимает оценку) → `{ messageId, feedback }`. Только ответы (`role: "assistant"`); у сообщений в ответах API поле `feedback: "up" | "down" | null`. Чужое или несуществующее сообщение — `404`, вопрос пользователя — `400`. Итоги оценок — в `GET /v1/ops/ai` → `feedback`.
### `GET /v1/support/status` 🔒
`{ ticketsEnabled: true, operatorConnected, email, aiAvailable, helpCenter: true }`. Обращения принимаются всегда (Phase 9). `operatorConnected: false` — не задан `SUPPORT_WEBHOOK_URL`, оператора нет: обращения сохраняются со статусом «ожидает обработки», приложение так и пишет, живую поддержку не изображает.

### `GET /v1/support/articles`
`?q=` → `{ articles: [{ id, title, category, excerpt }] }` (поиск по основам слов, без входа).

### `GET /v1/support/articles/{id}`
`{ article: { id, title, category, tags, body } }`.

### `POST /v1/support/classify` 🔒
`{ text (1–4000) }` → `{ category, label }`: категория обращения по ключевым словам (без вызова AI и без затрат): `bug` — сбои и ошибки, `account` — вход, пароль, почта, `trading` — заявки, счёт, комиссии, `market_data` — цены, графики, стакан, иначе `other`. Форма обращения подставляет её, пользователь может выбрать другую.

### `GET /v1/support/tickets` 🔒
`{ tickets }` пользователя.

### `POST /v1/support/tickets` 🔒
`{ category?: "account" | "trading" | "market_data" | "bug" | "other", subject (3–120), message (10–4000) }` → `201 { ticket }`. Без `category` категория определяется на сервере по тексту (как в `POST /v1/support/classify`). Обращение сохраняется и, если подключён оператор, пересылается JSON-запросом на `SUPPORT_WEBHOOK_URL` (с почтой пользователя для ответа); управляющие и невидимые символы из темы и текста удаляются. Статусы: `forwarded` — доставлено; `pending` — пересылка не удалась, повтор с растущей паузой (5 мин, 10 мин, … до 6 ч); `failed` — helpdesk отклонил обращение (ответ 4xx, кроме 408 и 429) или 8 попыток не удались: приложение предлагает написать на `email`. Без вебхука обращение остаётся `pending` («ожидает обработки») и будет передано, когда оператор подключится. Не больше 10 обращений в сутки (`429 LIMIT_REACHED`).

## Мониторинг для оператора

Без `OPS_TOKEN` и `OPS_READONLY_TOKEN` в настройках сервера этих маршрутов нет (`404`). Заголовок `Authorization: Bearer <токен>`; неверный токен — `401`, попытки пишутся в журнал аудита. Сеанс пользователя здесь не подходит. Две роли: `OPS_TOKEN` — полный доступ; `OPS_READONLY_TOKEN` — только чтение (для панелей и алертов). Маршрут, который тратит деньги (`POST /v1/ops/ai/probe`), доступен только полному токену: токен только для чтения получает `403` с кодом `UNAUTHORIZED`, а если `OPS_TOKEN` не задан, такого маршрута нет (`404`).

### `GET /v1/ops/ai`
Состояние AI-провайдера и расход: `{ provider, model, health: { state, pausedUntil, consecutiveFailures, lastSuccessAt, lastFailureAt, lastFailureKind }, inFlight, limits, budgetToday, today, last7Days }`. `state`: `ok` | `degraded` (были сбои подряд) | `paused` (вызовы приостановлены) | `not_configured`. В `today` и `last7Days`: вызовы провайдера, ответы AI, ответы из справки, токены, средняя задержка, сбои по видам и `costUsd` (если заданы `AI_PRICE_*`, иначе `null`).

### `POST /v1/ops/ai/probe`
Один маленький настоящий запрос к провайдеру: `{ ok, ms, model, inputTokens, outputTokens, requestId, error, sample }`. Не чаще раза в 30 с. Учитывается в статистике и общем бюджете.

## Панель администратора (финальный релиз)

Доступ — только по ролям, с включённым двухфакторным входом и сессией, подтверждённой TOTP или passkey. После изменения MFA для административных действий нужен новый вход. Права проверяются сервером на каждом запросе; интерфейс прав не даёт. Пользователь без роли получает `404` (панель ему не видна), сотрудник без двухфакторного входа — `403 MFA_SETUP_REQUIRED`, сотрудник без нужного права или подтверждённой сессии — `403 FORBIDDEN` (для сессии: `details.reason = STRONG_AUTH_REQUIRED`). Каждый отказ и каждое действие пишутся в журнал безопасности.

| Роль | Права |
|---|---|
| `support` | обзор, пользователи (почта скрыта), обращения: чтение и смена хода и приоритета |
| `moderator` | обзор, пользователи (почта скрыта), модерация сообщества |
| `admin` | всё, включая роли, приостановку аккаунтов, завершение сеансов, флаги, режим обслуживания и журнал безопасности |

Первый администратор назначается настройкой `ADMIN_EMAILS` (при старте и при регистрации такого аккаунта). Последнего администратора снять нельзя; себя приостановить нельзя. Критические действия требуют в теле `password` (повторная проверка с блокировкой подбора). Приостановка обратима: данные остаются, вход и все сеансы закрываются.

### `GET /v1/admin/me` 🔒
`AdminMeView`: роли и права текущего сотрудника.

### `GET /v1/admin/overview` 🔒
`AdminOverview`: пользователи (всего, новые за сутки, приостановленные, с двухфакторным входом), активные сеансы, открытые заявки и сделки за сутки, открытые и срочные обращения, неудачные входы и отказы сотрудникам за сутки, состояние рынков, источников цен, сверки книг, AI и флагов.

### `GET /v1/admin/users` 🔒
`?q=` — начало почты или точный id, `?limit=` (до 200). `{ items: AdminUserView[] }`; почта скрыта, если у роли нет права `users.email`.

### `GET /v1/admin/users/{id}` 🔒
`AdminUserView` с числом сеансов, открытых заявок и обращений.

### `POST /v1/admin/users/{id}/suspend` 🔒
Право `users.suspend`. Тело `{ password, reason }`. Приостанавливает аккаунт (обратимо): вход отвечает `403 ACCOUNT_SUSPENDED`, сеансы завершаются.

### `POST /v1/admin/users/{id}/restore` 🔒
Право `users.suspend`. Тело `{ password }`. Возвращает возможность входа.

### `POST /v1/admin/users/{id}/sessions/revoke` 🔒
Право `users.sessions`. Тело `{ password }`. Завершает все сеансы пользователя: `{ ended }`.

### `PATCH /v1/admin/users/{id}/roles` 🔒
Право `roles.manage`. Тело `{ roles: ["support" | "moderator" | "admin"], password }` — новый полный набор ролей.

### `GET /v1/admin/flags` 🔒
`{ items: FeatureFlagView[] }`: `maintenance`, `registration`, `community`, `futures`, `ai`.

### `PATCH /v1/admin/flags/{id}` 🔒
Право `flags.manage`. Тело `{ enabled, password }`. `maintenance: true` — новые заявки, сброс счёта и регистрация отвечают `503 MAINTENANCE`; просмотр, вход и отмена заявок работают. Состояние видно всем в `GET /v1/config` → `features`.

### `GET /v1/admin/tickets` 🔒
Право `tickets.read`. `?progress=open|in_progress|resolved`, `?limit=`. Сначала срочные. `{ items: AdminTicketView[] }`.

### `PATCH /v1/admin/tickets/{id}` 🔒
Право `tickets.update`. Тело `{ progress?, priority? }` (`low` · `normal` · `high` · `urgent`).

### `GET /v1/admin/security-events` 🔒
Право `security.read`. `?event=`, `?limit=` (до 500). Журнал безопасности: события без паролей, кодов и адресов почты; IP — только ключевыми хешами.

### Комплаенс (готовность к KYC/AML)

> Это **готовность**, а не разрешение: лицензии, договора с поставщиком проверки личности и одобрения регулятора нет. По умолчанию любое действие с реальными средствами отклоняется (`COMPLIANCE_LIVE_ENABLED=false`, поставщики не подключены). Подробности и ограничения — `docs/legal/COMPLIANCE-ARCHITECTURE.md`.

Маршруты пользователя работают **только с его собственными записями** (в пути нет чужого идентификатора). Ошибки — обычные: `401 UNAUTHORIZED`, `400 INVALID_REQUEST` (лишние поля отклоняются; страна и возраст со стороны клиента не принимаются), `409 INVALID_REQUEST` с `details.reason` (`ComplianceErrorReason`), `503 FEATURE_DISABLED` (`KYC_PROVIDER_NOT_CONFIGURED`: поставщик не подключён).

| Маршрут | Назначение |
|---|---|
| 🔒 `GET /v1/compliance/status` | `ComplianceStatusView`: статус проверки (`NOT_STARTED` · `PENDING` · `APPROVED` · `REJECTED` · `EXPIRED`), уровень, документы и по каждому действию (`live.link_account`, `live.trade_spot`, `live.trade_derivatives`) — разрешено ли и почему нет. Причины, связанные с AML, пользователю не раскрываются: он видит только `ACCOUNT_UNDER_REVIEW`. |
| 🔒 `POST /v1/compliance/kyc/start` | Тело `{ level: "L1" \| "L2" }`. `201 { status: "PENDING", redirectUrl, expiresAt }`; повторный запуск при ожидании или одобрении — `409`. |
| 🔒 `GET /v1/compliance/documents` | `{ items: ComplianceDocumentView[] }`: условия, конфиденциальность, раскрытие рисков, риски деривативов — версия, принят ли именно этот номер версии. `legalReviewed: false` — текст не утверждён юристом. |
| 🔒 `POST /v1/compliance/consents` | Тело `{ documents: [{ key, version }] }`. Принять можно только **текущую** версию (`409 VERSION_MISMATCH` с `details.currentVersion`). Записываются версия, время и ключевой хеш IP. Смена версии требует нового принятия. |
| 🔒 `GET /v1/compliance/me/export` | Выгрузка всех комплаенс-записей пользователя (без имён сотрудников и внутренних ссылок поставщика). |
| 🔒 `POST /v1/compliance/me/erasure-request` | Тело `{ password }`. Удаляет записи, у которых истёк срок хранения; остальные остаются до его конца (`retained`, `holds`); при открытом деле хранится всё. Удаление аккаунта запускает то же самое. |
| `POST /v1/compliance/webhooks/kyc` | Вебхук поставщика: без сеанса, подлинность — подпись `t=<секунды>,v1=<HMAC-SHA256 от "t.тело">` по **исходным байтам** тела. Старше `COMPLIANCE_WEBHOOK_TOLERANCE_SECONDS` — `400` (`STALE_TIMESTAMP`); неверная подпись — `401`; повтор того же `eventId` — `200 { duplicate: true }` без изменений; запрещённый переход — `409` (`ILLEGAL_TRANSITION`). Без подключённого поставщика всегда `401`. |

Маршруты сотрудников: право `compliance` (роль `admin`), двухфакторный вход обязателен, как для остальной панели; чужим и пользователям без роли отвечают `404`, ролям без права — `403 FORBIDDEN`. Решение требует пароль ещё раз и пишется в журнал безопасности и в журнал решений.

| Маршрут | Назначение |
|---|---|
| 🔒 `GET /v1/admin/compliance/cases` | `?status=OPEN` · `CLEARED` · `CONFIRMED`, `?kind=SANCTIONS_REVIEW` · `MONITORING_ALERT` · `MANUAL_REVIEW`, `?limit=`, `?before=`. Очередь, новые сверху: `{ items: ComplianceCaseView[], nextCursor }`. |
| 🔒 `GET /v1/admin/compliance/cases/{id}` | Дело и сводка по пользователю: статус проверки, уровень, страна, проверка по спискам, прежние решения (адреса почты нет). |
| 🔒 `POST /v1/admin/compliance/cases/{id}/decision` | Тело `{ decision: "approve" \| "reject", reasonCode: ComplianceDecisionReasonCode, password }`. `approve` — опасение снято; `reject` — подтверждено, аккаунт ограничен. Причина — только код (свободный текст не принимается). Своё дело решать нельзя (`403`, `SELF_REVIEW`), решённое — `409`. |
| 🔒 `POST /v1/admin/compliance/users/{id}/cases` | Тело `{ reasonCode }`. Открывает дело `MANUAL_REVIEW`: пока оно открыто, действия с реальными средствами отклоняются; одобрение снимает ограничение. |

### `GET /v1/ops/reconciliation`
Phase 12. Только с `OPS_TOKEN` (как остальные `/v1/ops/*`). Полная сверка внутреннего учёта DEMO: отдаёт `ReconciliationReport`.

Каждая проводка пользователя имеет равную встречную проводку на системном счёте (`ISSUANCE` — выданные DEMO-средства, `RESERVED` — резервы открытых заявок, `MARKET` — имитируемая биржевая сторона сделок, `SPREAD` — спред VeltriX, `FEES` — комиссии). Сверка проверяет по каждому активу:

- `difference` = свободные балансы всех пользователей + все системные счета — должно быть `0`;
- `reservedDifference` = счёт `RESERVED` − сумма резервов открытых заявок — должно быть `0`;
- `systemMismatches` — системные счета, чей остаток не равен сумме их проводок;
- `users` — сколько пользователей проверено, у скольких баланс не равен сумме их проводок, сколько отрицательных остатков;
- `totals` — собранные комиссии и спред, DEMO-средства в обращении.

В ответе нет персональных данных; в `examples` — только внутренние идентификаторы. Сверка ничего не исправляет: расхождение пишется в журнал (`accounting.mismatch`) и требует разбора человеком. Та же сверка идёт по расписанию (`RECONCILE_INTERVAL_MS`), проверяя глобальные равенства и очередные `RECONCILE_SAMPLE_USERS` пользователей.

### `GET /v1/ops/audit`
`?limit=1..1000&event=auth.login` → `{ items }`: события безопасности (регистрация, входы и неудачи, неверные пароли при смене пароля и удалении, завершение сеансов, выход, смена пароля, отправка и проверка кода, удаление аккаунта, DEMO-заявки и их отмена, сброс демо-счёта, подозрительный трафик `security.suspicious`, попытки AI без подтверждения, доступ к мониторингу). Без почты и содержимого; IP — только ключевой хеш. Хранится 90 дней.

### `GET /v1/ops/metrics`
Метрики в текстовом формате Prometheus (`text/plain; version=0.0.4`): запросы по группам маршрутов и классам статусов, гистограммы задержки, процесс (память, задержка цикла событий), база (доступность, время отклика, размер файла и WAL), число аккаунтов, сеансов, открытых заявок, статус рынка по парам, WebSocket-клиенты, срабатывания монитора подозрительного трафика, уведомления об авариях, время последней копии. Подходит токен только для чтения; обращения не пишутся в журнал аудита (их считают сами метрики).

### `GET /v1/ops/integrity`
Проверка целостности учёта (только чтение, достаточно `OPS_READONLY_TOKEN`): `{ ok, checkedAccounts, violations: [{ check, userId, asset, detail }], truncated, durationMs }`. Проверки: `PRAGMA integrity_check` и `foreign_key_check`; сумма проводок леджера = свободный баланс; заблокированные средства = резервы открытых ордеров; нет отрицательных сумм; суммы читаются как числа; у открытого ордера нет финального статуса. В отчёте нет e-mail. Та же проверка идёт при старте и раз в 6 часов; при нарушении оператору уходит критичное уведомление `integrity` (см. `INCIDENT_WEBHOOK_URL`).

В локальном sandbox та же проверка сверяет независимый спот. Сверяются журнал и проекции, резервы и открытые заявки, счёт комиссий и суммы сборов в исполнениях.

## WebSocket `/ws` (публичный, только чтение)

Подключение: `ws://host:port/ws` (за HTTPS — `wss://`). Браузерные страницы — только с `Origin` из `WS_ALLOWED_ORIGINS` (если список задан); у мобильных приложений `Origin` нет. Ограничения: `WS_MAX_CLIENTS`, `WS_MAX_CONNECTIONS_PER_IP`, размер сообщения, частота сообщений, 20 подписок на соединение. Торговать через WebSocket нельзя.

**Клиент → сервер** (`symbol` необязателен, по умолчанию `defaultSymbol`):

| Сообщение | Действие |
|---|---|
| `{"op":"subscribe","channel":"quote","symbol":"BTCUSDT"}` | котировки пары |
| `{"op":"subscribe","channel":"orderbook","symbol":"ETHUSDT","depth":10}` | стакан, `depth` 1…`WS_MAX_BOOK_DEPTH` |
| `{"op":"subscribe","channel":"spot_market","symbol":"BTCUSDT"}` | собственный стакан и события спота в sandbox. Символ обязателен |
| `{"op":"unsubscribe","channel":"quote","symbol":"BTCUSDT"}` | отписка |
| `{"op":"ping"}` | проверка связи |

**Сервер → клиент**

| Тип | Когда |
|---|---|
| `hello` | сразу после подключения: `protocol: 2`, `symbols`, `defaultSymbol` |
| `status` | после подключения (по каждой паре) и при смене статуса рынка пары |
| `subscribed` / `unsubscribed` | подтверждение подписки (с `symbol`) |
| `quote` | котировка пары, не чаще `WS_BROADCAST_INTERVAL_MS`; `seq` растёт |
| `orderbook` | стакан пары |
| `spot_market_snapshot` | снимок независимого стакана при подписке |
| `spot_market_book` | актуальные уровни независимого стакана после изменения |
| `spot_market_event` | подтверждённая сделка или событие изменения независимого стакана |
| `unavailable` | данным пары нельзя доверять (`reason`, `market`): скрыть цены и заблокировать торговлю |
| `pong` | ответ на `ping` |
| `error` | ошибка клиента: `INVALID_JSON`, `INVALID_MESSAGE`, `UNKNOWN_OPERATION`, `UNKNOWN_SYMBOL`, `INVALID_DEPTH`, `TOO_MANY_SUBSCRIPTIONS`, `RATE_LIMITED` |

Правила: устаревшие данные никогда не транслируются — при устаревании подписчики получают `unavailable`; после 5 ошибочных сообщений соединение закрывается с кодом 1008; медленные клиенты отключаются, когда очередь превышает `WS_MAX_BUFFERED_BYTES`.

Для `spot_market` сервер передаёт свежие уровни стакана после событий `book`. При переподключении или пропуске последовательности повторите подписку. Подробности в [контракте независимой биржи](../../docs/exchange/INDEPENDENT-API-V1.md).

## LIVE-торговля через биржу-партнёра 🔒 (по умолчанию закрыта)

Архитектура — `docs/live/LIVE-ARCHITECTURE.md`, ворота — `docs/live/RELEASE-GATES.md`. Ответы: `{ "ok": true, "data": { "mode": "LIVE", … } }`. Все суммы — как их сообщила биржа (`source: "venue-reported"`) со временем получения. Типы LIVE отдельные от DEMO (`src/live-trading/types.ts`), таблицы — `live_*`.

**Ворота на каждом запросе.** Глобальные: `LIVE_TRADING_ENABLED=true`, подписанный файл ворот (`LIVE_GATES_FILE`), флаг `live_trading`. Пользовательские: привязанный аккаунт биржи, 2FA или passkey, разрешение комплаенса для действия (`live.link_account`, `live.trade_spot`, `live.trade_derivatives`; по умолчанию — отказ). Закрыто → `403 LIVE_TRADING_CLOSED`, `details.reasons: [{ code, gate?, compliance? }]`, где `code`: `LIVE_ENV_DISABLED`, `GATES_FILE_MISSING`, `GATES_FILE_INVALID`, `GATES_FILE_HASH_MISMATCH`, `GATES_PUBLIC_KEY_MISSING`, `GATES_SIGNATURE_MISSING`, `GATES_SIGNATURE_INVALID` (файл ворот подписывается отдельной подписью Ed25519, ключ — `LIVE_GATES_PUBLIC_KEY`), `GATES_ENV_MISMATCH`, `GATE_NOT_PASSED` (с `gate`), `FLAG_LIVE_TRADING_OFF`, `ACCOUNT_NOT_LINKED`, `STRONG_AUTH_REQUIRED` (сам этот сеанс должен быть открыт со вторым фактором — кодом 2FA или passkey; одного подключённого 2FA мало), `COMPLIANCE_DENIED` (с публичными причинами комплаенса, например `KYC_NOT_STARTED`, `JURISDICTION_NOT_ALLOWED`, `ACCOUNT_UNDER_REVIEW`). В биржу при этом ничего не отправляется. Исключения без релизных ворот — `GET /v1/live/status`, `DELETE /v1/live/links/{id}` (ничего не отправляют в биржу) и отмена уже существующих своих заявок (`POST /v1/live/orders/{id}/cancel`, `POST /v1/live/links/{id}/cancel-all`): она снижает риск и работает и после выключения флага `live_trading` («аварийный выключатель») или закрытия пользовательских ворот; в биржу отмена уходит, только пока LIVE включён в окружении и файл ворот действителен. Создание и изменение заявок при закрытых воротах невозможны.

### `GET /v1/live/status` 🔒
Какие ворота закрыты (глобальные, шесть релизных, пользовательские), привязка без секретов, доступность способов привязки. `{ open, global: { open, reasons, releaseGates }, user: { open, reasons }, link, access, custody }`.

### `GET /v1/live/links` 🔒
Привязки пользователя: `{ items: [{ linkId, venue, venueEnv, method, keyHint, canTrade, permissions, status, createdAt, validatedAt, unlinkedAt }] }`. Ключ и секрет не возвращаются никогда.

### `POST /v1/live/links` 🔒
Тело `{ apiKey, apiSecret, password }` (сеанс со вторым фактором и пароль заново). Без `SERVER_SECRET` привязка отклоняется (`403 LIVE_NOT_AVAILABLE`, `details.reason: SERVER_SECRET_REQUIRED`). Сервер спрашивает биржу `GET /v5/user/query-api` и отклоняет ключ (`422 VENUE_KEY_REJECTED`, `details.problems`): `WITHDRAW_OR_TRANSFER_PERMISSION` (любое право группы Wallet), `FORBIDDEN_PERMISSION` (права вне торговли), `NO_IP_RESTRICTION` (нет привязки к IP или `*`), `NOT_UNIFIED_ACCOUNT`, `KEY_MISMATCH`. Секрет хранится только зашифрованным (AES-256-GCM, `SERVER_SECRET`), в журнал не пишется. `201 { link }`.

### `DELETE /v1/live/links/{id}` 🔒
Тело `{ password }`; сеанс со вторым фактором. Отвязка: зашифрованный секрет стирается, поток событий останавливается. Работает и при закрытых воротах. Пока у привязки есть незавершённые заявки — `409 LIVE_OPEN_ORDERS` (`details.orders`): сначала `POST /v1/live/links/{id}/cancel-all`. Чужая или неизвестная привязка — `404`.

### `POST /v1/live/links/{id}/cancel-all` 🔒
Отменяет все незавершённые заявки этой привязки (через её же ключ): `{ results: [{ orderId, state, error }] }`.

### `GET /v1/live/oauth/authorize` 🔒
Broker OAuth Bybit. Без одобренного Bybit приложения (`LIVE_BROKER_OAUTH_*`) — `403 LIVE_NOT_AVAILABLE`. Иначе `{ url, expiresAt }` (одноразовый `state`, 10 минут).

### `POST /v1/live/oauth/callback` 🔒
Тело `{ code, state }`. Полученный ключ проходит ту же проверку, что и в `POST /v1/live/links`.

### `GET /v1/live/balances` 🔒
Балансы Unified Trading Account, прочитанные у биржи сейчас (`{ items, stale, error }`; при сбое биржи — последняя копия с `stale: true`).

### `GET /v1/live/positions` 🔒
Позиции деривативов (только если деривативы включены дважды: `LIVE_DERIVATIVES_ENABLED` и флаг `live_derivatives`). У спота позиций нет.

### `GET /v1/live/orders` 🔒
Заявки пользователя из журнала VeltriX, новые сначала: `?limit=` (до 200), `?before=<createdAt>`. `{ items, nextBefore }`.

### `POST /v1/live/orders` 🔒
Тело `{ idempotencyKey, category?, symbol, side, type, qty, price?, timeInForce? }`: `category` `spot` (по умолчанию) или `linear`, `type` `MARKET` | `LIMIT`, `timeInForce` `GTC` | `IOC` | `FOK` | `POST_ONLY`. Проверки до отправки: правила инструмента биржи, `LIVE_ALLOWED_SYMBOLS`, свежая опорная цена (нет — `RISK_LIMIT` с `PRICE_REFERENCE`; стоимость = количество × max(цена заявки, опорная цена), для MARKET — опорная цена с запасом), лимиты `LIVE_MAX_ORDER_NOTIONAL`, `LIVE_MAX_DAILY_NOTIONAL_PER_USER`, `LIVE_MAX_DAILY_NOTIONAL_GLOBAL` (`422 RISK_LIMIT`, `details.limit`). Один `idempotencyKey` — ровно одна заявка у биржи: повтор с теми же полями — `200 { replayed: true }`, с другими — `409 IDEMPOTENCY_CONFLICT`. Ответ `201` (`ACKED` или `REJECTED`) или `202` (`UNKNOWN`: исход неизвестен — таймаут, 5xx, нераспознанный ответ или код биржи вне проверенного списка отказов; сервер выясняет исход запросом по `orderLinkId`, повторно заявку не отправляет, резерв лимита сохраняется). Окно ограничения частоты этого аккаунта — `429 RATE_LIMITED`, заявка не создаётся и не отправляется. Состояния: `CREATED` → `SENT` → `ACKED` | `REJECTED` | `UNKNOWN` → `PARTIALLY_FILLED` → `FILLED` | `CANCELLED`.
Пока у ордера того же аккаунта по тому же символу неизвестен исход (`SENT`/`UNKNOWN`), новый ордер с другим `idempotencyKey` не отправляется: `409 ORDER_OUTCOME_PENDING` — иначе он мог бы исполниться вторым, если первый дошёл до биржи. Повтор с тем же ключом отвечает первым результатом. Ордер, закрытый как `VENUE_NO_RECORD`, продолжает учитываться в дневном лимите.

### `GET /v1/live/orders/{id}` 🔒
`{ order, events, executions }`: заявка, её журнал переходов (только добавление) и исполнения биржи (комиссии — по данным биржи). Чужая — `404`.

### `PATCH /v1/live/orders/{id}` 🔒
Изменение открытой LIMIT-заявки: `{ qty?, price? }`.

### `POST /v1/live/orders/{id}/cancel` 🔒
Отмена своей существующей заявки (ключом той привязки, через которую она отправлена). Ответ биржи асинхронный: сервер читает фактическое состояние.

### `GET /v1/live/executions` 🔒
Исполнения пользователя (`?limit=` до 500), без повторов (ключ — `execId` биржи).

### `GET /v1/admin/live/flags` 🔒
Право `overview.read`. Флаги `live_trading` и `live_derivatives` (по умолчанию выключены; в общий список `GET /v1/admin/flags` не входят).

### `PATCH /v1/admin/live/flags/{id}` 🔒
Право `flags.manage`, сеанс, открытый со вторым фактором, тело `{ enabled, password }` (пароль заново), запись `admin.flag_changed` в журнал. Флаг — лишь одни из ворот.

### `GET /v1/admin/live/reconciliation` 🔒
Право `finance.read` (есть только у роли `admin`: расхождения — финансовые записи пользователей). Открытые расхождения журнала VeltriX и биржи (`issues`) и состояние адаптера (`venue`: часы, лимиты, последняя ошибка). Расхождения не исправляются автоматически.

## Коды ошибок

| Код | HTTP | Значение |
|---|---|---|
| `INVALID_REQUEST` | 400 | неверный запрос, поле или параметр (`details.problems`) |
| `INVALID_QUANTITY` | 400 | количество не строка-десятичная, ≤ 0, не кратно шагу или меньше минимума |
| `INVALID_PRICE` | 400 | `limitPrice` нет, не строка-десятичная, ≤ 0, не кратна шагу цены или дальше допустимой полосы |
| `ORDER_NOT_OPEN` | 409 | отмена уже исполненной или отклонённой заявки |
| `UNKNOWN_SYMBOL` | 400 | пары нет в `pairs` |
| `WEAK_PASSWORD` | 400 | пароль не проходит правила |
| `UNAUTHORIZED` | 401 | нет сеанса, он истёк или завершён |
| `INVALID_CREDENTIALS` | 401 | неверная почта или пароль |
| `VERIFICATION_CODE_INVALID` | 400 | неверный код подтверждения почты (`details.attemptsLeft`) |
| `VERIFICATION_CODE_EXPIRED` | 400 | кода нет, он истёк или попытки исчерпаны — нужен новый |
| `EMAIL_NOT_VERIFIED` | 403 | AI доступен после подтверждения почты |
| `NOT_FOUND` | 404 | нет такого маршрута или объекта (в том числе чужого) |
| `METHOD_NOT_ALLOWED` | 405 | метод не поддерживается (`Allow`) |
| `EMAIL_TAKEN` | 409 | почта уже зарегистрирована |
| `IDEMPOTENCY_CONFLICT` | 409 | `clientOrderId` уже использован с другими параметрами |
| `ORDER_OUTCOME_PENDING` | 409 | LIVE: у ордера этого аккаунта по этому символу неизвестен исход (отправлен, ответа нет); новый ордер не отправлен до выяснения (`details.orderId`) |
| `LIMIT_REACHED` | 409 / 429 | достигнут лимит оповещений или обращений |
| `PAYLOAD_TOO_LARGE` | 413 | тело больше `API_BODY_LIMIT_BYTES` |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | тело не `application/json` |
| `RATE_LIMITED` | 429 | слишком много запросов или попыток входа (`Retry-After`) |
| `AI_LIMIT_REACHED` | 429 | исчерпан лимит AI |
| `MARKET_DATA_UNAVAILABLE` | 503 | данные биржи не `live`; заявка не принята |
| `QUOTE_UNAVAILABLE` | 503 | котировки сейчас нет (`details.reason`) |
| `UPSTREAM_UNAVAILABLE` | 503 | CoinGecko недоступен и подходящих сохранённых данных нет |
| `AI_UNAVAILABLE` | 503 | AI не подключён или провайдер не ответил |
| `FEATURE_DISABLED` | 503 / 409 | функция не настроена на сервере (обращения без вебхука; подтверждение почты выключено) |
| `INTERNAL_ERROR` | 500 | внутренняя ошибка; подробности только в журнале сервера |
| `LIVE_TRADING_CLOSED` | 403 | LIVE: закрыты ворота (`details.reasons`); в биржу ничего не отправлено |
| `LIVE_NOT_AVAILABLE` | 403 | LIVE: функция есть только как интерфейс (Broker OAuth без одобрения Bybit) |
| `RISK_LIMIT` | 422 | LIVE: заявка не прошла лимит риска (`details.limit`) и не отправлена |
| `LIVE_OPEN_ORDERS` | 409 | LIVE: у привязки есть незавершённые заявки (`details.orders`) |
| `VENUE_KEY_REJECTED` | 422 | LIVE: ключ нельзя привязать (`details.problems`) |
| `VENUE_REJECTED` | 422 | LIVE: биржа отказала (`details.venueKind`, `details.retCode`) |
| `VENUE_UNAVAILABLE` | 502 | LIVE: биржа не ответила пригодно (таймаут, 5xx, неверный ответ) |
| `VENUE_UNAVAILABLE_REGION` | 503 | LIVE: биржа отказывает серверу по региону (HTTP 403); обхода нет |

### Причины (`error.details.reason`)

Код `INVALID_REQUEST` (400/409) и `FORBIDDEN` (403) уточняются полем `details.reason`; клиент может переключаться по нему.

| Причина | HTTP | Значение |
|---|---|---|
| `PROFILE_REQUIRED` | 409 | сначала нужен профиль сообщества: `POST /v1/community/profile` |
| `NAME_TAKEN` | 409 | публичное имя занято |
| `NAME_RESERVED` | 400 | имя зарезервировано (так называют себя сотрудники) |
| `DUPLICATE_CONTENT` | 409 | такой текст за сутки уже публиковался |
| `ALREADY_REPORTED` | 409 | жалоба на эту цель уже подана |
| `ALREADY_RESOLVED` | 409 | жалоба уже рассмотрена |
| `SELF`, `STAFF` | 409 | модерация: нельзя ограничить себя или сотрудника |
| `MUTED` | 403 | модератор временно ограничил публикации (`mutedUntil`) |
| `NEW_ACCOUNT` | 403 | новый аккаунт ещё не может публиковать (`opensAt`) |
| `NOT_OWNER` | 403 | чужая публикация или комментарий |
| `TOO_MANY_LINKS`, `RULES_PROFIT_PROMISE`, `RULES_SIGNALS`, `RULES_SOLICITATION` | 400 | нарушены правила текста |
| `DAILY_LIMIT`, `RATE_LIMITED` | 429 | лимиты сообщества |

Причины комплаенса (`VERSION_MISMATCH`, `SELF_REVIEW`, …) — в разделе «Комплаенс».

Ответы без тела JSON — когда запрос не дошёл до API:

- `408 Request Timeout` — запрос или его заголовки не пришли целиком за `API_REQUEST_TIMEOUT_MS` (не больше 10 с для заголовков). Сюда же относится соединение, которое клиент открыл заранее и не использовал. Браузеры и OkHttp (Android) в этом случае сами повторяют запрос на новом соединении.
- `400 Bad Request` — данные не являются HTTP-запросом.
- `431 Request Header Fields Too Large` — заголовки больше 16 КБ.

После такого ответа соединение закрывается.

## Сообщество 🔒 (флаг `community`; подробно: `docs/final/COMMUNITY.md`)

Маршруты `/v1/community/*` описаны в `docs/final/COMMUNITY.md` (они собраны в модуле `community-routes.ts`). При выключенном флаге все отвечают `403 FEATURE_DISABLED`.

Все маршруты ниже требуют сеанса и включённого флага `community`; ошибки — обычные (`details.reason` перечислены в разделе «Коды ошибок» → «Причины»).

### `GET /v1/community/rules` 🔒
Фиксированные правила, версия и лимиты длины.

### `GET /v1/community/me` 🔒
Свой профиль (или `null`), мут и время, когда откроются публикации нового аккаунта.

### `POST /v1/community/profile` 🔒
Тело `{ displayName, bio? }`: создать или изменить профиль; имя уникально (`409`, `reason: NAME_TAKEN`).

### `GET /v1/community/profiles/{id}` 🔒
Публичный вид профиля `mbr_…`: имя, о себе, дата, число публикаций; почты и id аккаунта нет.

### `GET /v1/community/posts` 🔒
Лента: `?limit=` ≤ 50, `?before=`, `?author=mbr_…`.

### `POST /v1/community/posts` 🔒
Тело `{ text }` (≤ 2000 символов): `201` с публикацией.

### `GET /v1/community/posts/{id}` 🔒
Одна публикация; скрытая, удалённая и несуществующая — одинаковый `404`.

### `PATCH /v1/community/posts/{id}` 🔒
Тело `{ text }`: правка своей публикации (чужая — `403`, `reason: NOT_OWNER`).

### `DELETE /v1/community/posts/{id}` 🔒
Мягкое удаление своей публикации.

### `GET /v1/community/posts/{id}/comments` 🔒
Комментарии: `?limit=` ≤ 100, `?after=`.

### `POST /v1/community/posts/{id}/comments` 🔒
Тело `{ text }` (≤ 1000 символов).

### `POST /v1/community/posts/{id}/reactions` 🔒
Реакция на публикацию, см. ниже.

### `POST /v1/community/comments/{id}/reactions` 🔒
Реакция на комментарий, см. ниже.

### `PATCH /v1/community/comments/{id}` 🔒
Тело `{ text }`: правка своего комментария.

### `DELETE /v1/community/comments/{id}` 🔒
Удаление своего комментария.

### `POST /v1/community/reports` 🔒
Тело `{ targetType: "post" | "comment" | "profile", targetId, reason, details? }`; одна жалоба на цель (`409`, `reason: ALREADY_REPORTED`).

### `GET /v1/community/moderation/reports` 🔒
Очередь жалоб (`?status=open|resolved`); право `community.moderate`.

### `POST /v1/community/moderation/hide` 🔒
Тело `{ targetType, targetId, reason, purgeReactions? }`; право `community.moderate`.

### `POST /v1/community/moderation/restore` 🔒
Тело `{ targetType, targetId }`; право `community.moderate`.

### `POST /v1/community/moderation/mute` 🔒
Тело `{ profileId, hours: "1" | "6" | "24" | "72" | "168" | "720", reason }`; право `community.moderate`.

### `POST /v1/community/moderation/unmute` 🔒
Тело `{ profileId }`; право `community.moderate`.

### `POST /v1/community/moderation/reactions/remove` 🔒
Тело `{ profileId, reason }`: снимает все реакции участника, ответ `{ removed }`.

### `POST /v1/community/moderation/reports/{id}/resolve` 🔒
Тело `{ resolution: "actioned" | "dismissed" }`; право `community.moderate`.

**Реакции** — `POST /v1/community/posts/{id}/reactions` и `POST /v1/community/comments/{id}/reactions` (нужен сеанс). Тело `{ kind: "like" | "useful" | "question", active?: boolean }` (по умолчанию `true`; состояние, а не переключатель: повтор безвреден). Ответ `{ counts: { like, useful, question }, mine: ReactionKind[] }`. `404` для скрытого, удалённого и несуществующего; `403` с причиной `MUTED` при муте (снять свою можно); `409`, если ещё нет профиля сообщества; `429` по лимиту. Уведомлений нет. Публикации и комментарии во всех ответах содержат `reactions` в том же виде.

**Модерация** (право `community.moderate`) — `POST /v1/community/moderation/hide` принимает `purgeReactions?: boolean` (удалить реакции материала); `POST /v1/community/moderation/reactions/remove` с телом `{ profileId, reason }` удаляет все реакции участника и возвращает `{ removed }`; оба действия пишутся в журнал аудита (`admin.post_moderated`).
