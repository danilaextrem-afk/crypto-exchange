# VeltriX 1.0 — сборка и развёртывание

## 1. Что понадобится

- **Node.js 22.13 или новее** (рекомендуется актуальный 22 LTS) — для сервера и для сборки приложения. Проверка: `node -v`. Скрипты сервера сами проверяют версию.
- Сервер (VPS или облачная машина) с доменом и HTTPS — для работы приложения вне домашней сети.
- Для сборки приложения — аккаунт Expo и `eas-cli`; для iOS — аккаунт Apple Developer.

## 2. Сервер

### 2.1. Проверка и сборка

```bash
cd backend
npm install          # ставит только инструменты разработки: typescript, @types/node
npm run verify       # проверка типов, тесты, логические тесты приложения, сборка
npm run smoke:live   # доступны ли Bybit и CoinGecko с этой машины
```

`npm run verify` должен закончиться без ошибок, `npm run smoke:live` — выдать `OK` по каждой проверке. После первой установки сохраните появившийся `package-lock.json`.

### 2.2. Настройки

```bash
cp .env.example .env
```

Все переменные описаны в `backend/.env.example`. Для production важны:

| Переменная | Значение |
|---|---|
| `NODE_ENV` | `production`: включаются запреты на небезопасные настройки, сервер не стартует с ними |
| `HOST`, `PORT` | `127.0.0.1` и порт за reverse proxy |
| `TRUST_PROXY` | `true` только за вашим reverse proxy: тогда IP клиента берётся из `X-Forwarded-For` |
| `DATABASE_PATH` | путь к файлу базы на постоянном диске, например `/var/lib/veltrix/veltrix.db` |
| `PASSWORD_SCRYPT_COST` | 15 или больше (меньше в production запрещено) |
| `MARKET_DATA_MODE` | `live` (режим `simulated` в production запрещён) |
| `CORS_ALLOWED_ORIGINS` | пусто для мобильного приложения; адреса только для веб-версии |
| `WS_ALLOWED_ORIGINS` | пусто — пускаются приложения без Origin; адреса — для веб-версии |
| `COINGECKO_API_KEY`, `COINGECKO_API_PLAN`, `COINGECKO_BASE_URL` | по желанию: ключ CoinGecko снимает жёсткие лимиты бесплатного доступа |
| `AI_HISTORY_RETENTION_DAYS` | срок хранения AI-диалогов без активности (180 дней по умолчанию, 0 — без срока) |
| `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` | AI-провайдер: `anthropic` или `openai_compatible`, ключ только здесь. Варианты и остальные `AI_*` — [integration/AI-CONTRACT.md](integration/AI-CONTRACT.md#2-как-включить-настоящего-провайдера) |
| `SUPPORT_EMAIL`, `SUPPORT_WEBHOOK_URL` | адрес поддержки и приёмник обращений |

`.env` с ключами не кладите в архивы и репозитории: в `backend/.gitignore` он уже исключён.

### 2.3. Запуск

```bash
npm run build
npm run start:env    # node dist/main.js с переменными из .env
```

Сервер сам создаёт базу и применяет миграции. На `SIGTERM` и `SIGINT` он останавливается упорядоченно: прекращает приём запросов, закрывает соединения с клиентами и биржей, затем закрывает базу. Каждая демо-заявка — одна транзакция, поэтому остановка не оставляет её выполненной наполовину. Приложение после перезапуска переподключается само.

Пример службы systemd (`/etc/systemd/system/veltrix.service`):

```ini
[Unit]
Description=VeltriX backend (DEMO trading)
After=network-online.target

[Service]
User=veltrix
WorkingDirectory=/opt/veltrix/backend
EnvironmentFile=/opt/veltrix/backend/.env
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning dist/main.js
Restart=on-failure
NoNewPrivileges=true
UMask=0077
ReadWritePaths=/var/lib/veltrix

[Install]
WantedBy=multi-user.target
```

### 2.4. HTTPS и WebSocket за nginx

Приложению нужен адрес `https://…`: Android и iOS в релизных сборках не пускают незашифрованный HTTP. WebSocket работает на том же адресе (`wss://…/ws`).

```nginx
server {
  listen 443 ssl http2;
  server_name api.example.com;
  ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;

  location /ws {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;
  }
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 32k;
  }
}
```

С таким прокси включите `TRUST_PROXY=true`.

### 2.5. Резервные копии

База — один файл SQLite в режиме WAL. Копировать файл «как есть» во время работы нельзя: рядом лежат `-wal` и `-shm`. Безопасная копия на ходу:

```bash
sqlite3 /var/lib/veltrix/veltrix.db "VACUUM INTO '/var/backups/veltrix-$(date +%F).db'"
```

Делайте копию по расписанию (cron) и храните её вне сервера. Восстановление: остановить службу, положить копию на место `DATABASE_PATH`, запустить.

### 2.6. Мониторинг

- `GET /health` — процесс жив.
- `GET /ready` — 200, когда рыночные данные по всем парам живые; иначе 503 `MARKET_DATA_UNAVAILABLE` со статусом каждой пары.
- Логи — JSON-строки в stdout (`journalctl -u veltrix`), уровень `LOG_LEVEL`. Паролей, токенов и почты в логах нет.
- С `OPS_TOKEN`: `GET /v1/ops/ai` — состояние AI-провайдера (`ok` / `degraded` / `paused`), вызовы, ответы из справки, токены, стоимость и сбои по видам за сегодня и 7 дней; `POST /v1/ops/ai/probe` — один настоящий запрос к провайдеру; `GET /v1/ops/audit` — журнал событий безопасности (90 дней). Заголовок `Authorization: Bearer <OPS_TOKEN>`. Без токена маршрутов нет.
- При 80 % от `AI_DAILY_COST_LIMIT_USD` в журнале появляется предупреждение `AI spend reached 80%`; при 100 % AI до полуночи UTC отвечает `429 GLOBAL_DAILY`.

### 2.6.1. Подтверждение почты

По умолчанию `EMAIL_VERIFICATION=required`: после регистрации на почту уходит код из 6 цифр, без него закрыт только AI. В production сервер не запустится без способа отправки писем:

- `EMAIL_PROVIDER=resend`, `EMAIL_API_KEY=<ключ resend.com>`, `EMAIL_FROM=VeltriX <no-reply@ваш-домен>` (домен подтверждается в Resend), или
- `EMAIL_PROVIDER=webhook`, `EMAIL_WEBHOOK_URL=https://…` — свой ретранслятор: принимает `POST {to, subject, text}` и отправляет письмо (например, через SMTP вашей почты).

Отправка через Resend в этой среде не проверялась (нет ключа и доступа к сервису). Перед выпуском зарегистрируйтесь в приложении на свой адрес и убедитесь, что письмо пришло и не попало в спам.

### 2.7. Масштабирование

Версия 1.0 рассчитана на **один экземпляр** сервера: база SQLite и ограничения частоты в памяти процесса. Для нескольких экземпляров нужны PostgreSQL вместо SQLite (вся работа с базой — в `backend/src/db`) и общее хранилище для ограничений частоты.

## 3. Мобильное приложение

### 3.1. Установка и проверки

```bash
cd mobile
npm ci                   # точные версии из package-lock.json (Expo 54.0.38, React Native 0.81.5)
npx tsc --noEmit         # проверка типов с настоящими React Native и Expo
npx expo lint            # ESLint: eslint-config-expo и правила react-hooks (eslint.config.js)
npx expo-doctor          # проверка проекта (2 из 18 проверок требуют доступа к api.expo.dev)
npx expo export --platform android --platform ios   # production-бандлы Hermes без нативной сборки
```

Все эти команды выполнены в среде разработки (5 ноября 2026): TypeScript и ESLint — без замечаний, expo-doctor — 16 из 18 (2 онлайн-проверки там недоступны), `expo export` — бандлы Android и iOS собраны. Нативные APK и IPA там не собирались — см. 3.3.

Клавиатура в чатах: `KeyboardAvoidingView` с `behavior="padding"` на обеих платформах и `android.softwareKeyboardLayoutMode: "resize"` в `app.json`, как рекомендует руководство Expo. Значение `pan` вместе с `padding` не используйте: поле ввода сдвинется дважды.

### 3.2. Запуск на телефоне в одной Wi-Fi сети

1. Запустите сервер так, чтобы телефон его видел. Для пробного запуска без интернета:

   ```bash
   cd backend && HOST=0.0.0.0 npm run dev:fake
   ```

   Для настоящих данных — `npm run dev` с `HOST=0.0.0.0` в `.env`.
2. Создайте `mobile/.env`:

   ```
   EXPO_PUBLIC_VELTRIX_API_URL=http://IP-компьютера:8080
   ```

3. Запустите `npx expo start` и откройте приложение в Expo Go по QR-коду.

`dev:fake` показывает в приложении полосу «Симуляция · данные рынка не настоящие». `FAKE_AI=1 npm run dev:fake` дополнительно включает локальную имитацию AI для проверки экранов чата, `FAKE_AI=down` — имитацию недоступного AI.

### 3.3. Сборка установочных файлов (EAS)

Иконка, адаптивная иконка Android (с монохромным слоем), заставка, иконка уведомлений и фавикон лежат в `mobile/assets` и подключены в `app.json`. Разрешения Android ограничены нужными: сеть и уведомления; запись звука, поверх других окон и доступ к памяти исключены (`blockedPermissions`), резервное копирование данных приложения выключено.

1. Адрес сервера задаётся переменной окружения EAS, а не в файлах проекта:

   ```bash
   npm install -g eas-cli
   eas login
   eas init                                        # привяжет проект к вашему аккаунту Expo
   eas env:create --environment preview --name EXPO_PUBLIC_VELTRIX_API_URL --value https://api.ваш-домен --visibility plaintext
   eas env:create --environment production --name EXPO_PUBLIC_VELTRIX_API_URL --value https://api.ваш-домен --visibility plaintext
   ```

   Без этой переменной приложение честно покажет «Сервер не настроен». Секретов в приложении нет: ключи AI и почты живут только на сервере.

2. Сборка:

   ```bash
   eas build --platform android --profile preview   # APK для установки на устройства
   eas build --platform all --profile production    # AAB для Google Play и сборка для App Store
   eas submit --platform android                    # отправка в магазин (по желанию)
   ```

3. Перед публикацией замените `com.veltrix.app` в `mobile/app.json` на ваш идентификатор.

Проверить без EAS: `npx expo export` (JavaScript-сборка Hermes) и `npx expo prebuild --no-install` в копии проекта (настройки нативных проектов: иконки, заставка, разрешения).

## 4. Чек-лист перед выпуском

- [ ] `cd backend && npm run verify` — без ошибок.
- [ ] `npm run smoke:live` на production-сервере — `OK`.
- [ ] `.env`: `NODE_ENV=production`, `TRUST_PROXY=true` за прокси, `DATABASE_PATH` на постоянном диске, `PASSWORD_SCRYPT_COST` ≥ 15.
- [ ] HTTPS работает, `wss://…/ws` открывается.
- [ ] Настроены резервные копии базы.
- [ ] `mobile`: `npx tsc --noEmit`, `npx expo lint`, `npx expo-doctor` — без ошибок (с интернетом — 18 из 18).
- [ ] На Android и iOS: клавиатура в AI-чатах не закрывает поле ввода, длинные ответы прокручиваются, лист «Диалоги» открывается, после перезапуска открывается последний диалог.
- [ ] В переменных окружения EAS (`preview`, `production`) задан `EXPO_PUBLIC_VELTRIX_API_URL` с `https://`.
- [ ] Письмо с кодом подтверждения приходит на настоящий адрес (не в спам), код подтверждает почту в приложении.
- [ ] `OPS_TOKEN` задан; `POST /v1/ops/ai/probe` — `ok: true`.
- [ ] Ручная проверка на Android и iOS: регистрация, демо-сделка, стакан, портфель, оповещение, уведомления, обрыв связи (режим полёта).
- [ ] Если включён AI: `npm run test:ai-live` на сервере — 12 тестов пройдены (не `skipped`), ответы из `tests-live/last-run.md` прочитаны; вопрос в AI Assistant и AI Support из приложения; в журнале строки `AI answer` с `"source":"ai"`; в консоли провайдера задан лимит расходов.
